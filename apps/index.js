import lodash from "lodash"
import schedule from "node-schedule"
import gsCfg from "../model/gsCfg.js"
import { versionInfo, help } from "./help.js"
import { Note, DailyNoteTask, Note_appoint, noteTask, pokeNote } from "./Note.js"
import { rule as adminRule, sysCfg, updateTemp, updateMiaoPlugin } from "./admin.js"
import { rule as userRule, delSign, updCookie, userInfo, gclog, mytoken, gcPaylog, bindStoken, bindLogin_ticket, cloudToken } from "./user.js"
import { rule as signRule, sign, bbsSign, cloudSign, seach, cookiesDocHelp, signTask } from "./sign.js"
import { rule as topupLoginRule, qrCodeLogin, UserPassMsg } from "./mhyTopUpLogin.js"
import { rule as redeemRule, redeemCodeCmd, redeemAutoTask } from "./redeem.js"
import { pushMessage } from "../model/push.js"

export {
  updateTemp,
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
  mytoken,
  bindStoken,
  updateMiaoPlugin,
  userInfo,
  sign,
  versionInfo,
  cloudToken,
  Note_appoint,
  signTask,
  pokeNote,
  cookiesDocHelp,
  sysCfg,
  help,
  updCookie,
  DailyNoteTask,
  noteTask,
  Note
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
  ...redeemRule
}

lodash.forEach(rule, r => {
  r.priority = r.priority || 50
  r.prehash = true
  r.hashMark = true
})

task()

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
  schedule.scheduleJob(set.mysBbsTime, safeTask("米游币签到", () => {
    if (set.ismysSign) return signTask("bbs")
  }))
  schedule.scheduleJob(set.allSignTime, safeTask("米游签到", () => {
    if (set.isSign) return signTask("mys")
  }))
  schedule.scheduleJob(set.cloudSignTime, safeTask("云原神签到", () => {
    if (set.isCloudSign) return signTask("cloud")
  }))
  schedule.scheduleJob(set.noteTask, safeTask("体力推送", () => {
    if (set.isNoteTask) return DailyNoteTask()
  }))
  // 自动兑换码：官方前瞻直播码只在开播前后几小时存在，10 分钟检查一次足够
  schedule.scheduleJob(set.redeemTask || "0 */10 * * * ?", safeTask("自动兑换码", () => redeemAutoTask()))
}

export { rule }
