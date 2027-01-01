import YAML from 'yaml'
import miHoYoApi from "../model/mys/mihoyoApi.js"
import fs from 'node:fs'
import lodash from 'lodash'
import utils from '../model/mys/utils.js';
import gsCfg, { resolveEnabledGames } from './gsCfg.js';
import {
    isV3
} from '../components/Changelog.js';
import {
    Cfg,
    Data
} from "../components/index.js";
import moment from 'moment'
import { refreshCk, saveRefreshedCk, applyToUser, findStokenEntry } from './mys/ckRefresh.js'
import { readLtuids, hasMysUser } from './mys/orm.js'
import { queueSignPush } from './push.js'
import { getBan } from './signBan.js'
import { recordBindingTrust } from './gachaArchive.js'

const _path = process.cwd();
const plugin = "xiaoyao-cvs-plugin"

/**
 * 扫码登录 / stoken 绑定时需要查询角色列表的游戏。
 * 新增游戏只需两步：
 *   1. 在 model/mys/mysTool.js 的 boards 里添加板块定义（必须带 name 和 biz）
 *   2. 把游戏名（即 boards 中的 name 字段值，不是 key）加到此数组
 * 未在 mys.boards 中找到对应板块的游戏会被跳过并记录日志，不会中断绑定。
 */
export const BIND_GAMES = [ "原神", "崩坏星穹铁道", "绝区零", "崩坏3", "崩坏2", "未定事件簿" ];

const yamlDataUrl = `${_path}/plugins/xiaoyao-cvs-plugin/data/yaml`;
const cloudDataUrl = `${_path}/plugins/xiaoyao-cvs-plugin/data/yunToken/`
let bbsTask = false;
let cloudTask = false;
let mysTask = false;
// 任务进行中的进度，供重复触发时回复「还剩几个、几点完成」。
// 只在内存里，任务结束或异常都会清空，不落盘
let mysTaskState = { left: 0, finishAt: "" };

/**
 * 米游社错误码分档
 *
 * 只区分「凭据失效」「风控」「限额」「其他」四档，关键是要把后三档和 cookie 失效分开：
 * - cookie：只有 -100，才允许清理本地 stoken
 * - risk：1034 等验证码/风控，走验证码流程，不能当成 cookie 失效
 * - limit：10101 查询次数达上限，重试和换凭据都没用，更不能删 sk
 * - unknown：原样把 retcode 带给用户
 */
// 1028 与 1034 是 App 侧同级的人机验证码（2.121.0 拦截器里分别标 high / common），一并按风控处理
const RISK_CODES = [1028, 1034, 5003, 10035, 10041]
const LIMIT_CODES = [10101, 10102]

function failKind(retcode) {
    if (retcode === -100) return 'cookie'
    if (RISK_CODES.includes(retcode)) return 'risk'
    if (LIMIT_CODES.includes(retcode)) return 'limit'
    return 'unknown'
}

/**
 * 把云原神下发的限制信息拼成人话
 *
 * 字段来自接口返回的 `forbidden_info`：`{ title, reason, endTime, displayReason }`
 * - endTime 为 0 表示没有解封时间（多半是永久限制），不能显示成 1970 年
 * - 时间戳历史上是秒级，这里兼容毫秒，避免哪天换了单位直接把日期算飞
 * @param {object} info forbidden_info
 * @returns {string}
 */
function formatForbidden(info) {
    const title = String(info?.title || "").trim()
    const reason = String(info?.reason || "").trim()
    const end = Number(info?.endTime) || 0
    let until = "未给出，请以官方通知为准"
    if (end > 0) {
        const ms = end > 1e12 ? end : end * 1000
        const at = moment(ms)
        if (at.isValid() && at.year() > 2000) until = at.format("YYYY-MM-DD HH:mm")
    }
    let msg = "云原神账号当前被限制使用（不是 token 失效，无需重新绑定）"
    const why = [title, reason].filter(Boolean).join("：")
    if (why) msg += `\n原因：${why}`
    msg += `\n解除时间：${until}`
    return msg
}

/** 单轮签到最多清几个失效账号：宁可慢几轮，也不要一次把绑定删空 */
const CLEAN_LIMIT = 3

/**
 * 签到状态缓存
 *
 * 签到结果一天只会从「未签」变成「已签」一次，但定时任务每轮都会重新查一遍状态。
 * 账号一多，第二轮起的请求全是白打的，还平白多出被限流的风险。
 * 这里把「今天第几天已签」存到当天结束，下一轮直接读缓存跳过状态查询。
 *
 * 只在确实拿到签到天数时才写，失败不写 —— 否则一次接口抖动的失败会被缓存成
 * 「已签」，当天再也不会补签到。这是缓存必须守住的一条。
 */
const signDayKey = (forumName, uid) => `xiaoyao:sign:day:${forumName}:${uid}`
const signAwardKey = (forumName) => `xiaoyao:sign:award:${forumName}`

/** 距离今天 24 点还有多少秒，用作缓存有效期 */
function secondsToDayEnd() {
    return Number(moment().endOf('day').format("X")) - Number(moment().format("X"))
}

/**
 * 云原神当日已确认标记
 *
 * 只存 redis，到期自动消失。刻意不写 data/yunToken 里的凭据文件 ——
 * 那份 yaml 只放登录态，签到状态混进去会让凭据文件被改写，
 * 一旦写坏就连 token 都没了。redis 丢标记的代价只是当天多重查一次。
 *
 * 日期按游戏日算：云原神和游戏内日常一样在凌晨 4 点重置，不是自然日 0 点。
 * 用自然日的话，凌晨 3 点签完、4 点后再签会被误判成「今日已签」。
 */
const yunSignKey = (userId) => `xiaoyao:yun:sign:day:${userId}`

/** 当前所属游戏日：减去 4 小时后取日期 */
function yunGameDay() {
    return moment().subtract(4, "hours").format("YYYY-MM-DD")
}

/** 距离下一个凌晨 4 点还有多少秒，用作标记有效期 */
function secondsToYunReset() {
    const now = moment()
    let next = moment().startOf('day').add(4, 'hours')
    if (!next.isAfter(now)) next = next.add(1, 'day')
    return next.diff(now, "seconds")
}

async function readYunSignMark(userId) {
    try {
        return String(await redis.get(yunSignKey(userId)) || "")
    } catch {
        // 没有 redis 或读取异常：当作没签过，退回每次都查
        return ""
    }
}

async function writeYunSignMark(userId, date) {
    try {
        // 刚好卡在 3:59 时剩余秒数可能很小，setEx 不接受 0
        await redis.setEx(yunSignKey(userId), Math.max(60, secondsToYunReset()), date)
    } catch {
        // 标记写不进去不影响本轮结论，只是下次会再查一遍
    }
}

/**
 * 取「第 day 天」的签到奖励文案
 *
 * 月度奖励表整月不变，缓存到月底即可。已签的账号因此可以完全不发请求：
 * 天数来自当日缓存，奖励来自月度缓存，两个都能命中就是零请求。
 * loader 只在缓存未命中时调用，负责去接口取 awards 列表。
 */
async function signAwardText(forumName, day, loader) {
    const n = Number(day) || 0
    if (!n) return ""
    let list = null
    const cached = await redis.get(signAwardKey(forumName))
    if (cached) {
        try {
            list = JSON.parse(cached)
        } catch {
            // 缓存内容坏掉就当没命中，重新取一份，别让格式问题把签到整批打断
            list = null
        }
    }
    if (!list) {
        list = await loader()
        if (!Array.isArray(list) || !list.length) return ""
        const ttl = Number(moment().endOf('month').format("X")) - Number(moment().format("X"))
        await redis.setEx(signAwardKey(forumName), ttl, JSON.stringify(list))
    }
    const award = list[n - 1]
    return award?.name && award?.cnt ? `${award.name}*${award.cnt}` : ""
}

/**
 * 把 yaml 解析结果展平成「米游社账号」列表，按 stuid 去重
 *
 * yaml 的 key 是游戏 uid，同一米游社账号下的原神/星铁/绝区零各占一条，
 * 但它们共享同一个 stuid 和 stoken，米游币签到也是账号级的。
 * 不去重就会对同一账号反复查状态：第一次签成功，后面几次拿到的都是
 * 「任务已完成」，请求全白打、日志也翻倍。
 *
 * 抽成独立函数是为了能直接测：回归里用真实 yaml 断言去重后的账号数。
 */
export function flattenStokenAccounts(stoken) {
    const accounts = []
    const seen = new Set()
    for (const file of stoken || []) {
        for (const uid in file) {
            if (uid[0] * 1 > 5) continue
            const data = file[uid]
            if (!data) continue
            const key = String(data.stuid || uid)
            if (seen.has(key)) continue
            seen.add(key)
            accounts.push({ user_id: data.userId, uid })
        }
    }
    return accounts
}

/**
 * 按米游社通行证 id 去重每日签到名单
 *
 * 同一个米游社账号可能被两个身份各绑一份：换到官方机器人之前留在真 QQ 号下的那份，
 * 和后来扫码存在 openid 名下的那份。两边 ltuid 相同，不去重就是同一批角色一轮签两遍：
 * 第一遍签到成功，第二遍全部读到「今日已签到」，把「已签」统计灌成假数字，
 * 耗时也翻倍（12-08 那轮 16 个用户里有 4 个就是这种情况）。
 *
 * 拿不到 ltuid 的条目原样保留 —— 旧版 NoteCookie 路径没有这个字段，不能凭 qq 猜。
 * 两个身份各自的指令都不受影响，只是签到不再重复跑。
 *
 * 保留哪一份不看身份类型（真 QQ 号 / openid 都可能只有一份，也都能单独用），
 * 而是看凭据完整度：有 ck 的优先，其次有 stoken 的（能自动换 ck 自愈）。
 * 只按「先出现的那份」留会有风险——先注册的老数据 ck 可能早就空了，
 * 而后扫码写的那份是好的，留错就会让这个账号当天直接签不成。
 *
 * @param {object} userIdList 签到名单
 * @param {string[]} keys 名单的键
 * @returns {{keys: string[], skipped: number}} 去重后的键 + 被跳过的条数
 */
export function dedupeSignUsers(userIdList, keys) {
    const credScore = (key) => {
        const item = userIdList?.[key] || {}
        return (String(item.ck || "").trim() ? 2 : 0) + (String(item.stoken || "").trim() ? 1 : 0)
    }
    const best = new Map()
    let skipped = 0
    for (const key of keys || []) {
        const ltuid = String(userIdList?.[key]?.ltuid || "")
        if (!ltuid) continue
        const prev = best.get(ltuid)
        if (prev === undefined) {
            best.set(ltuid, key)
            continue
        }
        skipped++
        if (credScore(key) > credScore(prev)) best.set(ltuid, key)
    }
    const chosen = new Set(best.values())
    const kept = []
    for (const key of keys || []) {
        const ltuid = String(userIdList?.[key]?.ltuid || "")
        if (!ltuid) {
            kept.push(key)
            continue
        }
        if (chosen.has(key)) kept.push(key)
    }
    return { keys: kept, skipped }
}

/** 配置文件 */
export default class user {
    constructor(e) {
        this.e = e;
        this.stokenPath = `./plugins/${plugin}/data/yaml/`
        this.yunPath = `./plugins/${plugin}/data/yunToken/`;
        Data.createDir("", this.yunPath, false)
        this.ForumData = Data.readJSON(`${_path}/plugins/xiaoyao-cvs-plugin/defSet/json`, "mys")
        this.configSign = gsCfg.getfileYaml(`${_path}/plugins/xiaoyao-cvs-plugin/config/`, "config");
        // 游戏签到开关：新格式 signGames 优先，旧配置 signlist 自动兼容
        this.configSign.signlist = resolveEnabledGames(this.configSign)
        this.getToken = this.configSign.getToken || ''
        this.getyunToken(this.e)
    }

    async getCkData() {
        let sumData = {};
        let yunres = await this.cloudSeach();
        let yundata = yunres.data
        if (yunres.retcode === 0) {
            sumData["云原神"] = {
                "今日可获取": yundata?.coin?.free_coin_num,
                "米云币": yundata?.coin?.coin_num,
                "免费时长": yundata?.free_time?.free_time,
                "总时长": yundata.total_time
            }
        }
        let mysres = await this.bbsSeachSign();
        if (mysres.retcode === 0) {
            sumData["米游社"] = {
                "米游币任务": mysres.data.can_get_points != 0 ? "未完成" : "已完成",
                "米游币余额": mysres.data.total_points,
                "今日剩余可获取": mysres.data.can_get_points
            }
        }
        let resSign = await this.multiSign(this.ForumData, false, true);
        if (resSign?.upData) {
            for (let item of resSign?.upData) {
                let num = lodash.random(0, 9999);
                item.upName = item.upName == "原神" ? "ys" : item.upName == "崩坏3" ? "bh3" : item.upName ==
                    "崩坏2" ? "bh2" : item.upName == "未定事件簿" ? "wdy" : item.upName
                sumData[item.upName + "" + num] = {
                    "uid": item.game_uid,
                    "游戏昵称": item.nickname,
                    "等级": item.level,
                    "今日签到": item.is_sign ? "已签到" : "未签到",
                    "累计签到": item.total_sign_day + "天",
                    "今天奖励": item.awards
                }
            }
        }
        return sumData;
    }

    async getData(type, data = {}, isck = true) {
        if (isck) {
            await this.cookie(this.e)
        }
        this.miHoYoApi = new miHoYoApi(this.e);
        let res = await this.miHoYoApi.getData(type, data)
        // 命中登录失效时先试着自己救一次：stoken 通常还是好的，只是 cookie 过期了。
        // 刷新成功就重发这一个请求，失败再让上层走原有的分档提示
        if (failKind(res?.retcode) === 'cookie') {
            const retried = await this.tryRefreshAndRetry(type, data)
            if (retried) return retried
        }
        return res
    }

    /**
     * 用本地 stoken 换一份新 ck，成功则重发一次原请求
     *
     * 重发不走 getData，而是直接调 miHoYoApi，这样「重发」这件事本身不会再触发刷新，
     * 天然只有一个回合，不用往业务参数里塞标记位
     * @returns {Promise<object|false>} 重发的响应；救不回来返回 false
     */
    async tryRefreshAndRetry(type, data) {
        try {
            const uid = this.e?.uid || this.e?.user?.getUid?.('gs') || ''
            const r = await refreshCk(this.e.user_id, uid)
            if (!r.ck) {
                // 换不出来：只有明确失效才值得让用户重扫；校验被拒与账号无关，保留凭据
                if (r.stokenDead) Bot.logger.warn(`[ck自愈] stoken 已失效 qq:${this.e.user_id}：${r.reason}`)
                else if (r.kind === "invalid") Bot.logger.warn(`[ck自愈] 换取被接口校验拒绝（非凭据失效，保留凭据）qq:${this.e.user_id}：${r.reason}`)
                else Bot.logger.mark(`[ck自愈] 刷新未成功（保留凭据）qq:${this.e.user_id}：${r.reason}`)
                return false
            }
            Bot.logger.mark(`[ck自愈] 已换新 ck 并重发 ${type} qq:${this.e.user_id}`)
            applyToUser(this.e, r.ck)
            saveRefreshedCk(this.e.user_id, r.ck, r.ltoken)
            const api = new miHoYoApi(this.e)
            const retryRes = await api.getData(type, data)
            return retryRes || false
        } catch (err) {
            Bot.logger.mark(`[ck自愈] 异常 qq:${this.e.user_id}：${err.message}`)
            return false
        }
    }

    async multiSign(forumData, isCk = false, queryOnly = false) {
        let upData = [],
            message = '';
        // 全部游戏都被关掉时，定时任务每个账号都会走到这里。
        // 只在手动签到（没有 allSign）时回一句，批量场景静默，免得刷一屏同样的提示。
        // 查询模式不受开关影响：全关也要能看各游戏今天签没签
        if (!queryOnly && !this.configSign.signlist.length) {
            return {
                message: this.allSign ? "" : "所有游戏的签到都已关闭（锅巴面板「游戏签到」里可以重新打开）",
                upData
            }
        }
        if (isCk) {
            await this.cookie(this.e)
        }
        // 本账号的不签名单：整游戏不签（games）/ 指定角色不签（uids）
        const ban = getBan(this.e?.user_id)
        for (let forum of forumData) {
            // 大别野这类社区版块不是游戏，没有游戏内签到，跳过
            if (forum.game === false) {
                continue;
            }
            if (!queryOnly && !(this.configSign.signlist.includes(forum.name))) {
                continue;
            }
            // 整个游戏都设成不签：连 userGameInfo 都不查。
            // 这一步才是真正省时间的地方——每个版块原本要固定等 3 秒加一次请求
            if (ban.games.has(forum.name)) {
                message += `${forum.name}：已设置不签这个游戏，跳过\n`
                continue
            }
            // 计数桶比版块少一个，下面 allSign[forum.name].x++ 就会抛
            // 「Cannot read properties of undefined」并打断整个签到任务
            // （06:15 那次就是这样：星布谷地的桶没跟上，所有账号一个都没签成）。
            // 这里按需补桶，以后再新版块也不会因为漏加桶而崩
            if (this.allSign && !this.allSign[forum.name]) {
                this.allSign[forum.name] = { bindGame: 0, sign: 0, isSign: 0, error: 0, skip: 0 }
            }
            let res
            try {
                message += `**${forum.name}**\n`
                res = await this.getData("userGameInfo", forum, false)
                await utils.sleepAsync(3000) //等几毫秒免得请求太频繁了
                if (res?.retcode === -100) {
                    // 定时任务顺手清理：这个账号的 ck 已经过期，留着只会每天被遍历、
                    // 每天报一次失效。手动指令不删，避免用户操作到一半绑定突然消失
                    const cleaned = await this.cleanDeadCk()
                    message = `用户：${this.e.user_id}：cookie失效` +
                        (cleaned ? `（已清理，需重新发送【#扫码绑定】）` : "")
                    return {
                        message,
                        upData
                    };
                }
                // 限额是账号级的，后续游戏也一样查不出来，直接告诉用户，
                // 不要落到下面的「未绑定」分支误报
                if (failKind(res?.retcode) === 'limit') {
                    message += `签到: 米游社今日查询次数已达上限，请明天再试\n`;
                    return {
                        message,
                        upData
                    };
                }
                // 网络抖动（res 为 false）或其它 retcode 时没有 data，别误报成「未绑定」
                if (!res?.data && res?.retcode !== 0) {
                    message += `签到: 米游社接口异常（retcode:${res?.retcode ?? "-"}），本次跳过\n`;
                    continue;
                }
                if (res?.data?.list?.length === 0 || !res?.data?.list) {
                    message += `签到: 未绑定${forum.name}信息\n`;
                    if (this.allSign) {
                        this.allSign[forum.name].bindGame++;
                    }
                    await utils.randomSleepAsync()
                    continue;
                }
                // 这个游戏下被设成不签的角色，在发状态查询前就跳过：状态、奖励、签到三笔请求全省
                const bannedUid = ban.uids.get(forum.name)
                const bannedCount = bannedUid
                    ? res.data.list.filter(x => bannedUid.has(String(x.game_uid))).length
                    : 0
                message += `${forum.name}共计${res?.data?.list.length}个账号` +
                    (bannedCount ? `（其中 ${bannedCount} 个已设置不签）` : "") + `\n`;

                for (let item of res?.data?.list) {
                    if (bannedUid?.has(String(item.game_uid))) {
                        if (this.allSign) {
                            this.allSign[forum.name].skip++
                        }
                        message += `${item.nickname}-${item.game_uid}：已设置不签，跳过\n`
                        continue
                    }
                    let data = Object.assign({}, forum, item)
                    item.is_sign = true;
                    item.upName = forum.name
                    // 当日已签的直接读缓存：天数来自签到时的记录，奖励来自月度奖励表，
                    // 两个都命中就完全不用发请求。第二轮起的定时任务基本全走这条路
                    const cachedDay = Number(await redis.get(signDayKey(forum.name, item.game_uid)) || 0)
                    if (cachedDay) {
                        if (this.allSign) {
                            this.allSign[forum.name].isSign++;
                        }
                        item.total_sign_day = cachedDay
                        item.awards = await signAwardText(forum.name, cachedDay, async () => {
                            const h = await this.getData("home", data, false)
                            return h?.data?.awards
                        })
                        message += `${item.nickname}-${item.game_uid}：今日已签到` +
                            (item.awards ? `，第${cachedDay}天奖励：${item.awards}` : "") + "~\n"
                        upData.push(item)
                        continue
                    }
                    res = await this.getData("isSign", data, false)
                    await utils.sleepAsync(500)
                    // 活动关闭、或配置里的活动 id 已过期，都会返回这个码。
                    // 日志里留一条，方便日后区分「真维护」和「活动换 id 了」
                    if (res?.retcode === -500007) {
                        Bot.logger.warn(`[签到]${forum.name} 返回 -500007（${res?.message || "维护中"}），跳过`)
                        message += `${item.nickname}-${item.game_uid}：活动维护中，暂不可签到\n`
                        continue
                    }
                    // 查询模式：只读状态和奖励，绝不发签到请求，也不写签到缓存
                    if (queryOnly) {
                        if (!res || res.retcode !== 0 || !res.data) {
                            message += `${item.nickname}-${item.game_uid}：状态查询失败（${res?.message || "接口无响应"}）\n`
                            await utils.randomSleepAsync()
                            continue
                        }
                        item.total_sign_day = res.data.total_sign_day
                        item.is_sign = !!res.data.is_sign
                        item.awards = item.is_sign
                            ? await signAwardText(forum.name, item.total_sign_day, async () => {
                                const h = await this.getData("home", data, false)
                                return h?.data?.awards
                            })
                            : ""
                        message += `${item.nickname}-${item.game_uid}：今日${item.is_sign ? "已签到" : "未签到"}` +
                            (item.awards ? `，奖励：${item.awards}` : "") + "\n"
                        upData.push(item)
                        await utils.randomSleepAsync()
                        continue
                    }
                    item.total_sign_day = res?.data?.total_sign_day
                    // 接口说已签：文案留到取完奖励再拼，顺便把天数写进当日缓存，
                    // 下一轮这个号就不会再发状态查询了
                    let alreadySigned = !!res?.data?.is_sign
                    if (alreadySigned) {
                        if (this.allSign) {
                            this.allSign[forum.name].isSign++;
                        }
                        if (item.total_sign_day) {
                            await redis.setEx(
                                signDayKey(forum.name, item.game_uid),
                                secondsToDayEnd(),
                                String(item.total_sign_day)
                            )
                        }
                    } else {
                        let signMsg = '';
                        for (let i = 0; i < 2; i++) { //循环请求
                            await utils.sleepAsync(2000)
                            res = await this.getData("sign", data, false)
                            if (res?.data?.gt) {
                                let validate = await this.geetest(res.data)
                                if (validate) {
                                    let header = {}
                                    header["x-rpc-challenge"] = res["data"]["challenge"]
                                    header["x-rpc-validate"] = validate
                                    header["x-rpc-seccode"] = `${validate}|jordan`
                                    data.headers = header
                                    res = await this.getData("sign", data, false)
                                    if (!res?.data?.gt) {
                                        if (this.allSign) {
                                            this.allSign[forum.name].sign++;
                                        }
                                        signMsg = `${item.nickname}-${item.game_uid}:验证码签到成功~\n`
                                        item.total_sign_day++;
                                        break;
                                    } else {
                                        if (this.allSign) {
                                            this.allSign[forum.name].error++;
                                        }
                                        item.is_sign = false;
                                        signMsg =
                                            `${item.nickname}-${item.game_uid}:签到出现验证码~\n请晚点后重试，或者手动上米游社签到\n`;
                                    }
                                } else {
                                    if (this.allSign) {
                                        this.allSign[forum.name].error++;
                                    }
                                    signMsg = `${item.nickname}-${item.game_uid}:验证码失败~\n`
                                }

                            } else if ([429, 503].includes(res?.httpStatus) || String(res?.message || "").includes("Too Many Requests")) {
                                // 限流不是签到成功：原来没区分，会把 429 也算成「签到成功」并 ++，
                                // 汇总里看着全绿，实际一个都没签上。等一会儿再来一次。
                                // 判断条件补上 httpStatus：mihoyoApi 现在会把 429/503 变成带
                                // httpStatus 的对象返回，只认文案的话一旦服务端换了措辞就失效
                                if (i < 1) {
                                    Bot.logger.mark(`[签到]${forum.name} 请求被限流，30 秒后重试`)
                                    await utils.sleepAsync(30000)
                                    continue
                                }
                                if (this.allSign) {
                                    this.allSign[forum.name].error++;
                                }
                                item.is_sign = false;
                                signMsg = `${item.nickname}-${item.game_uid}：请求过于频繁，签到未成功，请稍后重试\n`
                            } else if (!res || res.retcode !== 0) {
                                // getData 请求失败时返回的是 false，或者返回了 retcode 非 0 的响应。
                                // 原来这两种情况都落进下面的 else 当成功处理：计数 ++、
                                // total_sign_day ++，文案里拼出「：undefined」。
                                // 结果汇总看着全绿，实际一个号都没签上，比直接报错更难发现。
                                if (i < 1) {
                                    continue
                                }
                                if (this.allSign) {
                                    this.allSign[forum.name].error++;
                                }
                                item.is_sign = false;
                                signMsg = `${item.nickname}-${item.game_uid}：签到失败（${res?.message || "接口无响应"}）\n`
                            } else {
                                if (this.allSign) {
                                    this.allSign[forum.name].sign++;
                                }
                                item.total_sign_day++;
                                signMsg =
                                    `${item.nickname}-${item.game_uid}：${res.message == "OK" ? "签到成功" : res.message}\n`
                                break;
                            }
                        }
                        message += signMsg
                    }
                    // 奖励表整月不变，走月度缓存；已签的号这里通常零请求
                    item.awards = await signAwardText(forum.name, item.total_sign_day, async () => {
                        const h = await this.getData("home", data, false)
                        return h?.data?.awards
                    })
                    // 刚签成功的也写当日缓存，下一轮直接跳过状态查询
                    if (!alreadySigned && item.is_sign && item.total_sign_day) {
                        await redis.setEx(
                            signDayKey(forum.name, item.game_uid),
                            secondsToDayEnd(),
                            String(item.total_sign_day)
                        )
                    }
                    if (alreadySigned) {
                        message += `${item.nickname}-${item.game_uid}：今日已签到` +
                            (item.awards ? `，第${item.total_sign_day}天奖励：${item.awards}` : "") + "~\n"
                    } else if (item.is_sign && item.awards) {
                        message += `　└ 第${item.total_sign_day}天奖励：${item.awards}\n`
                    }
                    upData.push(item)
                    await utils.randomSleepAsync()
                }
            } catch (e) {
                if (this.allSign) {
                    this.allSign[forum.name].error++;
                }
                Bot.logger.error(`${forum.name} 签到失败 [${res?.message}]`);
                message += `签到失败: [${res?.message}]\n`;
            }
        }
        return {
            message,
            upData
        }
    }

    /**
     * 清理已经彻底失效的米游社账号绑定
     *
     * 只删「这一个 ltuid 的凭据」，同 qq 下的其他账号原样保留：
     * 删除交给 NoteUser.delMysUser，Users.ltuids 由框架拿自己的内存列表重算。
     * 这里不拼这个字段——手写会和 genshin 插件的内存状态打架，
     * 它下次保存时会把刚删掉的 ltuid 又写回来。
     *
     * 判死要两个独立接口都给 -100：单接口失效可能只是这次请求的时机问题，
     * 数据库里的账号又没有 yaml stoken 可以换新 ck，一旦误删只能重新扫码。
     */
    async cleanDeadCk() {
        if (!this.e?.isTask) return false
        if ((this.cleanedCk || 0) >= CLEAN_LIMIT) return false
        const qq = this.e?.user_id
        const ltuid = String(this.e?.ltuid || "")
        if (!qq || !ltuid) return false

        // 第二次确认：换一个接口再打一次，仍然判未登录才算真死
        const probe = await this.getData("bbsisSign", { name: "原神" })
        if (failKind(probe?.retcode) !== "cookie") return false

        try {
            const NoteUser = (await import(`file://${_path}/plugins/genshin/model/mys/NoteUser.js`)).default
            const noteUser = await NoteUser.create(qq)
            const before = Object.keys(noteUser?.mysUsers || {}).filter(k => noteUser.mysUsers[k])
            if (!before.includes(ltuid)) return false

            await noteUser.delMysUser(ltuid)

            // 删完回读数据库：这条必须没了，同 qq 的其他账号必须一个不少
            const gone = await hasMysUser(ltuid)
            const left = await readLtuids(qq)
            const othersKept = before.filter(k => k !== ltuid).every(k => left.includes(k))
            if (gone !== false || !othersKept) {
                Bot.logger.warn(`[清理失效ck] qq:${qq} ltuid:${ltuid} 结果与预期不一致，已停止本轮清理`)
                this.cleanedCk = CLEAN_LIMIT
                return false
            }

            // 让下次从数据库重读，挡住「还有流程攥着旧对象」
            noteUser._delCache?.()
            this.cleanedCk = (this.cleanedCk || 0) + 1
            // 记下来给汇总名单用：这条是「刚清掉」而不是「还没轮到」
            this.allSign?.deadCleaned?.push(ltuid)
            Bot.logger.mark(`[清理失效ck] qq:${qq} ltuid:${ltuid} 登录已过期，绑定已清理，需重新扫码绑定`)
            return true
        } catch (err) {
            Bot.logger.warn(`[清理失效ck] qq:${qq} ltuid:${ltuid} 失败：${err.message}`)
            return false
        }
    }

    async docHelp(type) {
        // 米游社绑定已改成扫码，旧的手动抓 cookie 教程不再适用
        if (!type.includes("云")) {
            return "绑定米游社直接发送【#扫码绑定】即可，扫码后自动写入，不用手动抓 cookie~\n换号也是同一条指令，扫完覆盖旧账号"
        }
        // 教程地址走配置 cloudDoc：默认值是一篇云原神 Token 抓取教程（腾讯文档，
        // 实测仍可打开，标题与内容对得上）。留空时才给提示，别把 undefined 发出去
        return this.configSign.cloudDoc || "教程文档暂未配置，可查看插件 README 或联系主人补充~"
    }

    /**
     * 云原神签到
     *
     * 云原神没有单独的「领取奖励」接口：当天首次登录时服务端把奖励发下来，
     * 同时生成一条弹窗通知，插件能做的只是确认（ack）这条通知。
     * 所以流程固定为「登录触发 → 等通知落库 → 查一次 → 确认」，不做轮询：
     * 通知实测约 1 秒生成，等 3 秒足够；反复查询既多发请求，也改变不了结论
     * （真的已领的账号永远查不到通知）。
     *
     * 当天幂等靠 redis 的当日标记，到期自动清掉：当天已经确认过就直接返回，
     * 手动重复触发、定时任务重入都不会再打接口。凭据文件 data/yunToken 只读不写。
     *
     * @returns {{isOk:boolean, status:"ok"|"done"|"fail", message:string}}
     */
    async cloudSign() {
        const today = yunGameDay()
        // 当天已确认过：直接给结论，不再打接口
        if (await readYunSignMark(this.e.user_id) === today) {
            return { isOk: true, status: "done", message: `今日已签（${today}）` }
        }
        // 当天首次登录：服务端会在这一步发放当日奖励。
        // 登录本身失败（token 失效、限流、网关异常）必须马上收手：
        // 继续查奖励时接口若恰好回「空列表」，会被判成今日已签并记上标记，
        // 这个账号当天就再也不会重试了。原版没有当日标记，所以能靠次日重来兜底。
        const login = await this.cloudSeach()
        if (login?.isOk === false) {
            // 失效与受限必须分开：前者要用户重新绑，后者重绑也没用
            return {
                isOk: false,
                status: "fail",
                message: login.cookieDead
                    ? "云原神 token 已失效，请重新抓包绑定（发【#云原神绑定】可看教程）"
                    : (login.message || "云原神登录失败，请稍后重试")
            }
        }
        // 会话是好的，但账号被限制：不再往下查通知。
        // 受限期间服务端不会生成弹窗，继续走「没有通知」分支会被记成「今日已签」，
        // 反而让封禁结束那天领不到；直接失败、不写当日标记，解封当天就能补上
        if (login?.isForbidden) {
            return {
                isOk: false,
                status: "fail",
                message: formatForbidden(login.forbidden)
            }
        }
        // 通知是登录后异步写的（实测约 1 秒），固定等一次再查
        await utils.sleepAsync(3000)
        let res = await this.getData("cloudReward")
        // 同上：false 不能赋属性，先兜成一份可读的失败文案再往下走
        if (!res || typeof res !== "object") {
            return {
                isOk: false,
                status: "fail",
                message: "云原神奖励接口无响应，请稍后重试"
            }
        }
        Bot.logger.mark(`\n云原神签到用户:${this.e.user_id}:[接口返回]${res.message}\n`)
        // 非 0 且没有 data：限流 / 网关异常。不在这里拦住的话会掉进下面「没有 list」的分支，
        // 被当成「您今天的奖励已经领取了」——奖励其实没领到，统计里还会记成「今日已签」
        if (res.retcode !== 0 && !res?.data) {
            return {
                isOk: false,
                status: "fail",
                message: res.timeout
                    ? "云原神奖励接口超时，请稍后重试"
                    : res.retcode == -100
                        ? "云原神 token 已失效，请重新抓包绑定（发【#云原神绑定】可看教程）"
                        : `云原神奖励接口异常（retcode:${res.retcode}${res.httpStatus ? ` HTTP ${res.httpStatus}` : ""}），请稍后重试`
            }
        }
        const list = res?.data?.list || []
        if (!list.length) {
            // 今天没有待确认的弹窗：奖励已经被 App 领过，或服务端这次不再生成。
            // 记上当日标记，当天后续再触发就直接返回，不再打接口。
            await writeYunSignMark(this.e.user_id, today)
            Bot.logger.mark(`\n云原神今日无待确认通知，按今日已签处理\n`)
            return { isOk: true, status: "done", message: "您今天的奖励已经领取了~" }
        }
        let sendMsg = ""
        let okCount = 0
        for (const item of list) {
            // id 是 19 位雪花号，服务端在 JSON 里以字符串下发（APK 侧按 long 解析）。
            // 这里必须显式转成字符串再发：一旦被当成数字，超出 2^53 会静默丢精度，
            // ack 的 id 与真实通知对不上，表现是「每条都领取失败」而日志里的 ID 看着正常。
            const rewardId = String(item.id)
            // ack 必须看 retcode：0 才算确认成功，否则这条奖励没领到
            const gamerRes = await this.getData("cloudGamer", { reward_id: rewardId })
            if (!gamerRes || typeof gamerRes !== "object" || (gamerRes.retcode !== undefined && gamerRes.retcode !== 0)) {
                sendMsg += `\n领取奖励失败,ID:${rewardId}`
                continue
            }
            okCount++
            sendMsg += `\n领取奖励,ID:${rewardId},Msg:${item.msg}`
        }
        Bot.logger.mark(`\n云原神签到用户:${this.e.user_id}:${sendMsg || "（空）"}\n`)
        if (okCount > 0) {
            await writeYunSignMark(this.e.user_id, today)
            return { isOk: true, status: "ok", message: sendMsg.trim() }
        }
        return { isOk: false, status: "fail", message: sendMsg.trim() || "云原神奖励领取失败，请稍后重试" }
    }

    /**
     * 查询云原神账号是否被限制使用（封禁 / 防沉迷）
     *
     * 返回三种结果，调用方必须分开处理：
     * - `{ forbidden: false }` 明确没被限制
     * - `{ forbidden: true, ... }` 明确被限制
     * - `null` 查不到（网络异常、接口改版、token 失效）
     *
     * 第三档不能当成「没被封」：token 失效时这个接口同样回 -100，
     * 把它当正常会把「登录失效」误报成「一切正常」。
     * @returns {Promise<{forbidden:boolean, info?:object}|null>}
     */
    async cloudForbidden() {
        const res = await this.getData("cloudForbidden")
        if (!res || typeof res !== "object" || res.retcode !== 0) return null
        const data = res.data
        if (!data || typeof data !== "object") return null
        if (data.is_forbidden !== true) return { forbidden: false }
        return { forbidden: true, info: data.forbidden_info || {} }
    }

    async cloudSeach() {
        let res = await this.getData("cloudGet")
        // getData 请求失败返回的是 false。ESM 是严格模式，给布尔值赋属性会直接抛
        // TypeError（Cannot create property 'message' on boolean 'false'），
        // 调用方连 catch 都拿不到文案，整条「云原神查询」就这么断了。
        if (!res || typeof res !== "object") {
            return {
                isOk: false,
                message: "云原神接口无响应，请稍后重试"
            }
        }
        if (res?.retcode == -100) {
            // -100 只有一个含义：会话没了。以前这里写成「token失效/防沉迷」，
            // 两种完全不同的情况被合并，用户只能靠猜该重新绑定还是该等封禁结束
            res.cookieDead = true
            res.message = "云原神 token 已失效，请重新抓包绑定（发【#云原神绑定】可看教程）"
            res.isOk = false;
        } else if (res?.retcode !== 0) {
            // 限流/网关异常时 mihoyoApi 会返回带 retcode 的对象（不再是一律 false），
            // 这里必须显式判失败：否则会落到下面的 else 被当成「查询成功」，
            // message 停在原始报文上，用户看到一串英文，比之前提示「无响应」还费解
            res.isOk = false;
            res.message = res.message || "云原神接口异常，请稍后重试"
        } else {
            res.isOk = true;
            if (res?.data?.total_time) {
                res.message =
                    `米云币:${res?.data?.coin?.coin_num},免费时长:${res?.data?.free_time?.free_time}分钟,总时长:${res?.data?.total_time}分钟`;
            }
            // 会话正常才有资格问「是不是被封了」：被封与失效是两种互斥的原因，
            // 只有这个顺序能分开，反过来（先问封禁）永远问不出结果
            const forbid = await this.cloudForbidden()
            if (forbid?.forbidden) {
                res.isForbidden = true
                res.forbidden = forbid.info
                res.message = `${res.message || ""}\n${formatForbidden(forbid.info)}`.trim()
            }
        }
        return res;
    }

    async bbsSeachSign() {
        let res = await this.getData("bbsisSign", {
            name: "原神"
        })
        if (!res?.data) {
            let retcode = res?.retcode
            res = res || {}
            // 只有 -100 才清理本地 sk；限额和风控都不动凭据
            if (failKind(retcode) === 'cookie') {
                // 走到这里说明 getData 里已经试过用 stoken 换新 ck 且没救回来。
                // 再确认一次 stoken 本身是否已死：死了才删，避免把还能用的 stoken 删掉
                const entry = findStokenEntry(this.e.user_id, this.e?.uid)
                const probe = entry ? await refreshCk(this.e.user_id, entry.stuid || entry.uid) : { ck: "" }
                if (probe.ck) {
                    // 刚刚能换出来，说明只是这次请求的时机问题，不删凭证
                    res.message = `米游社登录状态异常，已自动刷新凭据，请重新发送指令`
                } else if (probe.stokenDead && entry) {
                    res.message = `登录已过期，发送【#扫码绑定】重新扫码即可~`
                    // 只删这个账号（同一 stoken 的角色组）：同一个 QQ 的 yaml 里可能
                    // 绑了多个米游社账号，整份删会把其他还能用的账号一起清掉
                    await this.delSytk(yamlDataUrl, this.e, "stoken", false, entry.uid)
                } else if (!entry) {
                    // 找不到对应条目，没有可精确定位的目标，不动本地文件
                    res.message = `登录已过期，发送【#扫码绑定】重新扫码即可~`
                } else {
                    // 换不出来但也没被判死（接口校验被拒、网络/风控）：保留凭据，下次还能自动救
                    Bot.logger.warn(`[米游币查询] qq:${this.e.user_id}:${this.e.uid} 凭据暂无法确认（保留 stoken）：${probe.reason || "接口无响应"}`)
                    res.message = probe.kind === "invalid"
                        ? `米游社接口校验被拒（${probe.retcode ?? "-"}），与账号登录状态无关，已绑定的 stoken 未受影响，请稍后或等插件更新后再试`
                        : `米游社接口异常，请稍后重试（已绑定的 stoken 未受影响）`
                }
            } else if (failKind(retcode) === 'limit') {
                res.message = `米游社今日查询次数已达上限，请明天再试（不影响已绑定的 stoken）`
            } else {
                res.message = `米游社接口异常（retcode:${retcode ?? "-"}），请稍后重试~`
            }
            res.isOk = false;
        } else {
            res.message = `当前米游币数量为：${res.data.total_points},今日剩余可获取：${res.data.can_get_points}`
            res.isOk = true;
        }
        return res;
    }

    async getbbsSign(forumData) {
        let message = '',
            challenge = '',
            res;
        try {
            res = await this.bbsSeachSign()
            if (res?.data?.can_get_points == 0) {
                return {
                    message: `签到任务已完成，无需重复签到`,
                    // 100 沿用「已签」这一档，跟签到成功的 0 区分开，
                    // 定时任务的收尾统计要靠它分类
                    retcode: 100
                }
            }
            // 米游币任务已改为各版块共享进度：任意版块签一次即可拿满当日奖励，
            // 不再需要遍历全部版块（原先 7 个版块跑完要好几分钟，也更容易撞风控）
            const forum = forumData?.[0]
            if (!forum) {
                return {
                    message: `未找到可签到的版块`,
                    retcode: -1
                }
            }
            message += `\n**${forum.name}**\n`
            res = await this.getData("bbsSign", forum, false)
            if (res?.retcode == -100) {
                return {
                    message: '登录失效',
                    retcode: -100
                }
            }
            // -10001 是签名被服务端拒（DS 盐与版本不配套），跟 stoken 无关，
            // 不能按「登录失效」处理，否则会把好账号的凭据误清
            if (res?.retcode == -10001) {
                Bot.logger.error(`[米游币签到] ${this.e.user_id}:${this.e.uid} 社区签到签名被拒 retcode:-10001`);
                return {
                    message: `${message}社区签到: 米游社接口校验已变更，签到暂不可用（-10001），等插件更新\n`,
                    retcode: -10001
                }
            }
            // 限流 / 网关异常 / 其它错误码：没有 data 且不是验证码流程。
            // 以前这类会一路落到下面的「按文案分类」，报文里只要带点内容就被当成
            // 「签到成功」——统计全绿、实际一个都没签上。1034 要留给下面的验证码分支
            if (res?.retcode !== 0 && res?.retcode !== 1034 && !res?.data) {
                return {
                    message: `${message}社区签到: 接口异常（retcode:${res?.retcode ?? "-"}${res?.httpStatus ? ` HTTP ${res.httpStatus}` : ""}），稍后重试\n`,
                    retcode: -1
                }
            }
            // 正常路径原来只返回 message、不返回 retcode，收尾统计用
            // `retcode === 0` 判成功，于是「签到成功」全被记成失败。
            // 这里必须把结果码带出去：0=本次签到完成，100=今天已经签过，
            // 1034=验证码没过，-1=其它异常
            const rawMsg = String(res?.message ?? "").trim()
            let retcode = 0
            if (res?.retcode == 1034) {
                challenge = await this.bbsGeetest()
                if (challenge) {
                    forum["headers"] = {
                        "x-rpc-challenge": challenge
                    }
                    res = await this.getData("bbsSign", forum, false)
                    if (res?.retcode == 1034) {
                        message += `社区签到: 验证码失败\n`;
                        retcode = 1034
                    } else {
                        message += `社区签到: 验证码成功\n`;
                    }
                } else {
                    message += `社区签到: 验证码失败\n`;
                    retcode = 1034
                }
            } else {
                // 已签过的时候米游社回 retcode 0 但文案为空（同时跑签到的插件
                // 抢先时会这样）。这种不是失败，单独记成「已签」，
                // 否则日志里显示 [] 像出错、统计里又把它算成失败
                if (!rawMsg) retcode = 100
                message += `社区签到: ${rawMsg || "已签"}\n`;
            }
            Bot.logger.mark(`${this.e.user_id}:${this.e.uid}:${forum.name} 社区签到结果: [${rawMsg || (retcode === 100 ? "已签" : "验证码失败")}]`);
            return {
                message,
                retcode
            }
        } catch (ex) {
            Bot.logger.error(`出问题了：${ex}`);
            message += `${this.e.user_id}获取米游币异常\n`;
            // 抛错一定是失败，不能落回默认的成功码
            return {
                message,
                retcode: -1
            }
        }
    }

    async signTask(e = "") {
        let mul = e;
        //暂不支持多个uid签到
        Bot.logger.mark(`开始米社签到任务`);
        let isAllSign = this.configSign.isAllSign
        let userIdList = [];
        let dir = './data/MysCookie/'
        if (isV3) {
            if (!fs.existsSync(dir)) {
                let NoteUser = (await import(`file://${_path}/plugins/genshin/model/mys/NoteUser.js`)).default
                // 同一个 qq 下有多个米游社账号时要拆成多条，键必须唯一。
                // 原来用 lodash.sample('abc...z', 4) 取 4 个随机字母当后缀，但
                // sample 的第二个参数对字符串是无效的，只会返回 1 个字符，
                // 于是后缀碰撞概率 1/26 —— 一旦撞上，后一个账号直接把前一个覆盖掉，
                // 表现成「明明绑了 3 个号，签到只跑了 2 个」，而且随机、难复现。
                // 改成按 qq 自增序号，绝对不重复。
                const dupCount = new Map()
                await NoteUser.forEach(async (user) => {
                    await user.eachMysUser(async (mys) => {
                        let { qq } = user
                        let { ck, ltuid, device_id } = mys
                        const n = (dupCount.get(String(qq)) || 0) + 1
                        dupCount.set(String(qq), n)
                        // 第一个账号沿用原键，后面的加 `#序号` 区分
                        const key = n === 1 ? String(qq) : `${qq}#${n}`
                        userIdList[key] = {
                            qq, ck, device_id,
                            ltuid,
                        }
                    })
                })
            } else {
                userIdList = (await gsCfg.getBingAllCk()).ckQQ
            }
        } else {
            userIdList = NoteCookie;
        }
        if (mysTask) {
            // e 在定时任务重入时是空串，直接 e.reply 会崩
            e?.reply?.(`米社自动签到任务进行中，请勿重复触发指令` +
                (mysTaskState.left > 0
                    ? `\n当前剩余【${mysTaskState.left}】个账号\n预计【${mysTaskState.finishAt}】完成`
                    : ""))
            return false
        }
        mysTask = true;
        try {
            let userIdkeys = Object.keys(userIdList);
            // 同一米游社账号被两个身份各绑一份（真 QQ 号 + QQBot openid）时 ltuid 相同，
            // 不去重就是同一批角色一轮签两遍：第一遍成功，第二遍全成「今日已签到」，
            // 「已签」数直接翻倍，耗时也多一倍
            const dedupe = dedupeSignUsers(userIdList, userIdkeys)
            if (dedupe.skipped) {
                Bot.logger.mark(`[签到] 同一通行证重复绑定 ${dedupe.skipped} 个，本次每个账号只签一次`)
            }
            userIdkeys = dedupe.keys
            let tips = ['开始米社签到任务']
            // 一个游戏都没勾时这一趟什么都不签。定时任务是每天自己跑一次，
            // 不说明的话用户只会觉得「今天怎么没签到」，翻日志也看不出原因
            if (!this.configSign.signlist?.length) {
                tips.push('\n⚠ 游戏签到开关全部关闭（锅巴 → 游戏签到），本轮不签任何游戏')
                Bot.logger.warn('[签到] 游戏签到开关全部关闭，本轮不签任何游戏')
            }
            // 实测 12-07（19 人）69 秒/人、12-08（16 人）84 秒/人：每个版块固定要等 3 秒
            // （7 个版块就 21 秒），再叠加逐角色的签到请求。原来按 45 秒/人 估，
            // 16 人的任务比预告晚了 10 分钟。定时任务开始前还会随机等 1~20 秒。
            let time = userIdkeys.length * 90 + 5 + (mul ? 0 : 10)
            let finishTime = moment().add(time, 's').format('MM-DD HH:mm:ss')
            tips.push(`\n签到用户：${userIdkeys.length}个`)
            tips.push(`\n预计需要：${this.countTime(time)}`)
            if (time > 120) {
                tips.push(`\n完成时间：${finishTime}`)
            }
            Bot.logger.mark(`签到用户:${userIdkeys.length}个，预计需要${this.countTime(time)} ${finishTime} 完成`)
            // 重复触发时靠它报「还剩几个、几点完成」，不再只回一句「进行中」
            mysTaskState = { left: userIdkeys.length, finishAt: finishTime }
            if (mul) {
                await this.e.reply(tips)
                if (this.e.msg.includes('force')) this.force = true
            } else {
                await utils.relpyPrivate(await gsCfg.getMasterIds(), tips)
                await utils.sleepAsync(lodash.random(1, 20) * 1000)
            }
            let _reply = e.reply
            let msg = e?.msg;
            this.cleanedCk = 0
            // 推送里的版块名单以前是手写的 5 个，绝区零和星布谷地虽然建了计数桶，
            // 却永远进不了这份名单，签到结果看着像没签这两家。
            // 现在直接按本次实际要签的 signlist 生成，以后加新游戏不用再改这里
            let signModels = lodash.uniq(this.configSign.signlist)
                .filter(name => lodash.some(this.ForumData, v => v.name === name && v.game !== false))
            this.allSign = {
                findModel: signModels,
                dead: [],
                // 本轮真正删掉绑定的 ltuid：名单要区分「刚清掉」和「还没轮到」，
                // 否则刚清掉的号还挂着「需重新 #扫码绑定」，看着像没清理
                deadCleaned: [],
                sendReply() {
                    let msg = ""
                    for (let item of this.findModel) {
                        msg +=
                            `**${item}**\n已签：${this[item].isSign}\n签到成功：${this[item].sign}\n未绑定信息：${this[item].bindGame}\n签到失败异常：${this[item].error}\n`
                        // 只有真的设置过不签才多印这一行，没设置的账号汇总仍是原来的四行
                        if (this[item].skip) msg += `已跳过：${this[item].skip}\n`
                    }
                    if (this.dead.length) {
                        const cleanedSet = new Set(this.deadCleaned.map(String))
                        const pending = this.dead.filter(x => !cleanedSet.has(String(x.ltuid))).length
                        msg += `**失效账号**（需重新 #扫码绑定）\n`
                        msg += this.dead
                            // 这里可能是 QQ 号，也可能是扫码用户的 OpenID（一串 42 位的字符）。
                            // OpenID 截掉后半段就既不是 QQ 也不是完整标识，反而对不上是谁，
                            // 所以原样显示——和日志、data/yaml 里的文件名保持同一个值
                            .map((x, i) => {
                                const done = cleanedSet.has(String(x.ltuid))
                                return `${i + 1}. ${x.qq}${x.ltuid ? `（${x.ltuid}）` : ""} ${done ? "已清理" : "待清理"}`
                            })
                            .join("\n") + "\n"
                        // 每轮有清理上限，说清楚还剩几个，不然只看到「怎么还有这么多」
                        msg += `本轮已清理 ${cleanedSet.size} 个，仍有 ${pending} 个待清理`
                        if (pending > 0) msg += `（每轮最多清 ${CLEAN_LIMIT} 个，下一轮继续）`
                        msg += "\n"
                    }
                    return msg
                }
            }
            // 桶按同一份名单建，推送的版块和实际统计的版块不会各说各话
            for (let name of signModels) {
                this.allSign[name] = { bindGame: 0, sign: 0, isSign: 0, error: 0, skip: 0 }
            }
            for (let qq of userIdkeys) {
                // 每处理完一个就减一，重复触发时能看到真实剩余数
                mysTaskState.left = Math.max(0, mysTaskState.left - 1)
                // 这里的 qq 是 userIdList 的键，可能带 `#序号`（同 qq 多账号）
                // 或历史遗留的空白后缀。真实的 user_id 优先取 value 里存的 qq，
                // 否则直接拿键当 user_id 会把「12345#2」当成 QQ 号去查凭据，必然查不到
                let user_id = String(userIdList[qq]?.qq || qq).replace(/\s+(?:n$)?/gi, '');
                let ltuid=userIdList[qq]?.ltuid
                let e = {
                    user_id,
                    qq: user_id,
                    isTask: true,
                    uid: userIdList[qq].uid,
                    // 清理失效账号要用它定位「是哪一条绑定」，缺了就只能跳过清理
                    ltuid,
                    cookie: userIdList[qq].cookie || userIdList[qq].ck,
                };
                if (msg) {
                    // 范围前缀「全部账号」和任务名一起剥掉，剩下必须是空串→全部版块；
                    // 不能留下「#」或「账号米游」这种残渣，getDataList 会当成板块名找不回来
                    e.msg = msg.replace(/全部账号|全部|签到|米社|米游|账号|#/g, "") || "全部"
                } else {
                    e.msg = "全部"
                }
                Bot.logger.mark(`正在为qq:${user_id},通行证id:${ltuid}米社签到中...`);

                this.e = e;
                let res = await this.multiSign(this.getDataList(e.msg));
                Bot.logger.mark(`${res.message}`)
                // 失效账号单独攒起来，收尾时汇总成一份名单：
                // 原来这些信息散在几十条逐账号日志里，翻日志才知道哪个号要重扫
                if (String(res?.message || "").includes("cookie失效")
                    && !this.allSign.dead.some(x => x.ltuid === ltuid && x.qq === user_id)) {
                    this.allSign.dead.push({ qq: user_id, ltuid })
                }
                e.reply = (msg) => {
                    if (!isAllSign || mul) {
                        return;
                    }
                    if (msg.includes("OK")) {
                        utils.relpyPrivate(user_id, msg + "\n自动签到成功");
                    }
                };
                e.reply(res.message)
                await utils.sleepAsync(15000);
            }
            msg = `米社签到任务完成\n` + this.allSign.sendReply()
            Bot.logger.mark(msg);
            // 外部推送是旁路：内部全部 try/catch，不会抛，也不用 await ——
            // 不能让微信/钉钉的响应速度拖住签到锁的释放。
            // 定时任务攒到三个都跑完再合成一条（省 Server酱 这类渠道的每日额度），
            // 手动触发则立刻发，否则要等到明天才收到自己刚触发那一轮的结果
            void queueSignPush("sign", msg, { immediate: !!mul })
            if (mul) {
                _reply(msg)
            } else {
                await utils.relpyPrivate(await gsCfg.getMasterIds(), msg)
            }
        } finally {
            // 必须放在 finally：中途抛错时也要释放锁，否则后续签到会被一直拦住。
            // 进度也跟着清空，否则下一轮会拿上一轮的残留数字回「还剩 N 个」
            mysTask = false;
            mysTaskState = { left: 0, finishAt: "" };
        }
    }

    async cloudTask(e = "") {
        let mul = e;
        Bot.logger.mark(`云原神签到任务开始`);
        let files = fs.readdirSync(this.yunPath).filter(file => file.endsWith('.yaml'))
        if (files.length == 0) {
            // 没账号也要上报一次空结果：合并推送要等三个任务都到齐，
            // 少了这条就只能等兜底定时器，汇总会被拖到几小时后
            void queueSignPush("cloud", "", { immediate: !!mul })
            return;
        }
        let isCloudSignMsg = this.configSign.isCloudSignMsg
        let userIdList = (files.join(",").replace(/.yaml/g, "").split(","))
        if (cloudTask) {
            // 定时任务走的是 signTask("cloud") → cloudTask("")，e 是空串，
            // 直接 e.reply(...) 会抛 TypeError（e.reply is not a function），
            // 结果是「守卫自己崩了」，而不是安静地跳过这一轮。
            // signTask / bbsTask 都用 e?.reply?.()，这里保持一致。
            e?.reply?.(`云原神自动签到任务进行中，请勿重复触发指令`)
            return false
        }
        let tips = ['开始云原神签到任务']
        // 实测 1 个账号 31 秒：签到请求不到 1 秒，每账号固定等 3 秒（通知落库）
        // 加收尾 10 秒，再加开始前的 1~20 秒随机等待。旧公式按 3.5 秒/账号，
        // 永远显示「8 秒完成」。
        let time = userIdList.length * 13 + 5 + (mul ? 0 : 15)
        let finishTime = moment().add(time, 's').format('MM-DD HH:mm:ss')
        tips.push(`\n签到用户：${userIdList.length}个`)
        tips.push(`\n预计需要：${this.countTime(time)}`)
        if (time > 120) {
            tips.push(`\n完成时间：${finishTime}`)
        }
        Bot.logger.mark(`签到用户:${userIdList.length}个，预计需要${this.countTime(time)} ${finishTime} 完成`)
        if (mul) {
            await this.e.reply(tips)
        } else {
            await utils.relpyPrivate(await gsCfg.getMasterIds(), tips)
            await utils.sleepAsync(lodash.random(1, 20) * 1000)
        }
        cloudTask = true;
        try {
            let _reply = e.reply
            // cloudSign 返回结构化 status：ok=本轮确认到奖励、done=今天已经领过、fail=其余
            let stat = { ok: 0, done: 0, fail: 0, failList: [] }
            for (let qq of userIdList) {
                let user_id = qq;
                let e = {
                    user_id,
                    qq,
                    isTask: true
                };
                Bot.logger.mark(`正在为qq${user_id}云原神签到中...`);
                e.msg = "全部"
                e.reply = (msg) => {
                    if (!isCloudSignMsg || mul) {
                        return;
                    }
                    // 只有本轮真的确认到奖励（status=ok）才发「自动签到成功」，
                    // 当天已签、失败都不该再推一条
                    if (e.signStatus === "ok") {
                        utils.relpyPrivate(qq, msg + "\n云原神自动签到成功");
                    }
                };
                this.e = e
                await this.getyunToken(e)
                let res = await this.cloudSign();
                e.signStatus = res.status
                this.e.reply(res.message)
                if (res.status === "ok") stat.ok++
                else if (res.status === "done") stat.done++
                else {
                    stat.fail++
                    if (stat.failList.length < 10) stat.failList.push(String(user_id))
                }
                await utils.sleepAsync(10000);
            }
            let msg = `云原神签到任务完成`
            msg += `\n账号：${userIdList.length}个`
            msg += `\n签到成功：${stat.ok}\n今日已签：${stat.done}\n失败：${stat.fail}`
            if (stat.failList.length) msg += `\n失败账号：${stat.failList.join("、")}`
            Bot.logger.mark(msg);
            void queueSignPush("cloud", msg, { immediate: !!mul })
            if (mul) {
                _reply(msg)
            } else {
                await utils.relpyPrivate(await gsCfg.getMasterIds(), msg)
            }
        } finally {
            // 必须放在 finally：中途抛错时也要释放锁，否则后续签到会被一直拦住
            cloudTask = false;
        }
    }

    countTime(time) {
        let hour = Math.floor((time / 3600) % 24)
        let min = Math.floor((time / 60) % 60)
        let sec = Math.floor(time % 60)
        let msg = ''
        if (hour > 0) msg += `${hour}小时`
        if (min > 0) msg += `${min}分钟`
        if (sec > 0) msg += `${sec}秒`
        return msg
    }

    async bbsTask(e = "") {
        let mul = e;
        Bot.logger.mark(`开始米社米币签到任务`);
        let stoken = await gsCfg.getBingStoken();
        let isPushSign = this.configSign.isPushSign
        // 按米游社账号（stuid）去重，一个账号只签一次
        let accounts = flattenStokenAccounts(stoken)
        let qqCount = new Set(accounts.map(x => String(x.user_id))).size
        if (bbsTask) {
            e?.reply?.(`米游币自动签到任务进行中，请勿重复触发指令`)
            return false
        }
        let tips = ['开始米游币签到任务']
        // 每个账号一次签到请求 + 10 秒间隔，取整留点余量
        let time = accounts.length * 12 + 5
        let finishTime = moment().add(time, 's').format('MM-DD HH:mm:ss')
        tips.push(`\n签到账号：${accounts.length}个（${qqCount}个QQ）`)
        tips.push(`\n预计需要：${this.countTime(time)}`)
        if (time > 120) {
            tips.push(`\n完成时间：${finishTime}`)
        }
        Bot.logger.mark(`签到账号:${accounts.length}个（${qqCount}个QQ），预计需要${this.countTime(time)} ${finishTime} 完成`)
        if (mul) {
            await this.e.reply(tips)
            if (this.e.msg.includes('force')) this.force = true
        } else {
            await utils.relpyPrivate(await gsCfg.getMasterIds(), tips)
            await utils.sleepAsync(lodash.random(1, 20) * 1000)
        }
        bbsTask = true;
        try {
            let _reply = e?.reply
            let counts = 0;
            // 收尾统计：原先只回一句「任务完成」，外推到微信/钉钉等于推个空壳。
            // getbbsSign 已经返回 retcode：0=签到成功，100=今天已签过，其余都算失败
            let stat = { ok: 0, done: 0, fail: 0, failList: [] }
            const countFail = (id) => {
                stat.fail++
                if (stat.failList.length < 10) stat.failList.push(String(id))
            }
            //获取需要签到的账号（已按 stuid 去重，一个米游社账号只签一次）
            for (let acc of accounts) {
                try {
                    let user_id = acc.user_id
                    let uuId = acc.uid
                    let data = this.findStokenBy(stoken, uuId)
                    if (!data) {
                        // yaml 里已经没有这条了（并发扫码换号），跳过即可
                        continue
                    }
                    let e = {
                        user_id,
                        isTask: true,
                        // 必须带上 uid：miHoYoApi 靠 uid 从 yaml 查 → 拼 this.cookies，
                        // BBS 签到请求头用的就是它。原先只在下面拼 e.cookie，
                        // 一旦 uid 缺失，请求就会以 Cookie: undefined 发出
                        uid: uuId
                    };
                    counts++;
                    // 状态查询走旧 ck（ltuid+ltoken 就够），签到请求会自动换成
                    // stuid/stoken/mid 形态；这里若塞 stoken 形态，查询会先被判
                    // 未登录、白白触发一次 ck 自愈（每天每账号多一次换 ck 和写盘）
                    e.cookie = `ltuid=${data.stuid};ltoken=${data.ltoken};`;
                    Bot.logger.mark(`[米游币签到][第${counts}个]正在为qq${user_id}：uid:${uuId}签到中...`);
                    e.msg = "全部"
                    e.reply = (msg) => {
                        //关闭签到消息推送
                        if (!isPushSign || mul) {
                            return;
                        }
                        if (msg.includes("OK")) { //签到成功并且不是已签到的才推送
                            utils.relpyPrivate(user_id, msg + "uid:" + uuId + "\n自动签到成功");
                        }
                    };
                    this.e = e;
                    //await 代表同步 你可以尝试去除await以进行优化速度
                    let res = await this.getbbsSign(this.ForumData);
                    // getbbsSign 现在正常路径也返回 retcode：0=本次签到完成，100=今天已签。
                    // 之前 0 判定拿不到，10 个号哪怕签成了也全被判失败
                    if (res?.retcode === 0) stat.ok++
                    else if (res?.retcode === 100) stat.done++
                    else countFail(uuId)
                    e.reply(res.message)
                    await utils.sleepAsync(10000);
                } catch (error) {
                    // 单个账号抛错也算失败，否则收尾统计会漏掉最该看的那类
                    countFail(acc.uid)
                    logger.error(`米游币签到报错：` + error)
                }
            }
            let msg = `米社米币签到任务完成`
            msg += `\n账号：${counts}个（${qqCount}个QQ）`
            msg += `\n签到成功：${stat.ok}\n今日已签：${stat.done}\n失败：${stat.fail}`
            if (stat.failList.length) msg += `\n失败账号：${stat.failList.join("、")}`
            Bot.logger.mark(msg);
            void queueSignPush("bbs", msg, { immediate: !!mul })
            if (mul) {
                _reply?.(msg)
            } else {
                await utils.relpyPrivate(await gsCfg.getMasterIds(), msg)
            }
        } finally {
            // 必须放在 finally：中途抛错时也要释放锁，否则后续签到会被一直拦住
            bbsTask = false;
        }
    }

    /** 在 yaml 解析结果里按游戏 uid 找回原始记录（去重遍历时要用 stuid/ltoken） */
    findStokenBy(stoken, uid) {
        const target = String(uid)
        for (const file of stoken) {
            if (file && file[target]) return file[target]
        }
        return null
    }

    async bbsGeetest() {
        if (!this.getToken) return ""
        try {
            let res = await this.getData('bbsGetCaptcha', false)
            // let challenge = res.data["challenge"]
            // await this.getData("geeType", res.data, false)
            res.data.getToken = this.getToken
            res = await this.getData("validate", res.data, false)
            if (res?.data?.validate) {
                res = await this.getData("bbsCaptchaVerify", res.data, false)
                return res["data"]["challenge"]
            }
        } catch (error) {
            //大概率是数据空导致报错这种情况很少见捏，所以你可以忽略不看
            Bot.logger.error('[validate][接口请求]异常信息：' + error)
            return ""
        }
        return ""
    }

    async geetest(data) {
        if (!this.getToken) return ""
        try {
            data.getToken = this.getToken
            let res = await this.getData("validate", data, false)
            if (res?.data?.validate) {
                let validate = res?.data?.validate
                return validate
            }
        } catch (error) {
            //大概率是数据空导致报错这种情况很少见捏，所以你可以忽略不看
            Bot.logger.error('[validate][接口请求]异常信息：' + error)
            return ""
        }
        return ""
    }

    getyunToken(e) {
        // 与写入端共用同一套命名规则，带冒号的标识不会写得进去、读不出来
        let file = gsCfg.userYamlPath(this.yunPath, e.user_id)
        try {
            let ck = fs.readFileSync(file, 'utf-8')
            ck = YAML.parse(ck)
            this.e.devId = ck.devId;
            this.e.yuntoken = ck.yuntoken;
            return ck
        } catch (error) {
            return ""
        }
    }

    async cookie(e) {
        let {
            cookie,
            uid,
            skuid
        } = await this.getCookie(e);
        let cookiesDoc = await this.getcookiesDoc();
        if (!cookie) {
            return false;
        }
        let stokens = this.getStoken(e.user_id)
        if (!stokens) {
            return true;
        }
        if (!cookie.includes("login_ticket") && (isV3 && !skuid?.login_ticket)) {
            return false;
        }
        let flot = await this.stoken(cookie, e)
        await utils.sleepAsync(1000); //延迟加载防止文件未生成
        if (!flot) {
            return false;
        }
        return true;
    }

    async getcookiesDoc() {
        return await gsCfg.getfileYaml(`${_path}/plugins/xiaoyao-cvs-plugin/config/`, "config").cookiesDoc
    }

    async getCookie(e) {
        let skuid, cookie, uid
        if (isV3) {
            // v3 起米社 ck 存在 SQLite（MysUsers 表）里，旧的 data/MysCookie/*.yaml 不再生成，
            // 继续先读文件会一直拿到空值，导致签到请求退回 stoken 拼的 Cookie（缺 cookie_token）
            // 被接口判为未登录（-100）。这里改成先读内存里的 ck，文件只作兜底
            if (e?.user?.mysUser?.ck) {
                cookie = e.user.mysUser.ck
                uid = e?.user?.getUid?.('gs')
            } else {
                skuid = await gsCfg.getBingCookie(e.user_id);
                cookie = skuid?.ck;
                uid = skuid?.item;
            }
            if (!uid && e?.user?.getUid) {
                uid = e?.user?.getUid('gs')
                cookie = cookie || e?.user?.mysUser?.ck
            }
            // if (!uid && e.user) { //获取uid为空时进行后续处理获取 (临时处理方式后续会进行解耦以避免这种情况。。待咕中.)s
            // }
        } else {
            if (NoteCookie[e.user_id]) {
                cookie = NoteCookie[e.user_id].cookie;
                uid = NoteCookie[e.user_id].uid;
                skuid = NoteCookie[e.user_id];
            } else if (BotConfig.dailyNote && BotConfig.dailyNote[e.user_id]) {
                cookie = BotConfig.dailyNote[e.user_id].cookie;
                uid = BotConfig.dailyNote[e.user_id].uid;
                skuid = BotConfig.NoteCookie[e.user_id];
            }
        }
        // 只在本函数真的读到值时才覆盖：扫码绑定流程里 e.cookie 是刚由接口写入的，
        // 这里若用 undefined 覆盖会让后续 userGameInfo 请求不带 Cookie，直接查不到角色
        if (uid) this.e.uid = uid;
        if (cookie) this.e.cookie = cookie;
        return {
            cookie,
            uid,
            skuid
        }
    }

    async stoken(cookie, e) {
        this.e = e;
        let datalist = this.getStoken(e.user_id) || {}
        if (Object.keys(datalist).length > 0) {
            return true;
        }
        const map = await utils.getCookieMap(cookie);
        let loginTicket = map?.get("login_ticket");
        const loginUid = map?.get("login_uid") ? map?.get("login_uid") : map?.get("ltuid");
        if (isV3) {
            // V3 下 data/MysCookie/*.yaml 已不再生成，getBingCookie 恒返回 {}。
            // 原来无条件覆盖，等于把上面从 cookie 里解析出来的 login_ticket 直接抹成
            // undefined，bbsStoken 必然失败。改成「文件里真有值才覆盖」。
            const fromFile = gsCfg.getBingCookie(e.user_id)
            if (fromFile?.login_ticket) loginTicket = fromFile.login_ticket
        }
        let mhyapi = new miHoYoApi(this.e);
        let res = await mhyapi.getData("bbsStoken", {
            loginUid,
            loginTicket
        }, false)
        if (res?.data) {
            datalist[e.uid] = {
                stuid: map?.get("account_id"),
                stoken: res.data.list[0].token,
                ltoken: res.data.list[1].token,
                uid: e.uid,
                userId: e.user_id,
                is_sign: true
            }
            return gsCfg.saveBingStoken(e.user_id, datalist)
        }
        return true;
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
            return ck[this.e.uid] || {}
        } catch (error) {
            return {}
        }
    }

    async seachUid(data) {
        let ltoken = '', v2Sk;
        // 扫码流程里 stoken/stuid/mid 是可靠的，即使 exchange 偶发失败也应继续，
        // 否则会跳过整个写入流程，导致 data/yaml 里没有 sk（#体力/#更新抽卡记录 全废）
        const skStuid = this.e?.sk?.get?.('stuid')
        if (!data?.data && skStuid) {
            Bot.logger.warn(`[stoken绑定] exchange 未返回有效数据 retcode:${data?.retcode ?? "-"}(${data?.message || "接口无响应"})，改用扫码得到的 stoken 继续`)
        }
        if (data?.data || skStuid) {
            // exchange 返回 {token:{token,token_type}, user_info:{mid,aid}}，
            // getLtoken/getMultiTokenByLoginTicket 返回 {ltoken} 或 {list:[...]}，这里统一取值避免 undefined 崩溃
            const dstToken = data?.data?.token?.token || data?.data?.ltoken || data?.data?.list?.[1]?.token
            const respMid = data?.data?.user_info?.mid || data?.data?.mid
            const respAid = data?.data?.user_info?.aid || data?.data?.user_info?.account_id
            let res; 
            if (this.e.sk) {
                // 扫码流程走的是 exchange：e.sk 里只有 stoken/stuid/mid，
                // 没有 cookie_token，dstToken 才是交换出来的 cookie_token
                const skLtoken = this.e.sk?.get('ltoken')
                if (!skLtoken && this.e.sk.get('stoken')?.includes('v2_')) {
                    // v2 stoken 不能用 getLTokenBySToken（只认 v1，必返回 1002），跳过
                    Bot.logger.debug('[stoken绑定] v2 stoken 跳过 getLtoken，使用 exchange 结果')
                } else if (!skLtoken) {
                    res = await this.getData('getLtoken', { cookies: this.e.raw_message }, false)
                    ltoken = res?.data?.ltoken
                }
                if (!this.e.sk?.get('stoken')?.includes('v2_') && !ltoken) {
                    v2Sk = await this.getData('getByStokenV2', { headers: { Cookie: this.e.raw_message } }, false)
                }
                const stuidVal = this.e.sk?.get('stuid') || respAid
                // ltoken 严格取真实 ltoken，不再回退到 dstToken（那是 cookie_token，语义不同）
                const ltVal = skLtoken || ltoken
                if (!ltVal) {
                    Bot.logger.warn(`[stoken绑定] 未取到 ltoken，ck 中该项留空 qq:${this.e.user_id}`)
                }
                // 只有同时拿到 cookie_token 和 ltoken 时才用本流程的 ck 覆盖，
                // 否则保留上游（扫码流程）已经设置好的完整 cookie。
                // ltoken 为空是最致命的：userGameInfo 会固定返回 -100「登录状态失效」
                if (dstToken && ltVal) {
                    this.e.cookie =
                        `ltoken=${ltVal};ltuid=${stuidVal};cookie_token=${dstToken}; account_id=${stuidVal};`
                } else if (!this.e.cookie && stuidVal && ltVal) {
                    // 上游没给 cookie（老的手动 stoken 绑定路径），自己拼一个
                    this.e.cookie = `ltoken=${ltVal};ltuid=${stuidVal};account_id=${stuidVal};`
                }
                // if(this.e.sk?.get('mid')){
                // 	this.e.cookie =
                // 		`ltoken_v2=${this.e.sk?.get('ltoken')||ltoken};cookie_token_v2=${data.data.cookie_token}; account_mid_v2=${this.e.sk.get('mid')};ltmid_v2=${this.e.sk.get('mid')}`
                // }
            } else {
                this.e.cookie = this.e.original_msg //发送的为cookies
                this.cookies = `stuid=${this.e.stuid};stoken=${data?.data?.list?.[0]?.token};ltoken=${dstToken}`
                res = await this.getData('getLtoken', { cookies: this.cookies }, false)
                v2Sk = await this.getData('getByStokenV2', { headers: { Cookie: this.cookies } }, false)
            }
            // userGameInfo 等 sign 类接口读的是 this.cookie，扫码流程下 e.cookie 初始为空，
            // 必须把拿到的 ck 同步过去，否则请求不带 Cookie 会返回空 list
            if (!this.cookie && this.e.cookie) {
                this.cookie = this.e.cookie
            }
            // 排查用：区分「没 cookie」「cookie 里 ltoken 是空的」这两种 -100，
            // 只看 ck:有/无 无法判断，容易误判成账号被封
            const ckDesc = async () => {
                const map = await utils.getCookieMap(this.e.cookie || "")
                const lt = map.get("ltoken") || ""
                const tk = map.get("stoken") || ""
                return `ck:${this.e.cookie ? "有" : "无"} ltoken:${lt ? "有(" + lt.length + ")" : "空"} stoken:${tk ? "有(" + tk.length + ")" : "空"} ltuid:${map.get("ltuid") || "-"}`
            }
            // 遍历 BIND_GAMES 中配置的游戏，逐个查询该账号下的角色
            let limited = false
            const queryRoles = async () => {
                let arr = []
                for (let item of BIND_GAMES) {
                    // 必须传 mys.boards 里的项（含 biz），ForumData 只有 id/forumId/name/url，
                    // 传给 getBody 会匹配失败导致 game_biz=undefined、接口返回空
                    const board = await this.getBoard(item)
                    if (!board) {
                        Bot.logger.error(`[stoken绑定] 未找到 ${item} 的板块配置`)
                        continue
                    }
                    let result = await this.getData("userGameInfo", board, false)
                    if (result?.retcode != 0) {
                        Bot.logger.error(`[stoken绑定] 查询${item}角色失败 retcode:${result?.retcode}(${result?.message || ""}) biz:${board?.biz} ${await ckDesc()}`)
                        // 查询次数到上限时，换游戏再查也不会成功，别把额度耗光
                        if (failKind(result?.retcode) === 'limit') {
                            limited = true
                            break
                        }
                        continue;
                    }
                    const gameKey = board?.key === 'genshin' || board?.biz === 'hk4e_cn'
                        ? 'gs'
                        : board?.key === 'honkaisr' || board?.biz === 'hkrpg_cn'
                            ? 'sr'
                            : board?.key === 'zzz' || board?.biz === 'nap_cn' ? 'zzz' : ''
                    arr.push(...(result?.data?.list || []).map((s) => ({ ...s, _archiveGame: gameKey })))
                }
                return arr
            }
            // 刚 exchange 完立刻查角色，米游社侧偶发返回 -100（登录状态失效），
            // 同一个 ck 隔几秒再查就正常，所以失败后延迟重试，不要直接判死
            let list = []
            for (const [i, wait] of [ 0, 2000, 4000 ].entries()) {
                if (wait) {
                    Bot.logger.warn(`[stoken绑定] 第${i}次查询角色为空，${wait / 1000}s 后重试`)
                    await utils.sleepAsync(wait)
                }
                list = await queryRoles()
                if (list.length) break
                // 限额不会因为等几秒就恢复，继续重试只是白等
                if (limited) {
                    Bot.logger.warn(`[stoken绑定] 米游社今日查询次数已达上限，停止重试`)
                    break
                }
            }
            if (list.length == 0) {
                Bot.logger.error(`[stoken绑定] 未获取到任何游戏角色，绑定中止 ${await ckDesc()}`)
                // 扫码流程由 bindSkCK 统一给结果提示（它还会用数据库兜底再写一次 sk），
                // 这里静默返回，避免出现「提示绑定失败、实际已写入」的自相矛盾
                if (!this.e.quietBind) {
                    this.e.reply(limited
                        ? "米游社今日查询次数已达上限，暂时确认不了账号下的角色，请明天再试~"
                        : "未查询到游戏角色，绑定失败。请确认账号下已有角色后重新扫码~")
                }
                return false;
            }
            // 标记本次绑定已经成功写入，供 bindSkCK 判断是否还要提示失败
            let uids = []
            let allData = {}
            const gameByUid = new Map()
            for (let s of list) {
                let uid = s.game_uid
                if (!gsCfg.isValidUid(uid)) {
                    Bot.logger.debug(`[stoken绑定] 跳过异常 game_uid:${JSON.stringify(uid)}`)
                    continue
                }
                uid = String(uid)
                gameByUid.set(uid, s._archiveGame || '')
                uids.push(s.region_name + ':' + uid)
                allData[uid] = {
                    stuid: this.e?.sk?.get('stuid') || this.e.stuid || respAid,
                    stoken: this.e?.sk?.get('stoken') || v2Sk?.data?.token?.token || data?.data?.list?.[0]?.token,
                    // 严格取真实 ltoken，不回退到 dstToken（那是 cookie_token）
                    ltoken: this.e?.sk?.get('ltoken') || ltoken || '',
                    mid: this.e?.sk?.get('mid') || v2Sk?.data?.user_info?.mid || respMid,
                    uid: uid,
                    userId: this.e.user_id,
                    is_sign: true,
                    region_name: s.region_name,
                    region: s.region
                }
            }
            // 全部 uid 都不合法时等同于没查到角色，不能继续报「绑定成功 角色数:0」
            if (!Object.keys(allData).length) {
                Bot.logger.error(`[stoken绑定] 角色列表存在但 uid 均不合法，绑定中止 ${await ckDesc()}`)
                if (!this.e.quietBind) this.e.reply("未查询到有效的游戏角色，绑定失败。请确认账号下已有角色后重新扫码~")
                return false
            }
            // 一次性保存，避免循环内反复读写同一个 yaml 文件
            if (!await gsCfg.saveBingStoken(this.e.user_id, allData)) {
                this.e.bindSaveFailed = true
                if (!this.e.quietBind) await this.e.reply('stoken 保存失败，请联系主人检查原绑定文件和写入权限。')
                return false
            }
            this.e.bindDone = true
            Bot.logger.mark(`[stoken绑定] 保存成功 qq:${this.e.user_id} 角色数:${Object.keys(allData).length}`)
            // 账号一致且角色来自服务器时，复用本次结果记录授权；兜底绑定留待按需补验。
            try {
                const groups = new Map()
                for (const [uid, item] of Object.entries(allData)) {
                    const gameKey = gameByUid.get(uid)
                    if (!gameKey || !['gs', 'sr', 'zzz'].includes(gameKey)) continue
                    const stuid = String(item?.stuid || '')
                    if (!stuid || data?.retcode !== 0 || String(respAid || '') !== stuid) continue
                    if (!groups.has(stuid)) groups.set(stuid, { uids: {}, entry: item })
                    const grp = groups.get(stuid)
                    if (!grp.uids[gameKey]) grp.uids[gameKey] = []
                    grp.uids[gameKey].push(String(uid))
                    if (!grp.entry?.stoken && item?.stoken) grp.entry = item
                }
                for (const [stuid, grp] of groups) {
                    await recordBindingTrust({
                        userId: this.e.user_id,
                        ltuid: stuid,
                        uidsByGame: grp.uids,
                        entry: grp.entry,
                    })
                }
            } catch (err) {
                Bot.logger.warn('[抽卡归档] 记录账号授权失败，可在管理操作时重试')
            }
            let msg = `${uids.join('\n')}\nstoken绑定成功您可通过下列指令进行操作:`;
            msg += '\n【#米币查询】查询米游币余额'
            msg += '\n【#mys原神签到】获取米游币'
            msg += '\n【#更新抽卡记录】更新抽卡记录'
            msg += '\n【#抽卡记录管理】查看保存情况、同步历史、导入或导出文件'
            msg += '\n【#刷新ck】刷新失效cookie'
            msg += '\n【#我的stoken】查看绑定信息'
            msg += '\n【#删除stoken】删除绑定信息'
            msg += '\n需要补齐旧记录时，请在管理中选择「同步历史」并确认。'
            this.e.reply(msg)
        }
    }

    /**
     * 删除 sk / 云原神 token 文件
     * @param {boolean} delAll 是否整份删除。删除命令没有 uid 参数，语义就是「删我的全部」，
     *   必须整份删，否则会和 delSign 的数据库清理（按文件中全部 ltuid 删除）不一致。
     * @param {string} [onlyUid] 自动清理时指定要删的账号（yaml 里的游戏 uid）。
     *   同一个 QQ 的 yaml 可能存了多个米游社账号，自动清理只能删当前这个，不能整份删。
     *   注意：不能在这里调 getCookie()，它会把 e.uid 填成 ltuid 或默认游戏 uid，
     *   导致 ck[e.uid] 命中不了 yaml 的游戏 uid key，出现「提示成功但没删」或只删一部分。
     */
    async delSytk(path = yamlDataUrl, e, type = "stoken", delAll = false, onlyUid) {
        if (type != "stoken") {
            path = cloudDataUrl
        }
        let file = gsCfg.userYamlPath(path, e.user_id)
        if (!fs.existsSync(file)) {
            e.reply?.(`未找到绑定记录，无需删除`)
            return false
        }
        let ck = {}
        try {
            ck = YAML.parse(fs.readFileSync(file, 'utf-8')) || {}
        } catch (error) {
            Bot.logger.error(`[删除token] 解析 ${file} 失败：${error.message}`)
            return false
        }
        const done = () => e.reply?.(`已删除${/米游社|mys|米币|米游币|sk|stoken/.test(e.msg) ? 'stoken' : '云原神token'}`)
        const targetUid = onlyUid || e.uid
        // 云原神 token 文件、旧版单 uid 平铺格式、没有可定位的 uid、显式要求整份删除
        if (ck?.yuntoken || ck?.uid || delAll || !targetUid) {
            fs.unlinkSync(file)
            done()
            return true
        }
        let sk = ck[targetUid]
        if (!sk) {
            // 指定的 uid 不在文件里，仍然给个回执，避免用户以为没反应
            e.reply?.(`未找到 uid:${targetUid} 的绑定记录`)
            return false
        }
        // 同一通行证（stoken 相同）下的多个角色一起删
        lodash.forEach(ck, (v, i) => {
            if (sk?.stoken === v?.stoken) {
                delete ck[i];
            }
        })
        if (Object.keys(ck).length === 0) {
            fs.unlinkSync(file)
        } else {
            // 先写临时文件再改名：写到一半被打断会留下半截 yaml，
            // 下次绑定时解析失败会按「重建」处理，把同文件里其他账号一起覆盖掉
            const body = YAML.stringify(ck)
            const tmp = `${file}.tmp`
            try {
                fs.writeFileSync(tmp, body, 'utf8')
                fs.renameSync(tmp, file)
            } catch (error) {
                // rename 在 Windows 上偶发被占用失败（杀软/编辑器），退回直接覆盖
                try {
                    fs.writeFileSync(file, body, 'utf8')
                    if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
                } catch (error2) {
                    Bot.logger.error(`[删除token] 写回 ${file} 失败：${error2.message}`)
                    e.reply?.(`删除绑定记录失败，请稍后重试`)
                    return false
                }
            }
        }
        done()
        return true
    }

    getDataList(name) {
        let otherName = lodash.map(this.ForumData, 'otherName')
        for (let [index, item] of Object.entries(otherName)) {
            if (item.includes(name)) { //循环结束未找到的时候返回原数组签到全部
                return [this.ForumData[index]]
            }
        }
        return this.ForumData;
    }

    /** 按游戏名取 mys.boards 中的板块定义（含 biz / osbiz），用于 userGameInfo 等需要 game_biz 的接口 */
    async getBoard(name) {
        const mysTool = (await import('./mys/mysTool.js')).default
        for (const key of Object.keys(mysTool.boards || {})) {
            if (mysTool.boards[key]?.name === name) return mysTool.boards[key]
        }
        return null
    }
}
