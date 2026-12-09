/**
 * 签到屏蔽：按「账号 → 游戏 / 游戏 uid」记录本次不签到的对象
 *
 * 存在的理由：一个通行证下往往绑着好几个游戏的角色，有人早就不玩其中几个了，
 * 但每天定时任务还是会对每个版块查一遍绑定、再逐个角色签到。日志里成片的
 * 「未绑定 XX 信息」就是这些白跑：11 个账号 × 7 个版块 = 77 次请求，
 * 每次还要固定等 3 秒。屏蔽掉之后整段请求都不发。
 *
 * 数据放在独立文件里，不写进 data/yaml/<user_id>.yaml：
 * 那份是凭据，会被扫码绑定、ck 自愈反复整体重写，混进去迟早被冲掉。
 *
 * 结构：
 *   <user_id>:
 *     banGame:            # 整个游戏都不签（连绑定都不查）
 *       - 崩坏3
 *     banUid:             # 只屏蔽其中几个角色
 *       原神:
 *         - '100185564'
 */
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

const _path = process.cwd()
const DIR = `${_path}/plugins/xiaoyao-cvs-plugin/data`
const FILE = path.join(DIR, 'signBan.yaml')

// 定时任务每处理一个账号都会问一次，11 个账号就是 11 次 stat。
// 用 mtime 判断是否要重读：指令刚写完立刻重跑任务也能读到新值
let cache = { mtime: -1, map: {} }

/**
 * 文件模板：全部是注释，解析出来就是空表
 *
 * 之所以不删空文件、也不写成裸 `{}`：这个文件是给人看和手改的，
 * 没有注释就没人知道 banGame 和 banUid 分别是什么意思。
 * 每次写盘都把这段带上，手改过的结构也不会被覆盖成看不懂的样子。
 */
const TEMPLATE = `# 签到屏蔽名单（指令自动维护，也可以手改，改完不用重启）
#
# 账号标识与 data/yaml 下的凭据文件名一致：
#   openid 登录的形如 102053821-07259721E149115B61239CF2A9FF2C70
#   直接用 QQ 号的，就是那个 QQ 号
#
# 两个字段都可以不写，只写自己需要的那部分：
#   <账号标识>:
#     banGame:            # 整个游戏都不签，连绑定都不查
#       - 崩坏3
#     banUid:             # 只屏蔽这几个角色
#       原神:
#         - '100185564'
#
# 对应指令：
#   #禁原神              整个游戏不签
#   #禁原神100185564     只这个角色不签
#   #解原神100185564     恢复这个角色
#   #禁                  查看当前设置
#   #解全部              全部清除
`

function ensureDir() {
    if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true })
}

function readAll() {
    let stat
    try {
        stat = fs.statSync(FILE)
    } catch {
        // 文件还没建过：先落一份带注释的空模板，用户打开就能看到结构
        try {
            ensureDir()
            fs.writeFileSync(FILE, TEMPLATE, 'utf8')
            cache = { mtime: fs.statSync(FILE).mtimeMs, map: {} }
        } catch {
            cache = { mtime: -1, map: {} }
        }
        return cache.map
    }
    if (stat.mtimeMs === cache.mtime) return cache.map
    try {
        const parsed = YAML.parse(fs.readFileSync(FILE, 'utf8'))
        cache = {
            mtime: stat.mtimeMs,
            map: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
        }
    } catch (e) {
        // 手改坏了不能让签到整轮失败：当作没有屏蔽，同时留一条日志
        globalThis.Bot?.logger?.error?.(`[签到屏蔽] 读取 signBan.yaml 失败：${e.message}`)
        cache = { mtime: stat.mtimeMs, map: {} }
    }
    return cache.map
}

function writeAll(map) {
    ensureDir()
    // 全部清空后不删文件：留一份带注释的空模板，下次想看结构还在
    const body = Object.keys(map).length ? YAML.stringify(map) : ""
    const tmp = `${FILE}.tmp`
    fs.writeFileSync(tmp, TEMPLATE + body, 'utf8')
    try {
        fs.renameSync(tmp, FILE)
    } catch {
        // Windows 上偶尔占用失败，退回直接覆盖
        fs.writeFileSync(FILE, TEMPLATE + body, 'utf8')
        try { fs.unlinkSync(tmp) } catch { }
    }
    try {
        cache = { mtime: fs.statSync(FILE).mtimeMs, map }
    } catch {
        cache = { mtime: -1, map }
    }
}

/** 单个账号的屏蔽表，归一成 Set/Map 方便查询 */
export function getBan(userId) {
    const rec = readAll()?.[String(userId ?? "")]
    const games = new Set(
        (Array.isArray(rec?.banGame) ? rec.banGame : []).map(v => String(v))
    )
    const uids = new Map()
    const rawUid = rec?.banUid && typeof rec.banUid === "object" ? rec.banUid : {}
    for (const [ game, list ] of Object.entries(rawUid)) {
        const set = new Set(
            (Array.isArray(list) ? list : [ list ])
                .filter(v => v !== null && v !== undefined && String(v) !== "")
                .map(v => String(v))
        )
        if (set.size) uids.set(String(game), set)
    }
    return { games, uids }
}

/**
 * 加入屏蔽
 * @param {string} userId 账号标识（与 data/yaml 的文件名一致）
 * @param {string} game   游戏名
 * @param {string} [uid]  游戏 uid；不传表示整个游戏都不签
 * @returns {{changed: boolean}}
 */
export function addBan(userId, game, uid) {
    const key = String(userId ?? "")
    if (!key) return { changed: false }
    const name = String(game ?? "").trim()
    if (!name) return { changed: false }
    const map = readAll()
    const rec = map[key] && typeof map[key] === "object" ? map[key] : {}
    let changed = false
    if (uid === undefined || uid === null || String(uid).trim() === "") {
        const list = Array.isArray(rec.banGame) ? rec.banGame.map(String) : []
        if (!list.includes(name)) {
            rec.banGame = [ ...list, name ]
            changed = true
        }
        // 整游戏屏蔽后，原来的单 uid 记录已经没有意义，一并收掉
        if (rec.banUid?.[name]) {
            delete rec.banUid[name]
            changed = true
        }
    } else {
        const one = String(uid).trim()
        // 已经整游戏屏蔽了就不用再加单条
        const games = Array.isArray(rec.banGame) ? rec.banGame.map(String) : []
        if (!games.includes(name)) {
            const banUid = rec.banUid && typeof rec.banUid === "object" ? rec.banUid : {}
            const list = Array.isArray(banUid[name]) ? banUid[name].map(String) : []
            if (!list.includes(one)) {
                banUid[name] = [ ...list, one ]
                rec.banUid = banUid
                changed = true
            }
        }
    }
    if (changed) {
        map[key] = rec
        writeAll(map)
    }
    return { changed }
}

/**
 * 解除屏蔽
 * @param {string} userId
 * @param {string} game
 * @param {string} [uid] 不传表示解除整个游戏的屏蔽，并清掉该游戏下所有单条
 */
export function removeBan(userId, game, uid) {
    const key = String(userId ?? "")
    const name = String(game ?? "").trim()
    const rec = readAll()?.[key]
    if (!key || !name || !rec) return { changed: false }
    let changed = false
    const games = Array.isArray(rec.banGame) ? rec.banGame.map(String) : []
    if (uid === undefined || uid === null || String(uid).trim() === "") {
        if (games.includes(name)) {
            rec.banGame = games.filter(v => v !== name)
            changed = true
        }
        if (rec.banUid?.[name]) {
            delete rec.banUid[name]
            changed = true
        }
    } else {
        const one = String(uid).trim()
        const list = Array.isArray(rec.banUid?.[name]) ? rec.banUid[name].map(String) : []
        if (list.includes(one)) {
            const rest = list.filter(v => v !== one)
            if (rest.length) rec.banUid[name] = rest
            else delete rec.banUid[name]
            changed = true
        }
    }
    if (changed) {
        if (!rec.banGame?.length) delete rec.banGame
        if (!rec.banUid || !Object.keys(rec.banUid).length) delete rec.banUid
        const map = readAll()
        if (!rec.banGame && !rec.banUid) delete map[key]
        else map[key] = rec
        writeAll(map)
    }
    return { changed }
}

/** 清空一个账号的全部屏蔽 */
export function clearBan(userId) {
    const key = String(userId ?? "")
    const map = readAll()
    if (!key || !map[key]) return { changed: false }
    delete map[key]
    writeAll(map)
    return { changed: true }
}

/** 给人看的文本 */
export function formatBan(userId) {
    const { games, uids } = getBan(userId)
    if (!games.size && !uids.size) return "当前没有禁用任何游戏或角色"
    const lines = []
    if (games.size) lines.push(`整个游戏不签：${[ ...games ].join("、")}`)
    for (const [ game, set ] of uids) {
        lines.push(`${game} 不签的角色：${[ ...set ].join("、")}`)
    }
    return lines.join("\n")
}

/** 测试用：清掉进程内缓存 */
export function _resetCache() {
    cache = { mtime: -1, map: {} }
}

export const SIGN_BAN_FILE = FILE
