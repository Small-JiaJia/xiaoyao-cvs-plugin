/**
 * 极简 xlsx 读取 / 写入（零依赖）
 *
 * 读取思路参考 cchanlan/xhh-TL-modules 的 utils/xlsxReader.js（MIT）：
 * 用 node:zlib 解析 OOXML，只取字符串与数值单元格；不处理公式、样式、日期序列号。
 * 读取侧额外处理 WPS 等工具不写 r="A1" 单元格引用的情况（按列序顺延）。
 * 写入侧只生成最小可用的 inlineStr 工作簿，供抽卡归档导出人工编辑用。
 */

import zlib from "node:zlib"

/** 解开 zip，返回 Map<路径, Buffer> */
export function unzip(buf) {
  const out = new Map()
  let eocd = -1
  const min = Math.max(0, buf.length - 65558)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error("不是有效的 zip / xlsx 文件")

  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen)

    const lnLen = buf.readUInt16LE(localOff + 26)
    const leLen = buf.readUInt16LE(localOff + 28)
    const start = localOff + 30 + lnLen + leLen
    const raw = buf.subarray(start, start + compSize)
    try {
      out.set(name, method === 0 ? raw : zlib.inflateRawSync(raw))
    } catch (err) {
      throw new Error(`解压 ${name} 失败：${err.message}`)
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return out
}

const decodeXml = (s) =>
  String(s ?? "")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")

function readSharedStrings(xml) {
  if (!xml) return []
  return [...xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) =>
    [...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1])).join("")
  )
}

/** A1 / BC12 → 0 基列号；无有效引用时返回 -1 */
function colIndex(ref) {
  const m = /^([A-Z]+)/.exec(ref || "")
  if (!m) return -1
  let n = 0
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

function parseSheet(xml, strings) {
  const rows = []
  for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = []
    let next = 0
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attr = cm[1] || ""
      const body = cm[2] || ""
      const ref = colIndex(/r="([A-Z]+\d+)"/.exec(attr)?.[1])
      const idx = ref >= 0 ? ref : next
      next = idx + 1
      const type = /t="([^"]+)"/.exec(attr)?.[1]
      let v = ""
      if (type === "s") {
        v = strings[Number(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1])] ?? ""
      } else if (type === "inlineStr" || type === "str") {
        v = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1])).join("")
      } else {
        v = decodeXml(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "")
      }
      row[idx] = v
    }
    rows.push(row)
  }
  return rows
}

/** 读 xlsx，返回 [{ name, rows }]，rows 是二维字符串数组 */
export function readXlsx(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf)
  const files = unzip(buf)
  const text = (name) => (files.has(name) ? files.get(name).toString("utf8") : "")
  const strings = readSharedStrings(text("xl/sharedStrings.xml"))

  const rels = new Map()
  for (const m of text("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b([^>]*)>/g)) {
    const id = /Id="([^"]+)"/.exec(m[1])?.[1]
    const target = /Target="([^"]+)"/.exec(m[1])?.[1]
    if (id && target) rels.set(id, target.replace(/^\/?xl\//, "").replace(/^\//, ""))
  }

  const sheets = []
  for (const m of text("xl/workbook.xml").matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const name = /name="([^"]+)"/.exec(m[1])?.[1]
    const rid = /r:id="([^"]+)"/.exec(m[1])?.[1]
    if (!name) continue
    const target = rels.get(rid) || ""
    const candidates = [`xl/${target}`, target, `xl/worksheets/sheet${sheets.length + 1}.xml`]
    const hit = candidates.find((p) => files.has(p))
    if (hit) sheets.push({ name: decodeXml(name), rows: parseSheet(text(hit), strings) })
  }
  return sheets
}

/** CRC32：Node 22+ 自带 zlib.crc32，老版本退化到查表实现 */
let crcTable = null
function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

/** 最小 zip 打包（deflate + UTF-8 文件名） */
function zipEntries(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8")
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8")
    const comp = zlib.deflateRawSync(raw)
    const crc = crc32(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(comp.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, comp)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(comp.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)
    offset += local.length + nameBuf.length + comp.length
  }
  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralBuf, eocd])
}

const escapeXml = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")

function colName(index) {
  let n = index + 1
  let s = ""
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

function safeSheetName(name, used) {
  let base = String(name || "Sheet").replace(/[\\/?*\[\]:]/g, "_").slice(0, 31) || "Sheet"
  let out = base
  let i = 2
  while (used.has(out)) {
    const suffix = `_${i++}`
    out = base.slice(0, 31 - suffix.length) + suffix
  }
  used.add(out)
  return out
}

function sheetXml(rows) {
  const parts = []
  for (let r = 0; r < rows.length; r++) {
    const row = Array.isArray(rows[r]) ? rows[r] : []
    const cells = []
    for (let c = 0; c < row.length; c++) {
      const v = row[c] == null ? "" : String(row[c])
      const ref = `${colName(c)}${r + 1}`
      cells.push(`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(v)}</t></is></c>`)
    }
    parts.push(`<row r="${r + 1}">${cells.join("")}</row>`)
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${parts.join("")}</sheetData></worksheet>`
}

/**
 * 写最小 xlsx。sheets: [{ name, rows: [[...], ...] }]
 * 所有单元格按 inlineStr 文本写入，适合人工编辑/再导入。
 */
export function writeXlsx(sheets) {
  const used = new Set()
  const normalized = (sheets || []).map((s, i) => ({
    name: safeSheetName(s?.name || `Sheet${i + 1}`, used),
    rows: Array.isArray(s?.rows) ? s.rows : [],
  }))
  if (!normalized.length) normalized.push({ name: "Sheet1", rows: [] })

  const entries = []
  const sheetOverrides = normalized.map((s, i) =>
    `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
  ).join("")
  entries.push([
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    sheetOverrides + `</Types>`,
  ])
  entries.push([
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`,
  ])
  const sheetTags = normalized.map((s, i) =>
    `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
  ).join("")
  entries.push([
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>${sheetTags}</sheets></workbook>`,
  ])
  const rels = normalized.map((s, i) =>
    `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
  ).join("")
  entries.push([
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
  ])
  normalized.forEach((s, i) => entries.push([`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s.rows)]))
  return zipEntries(entries)
}

export default { unzip, readXlsx, writeXlsx }
