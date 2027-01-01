/**
 * 抽卡记录管理：只读首页、导入文件、导出文件。历史在本人更新时自动补齐。
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import gsCfg from "../model/gsCfg.js"
import miHoYoApi from "../model/mys/mihoyoApi.js"
import mysTool from "../model/mys/mysTool.js"
import { withKeyLock } from "../components/asyncLock.js"
import {
  GAME_INFO,
  absorbLocalIntoArchive,
  auditForUser,
  importIntoArchive,
  authorizeUserUid,
  exportArchive,
  upsertTrust,
  noteGachaSuccess,
  credentialFingerprint,
  listBoundEntries,
} from "../model/gachaArchive.js"
import { parseImportFile, SUPPORTED_FORMATS } from "../model/gachaFormats/parsers.js"

const CONFIRM_TTL = 5 * 60 * 1000
const pending = new Map()
const sessions = new Map()

export const rule = {
  gachaArchiveManage: {
    reg: "^#*抽卡记录管理(?:\\s+.*)?$",
    describe: "抽卡记录管理",
  },
  // 交互规则放入口之后；没有当前上下文时交回其它插件。
  gachaArchiveConfirm: {
    reg: "^\\s*(确认|确定|取消)\\s*$",
    describe: "抽卡归档操作确认",
  },
  gachaArchiveContext: {
    reg: "^(?:\\s*\\d{1,3}\\s*|\\[文件\\].*|https?://\\S+|[^#＃\\r\\n]+\\.(?:json|csv|xlsx))$",
    file: true,
    describe: "抽卡记录管理菜单与文件接收",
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
  if (!e.isPrivate || e.isGroup) {
    await e.reply("请私聊发送")
    return false
  }
  if (isQQBotEvent(e)) {
    if (await isMaster(e)) return true
    await e.reply("该抽卡归档指令仅限主人使用")
    return false
  }
  return true
}

function pendingKey(e) {
  return JSON.stringify([String(e.self_id || e.bot?.uin || globalThis.Bot?.uin || ''), String(e.user_id),
    e.isPrivate ? 'private' : 'group', String(e.group_id || ''), String(e.guild_id || ''), String(e.channel_id || '')])
}

function hasFile(e) {
  return Boolean(e.file || (Array.isArray(e.message) && e.message.some(m => m?.type === 'file')))
}

function setPending(e, data) {
  for (const [key, item] of pending) if (item.expiresAt <= Date.now()) pending.delete(key)
  pending.set(pendingKey(e), { ...data, expiresAt: Date.now() + CONFIRM_TTL })
}

function getPending(e) {
  const key = pendingKey(e)
  const p = pending.get(key)
  if (!p) return null
  if (p.expiresAt <= Date.now()) {
    pending.delete(key)
    return null
  }
  return p
}

function clearPending(e) {
  pending.delete(pendingKey(e))
}

function errorReply() {
  return '请检查文件是否可读；账号授权异常时请重新扫码绑定后重试'
}

function listAuthorizedTargets(userId, { game = "", uid = "" } = {}) {
  const entries = listBoundEntries(userId)
  const authorized = []
  const rejected = []
  for (const item of entries) {
    if (uid && String(item.uid) !== String(uid)) continue
    const games = game ? [game] : Object.keys(GAME_INFO)
    const before = authorized.length
    let rejection
    for (const entryGame of games) {
      if (!entryGame || !GAME_INFO[entryGame]) {
        rejection = { uid: item.uid, game: entryGame, reason: "无法判断游戏，请注明原神/星铁" }
        continue
      }
      const auth = authorizeUserUid({ userId, uid: item.uid, game: entryGame })
      if (!auth.ok) {
        rejection = { uid: item.uid, game: entryGame, reason: auth.reason }
        continue
      }
      authorized.push({ uid: item.uid, game: entryGame, entry: item.entry, auth })
    }
    if (authorized.length === before && rejection) rejected.push(rejection)
  }
  return { authorized, rejected }
}

export async function ensureAuthorizedTargets(userId, { game = '', uid = '' } = {}) {
  return withKeyLock(`user:${userId}`, async () => {
    const cache = new Map()
    const failures = new Map()
    const entries = listBoundEntries(userId).filter(item => !uid || String(item.uid) === uid)
    for (const item of entries) {
      // 已有任何游戏授权时不探测其他游戏，避免日常操作重复请求。
      const games = game ? [game] : Object.keys(GAME_INFO)
      if (games.some(g => authorizeUserUid({ userId, uid: item.uid, game: g }).ok)) continue
      for (const g of games) {
        const result = await verifyLiveEntry(userId, item.uid, g, item.entry, cache)
        if (!result.ok) { failures.set(String(item.uid), result.msg); continue }
        const current = listBoundEntries(userId).find(t => String(t.uid) === String(item.uid))
        if (!current || String(current.entry.stuid) !== String(item.entry.stuid) || credentialFingerprint(current.entry) !== credentialFingerprint(item.entry)) {
          failures.set(String(item.uid), '绑定已变化，请重新打开管理菜单')
          break
        }
        try {
          await upsertTrust({ userId, ltuid: String(current.entry.stuid), uidsByGame: { [g]: [String(item.uid)] },
            credentialFp: credentialFingerprint(current.entry), method: 'live', lastResult: 'ok' })
        } catch {
          failures.set(String(item.uid), '账号授权保存失败，请稍后重试')
        }
      }
    }
    const targets = listAuthorizedTargets(userId, { game, uid })
    for (const item of targets.rejected) if (failures.has(String(item.uid))) item.reason = failures.get(String(item.uid))
    return targets
  })
}

function authReasonText(reason) {
  switch (reason) {
    case "not_bound": return "该角色尚未绑定，请先扫码绑定账号"
    case "unverified": return "账号授权尚未确认或凭据已变化，请重新扫码绑定后重试"
    case "uid_not_in_trust": return "账号授权未包含该角色，请重新扫码绑定后重试"
    case "invalid_uid": return "UID 无效"
    default: return String(reason || "无权限")
  }
}

function displayTime(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return ''
  return new Date(value).toLocaleString('zh-CN', { hour12: false })
}

function poolLabel(game, pool) {
  const names = game === 'sr' ? {
    1: '常驻跃迁', 2: '新手跃迁', 11: '角色活动跃迁', 12: '光锥活动跃迁',
    21: '角色联动跃迁', 22: '光锥联动跃迁',
  } : {
    100: '新手祈愿', 200: '常驻祈愿', 301: '角色活动祈愿', 400: '角色活动祈愿',
    302: '武器活动祈愿', 500: '集录祈愿', 1000: '常驻颂愿', 2000: '活动颂愿',
  }
  return Object.hasOwn(names, pool) ? names[pool] : `其他卡池（${pool}）`
}

function healthView(rep) {
  const count = n => Number.isInteger(n) && n >= 0 ? n.toLocaleString('zh-CN') : '无法统计'
  // 未授权的角色只展示本人本地信息，不把跨身份报告带进模板。
  const pools = rep.localOnly ? [] : Object.entries(rep.pools || {})
  const earliest = pools.map(([, p]) => p.oldest).filter(Boolean).sort()[0]
  const latest = pools.map(([, p]) => p.newest).filter(Boolean).sort().at(-1)
  const fetched = rep.localOnly ? [] : Object.values(rep.lastFetchByPool || {})
    .filter(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))
  const notices = []
  if (rep.invalid?.length) notices.push('部分记录无法读取或存在重复，请保留原文件并检查')
  if (rep.localOnly) notices.push(authReasonText(rep.reason))
  else if (!rep.health && !rep.invalid?.length) notices.push('部分记录无法核对，暂不能计算可补回数量')
  if (!rep.localOnly && rep.health?.conflicts) notices.push(`有 ${count(rep.health.conflicts)} 条记录内容不一致，需核对来源`)
  if (!rep.localOnly && rep.health?.weak) notices.push(`有 ${count(rep.health.weak)} 条记录缺少官方编号，去重结果需留意`)
  const recoverable = !rep.localOnly && rep.health ? count(rep.health.recoverable) : ''
  const unarchived = !rep.localOnly && rep.health?.unarchived > 0 ? count(rep.health.unarchived) : ''
  return {
    gameLabel: rep.game === 'sr' ? '崩坏：星穹铁道' : '原神', uid: String(rep.uid),
    currentCount: count(rep.currentCount), archiveCount: rep.localOnly ? '' : count(rep.archiveCount),
    recoverable, unarchived, notice: notices.join('；'),
    status: rep.localOnly ? '待确认账号授权' : notices.length ? '需要检查' : unarchived ? '有记录待归档' : recoverable !== '0' && recoverable ? '有历史记录可补入本地' : rep.unionCount > 0 ? '当前记录已归档' : '暂无已保存记录',
    attention: notices.length > 0,
    range: earliest && latest ? `${earliest.slice(0, 10)} 至 ${latest.slice(0, 10)}` : '',
    lastUpdated: fetched.length ? displayTime(fetched.at(-1)) : '',
    pools: pools.map(([pool, p]) => ({ name: poolLabel(rep.game, pool), currentCount: count(p.currentCount), archiveCount: count(p.archiveCount),
      gaps: (p.gaps || []).map(({ from, to }) => ({ from: String(from).slice(0, 10), to: String(to).slice(0, 10) })),
    })),
  }
}

function healthLines(view) {
  const lines = [`${view.gameLabel} · UID ${view.uid}`, `全部卡池：当前记录 ${view.currentCount}${view.archiveCount ? ` / 已归档 ${view.archiveCount}` : ''}`]
  if (view.recoverable && view.recoverable !== '0') lines.push(`可向本地补入 ${view.recoverable} 条历史记录`)
  if (view.unarchived) lines.push(`待归档 ${view.unarchived} 条`)
  if (view.notice) lines.push(view.notice)
  if (view.pools.length) {
    lines.push('卡池：当前 / 已归档')
    for (const p of view.pools) {
      lines.push(`${p.name}：${p.currentCount} / ${p.archiveCount}`)
      if (p.gaps.length) lines.push(`完整性未核实：${p.gaps.map(g => `${g.from} ~ ${g.to}`).join('；')}`)
    }
  }
  if (view.range) lines.push(`记录范围 ${view.range}`)
  if (view.lastUpdated) lines.push(`最近更新 ${view.lastUpdated}`)
  return lines
}

/** 只读盘点 */
export async function gachaArchiveAudit(e, { render } = {}) {
  if (!(await checkPrivileged(e))) return true
  const { game, uid } = parseTokens(cmdArgs(e, '抽卡记录管理'))
  let reports
  try {
    reports = auditForUser(e.user_id, { games: game ? [game] : ["gs", "sr"], uidFilter: uid, gameFilter: game })
  } catch {
    await e.reply('盘点失败，请检查归档和本地文件是否可读')
    return true
  }
  if (!reports.length) {
    await e.reply('暂无已保存的抽卡记录')
    return true
  }
  for (const rep of reports) {
    const view = healthView(rep)
    const pages = Math.max(1, Math.ceil(view.pools.length / 12))
    for (let page = 0; page < pages; page++) {
      const data = { ...view, pools: view.pools.slice(page * 12, (page + 1) * 12), pageLabel: pages > 1 ? `${page + 1} / ${pages}` : '' }
      let image
      try {
        if (typeof render === 'function') image = await render('gacha', 'manage', data, 'png')
      } catch { /* 渲染异常只回退短文字，不回显含路径的异常原文。 */ }
      if (image) await e.reply(image)
      else await e.reply([...healthLines(data), '仅统计已保存记录，不代表全部历史'].join('\n'))
    }
  }
  return true
}

function setSession(e, data) {
  for (const [key, item] of sessions) if (item.expiresAt <= Date.now()) sessions.delete(key)
  sessions.set(pendingKey(e), { ...data, expiresAt: Date.now() + CONFIRM_TTL })
}

function getSession(e) {
  const session = sessions.get(pendingKey(e))
  if (session?.expiresAt > Date.now()) return session
  sessions.delete(pendingKey(e))
  return null
}

const MENU = '【抽卡记录管理】\n1. 导入文件\n2. 导出文件\n回复序号选择，回复「取消」退出（5 分钟内有效）'

export async function gachaArchiveManage(e, options = {}) {
  return withKeyLock(`gachaManage:${pendingKey(e)}`, () => manage(e, options))
}

async function manage(e, options) {
  if (!(await checkPrivileged(e))) return true
  clearPending(e)
  sessions.delete(pendingKey(e))
  const args = cmdArgs(e, '抽卡记录管理')
  const match = /^(导入文件|导出文件)(?:\s+([\s\S]*))?$/.exec(args)
  const filters = match ? match[2] || '' : args
  if (match) return runAction(e, match[1], filters)
  if (args && (/同步历史/.test(args) || (!parseTokens(args).game && !parseTokens(args).uid))) {
    await e.reply('未识别的管理操作，请发送 #抽卡记录管理')
    return true
  }
  await gachaArchiveAudit(e, options)
  setSession(e, { mode: 'menu', filters })
  try { await e.reply(MENU) } catch (err) { sessions.delete(pendingKey(e)); throw err }
  return true
}

async function runAction(e, action, args = '') {
  clearPending(e)
  sessions.delete(pendingKey(e))
  const ev = { ...e, msg: args }
  if (action === '导出文件') return gachaArchiveExport(ev)
  if (hasFile(e) || /https?:\/\//i.test(args)) return gachaArchiveImport(ev)
  setSession(e, { mode: 'import', filters: args })
  try { await e.reply('请发送抽卡记录文件或文件直链，回复「取消」放弃（5 分钟内有效）') }
  catch (err) { sessions.delete(pendingKey(e)); throw err }
  return true
}

export async function gachaArchiveContext(e) {
  return withKeyLock(`gachaManage:${pendingKey(e)}`, () => consumeContext(e))
}

async function consumeContext(e) {
  const session = getSession(e)
  if (!session) return false
  const text = String(e.msg || '').trim()
  if (session.mode === 'menu') {
    const action = { 1: '导入文件', 2: '导出文件' }[text]
    if (!action) return false
    if (!(await checkPrivileged(e))) return true
    return runAction(e, action, session.filters)
  }
  if (session.mode === 'export') {
    if (!/^\d{1,3}$/.test(text)) return false
    const target = session.targets[Number(text) - 1]
    if (!target) { await e.reply('请选择列表中的角色序号'); return true }
    sessions.delete(pendingKey(e))
    return sendExport(e, { ...target, format: session.format })
  }
  if (session.mode === 'import') {
    if (!hasFile(e) && !/^https?:\/\/\S+$/i.test(text)) return false
    sessions.delete(pendingKey(e))
    return gachaArchiveImport({ ...e, msg: `${session.filters} ${text}` })
  }
  return false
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
  if (!url) throw new Error("没找到文件或直链")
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
  const games = new Set(listAuthorizedTargets(userId).authorized.map(t => t.game))
  return games.size === 1 ? [...games][0] : ""
}

/** 导入：解析 → 预览 → 确认 → 并集写入 archive（不改本地 user 目录） */
export async function gachaArchiveImport(e) {
  if (!(await checkPrivileged(e))) return true
  clearPending(e)
  const args = String(e.msg || '')
  const { game, uid } = parseTokens(args)
  try {
    const { buffer, name } = await fetchImportBuffer(e)
    const parsed = parseImportFile(buffer, name, {
      gameHint: game || autoGameHintForUser(e.user_id),
    })
    const sectionUids = new Set(parsed.sections.map(s => s.uid).filter(Boolean).map(String))
    const { authorized, rejected } = await ensureAuthorizedTargets(e.user_id, {
      game, uid: uid || (sectionUids.size === 1 ? [...sectionUids][0] : ''),
    })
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
        skipped.push(`UID ${targetUid}（${GAME_INFO[targetGame]?.label || targetGame}）：当前身份未获该角色授权`)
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
      if (!targets.has(key)) targets.set(key, { game: target.game, uid: target.uid, recordsByPool: {}, warnings: [] })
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
          reasons.push(`UID ${r.uid}：${authReasonText(r.reason)}`)
        }
      }
      await e.reply(`没有可导入的目标 UID。\n${reasons.join("\n") || "请先扫码绑定该角色所属账号"}`)
      return true
    }
    const lines = [`【导入文件】格式：${parsed.format}`, "确认后将按 id 并集并入归档（只增不减，不改本地抽卡文件）。"]
    for (const t of targets.values()) {
      const total = Object.values(t.recordsByPool).reduce((n, l) => n + l.length, 0)
      const poolText = Object.entries(t.recordsByPool)
        .filter(([, l]) => l.length).map(([p, l]) => `${poolLabel(t.game, p)} ${l.length} 条`).join('、')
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
          if (!authorizeUserUid({ userId: ev.user_id, game: t.game, uid: t.uid }).ok) {
            out.push(`UID ${t.uid} 已跳过：账号授权已变化`)
            continue
          }
          try {
            const res = await importIntoArchive({
              game: t.game, uid: t.uid, recordsByPool: t.recordsByPool, userId: ev.user_id,
            })
            const added = res.totalAfter - res.totalBefore
            out.push(`${GAME_INFO[t.game]?.label || t.game} UID ${t.uid}：归档 ${res.totalBefore} → ${res.totalAfter}（新增${Math.max(0, added)}条）`)
          } catch { out.push(`UID ${t.uid} 导入失败：${errorReply()}`) }
        }
        await ev.reply(`导入结果：\n${out.join("\n")}\n下次本人更新抽卡记录时，会自动补回已导入的历史。`)
      },
    })
    await e.reply(lines.join("\n"))
  } catch (err) {
    clearPending(e)
    await e.reply(`导入失败：${errorReply(err)}\n表格无法判断游戏时，请使用 #抽卡记录管理 导入文件 原神（或星铁）后重新发送文件。\n支持格式：${SUPPORTED_FORMATS.join("、")}`)
  }
  return true
}

/** 导出：从 archive 读取全历史，输出所选格式附件 */
export async function gachaArchiveExport(e) {
  if (!(await checkPrivileged(e))) return true
  const args = String(e.msg || '')
  let { game, format, uid } = parseTokens(args)
  format = format || "v4"
  const formatGame = ['v2', 'v3'].includes(format) ? 'gs' : format === 'srgf' ? 'sr' : ''
  if (game && formatGame && game !== formatGame) {
    await e.reply('所选游戏与导出格式不匹配')
    return true
  }
  game = game || formatGame
  const { authorized, rejected } = await ensureAuthorizedTargets(e.user_id, { game, uid })
  const targets = [...new Map(authorized.map(t => [`${t.game}:${t.uid}`, { game: t.game, uid: t.uid }])).values()]
  if (!targets.length) {
    await e.reply(`没有可导出的已授权角色。\n${rejected.slice(0, 5).map(t => `UID ${t.uid}：${authReasonText(t.reason)}`).join('\n') || '请先扫码绑定账号'}`)
    return true
  }
  if (targets.length > 1) {
    setSession(e, { mode: 'export', targets, format })
    try {
      await e.reply(`请选择导出角色（${format}）：\n${targets.map((t, i) => `${i + 1}. ${GAME_INFO[t.game].label} UID ${t.uid}`).join('\n')}\n回复序号选择，「取消」放弃（5 分钟内有效）`)
    } catch (err) { sessions.delete(pendingKey(e)); throw err }
    return true
  }
  return sendExport(e, { ...targets[0], format })
}

async function sendExport(e, { game, uid, format }) {
  if (!(await checkPrivileged(e))) return true
  await withKeyLock(`user:${e.user_id}`, async () => {
    if (!authorizeUserUid({ userId: e.user_id, game, uid }).ok) {
      await e.reply('账号授权已变化，未导出；请重新打开 #抽卡记录管理')
      return
    }
    let dir
    try {
      const data = exportArchive({ game, uid, format })
      if (!e.friend?.sendFile) {
        await e.reply('当前适配器不能发送文件，未生成导出副本')
        return
      }
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoyao-gacha-export-'))
      const filePath = path.join(dir, path.basename(data.filename))
      const temp = filePath + '.tmp'
      fs.writeFileSync(temp, data.buffer)
      if (!fs.readFileSync(temp).equals(data.buffer)) throw new Error('导出校验失败')
      fs.renameSync(temp, filePath)
      await e.friend.sendFile(filePath)
      await e.reply(`${GAME_INFO[game].label} UID ${uid} 导出完成（${format}）：${data.filename}`)
    } catch {
      await e.reply('导出或发送失败，请稍后从 #抽卡记录管理 重试')
    } finally {
      if (dir) {
        try {
          for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name))
          fs.rmdirSync(dir)
        } catch { globalThis.Bot?.logger?.warn?.('[抽卡归档] 导出临时文件清理失败') }
      }
    }
  })
  return true
}

/** 校验单条 yaml 凭据：exchange aid==stuid + userGameInfo 含 uid */
async function verifyLiveEntry(userId, uid, game, entry, cache = new Map()) {
  if (!entry?.stoken || !entry?.stuid) return { ok: false, kind: "inconclusive", msg: "yaml 缺少 stoken/stuid" }
  const e2 = { user_id: userId, uid: String(uid), isPrivate: true }
  try {
    const accountKey = `${entry.stuid}:${credentialFingerprint(entry)}`
    if (!cache.has(accountKey)) cache.set(accountKey, new miHoYoApi(e2).getData("exchange", { token: entry.stoken, mid: entry.mid }))
    const ex = await cache.get(accountKey)
    if (!ex || ex.retcode !== 0) {
      return {
        ok: false,
        kind: ex?.retcode === -100 ? "expired" : "inconclusive",
        msg: ex?.retcode === -100 ? '登录态失效，请重新扫码绑定' : '暂时无法确认账号授权，请稍后重试或重新扫码绑定',
      }
    }
    const aid = ex?.data?.user_info?.aid ?? ex?.data?.user_info?.account_id ?? ex?.data?.aid
    if (String(aid ?? "") !== String(entry.stuid ?? "")) {
      return { ok: false, kind: "inconclusive", msg: "账号与当前绑定不一致，请重新扫码绑定" }
    }
    const cookieToken = ex?.data?.token?.token || ex?.data?.cookie_token || ""
    const cookie = `ltoken=${entry.ltoken || ""};ltuid=${entry.stuid};cookie_token=${cookieToken};account_id=${entry.stuid};`
    e2.cookie = cookie
    const api2 = new miHoYoApi(e2)
    api2.cookie = cookie
    const boardKey = game === "sr" ? "honkaisr" : "genShin"
    const board = mysTool.boards?.[boardKey]
    if (!board) return { ok: false, kind: "inconclusive", msg: "未找到游戏板块配置" }
    const roleKey = `${accountKey}:${game}`
    if (!cache.has(roleKey)) cache.set(roleKey, api2.getData("userGameInfo", { name: board.name }))
    const res = await cache.get(roleKey)
    if (!res || res.retcode !== 0) {
      return {
        ok: false,
        kind: res?.retcode === -100 ? "expired" : "inconclusive",
        msg: res?.retcode === -100 ? '登录态失效，请重新扫码绑定' : '角色授权暂时无法确认，请稍后重试或重新扫码绑定',
      }
    }
    const list = Array.isArray(res?.data?.list) ? res.data.list : []
    if (!list.some((x) => String(x.game_uid) === String(uid))) {
      return { ok: false, kind: "inconclusive", msg: "官方角色列表不包含该 UID，请核对角色或重新扫码绑定" }
    }
    return { ok: true, kind: "ok", msg: "通过" }
  } catch {
    return { ok: false, kind: 'inconclusive', msg: '暂时无法确认账号授权，请稍后重试或重新扫码绑定' }
  }
}

/** 确认/取消：只有本用户有 pending 时才消费，否则返回 false 交回其它插件 */
export async function gachaArchiveConfirm(e) {
  return withKeyLock(`gachaManage:${pendingKey(e)}`, () => confirmOperation(e))
}

async function confirmOperation(e) {
  const p = getPending(e)
  const text = String(e.msg || "").trim()
  if (!p) {
    if (text !== '取消' || !getSession(e)) return false
    sessions.delete(pendingKey(e))
    await e.reply('已取消')
    return true
  }
  if (!/^(确认|确定|取消)$/.test(text)) return false
  clearPending(e)
  sessions.delete(pendingKey(e))
  if (text === "取消") {
    await e.reply("已取消")
    return true
  }
  if (!(await checkPrivileged(e))) return true
  try {
    await withKeyLock(`user:${e.user_id}`, () => p.run(e))
  } catch (err) {
    await e.reply(`操作失败：${errorReply(err)}`)
  }
  return true
}

export { absorbLocalIntoArchive, noteGachaSuccess }
