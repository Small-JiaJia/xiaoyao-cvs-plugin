import fs from "node:fs"
import { promisify } from "node:util"
import YAML from "yaml"
import lodash from "lodash"
import { isV3 } from "../components/Changelog.js"
import { readMysUsers } from "./mys/orm.js"
const plugin = "xiaoyao-cvs-plugin"
/**
 * 配置文件
 * 主要用于处理 stoken以及云原神账号数据
 */
const _path = process.cwd()
class GsCfg {
  /** 通用yaml读取 */
  getfileYaml(path, name) {
    this.cpCfg("config", "config")
    const raw = fs.readFileSync(path + name + '.yaml', 'utf8')
    try {
      return YAML.parse(raw)
    } catch (err) {
      const line = err.linePos?.[0]?.line
      throw new Error(`${name}.yaml 格式错误${line ? `（第 ${line} 行）` : ''}`)
    }
  }

  cpCfg(app, name) {
    if (!fs.existsSync(`./plugins/${plugin}/config`)) fs.mkdirSync(`./plugins/${plugin}/config`)
    let set = `./plugins/${plugin}/config/${name}.yaml`
    if (!fs.existsSync(set)) fs.copyFileSync(`./plugins/${plugin}/defSet/${app}/${name}.yaml`, set)
  }

  /**
   * 写回 config.yaml 的顶层字段（锅巴面板保存时用）
   *
   * 只改传入的 key，其余内容原样保留——包括注释：
   * 这个文件是给用户手改的，如果整份 YAML.stringify 一遍，所有注释都会丢。
   * 所以走「读文档 → 在 Document 上改 → 写回」而不是「parse → 改对象 → stringify」。
   */
  setConfigFields(fields = {}) {
    this.cpCfg("config", "config")
    const file = `./plugins/${plugin}/config/config.yaml`
    const raw = fs.readFileSync(file, "utf8")
    const doc = YAML.parseDocument(raw)
    for (let [ key, value ] of Object.entries(fields)) {
      // 带点号的 key（push.wecom 这类）要按层级写入：
      // doc.set 只认顶层，会把 "push.wecom" 写成字面 key，代码读不到
      const path = String(key).split(".")
      if (path.length > 1) doc.setIn(path, value)
      // 匹配到已有 key 就就地改值，注释与顺序都不动；没有才追加
      else doc.set(key, value)
    }
    // 先写临时文件再重命名，避免写一半被读到
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, doc.toString(), "utf8")
    try {
      fs.renameSync(tmp, file)
    } catch {
      // Windows 上偶尔占用失败，退回直接覆盖
      fs.writeFileSync(file, doc.toString(), "utf8")
      try { fs.unlinkSync(tmp) } catch { }
    }
    return true
  }

  async getMasterQQ() {
    let qq
    if (isV3) {
      let config = (await import(`file://${_path}/lib/config/config.js`)).default
      qq = config.masterQQ[0]
    } else {
      // eslint-disable-next-line no-undef
      qq = BotConfig.masterQQ[0]
    }
    return qq
  }

  /**
   * 主人的全部 id（配置里通常同时有数字 QQ 和 OpenID 两行）
   *
   * 只取 masterQQ[0] 在 QQ 官方机器人下是发不出去的：qq-group-bot 只认 OpenID，
   * 数字 QQ 要先去映射表查 OpenID，查不到直接抛「尚未绑定 C2C 用户 OpenID」。
   * 而 OpenID 那一条往往就是配置里的第二行，所以这里返回整个数组，
   * 由 relpyPrivate 逐个尝试。
   *
   * 另外 `#测试私聊` 在私聊里验证成功后会把真正的 C2C openid 存到
   * data/private-openid.json（群成员 openid 和私聊 openid 不是同一个值，
   * 不能互转，只能记下来），这里放到最前面优先用。
   */
  async getMasterIds() {
    let list = []
    try {
      if (isV3) {
        const config = (await import(`file://${_path}/lib/config/config.js`)).default
        list = config.masterQQ || []
      } else {
        // eslint-disable-next-line no-undef
        list = BotConfig.masterQQ || []
      }
    } catch (err) {
      Bot.logger.warn(`[私聊] 读取主人 id 失败：${err?.message || err}`)
    }
    if (!Array.isArray(list)) list = [list]
    const ids = list.map(v => String(v ?? "").trim()).filter(Boolean)
    // 已验证过的私聊 openid 放最前面：配置里的纯数字 QQ 在官方机器人下必然失败，
    // 先试它等于每次白白多抛一次「尚未绑定 C2C 用户 OpenID」
    const saved = this.getMasterPrivateId()
    if (saved) return [saved, ...ids.filter(id => id !== saved)]
    return ids
  }

  /** 读「已验证的主人私聊 openid」；没有就是空串 */
  getMasterPrivateId() {
    try {
      const file = `${_path}/plugins/xiaoyao-cvs-plugin/data/private-openid.json`
      const data = JSON.parse(fs.readFileSync(file, "utf8"))
      return String(data?.master ?? "").trim()
    } catch {
      return ""
    }
  }

  /** 记下「已验证的主人私聊 openid」，供下次启动直接用 */
  setMasterPrivateId(openid) {
    const id = String(openid ?? "").trim()
    if (!id) return false
    try {
      const dir = `${_path}/plugins/xiaoyao-cvs-plugin/data`
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      const file = `${dir}/private-openid.json`
      fs.writeFileSync(file, JSON.stringify({ master: id, updatedAt: new Date().toISOString() }, null, 2), "utf8")
      Bot.logger.mark(`[私聊] 已记住主人私聊 openid(${id.slice(0, 8)}…)`)
      return true
    } catch (err) {
      Bot.logger.warn(`[私聊] 保存主人私聊 openid 失败：${err?.message || err}`)
      return false
    }
  }

  /** 读取用户绑定的ck */
  async getBingCk() {
    let ck = {}
    let ckQQ = {}
    let dir = "./data/MysCookie/"
    // V3 下这个目录可能压根不存在（凭据由 genshin 的 NoteUser 管），
    // 裸 readdirSync 会抛，整个查询链一起断
    let files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(file => file.endsWith(".yaml")) : []

    const readFile = promisify(fs.readFile)

    let promises = []

    files.forEach((v) => promises.push(readFile(`${dir}${v}`, "utf8")))

    const res = await Promise.all(promises)

    res.forEach((v) => {
      let tmp = YAML.parse(v)
      lodash.forEach(tmp, (v, i) => {
        ck[String(i)] = v
        if (v.isMain && !ckQQ[String(v.qq)]) {
          ckQQ[String(v.qq)] = v
        }
      })
    })

    return {
      ck,
      ckQQ
    }
  }

  /** 读取所有用户绑定的ck */
  async getBingAllCk() {
    let ck = {}
    let ckQQ = {}
    let qqCk = {}
    let dir = "./data/MysCookie/"
    // V3 下这个目录可能压根不存在（凭据由 genshin 的 NoteUser 管），
    // 裸 readdirSync 会抛，整个查询链一起断
    let files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(file => file.endsWith(".yaml")) : []

    const readFile = promisify(fs.readFile)

    let promises = []

    files.forEach((v) => promises.push(readFile(`${dir}${v}`, "utf8")))

    const res = await Promise.all(promises)

    res.forEach((v) => {
      let tmp = YAML.parse(v)
      let qq
      lodash.forEach(tmp, (item, uid) => {
        qq = item.qq
        ck[String(uid)] = item
        if (!qqCk[String(item.qq)]) qqCk[String(item.qq)] = []
        qqCk[String(item.qq)].push(item)
        if (item.isMain && !ckQQ[String(item.qq)]) {
          ckQQ[String(item.qq)] = item
        }
      })
      if (qq && !ckQQ[String(qq)]) {
        ckQQ[String(qq)] = Object.values(tmp)[0]
      }
    })

    return { ck, ckQQ, qqCk }
  }

  async getUserStoken(userId) {
    try {
      // 走统一解析，兼容 qq.yaml 与历史的 qq-<hash>.yaml 两种命名
      const file = this.resolveStokenFile(userId)
      if (!file) return {}
      let ck = YAML.parse(fs.readFileSync(file, "utf8"))
      return ck || {}
    } catch (ex) {
      return {}
    }
  }

  /** 读取所有用户绑定的stoken */
  async getBingStoken() {
    let ck = []
    // let ckQQ = {}
    let dir = `plugins/${plugin}/data/yaml/`
    // 目录可能压根不存在：只有写入凭据（扫码绑定 / 云原神绑定）时才会创建。
    // 只开米游币一路、又没有云原神账号的部署，bbsTask 第二行就调这里，
    // 裸 readdirSync 会抛 ENOENT，整个米游币签到当次不跑，每天记一条「定时任务失败」
    let files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(file => file.endsWith(".yaml")) : []

    const readFile = promisify(fs.readFile)

    let promises = []

    files.forEach((v) => promises.push(readFile(`${dir}${v}`, "utf8")))
    const res = await Promise.all(promises)
    res.forEach((v, index) => {
      let tmp = YAML.parse(v)
      ck.push(tmp)
    })
    return ck
  }

  /**
   * 取某个 qq 名下所有可用于「体力便笺」的账号
   *
   * V3 的绑定关系在数据库里（Users.ltuids + MysUsers.ck/uids），
   * `data/MysCookie/*.yaml` 是 V2 的旧存储，V3 升级时那份目录就已经不存在了。
   * 原来只读 yaml，于是 #全部体力 在 V3 下永远返回空，用户明明扫码绑过也一直被
   * 提示「请先绑定cookie」——这就是「多账号体力怎么都用不了」的根因。
   * 这里改成优先读库，读不到再退回 yaml 兼容还没升级的老部署。
   *
   * @returns {Promise<Object>} { [ltuid]: { uid, ck, ltuid } }
   */
  async getBingCkSingle(userId) {
    const fromDb = await this.getCkFromDb(userId)
    if (!lodash.isEmpty(fromDb)) return fromDb

    let file = this.userYamlPath("./data/MysCookie", userId)
    try {
      let ck = fs.readFileSync(file, "utf-8")
      ck = YAML.parse(ck)
      return ck
    } catch (error) {
      return {}
    }
  }

  /** 从数据库拼出体力便笺要用的账号表 */
  async getCkFromDb(userId) {
    const accounts = await readMysUsers(userId)
    let ck = {}
    for (let item of accounts) {
      // 体力便笺是原神的接口，只认原神 uid；
      // 只绑了星铁/绝区零的账号没有 current_resin 可查，直接跳过
      const uid = item.uids?.gs?.[0] || ""
      if (!uid || !item.ck) continue
      ck[item.ltuid] = { uid, ck: item.ck, ltuid: item.ltuid }
    }
    return ck
  }

  getBingCookie(userId) {
    let file = this.userYamlPath("./data/MysCookie", userId)
    try {
      let ck = fs.readFileSync(file, "utf-8")
      ck = YAML.parse(ck)
      for (let item in ck) {
        let login_ticket
        if (!ck[item].isMain) {
          continue
        }
        login_ticket = ck[item]?.login_ticket
        ck = ck[item].ck
        return {
          ck,
          item,
          login_ticket
        }
      }
    } catch (error) {
      return {}
    }
  }

  /** 校验是否为合法游戏uid：纯数字且长度合理，排除 undefined / [object Object] / 占位符 1 等脏key */
  isValidUid(uid) {
    let str = String(uid ?? "").trim()
    return /^\d{6,12}$/.test(str)
  }

  /**
   * 把 qq 标识安全化成可用作文件名的形式
   *
   * 现在 qq 不只有纯数字：QQBot 走 OpenID（纯十六进制，本身没问题），
   * 但 guild / 群聊场景的标识可能带冒号、斜杠，这些在 Windows 上是非法文件名字符，
   * 直接拼路径会抛异常。统一把危险字符换成下划线，保证任何标识都能落盘。
   */
  safeUserFile(userId) {
    return String(userId ?? "").trim()
      .replace(/[\\/:*?"<>|]/g, "_")
      .replace(/\.{2,}/g, "_")
      .replace(/^\.+/, "_")
  }

  /**
   * 定位某个 qq 的 stoken 文件
   *
   * 目录里可能同时存在 `qq.yaml` 和 `qq-<后缀>.yaml` 两种命名。这里优先精确匹配，
   * 找不到才退回带后缀的历史命名，多个候选时取修改时间最新的那份。
   *
   * 关于 `qq-<后缀>`：官方机器人的 user_id 是 `机器人号-用户OpenID` 形式，
   * 前缀的机器人号是共用的，**后缀才是区分用户的依据**。所以这里的前缀匹配
   * 只会在同一个用户自己的多个历史文件之间挑选，不会跨到别的用户。
   *
   * @param {string} userId 真实的 user_id（可能是 `机器人号-OpenID` 形式）
   * @returns {string|null} 可用路径，找不到返回 null
   */
  resolveStokenFile(userId) {
    const dir = `./plugins/${plugin}/data/yaml/`
    const name = this.safeUserFile(userId)
    if (!name) return null
    const exact = `${dir}${name}.yaml`
    if (fs.existsSync(exact)) return exact

    // 前缀回退只对「本身已带后缀」的标识生效。官方机器人的 user_id 是
    // `机器人号-用户OpenID`：`机器人号-` 这段是共用的，只有后缀才区分用户，
    // 所以按 `<name>-` 去匹配挑到的一定是这个人自己的历史文件。
    // 纯数字标识（数字 QQ）没有后缀，若也做前缀匹配，`102053821-` 会把同一个
    // 机器人号下所有用户都算成候选，读写都会落到别人的凭据上。这种形态只认
    // `<name>.yaml`，找不到就当没有 —— 调用方会退回标准名，读写仍然一致。
    if (!name.includes("-")) return null

    // 历史命名：qq-<后缀>.yaml
    let candidates
    try {
      candidates = fs.readdirSync(dir)
        .filter(f => f.startsWith(`${name}-`) && f.endsWith(".yaml"))
    } catch {
      return null
    }
    if (!candidates.length) return null
    candidates.sort((a, b) => {
      try {
        return fs.statSync(`${dir}${b}`).mtimeMs - fs.statSync(`${dir}${a}`).mtimeMs
      } catch {
        return 0
      }
    })
    return `${dir}${candidates[0]}`
  }

  /** 写入时应使用的路径：已存在历史命名就沿用，否则用标准名 */
  stokenFilePath(userId) {
    const dir = `./plugins/${plugin}/data/yaml/`
    const name = this.safeUserFile(userId)
    return this.resolveStokenFile(userId) || `${dir}${name}.yaml`
  }

  /**
   * 拼某个用户的 yaml 路径（yaml / yunToken 两类目录共用）
   *
   * 写入一律用安全化后的名字；读取、删除优先安全名，找不到再回退原始 id，
   * 兼容历史上直接用原始 id 命名的文件。带冒号的频道 id 在 Windows 上本来就
   * 写不进去，统一之后写和读用的是同一个名字，不会再「写得进去、读不出来」。
   *
   * @param {string} dir 目录，有没有结尾斜杠都行
   * @param {string} userId 原始标识
   * @returns {string} 路径（不保证存在）
   */
  userYamlPath(dir, userId) {
    const base = String(dir ?? "").replace(/[\\/]+$/, "")
    const safe = this.safeUserFile(userId)
    const safeFile = `${base}/${safe}.yaml`
    if (fs.existsSync(safeFile)) return safeFile
    const raw = String(userId ?? "")
    if (raw && raw !== safe) {
      const rawFile = `${base}/${raw}.yaml`
      if (fs.existsSync(rawFile)) return rawFile
    }
    return safeFile
  }

  saveBingStoken(userId, data) {
    const dir = `./plugins/${plugin}/data/yaml/`
    // 保存只合并，删除由 delSytk 显式执行。空角色列表不是删除请求。
    if (!this.safeUserFile(userId) || lodash.isEmpty(data)) return false
    const clean = Object.fromEntries(Object.entries(data).filter(([uid, item]) =>
      this.isValidUid(uid) && lodash.isPlainObject(item) && item.stoken && item.stuid))
    if (lodash.isEmpty(clean)) return false
    const file = this.stokenFilePath(userId)
    const name = file.split(/[\\/]/).pop()
    let raw
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') {
        Bot.logger.error(`[stoken保存] ${name} 读取失败，保留原件`)
        return false
      }
    }
    let ck = {}
    if (raw !== undefined) {
      try {
        ck = YAML.parse(raw)
        if (!lodash.isPlainObject(ck)) throw new Error()
        if (Object.hasOwn(ck, 'uid')) {
          if (!this.isValidUid(ck.uid) || Object.keys(ck).some(key => this.isValidUid(key))) throw new Error()
          ck = { [ck.uid]: ck }
        }
      } catch {
        Bot.logger.error(`[stoken保存] ${name} 格式异常，保留原件`)
        return false
      }
    }
    Object.assign(ck, clean)
    const tmp = `${file}.${process.pid}.tmp`
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(tmp, YAML.stringify(ck), 'utf8')
      const parsed = YAML.parse(fs.readFileSync(tmp, 'utf8'))
      if (!lodash.isEqual(parsed, JSON.parse(JSON.stringify(ck)))) throw new Error()
      fs.renameSync(tmp, file)
      return true
    } catch {
      Bot.logger.error(`[stoken保存] ${name} 写入或校验失败`)
      return false
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch {}
    }
  }
}

/**
 * 参与游戏内签到的游戏清单
 *
 * 从 defSet/json/mys.json 里取显式写了 "signable": true 的版块。
 * 以前这里、锅巴面板、配置默认值各抄一份，版本更新加游戏时漏改一处就少签一个；
 * 现在用 signable 标记，新增社区版块忘写也不会被误当成游戏。
 * 顺序跟随 json，面板里显示的顺序也一致。
 */
function readSignGames() {
  try {
    const list = JSON.parse(fs.readFileSync(new URL("../defSet/json/mys.json", import.meta.url), "utf8"))
      .filter(v => v && v.signable === true && v.name)
      .map(v => String(v.name))
    if (list.length) return list
  } catch (error) {
    Bot.logger.error(`[游戏清单] 读取 defSet/json/mys.json 失败，使用内置清单：${error.message}`)
  }
  // json 缺失或读坏时的兜底，保证签到的游戏集合不会变成空
  return ["原神", "崩坏3", "崩坏2", "未定事件簿", "崩坏星穹铁道", "绝区零", "星布谷地"]
}
export const SIGN_GAMES = readSignGames()

/**
 * 解析本轮要签的游戏。
 * 默认全关：signGames 里只有明确写 true 的才参与，缺失的 key 视为关闭。
 * 旧格式 signlist 仍兼容：有内容就按内容启用（数组或「原神|崩坏3」），
 * 缺失/空串也按全关处理。
 */
export function resolveEnabledGames(cfg = {}) {
  const games = cfg?.signGames
  if (games && typeof games === "object" && !Array.isArray(games)) {
    return SIGN_GAMES.filter(name => {
      const v = games[name]
      return v === true || /^true$/i.test(String(v ?? "").trim())
    })
  }
  const raw = cfg?.signlist
  if (Array.isArray(raw)) {
    const list = raw.map(v => String(v))
    return SIGN_GAMES.filter(name => list.includes(name))
  }
  const text = String(raw ?? "").trim()
  if (!text) return []
  const list = text.split("|").map(s => s.trim()).filter(Boolean)
  return SIGN_GAMES.filter(name => list.includes(name))
}

export default new GsCfg()
