import crypto from "node:crypto"
import fs from "node:fs"
import YAML from "yaml"

/**
 * 外部推送：把定时任务的结果发到 QQ 之外的地方
 *
 * 为什么要有它：签到结果原来只走 e.reply / utils.relpyPrivate(主人QQ)，
 * 机器人掉线、主人 QQ 没填、号被风控，这一天的结果就没了 —— 而这恰恰是最该知道的时候。
 *
 * 设计原则：
 * 1. 旁路，不是主路。推送失败只记日志，不影响签到本身，也不影响 QQ 推送。
 * 2. 默认关闭。config.yaml 里 push.enable 为 false 时一行网络请求都不会发。
 * 3. 每个渠道有独立开关，默认全关。填了 key 不等于启用，必须把对应开关打开。
 * 4. 每个渠道独立 try/catch。企业微信挂了不影响钉钉。
 * 5. 每个渠道的值都允许直接填完整 URL：自建反向代理、测试本地服务都用得上。
 *
 * 渠道值怎么填（都写在 config.yaml 的 push 段，开关与值成对出现）：
 *   enableWecom / wecom                 企业微信机器人 webhook 的 key，或完整 URL
 *   enableDingtalk / dingtalk           钉钉机器人 webhook 完整 URL（必须带 access_token）
 *   dingtalkSecret                      钉钉「加签」密钥（安全设置里以 SEC 开头），没开加签就留空
 *   enablePushplus / pushplus           pushplus.plus 的 token
 *   enableServerchan / serverchan       Server酱的 SendKey（SCT 开头），也吃旧的 SCKEY 域名 URL
 *   enableTelegram / telegram           Bot token；telegramChat 填 chat_id
 *   enableBark / bark                   Bark 的 key，或完整 https://api.day.app/xxx
 *   enableCoolpush / coolpush           CoolPush（酷推）的 Skey，或完整地址
 *   enableTeams / teams                 Microsoft Teams 频道 webhook 完整地址
 */

const DEFAULT_CFG = {
  enable: false,
  onSign: true,
  onError: true,
  onRedeem: true,
  onNote: false,
  // 每个渠道独立开关，默认全关
  enableWecom: false,
  enableDingtalk: false,
  enablePushplus: false,
  enableServerchan: false,
  enableTelegram: false,
  enableBark: false,
  enableCoolpush: false,
  enableTeams: false,
  wecom: "",
  dingtalk: "",
  dingtalkSecret: "",
  pushplus: "",
  serverchan: "",
  telegram: "",
  telegramChat: "",
  bark: "",
  coolpush: "",
  teams: ""
}

/** 场景 → 开关字段。三个签到共用一个开关，用户理解成本低 */
const SCENE_FLAG = {
  sign: "onSign",
  bbs: "onSign",
  cloud: "onSign",
  error: "onError",
  redeem: "onRedeem",
  note: "onNote"
}

const TEXT_FIELDS = [
  "wecom", "dingtalk", "dingtalkSecret", "pushplus", "serverchan",
  "telegram", "telegramChat", "bark", "coolpush", "teams"
]
const BOOL_FIELDS = [
  "enable", "onSign", "onError", "onRedeem", "onNote",
  "enableWecom", "enableDingtalk", "enablePushplus", "enableServerchan",
  "enableTelegram", "enableBark", "enableCoolpush", "enableTeams"
]

/** 单个渠道的请求超时：推送是旁路，不能拖住签到锁 */
const TIMEOUT = 8000

function toBool(v) {
  // 手改 yaml 时可能写成 "true" / "1"，一律认
  return v === true || v === "true" || v === 1 || v === "1"
}

/** 补齐默认值并统一类型：配置里漏字段、写错类型都不能让推送崩 */
export function normalizePushConfig(raw = {}) {
  const cfg = { ...DEFAULT_CFG, ...(raw && typeof raw === "object" ? raw : {}) }
  for (const k of TEXT_FIELDS) cfg[k] = String(cfg[k] ?? "").trim()
  for (const k of BOOL_FIELDS) cfg[k] = toBool(cfg[k])
  return cfg
}

/** 每次推送都现读配置：改完 yaml 不必重启就能生效 */
export function readPushConfig() {
  try {
    // _path 是框架注入的全局；没有它就退回工作目录（单元测试里会走到这一支）
    const base = typeof _path !== "undefined"
      ? `${_path}/plugins/xiaoyao-cvs-plugin/config/`
      : "./plugins/xiaoyao-cvs-plugin/config/"
    // 不走 gsCfg：那条链会 import components，把框架全局也拖进来，
    // 让这个模块没法单独跑测试
    const yaml = YAML.parse(fs.readFileSync(`${base}config.yaml`, "utf8"))
    return normalizePushConfig(yaml?.push)
  } catch (err) {
    globalThis.Bot?.logger?.warn?.(`[推送] 读取配置失败：${err?.message || err}`)
    return normalizePushConfig()
  }
}

/** 按行切块，尽量不断在句子中间；单行超限才硬切 */
export function chunkText(text, limit, measure = s => s.length) {
  const out = []
  let cur = ""
  for (const line of String(text ?? "").split("\n")) {
    const next = cur ? `${cur}\n${line}` : line
    if (measure(next) <= limit) {
      cur = next
      continue
    }
    if (cur) {
      out.push(cur)
      cur = ""
    }
    if (measure(line) <= limit) {
      cur = line
      continue
    }
    // 一整行就超过单条上限（长名单、长错误信息），只能按字符硬切
    for (const ch of line) {
      if (cur && measure(cur + ch) > limit) {
        out.push(cur)
        cur = ""
      }
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out.length ? out : [""]
}

const chunkByBytes = (text, limit) => chunkText(text, limit, s => Buffer.byteLength(s, "utf8"))

/** Telegram / Bark 不认 markdown，把加粗标记去掉，避免满屏星号 */
export function toPlain(text) {
  return String(text ?? "").replace(/\*\*/g, "")
}

/**
 * 报错信息里可能带着 webhook 完整地址，直接进日志等于把 key 打进 logs/
 * 两层处理：先按配置里的原值替换，再把常见 query 参数兜住
 */
export function maskSecret(text, cfg = {}) {
  let out = String(text ?? "")
  for (const v of Object.values(cfg)) {
    if (typeof v === "string" && v.length >= 6) out = out.split(v).join("***")
  }
  out = out.replace(/([?&](?:key|token|access_token|sign|secret|skey)=)[^&\s"']+/gi, "$1***")
  out = out.replace(/bot\d{6,}:[A-Za-z0-9_-]{20,}/g, "bot***")
  return out
}

function isUrl(v) {
  return /^https?:\/\//i.test(v)
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT)
  })
  const raw = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${raw.slice(0, 120)}`)
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/** CoolPush 收的是表单，不是 JSON */
async function postForm(url, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(TIMEOUT)
  })
  const raw = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${raw.slice(0, 120)}`)
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/* ---------------- 八个渠道 ---------------- */

async function sendWecom(target, title, content) {
  const url = isUrl(target)
    ? target
    : `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${encodeURIComponent(target)}`
  // 企业微信单条上限 4096 字节（中文一个字 3 字节），留出余量
  for (const part of chunkByBytes(content, 3800)) {
    const ret = await postJson(url, { msgtype: "markdown", markdown: { content: part } })
    if (ret?.errcode) throw new Error(`errcode ${ret.errcode} ${ret.errmsg || ""}`)
  }
}

async function sendDingtalk(target, title, content, secret) {
  let url = target
  if (secret) {
    const ts = Date.now()
    const sign = crypto.createHmac("sha256", secret).update(`${ts}\n${secret}`).digest("base64")
    const u = new URL(target)
    u.searchParams.set("timestamp", String(ts))
    u.searchParams.set("sign", sign)
    url = u.toString()
  }
  // 钉钉 markdown 上限 20000 字符，正常不会被切
  for (const part of chunkText(content, 18000)) {
    const ret = await postJson(url, { msgtype: "markdown", markdown: { title, text: part } })
    if (ret?.errcode) throw new Error(`errcode ${ret.errcode} ${ret.errmsg || ""}`)
  }
}

async function sendPushplus(target, title, content) {
  const url = isUrl(target) ? target : "https://www.pushplus.plus/send"
  const token = isUrl(target) ? "" : target
  for (const part of chunkText(content, 8000)) {
    const ret = await postJson(url, { token, title, content: part, template: "markdown" })
    // pushplus 成功固定回 code=200（可能是字符串），其余一律算失败
    if (Number(ret?.code) !== 200) throw new Error(`code ${ret?.code} ${ret?.msg || ""}`)
  }
}

async function sendServerchan(target, title, content) {
  const url = isUrl(target) ? target : `https://sctapi.ftqq.com/${encodeURIComponent(target)}.send`
  for (const part of chunkText(content, 8000)) {
    const ret = await postJson(url, { title, desp: part })
    if (Number(ret?.code) !== 0) throw new Error(`code ${ret?.code} ${ret?.message || ret?.info || ""}`)
  }
}

async function sendTelegram(target, title, content, chatId) {
  const url = isUrl(target) ? target : `https://api.telegram.org/bot${target}/sendMessage`
  if (!chatId) throw new Error("缺少 telegramChat")
  // 不加 parse_mode：签到汇总里有用户昵称和 OpenID，Markdown 转义漏一处就是 400
  for (const part of chunkText(`${title}\n${toPlain(content)}`, 3900)) {
    const ret = await postJson(url, { chat_id: chatId, text: part, disable_web_page_preview: true })
    if (ret?.ok === false) throw new Error(ret.description || "ok=false")
  }
}

async function sendBark(target, title, content) {
  const url = isUrl(target) ? target : `https://api.day.app/${encodeURIComponent(target)}`
  const ret = await postJson(url, { title, body: toPlain(content).slice(0, 3000) })
  if (Number(ret?.code) !== 200) throw new Error(`code ${ret?.code} ${ret?.message || ""}`)
}

async function sendCoolpush(target, title, content) {
  const url = isUrl(target) ? target : `https://cp.xuthus.cc/send/${encodeURIComponent(target)}`
  for (const part of chunkByBytes(content, 3000)) {
    const ret = await postForm(url, { c: `${title}\n${part}`, t: "text" })
    if (Number(ret?.code) !== 200) throw new Error(`code ${ret?.code} ${ret?.msg || ""}`)
  }
}

async function sendTeams(target, title, content) {
  // Teams 只认完整 webhook 地址，没有「只填 key」这种形态
  if (!isUrl(target)) throw new Error("teams 需要完整 webhook 地址")
  for (const part of chunkText(content, 20000)) {
    // MessageCard 是 Teams 仍在兼容的格式；成功时回一个文本 "1"，不是 JSON
    await postJson(target, {
      "@type": "MessageCard",
      "@context": "https://schema.org/extensions",
      themeColor: "0076D7",
      summary: title,
      sections: [{ activityTitle: title, text: part }]
    })
  }
}

/** 已启用的渠道列表：开关打开且填了值才算；一个都没有就返回空 */
export function channelList(cfg) {
  const conf = normalizePushConfig(cfg)
  const list = []
  if (conf.enableWecom && conf.wecom)
    list.push({ name: "企业微信", run: (t, c) => sendWecom(conf.wecom, t, c) })
  if (conf.enableDingtalk && conf.dingtalk)
    list.push({ name: "钉钉", run: (t, c) => sendDingtalk(conf.dingtalk, t, c, conf.dingtalkSecret) })
  if (conf.enablePushplus && conf.pushplus)
    list.push({ name: "PushPlus", run: (t, c) => sendPushplus(conf.pushplus, t, c) })
  if (conf.enableServerchan && conf.serverchan)
    list.push({ name: "Server酱", run: (t, c) => sendServerchan(conf.serverchan, t, c) })
  if (conf.enableTelegram && conf.telegram)
    list.push({ name: "Telegram", run: (t, c) => sendTelegram(conf.telegram, t, c, conf.telegramChat) })
  if (conf.enableBark && conf.bark)
    list.push({ name: "Bark", run: (t, c) => sendBark(conf.bark, t, c) })
  if (conf.enableCoolpush && conf.coolpush)
    list.push({ name: "CoolPush", run: (t, c) => sendCoolpush(conf.coolpush, t, c) })
  if (conf.enableTeams && conf.teams)
    list.push({ name: "Microsoft Teams", run: (t, c) => sendTeams(conf.teams, t, c) })
  return list
}

/**
 * 纯执行层：不读配置、不判断开关，给测试和特殊场景用
 * 返回 { sent, failed }，永远不抛
 */
export async function dispatch(cfg, title, content) {
  const conf = normalizePushConfig(cfg)
  const sent = []
  const failed = []
  for (const ch of channelList(conf)) {
    try {
      await ch.run(String(title ?? ""), String(content ?? ""))
      sent.push(ch.name)
    } catch (err) {
      failed.push({ name: ch.name, message: maskSecret(err?.message || err, conf) })
    }
  }
  return { sent, failed }
}

/**
 * 对外唯一入口
 * @param {"sign"|"bbs"|"cloud"|"error"|"redeem"|"note"} scene
 */
export async function pushMessage(scene, title, content) {
  try {
    const cfg = readPushConfig()
    if (!cfg.enable) return { sent: [], failed: [], skipped: "未开启" }
    const flag = SCENE_FLAG[scene]
    if (flag && !cfg[flag]) return { sent: [], failed: [], skipped: "该场景未开启" }
    if (!channelList(cfg).length) return { sent: [], failed: [], skipped: "未启用渠道" }

    const res = await dispatch(cfg, title, content)
    const log = globalThis.Bot?.logger
    if (res.sent.length) log?.mark?.(`[推送] 已推送：${res.sent.join("、")}`)
    for (const f of res.failed) log?.warn?.(`[推送] ${f.name} 失败：${f.message}`)
    return res
  } catch (err) {
    // 推送永远不许把调用方带崩
    globalThis.Bot?.logger?.warn?.(`[推送] 异常：${err?.message || err}`)
    return { sent: [], failed: [{ name: "-", message: String(err?.message || err) }] }
  }
}
