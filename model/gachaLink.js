import { withKeyLock } from '../components/asyncLock.js'
import {
  authorizeUserUid, localUidDir, readPoolDir,
  absorbLocalIntoArchive,
} from './gachaArchive.js'
import { isValidUidString } from './gachaFormats/common.js'
import { createGachaUpdateLog, localHistoryNotice } from './gachaUpdate.js'
import { createGachaRecordLog } from './gachaRecord.js'

const warn = message => globalThis.Bot?.logger?.warn?.(`[抽卡归档] ${message}`)

const authorizationFailure = () => ({ receipt: '不支持代发抽卡链接，当前身份未获该角色授权，本次未保存、未归档。请由本人扫码绑定后更新。' })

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

/** 所有游戏的链接均只允许更新发送者已授权的角色，不选择其他身份代发。 */
export async function updateOwnerFromLink({ e, link, GachaLog, rootDir, yamlDir } = {}) {
  const game = link.game
  let probe
  try { probe = await probeLink(GachaLog, link) } catch {
    warn('链接角色确认失败')
  }
  if (!probe) return { receipt: '链接失效、无可确认的角色记录或查询失败，本次未保存、未归档。' }
  const userId = String(e.user_id || '')
  const target = { game, uid: probe.uid, rootDir, yamlDir, userId }
  const authorized = () => authorizeUserUid(target).ok
  if (!authorized()) return authorizationFailure()
  return withKeyLock(`gachaUpdate:${game}:${userId}`, () => withKeyLock(`user:${userId}`, async () => {
    if (!authorized()) return authorizationFailure()
    const assertOwner = () => {
      if (!authorized()) throw new Error('账号授权已变化')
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
      return { receipt: '本地记录异常，更新失败；未覆盖旧文件，本次未归档。' }
    }
    const params = new URLSearchParams(link.params)
    params.set('region', probe.region)
    const ownerEvent = { ...e, user_id: userId, uid: probe.uid, game, isSr: game === 'sr', isAll: false, msg: params.toString() }
    const fetched = new Map()
    const coverageByPool = {}
    let attempted = 0, interrupted = false, historyState
    const UpdateLog = createGachaUpdateLog(GachaLog, {
      target, recoverHistory: true, assertCurrent: assertOwner,
      onAttempt: () => { attempted++ }, onFetched: (pool, coverage) => { fetched.set(pool, new Date().toISOString()); coverageByPool[pool] = coverage },
      onPrepared: state => { historyState = state },
    })
    class OwnerLog extends UpdateLog {
      // 等归档与覆盖摘要落盘后再读取统计，确保与下一次管理/查看使用同一份依据。
      async getLogData() {}
    }
    const readView = async () => {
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
    const notice = localHistoryNotice(historyState)
    const receipt = text => [notice, text].filter(Boolean).join('\n')
    if (!fetched.size) return { receipt: receipt(`${interrupted ? '更新失败，' : ''}未确认任何卡池更新成功，本次未归档。`) }
    const status = `确认更新 ${fetched.size}/${attempted} 个卡池${interrupted ? '（流程中断）' : ''}`
    try {
      assertOwner()
      const result = await absorbLocalIntoArchive({ ...target, fetchedPools: Object.fromEntries(fetched), coverageByPool })
      if (result.totalAfter == null) return { receipt: receipt(`${status}，本地暂无可归档记录，本次未归档。`), data: await readView() }
    } catch {
      warn('本地记录已更新，但归档失败')
      return { receipt: receipt(`${status}，本地更新与归档未全部完成，请私聊盘点核对。归档失败。`), data: await readView() }
    }
    return { receipt: receipt(`${status}\n记录已更新，归档成功。`), data: await readView() }
  }))
}
