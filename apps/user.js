import utils from '../model/mys/utils.js';
import {
	Cfg,
	Data
} from "../components/index.js";
import moment from 'moment';
import Common from "../components/Common.js";
import {
	isV3
} from '../components/Changelog.js';
import gsCfg from '../model/gsCfg.js';
import fs from "fs";
import { randomUUID } from 'node:crypto'
import YAML from 'yaml'
import User from "../model/user.js"
import { refreshCk, listAccounts, saveRefreshedCk } from "../model/mys/ckRefresh.js"
import { withKeyLock } from "../components/asyncLock.js"
import { absorbLocalIntoArchive, noteGachaSuccess, authorizeUserUid } from "../model/gachaArchive.js"
import { updateOwnerFromLink } from '../model/gachaLink.js'
import { createGachaUpdateLog, localHistoryNotice } from '../model/gachaUpdate.js'
import { ensureAuthorizedTargets } from './gachaArchive.js'
import { renderGachaRecords } from '../model/gachaRecord.js'
import { createPrivateGachaLog } from '../model/gachaApi.js'

export const rule = {
	userInfo: {
		reg: "^#*(ck|stoken|cookie|cookies|签到)查询$",
		describe: "用户个人信息查询"
	},
	gclog: {
		reg: "^#*(更新|获取|导出)抽卡记录$",
		describe: "更新抽卡记录"
	},
	gachaLink: {
		reg: "^(?:\\[[^\\]\\r\\n]*\\]\\()?https?://(?:public-operation-hk(?:4e|rpg)(?:-sg)?\\.(?:mihoyo|hoyoverse)\\.com/|(?:webstatic(?:-sea)?|act)\\.(?:mihoyo|hoyoverse)\\.com/(?:(?:sr|hkrpg)/)?event/)(?!user-game-search/)[^\\s]*[?&]authkey=[^\\s]*$",
		describe: "抽卡链接更新与归档"
	},
	gcPaylog: { //避免指令冲突
		reg: "^#*(刷新|获取|导出)(充值|氪金)记录$",
		describe: "刷新充值记录"
	},
	mytoken: {
		reg: "^#*我的(stoken|云ck)$",
		describe: "查询绑定数据"
	},
	bindStoken: {
		reg: "^(.*)stoken=(.*)$",
		describe: "绑定stoken"
	},
	bindLogin_ticket: {
		reg: "^(.*)login_ticket=(.*)$",
		describe: "绑定ck自动获取sk"
	},
	cloudToken: {
		// 只认粘贴串里真实出现的 `ct=`：原来写 `(.*)ct(.*)`，任何含 ct 的英文
		// 消息都会被拦下来打一条「未包含devId字段」的日志，白噪音。
		// 后面单独列 ct / si / devId：发这三个词是「看格式提示」的入口，
		// 它不满足 `ct=` 分支，不补就再也进不去 handler 里那句 includes 判断
		reg: "^(.*)ct=(.*)$|^(ct|si|devId)$",
		describe: "云原神签到token获取"
	},
	delSign: {
		reg: "^#*删除(我的)*((stoken|sk)|(云原神|云ck))$",
		describe: "删除云原神、stoken数据"
	},
	updCookie: {
		reg: "^#*(刷新|更新|获取)(ck|cookie)$",
		describe: "刷新cookie"
	}
}
const _path = process.cwd();
const YamlDataUrl = `${_path}/plugins/xiaoyao-cvs-plugin/data/yaml`;
const yunpath = `${_path}/plugins/xiaoyao-cvs-plugin/data/yunToken/`;
export async function userInfo(e, {
	render
}) {
	let user = new User(e);
	e.reply("正在获取角色信息请稍等...")
	let sumData = await user.getCkData()
	let week = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
	let day = moment(new Date()).format("yyyy年MM月DD日 HH:mm") + " " + week[new Date().getDay()];
	if (Object.keys(sumData).length == 0) {
		e.reply("未获取到角色信息~")
		return true;
	}
	let ck = "";
	if (e.cookie) {
		ck = await utils.getCookieMap(e.cookie);
		ck = ck?.get("ltuid")
	}
	return await Common.render(`user/userInfo`, {
		uid: e.user_id,
		ltuid: ck || e.user_id,
		day,
		sumData
	}, {
		e,
		render,
		scale: 1.2
	})
}
async function loadPayLogHost() {
	return import(`file://${_path}/plugins/genshin/apps/payLog.js`)
}

export async function gcPaylog(e) {
	return withKeyLock(`payLog:${e.user_id}`, () => gcPaylogInner(e))
}

async function gcPaylogInner(e) {
	const originalReply = e.reply
	const originalMsg = e.msg
	try {
		if (!e.isPrivate || e.isGroup) {
			await e.reply("请私聊发送")
			return true
		}
		const isGet = /导出|获取/.test(e.msg)
		if (!isV3 && !isGet) {
			await e.reply("V2暂不支持刷新充值记录")
			return true
		}
		const cacheKey = `xiaoyao:gcPaylog:${e.user_id}`
		const cached = await redis.get(cacheKey)
		if (cached) {
			const time = Math.max(0, Number(cached) - Math.floor(Date.now() / 1000))
			await e.reply(`请求过快,请${time}秒后重试...`)
			return true
		}
		const user = new User(e)
		await user.cookie(e)
		const authkey = await getAuthKey(e, user, { auth_appid: 'csc' })
		if (!authkey) return true
		const url = `https://webstatic.mihoyo.com/event/user-game-search/hk4e/index.html?selfquery_type=3&lang=zh-cn&sign_type=2&auth_appid=csc&authkey_ver=1&authkey=${encodeURIComponent(authkey)}&game_biz=hk4e_cn&app_client=bbs&type=3&size=6&region=${e.region}&end_id=`
		if (isGet) {
			await e.reply(`uid:${e.uid}\n链接包含敏感凭据，请勿转发。\n${url}`)
			return true
		}
		await e.reply("充值记录获取中请稍等...")
		const { payLog } = await loadPayLogHost()
		const pl = new payLog()
		const messages = []
		e.msg = url
		// 宿主可能只回复一条错误，不能按消息位置猜测图片。
		e.reply = async (...args) => { messages.push(args); return true }
		pl.e = e
		const handled = await pl.getAuthKey()
		e.reply = originalReply
		for (const args of messages) await originalReply.apply(e, args)
		if (!handled || !messages.length) {
			await e.reply("充值记录未完成，请私聊发送 #充值记录帮助 查看宿主教程后重试。")
			return true
		}
		const time = (user.configSign.gclogEx || 5) * 60
		await redis.set(cacheKey, Math.floor(Date.now() / 1000) + time, { EX: time })
	} catch {
		Bot.logger.warn('[充值记录] 获取或发送失败')
		try { await originalReply.call(e, '充值记录获取失败，请稍后重试；若持续失败，请私聊发送 #充值记录帮助 查看宿主教程。') }
		catch { Bot.logger.warn('[充值记录] 失败提示发送失败') }
	} finally {
		e.reply = originalReply
		e.msg = originalMsg
	}
	return true
}
// 宿主 logUrl() 的返回值是统计结果，并不能证明有卡池更新成功。
async function updateAndArchive(e, GachaLog, onPrepared) {
	return withKeyLock(`user:${e.user_id}`, () => runUpdateAndArchive(e, GachaLog, onPrepared))
}

async function runUpdateAndArchive(e, GachaLog, onPrepared) {
	const fetched = new Map()
	const coverageByPool = {}
	const target = { game: e.isSr ? 'sr' : 'gs', uid: String(e.uid), userId: e.user_id }
	let interrupted = false
	let attempted = 0
	let historyState
	const assertCurrent = () => { if (!authorizeUserUid(target).ok) throw new Error('账号授权已变化') }
	const TrackedLog = createGachaUpdateLog(GachaLog, {
		target, recoverHistory: true, verifiedAuthkey: true,
		assertCurrent,
		onAttempt: () => { attempted++ }, onFetched: (pool, coverage) => { fetched.set(pool, new Date().toISOString()); coverageByPool[pool] = coverage },
		onPrepared: async state => { historyState = state; await onPrepared?.(state) },
	})
	try {
		await new TrackedLog(e).logUrl()
	} catch {
		interrupted = true
		Bot.logger.warn('[抽卡归档] 本地更新流程中断')
	}
	const receipt = text => [localHistoryNotice(historyState), text].filter(Boolean).join('\n')
	if (!fetched.size) return receipt(`【归档结果】${interrupted ? '更新失败，' : ''}未确认任何卡池更新成功，本次未归档。`)
	const status = `确认更新 ${fetched.size}/${attempted} 个卡池${interrupted ? '（流程中断）' : ''}`
	let result
	try {
		assertCurrent()
		result = await absorbLocalIntoArchive({ ...target, fetchedPools: Object.fromEntries(fetched), coverageByPool })
	} catch {
		Bot.logger.warn('[抽卡归档] 归档失败，请检查本地与归档文件')
		return receipt(`【归档结果】${status}，归档失败。请私聊发送 #抽卡记录管理 核对。`)
	}
	if (result.totalAfter == null) return receipt(`【归档结果】${status}，本地暂无可归档记录，本次未归档。`)
	await noteGachaSuccess(target)
	const added = result.totalAfter - result.totalBefore
	if (result.changed) Bot.logger.mark(`[抽卡归档] 已吸收进归档：${result.totalBefore}→${result.totalAfter}`)
	return receipt(`【归档结果】${status}\n归档成功：${result.totalBefore} → ${result.totalAfter} 条，新增 ${added} 条${result.conflicts ? `；${result.conflicts} 条记录内容需核对` : ''}`)
}

function identifyGachaLink(message) {
	let text = String(message || '').trim()
	const markdown = /^\[[^\]\r\n]*\]\((https?:\/\/\S+)\)$/.exec(text)
	if (markdown) text = markdown[1].replace(/\\([\\[\]()*_&])/g, '$1')
	if (!/^https?:\/\/\S+$/.test(text)) return null
	let url
	try { url = new URL(text) } catch { return null }
	const params = url.searchParams
	if (!params.has('authkey') || params.get('auth_appid') === 'csc') return null
	let game = ''
	if (/^public-operation-hk4e(?:-sg)?\.(?:mihoyo|hoyoverse)\.com$/.test(url.hostname) && url.pathname === '/gacha_info/api/getGachaLog') {
		game = 'gs'
	} else if (/^public-operation-hkrpg(?:-sg)?\.(?:mihoyo|hoyoverse)\.com$/.test(url.hostname) && /^\/common\/gacha_record\/api\/get(?:Ld)?GachaLog$/.test(url.pathname)) {
		game = 'sr'
	} else if (/^(?:webstatic(?:-sea)?|act)\.(?:mihoyo|hoyoverse)\.com$/.test(url.hostname) && /^\/(?:(?:sr|hkrpg)\/)?event\/[^/]+\/index\.html$/.test(url.pathname)) {
		if (/^\/(?:sr|hkrpg)\/event\//.test(url.pathname)) game = 'sr'
		else if (/gacha/i.test(url.pathname)) game = 'gs'
	}
	if (!game) return null
	return { game, url }
}

function parseGachaLink(message) {
	const source = identifyGachaLink(message)
	if (!source) return null
	const { game, url } = source
	if (url.username || url.password || url.port) return null
	const params = url.searchParams
	if (params.getAll('authkey').length !== 1 || !params.get('authkey')?.trim()) return null
	const biz = params.get('game_biz')
	const region = params.get('region')
	if (biz && !(game === 'sr' ? /^hkrpg_(?:cn|global)$/ : /^hk4e_(?:cn|global)$/).test(biz)) return null
	if (region && !(game === 'sr' ? /^prod_/ : /^(?:cn_|os_)/).test(region)) return null
	return { game, params: params.toString() }
}

async function loadGachaHost() {
	const { default: GachaLog } = await import(`file://${_path}/plugins/genshin/model/gachaLog.js`)
	const { gcLog } = await import(`file://${_path}/plugins/genshin/apps/gcLog.js`)
	return { GachaLog: createPrivateGachaLog(GachaLog), gcLog }
}

export async function gachaLink(e, { render } = {}) {
	if (!isV3 || !identifyGachaLink(e.msg)) return false
	const link = parseGachaLink(e.msg)
	const previousLogFnc = e.logFnc
	e.logFnc = '[抽卡记录][链接更新]'
	try {
		// 官方抽卡链接的参数校验失败也要消费消息，不能回落到宿主按发送者保存。
		if (!link) {
			await e.reply('抽卡链接参数不完整或不匹配，本次未保存、未归档。请重新复制完整链接后发送。')
			return true
		}
		const { GachaLog, gcLog } = await loadGachaHost()
		const { receipt, data } = await updateOwnerFromLink({ e, link, GachaLog })
		await e.reply(receipt)
		if (data) {
			const view = new gcLog()
			view.e = { ...e, isSr: link.game === 'sr' }
			const saveId = randomUUID()
			try {
				if (data.gaps?.length) {
					const image = await renderGachaRecords(render, data)
					if (!image) throw new Error('渲染未完成')
					await e.reply(image)
				} else await view.renderImg('genshin', 'html/gacha/gacha-log', { ...data, saveId })
			} catch {
				Bot.logger.warn('[抽卡归档] 链接更新统计图生成失败')
				await e.reply('统计图生成失败，更新与归档结果以上方回执为准。')
			} finally {
				try { fs.unlinkSync(`${_path}/temp/html/genshin/html/gacha/gacha-log/${saveId}.html`) } catch {}
			}
		}
	} catch {
		Bot.logger.warn('[抽卡归档] 链接处理失败')
		try { await e.reply('抽卡链接处理失败，请稍后重试。') } catch {
			Bot.logger.warn('[抽卡归档] 链接处理结果发送失败')
		}
	} finally {
		e.msg = '[抽卡链接已处理]'
		if (previousLogFnc === undefined) delete e.logFnc
		else e.logFnc = previousLogFnc
		if (e.isGroup) {
			try { await e.reply('已收到链接，请撤回', false, { at: true }) } catch {
				Bot.logger.warn('[抽卡归档] 链接撤回提醒发送失败')
			}
		}
	}
	return true
}

export async function gclog(e) {
	return withKeyLock(`gachaUpdate:${e.isSr ? 'sr' : 'gs'}:${e.user_id}`, () => gclogInner(e))
}

async function gclogInner(e) {
	let user = new User(e);
	await user.cookie(e)
	let redis_Data = await redis.get(`xiaoyao:gclog:${e.user_id}`);
	if (redis_Data) {
		let time = redis_Data * 1 - Math.floor(Date.now() / 1000);
		e.reply(`请求过快,请${time}秒后重试...`);
		return true;
	}
	let isGet = /导出|获取/.test(e.msg)
	if (!e.isPrivate && isGet) {
		e.reply("请私聊发送")
		return true;
	}
	let authkey = await getAuthKey(e, user)
	if (!authkey) {
		return true;
	}
	if (!isGet && isV3) {
		const game = e.isSr ? 'sr' : 'gs'
		const targets = await ensureAuthorizedTargets(e.user_id, { game, uid: String(e.uid) })
		if (!targets.authorized.some(t => t.game === game && t.uid === String(e.uid))) {
			await e.reply('暂时无法确认该角色的账号授权，请稍后重试或重新扫码绑定。')
			return true
		}
	}
	let url = `https://public-operation-hk4e.mihoyo.com/gacha_info/api/getGachaLog?authkey_ver=1&sign_type=2&auth_appid=webview_gacha&init_type=301&gacha_id=fecafa7b6560db5f3182222395d88aaa6aaac1bc&timestamp=${Math.floor(Date.now() / 1000)}&lang=zh-cn&device_type=mobile&plat_type=ios&region=${e.region}&authkey=${encodeURIComponent(authkey)}&game_biz=hk4e_cn&gacha_type=301&page=1&size=5&end_id=0`
	const previousMsg = e.msg
	const previousPrivate = e.isPrivate
	const previousReply = e.reply
	const previousBackupReply = e._reply
	let sendMsg = [];
	try {
		e.msg = url
		await e.reply(!isGet && isV3 ? '正在检查并补齐本地抽卡历史...' : '抽卡记录获取中请稍等...')
		e._reply = previousReply
		e.reply = (msg) => { sendMsg.push(msg) }
		if (isGet) {
			sendMsg.push(`uid:${e.uid}`, e.msg)
		} else if (isV3) {
			const { GachaLog } = await loadGachaHost()
			const receipt = await updateAndArchive(e, GachaLog, state => previousReply.call(e,
				`${localHistoryNotice(state, { includeEmpty: true })}\n抽卡记录获取中请稍等...`))
			sendMsg.push(receipt)
		} else {
			const { bing } = await import(`file://${_path}/lib/app/gachaLog.js`)
			e.isPrivate = true;
			await bing(e)
			sendMsg.push('【归档结果】旧版宿主无法确认逐池更新结果，本次未归档。')
		}
		await utils.replyMake(e, sendMsg, 0)
	} finally {
		e.msg = previousMsg
		e.isPrivate = previousPrivate
		e.reply = previousReply
		if (previousBackupReply === undefined) delete e._reply
		else e._reply = previousBackupReply
	}
	let time = (user.configSign.gclogEx || 5) * 60
	redis.set(`xiaoyao:gclog:${e.user_id}`, Math.floor(Date.now() / 1000) + time, { //数据写入缓存避免重复请求
		EX: time
	});
	return true;
}
async function getAuthKey(e, user,data={
	auth_appid:'webview_gacha'
}) {
	e.region = getServer(e.uid)
	let authkeyrow = await user.getData("authKey", data);
	if (authkeyrow?.retcode !== 0 || !authkeyrow?.data?.authkey) {
		const code = Number.isInteger(authkeyrow?.retcode) ? authkeyrow.retcode : 'unknown'
		// genAuthKey 只认 stoken 会话，ck（cookie_token）取不到 authkey。
		// 区分「本地根本没有 stoken」和「stoken 过期」，文案才不会误导用户反复 #刷新ck
		const localSk = user.getStoken(e.user_id) || {}
		const noSk = !localSk?.stoken
		const tip = noSk
			? "本地没有该角色的 stoken，请重新【#扫码绑定】"
			: code === -100
				? "stoken 已失效，请重新【#扫码绑定】后再试"
				: code === 1016
					? "角色与通行证账号不匹配，请检查当前原神角色绑定"
					: "接口暂时不可用，请稍后重试"
		Bot.logger.warn(`[authKey] retcode:${code} 本地stoken:${noSk ? "无" : "有"}`)
		await e.reply(`查询凭据获取失败（错误码：${code}）：${tip}`)
		return false;
	}
	return authkeyrow.data["authkey"];
}
export async function mytoken(e) {
	if (!e.isPrivate) {
		e.reply("请私聊发送")
		return true;
	}
	let user = new User(e);
	let msg = e.msg.replace(/#|我的/g, "");
	let ck, sendMsg;
	if (msg === "stoken") {
		await user.getCookie(e)
		ck = await user.getStoken(e.user_id)
		sendMsg = `stuid=${ck.stuid};stoken=${ck.stoken};ltoken=${ck.ltoken};`;
		if (ck?.mid) sendMsg += `mid=${ck?.mid};`
	} else {
		ck = await user.getyunToken(e);
		sendMsg = `${ck.yuntoken}devId=${ck.devId}`
	}
	if (sendMsg.includes("undefined")) {
		e.reply(`您暂未绑定${msg}`);
		return true;
	}
	e.reply(sendMsg)
	return true;
}

export async function bindLogin_ticket(e) {
	// 账号类写操作按 QQ 串行：绑定/删除/刷新互相之间不交错（避免删除清理库里
	// 旧凭据时，另一条并发的重新绑定刚好写入、又被删掉）
	return withKeyLock(`user:${e.user_id}`, () => bindLogin_ticketInner(e))
}

async function bindLogin_ticketInner(e) {
	if (!e.isPrivate) {
		e.reply("请私聊发送")
		return true;
	}
	let user = new User(e);
	let ckMap = await utils.getCookieMap(e.original_msg.replace(/'|"/g, ""))
	let stuid = ckMap?.get("login_uid") ? ckMap?.get("login_uid") : ckMap?.get("ltuid")
	if (!stuid) stuid = ckMap?.get("account_id");
	if (ckMap && Cfg.get("ck.sk")) {
		let res = await user.getData("bbsStoken", {
			loginUid: stuid,
			loginTicket: ckMap.get("login_ticket"),
		})
		if (res?.retcode === 0) {
			e.stuid = stuid;
			await user.seachUid(res)
		}
	}
	return false;
}

export async function bindStoken(e, uid = '') {
	return withKeyLock(`user:${e.user_id}`, () => bindStokenInner(e, uid))
}

async function bindStokenInner(e, uid = '') {
	if (!e.isPrivate) {
		e.reply("请私聊发送")
		return true;
	}
	let msg = e.msg;
	let user = new User(e);
	await user.cookie(e)
	// 扫码流程的 ck 是刚 exchange 出来的，优先级高于 data.db 里的旧 ck；
	// 不还原的话旧 ck 已过期会让角色查询固定返回 -100
	if (e.ck) e.cookie = e.ck
	e.uid = uid || e.uid
	e.region = getServer(e.uid)
	e.cks = msg.replace(/;/g, '&').replace(/stuid/, "uid")
	e.sk = await utils.getCookieMap(msg)
	// 扫码流程已经换过一次，e.exData 里带着那份结果，直接用、不再重复请求
	// （stoken 可反复 exchange，#刷新ck 就是这么干的；这里复用不是为了绕开 -3001）
	// 手动发送 stoken 绑定时 e.exData 为空，照常请求
	let res = e.exData || await user.getData("exchange", { token: e.sk?.get('stoken'), mid: e.sk?.get('mid') }, false)
	// 手动绑定只会换到 cookie_token(dst=4)，v2 stoken 又不能用 getLTokenBySToken 补，
	// 这里再用 dst=2 换一次 ltoken；不补的话 #体力/#签到 会固定 -100
	if (res?.data && !e.sk?.get('ltoken')) {
		try {
			const ltRes = await user.getData("exchange", {
				token: e.sk?.get('stoken'),
				mid: e.sk?.get('mid'),
				dstTokenType: 2
			}, false)
			const lt = ltRes?.data?.token?.token
			if (lt) {
				e.sk.set('ltoken', lt)
				e.msg = `${e.msg};ltoken=${lt}`
				e.raw_message = e.msg
			} else {
				Bot.logger.warn(`[stoken绑定] 手动绑定时换取 ltoken 失败 retcode:${ltRes?.retcode ?? "-"}(${ltRes?.message || "接口无响应"})`)
			}
		} catch (err) {
			Bot.logger.warn(`[stoken绑定] 换取 ltoken 异常：${err.message}`)
		}
	}
	/* if (!res?.data) {
		e.uid = "64"
		e.region = getServer(e.uid)
		res = await user.getData("bbsGetCookie", { cookies: e.cks, method: 'post' }, false)
		if (!res?.data) {
			await e.reply(`绑定Stoken失败，异常：${res?.message}\n请发送【stoken帮助】查看配置教程重新配置~`);
			return true;
		} else {
			await user.seachUid(res); 
			return true;
		}
	} */
	// await user.getCookie(e)
	await user.seachUid(res);
	return true;
}
export async function cloudToken(e) {
	if (e.msg.includes("ltoken") || e.msg.includes("_MHYUUID")) { //防止拦截米社cookie
		return false;
	}
	if (["ct", "si", "devId"].includes(e.msg)) {
		e.reply(`格式支持\nai=*;ci=*;oi=*;ct=***********;si=**************;bi=***********;devId=***********`)
		return false;
	}
	let msg = e.msg.replace(/dev(i|l|I|L)d/g, 'devId').split("devId")
	if (msg.length < 2) {
		Bot.logger.mark(`云原神绑定失败：未包含devId字段~`)
		return false;
	}
	let devId = msg[1].replace(/=/, "")
	let user = new User(e);
	let yuntoken = msg[0];
	e.devId = devId;
	e.yuntoken = yuntoken;
	let res = await user.cloudSeach()
	if (res.retcode != 0) {
		e.reply(res.message)
		return true;
	}
	let datalist = {
		devId: devId,
		yuntoken: yuntoken,
		qq: e.user_id,
		uid: e.uid,
		sign: true
	}
	let yamlStr = YAML.stringify(datalist);
	fs.writeFileSync(gsCfg.userYamlPath(yunpath, e.user_id), yamlStr, 'utf8');
	e.reply("云原神cookie保存成功~\n您后续可发送【#云原神查询】获取使用时间~")
	return true;
}

export async function delSign(e) {
	return withKeyLock(`user:${e.user_id}`, () => delSignInner(e))
}

async function delSignInner(e) {
	let user = new User(e);
	e.msg = e.msg.replace(/#|删除|我的/g, "");
	let isSk = /sk|stoken/.test(e.msg);
	let url = isSk ? `${YamlDataUrl}` : `${yunpath}`;
	// 1. 先读出要删的 ltuid，yaml 删掉后就没法溯源了
	let ltuids = []
	if (isSk) {
		try {
			const file = gsCfg.userYamlPath(url, e.user_id);
			if (fs.existsSync(file)) {
				const ck = YAML.parse(fs.readFileSync(file, "utf8")) || {}
				for (const item of Object.values(ck)) {
					if (item?.stuid) ltuids.push(String(item.stuid))
				}
			}
		} catch (err) {
			Bot.logger.error(`[删除stoken] 读取 yaml 失败：${err.message}`)
		}
	}
	// 2. 删 yaml：命令本身没有 uid 参数，直接整份删除，
	//    与下面「按文件中全部 ltuid 清数据库」保持一致
	await user.delSytk(url, e, "stoken", isSk)
	// 3. 同步清理 genshin 数据库里的 CK，否则 #签到 等仍能用旧凭据，出现“删了还能用”
	if (isSk && ltuids.length) {
		try {
			const NoteUser = (await import(`file://${_path}/plugins/genshin/model/mys/NoteUser.js`)).default
			const noteUser = await NoteUser.create(e)
			for (const ltuid of [...new Set(ltuids)]) {
				await noteUser.delMysUser(ltuid)
				Bot.logger.mark(`[删除stoken] 已清理数据库凭据 [ltuid:${ltuid}] qq:${e.user_id}`)
			}
		} catch (err) {
			Bot.logger.error(`[删除stoken] 清理数据库凭据失败：${err.message}`)
		}
	}
	return true;
}
export async function updCookie(e) {
	return withKeyLock(`user:${e.user_id}`, () => updCookieInner(e))
}

async function updCookieInner(e) {
	let stoken = await gsCfg.getUserStoken(e.user_id);
	if (Object.keys(stoken).length == 0) {
		e.reply("还没绑定米游社账号，发送【#扫码绑定】扫码即可~")
		return true;
	}
	let isGet = e.msg.includes("获取")
	if (!e.isPrivate && isGet) {
		e.reply("请私聊发送")
		return true;
	}
	let user = new User(e);
	let sendMsg = [];
	e._reply = e.reply;
	e.reply = (msg) => {
		sendMsg.push(msg)
	};
	// 按 stuid 去重：yaml 的 key 是游戏 uid，一个米游社账号下的原神/星铁/绝区零
	// 各占一条但共享同一个 stoken，逐条刷会重复调用同一个接口
	let accounts = listAccounts(e.user_id).map(x => ({
		...x,
		region: getServer(x.uid)
	}));
	if (!accounts.length) {
		e.reply("本地没有可用的 stoken，请重新【#扫码绑定】")
		await utils.replyMake(e, sendMsg, 0)
		return true;
	}
	for (let item of accounts) {
		e.region = item.region
		e.uid = item.uid
		if (!item.uid) {
			Bot.logger.mark(`[刷新ck][stoken读取]qq:${e?.user_id}；uid:${e?.uid}`)
			continue;
		}
		// 用户主动刷新，跳过自动刷新留下的 60 秒缓存，否则会拿到刚换过的旧结果
		let r = await refreshCk(e.user_id, item.stuid, item.entry, true)
		if (!r.ck) {
			// stoken 真死了才值得让用户重扫；网络异常只是这次没换成功
			const tip = r.stokenDead
				? `uid:${item.uid},登录已过期，请重新【#扫码绑定】`
				: `uid:${item.uid},刷新失败：${r.reason || "接口无响应"}`
			e.reply(tip)
			continue
		}
		e.msg = r.ck
		if (isGet) {
			sendMsg = [...sendMsg, ...[`uid:${item.uid}`, e.msg]]
		} else {
			// 先写回本地 yaml 再去写库：bing() 那边依赖 genshin 的渲染与 redis，
			// 它抛错时不该连累本地凭证更新，否则下次自动刷新又拿旧 ltoken 去拼 ck
			saveRefreshedCk(e.user_id, r.ck, r.ltoken)
			try {
				if (isV3) {
					let userck = (await import(`file://${_path}/plugins/genshin/model/user.js`)).default
					e.ck = e.msg;
					await (new userck(e)).bing()
				} else {
					let {
						bingCookie
					} = (await import(`file://${_path}/lib/app/dailyNote.js`))
					e.isPrivate = true;
					await bingCookie(e)
				}
			} catch (err) {
				// 写库失败不影响本次返回的 ck，用户仍可继续用；只记一条便于排查
				Bot.logger.warn(`[刷新ck] 写入米游社库失败 uid:${item.uid}：${err.message}`)
			}
		}
	}
	await utils.replyMake(e, sendMsg, 0)
	return true;
}

function getServer(uid) {
	switch (String(uid)[0]) {
		case '1':
		case '2':
			return 'cn_gf01' // 官服
		case '5':
			return 'cn_qd01' // B服
		case '6':
			return 'os_usa' // 美服
		case '7':
			return 'os_euro' // 欧服
		case '8':
			return 'os_asia' // 亚服
		case '9':
			return 'os_cht' // 港澳台服
	}
	return 'cn_gf01'
}
