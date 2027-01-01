import { createHash } from 'node:crypto'
import { sortRecordsDesc, TIME_RE } from './gachaFormats/common.js'

const stamp = time => TIME_RE.test(time || '') ? Date.parse(time.replace(' ', 'T') + 'Z') : NaN

export function officialCoverage(records, { from, to, previousLatest } = {}) {
  if (!Array.isArray(records) || !Number.isFinite(stamp(from)) || !Number.isFinite(stamp(to)) || from > to ||
    records.some(r => !r.id || r._syntheticId || r.xhh_ph || r._xhhPlaceholder || !Number.isFinite(stamp(r.time)))) return null
  const scoped = records.filter(r => r.time >= from && r.time <= to)
  const digest = createHash('sha256').update(scoped.map(r => `${r.id}\t${r.time}`).sort().join('\n')).digest('hex')
  return { basis: 'official-year-v1', from, to, count: scoped.length, digest,
    ...(Number.isFinite(stamp(previousLatest)) && previousLatest < from ? { previousLatest } : {}) }
}

export function queryCoverage(records, { startedAt, finishedAt, timezone = 8, previousLatest } = {}) {
  const start = new Date(startedAt).getTime(), end = new Date(finishedAt).getTime()
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start ||
    !Number.isInteger(timezone) || timezone < -12 || timezone > 14) return null
  const local = ms => new Date(ms + timezone * 3600000)
  const lower = local(Math.ceil(end / 1000) * 1000)
  const month = lower.getUTCMonth(), day = lower.getUTCDate()
  lower.setUTCDate(1)
  lower.setUTCFullYear(lower.getUTCFullYear() - 1)
  lower.setUTCDate(Math.min(day, new Date(Date.UTC(lower.getUTCFullYear(), month + 1, 0)).getUTCDate()))
  const format = date => date.toISOString().slice(0, 19).replace('T', ' ')
  // 分页期间窗口也会移动：下界取完成时间，上界取开始时间，不把查询耗时冒充已核实范围。
  return officialCoverage(records, { from: format(lower), to: format(local(start)), previousLatest })
}

export function normalizeCoverage(ranges) {
  return (Array.isArray(ranges) ? ranges : []).filter(r => r?.basis === 'official-year-v1' && Number.isFinite(stamp(r.from)) &&
    Number.isFinite(stamp(r.to)) && r.from <= r.to && Number.isInteger(r.count) && r.count >= 0 && /^[a-f0-9]{64}$/.test(r.digest))
    .map(({ basis, from, to, count, digest, previousLatest }) => ({ basis, from, to, count, digest,
      ...(Number.isFinite(stamp(previousLatest)) && previousLatest < from ? { previousLatest } : {}) }))
}

function matchesCoverage(records, range) {
  const local = officialCoverage(records.filter(r => r.time >= range.from && r.time <= range.to), range)
  return local?.count === range.count && local.digest === range.digest
}

function mergeWindows(ranges) {
  const merged = []
  for (const range of [...ranges].sort((a, b) => a.from.localeCompare(b.from))) {
    const previous = merged.at(-1)
    if (previous && stamp(range.from) <= stamp(previous.to) + 1000) {
      if (range.to > previous.to) previous.to = range.to
    } else merged.push({ from: range.from, to: range.to })
  }
  return merged
}

export function appendCoverage(previous, incoming, records) {
  const ranges = new Map()
  for (const range of normalizeCoverage([...normalizeCoverage(previous), ...normalizeCoverage(incoming)])) {
    const key = `${range.from}:${range.to}:${range.digest}`
    const previousLatest = [ranges.get(key)?.previousLatest, range.previousLatest].filter(Boolean).sort().at(-1)
    ranges.delete(key)
    ranges.set(key, { ...range, ...(previousLatest ? { previousLatest } : {}) })
  }
  const all = [...ranges.values()]
  if (!Array.isArray(records)) return all
  const valid = all.filter(range => matchesCoverage(records, range))
  const rejected = all.filter(range => !valid.includes(range))
  // 只合并真正衔接的窗口；不按次数淘汰旧凭据，否则多年历史会再次变成无法核实。
  return [...rejected, ...mergeWindows(valid).map(range => {
    const previousLatest = valid.filter(r => r.from >= range.from && r.to <= range.to)
      .map(r => r.previousLatest).filter(time => time && time < range.from).sort().at(-1)
    return officialCoverage(records.filter(r => r.time >= range.from && r.time <= range.to), { ...range, previousLatest })
  })]
    .sort((a, b) => a.from.localeCompare(b.from))
}

export function analyseGachaHistory(records, { coverage = [] } = {}) {
  const rows = sortRecordsDesc(records.filter(r => !r.xhh_ph && !r._xhhPlaceholder))
  const valid = normalizeCoverage(coverage).filter(range => matchesCoverage(rows, range))
  const confirmed = mergeWindows(valid)
  const candidates = confirmed.slice(1).map((range, i) => ({ from: confirmed[i].to, to: range.from }))
  const times = new Set(rows.map(row => row.time))
  for (const range of valid) {
    if (times.has(range.previousLatest)) candidates.push({ from: range.previousLatest, to: range.from })
  }
  // 只分析查询交接留下的空白；窗口外的既有历史本身不构成断档证据。
  const uncovered = []
  for (const candidate of candidates) {
    let cursor = candidate.from
    for (const range of confirmed) {
      if (range.to <= cursor) continue
      if (range.from >= candidate.to) break
      if (range.from > cursor) uncovered.push({ from: cursor, to: range.from })
      if (range.to > cursor) cursor = range.to
      if (cursor >= candidate.to) break
    }
    if (cursor < candidate.to) uncovered.push({ from: cursor, to: candidate.to })
  }
  const gaps = mergeWindows(uncovered).filter(range => stamp(range.to) - stamp(range.from) > 1000)
    .map(range => ({ ...range, boundary: rows.filter(row => row.time >= range.to).length }))
  gaps.sort((a, b) => a.boundary - b.boundary)
  const crossesGap = (newest, oldest) => gaps.some(g => newest > g.from && oldest < g.to)
  function intervals(rank) {
    const indexes = rows.flatMap((r, i) => String(r.rank_type) === String(rank) ? [i] : [])
    return indexes.map((index, i) => {
      const end = indexes[i + 1] ?? rows.length
      const oldest = rows[end]?.time || rows.at(-1)?.time
      return { index, num: end - index, uncertain: crossesGap(rows[index].time, oldest) }
    })
  }
  const five = intervals(5), four = intervals(4)
  return { rows, gaps, five, four,
    noFiveUncertain: gaps.some(g => g.to > (rows[five[0]?.index]?.time || rows.at(-1)?.time)),
    noFourUncertain: gaps.some(g => g.to > (rows[four[0]?.index]?.time || rows.at(-1)?.time)),
  }
}

export function presentGachaHistory(view, analysis) {
  if (!analysis.gaps.length) return { ...view, gaps: [] }
  const average = list => {
    const complete = list.filter(r => !r.uncertain)
    return complete.length ? Math.round(complete.reduce((n, r) => n + r.num, 0) / complete.length) : '??'
  }
  const completeFive = analysis.five.filter(r => !r.uncertain).map(r => r.num)
  const replace = {
    '五星平均': average(analysis.five), '四星平均': average(analysis.four),
    '最非': completeFive.length ? Math.max(...completeFive) : '??',
    '最欧': completeFive.length ? Math.min(...completeFive) : '??',
    '小保底不歪': '??', 'UP平均': '??', 'UP花费星琼': '??', 'UP花费原石': '??',
  }
  if (analysis.noFiveUncertain) replace['未出五星'] = '??'
  if (analysis.noFourUncertain) replace['未出四星'] = '??'
  const gaps = analysis.gaps.map(({ from, to }) => ({ from, to }))
  const fiveLog = []
  const addGap = gap => fiveLog.push({ isGap: true, from: gap.from.slice(0, 10), to: gap.to.slice(0, 10) })
  for (const gap of analysis.gaps.filter(g => g.boundary <= (analysis.five[0]?.index ?? Infinity))) addGap(gap)
  for (const [i, card] of view.fiveLog.entries()) {
    const interval = analysis.five[i]
    fiveLog.push({ ...card, uncertain: Boolean(interval?.uncertain) })
    if (interval) {
      const end = analysis.five[i + 1]?.index ?? analysis.rows.length
      for (const gap of analysis.gaps.filter(g => g.boundary > interval.index && g.boundary <= end)) addGap(gap)
    }
  }
  return { ...view, gaps, fiveLog,
    line: view.line.map(line => line.map(item => Object.hasOwn(replace, item.lable)
      ? { ...item, num: replace[item.lable], ...(replace[item.lable] === '??' ? { unit: '', color: '' } : {}) } : item)),
  }
}
