import { isV3 } from '../components/Changelog.js'
import { withKeyLock } from '../components/asyncLock.js'
import { createGachaRecordLog, renderGachaRecords } from '../model/gachaRecord.js'

export const rule = {
  gachaRecords: {
    reg: '^[#*]?(原神|星铁)?(全部)?(抽卡|抽奖|角色|角色联动|武器|武器联动|集录|常驻|up|新手|光锥|光锥联动|全部)池*(记录|祈愿|分析)$',
    describe: '只读查看抽卡记录',
  },
}

async function loadRecordHost() {
  const { default: Host } = await import(`file://${process.cwd()}/plugins/genshin/model/gachaLog.js`)
  const { gcLog } = await import(`file://${process.cwd()}/plugins/genshin/apps/gcLog.js`)
  return { Host, gcLog }
}

export async function gachaRecords(e, { render } = {}) {
  if (!isV3) return false
  const isSr = Boolean(e.isSr || /^\*|^#?星铁/.test(e.msg))
  return withKeyLock(`gachaUpdate:${isSr ? 'sr' : 'gs'}:${e.user_id}`, async () => {
    try {
      const { Host, gcLog } = await loadRecordHost()
      const RecordLog = createGachaRecordLog(Host)
      const event = { ...e, isSr, game: isSr ? 'sr' : 'gs', isAll: e.msg.includes('全部'), msg: e.msg.replace(/^\*/, '#星铁') }
      const data = await new RecordLog(event).getLogData()
      if (data && typeof data === 'object') {
        const image = await renderGachaRecords(render, data, { all: event.isAll })
        if (!image) throw new Error('渲染未完成')
        const view = new gcLog()
        view.e = event
        await e.reply([image, view.button])
      }
    } catch {
      globalThis.Bot?.logger?.warn?.('[抽卡记录] 本地记录读取或渲染失败')
      await e.reply('记录查看失败，请保留原文件并检查；本次未更新或改写记录。')
    }
    return true
  })
}
