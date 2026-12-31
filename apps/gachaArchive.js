/**
 * 抽卡归档命令：
 * - #抽卡归档盘点（只读）
 * - #抽卡归档导入（私聊；QQBot 仅主人）
 * - #抽卡归档导出（私聊；QQBot 仅主人）
 * - #同步抽卡备份（每次确认风险说明）
 * - #验证抽卡归属（首次绑定/历史身份补验）
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import gsCfg from "../model/gsCfg.js"
import miHoYoApi from "../model/mys/mihoyoApi.js"
import mysTool from "../model/mys/mysTool.js"
import {
  GAME_INFO,
  absorbLocalIntoArchive,
  syncArchiveToUser,
  auditForUser,
  importIntoArchive,
  authorizeUserUid,
  exportArchive,
  upsertTrust,
  noteGachaSuccess,
  credentialFingerprint,
  listBoundEntries,
  inferGameForEntry,
} from "../model/gachaArchive.js"
import { parseImportFile, SUPPORTED_FORMATS } from "../model/gachaFormats/parsers.js"

const CONFIRM_TTL = 5 * 60 * 1000
const pending = new Map()

export const rule = {
  gachaArchiveAudit: {
    reg: "^#*抽卡归档(?:盘点|状态)(?:\\s+.*)?$",
    describe: "只读盘点抽卡归档差异",
  },
  gachaArchiveImport: {
    reg: "^#*抽卡归档导入(?:\\s+.*)?$",
    describe: "导入抽卡记录到归档",
  },
  gachaArchiveExport: {
    reg: "^#*抽卡归档导出(?:\\s+.*)?$",
    describe: "导出抽卡归档文件",
  },
  gachaArchiveSync: {
    reg: "^#*同步抽卡备份(?:\\s+.*)?$",
    describe: "把抽卡归档并集同步回当前身份目录",
  },
  gachaArchiveVerify: {
    reg: "^#*验证抽卡归属(?:\\s+.*)?$",
    describe: "验证当前身份对绑定 UID 的归属",
  },
  // 必须放在最后：只有存在待确认操作时才消费“确认/取消”，否则 return false 交回其它插件
  gachaArchiveConfirm: {
    reg: "^\\s*(确认|确定|取消)\\s*$",
    describe: "抽卡归档操作确认",
  },
}

const GAME_ALIASES = {
  原神: "gs", gs: "gs", ys: "gs",
  星铁: "sr", 崩铁: "sr", sr: "sr", 星穹铁道: "sr", hkrpg: "sr",
}

const FORMAT_ALIASES = {
  v4: "v4", uigf4: "v4", uigf: "v4",
  v2: "v2", uigf2: "v2",
  v3: "v3", uigf3: "v3",
  srgf: "srgf",
  xlsx: "xlsx", excel: "xlsx",
  csv: "csv",
  native: "native", json: "native",
}

function cmdArgs(e, cmd) {
  let msg = String(e.msg || "").replace(/^[#＃\s]+/, "").trim()
  if (msg.startsWith(cmd)) msg = msg.slice(cmd.length).trim()
  return msg
}

function parseTokens(args) {
  const tokens = String(args || "").split(/\s+/).map((s) => s.trim()).filter(Boolean)
  let game = ""
  let format = ""
  let uid = ""
  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (GAME_ALIASES[lower] && !game) { game = GAME_ALIASES[lower]; continue }
    if (FORMAT_ALIASES[lower] && !format) { format = FORMAT_ALIASES[lower]; continue }
    if (/^\d{6,12}$/.test(token) && !uid) { uid = token; continue }
  }
  return { game, format, uid, tokens }
}

function isQQBotEvent(e) {
  return e.adapter === "QQBot" || /^\d+-[0-9A-Fa-f]{32}$/.test(String(e.user_id || ""))
}

async function isMaster(e) {
  if (e.isMaster === true) return true
  try {
    const ids = await gsCfg.getMasterIds()
    return (ids || []).map(String).includes(String(e.user_id || ""))
  } catch {
    return false
  }
}

async function checkPrivileged(e) {
  if (isQQBotEvent(e)) {
    if (await isMaster(e)) return true
    await e.reply("该抽卡归档指令仅限主人使用")
    return false
  }
  if (!e.isPrivate) {
    await e.reply("请私聊发送")
    return false
  }
  return true
}

function pendingKey(e) {
  return `${e.user_id}|${e.group_id || e.channel_id || ""}`
}

function setPending(e, data) {
  pending.set(pendingKey(e), { ...data, expiresAt: Date.now() + CONFIRM_TTL })
}

function getPending(e) {
  const key = pendingKey(e)
  const p = pending.get(key)
  if (!p) return null
  if (p.expiresAt < Date.now()) {
    pending.delete(key)
    return null
  }
  return p
}

function clearPending(e) {
  pending.delete(pendingKey(e))
}

function errorReply(err) {
  return String(err?.message || err || "未知错误")
}

function listAuthorizedTargets(userId, { game = "", uid = "" } = {}) {
  const entries = listBoundEntries(userId)
  const authorized = []
  const rejected = []
  for (const item of entries) {
    if (uid && String(item.uid) !== String(uid)) continue
    const entryGame = game || inferGameForEntry(item.uid, item.entry, { userId })
    if (!entryGame || !GAME_INFO[entryGame]) {
      rejected.push({ uid: item.uid, game: entryGame, reason: "无法判断游戏，请注明原神/星铁" })
      continue
    }
    const auth = authorizeUserUid({ userId, uid: item.uid, game: entryGame })
    if (!auth.ok) {
      rejected.push({ uid: item.uid, game: entryGame, reason: auth.reason })
      continue
    }
    authorized.push({ uid: item.uid, game: entryGame, entry: item.entry, auth })
  }
  return { authorized, rejected }
}

function authReasonText(reason) {
  switch (reason) {
    case "not_bound": return "当前身份没有该 UID 的 yaml stoken，请重新绑定"
    case "unverified": return "尚未验证归属/凭据指纹已变化，请先发送 #验证抽卡归属"
    case "uid_not_in_trust": return "信任记录里没有该 UID，请重新验证归属"
    case "invalid_uid": return "UID 无效"
    default: return String(reason || "无权限")
  }
}

function displayTime(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return '未知'
  return new Date(value).toLocaleString('zh-CN', { hour12: false })
}

function healthLines(rep) {
  const count = n => n == null ? '未知' : `${n} 条`
  const lines = [`\n${GAME_INFO[rep.game].label} UID ${rep.uid}`]
  if (rep.invalid.length) {
    const issues = rep.invalid.slice(0, 5).map(({ pool, kind }) => {
      const reason = kind === 'duplicate' ? '重复 ID' : kind === 'merge' ? '无法合并' : '不可读'
      return `池 ${pool} ${reason}`
    })
    lines.push(`异常 ${rep.invalid.length} 项：${issues.join('、')}。请保留原文件并先排查。`)
  }
  if (rep.localOnly) {
    lines.push(`仅本地：${count(rep.currentCount)}。${authReasonText(rep.reason)}`)
    return lines
  }
  lines.push(`当前 ${count(rep.currentCount)} / 归档 ${count(rep.archiveCount)} / 并集 ${count(rep.unionCount)}`)
  const h = rep.health
  if (h) {
    lines.push(`可补回 ${h.recoverable} 条 / 尚未归档 ${h.unarchived} 条`)
    lines.push(`单身份持有 ${h.singleUser} 条（其中已归档 ${h.singleUserArchived} 条）`)
    lines.push(`仅归档 ${h.archiveOnly} 条 / 单份可读副本 ${h.singleCopy} 条`)
    lines.push(`同 ID 字段冲突 ${h.conflicts} 条 / 临时 ID 或简表匹配 ${h.weak} 条`)
  } else {
    lines.push('部分来源异常，差异与冗余度未知')
  }
  if (rep.summaries) lines.push(`已跳过 ${rep.summaries} 份汇总导出`)
  const pools = Object.entries(rep.pools)
  const latest = pools.map(([, p]) => p.newest).filter(Boolean).sort().at(-1)
  const earliest = pools.map(([, p]) => p.oldest).filter(Boolean).sort()[0]
  if (latest) lines.push(`可读记录：${earliest} 至 ${latest}`)
  const method = rep.method === 'live' ? '绑定或验证' : rep.method === 'gacha' ? '抽卡更新' : '历史'
  lines.push(`归档摘要更新：${displayTime(rep.updatedAt)}`)
  lines.push(`信任写入：${displayTime(rep.verifiedAt)}（${method}）`)
  if (pools.length) lines.push('各池：当前 / 归档 / 并集 · 最近成功拉取')
  for (const [pool, p] of pools.slice(0, 15)) {
    lines.push(`池 ${pool}：${p.currentCount} / ${p.archiveCount} / ${p.unionCount} · ${displayTime(rep.lastFetchByPool[pool])}`)
  }
  if (pools.length > 15) lines.push('其余卡池明细已省略')
  const actions = { update: '更新归档', sync: '同步', import: '导入' }
  for (const item of rep.history.slice().reverse()) {
    if (!Object.hasOwn(actions, item?.action) || !Number.isInteger(item.before) || !Number.isInteger(item.after)) continue
    lines.push(`最近操作：${displayTime(item.at)} ${actions[item.action]} ${item.before} → ${item.after} 条`)
  }
  return lines
}

/** 只读盘点 */
export async function gachaArchiveAudit(e) {
  if (!(await checkPrivileged(e))) return true
  const { game, uid } = parseTokens(cmdArgs(e, '').replace(/^抽卡归档(?:盘点|状态)/, ''))
  let reports
  try {
    reports = auditForUser(e.user_id, { games: game ? [game] : ["gs", "sr"], uidFilter: uid, gameFilter: game })
  } catch {
    await e.reply('盘点失败，请检查归档和本地文件是否可读')
    return true
  }
  if (!reports.length) {
    await e.reply("没有找到你的本地抽卡记录或归档记录（只读盘点）")
    return true
  }
  const lines = ['【抽卡归档健康检查】只读', '只统计已收集记录，不能证明历史完整。同机副本不等于离线备份。']
  for (const rep of reports) {
    const block = healthLines(rep)
    if (lines.length + block.length > 80) {
      lines.push('其余角色已省略，请指定游戏和 UID 盘点')
      break
    }
    lines.push(...block)
  }
  await e.reply(lines.join("\n"))
  return true
}

async function fetchImportBuffer(e) {
  let name = ""
  let url = ""
  const seg = e.file || (Array.isArray(e.message) ? e.message.find((m) => m?.type === "file") : null)
  if (seg) {
    name = seg.name || seg.file_name || seg.filename || seg.file || ""
    if (seg.url && /^https?:\/\//i.test(String(seg.url))) url = String(seg.url)
    else {
      const id = seg.fid || seg.id || seg.file_id || ""
      if (id) {
        try {
          if (e.group?.getFileUrl) url = await e.group.getFileUrl(id)
          else if (e.friend?.getFileUrl) url = await e.friend.getFileUrl(id)
        } catch { }
      }
    }
  }
  if (!url) {
    const m = /https?:\/\/\S+/i.exec(String(e.msg || ""))
    if (m) url = m[0].replace(/[)>】」』"'，。！？；]+$/, "")
  }
  if (!url) throw new Error("没找到文件或直链。请在同一条消息里附带文件/直链，格式：抽卡归档导入 原神 链接")
  if (!name) {
    try {
      name = decodeURIComponent(path.basename(new URL(url).pathname))
    } catch { }
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) })
  if (!res.ok) throw new Error(`下载文件失败：HTTP ${res.status}`)
  const ab = await res.arrayBuffer()
  return { buffer: Buffer.from(ab), name }
}

function autoGameHintForUser(userId) {
  const entries = listBoundEntries(userId)
  const games = new Set()
  for (const item of entries) {
    const game = inferGameForEntry(item.uid, item.entry, { userId })
    if (game === "gs" || game === "sr") games.add(game)
  }
  return games.size === 1 ? [...games][0] : ""
}

/** 导入：解析 → 预览 → 确认 → 并集写入 archive（不改本地 user 目录） */
export async function gachaArchiveImport(e) {
  if (!(await checkPrivileged(e))) return true
  clearPending(e)
  const args = cmdArgs(e, "抽卡归档导入")
  const { game, uid } = parseTokens(args)
  try {
    const { buffer, name } = await fetchImportBuffer(e)
    const parsed = parseImportFile(buffer, name, {
      gameHint: game || autoGameHintForUser(e.user_id),
    })
    const { authorized, rejected } = listAuthorizedTargets(e.user_id, { game, uid })
    const authMap = new Map(authorized.map((t) => [`${t.game}:${t.uid}`, t]))
    const targets = new Map()
    const skipped = []
    const warnings = []
    for (const section of parsed.sections) {
      const targetUid = section.uid || uid
      const targetGame = section.game
      if ((game && game !== targetGame) || (uid && uid !== targetUid)) {
        skipped.push(`${GAME_INFO[targetGame]?.label || targetGame} UID ${targetUid}：与指定目标不符`)
        continue
      }
      if (targetUid && !authMap.has(`${targetGame}:${targetUid}`)) {
        skipped.push(`UID ${targetUid}（${GAME_INFO[targetGame]?.label || targetGame}）：当前身份未绑定/未验证`)
        continue
      }
      let target = targetUid ? authMap.get(`${targetGame}:${targetUid}`) : null
      if (!target) {
        // 文件与命令都没有 UID 时，只有唯一候选才可以自动选中。
        const candidates = authorized.filter((t) => t.game === targetGame)
        if (!candidates.length) {
          skipped.push(`${GAME_INFO[targetGame]?.label || targetGame}：当前身份没有已绑定的 UID`)
          continue
        }
        if (candidates.length > 1) {
          skipped.push(`${GAME_INFO[targetGame].label}有多个角色，文件未带 UID，请在导入指令中指定 UID`)
          continue
        }
        target = candidates[0]
      }
      if (!section.uid) warnings.push(`文件未带 UID，按${GAME_INFO[targetGame].label} UID ${target.uid} 导入`)
      const key = `${target.game}:${target.uid}`
      if (!targets.has(key)) targets.set(key, { ...target, recordsByPool: {}, warnings: [] })
      const bucket = targets.get(key)
      for (const [pool, list] of Object.entries(section.recordsByPool || {})) {
        const filtered = []
        let dropped = 0
        for (const rec of list || []) {
          const recUid = String(rec.uid || "")
          if (recUid && recUid !== String(target.uid)) { dropped++; continue }
          filtered.push({ ...rec, uid: String(target.uid) })
        }
        if (dropped) bucket.warnings.push(`丢弃其他 UID 记录 ${dropped} 条`)
        if (!bucket.recordsByPool[pool]) bucket.recordsByPool[pool] = []
        bucket.recordsByPool[pool].push(...filtered)
      }
      if (section.warnings?.length) bucket.warnings.push(...section.warnings.slice(0, 3))
    }
    if (!targets.size) {
      const reasons = []
      if (skipped.length) reasons.push(...skipped.slice(0, 5))
      if (rejected.length) {
        for (const r of rejected.slice(0, 5)) {
          reasons.push(`UID ${r.uid}：${r.reason === "unverified" || r.reason === "uid_not_in_trust" ? "归属未验证（先发 #验证抽卡归属）" : authReasonText(r.reason)}`)
        }
      }
      await e.reply(`没有可导入的目标 UID。\n${reasons.join("\n") || "请确认已绑定并验证该 UID"}`)
      return true
    }
    const lines = [`【抽卡归档导入】格式：${parsed.format}`, "确认后将按 id 并集并入归档（只增不减，不改本地抽卡文件）。"]
    for (const t of targets.values()) {
      const total = Object.values(t.recordsByPool).reduce((n, l) => n + l.length, 0)
      const poolText = Object.entries(t.recordsByPool)
        .filter(([, l]) => l.length).map(([p, l]) => `${p}:${l.length}`).join(" / ")
      lines.push(`\n${GAME_INFO[t.game]?.label || t.game} UID ${t.uid}：${total} 条（${poolText || "无"}）`)
      if (t.warnings.length) lines.push(`提示：${[...new Set(t.warnings)].slice(0, 4).join("；")}`)
    }
    if (skipped.length) lines.push(`\n已跳过：\n${skipped.slice(0, 5).join("\n")}`)
    if (warnings.length) lines.push(`\n提示：${[...new Set(warnings)].slice(0, 4).join("；")}`)
    lines.push("\n回复「确认」执行导入，「取消」放弃（5 分钟内有效）")
    setPending(e, {
      action: "import",
      run: async (ev) => {
        const out = []
        for (const t of targets.values()) {
          const res = await importIntoArchive({
            game: t.game, uid: t.uid, recordsByPool: t.recordsByPool, userId: ev.user_id,
          })
          const added = res.totalAfter - res.totalBefore
          out.push(`${GAME_INFO[t.game]?.label || t.game} UID ${t.uid}：归档 ${res.totalBefore} → ${res.totalAfter}（新增${Math.max(0, added)}条）`)
        }
        await ev.reply(`导入完成：\n${out.join("\n")}\n本地抽卡文件未改动；如需同步到当前身份目录请发 #同步抽卡备份`)
      },
    })
    await e.reply(lines.join("\n"))
  } catch (err) {
    await e.reply(`导入失败：${errorReply(err)}\n支持格式：${SUPPORTED_FORMATS.join("、")}`)
  }
  return true
}

/** 导出：从 archive 读取全历史，输出所选格式附件 */
export async function gachaArchiveExport(e) {
  if (!(await checkPrivileged(e))) return true
  const args = cmdArgs(e, "抽卡归档导出")
  let { game, format, uid } = parseTokens(args)
  format = format || "v4"
  if (format === "v2" || format === "v3") game = "gs"
  if (format === "srgf") game = "sr"
  const { authorized, rejected } = listAuthorizedTargets(e.user_id, { game, uid })
  if (uid) {
    const hit = authorized.find((t) => String(t.uid) === String(uid))
    if (!hit) {
      const r = rejected.find((x) => String(x.uid) === String(uid))
      await e.reply(r ? authReasonText(r.reason) : `未找到已授权的 UID ${uid}`)
      return true
    }
    if (game && hit.game !== game) {
      await e.reply(`UID ${uid} 属于${GAME_INFO[hit.game]?.label || hit.game}，与所选格式/游戏不匹配`)
      return true
    }
    var target = hit
    game = hit.game
  } else {
    let candidates = authorized
    if (game) candidates = candidates.filter((t) => t.game === game)
    if (!candidates.length) {
      await e.reply(game ? `${GAME_INFO[game]?.label || game}没有已绑定并验证的 UID，请先绑定/发送 #验证抽卡归属` : "没有已绑定并验证的 UID，请先绑定/发送 #验证抽卡归属")
      return true
    }
    target = candidates[0]
    game = target.game
    uid = target.uid
  }
  try {
    const data = exportArchive({ game, uid, format })
    const dir = path.join(os.tmpdir(), "xiaoyao-gacha-export")
    fs.mkdirSync(dir, { recursive: true })
    const filePath = path.join(dir, `${Date.now()}_${data.filename}`)
    fs.writeFileSync(filePath, data.buffer)
    let sent = false
    try {
      if (e.group?.sendFile) { await e.group.sendFile(filePath); sent = true }
      else if (e.friend?.sendFile) { await e.friend.sendFile(filePath); sent = true }
    } catch (err) {
      Bot.logger.warn(`[抽卡归档] 发送导出文件失败：${err?.message || err}`)
    }
    if (sent) {
      try { fs.unlinkSync(filePath) } catch { }
      await e.reply(`${GAME_INFO[game]?.label || game} UID ${uid} 导出完成（${format}）：${data.filename}`)
    } else {
      await e.reply(`导出文件已生成（${format}，UID ${uid}）：\n${filePath}\n当前适配器无法直接发送文件，请主人从服务器取回`)
    }
  } catch (err) {
    await e.reply(`导出失败：${errorReply(err)}`)
  }
  return true
}

/** 手动同步：展示风险说明并要求确认 */
export async function gachaArchiveSync(e) {
  if (!(await checkPrivileged(e))) return true
  const args = cmdArgs(e, "同步抽卡备份")
  const { game, uid } = parseTokens(args)
  const { authorized, rejected } = listAuthorizedTargets(e.user_id, { game, uid })
  if (!authorized.length) {
    const reasons = rejected.slice(0, 5).map((r) => `UID ${r.uid}：${authReasonText(r.reason)}`)
    await e.reply(`没有可同步的 UID。\n${reasons.join("\n") || "请先绑定并验证 UID（#验证抽卡归属）"}`)
    return true
  }
  const lines = [
    "【同步抽卡备份 · 风险说明】",
    "将把所选 UID 的归档与所有别名目录的并集写回你当前身份目录，可能补入本地此前没有的老记录；字段形态可能混用规范化/原始接口两种。",
    "不会删除归档里的记录；如需离线留存，建议先执行现有 #导出记录 或手动复制 data/gachaJson、data/srJson 目录。",
    "若当前身份刚用提瓦特小助手覆盖过本地或删除过本地记录，同步会按并集补回归档历史，属预期行为。",
    "",
    "目标：",
    ...authorized.map((t) => `- ${GAME_INFO[t.game]?.label || t.game} UID ${t.uid}`),
    "",
    "回复「确认」执行，「取消」放弃（5 分钟内有效）",
  ]
  setPending(e, {
    action: "sync",
    run: async (ev) => {
      const out = []
      for (const t of authorized) {
        try {
          const res = await syncArchiveToUser({ game: t.game, uid: t.uid, userId: ev.user_id })
          out.push(`${GAME_INFO[t.game]?.label || t.game} UID ${t.uid}：归档 ${res.beforeTotal} → ${res.afterTotal} 条，已写回当前目录`)
          if (res.invalidAliases?.length) {
            out.push(`  警告：部分别名目录有无法读取的文件（${res.invalidAliases[0].invalid[0]}）`)
          }
        } catch (err) {
          out.push(`${GAME_INFO[t.game]?.label || t.game} UID ${t.uid} 同步失败：${errorReply(err)}`)
        }
      }
      await ev.reply(out.join("\n"))
    },
  })
  await e.reply(lines.join("\n"))
  return true
}

/** 校验单条 yaml 凭据：exchange aid==stuid + userGameInfo 含 uid */
async function verifyLiveEntry(userId, uid, game, entry) {
  if (!entry?.stoken || !entry?.stuid) return { ok: false, kind: "inconclusive", msg: "yaml 缺少 stoken/stuid" }
  const e2 = { user_id: userId, uid: String(uid), isPrivate: true }
  let api
  try {
    api = new miHoYoApi(e2)
  } catch (err) {
    return { ok: false, kind: "inconclusive", msg: `初始化接口失败：${err.message}` }
  }
  let ex
  try {
    ex = await api.getData("exchange", { token: entry.stoken, mid: entry.mid })
  } catch (err) {
    return { ok: false, kind: "inconclusive", msg: `exchange 请求失败：${err.message}` }
  }
  if (!ex || ex.retcode !== 0) {
    return {
      ok: false,
      kind: ex?.retcode === -100 ? "expired" : "inconclusive",
      msg: ex?.message ? `exchange ${ex.retcode || ""}：${ex.message}` : "exchange 无响应",
    }
  }
  const aid = ex?.data?.user_info?.aid ?? ex?.data?.user_info?.account_id ?? ex?.data?.aid
  if (String(aid ?? "") !== String(entry.stuid ?? "")) {
    return { ok: false, kind: "inconclusive", msg: "exchange 返回的账号与绑定记录不一致" }
  }
  const cookieToken = ex?.data?.token?.token || ex?.data?.cookie_token || ""
  const cookie = `ltoken=${entry.ltoken || ""};ltuid=${entry.stuid};cookie_token=${cookieToken};account_id=${entry.stuid};`
  e2.cookie = cookie
  let api2
  try {
    api2 = new miHoYoApi(e2)
    api2.cookie = cookie
  } catch (err) {
    return { ok: false, kind: "inconclusive", msg: `初始化角色接口失败：${err.message}` }
  }
  const boardKey = game === "sr" ? "honkaisr" : "genShin"
  const board = mysTool.boards?.[boardKey]
  if (!board) return { ok: false, kind: "inconclusive", msg: "未找到游戏板块配置" }
  let res
  try {
    res = await api2.getData("userGameInfo", { name: board.name })
  } catch (err) {
    return { ok: false, kind: "inconclusive", msg: `查询角色失败：${err.message}` }
  }
  if (!res || res.retcode !== 0) {
    return {
      ok: false,
      kind: res?.retcode === -100 ? "expired" : "inconclusive",
      msg: res?.message ? `查询角色 ${res.retcode || ""}：${res.message}` : "查询角色无响应",
    }
  }
  const list = res?.data?.list || []
  if (!list.some((x) => String(x.game_uid) === String(uid))) {
    return { ok: false, kind: "inconclusive", msg: "角色列表里不包含该 UID" }
  }
  return { ok: true, kind: "ok", msg: "通过" }
}

/** 验证归属：仅认 yaml stoken，完成一次 L1 后写入 trust.json */
export async function gachaArchiveVerify(e) {
  if (!(await checkPrivileged(e))) return true
  const args = cmdArgs(e, "验证抽卡归属")
  const { game, uid } = parseTokens(args)
  const entries = listBoundEntries(e.user_id).filter((item) => {
    if (uid && String(item.uid) !== String(uid)) return false
    if (game) {
      const g = inferGameForEntry(item.uid, item.entry, { userId: e.user_id })
      if (g && g !== game) return false
    }
    return true
  })
  if (!entries.length) {
    await e.reply("没有找到已绑定的 yaml stoken 条目；请先重新【#扫码绑定】或发送 stoken 绑定（旧 CK 不能作为兜底）")
    return true
  }
  const lines = ["【验证抽卡归属】"]
  for (const item of entries) {
    const g = game || inferGameForEntry(item.uid, item.entry, { userId: e.user_id })
    if (g !== "gs" && g !== "sr") {
      lines.push(`UID ${item.uid}：无法判断游戏，跳过（请注明原神/星铁）`)
      continue
    }
    const res = await verifyLiveEntry(e.user_id, item.uid, g, item.entry)
    if (!res.ok) {
      lines.push(`UID ${item.uid}（${GAME_INFO[g]?.label || g}）：未通过（${res.msg}）`)
      continue
    }
    try {
      await upsertTrust({
        userId: e.user_id,
        ltuid: String(item.entry.stuid),
        uidsByGame: { [g]: [String(item.uid)] },
        method: "live",
        credentialFp: credentialFingerprint(item.entry),
        lastResult: "ok",
      })
      lines.push(`UID ${item.uid}（${GAME_INFO[g]?.label || g}）：验证通过，已写入信任记录`)
    } catch (err) {
      lines.push(`UID ${item.uid}：验证通过但写入 trust 失败（${errorReply(err)}）`)
    }
  }
  await e.reply(lines.join("\n"))
  return true
}

/** 确认/取消：只有本用户有 pending 时才消费，否则返回 false 交回其它插件 */
export async function gachaArchiveConfirm(e) {
  const p = getPending(e)
  if (!p) return false
  const text = String(e.msg || "").trim()
  if (!/^(确认|确定|取消)$/.test(text)) return false
  clearPending(e)
  if (text === "取消") {
    await e.reply("已取消")
    return true
  }
  try {
    await p.run(e)
  } catch (err) {
    await e.reply(`操作失败：${errorReply(err)}`)
  }
  return true
}

export { absorbLocalIntoArchive, noteGachaSuccess }
