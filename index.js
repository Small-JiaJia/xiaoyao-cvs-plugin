// 适配V3 Yunzai，将index.js移至app/index.js
import { currentVersion, isV3 } from "./components/Changelog.js"
import Data from "./components/Data.js"

if (!global.segment) {
  global.segment = (await import("oicq")).segment
}

export * from "./apps/index.js"

let index = { atlas: {} }
if (isV3) {
  Bot.logger = logger
  index = await Data.importModule("/plugins/xiaoyao-cvs-plugin/adapter", "index.js")
}

export const atlas = index.atlas || {}

Bot.logger.info("---------^_^---------")
Bot.logger.info(`逍遥插件${currentVersion}初始化~`)

setTimeout(async function() {
  // 整个回调体自己兜住异常。
  // redis 不可用（连接被拒 / 重试耗尽）时 redis.get 会 reject，私聊发送失败也会抛，
  // 而这里是 setTimeout 里的 async 回调，没人接这个 Promise，全都会变成
  // unhandledRejection。框架 lib/config/init.js 虽然注册了
  // process.on("unhandledRejection")（只打一条 error、不会把进程带走），
  // 但重启通知照样发不出去，日志里还多一段脏栈，不如在这里就地收掉。
  try {
    let msgStr = await redis.get("xiaoyao:restart-msg")
    let relpyPrivate = async function() {}
    if (!isV3) {
      let common = await Data.importModule("/lib", "common.js")
      if (common && common.default && common.default.relpyPrivate) {
        relpyPrivate = common.default.relpyPrivate
      }
    } else {
      // V3 下这里原本是个空函数，重启通知等于直接丢掉。
      // 改走插件自己的私聊发送：数字 QQ 与 OpenID 都会试，失败会留日志。
      relpyPrivate = (await import("./model/mys/utils.js")).default.relpyPrivate
    }
    if (msgStr) {
      // 这个 key 是重启前写进去的，可能来自旧版本格式，也可能是写到一半断电的残值。
      // 解析失败就当这条通知不存在，顺手清掉坏值，免得每次启动都踩一次。
      let msg = null
      try {
        msg = JSON.parse(msgStr)
      } catch (err) {
        Bot.logger.warn(`[重启通知] 缓存内容不是合法 JSON，已丢弃：${String(msgStr).slice(0, 80)}`)
      }
      if (msg && msg.qq) {
        await relpyPrivate(msg.qq, msg.msg)
        let msgs = [ `当前逍遥版本: ${currentVersion}`, "您可使用 #逍遥版本 命令查看更新信息" ]
        await relpyPrivate(msg.qq, msgs.join("\n"))
      }
      await redis.del("xiaoyao:restart-msg")
    }
  } catch (err) {
    Bot.logger.warn(`[重启通知] 发送失败，已跳过：${err?.message || err}`)
  }
}, 1000)
