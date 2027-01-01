import { withKeyLock } from '../components/asyncLock.js'
import {
  resolveGachaOwner, localUidDir, readPoolDir,
  absorbLocalIntoArchive,
} from './gachaArchive.js'
import { isValidUidString } from './gachaFormats/common.js'
import { createGachaUpdateLog, localHistoryNotice } from './gachaUpdate.js'
import { createGachaRecordLog } from './gachaRecord.js'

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
  return withKeyLock(`gachaUpdate:${game}:${userId}`, () => withKeyLock(`user:${userId}`, async () => {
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
    const ownerEvent = { ...e, user_id: userId, uid: probe.uid, game, isSr: game === 'sr', isAll: false, msg: params.toString() }
    // 不继承发送者的用户模型或 runtime，避免宿主借发送者身份选择角色。
    if (delegated) {
      delete ownerEvent.user
      delete ownerEvent.runtime
      ownerEvent.reply = async () => {}
    }
    const fetched = new Map()
    const coverageByPool = {}
    let attempted = 0, interrupted = false, historyState
    const UpdateLog = createGachaUpdateLog(GachaLog, {
      target: { game, uid: probe.uid, userId, rootDir, yamlDir }, recoverHistory: !delegated, assertCurrent: assertOwner,
      onAttempt: () => { attempted++ }, onFetched: (pool, coverage) => { fetched.set(pool, new Date().toISOString()); coverageByPool[pool] = coverage },
      onPrepared: state => { historyState = state },
    })
    class OwnerLog extends UpdateLog {
      // 等归档与覆盖摘要落盘后再读取统计，确保与下一次管理/查看使用同一份依据。
      async getLogData() {}
    }
    const readView = async () => {
      if (delegated) return undefined
      try {
        assertOwner()
        const ViewLog = createGachaRecordLog(GachaLog, { target: { game, uid: probe.uid, userId, rootDir, yamlDir } })
        const data = await new ViewLog({ ...ownerEvent }).getLogData()
        assertOwner()
        return data
      } catch { warn('链接更新统计读取失败'); return undefined }
    }
    try {
      await new OwnerLog(ownerEvent).logUrl()
    } catch {
      interrupted = true
      warn('链接更新流程中断')
    }
    const notice = delegated ? '' : localHistoryNotice(historyState)
    const receipt = text => [notice, text].filter(Boolean).join('\n')
    if (!fetched.size) return { receipt: receipt(`${interrupted ? '更新失败，' : ''}未确认任何卡池更新成功，本次未归档。`) }
    const status = `确认更新 ${fetched.size}/${attempted} 个卡池${interrupted ? '（流程中断）' : ''}`
    try {
      assertOwner()
      const result = await absorbLocalIntoArchive({ ...target, userId, fetchedPools: Object.fromEntries(fetched), coverageByPool })
      if (result.totalAfter == null) return { receipt: receipt(`${status}，本地暂无可归档记录，本次未归档。`), data: await readView() }
    } catch {
      warn('本地记录已更新，但归档失败')
      return { receipt: receipt(`${status}，${subject}本地更新与归档未全部完成，请${subject}私聊盘点核对。归档失败。`), data: await readView() }
    }
    return { receipt: receipt(`${status}\n${delegated ? '已代号主更新记录' : '记录已更新'}，归档成功。${delegated ? '代发者不保存副本。' : ''}`), data: await readView() }
  }))
}
