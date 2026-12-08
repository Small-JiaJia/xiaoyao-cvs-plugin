import User from "./user.js";
import utils from './mys/utils.js';

/**
 * 按钮事件的被动回复凭据只有 5 分钟，扫码最长要等这么久，超时提示几乎必然踩线。
 * 过期时只记一条日志，别让适配器把整段堆栈刷到控制台。
 */
async function replyQuietly(e, msg) {
    try {
        await e.reply(msg, true)
    } catch (err) {
        const expired = err?.code === 40034026 || /event_id.*过期/i.test(err?.message || "")
        if (expired) {
            Bot.logger.warn(`[扫码登录] 回复凭据已过期，本条提示未送达 qq:${e.user_id}`)
        } else {
            Bot.logger.error(`[扫码登录] 回复失败：${err.message}`)
        }
    }
}

export default class mysTopLogin {
    constructor(e) {
        this.e = e;
        this.init();
        //消息提示以及风险警告
        this.sendMsgUser = `免责声明:您将通过扫码完成获取米游社sk以及ck。\n本Bot将不会保存您的登录状态。\n我方仅提供米游社查询及相关游戏内容服务,若您的账号封禁、被盗等处罚与我方无关。\n害怕风险请勿扫码~`
    }
    async init() {
        this.user = new User(this.e)
    }
    //
    async qrCodeLogin() {
        let RedisData = await utils.redisGet(this.e.user_id, "GetQrCode")
        if (RedisData) {
            this.e.reply([segment.at(this.e.user_id), `上一条二维码还在等待扫码，请先完成，或等待 5 分钟后再试`])
            return false;
        }
        this.device = await utils.randomString(16)
        this.e.reply(this.sendMsgUser)
        let res = await this.user.getData("qrCodeLogin", {
            device: this.device
        },false)
        // getData 在网络异常时返回 false，直接取 res.data 会抛 TypeError，
        // 用户那边表现成「发了指令毫无反应」，这里必须先判空
        if (!res?.data) {
            Bot.logger.error(`[扫码登录] 获取二维码失败 retcode:${res?.retcode ?? "-"}(${res?.message || "接口无响应"})`)
            await this.e.reply("获取二维码失败，请稍后重试~", true)
            return false;
        }
        res.data["ticket"] = res.data["ticket"] || res.data?.url?.split("ticket=")[1]
        if (!res.data["ticket"]) {
            Bot.logger.error("[扫码登录] 二维码返回中没有 ticket，无法轮询扫码状态")
            await this.e.reply("获取二维码失败，请稍后重试~", true)
            return false;
        }
        return res
    }
    async GetQrCode(ticket) {
        await utils.redisSet(this.e.user_id, "GetQrCode", { GetQrCode: 1 }, 60 * 5) //设置5分钟缓存避免重复触发
        let res;
        let RedisData = await utils.redisGet(this.e.user_id, "GetQrCode")
        // 60 次 × 5 秒会跑到 5 分钟之后，按钮事件的回复凭据此时已失效，
        // 留 50 次（约 4 分半），保证「验证超时」这条还能正常送达
        for (let n = 1; n < 50; n++) {
            await utils.sleepAsync(5000)
            res = await this.user.getData("qrCodeQuery", {
                device: this.device, ticket
            },false)
            if (res?.data?.status == "Scanned" && RedisData.GetQrCode == 1) {
                Bot.logger.mark(JSON.stringify(res))
                await replyQuietly(this.e, "二维码已扫描，请确认登录")
                RedisData.GetQrCode++;
            }
            if (res?.data?.status == "Confirmed") {
                Bot.logger.mark(JSON.stringify(res))
                break
            }
        }
        await utils.redisDel(this.e.user_id, 'GetQrCode')
        // tokens 为空数组时是真值，原来的 `!res.data.tokens && !user_info` 拦不住，
        // 会在下面取 user_info.aid 时抛 TypeError，这里改成判长度
        if (!res?.data?.tokens?.length || !res?.data?.user_info) {
            await replyQuietly(this.e, "验证超时")
            return false
        }
        const uid = res.data.user_info.aid || res.data.user_info.uid || res.data.user_info.account_id
        const mid = res.data.user_info.mid
        // 接口返回的 tokens 里没有 name 字段（实测只有 token/token_type），
        // 优先按 token_type=1(stoken) 取，取不到再退回第一个
        const tokens = res.data.tokens || []
        const stokenItem = tokens.find(i => i?.name === "stoken" || i?.name === "stoken_v2") ||
            tokens.find(i => Number(i?.token_type) === 1) || tokens[0]
        let token = stokenItem?.token
         if (!(uid && token && mid)) {
            await this.e.reply("stoken获取不完整请重新扫码", true);
            return false
        }
        // src_token 始终按 stoken 传 1。接口虽然返回 {token_type:1}，但不要拿它当参数用——
        // 一旦某天返回 2，exchange 会把它当 ltoken 直接 -3001，扫码绑定就整条挂掉
        const tokenType = 1

        // 主接口：exchange（dst_token_type=4 换 cookie_token）
        let UserData = await this.user.getData("exchange", { token, mid, tokenType, dstTokenType: 4 }, false)
        let cookieToken = UserData?.data?.token?.token || UserData?.data?.cookie_token
        if (!cookieToken) {
            // 注意：不要回退到 bbsGetCookie，该接口只接受 v1 stoken，v2 token 必然返回 1002
            Bot.logger.error(`[扫码登录] exchange 换取 cookie_token 失败 retcode:${UserData?.retcode}(${UserData?.message || ""}) tokenType:${tokenType} mid:${mid}`)
            await this.e.reply(`换取cookie_token失败：${UserData?.message || "接口返回为空"}`, true)
            return false
        }

        // ltoken 同样通过 exchange 换取（dst_token_type=2）。
        // 不能用 getLTokenBySToken：该接口只接受 v1 stoken，v2_ token 会固定返回 1002
        const ltRes = await this.user.getData("exchange", { token, mid, tokenType, dstTokenType: 2 }, false)
        const ltoken = ltRes?.data?.token?.token || ltRes?.data?.ltoken
        if (!ltoken) {
            // 不再用 cookie_token 顶替：两者语义不同，填错会让后续按 ltoken 处理的逻辑出错
            Bot.logger.warn(`[扫码登录] exchange 换取 ltoken 失败 retcode:${ltRes?.retcode}(${ltRes?.message || ""})，ltoken 将留空`)
        }
        let stoken =`stoken=${token};stuid=${uid};mid=${mid}`
        return {
            cookie: `ltoken=${ltoken || ''};ltuid=${uid};cookie_token=${cookieToken};account_id=${uid};`,
            stoken,
            // stoken 是长期凭证，可以反复 exchange（#刷新ck 就靠它一次次重换），
            // 这里把首次结果带出去，只是让 bindStoken 直接用同一份结果、不再多发一次请求；
            // 手动发送 stoken 绑定时没有这一步，bindStoken 会自己换
            exchange: UserData
        }
    }
}
