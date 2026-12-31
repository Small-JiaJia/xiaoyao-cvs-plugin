/**
 * 抽卡归档导出：UIGF v4.x / UIGF v2.4 / v3.0 / SRGF v1.0 / xlsx / csv / native
 * 所有导出都从 canonical archive 读取，剥离内部字段（以下划线开头）。
 */

import { GS_UGC_POOLS, sortRecordsAsc } from "./common.js"
import { writeXlsx } from "./xlsx.js"

const EXPORT_APP = "Miao-Yunzai"
const EXPORT_APP_VERSION = "xiaoyao-cvs-plugin"

export function inferTimezone(uid) {
  const first = String(uid ?? "").charAt(0)
  if (first === "6") return -5
  if (first === "7") return 1
  return 8
}

export function stripInternal(record) {
  const out = {}
  for (const [k, v] of Object.entries(record || {})) {
    if (k.startsWith("_")) continue
    out[k] = v
  }
  return out
}

function baseInfo(extra = {}) {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, "0")
  return {
    export_time: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
      `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
    export_timestamp: Math.floor(now.getTime() / 1000),
    export_app: EXPORT_APP,
    export_app_version: EXPORT_APP_VERSION,
    ...extra,
  }
}

// 保持记录字段不变，另存临时编号的来源，回导时不按数字长度或尾数猜测。
function temporaryIds(pools) {
  const ids = {}
  for (const [pool, list] of Object.entries(pools)) {
    const temporary = list.filter(r => r._syntheticId === true).map(r => String(r.id))
    if (temporary.length) ids[pool] = temporary
  }
  return Object.keys(ids).length ? { xiaoyao_temp_ids: ids } : {}
}

function stringFields(record, keys) {
  const out = { ...record }
  for (const k of keys) {
    if (out[k] !== undefined && out[k] !== null) out[k] = String(out[k])
  }
  return out
}

function flattenPools(pools, { exclude = new Set(), only = null, withPool = false } = {}) {
  const all = []
  for (const [pool, list] of Object.entries(pools || {})) {
    if (only && !only.has(pool)) continue
    if (exclude.has(pool)) continue
    for (const r of list || []) {
      const rec = stripInternal(r)
      if (withPool) rec.uigf_gacha_type = pool === "400" ? "301" : pool
      all.push(rec)
    }
  }
  return sortRecordsAsc(all)
}

function normalizeGsRecordForUigf(rec) {
  const out = stringFields(rec, [
    "gacha_type", "uigf_gacha_type", "item_id", "count", "time", "name",
    "item_type", "rank_type", "id",
  ])
  const gt = String(out.gacha_type ?? "")
  if (!out.uigf_gacha_type) out.uigf_gacha_type = gt === "400" ? "301" : gt
  if (out.gacha_type === undefined) out.gacha_type = out.uigf_gacha_type
  return out
}

function normalizeSrRecordForExport(rec) {
  const out = stringFields(rec, [
    "gacha_id", "gacha_type", "item_id", "count", "time", "name",
    "item_type", "rank_type", "id",
  ])
  delete out.uigf_gacha_type
  return out
}

function ugcRecordForUigf(rec) {
  const out = stripInternal(rec)
  return {
    id: String(out.id ?? ""),
    schedule_id: String(out.schedule_id ?? out.gacha_id ?? ""),
    item_type: String(out.item_type ?? ""),
    item_id: String(out.item_id ?? ""),
    item_name: String(out.item_name ?? out.name ?? ""),
    rank_type: String(out.rank_type ?? ""),
    time: String(out.time ?? ""),
    op_gacha_type: String(out.op_gacha_type ?? ""),
  }
}

/** UIGF v4.x：原神/星铁/千星分段，从 archive 的池记录构造 */
export function buildUigfV4({ game, uid, pools }) {
  const gsUgc = {}
  const regular = {}
  for (const [pool, list] of Object.entries(pools || {})) {
    if (game === "gs" && GS_UGC_POOLS.has(pool)) gsUgc[pool] = list
    else regular[pool] = list
  }
  const usesUgc = game === "gs" && Object.keys(gsUgc).length > 0
  const version = usesUgc ? "v4.2" : "v4.0"
  const info = baseInfo({ version, ...temporaryIds(pools) })
  const result = { info }
  const tz = inferTimezone(uid)
  const lang = "zh-cn"

  if (game === "gs") {
    const regList = flattenPools(regular).map(normalizeGsRecordForUigf)
    if (regList.length) result.hk4e = [{ uid: String(uid), timezone: tz, lang, list: regList }]
    if (usesUgc) {
      const ugcList = flattenPools(gsUgc).map(ugcRecordForUigf)
      if (ugcList.length) result.hk4e_ugc = [{ uid: String(uid), timezone: tz, lang, list: ugcList }]
    }
  } else if (game === "sr") {
    const list = flattenPools(pools).map(normalizeSrRecordForExport)
    if (list.length) result.hkrpg = [{ uid: String(uid), timezone: tz, lang, list }]
  }
  return result
}

/** 原神旧标准 UIGF v2.4 / v3.0 */
export function buildLegacyUigf({ uid, pools, version = "v2.4" }) {
  const regular = {}
  for (const [pool, list] of Object.entries(pools || {})) {
    if (GS_UGC_POOLS.has(pool)) continue
    regular[pool] = list
  }
  const list = flattenPools(regular, { withPool: true }).map(normalizeGsRecordForUigf)
  return {
    info: baseInfo({
      uid: String(uid),
      lang: "zh-cn",
      uigf_version: version,
      ...temporaryIds(regular),
      region_time_zone: inferTimezone(uid),
    }),
    list,
  }
}

/** 星铁旧标准 SRGF v1.0 */
export function buildSrgf({ uid, pools }) {
  const list = flattenPools(pools).map(normalizeSrRecordForExport)
  return {
    info: baseInfo({
      uid: String(uid),
      lang: "zh-cn",
      region_time_zone: inferTimezone(uid),
      srgf_version: "v1.0",
      ...temporaryIds(pools),
    }),
    list,
  }
}

export function buildNative({ game, uid, pools }) {
  const out = {}
  for (const [pool, list] of Object.entries(pools || {})) {
    out[pool] = (list || []).map(stripInternal)
  }
  return { game, uid: String(uid), pools: out, ...temporaryIds(pools) }
}

const GS_SHEET_NAMES = {
  "100": "新手",
  "200": "常驻",
  "301": "角色活动",
  "302": "武器活动",
  "500": "集录",
  "1000": "常驻颂愿",
  "2000": "活动颂愿",
}
const SR_SHEET_NAMES = {
  "1": "常驻",
  "2": "新手",
  "11": "角色活动",
  "12": "光锥活动",
  "21": "角色联动",
  "22": "光锥联动",
}

function sheetNameFor(game, pool) {
  if (game === "sr") return SR_SHEET_NAMES[pool] || `卡池${pool}`
  return GS_SHEET_NAMES[pool] || `卡池${pool}`
}

const TABLE_HEADER = ["时间", "名称", "物品类型", "星级", "卡池", "物品ID", "记录ID", "UID", "schedule_id", "op_gacha_type", "临时编号"]

function tableRow(game, pool, rec, uid) {
  return [
    String(rec.time ?? ""),
    String(rec.name ?? rec.item_name ?? ""),
    String(rec.item_type ?? ""),
    String(rec.rank_type ?? ""),
    sheetNameFor(game, pool),
    String(rec.item_id ?? ""),
    String(rec.id ?? ""),
    String(rec.uid || uid || ""),
    String(rec.schedule_id ?? ""),
    String(rec.op_gacha_type ?? ""),
    rec._syntheticId === true ? "是" : "",
  ]
}

/** 构造 xlsx 工作簿（按池分 sheet）或 CSV 文本 */
export function buildTable({ game, uid, pools }) {
  const sheets = []
  const rows = []
  for (const [pool, list] of Object.entries(pools || {})) {
    if (!list?.length) continue
    const poolRows = sortRecordsAsc(list).map(r => tableRow(game, pool, r, uid))
    sheets.push({
      name: sheetNameFor(game, pool),
      rows: [TABLE_HEADER, ...poolRows],
    })
    for (const row of poolRows) rows.push(row)
  }
  if (!sheets.length) {
    sheets.push({ name: "抽卡记录", rows: [TABLE_HEADER] })
  }
  const xlsx = writeXlsx(sheets)
  const csvText = [TABLE_HEADER, ...rows].map((row) =>
    row.map((cell) => {
      const s = String(cell ?? "")
      return /[",\n\r\t]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }).join(",")
  ).join("\n") + "\n"
  return { xlsx, csvText }
}

export default {
  buildUigfV4,
  buildLegacyUigf,
  buildSrgf,
  buildNative,
  buildTable,
  stripInternal,
  inferTimezone,
}
