import moment from "moment"
import lodash from "lodash"
import User from "../model/user.js"
import { Data } from "../components/index.js"
import { addBan, removeBan, clearBan, formatBan } from "../model/signBan.js"
const _path = process.cwd()
let ForumData = Data.readJSON(`${_path}/plugins/xiaoyao-cvs-plugin/defSet/json`, "mys")
// 游戏签到只认真正的游戏：大别野这类社区版块没有游戏内签到，不进这条指令
const GameForums = lodash.filter(ForumData, v => v.game !== false)
// #禁 / #解 后面必须紧跟游戏名（含别名），不能写成 ^#(禁|解) 一刀切：
// 那样会把 yenai 的 #禁言、#解除禁言 也抢过来，群里禁言就没法用了
const BAN_GAME_WORDS = [ ...new Set(
  GameForums.flatMap(v => [ v.name, ...(Array.isArray(v.otherName) ? v.otherName : []) ])
) ].filter(Boolean)
const BAN_GAME_REG = BAN_GAME_WORDS
  .sort((a, b) => b.length - a.length)
  .map(s => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|")
// 社区版块名（含大别野）：它没有游戏内签到，但有独立的社区版块
const CommunityBoards = lodash.map(ForumData, "name").join("|")
export const rule = {
  sign: {
    // 不限游戏的统称只认「米游签到」；「游戏」「米哈游」「mhy」三种旧写法都已移除，
    // 单游戏签到（#原神签到、#星布谷地签到 等）不受影响
    reg: `^#*(${lodash.map(GameForums, v => v.otherName.join("|")).join("|")}|米游)签到$`,
    describe: "游戏内每日签到（本账号）"
  },
  bbsSign: {
    // 米游币社区签到。社区/米游社/mys 后面必须跟版块名——不带版块时只剩一个 #米游签到
    // 是游戏内签到，两个字之差以前最容易发错；不带版块统一走 #米游币签到
    reg: `^#*(?:(米游社|mys|社区)(${CommunityBoards})签到|米游币(${CommunityBoards})?签到)$`,
    describe: "米游币社区签到（本账号，各版块共享进度）"
  },
  cloudSign: {
    reg: "^#*云原神签到$",
    describe: "云原神签到（本账号）"
  },
  seach: {
    reg: "^#*(米游币|米币|云原神)查询$",
    describe: "米游币、云原神查询"
  },
  cookiesDocHelp: {
    reg: "^#*(米游社|cookies|米游币|stoken|Stoken|云原神|云)(帮助|教程|绑定)$",
    describe: "cookies获取帮助"
  },
  signTask: {
    // 本机全部账号（定时任务同款）。范围只用「全部账号」前缀表达，任务名沿用单账号写法，
    // 不再出现「XX全部签到」那种「全部」既指版块又指账号的写法
    reg: "^#*(全部账号(米游|米游币|云原神)签到|(米社|米游币|云原神)全部签到)$",
    describe: "批量签到（本机全部账号）"
  },
  signBan: {
    // 一个字的写法，不用空格也不用「禁用 / 解禁」四个字
    // 写法：#禁原神 / #禁原神100000000 / #解原神100000000 / #禁（列表）/ #解全部
    // 后面必须紧跟游戏名，或只有「#禁」「#解全部」这几种固定形态，
    // 否则会抢走 yenai 的 #禁言 / #解除禁言
    // 空格可有可无：#禁原神100000000 和 #禁 原神 100000000 都认，写起来不别扭
    // 必须写成单个字符串：README / 回归的指令真实性检查是按字符串转 RegExp 解析的，
    // 拆成多段相加会只抓到第一段，解禁那半边就查不到。第二段要求带游戏名或「全部」，
    // 所以裸 #解禁 不会命中——那是群管理的解禁，留给 yenai
    reg: `^#禁(?:用)?\\s*($|列表|${BAN_GAME_REG})|^#解(?:禁)?\\s*(全部|所有|清空|${BAN_GAME_REG})|^#解\\s*$`,
    describe: "设置某个游戏或角色不参与签到"
  }
}
export async function cloudSign(e) {
  let user = new User(e)
  START = moment().unix()
  if (!e.yuntoken) {
    e.reply("尚未绑定云原神账号！")
    return true
  }
  let res = await user.cloudSign()
  await replyMsg(e, res.message)
  return true
}
const checkAuth = async function(e) {
  if (!e?.isMaster && e?.reply) {
    e?.reply(`只有主人才能命令我哦~
    (*/ω＼*)`)
    return false
  }
  return true
}

export async function signTask(e) {
  if (e && !await checkAuth(e)) {
    return true
  }
  let user = new User(e)
  // 先认 米游币（社区）再认 云原神，最后才落到游戏内——「全部账号米游币签到」里也有「米游」，
  // 顺序反了会被当成游戏内签到
  let msg = String(e?.msg || "")
  let task = /米游币/.test(msg) ? "bbs" : /云原神/.test(msg) ? "cloud" : /米社|米游/.test(msg) ? "mys" : ""
  if (!task) {
    task = e
    e = ""
  }
  if (task === "bbs") {
    await user.bbsTask(e)
  }
  if (task === "cloud") {
    await user.cloudTask(e)
  }
  if (task === "mys") {
    await user.signTask(e)
  }
  return true
}
/** 从一段文字里认出游戏名：别名（ys / 崩崩崩 等）也认，长度优先避免「崩坏3」被短别名抢走 */
function matchBanTarget(text) {
  const alias = BAN_GAME_WORDS.find(word => text.startsWith(word))
  if (!alias) return null
  const game = GameForums.find(f => f.name === alias || f.otherName?.includes(alias))
  const uid = text.slice(alias.length).trim()
  if (uid && !/^\d{5,}$/.test(uid)) return null
  return { game: game.name, uid: uid || undefined }
}

const BAN_TIP = () =>
  `可选游戏：${GameForums.map(f => f.name).join(" / ")}\n` +
  `#禁原神　整个游戏都不签\n` +
  `#禁原神100000000　只这个角色不签\n` +
  `#解原神100000000　恢复这个角色\n` +
  `#解原神　恢复整个游戏\n` +
  `#禁　查看当前设置　·　#解全部　全部清除\n` +
  `（游戏名后面不空格也行，空格只为了好读）`

/**
 * 按游戏 / 游戏 uid 设置本账号不参与签到
 *
 * 只影响本账号（e.user_id 对应的那份凭据），别人不受影响：
 * 同一个人不玩某个游戏，不代表同群其他人也不玩。
 */
export async function signBan(e) {
  const userId = e.user_id
  const body = String(e?.msg || "").replace(/^#+/, "").trim()
  const isUnban = body.startsWith("解")
  // 兼容以前的四个字写法，错一个字也不会当没听见
  const rest = body.replace(/^(禁用|解禁|禁|解)/, "").trim()

  if (!rest) {
    // 光发「#禁」= 看当前设置，比再记一个「列表」省事
    if (isUnban) {
      e.reply(`这条指令要带游戏名。\n${BAN_TIP()}`)
    } else {
      e.reply(`当前账号的签到设置：\n${formatBan(userId)}\n\n${BAN_TIP()}`)
    }
    return true
  }
  if (/^(列表|list)$/i.test(rest)) {
    e.reply(`当前账号的签到设置：\n${formatBan(userId)}\n\n${BAN_TIP()}`)
    return true
  }
  if (isUnban && /^(全部|所有|清空|clear)$/i.test(rest)) {
    const r = clearBan(userId)
    e.reply(r.changed ? "已恢复全部签到" : "当前本来就没有设置不签")
    return true
  }

  const target = matchBanTarget(rest)
  if (!target) {
    e.reply(`请检查游戏名和角色 UID。\n${BAN_TIP()}`)
    return true
  }
  const { game, uid } = target

  if (isUnban) {
    const r = removeBan(userId, game, uid)
    e.reply(r.changed
      ? `已恢复：${game}${uid ? ` 的角色 ${uid}` : ""}照常签到`
      : `${game}${uid ? ` 的角色 ${uid}` : ""}本来就没有设置不签`)
    return true
  }

  const r = addBan(userId, game, uid)
  e.reply(r.changed
    ? (uid
      ? `已设置：${game} 的角色 ${uid} 不签`
      : `已设置：${game} 整个游戏不签（连绑定都不查）`)
    : "这项设置本来就在，无需重复添加")
  return true
}

export async function cookiesDocHelp(e) {
  let user = new User(e)
  e.reply(`【${e.msg.replace(/帮助|教程|绑定/g, "")}帮助】${await user.docHelp(e.msg)}`)
  return true
}
export async function seach(e) {
  let user = new User(e)
  START = moment().unix()
  let res
  if (e.msg.includes("币")) {
    res = await user.bbsSeachSign()
  } else {
    res = await user.cloudSeach()
  }
  await replyMsg(e, res.message)
  return true
}
export async function bbsSign(e) {
  let user = new User(e)
  START = moment().unix()
  let res = await user.bbsSeachSign()
  if (res.isOk && res?.data?.can_get_points !== 0) {
    // 不带版块时统一按「全部」算（各版块共享进度，随便落一个都行）
    let msg = e.msg.replace(/(米游币|米游社|mys|社区|签到|#)/g, "") || "全部"
    let forumData = await user.getDataList(msg)
    e.reply(`开始尝试${msg}社区签到，各版块进度共享，签一次即可，预计几秒完成~`)
    res = await user.getbbsSign(forumData)
  }
  await replyMsg(e, res.message)
  return true
}
let START
export async function sign(e) {
  let user = new User(e)
  START = moment().unix()
  let msg = e.msg.replace(/#|签到|井|米游社|mys|社区/g, "")
  let ForumData = await user.getDataList(msg)
  e.reply(`开始尝试${msg}签到\n预计${msg == "全部" ? "60" : "5-10"}秒~`)
  let res = await user.multiSign(ForumData, true)
  await replyMsg(e, res.message)
  return true
}
async function replyMsg(e, resultMessage) {
  const END = moment().unix()
  Bot.logger.info(`运行结束, 用时 ${END - START} 秒`)
  resultMessage += `\n用时 ${END - START} 秒`
  e.reply([ segment.at(e.user_id), "\n" + resultMessage ])
}
