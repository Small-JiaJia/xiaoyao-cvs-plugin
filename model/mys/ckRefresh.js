/**
 * 失效 CK 自动刷新
 *
 * 米游社的 stoken 是长期凭证（能活几个月），而 cookie_token 的生命周期短得多。
 * 以前命中 -100「登录状态失效」的代价很大：清掉本地 stoken，让用户重新扫码。
 * 实际上多数时候 stoken 还是好的，只是 cookie 过期了，用 exchange 换一份新的就能接着用。
 *
 * 本模块只做一件事：拿本地存的 stoken 换出新的 cookie_token，拼成完整 ck。
 * 不负责判断该不该刷新（那是调用方的错误分档），也不负责重发请求。
 *
 * 两个必须遵守的约束：
 * 1. exchange 必须走 miHoYoApi.getData，它会给 types:'pass' 的请求带 DS 与 aigis 头。
 *    直接用 fetch 打这个接口会稳定返回 -3005「参数不合法」，很容易误判成 stoken 失效。
 * 2. 换出来的 token 都是 v2_ 开头（实测 8/8），所以不能按前缀去推断 token_type，
 *    也不能回退到只认 v1 的 getLTokenBySToken。
 */
import YAML from "yaml"
import fs from "node:fs"
import miHoYoApi from "./mihoyoApi.js"
import gsCfg from "../gsCfg.js"

const _path = process.cwd()
const PLUGIN = "xiaoyao-cvs-plugin"

/** 同一账号在这个窗口内只换一次，批量接口里多个 sibling 同时失效时不会各换一遍 */
const REFRESH_TTL = 60 * 1000
const refreshCache = new Map() // ltuid -> { ck, at }

/**
 * 与账号凭据无关的接口校验类失败码
 * -10001：DS 签名/参数被服务端拒（盐或版本不配套会全员命中，2026-12-04 实证）
 * -3001 / -3005：token 类型或参数不合法
 * 它们说明不了 stoken 是否还有效，绝不能据此判死、清理凭据
 */
const API_REJECT_CODES = [-10001, -3001, -3005]

/**
 * 只有明确「登录状态失效」才算 stoken 死了；网络异常、接口校验被拒一律不算，
 * 避免一次抖动或一次接口校验变更就清掉用户凭据
 */
export function isStokenDead(res) {
  if (!res) return false
  const code = Number(res.retcode)
  // 1002：token 无效（只认 v1 的接口遇到 v2 令牌会返回这个）
  if (code === 1002) return true
  // 注意 -10001 不在判死集合：它是签名/参数校验被拒，与账号登录态无关
  return code === -100 && /(失效|过期|重新登录|invalid)/i.test(res.message || "")
}

/**
 * 归类换取失败的后果，供调用方区分提示与日志
 * dead：明确登录失效，允许清理凭据
 * invalid：接口签名/参数被拒，与账号无关，保留凭据等更新或重试
 * unknown：网络/风控/限额等其它失败，保留凭据
 */
function classifyFail(res) {
  if (isStokenDead(res)) return "dead"
  if (API_REJECT_CODES.includes(Number(res?.retcode))) return "invalid"
  return "unknown"
}

/**
 * 读取某个 qq 的 stoken 记录
 *
 * 路径统一交给 gsCfg 解析，不要在这里自己拼 `${qq}.yaml`：
 * 1. qq 不一定是纯数字（QQBot 是 `机器人号-OpenID`），直接拼路径可能撞上非法字符
 * 2. 目录里存在历史命名（带后缀的），只认标准名会读不到
 * @returns {object} 解析后的对象，读不到返回空对象
 */
function readStokenData(qq) {
  let file
  try {
    file = gsCfg.resolveStokenFile(qq)
  } catch {
    return {}
  }
  if (!file) return {}
  try {
    return YAML.parse(fs.readFileSync(file, "utf8")) || {}
  } catch {
    return {}
  }
}

/**
 * 列出这个 qq 名下的所有米游社账号，按 stuid 去重
 *
 * yaml 的 key 是游戏 uid，同一个米游社账号下的原神/星铁/绝区零会各占一条，
 * 但它们共享同一个 stuid 和 stoken。换 ck 是按 stuid 换的，所以循环时必须去重，
 * 否则一个三游戏账号会被连续换三次，白白多打六次接口。
 *
 * @returns {Array<{stuid: string, uid: string, entry: object}>}
 */
export function listAccounts(qq) {
  const data = readStokenData(qq)
  const out = []
  const seen = new Set()
  for (const entry of Object.values(data)) {
    if (!entry || typeof entry !== "object" || !entry.stoken) continue
    const stuid = String(entry.stuid || entry.uid || "")
    if (!stuid || seen.has(stuid)) continue
    seen.add(stuid)
    out.push({ stuid, uid: String(entry.uid || stuid), entry })
  }
  return out
}

/** 从本地 yaml 里找出这个账号的 stoken 记录。按 qq 的整份文件读，再按 stuid / uid 匹配 */
export function findStokenEntry(qq, ltuid) {
  const data = readStokenData(qq)
  if (!Object.keys(data).length) return null
  const target = String(ltuid || "")
  for (const entry of Object.values(data)) {
    if (!entry || typeof entry !== "object" || !entry.stoken) continue
    if (String(entry.stuid) === target || String(entry.uid) === target) return entry
  }
  // 没指定 ltuid 时退回第一条（单账号用户占多数）
  if (!target) return Object.values(data).find(x => x?.stoken) || null
  return null
}

/** 用 stoken 换出 cookie_token，成功返回完整 ck；换不出来返回空串 */
async function exchangeCk(entry, qq) {
  const api = new miHoYoApi({
    user_id: String(qq),
    uid: String(entry.uid || entry.stuid || ""),
    cookie: "",
    devId: entry.mid || ""
  })
  const res = await api.getData("exchange", {
    token: entry.stoken,
    mid: entry.mid,
    // src_token 永远是 stoken；对 v2_ 传 2 会直接 -3001，所以固定 1
    tokenType: 1,
    dstTokenType: 4
  }, false)

  const cookieToken = res?.data?.token?.token
  if (!cookieToken) return { ck: "", res }

  // ltoken 一并换新的；换不到就沿用本地的（实测 userGameInfo 对空 ltoken 也能通过，
  // 但其他接口可能需要，留旧值比留空更稳）
  let ltoken = entry.ltoken || ""
  try {
    const ltRes = await api.getData("exchange", {
      token: entry.stoken,
      mid: entry.mid,
      tokenType: 1,
      dstTokenType: 2
    }, false)
    ltoken = ltRes?.data?.token?.token || ltoken
  } catch {
    // ltoken 换不到不阻塞，cookie_token 才是 -100 的直接原因
  }

  const stuid = entry.stuid || entry.uid
  return {
    ck: `ltoken=${ltoken};ltuid=${stuid};cookie_token=${cookieToken};account_id=${stuid};`,
    ltoken,
    res
  }
}

/**
 * 刷新指定账号的 ck
 * @param {string|number} qq
 * @param {string|number} ltuid 米游社账号 id（stuid）；传游戏 uid 也行，会解析成所属 stuid
 * @param {object} [entry] 已读好的 stoken 记录，批量刷新时传进来省一次读文件
 * @param {boolean} [skipCache] 跳过 60 秒缓存。用户主动发 #刷新ck 时应传 true，
 *   否则刚自动刷新过、用户在窗口内再手动刷一次会直接拿到缓存值，看起来像「没反应」
 * @returns {Promise<{ck: string, ltoken?: string, stokenDead: boolean, reason?: string}>}
 */
export async function refreshCk(qq, ltuid, entry, skipCache = false) {
  // 缓存必须按 stuid 归口：自动自愈手里拿的是游戏 uid，手动刷新拿的是 stuid，
  // 若各按各的 key 存，同一个账号会各存一份，去重就失效了
  entry = entry || findStokenEntry(qq, ltuid)
  const key = String(entry?.stuid || ltuid || qq)
  if (!skipCache) {
    const hit = refreshCache.get(key)
    if (hit && Date.now() - hit.at < REFRESH_TTL) {
      return { ck: hit.ck, ltoken: hit.ltoken, stokenDead: false, cached: true }
    }
  }

  if (!entry) return { ck: "", stokenDead: false, reason: "本地没有该账号的 stoken" }

  let out
  try {
    out = await exchangeCk(entry, qq)
  } catch (err) {
    return { ck: "", stokenDead: false, reason: `换取请求异常：${err.message}` }
  }

  if (out.ck) {
    // ltoken 要一起带出去，否则写回 yaml 时更新不了，下次又拿旧的去拼 ck
    refreshCache.set(key, { ck: out.ck, ltoken: out.ltoken, at: Date.now() })
    return { ck: out.ck, ltoken: out.ltoken, stokenDead: false }
  }

  const code = out.res?.retcode ?? "-"
  const kind = classifyFail(out.res)
  const detail = `换取失败 retcode:${code}(${out.res?.message || "接口无响应"})`
  // 签名/参数被拒与账号无关，提示里写明白，避免用户误以为要重新扫码
  const reason = kind === "invalid"
    ? `${detail}，接口校验被拒（签名或参数异常），与账号登录状态无关`
    : detail
  return { ck: "", stokenDead: kind === "dead", kind, retcode: code, reason }
}

/** 换到新 ck 后写回本地 yaml，让下次启动直接可用；顺手更新 ltoken */
export function saveRefreshedCk(qq, ck, ltoken) {
  // 走 gsCfg 的路径解析：沿用已有文件（可能是历史命名），没有才落到标准名，
  // 避免新旧两套文件各存一份、下次又读到旧的那份
  let file
  try {
    file = gsCfg.resolveStokenFile(qq) || gsCfg.stokenFilePath(qq)
  } catch {
    return false
  }
  if (!file || !fs.existsSync(file)) return false
  try {
    const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"))
    const m = ck.match(/ltuid=(\d+)/)
    const ltuid = m?.[1]
    // 同一份文件里几个游戏 uid 共享一个 stoken，都要更新
    for (const item of doc.contents?.items || []) {
      const node = item.value
      if (!node || typeof node.get !== "function") continue
      if (ltuid && String(node.get("stuid")) !== String(ltuid)) continue
      if (ltoken) node.set("ltoken", ltoken)
    }
    // 临时文件 + 原子替换：写回途经网络刷新，崩溃后不能留下半截 yaml
    const out = doc.toString()
    const tmp = `${file}.${process.pid}.tmp`
    try {
      fs.writeFileSync(tmp, out, "utf8")
      fs.renameSync(tmp, file)
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
      } catch {}
    }
    return true
  } catch {
    return false
  }
}

/** 更新内存里的用户对象，避免本次流程内后续请求还拿旧 ck */
export function applyToUser(e, ck) {
  try {
    if (e?.user?.mysUser) e.user.mysUser.ck = ck
    if (e) e.cookie = ck
  } catch {
    // user 对象结构随框架版本变，改不动就算了，不影响本次重发
  }
}

export const REFRESH_WINDOW = REFRESH_TTL
export default { refreshCk, findStokenEntry, saveRefreshedCk, applyToUser }
