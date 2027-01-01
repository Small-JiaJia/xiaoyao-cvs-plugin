import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { localUidDir, readPoolDir, readGachaCoverage } from './gachaArchive.js'
import { analyseGachaHistory, presentGachaHistory } from './gachaHistory.js'

/** 继续使用宿主的物品图标、UP 判断和总览排版，查看不再隐式联网更新。 */
export function createGachaRecordLog(Host, options = {}) {
  return class extends Host {
    constructor(e) {
      super(e)
      if (options.target) {
        this.uid = options.target.uid
        this.path = path.dirname(localUidDir(options.target.game, options.target.userId, this.uid, options.target)) + path.sep
      }
    }
    async getGcLogData() {
      const { type, typeName } = this.getPool()
      const data = this.analyse()
      return this.randData({ ...data, type, typeName })
    }
    analyse() {
      const game = this.e.isSr ? 'sr' : 'gs'
      const target = { ...options.target, game, uid: String(this.uid), userId: this.e.user_id }
      const pools = readPoolDir(localUidDir(game, target.userId, target.uid, target), { game, uid: target.uid, strict: true }).pools
      const pool = String(this.type)
      this.gachaCoverageByPool ||= readGachaCoverage(target)
      this.gachaAnalysis = analyseGachaHistory(pools[pool] || [], { coverage: this.gachaCoverageByPool[pool] || [] })
      this.all = this.gachaAnalysis.rows
      const data = super.analyse()
      return { ...data, allNum: this.all.length }
    }
    randData(data) {
      return presentGachaHistory(super.randData(data), this.gachaAnalysis)
    }
  }
}

export async function renderGachaRecords(render, data, { all = false } = {}) {
  const root = process.cwd()
  const host = path.join(root, 'plugins/genshin/resources')
  const fields = ['uid', 'game', 'type', 'typeName', 'allNum', 'firstTime', 'lastTime', 'hasMore', 'max', 'headImg', 'yzName', 'yzVersion']
  const pickScalars = (value, keys) => Object.fromEntries(keys
    .filter(key => value && Object.hasOwn(value, key) && ['string', 'number', 'boolean'].includes(typeof value[key]))
    .map(key => [key, value[key]]))
  const list = value => Array.isArray(value) ? value : []
  const pick = value => ({ ...pickScalars(value, fields),
    fiveLog: list(value?.fiveLog).map(row => pickScalars(row, ['icon', 'num', 'isUp', 'isNull', 'uncertain', 'isGap', 'from', 'to'])),
    line: list(value?.line).map(row => list(row).map(item => pickScalars(item, ['num', 'unit', 'lable']))),
    gaps: list(value?.gaps).map(row => pickScalars(row, ['from', 'to'])),
  })
  const safe = pick(data)
  if (all) safe.data = list(data.data).map(pick)
  return render('gacha', all ? 'records-all' : 'records', {
    ...safe,
    _res_path: pathToFileURL(path.join(root, 'plugins/xiaoyao-cvs-plugin/resources')).href + '/',
    hostResPath: pathToFileURL(host).href + '/',
    _miao_path: pathToFileURL(path.join(root, 'plugins/miao-plugin/resources')).href + '/',
    genshinLayout: path.join(host, 'html/layout/genshin.html'),
  }, 'png')
}
