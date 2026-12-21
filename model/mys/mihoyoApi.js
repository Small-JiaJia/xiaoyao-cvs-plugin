import utils from './utils.js';
import md5 from 'md5';
import _ from 'lodash';
import fs from "fs";
import YAML from 'yaml'
import {
	Data
} from "../../components/index.js";
import gsCfg from '../gsCfg.js'
import {
	isV3
} from '../../components/Changelog.js';
import fetch from "node-fetch"
import mys from "./mysTool.js"
import crypto from "crypto";
import DeviceStore from './device.js';
const _path = process.cwd();
const yamlDataUrl = `${_path}/plugins/xiaoyao-cvs-plugin/data/yaml`;
// 设备信息按米游社账号（ltuid）落盘，见 device.js
const deviceStore = new DeviceStore(`${_path}/plugins/xiaoyao-cvs-plugin/data/device`);
let HttpsProxyAgent = ''
/**
 * 单次接口请求的超时（毫秒）
 *
 * node-fetch 从 v3 起移除了 `timeout` 选项（v2 才有），本仓库装的是 v3.3.2，
 * 所以原来那个 `timeout: 10000` 一直被静默忽略 —— 实测对一个永不响应的服务，
 * 6 秒外部兜底触发时请求还挂着。超时只能靠 AbortSignal 实现。
 */
const API_TIMEOUT_MS = 15000

/**
 * 判断异常是不是「被 AbortSignal 中断」
 *
 * 原生 fetch 在 signal.timeout 触发时给 name=TimeoutError，
 * node-fetch v3 走的是 name=AbortError、message="The operation was aborted."，
 * 两个都要认，否则超时会被当成普通网络错误、只留一行看不出原因的日志。
 */
function isAbortError(err) {
    const name = String(err?.name || "")
    if (name === "TimeoutError" || name === "AbortError") return true
    if (String(err?.code || "") === "ABORT_ERR") return true
    return /the operation was aborted|aborted due to timeout/i.test(String(err?.message || ""))
}

/**
 * 造一个超时用的 signal
 *
 * AbortSignal.timeout 是 Node 17.3 才有的，旧运行时上直接调用会抛 TypeError ——
 * 那会让所有接口一起失效，比没有超时还糟。这里降级成手写 AbortController。
 */
function timeoutSignal(ms) {
    if (typeof AbortSignal?.timeout === "function") return AbortSignal.timeout(ms)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), ms)
    // 请求先结束时别把定时器留到进程退出
    if (typeof timer?.unref === "function") timer.unref()
    return ctrl.signal
}
// 米游社的版块

export default class miHoYoApi {
	constructor(e) {
		if (e) {
			this.e = e
			this.cookie = e.cookie
			this.userId = String(e.user_id)
			this.yuntoken = e.yuntoken
			this.devId = e.devId
			this.isOs = false;
			if (this.e?.uid) {
				this.isOs = this.e?.uid[0] * 1 > 5
			}
			this.apiMap = {
				apiWeb: mys.web_api,
				saltweb: mys.saltWeb,
				saltSign: mys.salt
			}
			if (this.isOs) {
				this.apiMap = {
					apiWeb: mys.os_web_api,
					saltweb: mys.saltWeb, //os websalt待定中
					saltSign: mys.salt
				}
			}
			// //初始化配置文件
			// getStoken 在 yaml 里找不到对应 uid 时返回的是 {}（空对象，真值），
			// 用 if (data) 判断会拼出 stuid=undefined;stoken=undefined;ltoken=undefined;
			// 这种假 cookie，导致 authKey 等读 this.cookies 的接口固定返回 -100
			let data = this.getStoken(this.e.user_id);
			if (data?.stoken) {
				this.cookies = `stuid=${data.stuid};stoken=${data.stoken};ltoken=${data.ltoken};`;
				if (data?.mid) {
					this.cookies = `stuid=${data.stuid};stoken=${data.stoken};mid=${data.mid};`;
				}
				this.e.cookies = this.cookies
			}
			// 设备信息按米游社账号（ltuid）取，不是按 qq 也不是全局常量。
			// 同一账号的签到、查角色、换 authkey 都走同一台「设备」，
			// 避免同一份凭据在不同设备间跳来跳去被判定为异常。
			this.deviceInfo = deviceStore.get(this.resolveLtuid(data))
		}
		Data.createDir("", yamlDataUrl, false);
	}

	getBody(name) {
		for (let item in mys.boards) {
			if (mys.boards[item].name === name) {
				return mys.boards[item]
			}
		}
	}

	/**
	 * 从 yaml 记录里取米游社账号标识（ltuid / stuid），作为设备信息的归属键
	 * @param {object} data getStoken 的返回
	 * @returns {string|undefined}
	 */
	resolveLtuid(data) {
		const fromYaml = data?.stuid
		if (fromYaml) return String(fromYaml)
		const map = this.cookies ? String(this.cookies) : ''
		const hit = /(?:stuid|ltuid)=(\d+)/.exec(map)
		if (hit) return hit[1]
		// 没有 stoken 时退回 ck 里的账号标识，至少保证同一账号用同一台设备
		const ckHit = /(?:ltuid|account_id)=(\d+)/.exec(String(this.cookie || ''))
		if (ckHit) return ckHit[1]
		return undefined
	}

	/** 取设备信息，构造函数没走到时兜底 */
	getDevice() {
		if (!this.deviceInfo) this.deviceInfo = deviceStore.get(undefined)
		return this.deviceInfo
	}

	async getData(type, data = {}) {
		let gameBody = this.getBody(data.name);
		let {
			url,
			headers,
			body
		} = this.getUrl(type, gameBody, data)

		if (!url) return false
		if (data.headers) {
			headers = {
				...headers,
				...data.headers
			}
			delete data.headers
		}
		let param = {
			headers,
			agent: await this.getAgent(),
			// 原生 fetch 不认 `timeout` 这个 node-fetch 时代的选项，传了会被静默忽略。
			// 实测：对一个只收请求不响应的服务发请求，带 timeout:10000 也会一直挂着，
			// 只能用 AbortSignal 真正中断。
			// 这条不是理论风险：云原神签到一旦卡在某个不响应的接口上，
			// cloudSign 永不返回，cloudTask 的 finally 也走不到，锁会一直占着，
			// 当天后续所有云原神签到都被挡在「任务进行中」之外，只能重启才能恢复。
			signal: timeoutSignal(API_TIMEOUT_MS)
		}

		if (body) {
			param.method = 'post'
			param.body = body
		} else {
			param.method = 'get'
		}
		//用于处理特殊情况
		if(data.method){
			param.method=data.method
		}
		let response = {}
		let start = Date.now()
		try {
			response = await fetch(url, param)
		} catch (error) {
			// 超时要和普通网络错误分开：超时通常是接口侧慢或不可达，
			// 上层能给一句人话；而 false 没有 message，上层只能显示「接口无响应」，
			// 分不清是超时、DNS 挂了还是被重置
			if (isAbortError(error)) {
				Bot.logger.error(`[接口][${type}] 请求超时（${API_TIMEOUT_MS / 1000}s 未响应）`)
				return {
					retcode: -1000,
					message: "接口请求超时，请稍后重试",
					timeout: true,
					api: type
				}
			}
			logger.error(error.toString())
			return false
		}
		if (!response.ok) {
			// 非 2xx 有两种，处理方式完全不同：
			//   429 / 503：限流或网关过载，等一会儿重试就能好 —— 上层必须知道这一点
			//   403：WAF 拦截（bbs 写接口缺 Origin/Referer 时就是它，响应是裸文本）
			// 原来一律 return false，而 false 没有 message，上层那条
			// `String(res.message).includes("Too Many Requests")` 的分支永远进不去：
			// 限流时不但不会等 30 秒，还会立刻重试，越重试越被限。
			const status = Number(response.status)
			let raw = ""
			try {
				raw = await response.text()
			} catch {
				// 读不到 body 不影响判断，状态码本身已经说明问题
			}
			const snippet = String(raw).slice(0, 200).replace(/\s+/g, " ").trim()
			Bot.logger.error(`[接口][${type}][${this.e.uid}] HTTP ${status} ${response.statusText} ${snippet}`)
			if (status === 429 || status === 503 || /too many requests/i.test(snippet)) {
				return {
					// 用一个不会和业务码撞车的负数，日志里一眼能看出是 HTTP 层
					retcode: -1000 - status,
					message: snippet || "Too Many Requests",
					httpStatus: status,
					api: type
				}
			}
			return false
		}

		let raw = await response.text();
		// Bot.logger.mark(`[接口][${type}][${this.e.uid}] ${Date.now() - start}ms\n${raw}`)
		// 米游社在限流 / 网关异常时会返回纯文本（Too Many Requests）或 HTML 错误页，
		// 状态码不一定是 4xx。原来直接 JSON.parse，抛 SyntaxError 会打断整条调用链，
		// 上层只看到「Unexpected token 'T'」，既不知道是限流也拿不到重试依据。
		let res
		try {
			res = JSON.parse(raw.startsWith('(') ? raw.replace(/\(|\)/g, "") : raw)
		} catch (error) {
			Bot.logger.error(`[接口][${type}][${this.e.uid}] 返回非 JSON（HTTP ${response.status}）：${String(raw).slice(0, 120)}`)
			return false
		}
		if (!res) {
			Bot.logger.mark('mys接口没有返回')
			return false
		}
		if (res.retcode !== 0) {
			Bot.logger.debug(`[米游社接口][请求参数] ${url} ${JSON.stringify(param)}`)
		}
		res.api = type
		return res
	}
	getUrl(type, board, data) {
		// if(/qrCodeLogin|qrCodeQuery|getTokenByGameToken|getCookieAccountInfoByGameToken/.test(type)) this.isOs=false;
		let urlMap = {
			userGameInfo: { //通用查询
				url: `${this.apiMap.apiWeb}/binding/api/getUserGameRolesByCookie`,
				query: `game_biz=${this.isOs ? board?.osbiz : board?.biz}`,
				types: 'sign'
			},
			isSign: board?.signUrl(data, "isSign", this.apiMap.apiWeb) || {},
			sign: board?.signUrl(data, "sign", this.apiMap.apiWeb) || {},
			home: board?.signUrl(data, "home", this.apiMap.apiWeb) || {},
			//bbs接口 hoyolab那边不是很需要 这边不进行优化处理
			bbsisSign: { //bbs 签到 （状态查询 米游币查询）
				// 路径从 sapi 换到 api：旧路径现在固定返回 -100「登录失效」，
				// 拿同一份 ck 查角色是正常的，属于接口迁移，不是凭据问题
				url: `${mys.bbs_api}/apihub/api/getUserMissionsState`,
				types: 'bbs'
			},
			bbsSign: { //bbs讨论区签到
				url: `${mys.bbs_api}/apihub/app/api/signIn`,
				body: {
					// 必须是「游戏 id」不是「版块 id」：原神版块 id 26，但签到要传 gids=2
					gids: data.gids * 1
				},
				sign: true,
				types: 'bbs'
			},
			bbsGetCaptcha: {
				url: `${mys.bbs_api}/misc/api/createVerification`,
				query: `is_high=false`,
				types: 'bbs'
			},
			bbsValidate: {
				url: `https://apiv6.geetest.com/ajax.php`,
				query: `gt=${data.gt}&challenge=${data.challenge}&lang=zh-cn&pt=3&client_type=web_mobile`,
			},
			bbsCaptchaVerify: {
				url: `${mys.bbs_api}/misc/api/verifyVerification`,
				body: {
					"geetest_challenge": data.challenge, //challenge,
					"geetest_validate": data.validate,
					"geetest_seccode": `${data.validate}|jordan`
				},
				types: 'bbs'
			},
			geeType: {
				url: `https://api.geetest.com/gettype.php`,
				query: `gt=${data.gt}`
			},
			//待定接口 用于获取用户米游社顶部的模块栏
			bbs_Businesses_url: {
				url: `${mys.bbs_api}/user/api/getUserBusinesses`,
				query: `uid={}` //????
			},
			// bbsPostList / bbsPostFull / bbsVotePost / bbsShareConf 已移除：
			// 浏览帖子、点赞、分享不再产出米游币，对应流程已从 getbbsSign 中删除
			exchange: {
				url: `${mys.pass_api}/account/ma-cn-session/app/exchange`,
				body: {
					"src_token": {
						"token": data.token,
						// src_token 永远是 stoken（token_type=1），v1/v2 只是字符串格式不同。
						// 实测对 v2_ 开头的 token 传 2 会直接返回 -3001 参数不合法，
						// 所以默认值必须是 1，不能按前缀推断成 2
						"token_type": Number(data.tokenType) || 1
					},
					"mid": data.mid,
					// 目标类型：1 stoken / 2 ltoken / 3 game_token / 4 cookie_token
					"dst_token_type": data.dstTokenType || 4
				},
				types: 'pass'
			},
			bbsGetCookie: {
				url: `${this.apiMap.apiWeb}/auth/api/getCookieAccountInfoBySToken`,
				query: `game_biz=hk4e_cn&${data.cookies}`,
				types: ''
			},
			bbsStoken: {
				url: `${this.apiMap.apiWeb}/auth/api/getMultiTokenByLoginTicket`,
				query: `login_ticket=${data.loginTicket}&token_types=3&uid=${data.loginUid}`,
				types: 'stoken'
			},
			//很抱歉由于有人恶意倒卖，不得已只能是关闭免费token了 开放免费供人使用还被恶意倒卖指责 开源确实不好弄捏
			validate: {
				url: `http://api.fuckmys.tk/geetest`,
				query: `token=${data?.getToken}&gt=${data.gt}&challenge=${data.challenge}`
			},
			cloudLogin: {
				url: `${mys.cloud_api}/hk4e_cg_cn/gamer/api/login`,
				// 这个接口只收 POST：不管带不带参数，GET 一律 405 Method Not Allowed，
				// 看上去像「接口挂了」。getData 靠 body 是否存在决定 GET/POST，
				// 所以必须挂一个空对象，不能只写 url
				body: {},
				types: 'cloud'
			},
			// 账号是否被限制使用云原神（封禁 / 防沉迷）
			// 与 -100「登录已失效」互斥：token 失效时这个接口同样回 -100，
			// 所以它只在 token 仍有效（login / wallet 正常）时才有判断意义。
			// 返回 { is_forbidden, forbidden_info: { title, reason, endTime, displayReason } }
			cloudForbidden: {
				url: `${mys.cloud_api}/hk4e_cg_cn/gamer/api/getUserForbiddenInfo`,
				body: {},
				types: 'cloud'
			},
			cloudReward: {
				url: `${mys.cloud_api}/hk4e_cg_cn/gamer/api/listNotifications`,
				query: `status=NotificationStatusUnread&type=NotificationTypePopup&is_sort=true`,
				types: 'cloud'
			},
			cloudGamer: {
				url: `${mys.cloud_api}/hk4e_cg_cn/gamer/api/ackNotification`,
				body: {
					id: data.reward_id
				},
				types: 'cloud'
			},
			cloudGet: {
				url: `${mys.cloud_api}/hk4e_cg_cn/wallet/wallet/get`,
				types: 'cloud'
			},
			authKey: {
				///account/auth/api/genAuthKey
				url: `${this.apiMap.apiWeb}/binding/api/genAuthKey`,
				// url:`https://gameapi-account.mihoyo.com/binding/api/genAuthKey`,
				body: {
					'auth_appid':data.auth_appid ?? 'webview_gacha',//'apicdkey',// 'webview_gacha',
					'game_biz': this.isOs ? 'hk4e_global' : 'hk4e_cn',
					'game_uid': this.e.uid * 1,
					'region': this.e.region,
				},
				types: 'authKey'
			},
			getLtoken: {
				// APK 中 getLTokenBySToken 为 GET 请求，凭据走 Cookie 头
				url: `${mys.pass_api}/account/auth/api/getLTokenBySToken`,
				types: 'pass'
			},
			qrCodeLogin: {
				url: `${mys.pass_api}/account/ma-cn-passport/app/createQRLogin`,
				body: {},
				types: 'pass'
			},
			qrCodeQuery: {
				url: `${mys.pass_api}/account/ma-cn-passport/app/queryQRLoginStatus`,
				body: {
					ticket: data.ticket
				},
				types: 'pass'
			},
			getTokenByGameToken: {
				url: `${mys.pass_api}/account/ma-cn-session/app/getTokenByGameToken`,
				body: {
					account_id: data.uid * 1,
					game_token: data.token
				},
				types: 'pass'
			},
			getCookieAccountInfoByGameToken: {
				url: `${mys.web_api}/auth/api/getCookieAccountInfoByGameToken`,
				query: `account_id=${data.uid}&game_token=${data.token}`
			},
		}
		if (!urlMap[type]) return false
		let {
			url,
			query = '',
			body = '',
			types = '',
			sign = ''
		} = urlMap[type]
		if (query) url += `?${query}`
		if (body) body = JSON.stringify(body)
		let headers = this.getHeaders(board, types, sign, body, query)
		// 绝区零的签到活动挂在 act-nap-api 上，Host/Origin/Referer 必须跟着实际域名走。
		// 按最终 URL 判断而不是按版块：同版块的 binding 查询仍走 api-takumi，
		// 一起改 Host 会被服务端拒绝（410）
		if (new URL(url).host === 'act-nap-api.mihoyo.com') {
			headers.Host = 'act-nap-api.mihoyo.com'
			headers.Origin = 'https://act.mihoyo.com'
			headers.Referer = 'https://act.mihoyo.com/'
			headers['x-rpc-signgame'] = 'zzz'
		}
		// 有些游戏的签到接口仍走 api-takumi，但服务端靠 x-rpc-signgame 区分是哪个游戏，
		// 不带会被判 -500001「参数不合法」，看着像接口坏了。版块可以自己声明 signgame，
		// 这里统一补上，不必像绝区零那样靠域名判断
		if (board?.signgame) {
			headers['x-rpc-signgame'] = board.signgame
			headers.Origin = headers.Origin || 'https://act.mihoyo.com'
			headers.Referer = headers.Referer || 'https://act.mihoyo.com/'
		}
		// getLtoken 等接口需要把调用方传入的 cookie 字符串注入到 Cookie 头
		if ((type === 'getLtoken' || type === 'bbsGetCookie') && data.cookies) {
			headers.Cookie = data.cookies.replace(/&/g, ';')
		}
		return {
			url,
			headers,
			body
		}
	}

	// 签到的 headers
	getHeaders(board, type = "bbs", sign, body = {}, query = '') {
		let header = {};
		// 设备信息按账号取一次，各分支共用同一份，避免同一请求内出现两台设备
		const dev = this.getDevice()
		switch (type) {
			case "bbs":
				header = {
					// 米游币这两个接口认的凭据不是同一套（2026-12 服务端调整后）：
					//   状态查询 GET 认 ltoken / cookie_token（旧 ck，`this.cookie`）
					//   签到 POST  只认 stuid=..;stoken=..;mid=..（`this.cookies`，
					//              App 端拼 stoken 会话用的就是这三个键）
					// 两者混用都固定 -100：拿 stoken 形态查状态被判未登录，
					// 拿旧 ck 去签到同样被判未登录，光看错误码分不出来，只能按请求方向选
					'Cookie': sign
						? (this.cookies || this.e?.cookie || this.cookie)
						: (this.cookie || this.cookies || this.e?.cookie),
					"x-rpc-channel": "miyousheluodi",
					"x-rpc-auto_test": true,
					'x-rpc-device_id': dev.device_id,
					'x-rpc-app_version': mys.APP_VERSION,
					"x-rpc-device_model": dev.device_model,
					'x-rpc-device_name': dev.device_name,
					'x-rpc-client_type': '2', // 1 - iOS, 2 - Android, 4 - Web
					// DS2 必须对「实际发出的 body」签名。原先按 board.forumid 现拼一份，
					// 一旦两者不一致（比如改了 body 却忘了这里）就固定 -10001，且极难查。
					'DS': (sign ? this.getDs2(query, body, mys.salt2) : this.getDs(mys.salt)),
					"Referer": "https://app.mihoyo.com",
					"x-rpc-sys_version": dev.sys_version,
					"Host": new URL(mys.bbs_api).host,
					"User-Agent": "okhttp/4.8.0",
				}
				break;
			case "sign":
				header = {
					'accept-language': 'zh-CN,zh;q=0.9,ja-JP;q=0.8,ja;q=0.7,en-US;q=0.6,en;q=0.5',
					'x-rpc-device_id': dev.device_id,
					'User-Agent': `Mozilla/5.0 (iPhone; CPU iPhone OS 14_0_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) miHoYoBBS/${mys.APP_VERSION}`,
					Referer: board.getReferer(),
					Host: 'api-takumi.mihoyo.com',
					'x-rpc-channel': 'appstore',
					'x-rpc-app_version': mys.APP_VERSION,
					'x-requested-with': 'com.mihoyo.hyperion',
					'x-rpc-client_type': '5',
					'Content-Type': 'application/json;charset=UTF-8',
					DS: this.getDs(),
					'Cookie': this.cookie || this.cookies
				}
				if(board.key === "genshin"){
          header["x-rpc-signgame"]="hk4e"
        }
				// 绝区零签到接口在 act-nap-api 上，Host/Origin/Referer 都要跟着换，
				// 沿用 takumi 那套会被当成跨域请求。
				// 注意：这里不能按 board.key 判断——同一个版块的 binding 角色查询仍走
				// api-takumi，跟着改 Host 会被服务端判成 Host 与域名不符（410 Gone）。
				// Host 的修正在 getUrl 里按最终 URL 的域名统一处理，signgame 也一并移过去
				if (this.isOs) {
					let os_Header = {
						app_version: '2.9.0',
						User_Agent: `Mozilla/5.0 (Linux; Android 9.0; SAMSUNG SM-F900U Build/PPR1.180610.011) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4844.73 Mobile Safari/537.36 miHoYoBBSOversea/2.9.0`,
						client_type: '2',
						'x-rpc-app_version': '2.9.0',
						Origin: 'https://webstatic-sea.hoyolab.com',
						X_Requested_With: 'com.mihoyo.hoyolab',
						Referer: 'https://webstatic-sea.hoyolab.com',
						DS: this.getDs(),
						'Cookie': this.cookie
					}
					header = os_Header
				}
				break;
			case "cloud":
				header = {
					// "x-rpc-combo_token": this.yuntoken, //云原神签到ck
					// "x-rpc-client_type": "2",
					// "x-rpc-app_version": "1.3.0",
					// "x-rpc-sys_version": "11",
					// "x-rpc-channel": "mihoyo",
					// "x-rpc-device_id": this.devId, //设备Id
					// "x-rpc-device_name": "Xiaomi Mi 10 Pro",
					// "x-rpc-device_model": "Mi 10 Pro",
					// "x-rpc-app_id": "1953439974",
					// "Referer": "https://app.mihoyo.com",
					// "Content-Length": "0",
					// "Host": "api-cloudgame.mihoyo.com",
					// "Connection": "Keep-Alive",
					// "Accept-Encoding": "gzip",
					'Host': 'api-cloudgame.mihoyo.com',
					'Accept': '*/*',
					'Referer': 'https://app.mihoyo.com',
					'x-rpc-combo_token': this.yuntoken,
					'Accept-Encoding': 'gzip, deflate',
					'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4844.84 Safari/537.36 HBPC/12.1.1.301',
					"User-Agent": "okhttp/3.14.9"
				}
				break;
			case "authKey":
				header = {
					'x-rpc-app_version': mys.APP_VERSION,
					'User-Agent': 'okhttp/4.8.0',
					'x-rpc-client_type': '5',
					Referer: 'https://app.mihoyo.com',
					Origin: 'https://webstatic.mihoyo.com',
					// genAuthKey 需要 stoken(+mid) 会话；yaml 里没有 stoken 时退回 ck，
					// 避免 Cookie 头是 undefined 导致固定的 -100「登录状态失效」
					Cookie: this.cookies?.includes("stoken") ? this.cookies : this.cookie,
					DS: this.getDs(this.isOs ? mys.osSalt : mys.saltWeb),
					'x-rpc-sys_version': dev.sys_version,
					'x-rpc-channel': 'mihoyo',
					'x-rpc-device_id': dev.device_id,
					'x-rpc-device_name': dev.device_name,
					'x-rpc-device_model': dev.device_model,
					Host: 'api-takumi.mihoyo.com'
				}
				if (this.isOs) {
					let os_Header = {
						'x-rpc-app_version': '2.18.1',
						app_version: '2.18.1',
						client_type: '2',
						'x-rpc-client_type': '2',
						Origin: 'https://app.hoyolab.com',
						X_Requested_With: 'com.mihoyo.hoyolab',
						Referer: 'https://app.hoyolab.com',
						Host: 'api-os-takumi.mihoyo.com',
						'x-rpc-channel': 'hoyolab'
					}
					header = Object.assign({}, header, os_Header)
				}
				break;
			case "stoken":
				header = {
					"x-rpc-device_id": "zxcvbnmasadfghjk123456",
					"Content-Type": "application/json;charset=UTF-8",
					"x-rpc-client_type": "",
					"x-rpc-app_version": "",
					"DS": "",
					"User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 14_0_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) miHoYoBBS/%s",
					"Referer": "cors",
					"Accept-Encoding": "gzip, deflate, br",
					"x-rpc-channel": "appstore",
				}
				break;
			case "pass":
				header = {
					'x-rpc-device_id': dev.device_id,
					'x-rpc-app_id': "bll8iq97cem8",
					'x-rpc-device_name': dev.device_name,
					// 服务端下发的设备指纹，本地算不出来；实测登录类接口不校验它
					// （随便填、甚至不传都放行），固定一个值即可，不必按账号区分
					"x-rpc-device_fp": "38d7ee0e96649",
					// 型号必须是固定值：原先每次请求都 randomString(16)，
					// 同一台设备一会儿报一个型号，正是风控眼里的异常
					"x-rpc-device_model": dev.device_model,
					'x-rpc-app_version': mys.APP_VERSION,
					'x-rpc-game_biz': 'bbs_cn',
					"x-rpc-sys_version": dev.sys_version,
					"x-rpc-aigis": '',
					"Content-Type": "application/json;",
					"x-rpc-client_type": "2",
					"DS": this.getDs2('', body, mys.passSalt),
					"x-rpc-sdk_version": '1.3.1.2',
					"User-Agent": "okhttp/4.8.0",
					"Connection": 'Keep-Alive',
					"Accept-Encoding": "gzip, deflate, br",
					"x-rpc-channel": "appstore",
					Cookie: this.cookies,
				}
				break;
				case "pay":
					header={
						"Accept": "application/json, text/plain, */*",
						"Accept-Encoding": "gzip, deflate, br",
						"Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6",
						"Cache-Control": "no-cache",
						"Connection": "keep-alive",
						"Content-Type": "application/json;charset=UTF-8",
						"Pragma": "no-cache",
						"Referer": "https://webstatic.mihoyo.com/",
						"sec-ch-ua": '"Not?A_Brand";v="8", "Chromium";v="108", "Microsoft Edge";v="108"',
						"sec-ch-ua-mobile": "?0",
						"sec-ch-ua-platform": '"Windows"',
						"Sec-Fetch-Dest": "empty",
						"Sec-Fetch-Mode": "cors",
						"Sec-Fetch-Site": "same-site",
						"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36 Edg/108.0.1462.54",
						"x-rpc-client_type": "4",
						"x-rpc-device_id": "3b401c79-e221-46b9-8ca5-2e072e367333",
						"x-rpc-language": "zh-cn",
						Cookie: this.cookie,
					}
					break
			default:
				header = {}
				break;
		}
		return header;
	}
	getStoken(userId) {
		let file = gsCfg.userYamlPath(yamlDataUrl, userId)
		try {
			let ck = fs.readFileSync(file, 'utf-8')
			ck = YAML.parse(ck)
			if (ck?.uid) {
				let datalist = {};
				ck.userId = this.e.user_id
				datalist[ck.uid] = ck;
				ck = datalist
				gsCfg.saveBingStoken(this.e.user_id, datalist)
			}
			const hit = ck[this.e.uid] || {}
			// 兜底：e.user_id 形态不对时（比如被 Number() 成 NaN，去读 NaN.yaml）这里会
			// 静默返回空对象，签到请求随即退回旧 ck → 固定 -100「登录失效」，
			// 而日志里只看到「登录失效」，很难反推到 user_id 上。按游戏 uid 反查一次
			return hit?.stoken ? hit : (this.findStokenByUid(this.e.uid) || hit)
		} catch (error) {
			return {}
		}
	}

	/**
	 * 按游戏 uid 在所有 yaml 里反查凭据记录
	 * 仅在上面的主路径查不到时兜底用，正常流程不会走到
	 * @param {string|number} uid 游戏 uid（yaml 里每个游戏的键）
	 */
	findStokenByUid(uid) {
		if (!uid) return null
		try {
			for (const file of fs.readdirSync(yamlDataUrl)) {
				if (!file.endsWith(".yaml")) continue
				let rec
				try {
					rec = YAML.parse(fs.readFileSync(`${yamlDataUrl}/${file}`, "utf-8"))
				} catch {
					continue
				}
				if (rec?.[uid]?.stoken) return rec[uid]
			}
		} catch (error) {
			// 目录不可读就当没找到，不影响主流程
		}
		return null
	}
	//社区签到ds
	getDs2(q = "", b, salt) {
		let i = Math.floor(Date.now() / 1000)
		let r = _.random(100001, 200000)
		let add = `&b=${b}&q=${q}`
		let c = md5("salt=" + salt + "&t=" + i + "&r=" + r + add)
		return `${i},${r},${c}`
	}

	getDs(salt = mys.saltWeb) {
		const randomStr = utils.randomString(6);
		const timestamp = Math.floor(Date.now() / 1000)
		let sign = md5(`salt=${salt}&t=${timestamp}&r=${randomStr}`);
		return `${timestamp},${randomStr},${sign}`
	}

	async getAgent() {
		if (isV3) {
			let cfg = await import(`file://${_path}/lib/config/config.js`);
			let proxyAddress = cfg.default.bot.proxyAddress
			if (!proxyAddress) return null
			if (proxyAddress === 'http://0.0.0.0:0') return null

			if (!this.isOs) return null

			if (HttpsProxyAgent === '') {
				HttpsProxyAgent = await import('https-proxy-agent').catch((err) => {
					logger.error(err)
				})

				HttpsProxyAgent = HttpsProxyAgent ? HttpsProxyAgent.default : undefined
			}
			if (HttpsProxyAgent) {
				return new HttpsProxyAgent(proxyAddress)
			}
		}
		return null
	}
}
