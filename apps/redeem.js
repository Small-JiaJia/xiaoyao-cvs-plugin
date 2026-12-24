import fs from "node:fs"
import gsCfg from "../model/gsCfg.js"
import {
  REDEEM_GAMES,
  PREFIX_GAME,
  SEEN_TTL,
  parseRedeemCommand,
  getCodes,
  getAutoCodes,
  getRoles,
  redeemCode,
  isTerminal,
  isIdleError,
  idleReason,
  idleKind,
  isOverseasUid,
  digestRedeemCode,
  gatewayCooldownRemaining,
  redactRedeemSecrets
} from "../model/mys/redeemCode.js"
import { pushMessage } from "../model/push.js"
import { getOrm } from "../model/mys/orm.js"

const _path = process.cwd()
const PLUGIN = "xiaoyao-cvs-plugin"
const DATA_DIR = `${_path}/plugins/${PLUGIN}/data/redeem`

/** 自动任务里同一条码最多试几次。非终结失败（网络、冷却、风控）不会无限重试 */
const MAX_ATTEMPTS = 3

/**
 * 兑换码指令
 *
 * 前缀决定游戏：# 原神 / * 星铁 / % 绝区零（沿用 xhh-TL 的习惯），
 * 也可以显式写游戏名（#星铁使用兑换码），游戏名优先。
 *
 * 自动兑换订阅存在 data/redeem/sub.json 里，不用 redis：
 * 订阅是长期配置，redis 一清就没了；而 redis 只用来放临时去重状态。
 */

const sleep = ms => new Promise(r => setTimeout(r, ms))

/** 同一用户同一游戏的兑换进行中标记，避免连点重复发起 */
const inflight = new Set()

/** 已经提示过「国际服不支持自动兑换」的账号，避免自动任务每轮刷同一条日志 */
const osSkipWarned = new Set()

/**
 * 每个游戏上次记录过的「暂时没码」状态
 *
 * 前瞻没开播、直播已结束这类情况一天要持续十几个小时，每 10 分钟记一行
 * 「约 3 小时后」只会把日志刷满。这里只记状态的变化：
 * NotStarted → NoCodeYet → 取到码，每切换一次才写一行。
 */
const idleState = new Map()
/** 自动任务是否正在跑，避免上一轮没结束又起一轮 */
let autoRunning = false

/* ---------------- 订阅存储 ---------------- */

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
}

function subsFile() {
  return `${DATA_DIR}/sub.json`
}

function readSubs() {
  try {
    const raw = fs.readFileSync(subsFile(), "utf8")
    const data = JSON.parse(raw)
    return data && typeof data === "object" ? data : {}
  } catch {
    return {}
  }
}

/** 原子写：先写临时文件再改名，避免进程中途退出留下半个 json */
function writeSubs(subs) {
  ensureDir()
  const tmp = `${subsFile()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(subs, null, 2), "utf8")
  try {
    fs.renameSync(tmp, subsFile())
  } catch {
    // Windows 上偶尔会因为占用失败，退回直接覆盖
    fs.writeFileSync(subsFile(), JSON.stringify(subs, null, 2), "utf8")
    try { fs.unlinkSync(tmp) } catch { }
  }
}

/** 订阅键：同一 qq 在同一游戏只保留一份，换群/换机器人时覆盖 */
function subKey(qq, game) {
  return `${qq}:${game}`
}

/* ---------------- 本地码文件 ---------------- */

/**
 * 本地码文件：一行一个码，`#` 之后是注释
 *
 * 星布谷地这类没有官方码源的，码只能靠人从网上收集，而网上抄来的码大部分是
 * 过期或已被领完的。存进文件后用一条指令全试一遍，比逐个手动贴省事；
 * 试出来的结果也顺带告诉用户哪些是活的。
 */
function codesFile(game) {
  return `${DATA_DIR}/codes-${game}.txt`
}

function readCodeFile(game) {
  let txt = ""
  try {
    txt = fs.readFileSync(codesFile(game), "utf8").replace(/^\uFEFF/, "")
  } catch {
    return []
  }
  const out = []
  for (const raw of txt.replace(/\r\n/g, "\n").split("\n")) {
    // 行内 `#` 之后当注释，方便标注来源，例如「XBGD1204 # 公测开服码」
    const line = raw.split("#")[0].trim()
    if (!line) continue
    for (const c of line.split(/[\s,，;；、]+/)) {
      const code = c.trim().toUpperCase()
      // 这里仍只收英数：码文件目前只有星布谷地在用，它的码都是英文数字，
      // 而中文行内备注（写成「XBGD1204 公测码」而不是加 # 注释）会被切成片段，
      // 放宽会把这些备注当成码去打接口
      if (/^[A-Z0-9]{2,64}$/.test(code)) out.push(code)
    }
  }
  return [...new Set(out)]
}

/** 把新码并进文件。保留原有内容和注释，只往后追加没见过的 */
function appendCodes(game, codes) {
  const have = readCodeFile(game)
  const add = codes.filter(c => !have.includes(c))
  if (!add.length) return have

  ensureDir()
  const file = codesFile(game)
  let head = ""
  if (fs.existsSync(file)) head = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n").replace(/\n*$/, "\n")
  const body = head + add.join("\n") + "\n"
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, body, "utf8")
  try {
    fs.renameSync(tmp, file)
  } catch {
    fs.writeFileSync(file, body, "utf8")
    try { fs.unlinkSync(tmp) } catch { }
  }
  return [...have, ...add]
}

/* ---------------- 配置读取 ---------------- */

function readConfig() {
  try {
    return gsCfg.getfileYaml(`${_path}/plugins/${PLUGIN}/config/`, "config") || {}
  } catch {
    return {}
  }
}

/** 每次兑换请求的间隔，读配置但不信任它：低于 6 秒基本都会撞上接口冷却 */
function cfgDelay() {
  return Number(readConfig().redeemDelay) || 6500
}

/**
 * 取一个能过兑换接口的 cookie
 *
 * 兑换必须带 cookie_token，只有 stoken 拼出来的串会固定返回 -1071。
 *
 * 两条路：
 * 1. 正常指令：e 来自消息事件，e.user.mysUser.ck 直接可读
 * 2. 自动任务：这里构造的 e 没有 e.user，读不到 ck，
 *    只能按 qq 去库里找 Uers.ltuids → MysUsers.ck（见 getCookieFromDb）
 */
async function getRedeemCookie(e, user) {
  const { cookie } = await user.getCookie(e)
  if (cookie && /cookie_token(?:_v2)?=/.test(cookie)) return cookie
  // getCookie 拿不到有效凭据时补一次直查
  return await getCookieFromDb(String(e.user_id))
}

/**
 * 绑定的角色是不是国际服
 *
 * 只按 uid 前缀判断，不发请求：用于「取哪套码源」「能不能开自动兑换」
 * 这种还没查角色就得先决定的事。真正的兑换分支看 role.biz（getRoles 用的 biz）。
 */
function boundOverseas(e, game) {
  try {
    return isOverseasUid(e?.user?.getUid?.(game), game)
  } catch {
    return false
  }
}

/**
 * 查角色失败时给用户的话
 *
 * 和签到的 failKind 分档保持一致：只有 -100 是真凭据失效，
 * 风控和限额重扫都没用，说成「重新绑定」只会让用户白费功夫。
 */
function roleErrorText(retcode) {
  const RISK_CODES = [ 1028, 1034, 5003, 10035, 10041 ]
  const LIMIT_CODES = [ 10101, 10102 ]
  if (retcode === -100 || retcode === -1071 || retcode === -1033) return "登录状态失效，请重新发送 #扫码绑定"
  if (RISK_CODES.includes(retcode)) return `米游社要求安全验证（retcode:${retcode}），请稍后再试`
  if (LIMIT_CODES.includes(retcode)) return "米游社今日查询次数已达上限，请明天再试"
  return `查询角色失败（retcode:${retcode}）`
}

function formatWait(ms) {
  const sec = Math.max(1, Math.ceil(ms / 1000))
  return sec < 60 ? `${sec} 秒` : `${Math.ceil(sec / 60)} 分钟`
}

function pausedText(retryAt) {
  return `兑换网关限流（HTTP 429），本批兑换已暂停，约 ${formatWait(Math.max(0, retryAt - Date.now()))} 后恢复请求（${new Date(retryAt).toLocaleString("zh-CN")}）`
}

/**
 * 直接从数据库按 qq 取 ck
 *
 * 自动任务没有真实的消息事件，走不了 e.user。
 * v3 的绑定关系在 Users.ltuids（逗号分隔），凭据在 MysUsers.ck。
 * 有任何一步对不上就返回空，由调用方提示用户重新扫码。
 */
export async function getCookieFromDb(qq) {
  try {
    const { QueryTypes } = await import("sequelize")
    const sq = await getOrm()

    // Users.ltuids 是逗号分隔的米游社账号列表。
    // 原来只取第一个：主号凭据过期时整单直接判「不可用」，哪怕同一个 qq
    // 名下还绑着能用的第二个号。这里按顺序遍历，取第一个 cookie_token 有效的。
    const users = await sq.query(
      "SELECT ltuids FROM Users WHERE id = ? LIMIT 1",
      { replacements: [ qq ], type: QueryTypes.SELECT }
    )
    const ltuids = String(users?.[0]?.ltuids || "").split(/[,，\s]+/).filter(Boolean)
    if (!ltuids.length) return ""

    const rows = await sq.query(
      `SELECT ltuid, ck FROM MysUsers WHERE ltuid IN (${ltuids.map(() => "?").join(",")})`,
      { replacements: ltuids, type: QueryTypes.SELECT }
    )
    const ckMap = new Map(rows.map(r => [ String(r.ltuid), String(r.ck || "") ]))
    for (const ltuid of ltuids) {
      const ck = ckMap.get(ltuid)
      if (/cookie_token(?:_v2)?=/.test(ck || "")) return ck
    }
    return ""
  } catch (err) {
    Bot.logger.warn(`[兑换码] 直查凭据失败：${err.message}`)
    return ""
  }
}

/* ---------------- 指令入口 ---------------- */

export async function redeemCodeCmd(e) {
  const cmd = parseRedeemCommand(e.msg)
  if (!cmd) return false

  const game = REDEEM_GAMES[cmd.game]
  // 星布谷地还没有符号前缀，指令里统一用「#游戏名」占位
  const prefix = Object.keys(PREFIX_GAME).find(k => PREFIX_GAME[k] === cmd.game) || `#${game.name}`
  // 第二个参数 true 表示引用回复，与插件其它指令的行为保持一致
  const reply = msg => e.reply(msg, true)

  try {
    // 关闭和查状态不需要登录态，功能被关掉时也得能用
    if (cmd.action === "off") {
      const subs = readSubs()
      delete subs[subKey(e.user_id, cmd.game)]
      writeSubs(subs)
      await reply(`已关闭${game.name}自动兑换码`)
      return true
    }

    if (cmd.action === "status") {
      const enabled = !!readSubs()[subKey(e.user_id, cmd.game)]
      const cfg = readConfig()
      const globalOff = cfg.isRedeem === false
      await reply(
        `${game.name}自动兑换码：${enabled ? "已开启" : "未开启"}` +
        `${globalOff ? "\n（管理员已关闭兑换码功能，暂时不会自动兑换）" : ""}`
      )
      return true
    }

    const cfg = readConfig()
    if (cfg.isRedeem === false) {
      await reply("兑换码功能已被主人关闭")
      return true
    }

    if (cmd.action === "usage") {
      const lines = [
        `${prefix}使用兑换码：兑换近期收录的兑换码`,
        `${prefix}使用兑换码 兑换码：使用指定码，多个用空格分隔，最多 20 个`,
        `${prefix}自动兑换码开启 / 关闭 / 状态`
      ]
      // 一键只给星布谷地，别家没这需求，也就不在别家的用法里出现
      if (cmd.game === "hyg") {
        lines.splice(2, 0,
          `${prefix}一键使用兑换码：把本地码文件里的码全部试一遍`,
          `${prefix}一键使用兑换码 码1 码2：顺手把新码存进码文件再一起试`)
      }
      lines.push(`前缀：# 原神、* 星铁、% 绝区零；星布谷地还没有符号前缀，写成 #星布谷地使用兑换码`)
      // 星布谷地没有国际服，别在它的用法里提这一句
      if (game.osbiz) {
        lines.push(`国服 / 国际服按绑定的 UID 自动识别；国际服只能手动贴码，没有官方前瞻码源`)
      }
      if (cmd.game === "hyg") {
        lines.push(`码文件在 data/redeem/codes-hyg.txt，一行一个码，# 后面可以写备注`)
      }
      await reply(lines.join("\n"))
      return true
    }

    const User = (await import("../model/user.js")).default
    const user = new User(e)

    // 先确认有可用凭据，避免后面取了一堆码才发现没登录
    const cookie = await getRedeemCookie(e, user)
    if (!cookie) {
      await reply(`请先发送 #扫码绑定 绑定${game.name}账号，或重新扫码刷新登录状态~`)
      return true
    }

    if (cmd.action === "on") {
      // 星布谷地没有前瞻直播码源，开了也永远没码可兑，不如当场说清楚
      if (!game.official) {
        await reply(
          `${game.name}没有可自动获取的兑换码（官方不发前瞻预告帖），只能手动兑换：\n` +
          `${prefix}使用兑换码 你的码`
        )
        return true
      }
      // 自动兑换只跑国服：官方前瞻码只有国服这一套源，国际服的码要和区服匹配，
      // 拿国服的中文前瞻码去打国际服接口只会整批 -2001，开了也永远兑不上
      if (boundOverseas(e, cmd.game)) {
        await reply(
          `${game.name}自动兑换码只支持国服账号（官方前瞻码只有国服源）。\n` +
          `国际服请手动兑换：${prefix}使用兑换码 你的码`
        )
        return true
      }
      const subs = readSubs()
      subs[subKey(e.user_id, cmd.game)] = {
        qq: String(e.user_id),
        bot: String(e.self_id || e.bot?.uin || ""),
        group: e.isGroup ? String(e.group_id) : "",
        game: cmd.game,
        at: Date.now()
      }
      writeSubs(subs)
      await reply(
        `已开启${game.name}自动兑换码，只兑换官方前瞻直播码，每 10 分钟检查一次；` +
        `结果发到${e.isGroup ? "本群" : "私聊"}`
      )
      return true
    }

    // 已知冷却时直接返回恢复时间，不再为一次必然失败的兑换去查角色或取码
    const cooldownScope = boundOverseas(e, cmd.game) ? "global" : "cn"
    const cooldownLeft = gatewayCooldownRemaining(cmd.game, cooldownScope)
    if (cooldownLeft > 0) {
      await reply(pausedText(Date.now() + cooldownLeft))
      return true
    }

    // 一键兑换：本地码文件里攒的码全试一遍
    if (cmd.action === "batch") {
      const inflightKey = `${e.user_id}:${cmd.game}`
      if (inflight.has(inflightKey)) {
        await reply("兑换进行中，请稍后再试")
        return true
      }
      // 指令里顺带贴的码先存进文件，下次一键就不用再贴一遍
      if (cmd.codes?.length) appendCodes(cmd.game, cmd.codes)
      const codes = readCodeFile(cmd.game)
      if (!codes.length) {
        await reply(
          `没有找到${game.name}的兑换码。\n` +
          `把码一行一个写进 data/redeem/codes-${cmd.game}.txt，或者直接贴在指令后面：\n` +
          `${prefix}一键使用兑换码 码1 码2`
        )
        return true
      }

      inflight.add(inflightKey)
      try {
        // 每个码之间都要等冷却，先说清楚要多久，免得被当成卡死
        const gap = Math.max(6000, Number(cfgDelay()) || 6500)
        const mins = Math.ceil(codes.length * gap / 60000)
        const stats = { ok: 0, skip: 0, fail: 0 }
        await reply(`开始兑换${game.name}兑换码，共 ${codes.length} 个${mins > 1 ? `，约 ${mins} 分钟` : ""}，请稍候~`)

        const lines = await exchangeAll({ e, game: cmd.game, cookie, codes, batch: true, stats })
        // 查角色就失败时 stats 全是 0，这时只说原因，不要报「成功 0 个」
        const total = stats.ok + stats.skip + stats.fail
        const head = total
          ? `成功 ${stats.ok} 个` +
            (stats.skip ? `，跳过 ${stats.skip} 个（之前已兑过）` : "") +
            (stats.fail ? `，失败 ${stats.fail} 个` : "")
          : ""
        await report(reply, game.name, head ? [head, ...lines] : lines)
      } finally {
        inflight.delete(inflightKey)
      }
      return true
    }

    // 手动兑换
    const key = `${e.user_id}:${cmd.game}`
    if (inflight.has(key)) {
      await reply("兑换进行中，请稍后再试")
      return true
    }
    inflight.add(key)
    try {
      let codes = cmd.codes
      // 国际服没有官方前瞻码源，取码只走社区表（见 getCodes 的 overseas 分支）
      const overseas = boundOverseas(e, cmd.game)
      // 没有任何码源的游戏（目前只有星布谷地）：不带码时不必去取，
      // 否则用户会收到「可等前瞻直播后再试」这种根本不适用的提示
      if (!codes && !game.official && !game.source) {
        await reply(
          `${game.name}暂时没有可自动获取的兑换码，可以这样兑：\n` +
          `${prefix}使用兑换码 你的码\n` +
          `码收集得多的话，先一行一个存进 data/redeem/codes-${cmd.game}.txt，` +
          `再发 ${prefix}一键使用兑换码`
        )
        return true
      }
      if (!codes) {
        await reply(`正在获取${game.name}近期兑换码，请稍候~`)
        try {
          codes = (await getCodes(cmd.game, { overseas })).map(x => x.code)
        } catch (err) {
          if (isIdleError(err)) {
            Bot.logger.mark(`[兑换码] 取码：${idleReason(err)}`)
            await reply(`暂时没有可用的${game.name}兑换码（${idleReason(err)}），或直接发送兑换码本身~`)
          } else {
            Bot.logger.warn(`[兑换码] 取码失败：${err.message}`)
            await reply("暂时取不到兑换码，请稍后再试，或直接发送兑换码本身~")
          }
          return true
        }
      }
      if (!codes?.length) {
        await reply(
          overseas
            ? `暂无近期收录的${game.name}国际服兑换码，官方发码后直接把码跟在指令后面：\n` +
              `${prefix}使用兑换码 你的码`
            : `暂无近期有效的${game.name}兑换码，可等前瞻直播后再试，或直接发送兑换码~`
        )
        return true
      }

      await reply(`开始兑换${game.name}兑换码，共 ${codes.length} 个，请稍候~`)
      const lines = await exchangeAll({ e, game: cmd.game, cookie, codes })
      await report(reply, game.name, lines)
    } finally {
      inflight.delete(key)
    }
  } catch (err) {
    Bot.logger.error(`[兑换码] 指令处理失败：${redactRedeemSecrets(err?.message || err)}`)
    await reply("兑换码操作失败，请稍后再试")
  }
  return true
}

/* ---------------- 兑换执行 ---------------- */

/**
 * 从 ck 里取米游社账号 id（ltuid / account_id）
 *
 * 节流必须按「账号」算，不能按角色：接口的冷却挂在账号上，
 * 一个账号下挂着原神+星铁+绝区零多个角色时，角色粒度等于没节流，
 * 后两个角色连着打同一批码照样 -2016。
 */
function cookieAccountId(cookie) {
  const m = String(cookie || "").match(/(?:^|;\s*)(?:ltuid|account_id|ltmid)(?:_v2)?=([^;]+)/)
  return m ? m[1].trim() : ""
}

/**
 * 批量兑换
 *
 * 同一账号连续请求要留间隔，否则接口会返 -2016（冷却中）。
 * 这里用 redis 记录「下次可请求时间」，手动和自动共用同一个节流，
 * 避免两个入口同时打同一个账号。
 */
async function exchangeAll({ e, game, cookie, codes, subscription = null, batch = false, stats = null }) {
  const g = REDEEM_GAMES[game]
  const lines = []

  // 账号级节流键：优先用 ck 里的 ltuid，取不到才退化成角色 id
  const accId = cookieAccountId(cookie)

  let roleData
  try {
    roleData = await getRoles(game, cookie)
  } catch (err) {
    // 查角色只是兑换的前置步骤，超时/网络异常下一轮还会重试。
    // 自动任务里静默跳过，别把一个临时超时报成「自动兑换失败」；手动/一键模式给用户一句提示
    const msg = err?.message || "网络异常"
    if (subscription) {
      Bot.logger.mark(`[兑换码] ${game} 查询角色失败：${msg}，本轮跳过`)
      return []
    }
    return [`查询角色失败：${msg}，请稍后再试`]
  }
  const { retcode, roles } = roleData
  if (retcode !== 0) {
    // 查角色失败要分情况说清楚，不能一律当成「登录失效」让用户白去重扫：
    // -100 才是凭据问题；风控和限额重扫也没用
    return [`账号：${roleErrorText(retcode)}`]
  }
  if (!roles.length) {
    return [`该账号下没有${g.name}角色，无需兑换`]
  }

  /**
   * 自动任务只兑国服
   *
   * 国际服的码要和区服匹配，官方前瞻码源也只有国服一套；
   * 拿国服的中文前瞻码去打国际服接口只会整批 -2001。
   * 手动 / 一键兑换不做这个过滤，国际服照样能兑自己收集的码。
   */
  const targets = subscription ? roles.filter(r => !/_global$/.test(String(r.biz || ""))) : roles
  if (subscription && !targets.length) {
    // 自动任务每 10 分钟一轮，这里不要每轮都写一行日志
    const warnKey = `${game}:${accId || "?"}`
    if (!osSkipWarned.has(warnKey)) {
      osSkipWarned.add(warnKey)
      Bot.logger.mark(`[兑换码] ${game} 该账号是国际服，自动兑换只支持国服，跳过`)
    }
    return []
  }

  // 摘要只算一次，后面所有角色复用；状态键与成功去重键都不再包含原始兑换码
  const codeEntries = []
  for (const code of codes) {
    try {
      codeEntries.push({ code, digest: await digestRedeemCode(code) })
    } catch {
      if (!subscription) lines.push("有兑换码格式无效，已跳过")
    }
  }

  outer:
  for (const role of targets) {
    // 这是「游戏内角色 id」，不是米游社账号 id。原来这个变量叫 ltuid，
    // 读代码的人会以为它就是账号，节流键写成角色粒度也是这么来的
    const gameUid = role.game_uid

    // 限流冷却期间不再查询兑换接口；手动提示恢复时间，自动任务静默等下一轮
    const scope = /_global$/.test(String(role.biz || "")) ? "global" : "cn"
    const cooldownLeft = gatewayCooldownRemaining(game, scope)
    if (cooldownLeft > 0) {
      if (subscription) {
        Bot.logger.mark(`[兑换码] ${game} 仍在限流冷却，约 ${formatWait(cooldownLeft)} 后重试`)
        return lines
      }
      lines.push(pausedText(Date.now() + cooldownLeft))
      break outer
    }

    for (const { code, digest } of codeEntries) {
      // 自动任务可能在半路被关闭，每一轮都重新确认
      if (subscription && !readSubs()[subscription.key]) return lines

      const stateKey = `xiaoyao:redeem:${game}:${gameUid}:${digest}`
      // 一键模式：这个码已经在这个角色上兑成功过就跳过。
      // 否则每收到一批新码就整体重跑，老码会全部回一句「已被使用」，既费请求也看不清结果
      const okKey = `xiaoyao:redeem:ok:${game}:${gameUid}:${digest}`
      if (batch) {
        let done = await redis.get(okKey)
        // 升级前成功记录用的是原始码键，读一次后迁到摘要键并删掉旧键，既不丢去重也不留明文
        const legacyOkKey = `xiaoyao:redeem:ok:${game}:${gameUid}:${code}`
        if (!done) {
          done = await redis.get(legacyOkKey)
          if (done) {
            await redis.set(okKey, "1", { EX: SEEN_TTL })
            await redis.del(legacyOkKey).catch?.(() => {})
          }
        }
        if (done) {
          if (stats) stats.skip++
          lines.push(`${role.nickname || gameUid}（${gameUid}）· ${code}：之前已兑换过，跳过`)
          continue
        }
      }
      let tried = 0
      if (subscription) {
        // 自动任务跳过已经有结论的码，避免每次重复请求
        let raw = await redis.get(stateKey)
        if (!raw) {
          const legacyStateKey = `xiaoyao:redeem:${game}:${gameUid}:${code}`
          raw = await redis.get(legacyStateKey)
          if (raw) {
            await redis.set(stateKey, raw, { EX: SEEN_TTL })
            await redis.del(legacyStateKey).catch?.(() => {})
          }
        }
        // 缓存值坏了只该丢这一条记录，不能让整个订阅本轮中断
        let state = {}
        if (raw) {
          try {
            state = JSON.parse(raw) || {}
          } catch {
            state = {}
            await redis.del(stateKey).catch?.(() => {})
          }
        }
        // 旧版把纯网络故障写成 retcode:null，这种失败不代表码有问题，升级后恢复检查
        if (state.retcode === null && !state.done) state = { ...state, attempts: 0 }
        if (state.done || (state.attempts || 0) >= MAX_ATTEMPTS) continue
        // 累加而不是恒定 1：否则网络抖动 / 冷却这类非终结失败会被无限重试
        tried = Number(state.attempts) || 0
      }

      let result
      // 冷却（-2016）等足间隔后原码重试一次；重试前重新确认订阅仍然开启
      for (let attempt = 0; attempt < 2; attempt++) {
        if (subscription && !readSubs()[subscription.key]) return lines

        // 节流：跨指令、跨任务、跨游戏和角色共享。接口对同一账号有冷却，低于 6 秒容易返 -2016。
        // 键只用账号 id（accId），不能带 game：同一账号下的原神/星铁/绝区零共用一个冷却
        const gap = Math.max(6000, Number(cfgDelay()) || 6500)
        const nextKey = `xiaoyao:redeem:next:${accId || gameUid}`
        const wait = Math.min(gap, Math.max(0, Number(await redis.get(nextKey) || 0) - Date.now()))
        if (wait) await sleep(wait)
        if (subscription && !readSubs()[subscription.key]) return lines

        try {
          result = await redeemCode(game, role, cookie, code)
        } catch (err) {
          // 网关故障 / 429 限流不是这个码不行：暂停整批、不写失败次数，下一轮还有机会
          const why = err?.code === "REDEEM_GATEWAY"
            ? String(err.message || "兑换网关暂不可用")
            : err?.kind === "timeout" ? "请求超时" : "兑换接口暂时不通"
          const safeWhy = redactRedeemSecrets(why, code)
          Bot.logger.warn(`[兑换码] ${game}/${gameUid}/${digest.slice(0, 8)} 请求失败：${safeWhy}`)
          return [`${role.nickname || gameUid}（${gameUid}）· 兑换请求：${safeWhy}；本批兑换已暂停，避免重复请求`]
        }
        await redis.set(nextKey, String(Date.now() + gap), { EX: 60 })

        if (result.retcode === -2016 && attempt === 0) continue
        break
      }

      // 一键模式记下成功的码，下次重跑直接跳过（兑换码本身 7 天内不会失效）
      if (batch) {
        if (result.retcode === 0) {
          await redis.set(okKey, "1", { EX: SEEN_TTL })
          if (stats) stats.ok++
        } else if (stats) stats.fail++
      }

      if (subscription) {
        await redis.set(stateKey, JSON.stringify({
          done: isTerminal(result.retcode),
          attempts: tried + 1,
          retcode: result.retcode
        }), { EX: SEEN_TTL })
      }

      // 自动任务里「还有重试机会的非终结失败」先不推送：
      // 网络抖动、接口冷却、风控这类问题下一轮大概率自己好，
      // 每轮都推一条「兑换失败」等于给用户刷屏，等有结论了再说。
      // 凭据失效（result.stop）例外——那是账号级问题，必须让用户知道
      const quiet = !!subscription && !result.stop &&
        !isTerminal(result.retcode) && tried + 1 < MAX_ATTEMPTS
      if (quiet) {
        Bot.logger.mark(`[兑换码] ${game}/${gameUid}/${digest.slice(0, 8)} 暂时失败（${result.retcode}），稍后重试`)
      } else {
        lines.push(`${role.nickname || gameUid}（${gameUid}）· ${code}：${redactRedeemSecrets(result.msg, code)}`)
      }
      // 凭据失效或频率异常，这个账号剩下的角色和码都不用再试
      if (result.stop) break outer
    }
  }
  return lines
}

/** 结果分批发送，避免多角色多码时超出平台消息长度 */
async function report(reply, gameName, lines) {
  if (!lines.length) return
  for (let i = 0; i < lines.length; i += 12) {
    await reply(`${gameName}兑换结果：\n${lines.slice(i, i + 12).join("\n")}`)
  }
}

/**
 * 同一目标（同群 / 同私聊）的多个订阅合并成尽量少的消息
 *
 * 一个群里有 N 个人开了自动兑换，放码时会各推一条几乎一样的消息，
 * 群里直接刷屏。这里按「账号块」拼起来统一发，块头不会被拆到两条消息里。
 */
async function reportAggregated(target, blocks) {
  const chunks = []
  let cur = []
  for (const b of blocks) {
    const rows = [`${b.game} · ${b.qq}`, ...b.lines.map(l => `  ${l}`)]
    // 单块超过 14 行时只好拆，正常不会碰到
    if (cur.length && cur.length + rows.length > 14) {
      chunks.push(cur)
      cur = []
    }
    cur.push(...rows)
  }
  if (cur.length) chunks.push(cur)

  const head = blocks.length > 1 ? `自动兑换码 · ${blocks.length} 个账号` : "自动兑换码"
  for (let i = 0; i < chunks.length; i++) {
    const title = i === 0 ? head : `${head}（续）`
    await target.sendMsg(`${title}\n${chunks[i].join("\n")}`)
  }
}

/* ---------------- 自动兑换 ---------------- */

/**
 * 自动兑换任务
 *
 * 只兑换官方前瞻直播码：那才是真正限时、刚放出的码，值得立刻去兑。
 * 社区码表收录的是长期有效的码，用户手动发一次即可，没必要每分钟刷。
 */
export async function redeemAutoTask() {
  if (autoRunning) return
  const cfg = readConfig()
  if (cfg.isRedeem === false || cfg.isRedeemAuto === false) return

  const subs = readSubs()
  const entries = Object.entries(subs)
  if (!entries.length) return

  autoRunning = true
  /** 同一目标的结果先收着，跑完统一发：群里多人订阅时不会一人一条 */
  const pending = new Map()
  /**
   * 本轮取码结果按游戏缓存：同一游戏有多份订阅时只请求一次。
   * 取码模块的 5 分钟缓存只缓存成功结果，失败会清掉，所以这里得自己兜一层，
   * 否则同游戏 N 份订阅就会并发打 N 次、日志也跟着刷 N 行。
   */
  const codeCache = new Map()
  const cooldownNoted = new Set()
  const codesFor = async (game) => {
    if (!codeCache.has(game)) {
      try {
        codeCache.set(game, { codes: (await getAutoCodes(game)).map(x => x.code) })
      } catch (err) {
        codeCache.set(game, { err })
      }
    }
    const hit = codeCache.get(game)
    if (hit.err) throw hit.err
    return hit.codes
  }
  try {
    for (const [key, sub] of entries) {
      if (!sub?.qq || !REDEEM_GAMES[sub.game]) continue
      // 任务跑的过程中用户可能已经关掉了订阅
      if (!readSubs()[key]) continue

      // 手动或上一轮自动兑换撞上 429 后，冷却期内不再取码、不再查角色
      const cooldownLeft = gatewayCooldownRemaining(sub.game, "cn")
      if (cooldownLeft > 0) {
        if (!cooldownNoted.has(sub.game)) {
          cooldownNoted.add(sub.game)
          Bot.logger.mark(`[兑换码] ${sub.game} 网关限流冷却中，约 ${formatWait(cooldownLeft)} 后继续`)
        }
        continue
      }

      try {
        let codes
        try {
          codes = await codesFor(sub.game)
        } catch (err) {
          // 直播没开播 / 还没到放码时间都是常态，不是故障。
          // 但这类状态会持续十几个小时，每轮都记一行「约 3 小时后」等于刷日志，
          // 所以只在状态切换时记一次（NotStarted → NoCodeYet → 取到码）
          if (isIdleError(err)) {
            const why = idleReason(err)
            // 按状态名去重，不能拿 why 整句当键：里面「约 N 小时后」每小时都在变，
            // 用整句等于每小时都判成一次状态切换，还是每小时刷一行
            const kind = idleKind(err)
            const prev = idleState.get(sub.game)
            // 直播已开始但码还没放出时，状态会一直停在 NoCodeYet；
            // 光按「状态变化」去重的话，后台整晚没有任何输出，看着像卡死。
            // 这种情况半小时补一条心跳，一个开播夜最多三四行
            const stale = prev && kind === "NoCodeYet" && Date.now() - prev.at > 30 * 60000
            if (!prev || prev.kind !== kind || stale) {
              idleState.set(sub.game, { kind, at: Date.now() })
              Bot.logger.mark(`[兑换码] 自动兑换（${sub.game}）：${why}`)
            }
          } else throw err
          continue
        }
        if (!codes.length) continue
        idleState.delete(sub.game)

        const bot = Bot[sub.bot] || (String(Bot.uin) === String(sub.bot) ? Bot : null)
        if (!bot) {
          Bot.logger.warn(`[兑换码] 自动兑换：订阅机器人不可用 ${sub.bot}`)
          continue
        }
        const target = sub.group ? bot.pickGroup?.(sub.group) : bot.pickFriend?.(sub.qq)
        if (!target?.sendMsg) continue

        // 构造一个最小的事件对象，让 User 能按这个 qq 读到已绑定的账号
        const e = {
          user_id: sub.qq,
          self_id: sub.bot,
          bot,
          isGroup: !!sub.group,
          group_id: sub.group || undefined,
          msg: "",
          message: [],
          reply() { }
        }
        const User = (await import("../model/user.js")).default
        const user = new User(e)
        const cookie = await getRedeemCookie(e, user)
        if (!cookie) {
          Bot.logger.mark(`[兑换码] 自动兑换：${sub.qq} 凭据不可用，跳过`)
          continue
        }

        const lines = await exchangeAll({
          e,
          game: sub.game,
          cookie,
          codes,
          subscription: { key }
        })
        // 用户可能在兑换途中关掉了订阅，此时不再推送
        if (lines.length && readSubs()[key]) {
          // 同群（或同私聊）的多份订阅合并成一条，避免一人一条刷屏
          const tk = `${sub.bot || ""}:${sub.group || sub.qq}`
          if (!pending.has(tk)) pending.set(tk, { target, blocks: [] })
          pending.get(tk).blocks.push({ qq: sub.qq, game: REDEEM_GAMES[sub.game].name, lines })
        }
      } catch (err) {
        const msg = redactRedeemSecrets(err?.message || err)
        if (/请求超时|aborted|timeout/i.test(msg)) {
          Bot.logger.warn(`[兑换码] 自动兑换超时（${sub.game}），下一轮重试`)
        } else {
          Bot.logger.error(`[兑换码] 自动兑换失败（${sub.game}）：${msg}`)
        }
      }
    }

    for (const { target, blocks } of pending.values()) {
      try {
        await reportAggregated(target, blocks)
      } catch (err) {
        // 推送失败不能影响任务本身：这一轮的结果已经兑换完了
        Bot.logger.warn(`[兑换码] 自动兑换结果推送失败：${err.message}`)
      }
    }

    // 群里那份只发给订阅者所在的群，主人手里不一定看得到；外推一份兜底。
    // pending 只在「真的兑换出结果且有订阅」时才非空，没结果的那几轮不会刷屏
    if (pending.size) {
      const all = []
      for (const { blocks } of pending.values()) {
        for (const b of blocks) {
          all.push(`${b.game} · ${b.qq}`, ...b.lines.map(l => `  ${l}`))
        }
      }
      void pushMessage("redeem", "自动兑换码结果", all.join("\n"))
    }
  } finally {
    autoRunning = false
  }
}

export const rule = {
  // key 必须与导出的处理函数同名：adapter/index.js 的 dispatch 是
  // `let handler = Apps[fn]`，对不上就是 handler===undefined 被静默跳过 ——
  // 正则明明匹配、日志里却什么都没有，看起来像「指令没反应」
  redeemCodeCmd: {
    // 只认 # * % 三种前缀，避免和「#兑换码」这类查码指令抢。
    // 星布谷地还没有符号前缀，只能写游戏名（#星布谷地使用兑换码）
    // 「一键使用兑换码」必须跟着星布谷地的名字走：光写 #一键使用兑换码 是让前缀去猜游戏，
    // 另外三家有官方前瞻码源用不上它，留着只会让人以为自己的游戏也能一键兑
    // `兑换码使用` 与 genshin 插件「兑换」按钮的回调同名，靠 adapter 的优先级
    // （50，低于对方的 1000）先接管；否则会被对方先兑成单角色、不按账号节流
    reg: "^\\s*[#*%]\\s*(?:(?:星布谷地|星布|谷地)\\s*一键使用兑换码|(?:(?:星布谷地|星布|谷地|原神|星铁|星穹铁道|绝区零))?\\s*(?:使用兑换码|兑换码使用|自动兑换码))",
    describe: "使用兑换码"
  }
}
