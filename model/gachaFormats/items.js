import fs from 'node:fs'
import path from 'node:path'

const cache = new Map()
const unchanged = () => ''

/** 仅使用精确名称；已有编号或星级与目录矛盾时不裁决，更不按卡池猜物品类型。 */
export function createItemTypeResolver(entries) {
  const names = new Map()
  for (const item of entries) {
    if (!item?.name || !item.id || !['角色', '武器', '光锥'].includes(item.item_type)) continue
    const candidates = names.get(item.name) || new Map()
    candidates.set(`${item.item_type}:${item.id}`, item)
    names.set(item.name, candidates)
  }
  return record => {
    const candidates = names.get(record.name)
    if (candidates?.size !== 1) return ''
    const item = [...candidates.values()][0]
    if (record.item_id && String(record.item_id) !== String(item.id)) return ''
    if (record.rank_type && String(record.rank_type) !== String(item.star)) return ''
    return item.item_type
  }
}

export function loadItemTypeResolver(game, root = process.cwd()) {
  if (!['gs', 'sr'].includes(game)) return unchanged
  const meta = path.join(root, 'plugins/miao-plugin/resources', `meta-${game}`)
  try {
    const read = relative => {
      const data = JSON.parse(fs.readFileSync(path.join(meta, relative), 'utf8'))
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('物品目录格式异常')
      const rows = Object.values(data)
      if (rows.some(row => !row?.id || typeof row.name !== 'string' || ![1, 2, 3, 4, 5].includes(Number(row.star)))) {
        throw new Error('物品目录字段异常')
      }
      return rows
    }
    const characters = read('character/data.json').map(item => ({ ...item, item_type: '角色' }))
    const weaponFiles = game === 'sr' ? ['weapon/data.json'] : fs.readdirSync(path.join(meta, 'weapon'), { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => `weapon/${entry.name}/data.json`)
    if (!weaponFiles.length) return unchanged
    const weapons = weaponFiles.flatMap(read).map(item => ({ ...item, item_type: game === 'sr' ? '光锥' : '武器' }))
    return createItemTypeResolver([...characters, ...weapons])
  } catch {
    // 缺资源或目录损坏均保留原字段，不把不完整目录当成排他证据。
    return unchanged
  }
}

export function knownItemType(record, game) {
  const key = `${process.cwd()}:${game}`
  const now = Date.now()
  let state = cache.get(key)
  if (!state || now - state.at >= 60000) {
    state = { at: now, resolve: loadItemTypeResolver(game) }
    cache.set(key, state)
  }
  return state.resolve(record)
}
