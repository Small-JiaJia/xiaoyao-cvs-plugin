import lodash from "lodash"
import schedule from "node-schedule"
import gsCfg from "../model/gsCfg.js"
import { versionInfo, help } from "./help.js"
import { Note, DailyNoteTask, Note_appoint, noteTask, pokeNote } from "./Note.js"
import { rule as adminRule, sysCfg, updateTemp, updateMiaoPlugin, testPrivate } from "./admin.js"
import { rule as userRule, delSign, updCookie, userInfo, gclog, gachaLink, mytoken, gcPaylog, bindStoken, bindLogin_ticket, cloudToken } from "./user.js"
import { rule as signRule, sign, bbsSign, cloudSign, seach, cookiesDocHelp, signTask, signBan } from "./sign.js"
import { rule as topupLoginRule, qrCodeLogin, UserPassMsg } from "./mhyTopUpLogin.js"
import { rule as redeemRule, redeemCodeCmd, redeemAutoTask } from "./redeem.js"
import { pushMessage } from "../model/push.js"
import { rule as gachaRecordsRule, gachaRecords } from './gachaRecords.js'
import {
  rule as gachaArchiveRule,
  gachaArchiveManage,
  gachaArchiveContext,
  gachaArchiveConfirm,
} from "./gachaArchive.js"

export {
  updateTemp,
  testPrivate,
  delSign,
  gcPaylog,
  cloudSign,
  qrCodeLogin,
  seach,
  bindLogin_ticket,
  bbsSign,
  redeemCodeCmd,
  redeemAutoTask,
  UserPassMsg,
  gclog,
  gachaLink,
  mytoken,
  bindStoken,
  updateMiaoPlugin,
  userInfo,
  sign,
  versionInfo,
  cloudToken,
  Note_appoint,
  signTask,
  signBan,
  pokeNote,
  cookiesDocHelp,
  sysCfg,
  help,
  updCookie,
  DailyNoteTask,
  noteTask,
  Note,
  gachaArchiveManage,
  gachaArchiveContext,
  gachaArchiveConfirm,
  gachaRecords
}

const _path = process.cwd()

let rule = {
  versionInfo: {
    reg: "^#逍遥版本$",
    describe: "【#帮助】 逍遥版本介绍"
  },
  help: {
    reg: "^#?(逍遥)?(命令|帮助|菜单|help|说明|功能|指令|使用说明)$",
    describe: "查看插件的功能"
  },
  Note: {
    reg: "^#*(多|全|全部)*(体力|树脂|查询体力|便笺|便签)$",
    describe: "体力"
  },
  noteTask: {
    reg: "^#*((开启|关闭)体力推送|体力设置群(推送(开启|关闭)|(阈值|上限)(\\d*)))$",
    describe: "体力推送"
  },
  Note_appoint: {
    reg: "^#(体力模板(设置(.*)|列表(.*))|(我的体力模板列表|体力模板移除(.*)))$",
    describe: "体力模板设置"
  },
  pokeNote: {
    reg: "#poke#",
    describe: "体力"
  },
  ...userRule,
  ...signRule,
  ...adminRule,
  ...topupLoginRule,
  ...redeemRule,
  ...gachaRecordsRule,
  ...gachaArchiveRule
}

lodash.forEach(rule, r => {
  r.priority = r.priority || 50
  r.prehash = true
  r.hashMark = true
})

// task() 是 async，顶层直接调用返回的 Promise 没人接：
// config.yaml 缺失、cron 非法、gsCfg 抛错都会变成 unhandledRejection，
// 而这个文件是在插件加载阶段被 import 的，等于「装插件把 bot 带崩」。
// 注册失败只该是「定时任务不跑」，不该是「进程退出」。
task().catch(err => {
  Bot.logger.error(`[定时任务] 注册失败：${err?.message || err}`)
  Bot.logger.debug(`[定时任务] ${err?.stack || ""}`)
})

/**
 * 定时任务的安全执行器
 *
 * scheduleJob 的回调是同步函数，里面直接调 async 函数时返回的 Promise 没人接管，
 * 一旦抛错就变成 unhandledRejection，新版本 Node 会直接终止整个进程。
 * 米游社接口偶发 429 / 502 是常态（error.log 里就有 Too Many Requests），
 * 不能因为一次接口抖动把 bot 搞挂，所以统一在这里兜住，只记日志。
 *
 * @param {string} name 任务名，写进日志便于定位
 * @param {Function} fn 返回 Promise 的任务函数
 */
function safeTask(name, fn) {
  return function () {
    try {
      const ret = fn()
      // 同步函数也可能返回 undefined，只有 thenable 才需要接 catch
      if (ret && typeof ret.catch === "function") {
        ret.catch(err => {
          Bot.logger.error(`[定时任务][${name}] 执行失败：${err?.message || err}`)
          Bot.logger.debug(`[定时任务][${name}] ${err?.stack || ""}`)
          reportTaskError(name, err)
        })
      }
    } catch (err) {
      // fn 本身同步抛错的情况
      Bot.logger.error(`[定时任务][${name}] 执行失败：${err?.message || err}`)
      reportTaskError(name, err)
    }
  }
}

/** 定时任务崩了也推一条：这恰恰是最该通知的时候，不能只在日志里躺着 */
function reportTaskError(name, err) {
  const stack = String(err?.stack || "").split("\n").slice(0, 4).join("\n")
  void pushMessage(
    "error",
    `定时任务失败：${name}`,
    `任务：${name}\n时间：${new Date().toLocaleString("zh-CN")}\n错误：${err?.message || err}\n${stack}`
  )
}

/** 定时任务 */
async function task() {
  if (typeof test != "undefined") return
  let set = gsCfg.getfileYaml(`${_path}/plugins/xiaoyao-cvs-plugin/config/`, "config")
  // 停用的任务不注册：留空的 cron 不会在启动时刷一条「任务不会执行」的报错
  if (set.ismysSign) scheduleSafe("米游币签到", set.mysBbsTime, () => signTask("bbs"))
  if (set.isSign) scheduleSafe("米游签到", set.allSignTime, () => signTask("mys"))
  if (set.isCloudSign) scheduleSafe("云原神签到", set.cloudSignTime, () => signTask("cloud"))
  scheduleSafe("体力推送", set.noteTask, () => {
    if (set.isNoteTask) return DailyNoteTask()
  })
  // 自动兑换码：官方前瞻直播码只在开播前后几小时存在，10 分钟检查一次足够
  //
  // 这里要区分「字段缺失」和「显式留空」：
  // redeemTask 是 1.4.0 才加进模板的，而 config.yaml 只在整份文件不存在时才会
  // 从模板复制，从不做字段补全。老部署升上来时这一行根本不存在，若也不兜默认值
  // 就静默不注册，自动兑换看起来「开着却从来不跑」。
  // 显式留空（null / ""）仍然是「不注册」，想关请用 isRedeemAuto 开关。
  const redeemCron = set.redeemTask === undefined ? "0 */10 * * * ?" : set.redeemTask
  scheduleSafe("自动兑换码", redeemCron, () => redeemAutoTask())
}

/**
 * 注册定时任务，并确认它真的注册上了
 *
 * node-schedule 对非法 cron **不抛错，只返回 null**（空字符串 "" 甚至能被当成
 * 「立刻执行」）。原来这里不接返回值，用户把 config 里的时间改成 25:00 或者
 * 写了个 6 段的旧式表达式，表现就是「签到再也没跑过」，日志里一个字都没有，
 * 只能靠人肉猜。注册失败必须留一条明确的日志。
 *
 * @param {string} name 任务名
 * @param {string} expr cron 表达式
 * @param {Function} fn 任务函数
 */
function scheduleSafe(name, expr, fn) {
  // 空表达式要单独拦：实测 node-schedule 对 "" 不返回 null，而是返回一个
  // 永远不会触发的 job 对象，只靠返回值判断抓不到，任务照样静默消失
  const cron = String(expr ?? "").trim()
  if (!cron) {
    Bot.logger.error(
      `[定时任务][${name}] cron 表达式为空，该任务不会执行。` +
      `请检查 plugins/xiaoyao-cvs-plugin/config/config.yaml`
    )
    return null
  }
  let job = null
  try {
    job = schedule.scheduleJob(cron, safeTask(name, fn))
  } catch (err) {
    Bot.logger.error(`[定时任务][${name}] cron 表达式 "${cron}" 非法：${err?.message || err}`)
    return null
  }
  if (!job) {
    Bot.logger.error(
      `[定时任务][${name}] cron 表达式 "${cron}" 未被接受，该任务不会执行。` +
      `请检查 plugins/xiaoyao-cvs-plugin/config/config.yaml`
    )
    return null
  }
  Bot.logger.debug(`[定时任务][${name}] 已注册：${cron}`)
  return job
}

export { rule }
