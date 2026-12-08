import fs from "fs"
import { exec } from "child_process"
import lodash from "lodash"
import { Cfg } from "../components/index.js"
import Common from "../components/Common.js"

let cfgMap = {
  "体力": "sys.Note",
  "帮助": "sys.help",
  "戳一戳": "note.poke",
  "模板": "mb.len",
  "获取sk": "ck.sk",
  "扫码绑定": "mhy.qrcode"
}
let sysCfgReg = `^#逍遥设置\\s*(${lodash.keys(cfgMap).join("|")})?\\s*(.*)$`

export const rule = {
  testPrivate: {
    hashMark: true,
    // 主人专用：逐个候选发一条，确认私聊回报走通了哪一路。
    // 官方机器人拿不到好友列表，排查私聊失败时只能靠这条指令，保留不删
    reg: "^#*(测试私聊|私聊测试)$",
    describe: "【#管理】检测私聊回报通道"
  },
  updateMiaoPlugin: {
    hashMark: true,
    reg: "^#逍遥插件(强制)?更新",
    describe: "【#管理】插件更新"
  },
  updateTemp: {
    hashMark: true,
    reg: "^#逍遥模板(强制)?更新$",
    describe: "【#管理】更新体力模板"
  },
  sysCfg: {
    hashMark: true,
    reg: sysCfgReg,
    describe: "【#管理】系统设置"
  }
}

const _path = process.cwd()
const resPath = `${_path}/plugins/xiaoyao-cvs-plugin/resources/`
const notePlus = `${resPath}/BJT-Templet/`

export async function sysCfg(e, { render }) {
  if (!await checkAuth(e)) return true

  let cfgReg = new RegExp(sysCfgReg)
  let regRet = cfgReg.exec(e.msg)
  if (!regRet) return true

  // sysCfgReg 只有两个捕获组：1=配置名，2=值。
  // 原来拿 regRet[2]（其实是值）去 cfgMap 里查配置名、拿 regRet[3]（不存在）当值，
  // 两个都错位了一格：cfgMap["关闭"] 恒为 undefined，所以 #逍遥设置体力关闭 这类指令
  // 一律静默失效，只有渲染卡片能正常出来，看着像「指令没反应」。
  let cfgKey = cfgMap[regRet[1]]
  let val = (regRet[2] || "").trim()

  if (cfgKey) {
    if (cfgKey === "mb.len" || cfgKey === "mhy.qrcode") {
      // 数字档位：没给值就保持原样，别把用户已经调好的值清成 0
      const max = cfgKey === "mb.len" ? 2 : 3
      const num = parseInt(val, 10)
      if (!Number.isNaN(num)) Cfg.set(cfgKey, Math.min(max, Math.max(num, 0)))
    } else {
      Cfg.set(cfgKey, !/关闭/.test(val))
    }
  }

  let cfg = {
    help: getStatus("sys.help", false),
    Note: getStatus("sys.Note", false),
    len: Cfg.get("mb.len", 0),
    poke: getStatus("note.poke", false),
    isSk: getStatus("ck.sk", false),
    qrcode: Cfg.get("mhy.qrcode", 0),
    notePlus: fs.existsSync(notePlus),
    bg: await rodom()
  }

  return await Common.render("admin/index", { ...cfg }, { e, render, scale: 1.4 })
}

const rodom = async function() {
  let image = fs.readdirSync(`${resPath}/admin/imgs/bg`)
  return image.length == 1 ? image[0] : image[lodash.random(0, image.length - 1)]
}

const checkAuth = async function(e) {
  return await e.checkAuth({
    auth: "master",
    replyMsg: "只有主人才能命令我哦~\n    (*/ω＼*)"
  })
}

/**
 * 临时自测：#测试私聊
 *
 * 私聊回报通道在 QQ 官方机器人下有一堆前提（好友表为空、数字 QQ 要映射成
 * OpenID、群成员 openid 和 C2C openid 又不是同一个），只靠看日志判断太慢。
 * 这个指令把候选 id 逐个试一遍，把「哪个通了、哪个为什么没通」直接回到聊天里。
 *
 * 验证完就和 rule.testPrivate 一起删掉。
 */
export async function testPrivate(e) {
  if (!await checkAuth(e)) return true
  const gsCfg = (await import("../model/gsCfg.js")).default
  const utils = (await import("../model/mys/utils.js")).default

  // 这条指令在哪发的很关键：私聊场景里 e.user_id 就是 C2C openid（可以直接用来推送），
  // 群场景里它是群成员 openid（发不了私聊）
  const isPrivate = !!(e.isPrivate || e.message_type === "private" || e.sub_type === "friend"
    || (!e.group_id && e.user_id))
  const selfId = String(e.user_id ?? "").trim()

  const ids = await gsCfg.getMasterIds()
  if (isPrivate && selfId && !ids.includes(selfId)) ids.unshift(selfId)
  if (!ids.length) return e.reply("配置里 masterQQ 是空的，没有可用的发送对象")

  const trace = []
  const stamp = new Date().toLocaleString("zh-CN", { hour12: false })
  const sent = await utils.relpyPrivate(
    ids,
    `【私聊通道自测】\n发送时间：${stamp}\n收到这条就说明私聊回报能用了。`,
    { trace }
  )

  const hit = trace.find(t => t.ok)
  // 私聊里自己发出来的那条通了 = 拿到了可以长期使用的 C2C openid，存下来
  const saved = !!(sent && isPrivate && hit && hit.id === selfId && gsCfg.setMasterPrivateId(selfId))

  const lines = ids.map(id => {
    const one = trace.find(t => t.id === id)
    if (!one) return `· ${id}：未尝试（前面已经送达）`
    const tag = id === selfId && isPrivate ? "（本次私聊的 openid）" : ""
    return one.ok ? `✅ ${id}${tag}：已送达` : `❌ ${id}${tag}：${one.error}`
  })
  const head = sent
    ? "私聊发送结果：成功 ✅ 去 QQ 私聊看看有没有那条测试消息"
    : "私聊发送结果：全部失败 ❌"
  const tip = sent
    ? (saved
      ? "已把这条私聊 openid 记到 data/private-openid.json，以后定时任务直接用它（不用再私聊我一次）"
      : "（这条指令在群里发也算，送达的是配置里的候选 id；想让它长期可用，请在私聊里发一次本指令）")
    : "如果配置里那串 openid 是从群消息场景记下来的，C2C 私聊用不了它：先私聊我随便发一句话，再**在私聊里**发一次本指令"

  return e.reply(`${head}\n${lines.join("\n")}\n${tip}`)
}

const getStatus = function(rote, def = true) {
  if (Cfg.get(rote, def)) {
    return "<div class=\"cfg-status\" >已开启</div>"
  } else {
    return "<div class=\"cfg-status status-off\">已关闭</div>"
  }
}

let timer

export async function updateMiaoPlugin(e) {
  if (!await checkAuth(e)) return true
  let isForce = e.msg.includes("强制")
  let command = "git  pull"
  if (isForce) {
    // 强制更新原来是 `git checkout . && git pull`：checkout . 会**直接丢弃**工作区
    // 所有未提交改动，用户自己改过的配置/代码没有任何提示就没了，且无法恢复。
    // 改成 stash：一样能回到干净的远端状态，但改动留在 git stash 里，
    // 事后 git stash list / git stash pop 能捞回来。保不住的东西不该被静默删掉。
    command = "git stash push -u -m xiaoyao-force-update && git  pull"
    e.reply("正在执行强制更新操作，请稍等\n本地未提交的改动会存入 git stash（可用 git stash list 查看）")
  } else {
    e.reply("正在执行更新操作，请稍等")
  }
  exec(command, { cwd: `${_path}/plugins/xiaoyao-cvs-plugin/` }, function(error, stdout) {
    if (/Already up[ -]to[ -]date/.test(stdout) || stdout.includes("最新")) {
      e.reply("目前已经是最新版逍遥插件了~")
      return true
    }
    if (error) {
      e.reply("逍遥插件更新失败！\nError code: " + error.code + "\n" + error.stack + "\n 请稍后重试。")
      return true
    }
    e.reply("逍遥插件更新成功，尝试重新启动Yunzai以应用更新...")
    timer && clearTimeout(timer)
    redis.set("xiaoyao:restart-msg", JSON.stringify({
      msg: "重启成功，新版逍遥插件已经生效",
      qq: e.user_id
    }), { EX: 30 })
    timer = setTimeout(function() {
      // 判断依据从 process.argv[1] 改成 process.env.pm_id：
      //   argv[1] 是入口脚本路径（F:\Miao-Yunzai\app.js），里面永远不会出现 "pm2"，
      //   所以原来这个 if 恒不成立，不管怎么跑都会落到 `npm run start`。
      //   而本机 package.json 里 start = `pm2 start ./config/pm2/pm2.json`：
      //     - 已经在 pm2 下：会因同名进程已存在而报错
      //     - 手动 `node app` 前台跑：会**再起一份**，两个 bot 同时在线，
      //       签到、推送、回复全部双份
      //   pm_id 只有 pm2 托管时才存在，是可靠判据。
      const underPm2 = process.env.pm_id !== undefined
      if (!underPm2) {
        // 前台手动运行没法自己重启：exec 一个 pm2 start 只会造成双开，
        // 直接告诉用户怎么做，别偷偷多起一个进程
        e.reply(
          "当前是手动前台运行，无法自动重启。\n" +
          "请按 Ctrl+C 结束当前进程后重新执行 node app 以应用新版逍遥插件。"
        )
        Bot.logger.mark("[更新] 手动运行模式，跳过自动重启，请自行重启")
        return true
      }
      exec("npm run restart", function(err, out) {
        if (err) {
          e.reply("自动重启失败，请手动重启以应用新版逍遥插件。\nError code: " + err.code + "\n" + err.stack + "\n")
          Bot.logger.error(`重启失败\n${err.stack}`)
          return true
        } else if (out) {
          Bot.logger.mark("重启成功，运行已转为后台，查看日志请用命令：npm run log")
          Bot.logger.mark("停止后台运行命令：npm stop")
          process.exit()
        }
      })
    }, 1000)
  })
  return true
}

export async function updateTemp(e) {
  if (!await checkAuth(e)) return true
  let command = ""
  let url = `${resPath}/BJT-Templet/`
  if (fs.existsSync(url)) {
    e.reply("开始尝试更新，请耐心等待~")
    command = "git pull"
    if (e.msg.includes("强制")) {
      // 和 updateMiaoPlugin 同一个问题：checkout . 会静默丢弃用户对模板的本地改动。
      // 这里操作的是 BJT-Templet 模板仓库，用户改过模板（配色、布局）的情况很常见，
      // 一律改 stash，改动能捞回来。
      command = "git stash push -u -m xiaoyao-template-force-update && git pull"
      e.reply("正在执行强制更新操作，请稍等\n本地未提交的改动会存入 git stash（可用 git stash list 查看）")
    } else {
      e.reply("正在执行更新操作，请稍等")
    }
    exec(command, { cwd: url }, function(error, stdout) {
      if (/Already up to date/.test(stdout) || stdout.includes("最新")) {
        e.reply("目前所有模板都已经是最新了~")
        return true
      }
      let numRet = /(\d*) files changed,/.exec(stdout)
      if (numRet && numRet[1]) {
        e.reply(`报告主人，更新成功，此次更新了${numRet[1]}个文件~`)
        return true
      }
      if (error) {
        e.reply("更新失败！\nError code: " + error.code + "\n" + error.stack + "\n 请稍后重试。")
      } else {
        e.reply("体力扩展包更新成功~")
      }
    })
  } else {
    command = `git clone https://gitee.com/SmallK111407/BJT-Template.git "${url}"`
    e.reply("开始尝试安装体力扩展包，可能会需要一段时间，请耐心等待~")
    exec(command, function(error) {
      if (error) {
        e.reply("体力扩展包安装失败！\nError code: " + error.code + "\n" + error.stack + "\n 请稍后重试。")
      } else {
        e.reply("体力扩展包安装成功！您后续也可以通过 #逍遥模板更新 命令来更新模板")
      }
    })
  }
  return true
}
