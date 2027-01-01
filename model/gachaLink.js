import path from 'node:path'
import { withKeyLock } from '../components/asyncLock.js'
import {
  resolveGachaOwner, localUidDir, readPoolDir, atomicWriteJson,
  mergeImportedRecords, absorbLocalIntoArchive,
} from './gachaArchive.js'
import { isValidUidString, normalizeStoredRecord, validateRecordList } from './gachaFormats/common.js'

const warn = message => globalThis.Bot?.logger?.warn?.(`[抽卡归档] ${message}`)

function ownerFailure(reason) {
  return reason === 'owner_ambiguous'
    ? '该角色存在多个已验证身份，无法唯一确定号主，本次未保存。请由号主使用自己的更新命令。'
    : '未找到该角色唯一的已授权身份，本次未保存。请号主先扫码绑定账号。'
}

async function probeLink(GachaLog, link) {
  // 不调用 checkUrl/logUrl：宿主这两个方法会缓存身份或写本地记录。
  const probe = new GachaLog({ user_id: 'gacha-probe', isSr: link.game === 'sr', msg: link.params, reply: async () => {} })
  const params = probe.dealUrl(link.params)
  if (!params) return null
  const regions = params.region ? [params.region] : link.game === 'sr'
    ? ['prod_gf_cn', 'prod_official_usa'] : ['cn_gf01', 'os_usa']
  for (const region of regions) {
    const response = await probe.logApi({ size: 6, authkey: params.authkey, region })
    const list = response?.data?.list
    if (response?.retcode !== 0 || !Array.isArray(list) || !list.length) continue
    const uid = String(list[0]?.uid || '')
    if (!isValidUidString(uid) || list.some(row => String(row?.uid || '') !== uid)) return null
    return { uid, region }
  }
  return null
}

/** 链接仅提供拉取会话；目标由当前归属确定，代发者不获得副本或历史查询权。 */
export async function updateOwnerFromLink({ e, link, GachaLog, rootDir, yamlDir } = {}) {
  const game = link.game
  let probe
  try { probe = await probeLink(GachaLog, link) } catch {
    warn('链接角色确认失败')
  }
  if (!probe) return { receipt: '链接失效、无可确认的角色记录或查询失败，本次未保存、未归档。' }
  const target = { game, uid: probe.uid, rootDir, yamlDir, preferredUserId: String(e.user_id) }
  const owner = resolveGachaOwner(target)
  if (!owner.ok) return { receipt: ownerFailure(owner.reason) }
  const userId = owner.userId
  const delegated = String(e.user_id) !== userId
  const subject = delegated ? '号主' : ''
  return withKeyLock(`gachaUpdate:${game}:${userId}`, async () => {
    const current = resolveGachaOwner(target)
    if (!current.ok || current.userId !== userId) return { receipt: ownerFailure(current.reason) }
    const assertOwner = () => {
      const resolved = resolveGachaOwner(target)
      if (!resolved.ok || resolved.userId !== userId) throw new Error('归属发生变化')
    }
    const dir = localUidDir(game, userId, probe.uid, { rootDir })
    const readLocal = () => {
      const local = readPoolDir(dir, { game, uid: probe.uid, strict: true })
      for (const list of Object.values(local.pools)) {
        if (list.some(row => row.uid && String(row.uid) !== probe.uid)) throw new Error('本地角色不匹配')
      }
      return local
    }
    try { readLocal() } catch {
      warn('本地旧记录无法读取，停止链接更新')
      return { receipt: `${subject}本地记录异常，更新失败；未覆盖旧文件，本次未归档。` }
    }
    const params = new URLSearchParams(link.params)
    params.set('region', probe.region)
    const ownerEvent = { ...e, user_id: userId, uid: probe.uid, isSr: game === 'sr', msg: params.toString() }
    // 不继承发送者的用户模型或 runtime，避免宿主借发送者身份选择角色。
    if (delegated) {
      delete ownerEvent.user
      delete ownerEvent.runtime
      ownerEvent.reply = async () => {}
    }
    const fetched = new Map()
    let attempted = 0, interrupted = false, data
    class OwnerLog extends GachaLog {
      constructor(event) {
        super(event)
        this.path = path.dirname(dir) + path.sep
      }
      async logApi(...args) {
        const response = await super.logApi(...args)
        const list = response?.data?.list
        if (response?.retcode === 0 && Array.isArray(list) && list.some(row => String(row?.uid || '') !== probe.uid)) {
          throw new Error('接口角色发生变化')
        }
        return response
      }
      async updateLog(...args) {
        assertOwner()
        attempted++
        const result = await super.updateLog(...args)
        if (String(this.uid) === probe.uid && Number.isInteger(result?.num) && result.num >= 0) {
          fetched.set(String(this.type), new Date().toISOString())
        }
        return result
      }
      readJson() {
        const list = readLocal().pools[String(this.type)] || []
        return { list, ids: new Map(list.map(row => [String(row.id), row.id])) }
      }
      writeJson(rows) {
        assertOwner()
        const pool = String(this.type)
        if (!/^\d+$/.test(pool) || pool === probe.uid) throw new Error('卡池编号错误')
        const ctx = { game, uid: probe.uid, pool }
        const incoming = rows.map(row => normalizeStoredRecord(row, ctx))
        if (incoming.some(row => row.uid && String(row.uid) !== probe.uid)) throw new Error('写入角色不匹配')
        validateRecordList(incoming, '链接记录')
        // 网络等待期间可能发生手动同步，写入时重读并取并集，不能覆盖刚补回的历史。
        const before = readLocal().pools[pool] || []
        const merged = mergeImportedRecords(before, incoming)
        validateRecordList(merged, '号主记录')
        if (merged.length < before.length) throw new Error('合并后条数减少')
        atomicWriteJson(path.join(dir, `${pool}.json`), merged)
      }
      async getLogData(...args) {
        if (!delegated) return super.getLogData(...args)
      }
    }
    try {
      const result = await new OwnerLog(ownerEvent).logUrl()
      if (!delegated) data = result
    } catch {
      interrupted = true
      warn('链接更新流程中断')
    }
    if (!fetched.size) return { receipt: '未确认任何卡池更新成功，本次未归档。' }
    const status = `确认更新 ${fetched.size}/${attempted} 个卡池${interrupted ? '（流程中断）' : ''}`
    try {
      assertOwner()
      const result = await absorbLocalIntoArchive({ ...target, userId, fetchedPools: Object.fromEntries(fetched) })
      if (result.totalAfter == null) return { receipt: `${status}，本地暂无可归档记录，本次未归档。`, data }
    } catch {
      warn('本地记录已更新，但归档失败')
      return { receipt: `${status}，${subject}本地更新与归档未全部完成，请${subject}私聊盘点核对。归档失败。`, data }
    }
    return { receipt: `${status}\n${delegated ? '已代号主更新记录' : '记录已更新'}，归档成功。${delegated ? '代发者不保存副本。' : ''}`, data }
  })
}
