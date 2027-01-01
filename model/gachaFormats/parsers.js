/**
 * 抽卡记录导入解析：只支持文档列出的格式
 * - native 记录数组 / {game, uid, pools}
 * - UIGF v4.x（hk4e / hkrpg / hk4e_ugc 分段，nap 暂不支持）
 * - UIGF v2.x / v3.0（info.uigf_version + list）
 * - SRGF v1.0（info.srgf_version + list）
 * - 星铁小助手 JSON（roleList / weaponList / normalList / newbieList）
 * - Excel .xlsx / CSV / TSV
 * 识别不了直接抛出错误，不做递归猜测。
 */

import { readXlsx } from "./xlsx.js"
import {
  GS_STANDARD_POOLS,
  GS_UGC_POOLS,
  SR_POOLS,
  inferGameFromPoolTypes,
  normalizeRecordsIntoPools,
  poolFromText,
} from "./common.js"

export const SUPPORTED_FORMATS = [
  "native 记录数组 / {game, uid, pools}",
  "UIGF v4.x（hk4e / hkrpg / hk4e_ugc）",
  "UIGF v2.x / v3.0",
  "SRGF v1.0",
  "星铁小助手 JSON（roleList/weaponList/normalList/newbieList）",
  "Excel .xlsx / CSV / TSV",
]

const COL_MATCHERS = {
  temporary: /^临时编号$/,
  // 精确的先来：物品ID 必须排在 name 之前；uid 独立
  uid: /^uid$|游戏\s*uid|账号\s*uid|用户\s*uid/i,
  op_gacha_type: /op.?gacha|颂愿类型|原始卡池/i,
  schedule_id: /schedule|排期/i,
  item_id: /物品\s*id|item.?id/i,
  id: /^id$|记录\s*id|record.?id/i,
  gacha_type: /跃迁类型|祈愿类型|卡池类型|卡池|gacha.?type|pool/i,
  item_type: /类别|物品类型|item.?type/i,
  rank_type: /星级|品质|稀有|rank|rarity|star/i,
  time: /时间|日期|time|date/i,
  name: /名称|道具名|name$/i,
}

function fillCols(headerCells) {
  const cols = {}
  const taken = new Set()
  for (const [key, re] of Object.entries(COL_MATCHERS)) {
    headerCells.forEach((cell, i) => {
      if (cols[key] !== undefined || taken.has(i)) return
      const text = String(cell || "").trim()
      if (text && re.test(text)) {
        cols[key] = i
        taken.add(i)
      }
    })
  }
  return cols
}

function findHeaderRow(rows) {
  const limit = Math.min(rows.length, 20)
  for (let i = 0; i < limit; i++) {
    const row = rows[i] || []
    if (row.some((c) => COL_MATCHERS.time.test(String(c || ""))) ||
      row.some((c) => COL_MATCHERS.name.test(String(c || "")))) {
      return i
    }
  }
  return -1
}

/** 拆成按 uid 的 section；没有 uid 的记录归到 uid="" 的 section */
function splitSectionsByUid(format, game, recordsByPool, base = {}) {
  const byUid = new Map()
  const nonUidPools = {}
  let hasUidRecords = false
  let hasNoUidRecords = false
  for (const [pool, list] of Object.entries(recordsByPool || {})) {
    for (const rec of list) {
      const uid = String(rec.uid || "")
      if (!uid) {
        hasNoUidRecords = true
        if (!nonUidPools[pool]) nonUidPools[pool] = []
        nonUidPools[pool].push(rec)
        continue
      }
      hasUidRecords = true
      if (!byUid.has(uid)) byUid.set(uid, {})
      const pools = byUid.get(uid)
      if (!pools[pool]) pools[pool] = []
      pools[pool].push(rec)
    }
  }
  const sections = []
  for (const [uid, pools] of byUid) {
    sections.push({ ...base, format, game, uid, recordsByPool: pools })
  }
  if (hasNoUidRecords) {
    sections.push({ ...base, format, game, uid: "", recordsByPool: nonUidPools })
  }
  if (!sections.length && (hasUidRecords || hasNoUidRecords)) {
    sections.push({ ...base, format, game, uid: "", recordsByPool: {} })
  }
  return sections
}

function makeSection(format, game, uid, recordsByPool, ctx = {}, warnings = []) {
  const sections = splitSectionsByUid(format, game, recordsByPool, { lang: ctx.lang || "", timezone: ctx.timezone ?? null })
  // 有明确 uid 的格式，优先保证 section uid 与上下文一致
  if (uid && sections.length === 1 && !sections[0].uid) sections[0].uid = String(uid)
  sections.forEach((s) => {
    if (warnings.length) s.warnings = [...(s.warnings || []), ...warnings]
  })
  return sections
}

function emptyError(what, warnings) {
  const tail = warnings?.length ? `（${warnings.slice(0, 3).join("；")}）` : ""
  return new Error(`${what}${tail}`)
}

/** 解析 JSON 文本，只接受明确列出的格式 */
export function parseJsonText(text, options = {}) {
  let json
  try {
    json = JSON.parse(String(text).replace(/^\uFEFF/, ""))
  } catch {
    throw new Error("文件不是合法 JSON")
  }
  if (Array.isArray(json)) return parseArrayRoot(json, options)
  if (!json || typeof json !== "object") throw new Error("文件里没有抽卡记录")

  const sections = parseJsonObject(json, options)
  const tempIds = json.pools ? json.xiaoyao_temp_ids : json.info?.xiaoyao_temp_ids
  if (tempIds) {
    for (const section of sections) {
      for (const [pool, list] of Object.entries(section.recordsByPool)) {
        if (!Array.isArray(tempIds[pool])) continue
        const ids = new Set(tempIds[pool])
        for (const rec of list) if (ids.has(rec.id)) rec._syntheticId = true
      }
    }
  }
  return sections
}

function parseJsonObject(json, options) {
  const info = json.info && typeof json.info === "object" ? json.info : {}
  const hint = options.gameHint || ""

  // 星铁小助手 JSON：四数组结构，支持 gachaData/data 包裹
  let helper = json
  if (json.gachaData !== undefined) {
    helper = typeof json.gachaData === "string" ? JSON.parse(json.gachaData) : json.gachaData
  } else if (json.data && typeof json.data === "object" && !Array.isArray(json.data)) {
    const keys = ["roleList", "weaponList", "normalList", "newbieList"]
    if (keys.some((k) => Array.isArray(json.data[k]))) helper = json.data
  }
  const helperTypes = { roleList: "11", weaponList: "12", normalList: "1", newbieList: "2" }
  if (helper && typeof helper === "object" && Object.keys(helperTypes).some((k) => Array.isArray(helper[k]))) {
    const uid = String(helper.uid || json.uid || info.uid || "")
    const raw = []
    for (const [key, type] of Object.entries(helperTypes)) {
      if (helper[key] !== undefined && !Array.isArray(helper[key])) {
        throw new Error(`星铁小助手 ${key} 格式异常`)
      }
      for (const r of helper[key] || []) {
        if (!r || typeof r !== "object") continue
        raw.push({ ...r, uid: r.uid || uid, gacha_type: r.gacha_type || r.uigf_gacha_type || type })
      }
    }
    const { recordsByPool, warnings } = normalizeRecordsIntoPools(raw, {
      game: "sr", uid, lang: info.lang || "zh-cn",
    })
    return makeSection("星铁小助手 JSON", "sr", uid, recordsByPool, { lang: info.lang || "zh-cn" }, warnings)
  }

  // native object: { game, uid, pools: { "301": [...] } }
  if (json.pools && typeof json.pools === "object" && !Array.isArray(json.pools)) {
    const poolsObj = json.pools
    const game = json.game === "gs" || json.game === "sr" ? json.game : (hint || inferGameFromPoolTypes(Object.keys(poolsObj)))
    if (!game) throw new Error("无法判断 native 归档属于原神还是星铁，请在指令里注明原神/星铁")
    const rawByPool = {}
    let warnings = []
    for (const [pool, list] of Object.entries(poolsObj)) {
      if (!Array.isArray(list)) throw new Error(`native 格式的池 ${pool} 不是数组`)
      const r = normalizeRecordsIntoPools(list, { game, uid: json.uid, pool })
      rawByPool[pool] = r.recordsByPool[pool] || []
      warnings = warnings.concat(r.warnings)
    }
    return makeSection("native", game, json.uid, rawByPool, {}, warnings)
  }

  // UIGF v4.x：根对象带游戏分段数组
  const v4Keys = ["hk4e", "hkrpg", "hk4e_ugc", "nap"]
  const hasV4 = v4Keys.some((k) => Array.isArray(json[k]))
  if (hasV4) {
    const sections = []
    const warnings = []
    if (Array.isArray(json.nap)) warnings.push("暂不支持绝区零抽卡记录，nap 段已忽略")
    const parsePacks = (game, packs, ugc = false) => {
      if (!Array.isArray(packs)) return
      for (const pack of packs) {
        if (!pack || typeof pack !== "object" || !Array.isArray(pack.list)) {
          warnings.push("UIGF v4 分段缺少 list，已跳过")
          continue
        }
        const uid = String(pack.uid || "")
        const lang = pack.lang || "zh-cn"
        const { recordsByPool, warnings: w } = normalizeRecordsIntoPools(pack.list, {
          game, uid, lang, ugc,
        })
        warnings.push(...w)
        sections.push(...makeSection(ugc ? "UIGF v4.x (hk4e_ugc)" : `UIGF ${info.version || "v4.x"}`, game, uid,
          recordsByPool, { lang, timezone: pack.timezone ?? null }))
      }
    }
    parsePacks("gs", json.hk4e, false)
    parsePacks("sr", json.hkrpg, false)
    parsePacks("gs", json.hk4e_ugc, true)
    if (!sections.length) {
      throw new Error(`这份 UIGF v4 文件里没有可导入的原神/星铁记录${warnings.length ? `（${warnings[0]}）` : ""}`)
    }
    if (warnings.length) sections.forEach((s) => { s.warnings = [...(s.warnings || []), ...warnings] })
    return sections
  }

  // SRGF v1.0 / UIGF v2.x / v3.0
  if (Array.isArray(json.list)) {
    const uid = String(info.uid || "")
    let game = hint
    let format = ""
    if (info.srgf_version) {
      game = "sr"
      format = `SRGF ${info.srgf_version}`
    } else if (info.uigf_version) {
      game = game || "gs"
      format = `UIGF ${info.uigf_version}`
    } else {
      throw new Error(`不支持的 JSON 格式：缺少版本信息（支持 ${SUPPORTED_FORMATS.join("、")}）`)
    }
    const { recordsByPool, warnings } = normalizeRecordsIntoPools(json.list, {
      game, uid, lang: info.lang || "zh-cn",
    })
    if (!Object.values(recordsByPool).some((l) => l.length)) {
      throw emptyError("文件里没有解析出抽卡记录", warnings)
    }
    return makeSection(format, game, uid, recordsByPool, {
      lang: info.lang || "zh-cn",
      timezone: info.region_time_zone ?? null,
    }, warnings)
  }

  throw new Error(`不支持的 JSON 结构（支持 ${SUPPORTED_FORMATS.join("、")}）`)
}

function parseArrayRoot(arr, options = {}) {
  const hint = options.gameHint || ""
  let game = hint
  const pools = new Set()
  for (const r of arr) {
    if (!r || typeof r !== "object") continue
    const p = String(r.uigf_gacha_type ?? r.gacha_type ?? "").trim()
    if (p) pools.add(p === "400" ? "301" : p)
  }
  if (!game) game = inferGameFromPoolTypes(pools)
  if (!game) throw new Error("无法判断记录数组属于原神还是星铁，请在指令里注明原神/星铁")
  const { recordsByPool, warnings } = normalizeRecordsIntoPools(arr, { game })
  if (!Object.values(recordsByPool).some((l) => l.length)) {
    throw emptyError("记录数组里没有解析出抽卡记录", warnings)
  }
  return makeSection("native", game, "", recordsByPool, {}, warnings)
}

/** 逐字符解析 csv/tsv，支持引号、转义引号、三种分隔符 */
export function parseCsvRows(text, delimiter) {
  let delim = delimiter
  if (!delim) {
    const firstLine = String(text).split(/\r?\n/)[0] || ""
    const counts = {
      ",": (firstLine.match(/,/g) || []).length,
      "\t": (firstLine.match(/\t/g) || []).length,
      ";": (firstLine.match(/;/g) || []).length,
    }
    delim = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]
  }
  const rows = []
  let row = []
  let cell = ""
  let inQuote = false
  const s = String(text).replace(/^\uFEFF/, "")
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inQuote) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"'
          i++
        } else inQuote = false
      } else cell += ch
    } else if (ch === '"') inQuote = true
    else if (ch === delim) {
      row.push(cell)
      cell = ""
    } else if (ch === "\n") {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ""
    } else if (ch !== "\r") cell += ch
  }
  if (cell !== "" || row.length) {
    row.push(cell)
    rows.push(row)
  }
  return rows.filter((r) => r.some((c) => String(c).trim()))
}

function detectTableGame(sheets, hint, hasSheetNames) {
  if (hint) return hint
  const names = sheets.map((s) => String(s.name || "")).join(" ")
  const gsExclusive = /集录|祈愿/.test(names)
  const srExclusive = /光锥|联动|跃迁|星穹|星铁/.test(names)
  // 列里出现纯数字的卡池类型时，用数字池集合判断
  const numericPools = new Set()
  for (const sheet of sheets) {
    const head = findHeaderRow(sheet.rows || [])
    if (head < 0) continue
    const cols = fillCols(sheet.rows[head] || [])
    if (cols.gacha_type === undefined) continue
    for (const row of (sheet.rows || []).slice(head + 1)) {
      const v = String(row?.[cols.gacha_type] ?? "").trim()
      if (/^\d+$/.test(v)) numericPools.add(v === "400" ? "301" : v)
    }
  }
  if (numericPools.size) {
    const fromNumeric = inferGameFromPoolTypes(numericPools)
    if (fromNumeric) return fromNumeric
  }
  if (gsExclusive && !srExclusive) return "gs"
  if (srExclusive && !gsExclusive) return "sr"
  // 只有「角色活动/武器活动/常驻/新手」这类两边都可能出现的 sheet 名：不猜
  if (!hasSheetNames) return null
  return null
}

function parseTable(sheets, options = {}, formatLabel = "Excel") {
  const game = detectTableGame(sheets, options.gameHint || "", true)
  if (!game) {
    throw new Error("无法判断这份表格是原神还是星铁，请使用 #抽卡记录管理 导入文件 原神 或 #抽卡记录管理 导入文件 星铁")
  }
  const rawByPool = {}
  const warnings = []
  let parsedAny = false
  for (const sheet of sheets) {
    const rows = sheet.rows || []
    const headRow = findHeaderRow(rows)
    if (headRow < 0) continue
    const cols = fillCols(rows[headRow] || [])
    if (cols.name === undefined && cols.item_id === undefined) continue
    const sheetPool = poolFromText(sheet.name, game)
    let count = 0
    for (let i = headRow + 1; i < rows.length; i++) {
      const row = rows[i]
      if (!row || !row.length) continue
      const pick = (key) => (cols[key] === undefined ? "" : String(row[cols[key]] ?? "").trim())
      const name = pick("name")
      const itemId = pick("item_id")
      if (!name && !itemId) continue
      const poolText = pick("gacha_type")
      const pool = sheetPool || poolFromText(poolText, game)
      if (!pool) {
        warnings.push(`第${i + 1}行缺少卡池类型，已跳过`)
        continue
      }
      const raw = {
        id: pick("id"),
        ...(pick("temporary") === "是" ? { _syntheticId: true } : {}),
        time: pick("time"),
        name,
        item_id: itemId,
        item_type: pick("item_type"),
        rank_type: pick("rank_type"),
        gacha_type: /^\d+$/.test(poolText) ? poolText : pool,
        op_gacha_type: pick("op_gacha_type"),
        schedule_id: pick("schedule_id"),
        item_name: name,
        count: "1",
        uid: pick("uid"),
      }
      if (!rawByPool[pool]) rawByPool[pool] = []
      rawByPool[pool].push(raw)
      count++
      parsedAny = true
    }
    if (count) warnings.push(`工作表「${sheet.name || formatLabel}」识别到${count}条`)
  }
  if (!parsedAny) {
    throw emptyError(`${formatLabel} 里没找到可识别的抽卡记录（工作表：${sheets.map((s) => s.name || "?").join("/") || "无"}）`, warnings)
  }
  const recordsByPool = {}
  for (const [pool, rawList] of Object.entries(rawByPool)) {
    const { recordsByPool: normalized, warnings: w } = normalizeRecordsIntoPools(rawList, { game, pool })
    recordsByPool[pool] = normalized[pool] || []
    warnings.push(...w)
  }
  return makeSection(formatLabel, game, "", recordsByPool, {}, warnings)
}

function parseExcel(buf, options = {}) {
  const sheets = readXlsx(buf)
  if (!sheets.length) throw new Error("Excel 里没有可读的工作表")
  return parseTable(sheets, options, "Excel")
}

function parseCsv(text, options = {}) {
  const rows = parseCsvRows(text)
  if (!rows.length) throw new Error("CSV 是空的")
  // 先按无 sheet 名确定游戏：若无法从池列判断则要求 hint
  const sheet = { name: "", rows }
  const head = findHeaderRow(rows)
  if (head < 0) throw new Error("CSV 里没找到表头（需要「时间」或「名称」列）")
  const cols = fillCols(rows[head] || [])
  if (cols.gacha_type === undefined) {
    throw new Error("CSV 里没有「卡池/跃迁类型」列，认不出记录属于哪个卡池")
  }
  let game = options.gameHint || ""
  if (!game) {
    const pools = new Set()
    const texts = []
    for (const row of rows.slice(head + 1)) {
      const v = String(row?.[cols.gacha_type] ?? "").trim()
      if (!v) continue
      if (/^\d+$/.test(v)) pools.add(v === "400" ? "301" : v)
      else texts.push(v)
    }
    game = inferGameFromPoolTypes(pools) || ""
    if (!game && texts.length) {
      const gsHit = texts.some((t) => poolFromText(t, "gs"))
      const srHit = texts.some((t) => poolFromText(t, "sr"))
      // 只命中一个游戏时才算明确；两边都命中（如「角色」「常驻」）不猜
      if (gsHit && !srHit) game = "gs"
      else if (srHit && !gsHit) game = "sr"
    }
  }
  if (!game) {
    throw new Error("无法判断这份 CSV 是原神还是星铁，请使用 #抽卡记录管理 导入文件 原神 或 #抽卡记录管理 导入文件 星铁")
  }
  return parseTable([sheet], { ...options, gameHint: game }, "CSV")
}

/**
 * 导入入口：根据文件名/内容识别格式并解析
 * @returns {{ format: string, sections: Array<{format,game,uid,lang,timezone?,recordsByPool,warnings?}> }}
 */
export function parseImportFile(buf, fileName = "", options = {}) {
  const name = String(fileName || "")
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || [])
  if (!buffer.length) throw new Error("文件是空的")
  if (buffer.length > 40 * 1024 * 1024) throw new Error("文件太大（超过 40MB）")
  if (/\.xls$/i.test(name)) throw new Error("不支持旧版 .xls，请另存为 .xlsx 或 .csv 后导入")
  const isZip = buffer.length > 1 && buffer[0] === 0x50 && buffer[1] === 0x4b
  if (isZip || /\.xlsx$/i.test(name)) {
    const sections = parseExcel(buffer, options)
    return { format: sections[0]?.format || "Excel", sections }
  }
  const text = buffer.toString("utf8")
  if (/\.(csv|tsv|txt)$/i.test(name) || !/^\s*[[{]/.test(text.replace(/^\uFEFF/, ""))) {
    const sections = parseCsv(text, options)
    return { format: sections[0]?.format || "CSV", sections }
  }
  const sections = parseJsonText(text, options)
  return { format: sections[0]?.format || "JSON", sections }
}

export default { parseImportFile, parseJsonText, parseCsvRows, SUPPORTED_FORMATS }
