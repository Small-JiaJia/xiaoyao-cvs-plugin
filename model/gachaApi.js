import fetch from 'node-fetch'

const recordFields = ['uid', 'id', 'gacha_id', 'gacha_type', 'uigf_gacha_type', 'item_id', 'count', 'time',
  'name', 'item_name', 'item_type', 'rank_type', 'lang']

/** 隔离宿主的网络异常日志与响应 message，不修改宿主或全局 logger。 */
export function createPrivateGachaLog(Host) {
  return class extends Host {
    async logApi(param) {
      const sr = Boolean(this.e.isSr)
      const domestic = (sr ? ['prod_gf_cn', 'prod_qd_cn'] : ['cn_gf01', 'cn_qd01']).includes(param.region)
      const service = sr ? 'hkrpg' : 'hk4e'
      const origin = domestic ? `https://public-operation-${service}.mihoyo.com`
        : `https://public-operation-${service}-sg.hoyoverse.com`
      const method = sr && [21, 22].includes(Number(param.gacha_type)) ? 'getLdGachaLog' : 'getGachaLog'
      const url = new URL(sr ? `/common/gacha_record/api/${method}` : '/gacha_info/api/getGachaLog', origin)
      url.search = new URLSearchParams({ authkey_ver: 1, lang: 'zh-cn', gacha_type: sr ? 11 : 301,
        page: 1, size: 20, end_id: 0, ...(sr ? { game_biz: 'hkrpg_cn' } : {}), ...param }).toString()
      const failure = code => {
        globalThis.Bot?.logger?.warn?.(`[抽卡记录] 查询失败（错误码：${code}）`)
        return { retcode: code, message: '查询失败' }
      }
      try {
        const response = await fetch(url.href, { redirect: 'error', signal: AbortSignal.timeout(15000) })
        if (!response?.ok) return failure(Number.isInteger(response?.status) && response.status !== 0 ? response.status : 400)
        const body = await response.json()
        if (!Number.isInteger(body?.retcode)) return failure(400)
        if (body.retcode !== 0) return failure(body.retcode)
        if (!Array.isArray(body.data?.list) || body.data.list.some(row => !row || typeof row !== 'object' || Array.isArray(row))) return failure(400)
        const list = body.data.list.map(row => Object.fromEntries(recordFields
          .filter(key => Object.hasOwn(row, key) && ['string', 'number'].includes(typeof row[key]))
          .map(key => [key, row[key]])))
        return { retcode: 0, data: { list, region: typeof body.data.region === 'string' ? body.data.region : '' } }
      } catch {
        return failure(400)
      }
    }
  }
}
