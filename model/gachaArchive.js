/**
 * 抽卡记录归档（按 UID 归口的 canonical 存储）
 *
 * 约定见 docs/抽卡记录归档与归属方案.md：
 * - archive 存 `data/gachaArchive/<game>/<uid>/<pool>.json`
 * - 本地目录 `data/gachaJson/<user_id>/<uid>/`（gs）与 `data/srJson/...`（sr）兼容 genshin 读取
 * - 本人主动更新前补齐本机历史；小助手兼容调用可写回当前身份，不做自动快照或定时拉取
 * - 模块 import 阶段无 IO 副作用；路径/锁都只在调用时处理
 */

import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import YAML from "yaml"
import { analyseGachaHistory, appendCoverage, normalizeCoverage } from './gachaHistory.js'
import { withKeyLock } from "../components/asyncLock.js"
import {
  normalizeStoredRecord,
  recordFingerprint,
  recordRichness,
  sortRecordsDesc,
  validateRecordList,
  isValidUidString,
} from "./gachaFormats/common.js"
import {
  buildUigfV4,
  buildLegacyUigf,
  buildSrgf,
  buildNative,
  buildTable,
} from "./gachaFormats/exporters.js"

export const GAME_INFO = {
  gs: { key: "gs", label: "原神", localDir: "gachaJson", archiveDir: "gs" },
  sr: { key: "sr", label: "星铁", localDir: "srJson", archiveDir: "sr" },
}

export const ARCHIVE_DIR = "gachaArchive"

function resolveRoot(rootDir) {
  return path.resolve(rootDir || path.join(process.cwd(), "data"))
}

function resolveYamlDir(yamlDir) {
  return path.resolve(yamlDir || path.join(process.cwd(), "plugins/xiaoyao-cvs-plugin/data/yaml"))
}

function assertGame(game) {
  if (!GAME_INFO[game]) throw new Error(`未知游戏归档：${game}`)
  return GAME_INFO[game]
}

function assertUid(uid) {
  const s = String(uid ?? "").trim()
  if (!isValidUidString(s)) throw new Error(`非法 UID：${uid}`)
  return s
}

function assertUserId(userId) {
  const s = String(userId ?? "").trim()
  if (!s || /[\\/]|\.\./.test(s)) throw new Error("非法 user_id")
  return s
}

export function archiveRoot(rootDir) {
  return path.join(resolveRoot(rootDir), ARCHIVE_DIR)
}

export function archiveGameDir(game, uid, opts = {}) {
  const info = assertGame(game)
  return path.join(archiveRoot(opts.rootDir), info.archiveDir, assertUid(uid))
}

export function localRoot(game, opts = {}) {
  const info = assertGame(game)
  return path.join(resolveRoot(opts.rootDir), info.localDir)
}

export function localUidDir(game, userId, uid, opts = {}) {
  const info = assertGame(game)
  return path.join(resolveRoot(opts.rootDir), info.localDir, assertUserId(userId), assertUid(uid))
}

export function trustFilePath(opts = {}) {
  return path.join(archiveRoot(opts.rootDir), "trust.json")
}

function listNumericPoolFiles(dir) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && /^\d+\.json$/.test(d.name))
    .map((d) => ({ pool: d.name.replace(/\.json$/, ""), file: path.join(dir, d.name) }))
    .sort((a, b) => Number(a.pool) - Number(b.pool) || a.pool.localeCompare(b.pool))
}

/**
 * 读某个目录下的数字池 JSON
 * strict=true：任何数字池文件解析失败或记录非法都抛错（写路径/归档路径用）
 * strict=false：跳过坏文件并记录 invalid（盘点/其他别名目录用）
 */
export function readPoolDir(dir, { game, uid, strict = true } = {}) {
  const out = { dir, exists: fs.existsSync(dir), pools: {}, invalid: [], summaries: 0, correctedPools: [] }
  if (!out.exists) return out
  for (const { pool, file } of listNumericPoolFiles(dir)) {
    try {
      const raw = fs.readFileSync(file, "utf8")
      if (!raw.trim()) throw new Error("文件为空")
      const data = JSON.parse(raw)
      // genshin 的汇总导出与卡池同目录。不能仅凭数字文件名排除未来的新池。
      if (pool === String(uid) && data?.info && typeof data.info === 'object' &&
          !Array.isArray(data.info) && Array.isArray(data.list) && String(data.info.uid ?? uid) === String(uid)) {
        out.summaries++
        continue
      }
      if (!Array.isArray(data)) throw new Error("内容不是记录数组")
      // 第三方插件生成的占位记录（如 xhh 的 xhh_ph）不是真实抽卡，不进归档
      const realData = data.filter((r) => !(r && typeof r === "object" && (r.xhh_ph || r._xhhPlaceholder)))
      if (realData.some(r => r?.uid && String(r.uid) !== String(uid))) throw new Error('记录角色不匹配')
      const records = realData.map((r) => normalizeStoredRecord(r, { game, uid, pool }))
      validateRecordList(records, `池 ${pool}`)
      out.pools[pool] = records
      if (records.some((record, i) => record.item_type !== String(realData[i].item_type ?? ''))) out.correctedPools.push(pool)
    } catch (err) {
      const duplicate = err?.code === 'DUPLICATE_GACHA_ID'
      const reason = duplicate ? '存在重复 ID' : err instanceof SyntaxError ? 'JSON 格式错误' : '无法读取或记录格式不合法'
      const errInfo = { pool, file, reason, kind: duplicate ? 'duplicate' : 'invalid' }
      if (strict) {
        const e = new Error(`读取 ${path.basename(file)} 失败：${errInfo.reason}`)
        e.pool = pool
        e.file = file
        throw e
      }
      out.invalid.push(errInfo)
    }
  }
  return out
}

export function atomicWriteJson(file, data) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  try {
    const text = JSON.stringify(data, null, "\t") + "\n"
    fs.writeFileSync(tmp, text, "utf8")
    // 回读校验后再替换，避免写坏半截 JSON
    JSON.parse(fs.readFileSync(tmp, "utf8"))
    fs.renameSync(tmp, file)
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch { }
    throw err
  }
}

export function mergeByIdLists(...lists) {
  const byId = new Map()
  for (const list of lists) {
    for (const record of list || []) {
      const id = String(record?.id ?? "").trim()
      if (!id) throw new Error("记录缺少 id")
      const prev = byId.get(id)
      if (!prev || recordRichness(record) > recordRichness(prev)) byId.set(id, record)
    }
  }
  return sortRecordsDesc([...byId.values()])
}

function isWeakRecord(rec) {
  return rec._syntheticId === true || rec.xhh_src === 'mini'
}

function hasFieldConflict(a, b) {
  if (a.id !== b.id) return false
  const differs = key => a[key] && b[key] && a[key] !== b[key]
  return ['time', 'item_id', 'rank_type'].some(differs) ||
    (a.lang === b.lang && ['name', 'item_type'].some(differs))
}

// 先为精确 ID 留位，再让未匹配的两批记录按指纹一对一配对。新加入的行绝不能抵消同批的下一行。
function matchPoolRecords(existing, incoming) {
  const previous = new Map(existing.map(r => [String(r.id), r]))
  const matches = new Map()
  for (const rec of incoming) {
    const id = String(rec.id)
    const prev = previous.get(id)
    if (!prev) continue
    if ((isWeakRecord(prev) || isWeakRecord(rec)) && recordFingerprint(prev) !== recordFingerprint(rec)) {
      throw new Error('临时 ID 对应不同记录，请核对来源')
    }
    matches.set(rec, prev)
    previous.delete(id)
  }
  if (!previous.size || (!existing.some(isWeakRecord) && !incoming.some(isWeakRecord))) return matches
  const index = new Map()
  for (const rec of previous.values()) {
    const fp = recordFingerprint(rec)
    if (!index.has(fp)) index.set(fp, { weak: [], official: [] })
    const bucket = index.get(fp)
    if (isWeakRecord(rec)) bucket.weak.push(rec)
    else bucket.official.push(rec)
  }
  // 官方 ID 不同的两条不能互相匹配，优先给新官方记录分配旧的临时记录。
  for (const weak of [false, true]) {
    for (const rec of incoming) {
      if (matches.has(rec) || isWeakRecord(rec) !== weak) continue
      const bucket = index.get(recordFingerprint(rec))
      const prev = bucket?.weak.pop() || (weak && bucket?.official.pop())
      if (prev) matches.set(rec, prev)
    }
  }
  return matches
}

export function mergeImportedRecords(existing = [], incoming = [], stats) {
  const matches = matchPoolRecords(existing, incoming)
  const result = new Map(existing.map(r => [String(r.id), r]))
  for (const rec of incoming) {
    const prev = matches.get(rec)
    if (prev) {
      if (stats && hasFieldConflict(prev, rec)) stats.conflicts++
      const sameQuality = isWeakRecord(prev) === isWeakRecord(rec)
      if (sameQuality ? recordRichness(prev) >= recordRichness(rec) : isWeakRecord(rec)) continue
      result.delete(String(prev.id))
    }
    result.set(String(rec.id), rec)
  }
  const merged = sortRecordsDesc([...result.values()])
  validateRecordList(merged, "合并结果")
  return merged
}

function manifestPath(game, uid, opts = {}) {
  return path.join(archiveGameDir(game, uid, opts), "manifest.json")
}

function readManifest(game, uid, opts = {}) {
  const file = manifestPath(game, uid, opts)
  try {
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

export function readGachaCoverage(target) {
  if (!authorizeUserUid(target).ok) return {}
  const raw = readManifest(target.game, target.uid, target)?.fetchCoverageByPool || {}
  return Object.fromEntries(Object.entries(raw).map(([pool, ranges]) => [pool, normalizeCoverage(ranges)]))
}

function countRecords(pools) {
  return Object.values(pools).reduce((n, list) => n + list.length, 0)
}

function updateManifest(game, uid, pools, opts, operation) {
  const prev = readManifest(game, uid, opts) || {}
  const poolInfo = {}
  for (const [pool, list] of Object.entries(pools || {})) {
    if (!Array.isArray(list)) continue
    const times = list.map((r) => String(r.time || "")).filter(Boolean).sort()
    poolInfo[pool] = {
      count: list.length,
      newestTime: times.length ? times[times.length - 1] : "",
      oldestTime: times.length ? times[0] : "",
    }
  }
  const prevSources = Array.isArray(prev.sources) ? prev.sources.map(String) : []
  const allSources = [...new Set([...prevSources, ...operation.sources.map(String).filter(Boolean)])]
  const updatedAt = new Date().toISOString()
  const history = Array.isArray(prev.history) ? prev.history.slice(-19) : []
  history.push({ at: updatedAt, action: operation.action, before: operation.before, after: countRecords(pools) })
  const lastFetchByPool = { ...prev.lastFetchByPool }
  const fetchCoverageByPool = { ...prev.fetchCoverageByPool }
  for (const [pool, at] of Object.entries(operation.fetchedPools || {})) {
    if (/^\d+$/.test(pool) && pool !== uid && Number.isFinite(Date.parse(at))) {
      lastFetchByPool[pool] = at
      fetchCoverageByPool[pool] = appendCoverage(fetchCoverageByPool[pool], operation.coverageByPool?.[pool], pools[pool] || [])
    }
  }
  const manifest = {
    version: 1,
    game,
    uid: String(uid),
    updatedAt,
    history,
    lastFetchByPool,
    fetchCoverageByPool,
    pools: poolInfo,
    sources: allSources,
  }
  atomicWriteJson(manifestPath(game, uid, opts), manifest)
  return manifest
}

/**
 * 读 archive 里的所有池（写路径严格：损坏/非法直接抛错，绝不当空库）
 */
export function readArchive(game, uid, opts = {}) {
  return readPoolDir(archiveGameDir(game, uid, opts), { game, uid, strict: true })
}

function listAliasUserDirs(game, uid, opts = {}) {
  const root = localRoot(game, opts)
  if (!fs.existsSync(root)) return []
  const out = []
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue
    const uidDir = path.join(root, d.name, assertUid(uid))
    if (fs.existsSync(uidDir)) out.push({ userId: d.name, dir: uidDir })
  }
  return out
}

function writeArchivePools(game, uid, mergedPools, previousPools, opts, operation) {
  const changedPools = []
  for (const [pool, list] of Object.entries(mergedPools)) {
    if (!/^\d+$/.test(pool) || pool === uid) throw new Error('卡池编号无效或与汇总文件重名')
    const prevText = JSON.stringify(previousPools?.[pool] || [])
    const nextText = JSON.stringify(list)
    if (prevText === nextText && !operation.correctedPools?.includes(pool)) continue
    const prevCount = previousPools?.[pool]?.length || 0
    if (list.length < prevCount) {
      throw new Error(`池 ${pool} 合并后条数减少（${prevCount}→${list.length}），拒绝写入`)
    }
    changedPools.push(pool)
  }
  for (const pool of changedPools) {
    atomicWriteJson(path.join(archiveGameDir(game, uid, opts), `${pool}.json`), mergedPools[pool])
  }
  // 同步也必须等当前副本写回完成，才能记为完成的操作。
  if (operation.outDir) {
    for (const [pool, list] of Object.entries(mergedPools)) {
      atomicWriteJson(path.join(operation.outDir, `${pool}.json`), list)
    }
  }
  updateManifest(game, uid, mergedPools, opts, { ...operation, before: countRecords(previousPools) })
  return changedPools
}

/**
 * 吸收当前发送者目录的新记录进 archive（#更新抽卡记录 后调用）：
 * 只写 archive，不改本地目录、不写其他别名目录。
 */
export async function absorbLocalIntoArchive({ game, uid, userId, rootDir, yamlDir, fetchedPools = {}, coverageByPool = {} } = {}) {
  const g = assertGame(game)
  const U = assertUid(uid)
  const user = assertUserId(userId)
  const opts = { rootDir, yamlDir }
  return withKeyLock(`gachaArchive:${g.key}:${U}`, async () => {
    const local = readPoolDir(localUidDir(g.key, user, U, opts), { game: g.key, uid: U, strict: true })
    if (!countRecords(local.pools) && !Object.keys(fetchedPools).length) {
      return { game: g.key, uid: U, changed: false, message: "本地暂无可吸收的抽卡记录", pools: {} }
    }
    const archive = readArchive(g.key, U, opts)
    const merged = { ...archive.pools }
    const stats = {}
    const summary = { conflicts: 0 }
    for (const [pool, list] of Object.entries(local.pools)) {
      const before = archive.pools[pool] || []
      const after = mergeImportedRecords(before, list, summary)
      validateRecordList(after, `池 ${pool}`)
      if (after.length < before.length) throw new Error(`池 ${pool} 合并后条数减少，拒绝写入`)
      merged[pool] = after
      stats[pool] = { before: before.length, after: after.length, added: after.length - before.length }
    }
    const changedPools = writeArchivePools(g.key, U, merged, archive.pools, opts, {
      action: 'update', sources: [user], fetchedPools, coverageByPool, correctedPools: archive.correctedPools,
    })
    return {
      game: g.key, uid: U, changed: changedPools.length > 0, changedPools, pools: stats,
      conflicts: summary.conflicts,
      totalBefore: countRecords(archive.pools), totalAfter: countRecords(merged),
    }
  })
}

function collectLocalHistory(game, uid, user, opts) {
  const aliases = listAliasUserDirs(game, uid, opts)
  const aliasReports = []
  const allSourcePools = []
  const allSources = new Set([user])
  for (const alias of aliases) {
    allSources.add(alias.userId)
    const read = readPoolDir(alias.dir, { game, uid, strict: alias.userId === user })
    allSourcePools.push(read.pools)
    if (read.invalid.length) {
      aliasReports.push({
        userId: alias.userId,
        invalid: read.invalid.map((x) => `${x.pool}.json: ${x.reason}`),
      })
    }
  }
  const archive = readArchive(game, uid, opts)
  const merged = { ...archive.pools }
  const allPoolNames = new Set([
    ...Object.keys(archive.pools),
    ...allSourcePools.flatMap((p) => Object.keys(p)),
  ])
  for (const pool of allPoolNames) {
    const lists = [archive.pools[pool] || []]
    for (const src of allSourcePools) if (src[pool]) lists.push(src[pool])
    let mergedList = lists[0] || []
    for (const list of lists.slice(1)) mergedList = mergeImportedRecords(mergedList, list)
    validateRecordList(mergedList, `池 ${pool}`)
    merged[pool] = mergedList
  }
  return { aliases, aliasReports, allSources, archive, merged }
}

/** 本人更新前恢复已有历史；只写有差异的本人池文件，不伪造拉取或归档成功。调用方持有账号锁。 */
export async function prepareGachaUpdate({ game, uid, userId, rootDir, yamlDir } = {}) {
  const g = assertGame(game)
  const U = assertUid(uid)
  const user = assertUserId(userId)
  const opts = { rootDir, yamlDir }
  return withKeyLock(`gachaArchive:${g.key}:${U}`, async () => {
    const auth = authorizeUserUid({ ...opts, game: g.key, uid: U, userId: user })
    if (!auth.ok) return { ok: false, reason: auth.reason }
    const { merged, aliasReports } = collectLocalHistory(g.key, U, user, opts)
    const dir = localUidDir(g.key, user, U, opts)
    const local = readPoolDir(dir, { game: g.key, uid: U, strict: true })
    const current = local.pools
    const changedPools = []
    let added = 0
    // 全部池先校验，再开始写；单文件替换原子，多文件中途失败不回滚已补齐的池。
    for (const [pool, rows] of Object.entries(merged)) {
      if (!/^\d+$/.test(pool) || pool === U || rows.length < (current[pool]?.length || 0)) throw new Error('历史合并校验失败')
      if (JSON.stringify(rows) === JSON.stringify(current[pool] || []) && !local.correctedPools.includes(pool)) continue
      changedPools.push(pool)
      added += rows.length - (current[pool]?.length || 0)
    }
    for (const pool of changedPools) {
      if (!authorizeUserUid({ ...opts, game: g.key, uid: U, userId: user }).ok) throw new Error('账号授权已变化')
      atomicWriteJson(path.join(dir, `${pool}.json`), merged[pool])
    }
    return { ok: true, added, changedPools, skippedSources: aliasReports.length }
  })
}

/** 本机历史合并核心，供已有的小助手兼容调用使用；不是聊天指令。 */
export async function syncArchiveToUser({ game, uid, userId, rootDir, yamlDir } = {}) {
  const g = assertGame(game)
  const U = assertUid(uid)
  const user = assertUserId(userId)
  const opts = { rootDir, yamlDir }
  return withKeyLock(`gachaArchive:${g.key}:${U}`, async () => {
    const { aliases, aliasReports, allSources, archive, merged } = collectLocalHistory(g.key, U, user, opts)
    const changedPools = writeArchivePools(g.key, U, merged, archive.pools, opts, {
      action: 'sync', sources: [...allSources], outDir: localUidDir(g.key, user, U, opts), correctedPools: archive.correctedPools,
    })
    return {
      game: g.key,
      uid: U,
      aliases: aliases.map((a) => a.userId),
      invalidAliases: aliasReports,
      changedPools,
      beforeTotal: countRecords(archive.pools), afterTotal: countRecords(merged),
      localWritten: Object.fromEntries(Object.entries(merged).map(([pool, rows]) => [pool, rows.length])),
    }
  })
}

/**
 * 只读盘点：当前 user_id 本地目录 + 所有别名目录 + archive 的差异
 */
export function auditForUser(userId, { rootDir, yamlDir, games = ["gs", "sr"], uidFilter = "", gameFilter = "" } = {}) {
  const user = assertUserId(userId)
  const opts = { rootDir, yamlDir }
  const targets = []
  const seen = new Set()
  const add = (game, uid) => {
    if (!games.includes(game) || !GAME_INFO[game]) return
    if (!isValidUidString(String(uid))) return
    if (gameFilter && game !== gameFilter) return
    if (uidFilter && String(uid) !== String(uidFilter)) return
    const key = `${game}:${uid}`
    if (seen.has(key)) return
    seen.add(key)
    targets.push({ game, uid: String(uid) })
  }
  for (const game of games) {
    const info = GAME_INFO[game]
    const userLocal = path.join(resolveRoot(rootDir), info.localDir, user)
    if (fs.existsSync(userLocal)) {
      for (const d of fs.readdirSync(userLocal, { withFileTypes: true })) {
        if (d.isDirectory() && isValidUidString(d.name)) add(game, d.name)
      }
    }
  }
  try {
    const trust = loadTrust(opts)
    for (const rec of Object.values(trust.bindings || {})) {
      if (String(rec?.user_id) !== user) continue
      for (const [game, uids] of Object.entries(rec?.uids || {})) {
        for (const uid of uids || []) add(game, uid)
      }
    }
  } catch { }
  targets.sort((a, b) => a.game.localeCompare(b.game) || a.uid.localeCompare(b.uid))
  return targets.map(({ game, uid }) => {
    const auth = authorizeUserUid({ game, uid, userId: user, ...opts })
    if (!auth.ok) {
      const local = readPoolDir(localUidDir(game, user, uid, opts), { game, uid, strict: false })
      return {
        game, uid, localOnly: true, reason: auth.reason,
        currentCount: local.invalid.length ? null : countRecords(local.pools),
        invalid: local.invalid.map(({ pool, kind }) => ({ pool, kind })),
      }
    }
    return {
      ...auditUid({ game, uid, currentUserId: user, rootDir }),
      verifiedAt: auth.binding.verifiedAt, method: auth.binding.method,
    }
  })
}

function emptyHealth() {
  return { recoverable: 0, unarchived: 0, singleUser: 0, singleUserArchived: 0, archiveOnly: 0, singleCopy: 0, conflicts: 0, weak: 0 }
}

function poolHealth(union, arch, cur, copies) {
  const health = emptyHealth()
  const counts = new Map()
  const conflicts = new Set()
  const weak = new Set()
  // 对每份来源重用合并时的一对一匹配，避免临时 ID 被官方 ID 顶替后误报缺失。
  function coverage(rows) {
    const matches = matchPoolRecords(union, rows)
    for (const [row, target] of matches) {
      if (isWeakRecord(row)) weak.add(target)
      if (hasFieldConflict(row, target)) conflicts.add(target)
    }
    return new Set(matches.values())
  }
  const archived = coverage(arch)
  for (const list of copies) {
    for (const record of coverage(list)) counts.set(record, (counts.get(record) || 0) + 1)
  }
  const current = coverage(cur)
  for (const rec of union) {
    const users = counts.get(rec) || 0
    const saved = archived.has(rec)
    if (!current.has(rec)) health.recoverable++
    if (!saved) health.unarchived++
    if (users === 1) health.singleUser++
    if (users === 1 && saved) health.singleUserArchived++
    if (!users && saved) health.archiveOnly++
    if (users + Number(saved) === 1) health.singleCopy++
  }
  health.conflicts = conflicts.size
  health.weak = weak.size
  return health
}

export function auditUid({ game, uid, currentUserId = "", rootDir } = {}) {
  const g = assertGame(game)
  const U = assertUid(uid)
  const opts = { rootDir }
  const manifest = readManifest(game, U, opts)
  const aliases = listAliasUserDirs(g.key, U, opts)
  const archive = readPoolDir(archiveGameDir(g.key, U, opts), { game: g.key, uid: U, strict: false })
  const aliasData = new Map()
  const invalid = archive.invalid.map(({ pool, kind }) => ({ pool, kind, source: 'archive' }))
  let summaries = 0
  for (const alias of aliases) {
    const read = readPoolDir(alias.dir, { game: g.key, uid: U, strict: false })
    aliasData.set(alias.userId, read.pools)
    summaries += read.summaries
    const source = alias.userId === currentUserId ? 'current' : 'other'
    for (const { pool, kind } of read.invalid) invalid.push({ pool, kind, source })
  }
  const currentPools = currentUserId ? (aliasData.get(currentUserId) || {}) : {}
  const poolNames = new Set([...Object.keys(archive.pools), ...Object.keys(currentPools),
    ...Object.keys(manifest?.fetchCoverageByPool || {}).filter(pool => /^\d+$/.test(pool) && pool !== U)])
  for (const pools of aliasData.values()) for (const p of Object.keys(pools)) poolNames.add(p)
  const pools = {}
  const health = emptyHealth()
  for (const pool of [...poolNames].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))) {
    if (invalid.some(issue => issue.pool === pool)) continue
    const arch = archive.pools[pool] || []
    const cur = currentPools[pool] || []
    const copies = [...aliasData.values()].map(p => p[pool]).filter(Boolean)
    let union = arch
    let metrics
    try {
      for (const list of copies) union = mergeImportedRecords(union, list)
      metrics = poolHealth(union, arch, cur, copies)
    } catch {
      invalid.push({ pool, kind: 'merge' })
      continue
    }
    for (const key of Object.keys(health)) health[key] += metrics[key]
    const common = matchPoolRecords(arch, cur).size
    const times = union.map((r) => String(r.time || "")).filter(Boolean).sort()
    pools[pool] = {
      archiveCount: arch.length,
      currentCount: cur.length,
      health: metrics,
      unionCount: union.length,
      onlyArchive: arch.length - common,
      onlyCurrent: cur.length - common,
      newest: times.length ? times[times.length - 1] : "",
      oldest: times.length ? times[0] : "",
      gaps: analyseGachaHistory(cur, { coverage: manifest?.fetchCoverageByPool?.[pool] }).gaps,
    }
  }
  return {
    game: g.key, uid: U,
    archiveCount: archive.invalid.length ? null : countRecords(archive.pools),
    currentCount: invalid.some(i => i.source === 'current') ? null : countRecords(currentPools),
    unionCount: invalid.length ? null : Object.values(pools).reduce((n, p) => n + p.unionCount, 0),
    health: invalid.length ? null : health,
    updatedAt: manifest?.updatedAt,
    lastFetchByPool: manifest?.lastFetchByPool || {},
    history: Array.isArray(manifest?.history) ? manifest.history.slice(-3) : [],
    summaries,
    pools,
    invalid,
  }
}

/** 把导入解析结果并入 archive（只增不减；无 id 记录走计数式回退判重） */
export async function importIntoArchive({ game, uid, recordsByPool, userId = "", rootDir, yamlDir } = {}) {
  const g = assertGame(game)
  const U = assertUid(uid)
  const opts = { rootDir, yamlDir }
  return withKeyLock(`gachaArchive:${g.key}:${U}`, async () => {
    const archive = readArchive(g.key, U, opts)
    const merged = { ...archive.pools }
    const stats = {}
    for (const [pool, rawList] of Object.entries(recordsByPool || {})) {
      if (!rawList?.length) continue
      const incoming = rawList.map((r) => normalizeStoredRecord(r, { game: g.key, uid: U, pool }))
      validateRecordList(incoming, `导入池 ${pool}`)
      const before = archive.pools[pool] || []
      const after = mergeImportedRecords(before, incoming)
      if (after.length < before.length) throw new Error(`池 ${pool} 合并后条数减少，拒绝写入`)
      merged[pool] = after
      stats[pool] = { before: before.length, after: after.length, added: after.length - before.length }
    }
    const changedPools = writeArchivePools(g.key, U, merged, archive.pools, opts, {
      action: 'import', sources: userId ? [userId] : [], correctedPools: archive.correctedPools,
    })
    return {
      game: g.key, uid: U, changedPools, pools: stats,
      totalBefore: countRecords(archive.pools), totalAfter: countRecords(merged),
    }
  })
}

/* ------------------------------ 信任记录 ------------------------------ */

export function loadTrust(opts = {}) {
  const file = trustFilePath(opts)
  if (!fs.existsSync(file)) return { version: 1, bindings: {} }
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!json || typeof json !== "object" || typeof json.bindings !== "object" || Array.isArray(json.bindings)) {
      throw new Error("bindings 字段缺失或类型错误")
    }
    return json
  } catch {
    // 信任记录损坏时按空记录处理，并在日志留痕；避免命令入口出现未捕获异常。
    // 由下一次绑定或管理操作按需补验重建该文件。
    globalThis.Bot?.logger?.warn?.('[抽卡归档] trust.json 无法读取或格式错误，按空记录处理')
    return { version: 1, bindings: {} }
  }
}

function saveTrust(trust, opts = {}) {
  atomicWriteJson(trustFilePath(opts), trust)
}

function trustKey(userId, ltuid) {
  return `${String(userId)}|${String(ltuid)}`
}

function mergeUidMaps(prev = {}, next = {}) {
  const out = {}
  for (const [game, uids] of Object.entries({ ...prev, ...next })) {
    const a = Array.isArray(prev?.[game]) ? prev[game] : []
    const b = Array.isArray(next?.[game]) ? next[game] : []
    out[game] = [...new Set([...a, ...b].map(String).filter(Boolean))]
  }
  return out
}

export function credentialFingerprint(entry) {
  if (!entry?.stoken) return ""
  return crypto.createHash("sha256").update(`${entry.stoken}|${entry.mid || ""}`).digest("hex").slice(0, 16)
}

export async function upsertTrust({ rootDir, userId, ltuid, uidsByGame = {}, method = "live", credentialFp = "", lastResult = "ok" } = {}) {
  const user = assertUserId(userId)
  const lt = String(ltuid ?? "").trim()
  if (!lt) throw new Error("缺少 ltuid")
  const opts = { rootDir }
  return withKeyLock("gachaArchive:trust", async () => {
    const trust = loadTrust(opts)
    const key = trustKey(user, lt)
    const prev = trust.bindings[key] || {}
    trust.bindings[key] = {
      ...prev,
      user_id: user,
      ltuid: lt,
      uids: mergeUidMaps(prev.credentialFp === credentialFp ? prev.uids : {}, uidsByGame),
      verifiedAt: new Date().toISOString(),
      method,
      ...(credentialFp ? { credentialFp } : {}),
      lastResult,
    }
    saveTrust(trust, opts)
    return trust.bindings[key]
  })
}

/**
 * 绑定成功时调用（复用绑定流程已有的 exchange + userGameInfo 结果，零额外请求）
 */
export async function recordBindingTrust({ rootDir, userId, ltuid, uidsByGame, entry }) {
  return upsertTrust({
    rootDir,
    userId,
    ltuid,
    uidsByGame,
    method: "live",
    credentialFp: credentialFingerprint(entry),
    lastResult: "ok",
  })
}

function safeUserFileName(userId) {
  return String(userId ?? "").trim()
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^\.+/, "_")
}

export function resolveYamlFile(userId, yamlDir) {
  const dir = resolveYamlDir(yamlDir)
  const safe = safeUserFileName(userId)
  if (!safe) return null
  const exact = path.join(dir, `${safe}.yaml`)
  if (fs.existsSync(exact)) return exact
  const raw = String(userId ?? "")
  if (raw && raw !== safe) {
    const rawFile = path.join(dir, `${raw}.yaml`)
    if (fs.existsSync(rawFile)) return rawFile
  }
  // 历史命名回退只对含 "-" 的 OpenID 标识生效；纯数字 QQ 不做前缀模糊匹配
  if (!safe.includes("-")) return null
  let candidates = []
  try {
    candidates = fs.readdirSync(dir).filter((f) => f.startsWith(`${safe}-`) && f.endsWith(".yaml"))
  } catch {
    return null
  }
  if (!candidates.length) return null
  candidates.sort((a, b) => {
    try {
      return fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs
    } catch {
      return 0
    }
  })
  return path.join(dir, candidates[0])
}

export function readUserYaml(userId, yamlDir) {
  const file = resolveYamlFile(userId, yamlDir)
  if (!file) return {}
  try {
    const data = YAML.parse(fs.readFileSync(file, "utf8"))
    return data && typeof data === "object" ? data : {}
  } catch {
    return {}
  }
}

export function listBoundEntries(userId, yamlDir) {
  const yaml = readUserYaml(userId, yamlDir)
  const out = []
  for (const [uid, entry] of Object.entries(yaml)) {
    if (!isValidUidString(uid) || !entry || typeof entry !== "object") continue
    if (!entry.stoken && !entry.stuid) continue
    out.push({ uid: String(entry.uid || uid), entry })
  }
  return out
}

export function inferGameForEntry(uid, entry, { userId, rootDir } = {}) {
  const regionName = String(entry?.region_name || "")
  if (/星穹|列车|星铁/.test(regionName)) return "sr"
  if (/天空岛|世界树|提瓦特|原神/.test(regionName)) return "gs"
  const opts = { rootDir }
  for (const game of ["gs", "sr"]) {
    if (userId && fs.existsSync(path.join(localRoot(game, opts), String(userId), String(uid)))) return game
    if (fs.existsSync(path.join(archiveRoot(opts), GAME_INFO[game].archiveDir, String(uid)))) return game
  }
  return ""
}

/**
 * 授权判定：该 user_id 对 uid 的当前 yaml 凭据指纹必须与 trust 中记录一致
 * （委托他人/解绑/重新绑定换 stoken 后自动失效，需要重新验证）
 */
export function authorizeUserUid({ userId, uid, game = "", rootDir, yamlDir } = {}) {
  const U = String(uid ?? "").trim()
  if (!isValidUidString(U)) return { ok: false, reason: "invalid_uid" }
  const yaml = readUserYaml(userId, yamlDir)
  const entry = yaml[U]
  if (!entry || typeof entry !== "object" || !entry.stoken || !entry.stuid) {
    return { ok: false, reason: "not_bound", entry }
  }
  const fp = credentialFingerprint(entry)
  const trust = loadTrust({ rootDir })
  const binding = trust.bindings?.[trustKey(userId, entry.stuid)]
  if (!binding || !['live', 'gacha'].includes(binding.method) || binding.lastResult !== 'ok' || !binding.credentialFp || binding.credentialFp !== fp) {
    return { ok: false, reason: "unverified", entry, binding }
  }
  const games = game ? [game] : Object.keys(binding.uids || {})
  const listed = games.some((g) => Array.isArray(binding.uids?.[g]) && binding.uids[g].map(String).includes(U))
  if (!listed) return { ok: false, reason: "uid_not_in_trust", entry, binding }
  return { ok: true, entry, binding, fingerprint: fp }
}

/** 链接代更新只选择唯一的当前强验证身份，不按抽卡目录或历史绑定猜号主。 */
export function resolveGachaOwner({ uid, game, rootDir, yamlDir, preferredUserId } = {}) {
  const g = assertGame(game)
  const U = assertUid(uid)
  const candidates = new Set()
  const trust = loadTrust({ rootDir })
  for (const binding of Object.values(trust.bindings || {})) {
    if (!binding || !['live', 'gacha'].includes(binding.method) || binding.lastResult !== 'ok') continue
    const userId = String(binding.user_id || '').trim()
    if (!userId || /[\\/]|\.\./.test(userId)) continue
    const uids = binding.uids?.[g.key]
    if (!Array.isArray(uids) || !uids.map(String).includes(U)) continue
    if (authorizeUserUid({ userId, uid: U, game: g.key, rootDir, yamlDir }).ok) candidates.add(userId)
  }
  if (preferredUserId && candidates.has(String(preferredUserId))) return { ok: true, userId: String(preferredUserId) }
  if (!candidates.size) return { ok: false, reason: 'owner_not_found' }
  if (candidates.size !== 1) return { ok: false, reason: 'owner_ambiguous' }
  return { ok: true, userId: [...candidates][0] }
}

/**
 * 供 waste-plugin 等外部插件可选调用的兼容 helper：
 * 有授权时把 archive 并集并入该 user_id 的当前目录；无授权返回 ok:false 不改文件。
 * 不依赖框架全局，特性探测/异常由调用方兜住。
 */
export async function ensureArchiveSynced({ user_id, userId, uid, game = "gs", rootDir, yamlDir } = {}) {
  const user = String(user_id || userId || "").trim()
  if (!user) return { ok: false, reason: "missing_user_id" }
  const auth = authorizeUserUid({ userId: user, uid, game, rootDir, yamlDir })
  if (!auth.ok) return { ok: false, reason: auth.reason }
  const res = await syncArchiveToUser({ game, uid, userId: user, rootDir, yamlDir })
  return { ok: true, ...res }
}

/** `#更新抽卡记录` 成功后的 L1+ 可达证明：刷新/补齐该发送者的 trust */
export async function noteGachaSuccess({ userId, uid, game, rootDir, yamlDir } = {}) {
  try {
    const g = assertGame(game)
    const U = assertUid(uid)
    const user = assertUserId(userId)
    const entry = readUserYaml(user, yamlDir)[U]
    if (!entry?.stoken || !entry?.stuid) return null
    return await upsertTrust({
      rootDir,
      userId: user,
      ltuid: String(entry.stuid),
      uidsByGame: { [g.key]: [U] },
      method: "gacha",
      credentialFp: credentialFingerprint(entry),
      lastResult: "ok",
    })
  } catch {
    return null
  }
}

/* ------------------------------ 导出 ------------------------------ */

export function exportArchive({ game, uid, format = "v4", rootDir } = {}) {
  const g = assertGame(game)
  const U = assertUid(uid)
  const opts = { rootDir }
  const archive = readArchive(g.key, U, opts)
  const total = Object.values(archive.pools).reduce((n, l) => n + l.length, 0)
  if (!total) throw new Error("归档里暂无该 UID 的抽卡记录")
  const fmt = String(format || "v4").toLowerCase()
  if (fmt === "v4") {
    const data = buildUigfV4({ game: g.key, uid: U, pools: archive.pools })
    return {
      filename: `UIGF_${U}.json`,
      contentType: "application/json",
      buffer: Buffer.from(JSON.stringify(data, null, "\t")),
    }
  }
  if (fmt === "v2" || fmt === "v3") {
    if (g.key !== "gs") throw new Error("UIGF v2/v3 旧标准只适用于原神（星铁请用 srgf 或 v4）")
    const version = fmt === "v3" ? "v3.0" : "v2.4"
    const data = buildLegacyUigf({ uid: U, pools: archive.pools, version })
    return {
      filename: `UIGF_${U}_${fmt}.json`,
      contentType: "application/json",
      buffer: Buffer.from(JSON.stringify(data, null, "\t")),
    }
  }
  if (fmt === "srgf") {
    if (g.key !== "sr") throw new Error("SRGF v1.0 只适用于星铁")
    const data = buildSrgf({ uid: U, pools: archive.pools })
    return {
      filename: `SRGF_${U}.json`,
      contentType: "application/json",
      buffer: Buffer.from(JSON.stringify(data, null, "\t")),
    }
  }
  if (fmt === "native") {
    const data = buildNative({ game: g.key, uid: U, pools: archive.pools })
    return {
      filename: `${U}_native.json`,
      contentType: "application/json",
      buffer: Buffer.from(JSON.stringify(data, null, "\t")),
    }
  }
  if (fmt === "xlsx" || fmt === "csv") {
    const { xlsx, csvText } = buildTable({ game: g.key, uid: U, pools: archive.pools })
    if (fmt === "xlsx") {
      return { filename: `${g.label}_${U}.xlsx`, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: xlsx }
    }
    return { filename: `${g.label}_${U}.csv`, contentType: "text/csv; charset=utf-8", buffer: Buffer.from("\uFEFF" + csvText, "utf8") }
  }
  throw new Error("不支持的导出格式：支持 v4 / v2 / v3 / srgf / xlsx / csv / native")
}

export default {
  GAME_INFO,
  absorbLocalIntoArchive,
  syncArchiveToUser,
  auditForUser,
  auditUid,
  importIntoArchive,
  mergeByIdLists,
  mergeImportedRecords,
  readPoolDir,
  readArchive,
  loadTrust,
  upsertTrust,
  recordBindingTrust,
  noteGachaSuccess,
  authorizeUserUid,
  ensureArchiveSynced,
  credentialFingerprint,
  readUserYaml,
  listBoundEntries,
  inferGameForEntry,
  exportArchive,
}
