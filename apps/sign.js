import moment from "moment"
import lodash from "lodash"
import User from "../model/user.js"
import { Data } from "../components/index.js"
const _path = process.cwd()
let ForumData = Data.readJSON(`${_path}/plugins/xiaoyao-cvs-plugin/defSet/json`, "mys")
// 游戏签到只认真正的游戏：大别野这类社区版块没有游戏内签到，不进这条指令
const GameForums = lodash.filter(ForumData, v => v.game !== false)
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
