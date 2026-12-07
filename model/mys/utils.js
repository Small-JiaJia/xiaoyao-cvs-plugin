import _ from "lodash"
import moment from "moment"

async function sleepAsync(sleepms) {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      resolve()
    }, sleepms)
  })
}

async function randomSleepAsync(end) {
  let sleep = 4 * 1000 + _.random((end || 5) * 1000)
  await sleepAsync(sleep)
}
function randomString(length, os = false) {
  let randomStr = ""
  for (let i = 0; i < length; i++) {
    randomStr += _.sample(os
      ? "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
      : "abcdefghijklmnopqrstuvwxyz0123456789")
  }
  return randomStr
}
async function redisDel(userId, type = "bbs") {
  return await redis.del(`xiaoyao:${type}:${userId}`)
}
async function redisGet(userId, type = "bbs") {
  const raw = await redis.get(`xiaoyao:${type}:${userId}`)
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    // 缓存内容坏了（旧版本写进去的格式、或写了一半）就当没命中：
    // 直接 JSON.parse 会抛，把「查一下有没有缓存」变成整条指令失败
    await redis.del(`xiaoyao:${type}:${userId}`)
    return null
  }
}
async function redisSet(userId = "all", type = "bbs", data, time = 0) {
  let dayTime = moment(Date.now()).add("days", 1).format("YYYY-MM-DD 00:00:00")
  let newdate = (new Date(dayTime).getTime() - new Date().getTime()) / 1000 // 获取隔天凌晨的时间差
  if (time !== 0) {
    newdate = time
  }
  return await redis.set(`xiaoyao:${type}:${userId}`, JSON.stringify(data), {
    EX: parseInt(newdate)
  })
}

/** 把「单个 id / id 数组 / 逗号串」统一成去重后的字符串数组 */
function normalizeUserId(userId) {
  const list = Array.isArray(userId)
    ? userId
    : String(userId ?? "").split(",")
  const ids = []
  for (const raw of list) {
    // 多账号时插件自己会给同一个 qq 的第二个账号加 `#序号` 后缀（`8458567#2`），
    // 那只是内存里的键，发私聊要还原成真正的接收者
    const id = String(raw ?? "").trim().replace(/#\d+$/, "")
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * 拿到「真正负责发消息」的 bot 实例
 *
 * Lain-plugin 用 Proxy 包了全局 Bot，把 pickUser 指到 pickFriend，而 pickFriend
 * 又以 `Bot.fl` 为前提：QQBot 的 fl 恒空，非数字 id 走到那里只会打一行
 * 「获取好友对象错误：找不到好友 …」然后返回 undefined —— 连错误都发不出去。
 * 适配器实例本身（`Bot[Bot.uin]`）有独立的 pickUser / pickFriend / sendFriendMsg，
 * 必须绕过这层才能把 OpenID 交给 resolveOpenid 去处理。
 */
function resolveBot() {
  const found = []
  const seen = new Set()
  const add = (b) => {
    if (b && typeof b === "object" && !seen.has(b)) {
      seen.add(b)
      found.push(b)
    }
  }
  // 机器人实例的登记位置随框架/适配器不同：Bot[uin]、Bot.adapter 列表、
  // 以及适配器自己写上去的 Bot[机器人号]（Lain 的 QQBot 就是这么登记的）
  try { add(Bot?.[Bot?.uin]) } catch { }
  try {
    if (Array.isArray(Bot?.adapter)) for (const id of Bot.adapter) add(Bot?.[id])
  } catch { }
  try { for (const key of Object.keys(Bot)) add(Bot?.[key]) } catch { }

  const usable = (b) => typeof b?.sendPrivateMsg === "function" ||
    typeof b?.pickUser === "function" || typeof b?.pickFriend === "function"

  // 优先 QQBot 适配器实例：它内部会走 resolveOpenid，只有 OpenID 能被直发
  const qqbot = found.find(b => b?.adapter === "QQBot" && usable(b))
  if (qqbot) return qqbot
  return found.find(usable) || Bot
}

/**
 * 发送私聊消息
 *
 * 以前这里拿 `Bot.fl.get(userId)` 当「能不能发」的前置条件。这套环境是 QQ 官方
 * 机器人（qq-group-bot），它的 getFriendList() 直接抛 UnsupportedMethodError，
 * Bot.fl 永远是空 Map，于是 `if (friend)` 永不成立 —— 所有私聊回报（含每次定时
 * 签到的收尾汇总）都被静默丢掉，日志里一条痕迹都没有。
 *
 * 现在改成：好友表里有就优先用它（能带昵称、适配 icqq/OneBot），没有也照样交给
 * 适配器解析；候选 id 里数字 QQ 与 OpenID 都会试一遍（QQBot 只认 OpenID，icqq 只认
 * 数字 QQ），逐个尝试，成功/失败都留日志，并返回是否真的送到。
 *
 * @param {string|number|string[]} userId 接收者，可传多个候选
 * @param {any} msg 消息
 * @param {{trace?: Array<{id:string, ok:boolean, error?:string}>}} [opts] 传入 trace 可拿到每个候选的结果（#测试私聊 用）
 * @returns {Promise<boolean>} 是否送达
 */
async function relpyPrivate(userId, msg, opts = {}) {
  const trace = Array.isArray(opts?.trace) ? opts.trace : null
  const ids = normalizeUserId(userId)
  if (!ids.length) {
    Bot.logger.warn("[私聊] 没有可用的接收者 id，已跳过")
    return false
  }
  const hasFriend = (id) => !!Bot.fl?.get?.(id)
  // 好友表里有的排前面：那条能带昵称，也说明适配器认这个 id
  const ordered = [...ids.filter(hasFriend), ...ids.filter(id => !hasFriend(id))]
  let lastErr = null
  for (const id of ordered) {
    try {
      const friend = Bot.fl?.get?.(id)
      const bot = resolveBot()
      // 优先用适配器自己的 pickUser（它内部会走 resolveOpenid，OpenID 能直发）；
      // 只有拿不到实例时才退回全局 Bot.pickUser
      const target = typeof bot.pickUser === "function"
        ? bot.pickUser(id)
        : bot.pickFriend?.(id)
      if (!target || typeof target.sendMsg !== "function") {
        throw new Error("当前适配器不支持私聊（pickUser 没返回可用的 sendMsg）")
      }
      await target.sendMsg(msg)
      Bot.logger.mark(`发送好友消息${friend?.nickname ? `[${friend.nickname}]` : ""}(${id})`)
      trace?.push({ id, ok: true })
      return true
    } catch (err) {
      lastErr = err
      trace?.push({ id, ok: false, error: String(err?.message || err) })
      // 用 mark 而不是 debug：这套日志只落盘 MARK / ERRO，debug 写完就没了，
      // 私聊为什么没送到又变成没人知道的事
      Bot.logger.mark(`[私聊] 候选 ${id} 未成功：${err?.message || err}（继续试下一个）`)
    }
  }
  // 全部候选都没送出去。以前是彻底无声，导致「QQ 为什么没收到签到结果」只能靠翻代码猜；
  // 现在必须留痕，并把「推送还能兜底」写清楚
  Bot.logger.warn(
    `[私聊] 发送失败（候选 ${ordered.join(" / ")}）：${lastErr?.message || lastErr || "未知原因"}` +
    `。若已配置外部推送，结果仍可收到`
  )
  return false
}
async function replyMake(e, _msg, lenght) {
  const bot = e.bot || Bot
  let nickname = bot.nickname
  if (e.isGroup) {
    if (bot.getGroupMemberInfo) {
      try {
        let info = await bot.getGroupMemberInfo(e.group_id, bot.uin)
        nickname = info.card || info.nickname
      } catch {}
    }
  }
  let msgList = []
  for (let [ index, item ] of Object.entries(_msg)) {
    if (index < lenght) {
      continue
    }
    msgList.push({
      message: item,
      nickname,
      user_id: bot.uin
    })
  }
  if (e.isGroup) {
    msgList = await e.group.makeForwardMsg(msgList)
  } else {
    msgList = await e.friend.makeForwardMsg(msgList)
  }
  if (e._reply) {
    e._reply(msgList)
  } else {
    e.reply(msgList)
  }
}

function getServer(uid, isSr = false) {
  switch (String(uid).slice(0, -8)) {
    case "1":
    case "2":
      return isSr ? "prod_gf_cn" : "cn_gf01" // 官服
    case "5":
      return isSr ? "prod_qd_cn" : "cn_qd01" // B服
    case "6":
      return isSr ? "prod_official_usa" : "os_usa" // 美服
    case "7":
      return isSr ? "prod_official_euro" : "os_euro" // 欧服
    case "8":
    case "18":
      return isSr ? "prod_official_asia" : "os_asia" // 亚服
    case "9":
      return isSr ? "prod_official_cht" : "os_cht" // 港澳台服
  }
  return isSr ? "prod_gf_cn" : "cn_gf01"
}
async function getCookieMap(cookie) {
  let cookieArray = cookie.replace(/\s*/g, "").split(";")
  let cookieMap = new Map()
  for (let item of cookieArray) {
    let entry = item.replace("=", "~").split("~")
    if (!entry[0]) continue
    cookieMap.set(entry[0], entry[1])
  }
  return cookieMap || {}
}
/**
 *
 * @param {e} e
 * @param {撤回的消息id} r
 * @param {多久撤回(秒)} times
 */
function recallMsg(e, r, times) {
  setTimeout(() => {
    if (e?.group?.recallMsg && r?.message_id) {
      e?.group?.recallMsg(r?.message_id)
    } else if (e?.friend?.recallMsg && r?.message_id) {
      e?.friend?.recallMsg(r?.message_id)
    }
  }, 1000 * times)
}

/**
 * 从二维码地址中安全解析 ticket
 * @param url 二维码地址
 * @returns ticket，解析失败返回空字符串
 */
function parseTicket(url) {
  try {
    return new URL(url).searchParams.get("ticket") || ""
  } catch {
    return ""
  }
}

/**
 * 脱敏账号id，仅保留首尾各两位
 * @param id 账号id
 */
function maskId(id) {
  let str = String(id ?? "")
  if (str.length <= 4) return "****"
  return `${str.slice(0, 2)}****${str.slice(-2)}`
}

export default {
  sleepAsync,
  redisDel,
  getServer,
  randomSleepAsync,
  replyMake,
  randomString,
  redisGet,
  redisSet,
  recallMsg,
  relpyPrivate,
  getCookieMap,
  parseTicket,
  maskId
}
