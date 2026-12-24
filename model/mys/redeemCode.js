import crypto from "node:crypto"
import fetch from "node-fetch"

/**
 * 游戏兑换码：取码 + 兑换
 *
 * 三个游戏各有一套域名和 biz，不能互相套用：
 * - 兑换接口在各自的 operation 域名下，只认 uid + region + cdkey + cookie
 * - 取码走官方前瞻直播（bbs 帖子 → act_id → miyolive → refreshCode），
 *   直播间只在开播前后几小时发码，其余时间拿不到，所以再用社区码表兜底
 */

/** 参与兑换的三个游戏（与 # * % 前缀一一对应） */
export const REDEEM_GAMES = {
  gs: {
    key: "gs",
    name: "原神",
    biz: "hk4e_cn",
    /** 国际服从不认 cn 这套 biz，必须换成 global，否则固定 -1048 */
    osbiz: "hk4e_global",
    /** 国际服兑换网关：Hyl 路径，只认 cookie，不需要 DS */
    hylHosts: ["https://sg-hk4e-api.hoyolab.com", "https://public-operation-hk4e.hoyolab.com"],
    host: "https://hk4e-api.mihoyo.com",
    // 两套域名响应结构完全一致，主网关不可用时换另一套
    hosts: ["https://hk4e-api.mihoyo.com", "https://public-operation-hk4e.mihoyo.com"],
    // 官方账号 uid：前瞻直播预告帖发在这个号下，用来反查当前活动的 act_id
    official: "75276539",
    // 社区码表里对应的字段名
    source: "genshin",
    // 导航栏接口用的游戏 id
    gid: 2
  },
  sr: {
    key: "sr",
    name: "星铁",
    biz: "hkrpg_cn",
    osbiz: "hkrpg_global",
    hylHosts: ["https://sg-hkrpg-api.hoyolab.com", "https://public-operation-hkrpg.hoyolab.com"],
    /**
     * 官网国服兑换入口优先；只有非 429 的网络或服务故障才尝试备用网关。
     * 收到 HTTP 429 时按 Retry-After 对整个游戏的兑换统一冷却，
     * 不切换域名继续试探，避免限流期间叠加请求。
     */
    host: "https://public-operation-hkrpg.mihoyo.com",
    hosts: ["https://public-operation-hkrpg.mihoyo.com", "https://hkrpg-api.mihoyo.com"],
    official: "80823548",
    source: "hsr",
    gid: 6
  },
  zzz: {
    key: "zzz",
    name: "绝区零",
    biz: "nap_cn",
    osbiz: "nap_global",
    hylHosts: ["https://public-operation-nap.hoyolab.com"],
    host: "https://public-operation-nap.mihoyo.com",
    hosts: ["https://public-operation-nap.mihoyo.com"],
    official: "152039148",
    source: "zzz",
    gid: 8
  },
  /**
   * 星布谷地
   *
   * 和另外三个不是一套网关：兑换只认 POST `webExchangeCdkeyRisk`，
   * 请求带 `x-rpc-game_biz: hyg_cn` 即可，不需要 DS / stoken。
   * 官方号不发带 act_id 的前瞻预告，所以没有可自动抓的码源，
   * 只能手动贴码——因此这里不配 official / gid / source。
   */
  hyg: {
    key: "hyg",
    name: "星布谷地",
    biz: "hyg_cn",
    host: "https://hyg-sdk.mihoyo.com",
    style: "hyg"
  }
}

/** 星布谷地兑换网关认的 App 内嵌 webview UA，缺了容易被判成非官方来源 */
const UA_BBS = "Mozilla/5.0 (Linux; Android 13; PJZ110) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.5735.196 Mobile Safari/537.36 miHoYoBBS/2.57.0"

/** 去重记录只保存兑换码的 HMAC 摘要，Redis 键与日志里不落原始码 */
const REDEEM_DIGEST_SECRET_KEY = "xiaoyao:redeem:private:digest-key:v1"
let redeemDigestSecretPromise

export async function digestRedeemCode(code) {
  const value = String(code || "").trim().toUpperCase()
  if (!isRealCode(value)) throw new Error("兑换码格式无效")
  if (!redeemDigestSecretPromise) {
    redeemDigestSecretPromise = (async () => {
      let secret = await redis.get(REDEEM_DIGEST_SECRET_KEY)
      if (!/^[a-f0-9]{64}$/.test(String(secret || ""))) {
        const candidate = crypto.randomBytes(32).toString("hex")
        await redis.set(REDEEM_DIGEST_SECRET_KEY, candidate, { NX: true })
        secret = await redis.get(REDEEM_DIGEST_SECRET_KEY)
      }
      if (!/^[a-f0-9]{64}$/.test(String(secret || ""))) throw new Error("兑换码摘要密钥不可用")
      return secret
    })().catch(err => {
      redeemDigestSecretPromise = null
      throw err
    })
  }
  const secret = await redeemDigestSecretPromise
  return crypto.createHmac("sha256", Buffer.from(secret, "hex")).update(value, "utf8").digest("hex")
}

/** 错误与日志里可能带出凭据或完整码，统一脱敏 */
export function redactRedeemSecrets(value, code = "") {
  let text = String(value || "")
  if (code) {
    text = text.replace(new RegExp(String(code).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "[REDACTED]")
  }
  return text
    .replace(/(authkey|cookie_token(?:_v2)?|account_token|stoken|ltoken)=([^&\s;,]+)/gi, "$1=[REDACTED]")
    .replace(/(cdkey)=([^&\s;,]+)/gi, "$1=[REDACTED]")
    .slice(0, 180)
}

/** 指令前缀 → 游戏。沿用 xhh-TL 的约定，# 原神 / * 星铁 / % 绝区零 */
export const PREFIX_GAME = { "#": "gs", "*": "sr", "%": "zzz" }

/**
 * 国际服 uid 前缀 → 区服
 *
 * 国服 uid 是 9 位（前缀 1/2 官服、5 B 服），国际服是 9 位但前缀 6/7/8/9/18。
 * 绝区零两者都是「数字位数不同」：国服 9 位，国际服 10 位，再用 10/15/13/17 分区。
 * 这份表只用来「判断是不是国际服」和「角色接口失败时兜底区服」，
 * 正常路径的 region 一律以 getRoles 返回的真实值为准。
 */
const OS_PREFIX_REGION = {
  gs: { 6: "os_usa", 7: "os_euro", 8: "os_asia", 18: "os_asia", 9: "os_cht" },
  sr: {
    6: "prod_official_usa",
    7: "prod_official_euro",
    8: "prod_official_asia",
    18: "prod_official_asia",
    9: "prod_official_cht"
  },
  zzz: { 10: "prod_gf_us", 15: "prod_gf_eu", 13: "prod_gf_jp", 17: "prod_gf_sg" }
}

/** uid 前缀（去掉后 8 位角色序号） */
function uidPrefix(uid) {
  const s = String(uid ?? "")
  return s.length > 8 ? s.slice(0, s.length - 8) : ""
}

/** 这个 uid 是不是国际服角色。星布谷地没有国际服，恒为 false */
export function isOverseasUid(uid, game) {
  return !!OS_PREFIX_REGION[game]?.[uidPrefix(uid)]
}

/** 由 uid 推国际服区服，推不出来返回空串 */
export function osRegion(uid, game) {
  return OS_PREFIX_REGION[game]?.[uidPrefix(uid)] || ""
}

/** 凭据无效（国际服凭据在国服域名上也会回这几个） */
const CRED_MISS = new Set([-100, -1033, -1071])

/** 兑换码收录多久内还算有效（秒）。收录时间不等于有效期，最终以兑换接口为准 */
export const SEEN_TTL = 7 * 24 * 3600

/**
 * 这些返回码代表「这个码对这个角色已经有定论了」，自动兑换不必再试
 *
 * 缺一个就会被判成「暂时失败」反复重试：过期、已被用、等级不足、角色不存在、
 * 渠道服不能兑，这五种都是再怎么试也不会变的结论，必须一次定论。
 */
export const TERMINAL_CODES = new Set([0, -2001, -2003, -2004, -2011, -2017, -2018, -2019, -2020, -2021])

/** 常驻通用码，不参与一键兑换，避免每次刷屏 */
const PERMANENT_CODES = new Set(["GENSHINGIFT", "STARRAILGIFT", "ZENLESSGIFT"])

/** retcode → 给用户看的话。接口的 message 有时是英文或很生硬，这里统一成中文 */
export const CODE_MESSAGES = {
  0: "兑换成功，奖励请到游戏内邮箱领取",
  "-2001": "兑换码不存在或已失效",
  "-2003": "无效的兑换码",
  "-2004": "兑换码已过期",
  "-1065": "兑换码无效或不存在",
  "-2011": "该兑换码已被使用",
  "-2016": "兑换冷却中，请稍后再试",
  "-2017": "该兑换码兑换次数已达上限",
  "-2018": "该兑换码已被使用",
  "-2019": "角色等级不足，无法兑换",
  "-2020": "该角色不存在，请检查绑定账号",
  "-2021": "该渠道服无法兑换此兑换码",
  "-1048": "兑换网关不匹配（游戏 / 区服和这个码对不上）",
  "-1071": "登录状态失效，请重新发送 #扫码绑定",
  "-1033": "登录状态失效，请重新发送 #扫码绑定",
  "-100": "登录状态失效，请重新发送 #扫码绑定",
  "-1035": "请求过于频繁，请稍后再试"
}

/** 遇到这些码说明凭据或频率有问题，同账号后续的码不用再试 */
const STOP_CODES = [-1071, -1033, -1035, -100, -2016]

/**
 * 指令解析
 *
 * 支持：
 *   #使用兑换码 [码...]       手动兑换；不带码则自动取近期码
 *   #兑换码使用 [码...]       同上，换个语序
 *   #星布谷地一键使用兑换码 [码...]  批量试本地码文件里的全部码，带上新码则顺便存进去
 *   #自动兑换码[开启|关闭|状态]
 * 前缀后可以显式带游戏名（#星铁使用兑换码），游戏名优先于前缀
 */
export function parseRedeemCommand(msg) {
  const text = String(msg || "").trim()
  // 星布谷地还没定符号前缀，先只认游戏名（#星布谷地使用兑换码）。
  // 名字里「星布谷地」「星布」「谷地」都收，长的排前面，否则「星布」会先吃掉前缀
  const m = text.match(/^\s*([#*%])\s*(?:(星布谷地|星布|谷地|原神|星铁|星穹铁道|绝区零))?\s*(一键使用兑换码|使用兑换码|兑换码使用|自动兑换码)\s*([\s\S]*)$/)
  if (!m) return null
  const byName = { 原神: "gs", 星铁: "sr", 星穹铁道: "sr", 绝区零: "zzz", 星布谷地: "hyg", 星布: "hyg", 谷地: "hyg" }
  const game = byName[m[2]] || PREFIX_GAME[m[1]]
  const arg = m[4].trim()

  if (m[3] === "自动兑换码") {
    if (!arg) return { game, action: "on" }
    if (/^(开启|开|on)$/i.test(arg)) return { game, action: "on" }
    if (/^(关闭|关|off)$/i.test(arg)) return { game, action: "off" }
    if (/^(状态|查询|status)$/i.test(arg)) return { game, action: "status" }
    return { game, action: "usage" }
  }

  // 一键：不带码就翻本地码文件，带了码顺手存进去，下次不用再贴
  // 这是给星布谷地临时加的，必须显式写游戏名（#星布谷地一键使用兑换码）。
  // 光写 #一键使用兑换码 等于让前缀去猜游戏，另外三家有官方前瞻码源，
  // 本来就能自动拿码，攒一堆来路不明的码逐个试反而是负担 —— 这类写法直接不认，
  // 免得留在指令表里让人以为别的游戏也能用
  if (m[3] === "一键使用兑换码") {
    if (game !== "hyg") return null
    if (!arg) return { game, action: "batch", codes: null }
    const codes = splitCodes(arg, BATCH_MAX)
    return codes ? { game, action: "batch", codes } : { game, action: "usage" }
  }

  if (!arg) return { game, action: "redeem", codes: null }

  const codes = splitCodes(arg, 20)
  return codes ? { game, action: "redeem", codes } : { game, action: "usage" }
}

/** 一次性贴的码上限。手动兑换卡 20 个，一键允许更多（人收集的码表通常几十条） */
export const BATCH_MAX = 100

/**
 * 拆分用户贴的码
 *
 * 逗号、空格、分号、顿号都当分隔符；大小写不敏感，统一转大写去重。
 * 有一个不合格式就整体判为「在问用法」，避免把半句话当成码去打接口。
 */
function splitCodes(arg, max) {
  const codes = [...new Set(String(arg || "").toUpperCase().split(/[\s,，;；、]+/).filter(Boolean))]
  if (!codes.length || codes.length > max) return null
  if (codes.some(c => !isRealCode(c))) return null
  // 中文码（原神国服的前瞻码就是中文）没法靠分隔符可靠切分：
  // 一句话里有多个中文片段时，分不清哪个是码、哪个是「帮我兑一下」，
  // 拿半句话去连打兑换接口会白等好几轮冷却。这种情况一律回用法说明
  if (codes.length > 1 && codes.some(c => /[\u4e00-\u9fa5]/.test(c))) return null
  return codes
}

const requestError = (kind, message, details = {}) => Object.assign(new Error(message), { kind, ...details })

/** Retry-After 支持秒数与 HTTP 日期；缺失或非法回退 60 秒，最长 24 小时 */
export function retryAfterMs(value, now = Date.now()) {
  if (value == null || String(value).trim() === "") return 60_000
  const seconds = Number(value)
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now
  return Number.isFinite(delay) && delay > 0 ? Math.min(24 * 3600 * 1000, delay) : 60_000
}

/** 带超时的 JSON 请求。接口偶发挂住，不能无限等 */
export async function requestJson(url, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20000)
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      // 兑换接口理论上不会重定向；跟随重定向等于把 cookie 送到别处
      redirect: "error",
      size: 2 * 1024 * 1024
    })
    if (!res.ok) {
      throw requestError("http", `HTTP ${res.status}`, {
        status: res.status,
        retryAfter: res.status === 429 ? retryAfterMs(res.headers?.get?.("retry-after")) : 0
      })
    }
    const text = await res.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      if (controller.signal.aborted) throw requestError("timeout", "请求超时")
      throw requestError("invalid", "接口返回格式异常")
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw requestError("invalid", "接口返回格式异常")
    }
    return data
  } catch (err) {
    if (err?.kind) throw err
    // 超时被 AbortController 中断时，原始信息是英文的 The operation was aborted.
    // 统一成一句能直接展示给用户的中文，自动任务也方便按「超时」降级处理
    if (controller.signal.aborted || err?.name === "AbortError" || err?.name === "TimeoutError" ||
      /aborted|timeout/i.test(String(err?.message || ""))) {
      throw requestError("timeout", "请求超时")
    }
    throw requestError("network", err?.message || "接口连接失败")
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 兑换网关冷却
 *
 * HTTP 429 表示服务端在限流：按 Retry-After 对整个游戏的兑换统一冷却，
 * 手动与自动共用，期间不再切换域名或其他角色继续试探。
 * 5xx / 超时 / 连接失败只降级单个网关的排序，另一套仍可继续尝试。
 */
const gatewayCooldowns = new Map() // "game:scope" -> 恢复请求的时间戳
const GATEWAY_COOLDOWN = 5 * 60 * 1000
const gatewayDownAt = new Map()

const cooldownKey = (game, scope = "cn") => `${game}:${scope}`
const roleScope = role => /_global$/.test(String(role?.biz || "")) ? "global" : "cn"

function recordGatewayRateLimit(game, scope, retryAfter, now = Date.now()) {
  const until = now + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 60_000)
  const key = cooldownKey(game, scope)
  gatewayCooldowns.set(key, Math.max(gatewayCooldowns.get(key) || 0, until))
  return gatewayCooldowns.get(key)
}

/** 某游戏 / 线路剩余冷却毫秒数；0 表示可以请求 */
export function gatewayCooldownRemaining(game, scope = "cn", now = Date.now()) {
  return Math.max(0, (gatewayCooldowns.get(cooldownKey(game, scope)) || 0) - now)
}

export function resetGatewayCooldownsForTest() {
  gatewayCooldowns.clear()
  gatewayDownAt.clear()
}

function rateLimitError(game, scope, retryAt) {
  return Object.assign(new Error("兑换网关限流（HTTP 429），请稍后再试"), {
    code: "REDEEM_GATEWAY",
    kind: "rate_limit",
    status: 429,
    retryAt,
    game,
    scope
  })
}

function gatewayFailureError(failures) {
  const limited = failures.filter(x => x.status === 429)
  const kinds = new Set(failures.map(x => x.kind || "network"))
  let message = "所有兑换网关均不可用"
  if (limited.length && limited.length === failures.length) message = "兑换网关限流（HTTP 429），请稍后再试"
  else if (kinds.size === 1) {
    if (kinds.has("timeout")) message = "兑换请求超时，请稍后再试"
    else if (kinds.has("network")) message = "兑换网关连接失败，请稍后再试"
    else if (kinds.has("invalid")) message = "兑换接口返回异常，请稍后再试"
    else if (kinds.has("http")) message = `兑换服务暂不可用（HTTP ${failures[0].status}），请稍后再试`
  }
  const reasons = failures.map(x => x.label).filter(Boolean).join("；")
  return Object.assign(new Error(reasons ? `${message}（${reasons}）` : message), {
    code: "REDEEM_GATEWAY",
    kind: limited.length && limited.length === failures.length ? "rate_limit" : "gateway",
    failures
  })
}

function markGatewayDown(host) {
  gatewayDownAt.set(host, Date.now() + GATEWAY_COOLDOWN)
}

function isGatewayDown(host) {
  return (gatewayDownAt.get(host) || 0) > Date.now()
}

/** 某游戏可用的兑换网关，冷却中的排后面 */
function gatewayOrder(g) {
  const list = (g.hosts?.length ? g.hosts : [g.host]).filter(Boolean)
  return [...list].sort((a, b) => Number(isGatewayDown(a)) - Number(isGatewayDown(b)))
}

/** 直播活动已结束：本期码发完了，等官方下次发预告帖。这不算码源故障 */
const LIVE_ENDED = new Set([ -500007, -500012 ])

function checkOk(data) {
  if (data.retcode !== 0) {
    if (LIVE_ENDED.has(Number(data.retcode))) {
      throw new Error("LiveEnded:本期前瞻直播已结束，等待下一期预告")
    }
    throw new Error(`接口返回 retcode=${data.retcode}`)
  }
  return data.data
}

/**
 * 是不是一个能拿去兑的码
 *
 * 只排除明显不是码的内容：空串、过长、带空白换行。
 * **不能按字母表判**：国服原神的前瞻码本身就是中文短语
 * （7.3 那期是「她所眷爱的世界」「冰之女皇安娜丝塔夏」「冬宫侍影达妮卡」，
 * 对应国际服的 THEWORLDSHELOVES / CRYOARCHONAFS / THEHEADMAID）。
 * 只认英文数会把国服真码全丢光，自动兑换一整晚都拿不到码、还报「直播未放出」。
 *
 * 「还没到放出时间」交给槽位自带的 to_get_time 判断，与码长什么样无关。
 */
function isRealCode(value) {
  const s = String(value || "").trim()
  return s.length >= 2 && s.length <= 64 && !/[\s\u3000]/.test(s)
}

/** 收录时间是否在有效窗口内。允许 5 分钟时钟误差 */
function isRecent(time, now) {
  const t = Number(time)
  return Number.isFinite(t) && t > 0 && t <= now + 300 && t >= now - SEEN_TTL
}

/** 统一码表结构：去重、过滤常驻码与过期条目 */
export function normalizeCodes(rows, now = Math.floor(Date.now() / 1000)) {
  const codes = new Map()
  for (const row of rows || []) {
    const code = String(row?.code || "").trim().toUpperCase()
    if (!isRealCode(code)) continue
    if (PERMANENT_CODES.has(code)) continue
    if (!isRecent(row.added_at, now)) continue
    if (!codes.has(code)) codes.set(code, { code, added_at: Number(row.added_at) })
  }
  return [...codes.values()]
}

/**
 * 简单的内存缓存：同一个码源 5 分钟内只请求一次
 * 手动兑换和自动任务会短时间内多次取码，缓存能省掉重复请求
 */
const cache = new Map()
function cached(key, fn) {
  const old = cache.get(key)
  if (old && old.until > Date.now()) return old.promise
  const entry = { until: Date.now() + 5 * 60000 }
  entry.promise = fn().catch(err => {
    if (cache.get(key) === entry) cache.delete(key)
    throw err
  })
  cache.set(key, entry)
  return entry.promise
}

/**
 * 社区码表 → 码列表
 *
 * 这个接口有两种返回形态：带 `retcode: 0` 的，和不带 retcode 的裸分组
 * （{"genshin":[...],"hsr":[...],"zzz":[...]}）。只按 retcode 判会把裸分组
 * 当成失败（undefined !== 0 恒为真），社区源就整条失效。
 * 所以以「对应游戏的数组在不在」为准，retcode 只在真的出现时校验。
 *
 * @param {object} data 接口原始返回
 * @param {string} source 游戏对应的字段名（genshin / hsr / zzz）
 */
export function communityRows(data, source, now = Math.floor(Date.now() / 1000)) {
  const rows = data?.[source]
  if ((data?.retcode !== undefined && data.retcode !== 0) || !Array.isArray(rows)) {
    throw new Error("社区码表结构异常")
  }
  return normalizeCodes(rows, now)
}

/** 社区码表兜底源。挂了只影响取码，手动指定码不受影响 */
async function communityCodes(game) {
  const source = REDEEM_GAMES[game].source
  if (!source) throw new Error("该游戏没有社区码表")
  const data = await cached("community", () => requestJson("https://db.hashblen.com/codes"))
  return communityRows(data, source)
}

/**
 * 直播探测节流
 *
 * 官方直播间只在开播那几小时放码，其余时间抓帖子列表、查 miyolive 都是白跑。
 * 距开播 1 小时以上时记下预计时间，30 分钟内不再重复探测；临近开播则照常每轮看。
 */
const liveHint = new Map()
const PROBE_FAR = 30 * 60000
/** 本期直播结束后，官方要等好几天才发下一期预告，6 小时探一次足够 */
const PROBE_ENDED = 6 * 3600 * 1000
/**
 * 「疑似本期结束」的单次冷却
 *
 * -500007 不只在活动真下线时出现，换期那几分钟、码表还没铺好时也会短暂返回。
 * 12-11 星铁 4.8 前瞻就是如此：20:00 那一轮被判结束，随后锁 6 小时，
 * 20:06 放出的码整晚都没兑到。单次信号只压 10 分钟，下一轮照样去探。
 */
const PROBE_SUSPECT = 10 * 60000
/** 连续这么多次「疑似结束」才认定本期真的下线，锁满 6 小时 */
const END_CONFIRM = 3
/** 各游戏当前连续「疑似结束」的次数 */
const endStreak = new Map()

/**
 * 记一次「本期结束」
 *
 * hard=true 才算确定：直播确实结束（is_end）且码表真的空了，没有任何可兑的码。
 * 其余一律当疑似，先给 10 分钟冷却，连续 END_CONFIRM 次才升级成 6 小时。
 * 不然一次接口抖动就等于整晚放弃。
 */
function markEnded(game, hard = false) {
  if (hard) {
    endStreak.delete(game)
    liveHint.set(game, { kind: "ended", nextAt: Date.now() + PROBE_ENDED })
    return
  }
  const n = (endStreak.get(game) || 0) + 1
  if (n >= END_CONFIRM) {
    endStreak.delete(game)
    liveHint.set(game, { kind: "ended", nextAt: Date.now() + PROBE_ENDED })
    return
  }
  endStreak.set(game, n)
  liveHint.set(game, { kind: "ended", nextAt: Date.now() + PROBE_SUSPECT })
}

/**
 * 取码节流
 *
 * useHint=false 时完全跳过：节流是给自动轮询省请求的，
 * 用户主动发 #使用兑换码 本来就该现取，不能被后台任务留下的冷却挡住。
 */
function hintHit(game, useHint = true) {
  if (!useHint) return ""
  const h = liveHint.get(game)
  // nextAt 是「下次该重新探测的时间」：还没到就沿用上次的结论回一句，
  // 省掉抓帖子、查直播、拉码表这三次请求；到点了必须放行去重新探。
  // 这里以前的判断是反的（未到点放行、过了点一直拦截），后果有两层：
  // 静默期照常每轮发请求，静默期一过就再也不探，兑换码永远取不到，
  // 同时每 10 分钟拿同一句旧提示记一行日志。
  if (!h || h.nextAt <= Date.now()) return ""
  if (h.kind === "ended") return "LiveEnded:本期前瞻直播已结束，等待下一期预告"
  if (h.kind === "none") return "NoEvent:暂无前瞻活动，稍后自动重试"
  if (h.kind === "waiting") {
    return `NoCodeYet:直播未放出兑换码，预计 ${new Date(h.until).toLocaleString("zh-CN")} 放出`
  }
  // 剩余时间按当前时刻重算，避免 30 分钟后仍在报旧的小时数
  const left = Math.max(0, Math.round((h.until - Date.now()) / 3600000))
  return `NotStarted:前瞻直播未结束（${h.title}，约 ${left} 小时后）`
}

/**
 * 官方前瞻直播码
 *
 * 链路：官方账号的帖子 → 帖子里带的 act_id → miyolive 查直播状态 → refreshCode 取码。
 * 直播未开始时 remain 为正，此时没有码；活动结束后接口直接返回 -500007。
 * 绝区零的官方号发帖不带 act_id，导航栏也拿不到，这条路径对它实际不可用，
 * 失败时由上层回退到社区源。
 *
 * useHint=false 供手动取码使用：跳过一切冷却，直接现探。
 */
async function officialCodes(game, { useHint = true } = {}) {
  const g = REDEEM_GAMES[game]
  const now = Math.floor(Date.now() / 1000)

  // 星布谷地没有官方前瞻直播码源（官方号从不发带 act_id 的预告帖），
  // 当成「暂时没码」而不是故障，免得自动任务反复报警
  if (!g.official) throw new Error("NoEvent:该游戏没有官方前瞻直播码源")

  const early = hintHit(game, useHint)
  if (early) throw new Error(early)

  let act = ""
  let created = 0
  const posts = checkOk(await requestJson(
    `https://bbs-api.mihoyo.com/painter/api/user_instant/list?offset=0&size=20&uid=${g.official}`
  ))
  if (Array.isArray(posts?.list)) {
    for (const item of posts.list) {
      const post = item?.post?.post
      const t = Number(post?.created_at)
      const id = String(post?.structured_content || "").match(/act_id=([a-zA-Z0-9]+)/)?.[1]
      if (id && t > created) {
        act = id
        created = t
      }
    }
  }

  // 帖子列表没带 act_id 时，退一步从导航栏的前瞻入口取
  if (!act) {
    const nav = checkOk(await requestJson(
      `https://bbs-api.miyoushe.com/apihub/api/home/new?gids=${g.gid}&parts=1%2C3%2C4`
    ))
    const item = nav?.navigator?.find(x => /前瞻|特别节目/.test(x.name || "") && /act_id=/.test(x.app_path || ""))
    act = item?.app_path?.match(/act_id=([a-zA-Z0-9]+)/)?.[1]
  }
  if (!act) {
    // 绝区零的官方号从来不发带 act_id 的预告帖，这里会长期为空。
    // 记成「暂无」并隔一段时间再探，免得每轮都刷故障日志
    liveHint.set(game, { kind: "none", nextAt: Date.now() + 60 * 60000 })
    throw new Error("NoEvent:暂无前瞻活动，稍后自动重试")
  }

  const headers = { "x-rpc-act_id": act }
  let live
  try {
    live = checkOk(await requestJson("https://api-takumi.mihoyo.com/event/miyolive/index", { headers }))?.live
  } catch (err) {
    // -500007 只压 10 分钟冷却：换期时这一下的抖动很常见，不能当成本期真结束
    if (/^LiveEnded:/.test(String(err.message))) markEnded(game)
    throw err
  }
  if (!live) throw new Error("直播信息异常")

  // 直播已结束（is_end）：码表里通常还留着当期的码，有效期还有两三天，
  // 只是不再更新。以前一看 is_end 就判「本期结束」并停探 6 小时，
  // 结果是直播结束后才来兑的人（或者开播夜没赶上的人）整期都拿不到码。
  // 所以这里只做标记，仍然照常拉一次码表，真取不到再判结束
  const ended = !!live.is_end

  // remain > 0 表示直播还没开始，此时码还没放出来。
  // 这不是故障，也不是「没有码」，带上原因让上层日志能说清楚
  if (Number(live.remain) > 0) {
    const remain = Number(live.remain)
    const title = live.title || "未命名"
    // 还早的话下一次先别急着抓，省掉整个白天的无意义轮询
    liveHint.set(game, {
      nextAt: Date.now() + (remain > 3600 ? PROBE_FAR : 0),
      until: Date.now() + remain * 1000,
      title
    })
    throw new Error(`NotStarted:前瞻直播未结束（${title}，约 ${Math.round(remain / 3600)} 小时后）`)
  }
  liveHint.delete(game)

  // time 必须按 20 秒对齐：直播页把自己取整到 20 秒窗口再请求，
  // 这个参数就是窗口编号，随手传当前秒在被校验时会拿不到码
  const aligned = now - now % 20
  const query = new URLSearchParams({ version: String(live.code_ver), time: String(aligned) })
  let data
  try {
    data = checkOk(await requestJson(
      `https://api-takumi-static.mihoyo.com/event/miyolive/refreshCode?${query}`,
      { headers }
    ))
  } catch (err) {
    // -500007：这一期的活动可能已经下线，但也可能只是换期那几分钟没铺好码表。
    // 这里一律按「疑似」处理，连续几次都对不上才真的锁 6 小时
    if (ended || /^LiveEnded:/.test(String(err.message))) {
      markEnded(game)
      throw new Error("LiveEnded:本期前瞻直播已结束，等待下一期预告")
    }
    throw err
  }
  if (!Array.isArray(data?.code_list)) throw new Error("直播码表结构异常")

  // 每个槽位自带 to_get_time（该码预定放出的时间），到点才算放出。
  // 不能靠「码长什么样」判断有没有放出：国服原神的前瞻码本身就是中文短语，
  // 按字母表过滤会把真码全丢掉。
  const due = data.code_list.filter(x => {
    if (!isRealCode(x?.code)) return false
    const t = Number(x?.to_get_time)
    // 接口没给时间的按已放出处理，不能因为缺一个字段就整期取不到码
    return !Number.isFinite(t) || t <= now
  })
  if (!due.length) {
    const next = data.code_list
      .map(x => Number(x?.to_get_time))
      .filter(t => Number.isFinite(t) && t > now)
      .sort((a, b) => a - b)[0]
    // 直播已经结束（is_end）且码表里连「预定放出时间」都没有，本期确实没有可兑码了。
    // 只有这一种情况算确定结束，可以放下等下一期
    if (ended && !next) {
      markEnded(game, true)
      throw new Error("LiveEnded:本期前瞻直播已结束，等待下一期预告")
    }
    // 每个码都带预定放出时间，到点之前再来也是空的，先记下来省掉这段请求
    if (next) liveHint.set(game, { kind: "waiting", nextAt: next * 1000 - 60000, until: next * 1000 })
    throw new Error(`NoCodeYet:直播未放出兑换码${next ? `，预计 ${new Date(next * 1000).toLocaleString("zh-CN")} 放出` : ""}`)
  }

  // 能取到码说明本期一切正常，把「疑似结束」的计数清零
  endStreak.delete(game)

  return normalizeCodes(
    due.map(x => ({ code: x.code, added_at: Number(x.to_get_time) || created })),
    now
  )
}

/**
 * 「暂时没码」而不是「码源坏了」的几种情况，带前缀抛出，
 * 让调用方既能区分故障、又能在日志里看到真实原因
 */
const IDLE_PREFIX = /^(NotStarted|NoCodeYet|LiveEnded|NoEvent):/

/** 判断一个取码错误是否只是「当前没码可拿」，不代表码源不可用 */
export function isIdleError(err) {
  return IDLE_PREFIX.test(String(err?.message || ""))
}

/** 去掉前缀，抽出给人看的原因 */
export function idleReason(err) {
  return String(err?.message || "").replace(IDLE_PREFIX, "")
}

/**
 * 只取状态名（NotStarted / NoCodeYet / LiveEnded / NoEvent）
 *
 * 日志去重要按这个判，不能用 idleReason()——原因里带着「约 N 小时后」这种
 * 每小时都在变的数字，拿整句话当键等于每小时都算一次「状态变了」。
 */
export function idleKind(err) {
  const m = String(err?.message || "").match(IDLE_PREFIX)
  return m ? m[1] : idleReason(err)
}

/** 自动兑换只认官方前瞻码：那是真正意义上「限时、刚放出」的码，值得立刻去兑 */
export async function getAutoCodes(game) {
  return cached("auto-live:" + game, () => officialCodes(game))
}

/**
 * 手动兑换取码：官方前瞻码与社区码表**合并取并集**
 *
 * 与 xhh-TL 的做法保持一致——两个源各自能取到什么就都兑，
 * 同一条码在两边都出现时由 normalizeCodes 去重，不会重复兑换。
 * 只要有一个源可用就算成功；两个都挂才抛错。
 *
 * 官方源这里传 useHint=false：后台冷却（没开播、疑似结束）是给自动轮询省请求的，
 * 用户主动要码时一律现探，否则会出现「直播刚放码、用户却拿不到」的怪事。
 *
 * overseas=true 时**只取社区码表**：国服前瞻码是中文短语，拿去国际服兑固定 -2001，
 * 白等一轮冷却还一整批失败；国际服能用的码（THEWORLDSHELOVES、GENSHINGIFT 这类）
 * 本来就是英文/全球通用，社区表里就有。
 */
export async function getCodes(game, { overseas = false } = {}) {
  return cached(`codes:${game}${overseas ? ":global" : ""}`, async () => {
    const rows = []
    let available = 0
    const idle = []
    const sources = overseas
      ? [["社区", communityCodes]]
      : [
        ["官方", () => officialCodes(game, { useHint: false })],
        ["社区", communityCodes]
      ]
    for (const [label, fn] of sources) {
      try {
        rows.push(...await fn(game))
        available++
      } catch (err) {
        // 官方源「直播没开播 / 还没放码」不算故障，记一行就好了，不要刷 warn
        if (isIdleError(err)) {
          idle.push(idleReason(err))
          Bot.logger.mark(`[兑换码] ${game}/${label}码源暂无码：${idleReason(err)}`)
        } else {
          Bot.logger.warn(`[兑换码] ${game}/${label}码源失败：${err.message}`)
        }
      }
    }
    if (!available && !idle.length) throw new Error("所有码源均不可用")
    return normalizeCodes(rows)
  })
}

/**
 * 查角色
 *
 * 兑换接口要的是 uid + region，所以这里必须拿真实角色列表，
 * 不能用本地记着的 uid 顶替：一个账号在同一游戏下可能有多个区服角色。
 * 走米游社的 getUserGameRolesByCookie，与签到用的是同一份 cookie。
 *
 * 国服与国际服是两套 biz，同一份凭据只会落在一套里：
 * 先按国服 biz 查，查不到（空列表）再按 global biz 查一次。
 * 国际服账号的凭据在国服域名上也可能直接被判「未登录」，
 * 所以 -100/-1033/-1071 也补一次国际服查询，不能就此断定凭据失效。
 */
export async function getRoles(game, cookie) {
  const g = REDEEM_GAMES[game]
  const cn = await fetchRoles(game, g.biz, cookie)

  if (cn.retcode !== 0) {
    if (!g.osbiz || !CRED_MISS.has(cn.retcode)) return { retcode: cn.retcode, roles: [], overseas: false }
    const os = await fetchRoles(game, g.osbiz, cookie)
    if (os.retcode === 0) return { retcode: 0, roles: os.roles, overseas: true }
    return { retcode: cn.retcode, roles: [], overseas: false }
  }

  if (cn.roles.length) return { retcode: 0, roles: cn.roles, overseas: false }
  // 国服无角色、又没有国际服配置（星布谷地）时，就是真的没有角色
  if (!g.osbiz) return { retcode: 0, roles: [], overseas: false }

  const os = await fetchRoles(game, g.osbiz, cookie)
  if (os.retcode !== 0) {
    // 国服查询已经成功且为空，说明凭据本身是有效的国服凭据；
    // 再用同一份凭据探国际服时常见「参数错误 / 未登录」（例如只有国服角色、没玩绝区零），
    // 这应当按「两边都没有角色」处理，而不是把整个查询报成失败。
    return { retcode: 0, roles: [], overseas: false }
  }
  return { retcode: 0, roles: os.roles, overseas: true }
}

/** 按指定 biz 拉一次角色列表 */
async function fetchRoles(game, biz, cookie) {
  const data = await requestJson(
    `https://api-takumi.mihoyo.com/binding/api/getUserGameRolesByCookie?game_biz=${biz}`,
    { headers: { Cookie: cookie } }
  )
  if (data.retcode !== 0) return { retcode: data.retcode, roles: [] }
  if (!Array.isArray(data.data?.list)) throw new Error("角色列表结构异常")
  return {
    retcode: 0,
    roles: data.data.list
      // 国际服角色的 game_biz 是 xxx_global，这里的 biz 参数就是本次查询用的那套
      .filter(r => r.game_biz === biz && r.game_uid && r.region)
      .map(r => ({ ...r, biz }))
  }
}

/** 兑换接口通用的查询串 */
function cdkeyQuery(g, role, code) {
  return new URLSearchParams({
    uid: String(role.game_uid),
    region: role.region,
    cdkey: code,
    game_biz: g.biz,
    lang: "zh-cn"
  })
}

/**
 * 星布谷地网关的请求头
 *
 * 实测这一组放行：App 内嵌 webview 的 UA + `x-rpc-app_id` / `client_type` /
 * `x-rpc-game_biz: hyg_cn`。不需要 DS，也不需要 stoken，网页版 v2 Cookie 直接能用。
 */
function hygHeaders(cookie) {
  return {
    Cookie: cookie,
    "User-Agent": UA_BBS,
    Accept: "application/json",
    "Content-Type": "application/json",
    "x-rpc-app_id": "bll8iq97cem8",
    "x-rpc-client_type": "5",
    "x-rpc-game_biz": "hyg_cn",
    "x-rpc-app_version": "2.57.0"
  }
}

/** 星布谷地：POST Risk 入口，异常再退回 GET */
async function exchangeHyg(g, role, cookie, code) {
  const headers = hygHeaders(cookie)
  try {
    const data = await requestJson(`${g.host}/common/apicdkey/api/webExchangeCdkeyRisk`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        cdkey: code,
        game_biz: g.biz,
        region: role.region,
        uid: String(role.game_uid),
        lang: "zh-cn"
      })
    })
    if (typeof data.retcode === "number") return data
  } catch (err) {
    // 限流不是入口故障：不能再换另一个入口继续撞
    if (err?.status === 429) throw err
    // Risk 入口打盹（网关 5xx、返回非 JSON）时退回旧 GET，
    // 不让整批兑换因为一个入口异常全废。换错 biz 会回 -1048，那种错误会照常抛给用户
    Bot.logger.warn(`[兑换码] 星布谷地 Risk 入口异常（${err?.kind || "network"}），改走旧 GET`)
  }
  return requestJson(`${g.host}/common/apicdkey/api/webExchangeCdkey?${cdkeyQuery(g, role, code)}`, { headers })
}

/**
 * 国际服兑换网关的请求头
 *
 * Hoyolab 的 webExchangeCdkeyHyl 只认 cookie，**不校验 DS**（实测无 DS 仍返回 -1071
 * 而不是 -10001），所以不必像国服那样算签名。UA / client_type 按国际服 App 的形态给，
 * 免得被当成网页来源额外弹验证。
 */
function osHeaders(cookie) {
  return {
    Cookie: cookie,
    "User-Agent": "Mozilla/5.0 (Linux; Android 11; J9110 Build/55.2.A.4.332; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.6367.179 Mobile Safari/537.36 miHoYoBBSOversea/2.55.0",
    "x-rpc-app_version": "2.55.0",
    "x-rpc-client_type": "2",
    Accept: "application/json",
    "Accept-Language": "zh-CN,zh;q=0.9",
    Referer: "https://act.hoyolab.com/"
  }
}

/** 国际服兑换查询串：game_biz 用 global，region 由角色列表给出 */
function hylQuery(g, role, code) {
  return new URLSearchParams({
    cdkey: code,
    game_biz: g.osbiz,
    lang: "zh-cn",
    region: role.region,
    t: String(Date.now()),
    uid: String(role.game_uid)
  })
}

/** 国际服：多套 Hyl 网关轮询，业务 retcode 直接返回 */
async function redeemOverseas(g, role, cookie, code) {
  const scope = "global"
  const left = gatewayCooldownRemaining(g.key, scope)
  if (left > 0) throw rateLimitError(g.key, scope, Date.now() + left)
  const failures = []
  // 非 429 故障过的网关先排到最后；429 则整个国际服线路统一冷却
  const hosts = [...(g.hylHosts || [])].sort((a, b) => Number(isGatewayDown(a)) - Number(isGatewayDown(b)))
  for (const host of hosts) {
    let data
    try {
      data = await requestJson(`${host}/common/apicdkey/api/webExchangeCdkeyHyl?${hylQuery(g, role, code)}`, {
        headers: osHeaders(cookie)
      })
    } catch (err) {
      if (err?.status === 429) {
        const until = recordGatewayRateLimit(g.key, scope, err.retryAfter)
        Bot.logger.warn(`[兑换码] ${g.key}(国际服) 网关限流（HTTP 429），暂停至 ${new Date(until).toLocaleString("zh-CN")}`)
        throw rateLimitError(g.key, scope, until)
      }
      markGatewayDown(host)
      failures.push({ label: `${new URL(host).host}：${err.message}`, kind: err?.kind || "network", status: err?.status })
      Bot.logger.mark(`[兑换码] ${g.key}(国际服) 网关不可用（${err?.kind || "network"}），换下一个：${new URL(host).host}`)
      continue
    }
    if (typeof data.retcode !== "number" || !Number.isFinite(data.retcode)) {
      markGatewayDown(host)
      failures.push({ label: `${new URL(host).host}：兑换结果缺少 retcode`, kind: "invalid" })
      continue
    }
    return toResult(g.key, role, code, data)
  }
  throw gatewayFailureError(failures)
}

/**
 * 兑换一个码
 *
 * 三个老游戏各用自己的 operation 域名，路径都是 /common/apicdkey/api/webExchangeCdkey；
 * 星布谷地单独一套（hyg-sdk + POST Risk），见 exchangeHyg。
 * 国际服是另一套（hoyolab 域名 + Hyl 路径 + global biz），见 redeemOverseas；
 * 角色是国服还是国际服由 role.biz（即 getRoles 用的那套 biz）决定。
 */
export async function redeemCode(game, role, cookie, code) {
  const g = REDEEM_GAMES[game]
  const scope = roleScope(role)
  const left = gatewayCooldownRemaining(game, scope)
  if (left > 0) throw rateLimitError(game, scope, Date.now() + left)

  // 星布谷地只有一套网关（POST Risk 入口），单独走
  if (g.style === "hyg") {
    try {
      const data = await exchangeHyg(g, role, cookie, code)
      if (typeof data.retcode !== "number" || !Number.isFinite(data.retcode)) {
        throw requestError("invalid", "兑换结果缺少 retcode")
      }
      return toResult(game, role, code, data)
    } catch (err) {
      if (err?.status === 429) {
        const until = recordGatewayRateLimit(game, scope, err.retryAfter)
        Bot.logger.warn(`[兑换码] ${game} 网关限流（HTTP 429），暂停至 ${new Date(until).toLocaleString("zh-CN")}`)
        throw rateLimitError(game, scope, until)
      }
      if (err?.code === "REDEEM_GATEWAY") throw err
      throw Object.assign(new Error(`兑换网关暂不可用：${err?.message || "网络异常"}`), {
        code: "REDEEM_GATEWAY",
        kind: err?.kind || "network",
        status: err?.status
      })
    }
  }

  // 国际服角色走 Hoyolab
  if (/_global$/.test(String(role?.biz || ""))) {
    if (!g.osbiz || !g.hylHosts?.length) throw new Error("该游戏没有国际服兑换通道")
    return redeemOverseas(g, role, cookie, code)
  }

  // 同一游戏可能挂着两套域名。5xx / 超时 / 连接失败只说明这套网关不行，
  // 可以试备用；HTTP 429 是服务端在限流，必须立刻停手等待，不能换域名继续撞。
  const failures = []
  for (const host of gatewayOrder(g)) {
    let data
    try {
      data = await requestJson(`${host}/common/apicdkey/api/webExchangeCdkey?${cdkeyQuery(g, role, code)}`, {
        headers: { Cookie: cookie, Referer: "https://webstatic.mihoyo.com/" }
      })
    } catch (err) {
      if (err?.status === 429) {
        const until = recordGatewayRateLimit(game, scope, err.retryAfter)
        Bot.logger.warn(`[兑换码] ${game} 网关限流（HTTP 429），暂停至 ${new Date(until).toLocaleString("zh-CN")}`)
        throw rateLimitError(game, scope, until)
      }
      markGatewayDown(host)
      failures.push({ label: `${new URL(host).host}：${err.message}`, kind: err?.kind || "network", status: err?.status })
      Bot.logger.mark(`[兑换码] ${game} 网关不可用（${err?.kind || "network"}），换下一个：${new URL(host).host}`)
      continue
    }
    if (typeof data.retcode !== "number" || !Number.isFinite(data.retcode)) {
      markGatewayDown(host)
      failures.push({ label: `${new URL(host).host}：兑换结果缺少 retcode`, kind: "invalid" })
      continue
    }
    return toResult(game, role, code, data)
  }
  // 一条都走不通才判失败，把每个网关的原因带上，日志里能直接看出是限流还是超时
  throw gatewayFailureError(failures)
}

/** 兑换结果统一成 { retcode, msg, stop }，几个网关共用一份 */
function toResult(game, role, code, data) {
  const safeMessage = redactRedeemSecrets(String(data.message || ""), code).slice(0, 120)
  Bot.logger.mark(`[兑换码] ${game}/${role.game_uid} retcode=${data.retcode} ${safeMessage}`)
  return {
    retcode: data.retcode,
    msg: CODE_MESSAGES[data.retcode] || "兑换失败，请稍后再试",
    // 凭据失效或频率异常时，同账号剩下的码没必要再试
    stop: STOP_CODES.includes(data.retcode)
  }
}

/** 给自动任务用：判断某个返回码是否已有定论 */
export function isTerminal(retcode) {
  return TERMINAL_CODES.has(retcode)
}
