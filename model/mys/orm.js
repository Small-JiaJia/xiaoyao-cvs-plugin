/**
 * 框架数据库连接
 *
 * 框架并不把 sequelize 实例挂在全局（各插件都是自己 new 一份），
 * 所以 `globalThis.sequelize` 恒为 undefined。以前自动兑换就是靠它读绑定关系，
 * 永远读到空，表现成「凭据不可用，跳过」——订阅开着却一条都不兑。
 *
 * 这里按框架自己的 config/db 连一份，全插件共用（redeem 与签到清理都走这里），
 * 避免每条路径各建一个连接。
 */

let ormPromise = null

export async function getOrm() {
  if (!ormPromise) {
    ormPromise = (async () => {
      const { Sequelize } = await import("sequelize")
      let cfg = { dialect: "sqlite", storage: "data/db/data.db" }
      try {
        const mod = await import("../../../../lib/config/config.js")
        if (mod?.default?.db) cfg = mod.default.db
      } catch {
        // 不是 Miao-Yunzai 布局就按 cwd 下的默认路径来
      }
      // 关掉 SQL 日志：这个连接只为读几行，不需要污染后台
      return new Sequelize({ ...cfg, logging: false })
    })().catch(err => {
      // 连接失败不要缓存，下一轮还能重试
      ormPromise = null
      throw err
    })
  }
  return ormPromise
}

/**
 * 读某个 qq 名下的米游社账号列表（Users.ltuids）
 *
 * 只读。读不到或出错都返回空数组，由调用方决定提示。
 * @param {string|number} qq
 * @returns {Promise<string[]>}
 */
export async function readLtuids(qq) {
  try {
    const { QueryTypes } = await import("sequelize")
    const sq = await getOrm()
    const rows = await sq.query(
      "SELECT ltuids FROM Users WHERE id = ? LIMIT 1",
      { replacements: [ String(qq) ], type: QueryTypes.SELECT }
    )
    return String(rows?.[0]?.ltuids || "").split(/[,，\s]+/).filter(Boolean)
  } catch {
    return []
  }
}

/**
 * 判断某个 ltuid 的凭据行是否还在（清理后回读校验用）
 * @param {string|number} ltuid
 * @returns {Promise<boolean>}
 */
export async function hasMysUser(ltuid) {
  try {
    const { QueryTypes } = await import("sequelize")
    const sq = await getOrm()
    const rows = await sq.query(
      "SELECT 1 AS ok FROM MysUsers WHERE ltuid = ? LIMIT 1",
      { replacements: [ String(ltuid) ], type: QueryTypes.SELECT }
    )
    return rows.length > 0
  } catch {
    // 读不到不代表删失败，交给调用方按「无法校验」处理
    return null
  }
}

/**
 * 读某个 qq 名下全部米游社账号的凭据（Users.ltuids → MysUsers）
 *
 * 返回顺序与 Users.ltuids 里记录的顺序一致，调用方可以按「主号在前」来取。
 * uids 是 `{"gs":["..."],"sr":["..."],"zzz":["..."]}` 形式的 JSON，
 * 解析失败按空对象处理，不让一条脏数据把整批账号带崩。
 *
 * @param {string|number} qq
 * @returns {Promise<Array<{ltuid:string, ck:string, uids:object}>>}
 */
export async function readMysUsers(qq) {
  try {
    const ltuids = await readLtuids(qq)
    if (!ltuids.length) return []
    const { QueryTypes } = await import("sequelize")
    const sq = await getOrm()
    const rows = await sq.query(
      `SELECT ltuid, ck, uids FROM MysUsers WHERE ltuid IN (${ltuids.map(() => "?").join(",")})`,
      { replacements: ltuids, type: QueryTypes.SELECT }
    )
    const map = new Map(rows.map(r => [ String(r.ltuid), r ]))
    // 按 ltuids 的顺序输出，顺带过滤掉数据库里已经没了的
    return ltuids
      .map(ltuid => map.get(ltuid))
      .filter(Boolean)
      .map(r => {
        let uids = {}
        try {
          uids = JSON.parse(r.uids || "{}") || {}
        } catch {
          uids = {}
        }
        return { ltuid: String(r.ltuid), ck: String(r.ck || ""), uids }
      })
  } catch {
    return []
  }
}

export default { getOrm, readLtuids, hasMysUser, readMysUsers }
