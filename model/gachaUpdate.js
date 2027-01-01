import path from 'node:path'
import {
  localUidDir, readPoolDir, atomicWriteJson, mergeImportedRecords, prepareGachaUpdate,
} from './gachaArchive.js'
import { normalizeStoredRecord, validateRecordList } from './gachaFormats/common.js'
import { createGachaRecordLog } from './gachaRecord.js'
import { queryCoverage } from './gachaHistory.js'

/** 在宿主已验证的拉取逻辑外补上本机恢复、完整分页与原子合并；不改宿主源码。 */
export function createGachaUpdateLog(Host, { target, recoverHistory, assertCurrent, onAttempt, onFetched, onPrepared,
  verifiedAuthkey = false, cache = globalThis.redis, now = () => new Date() }) {
  const dir = localUidDir(target.game, target.userId, target.uid, target)
  const readLocal = () => readPoolDir(dir, { ...target, strict: true }).pools
  return class extends createGachaRecordLog(Host, { target }) {
    constructor(event) {
      super(event)
      this.path = path.dirname(dir) + path.sep
    }
    async checkUrl(param) {
      if (!verifiedAuthkey) return super.checkUrl(param)
      assertCurrent()
      const reply = this.e.reply
      this.checkingVerifiedAuthkey = true
      this.e.reply = (...args) => this.emptyVerifiedAuthkey && args[0] === '暂无数据，请等待记录后再查询'
        ? Promise.resolve() : reply.apply(this.e, args)
      try {
        const result = await super.checkUrl(param)
        if (result || !this.emptyVerifiedAuthkey) return result
        assertCurrent()
        // 仅自有凭据换出的 authkey 已确认目标角色；单独链接缺少 UID 时仍不得猜测。
        await cache.setEx(this.uidKey, 3600 * 24 * 30, target.uid)
        await cache.setEx(`${this.urlKey}${target.uid}`, 86400, param.authkey)
        return true
      } finally {
        this.e.reply = reply
        delete this.checkingVerifiedAuthkey
        delete this.emptyVerifiedAuthkey
      }
    }
    async logApi(...args) {
      const response = await super.logApi(...args)
      const list = response?.data?.list
      if (this.queryAttempt && response?.retcode === 0 && !Array.isArray(list)) throw new Error('接口记录格式异常')
      if (response?.retcode === 0 && Array.isArray(list) && list.some(row => String(row?.uid || '') !== target.uid)) {
        throw new Error('接口角色不匹配')
      }
      if (this.checkingVerifiedAuthkey) {
        this.emptyVerifiedAuthkey = response?.retcode === 0 && Array.isArray(list) && list.length === 0 &&
          args[0]?.region === this.getServer()
      }
      if (this.queryAttempt && response?.retcode === 0 && Array.isArray(list) && list.length === 0 && !args[0]?.page) {
        this.queryAttempt.empty = true
        if (this.fetchFullLog) this.captureCoverage([])
      }
      return response
    }
    captureCoverage(rows) {
      const prefix = target.uid.slice(0, -8)
      const timezone = prefix === '6' ? -5 : prefix === '7' ? 1 : 8
      const range = queryCoverage(rows, { startedAt: this.queryAttempt.startedAt, finishedAt: now(), timezone,
        previousLatest: this.queryAttempt.previousLatest })
      if (range) this.officialCoverageByPool[String(this.type)] = [range]
    }
    async updateLog(...args) {
      assertCurrent()
      if (String(this.uid) !== target.uid) throw new Error('更新角色不匹配')
      if (!this.historyState) {
        this.historyState = recoverHistory ? await prepareGachaUpdate(target) : { ok: true, added: 0, skippedSources: 0 }
        if (!this.historyState.ok) throw new Error('账号授权未确认')
        await onPrepared?.(this.historyState)
      }
      onAttempt?.()
      const previousFullLog = this.fetchFullLog
      const pool = String(this.type)
      this.officialCoverageByPool ||= {}
      delete this.officialCoverageByPool[pool]
      const previousLatest = (readLocal()[pool] || []).filter(row => !row.xhh_ph && !row._xhhPlaceholder)
        .reduce((latest, row) => row.time > latest ? row.time : latest, '')
      this.queryAttempt = { startedAt: now(), empty: false, previousLatest }
      try {
        if (recoverHistory) this.fetchFullLog = true
        let result = await super.updateLog(...args)
        // 宿主把首个成功空页当失败；空结果已完整核实，仍需保存查询覆盖凭据。
        if (!result && this.queryAttempt.empty) result = { num: 0 }
        assertCurrent()
        if (Number.isInteger(result?.num) && result.num >= 0) onFetched?.(pool, this.officialCoverageByPool[pool] || [])
        return result
      } finally {
        this.fetchFullLog = previousFullLog
        delete this.queryAttempt
      }
    }
    async getAllLog(...args) {
      const result = await super.getAllLog(...args)
      if ((args[2] ?? 1) === 1 && this.fetchFullLog && result?.hasErr === false && this.queryAttempt) {
        this.captureCoverage(result.list)
      }
      return result
    }
    readJson() {
      const list = readLocal()[String(this.type)] || []
      // 本人更新必须查完官方可返回的全部页，不能因一个已知 ID 漏掉中间缺段。
      return { list, ids: new Map(recoverHistory ? [] : list.map(row => [String(row.id), row.id])) }
    }
    mergeGachaData(remote, local) {
      return mergeImportedRecords(local, remote)
    }
    writeJson(rows) {
      assertCurrent()
      const pool = String(this.type)
      if (!/^\d+$/.test(pool) || pool === target.uid) throw new Error('卡池编号错误')
      const incoming = rows.map(row => normalizeStoredRecord(row, { ...target, pool }))
      if (incoming.some(row => row.uid && String(row.uid) !== target.uid)) throw new Error('写入角色不匹配')
      validateRecordList(incoming, '更新记录')
      const local = readPoolDir(dir, { ...target, strict: true })
      const before = local.pools[pool] || []
      const merged = mergeImportedRecords(before, incoming)
      validateRecordList(merged, '合并记录')
      if (merged.length < before.length) throw new Error('合并后条数减少')
      if (JSON.stringify(merged) !== JSON.stringify(before) || local.correctedPools.includes(pool)) atomicWriteJson(path.join(dir, `${pool}.json`), merged)
    }
  }
}

export function localHistoryNotice(state, { includeEmpty = false } = {}) {
  return [state?.added > 0 ? `已向本地补入 ${state.added} 条历史记录。`
    : includeEmpty && state?.added === 0 ? '本地历史记录已核对，本次没有新增记录。' : '',
    state?.skippedSources > 0 ? '部分历史文件无法读取，已跳过；请保留原文件并检查。' : ''].filter(Boolean).join('\n')
}
