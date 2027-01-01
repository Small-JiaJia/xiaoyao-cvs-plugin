/**
 * 抽卡记录 canonical 记录模型与格式无关的公共规则
 *
 * 所有导入格式先转成 canonical 记录，再进入 gachaArchive 的合并/校验。
 * 不依赖框架全局；物品目录仅在实际归一时按需读取，import 阶段无 IO。
 */

import { knownItemType } from './items.js'

export const GAMES = ["gs", "sr"]

export const GS_STANDARD_POOLS = new Set(["100", "200", "301", "302", "500"])
export const GS_UGC_POOLS = new Set(["1000", "2000"])
export const SR_POOLS = new Set(["1", "2", "11", "12", "21", "22"])

export const TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/

const RANK_WORDS = { 三: "3", 四: "4", 五: "5" }

/** 把数字或「五星 / 5星 / ★5」等统一成字符串数字 */
export function normalizeRank(v) {
  const s = String(v ?? "").trim()
  if (!s) return ""
  const m = /\d/.exec(s)
  if (m) return m[0]
  for (const [word, n] of Object.entries(RANK_WORDS)) if (s.includes(word)) return n
  const star = /[★✦]\s*(\d)/.exec(s)
  if (star) return star[1]
  return ""
}

function pad2(n) {
  const s = String(n)
  return s.length < 2 ? `0${s}` : s
}

/**
 * 归一时间为 UIGF/SRGF 要求的 `YYYY-MM-DD HH:mm:ss`
 * - 保留米游社服务器本地时间语义，不做时区换算；
 * - 兼容 2024/1/2 10:03 这种表格里常见的非补零写法；
 * - Excel 日期序列号不是文本时间，明确报错让用户转成文本，不猜时区。
 */
export function normalizeTime(raw) {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) throw new Error("时间无效")
    return `${raw.getFullYear()}-${pad2(raw.getMonth() + 1)}-${pad2(raw.getDate())} ` +
      `${pad2(raw.getHours())}:${pad2(raw.getMinutes())}:${pad2(raw.getSeconds())}`
  }
  const text = String(raw ?? "").trim()
  if (!text) throw new Error("缺少时间")
  if (/^\d+(\.\d+)?$/.test(text)) {
    throw new Error("时间列是 Excel 日期序列号或纯数字，请在 Excel 里改成文本时间（如 2025-01-01 12:00:00）后重试")
  }
  if (TIME_RE.test(text)) return text
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text)
  if (!m) throw new Error(`时间格式无法识别：${text}`)
  return `${m[1]}-${pad2(m[2])}-${pad2(m[3])} ${pad2(m[4])}:${m[5]}:${m[6] ?? "00"}`
}

export function isValidUidString(uid) {
  return /^\d{6,12}$/.test(String(uid ?? "").trim())
}

/** 卡池文字/数字 → 池文件编号 */
export function poolFromText(text, game) {
  // 兼容本插件表格导出时的兜底标签，不给未知编号指定游戏或卡池含义。
  const raw = String(text ?? "").trim().replace(/^卡池(?=\d+$)/, '')
  if (!raw) return ""
  if (/^\d+$/.test(raw)) {
    if (game === "gs") return raw === "400" ? "301" : raw
    return raw
  }
  if (game === "sr") {
    if (/联动.*角色|角色.*联动|collab.*(char|avatar)/i.test(raw)) return "21"
    if (/联动.*(光锥|武器)|(光锥|武器).*联动|collab.*(light|weapon|cone)/i.test(raw)) return "22"
    if (/角色|avatar|character/i.test(raw)) return "11"
    if (/光锥|武器|weapon|cone/i.test(raw)) return "12"
    if (/常驻|群星|stellar|standard|regular/i.test(raw)) return "1"
    if (/新手|departure|beginner/i.test(raw)) return "2"
    return ""
  }
  // 原神
  if (/颂愿|奇域/.test(raw)) {
    if (/活动/.test(raw)) return "2000"
    if (/常驻/.test(raw)) return "1000"
  }
  if (/集录/.test(raw)) return "500"
  if (/新手/.test(raw)) return "100"
  if (/常驻|群星|standard|regular/i.test(raw)) return "200"
  if (/武器|weapon/i.test(raw)) return "302"
  if (/角色|up|祈愿|avatar|character/i.test(raw)) return "301"
  return ""
}

/** 用池编号集合判断游戏；无法唯一判断时返回 null */
export function inferGameFromPoolTypes(pools) {
  const set = new Set([...pools].map(String))
  if (!set.size) return null
  let gsHit = false
  let srHit = false
  for (const p of set) {
    if (GS_STANDARD_POOLS.has(p) || GS_UGC_POOLS.has(p)) gsHit = true
    else if (SR_POOLS.has(p)) srHit = true
    else return null
  }
  if (gsHit && !srHit) return "gs"
  if (srHit && !gsHit) return "sr"
  return null
}

function resolvePool(record, ctx) {
  const game = ctx.game
  if (ctx.pool) return { pool: String(ctx.pool), ugc: !!ctx.ugc }
  if (ctx.ugc) {
    const op = String(record.op_gacha_type ?? record.gacha_type ?? "").trim()
    if (op === "1000") return { pool: "1000", ugc: true }
    if (op === "2000" || /^200\d+$/.test(op)) return { pool: "2000", ugc: true }
    if (op) return { pool: op.startsWith("1") ? "1000" : "2000", ugc: true }
    return { pool: "", ugc: true }
  }
  if (game === "gs") {
    let pool = String(record.uigf_gacha_type ?? "").trim()
    if (!pool) {
      const gt = String(record.gacha_type ?? "").trim()
      pool = gt === "400" ? "301" : gt
    }
    if (pool === "400") pool = "301"
    return { pool, ugc: GS_UGC_POOLS.has(pool) }
  }
  // 星铁
  const pool = String(record.uigf_gacha_type ?? record.gacha_type ?? "").trim()
  return { pool, ugc: false }
}

function normalizeItemType(record, { game, pool, resolveItemType } = {}) {
  const supported = game === 'gs' ? GS_STANDARD_POOLS : game === 'sr' ? SR_POOLS : null
  if (!supported?.has(String(pool)) || !['', '角色', '武器', '光锥'].includes(record.item_type)) return record.item_type
  const type = (resolveItemType || knownItemType)(record, game)
  return (game === 'gs' ? ['角色', '武器'] : ['角色', '光锥']).includes(type) ? type : record.item_type
}

/**
 * 把某个格式解析出来的原始记录数组归一成 canonical，并按池分桶
 * @returns {{ recordsByPool: Object<string, object[]>, warnings: string[] }}
 */
export function normalizeRecordsIntoPools(rawList, ctx = {}) {
  const game = ctx.game === "sr" ? "sr" : "gs"
  const recordsByPool = {}
  const warnings = []
  let index = 0
  for (const original of rawList || []) {
    index++
    if (!original || typeof original !== "object" || Array.isArray(original)) {
      warnings.push(`第${index}条不是对象，已跳过`)
      continue
    }
    if (original.xhh_ph || original._xhhPlaceholder) {
      warnings.push(`第${index}条是第三方占位记录，已跳过`)
      continue
    }
    const rowUid = String(original.uid ?? '').trim()
    if (ctx.uid && rowUid && rowUid !== String(ctx.uid).trim()) {
      warnings.push(`第${index}条 UID 与分段不符，已跳过`)
      continue
    }
    let poolInfo
    try {
      poolInfo = resolvePool(original, { ...ctx, game })
    } catch (err) {
      warnings.push(`第${index}条卡池解析失败：${err.message}`)
      continue
    }
    let { pool, ugc } = poolInfo
    if (!pool && ctx.pool) pool = String(ctx.pool)
    if (!/^\d+$/.test(pool)) {
      warnings.push(`第${index}条缺少卡池类型，已跳过`)
      continue
    }
    let time
    try {
      time = normalizeTime(original.time)
    } catch (err) {
      warnings.push(`第${index}条${err.message}，已跳过`)
      continue
    }
    const name = String(original.name ?? original.item_name ?? "").trim()
    const itemId = String(original.item_id ?? "").trim()
    if (!name && !itemId) {
      warnings.push(`第${index}条缺少名称与物品ID，已跳过`)
      continue
    }
    const id = String(original.id ?? "").trim()
    const out = { ...original }
    out.id = id
    out.time = time
    out.name = name
    out.item_type = String(original.item_type ?? "").trim()
    out.rank_type = normalizeRank(original.rank_type)
    out.count = String(original.count ?? "1")
    out.gacha_type = String(original.gacha_type ?? (pool === "301" && game === "gs" ? "301" : pool))
    out.item_id = itemId
    out.lang = String(original.lang || ctx.lang || "zh-cn")
    out.uid = rowUid || String(ctx.uid || '').trim()
    out.item_type = normalizeItemType(out, { ...ctx, game, pool })
    if (ugc || original.item_name !== undefined) out.item_name = String(original.item_name ?? name)
    if (game === "gs" && !ugc) {
      out.uigf_gacha_type = pool
    } else if (original.uigf_gacha_type !== undefined) {
      out.uigf_gacha_type = String(original.uigf_gacha_type)
    }
    if (!recordsByPool[pool]) recordsByPool[pool] = []
    recordsByPool[pool].push(out)
  }
  assignSyntheticIds(recordsByPool)
  return { recordsByPool, warnings }
}

function timeMs(time) {
  const ms = Date.parse(String(time || "").replace(/-/g, "/"))
  return Number.isFinite(ms) ? ms : 0
}

/**
 * 无 id 记录生成可排序的伪数字 id：秒*1e9 + 同秒递减序号
 * - 同一文件重复导入结果稳定（文件是倒序/升序先统一为倒序再分配）；
 * - 标记 `_syntheticId: true`，导出标准格式时可按需剥离/说明内部字段。
 */
export function assignSyntheticIds(recordsByPool) {
  for (const [pool, list] of Object.entries(recordsByPool || {})) {
    if (!Array.isArray(list) || !list.length) continue
    const times = list.map((r) => timeMs(r.time)).filter(Boolean)
    if (times.length > 1 && times[0] < times[times.length - 1]) list.reverse()
    const seqMap = new Map()
    const used = new Set(list.filter((r) => r.id).map((r) => String(r.id)))
    for (const r of list) {
      if (r.id) continue
      const ms = timeMs(r.time)
      if (!ms) continue
      const sec = Math.floor(ms / 1000)
      let n = seqMap.has(sec) ? seqMap.get(sec) : 999999999
      let id
      do {
        id = (BigInt(sec) * 1000000000n + BigInt(n)).toString()
        n--
      } while (used.has(id))
      seqMap.set(sec, n)
      used.add(id)
      r.id = id
      r._syntheticId = true
    }
  }
  return recordsByPool
}

/** 跨来源判重指纹（用于无 id 记录与官方 id 记录之间的一对一匹配） */
export function recordFingerprint(record) {
  const time = String(record?.time || "")
  const name = String(record?.name ?? record?.item_name ?? "").trim()
  const itemId = String(record?.item_id || "").trim()
  return `${time}|${name || itemId}`
}

/** 字段完整度评分：同 id 冲突时优先保留字段更全/原始接口形态的那条 */
export function recordRichness(record) {
  const fields = [
    "uid", "gacha_id", "gacha_type", "uigf_gacha_type", "item_id", "count",
    "time", "name", "item_name", "lang", "item_type", "rank_type",
    "op_gacha_type", "schedule_id", "is_up", "region",
  ]
  let score = 0
  for (const k of fields) {
    if (record?.[k] !== undefined && record?.[k] !== "") score++
  }
  if (record && !record._syntheticId) score += 2
  score += Object.keys(record || {}).length * 0.01
  return score
}

/** 按 time 降序、同秒 id 数值降序排序（返回新数组） */
export function sortRecordsDesc(records) {
  return [...(records || [])].sort((a, b) => {
    const ta = String(a?.time || "")
    const tb = String(b?.time || "")
    if (ta !== tb) return ta < tb ? 1 : -1
    const ia = String(a?.id || "")
    const ib = String(b?.id || "")
    if (ia.length !== ib.length) return ib.length - ia.length
    if (ia !== ib) return ia < ib ? 1 : -1
    return 0
  })
}

export function sortRecordsAsc(records) {
  return sortRecordsDesc(records).reverse()
}

/** 校验记录数组的基本完整性（写归档前） */
export function validateRecordList(list, label = "记录") {
  if (!Array.isArray(list)) throw new Error(`${label}不是数组`)
  const ids = new Set()
  for (const r of list) {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error(`${label}含非法条目`)
    const id = String(r.id ?? "").trim()
    if (!id) throw new Error(`${label}存在缺少 id 的记录`)
    if (ids.has(id)) {
      const error = new Error(`${label}存在重复 id`)
      error.code = 'DUPLICATE_GACHA_ID'
      throw error
    }
    ids.add(id)
    const time = String(r.time ?? "")
    if (!TIME_RE.test(time)) throw new Error(`${label}存在非法时间：${id}`)
  }
  return true
}

/** 给存档/从本地读取的记录做 canonical 归一（不改 uid/未知字段） */
export function normalizeStoredRecord(record, ctx = {}) {
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("记录不是对象")
  const id = String(record.id ?? "").trim()
  if (!id) throw new Error("记录缺少 id")
  const time = normalizeTime(record.time)
  const game = ctx.game === "sr" ? "sr" : "gs"
  const pool = String(ctx.pool || "")
  const out = { ...record, id, time }
  out.name = String(record.name ?? record.item_name ?? "").trim()
  if (game === "sr" || record.item_name !== undefined) {
    out.item_name = String(record.item_name ?? record.name ?? "")
  }
  out.item_type = String(record.item_type ?? "")
  out.rank_type = normalizeRank(record.rank_type)
  out.count = String(record.count ?? "1")
  out.gacha_type = String(record.gacha_type ?? pool)
  out.item_id = String(record.item_id ?? "")
  out.lang = String(record.lang || "zh-cn")
  out.item_type = normalizeItemType(out, { ...ctx, game, pool })
  if (game === "gs" && !GS_UGC_POOLS.has(pool)) {
    out.uigf_gacha_type = String(record.uigf_gacha_type || pool)
  } else if (record.uigf_gacha_type !== undefined) {
    out.uigf_gacha_type = String(record.uigf_gacha_type)
  }
  return out
}
