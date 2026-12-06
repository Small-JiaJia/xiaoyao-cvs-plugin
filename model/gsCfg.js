import fs from "node:fs"
import { promisify } from "node:util"
import YAML from "yaml"
import lodash from "lodash"
import { isV3 } from "../components/Changelog.js"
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
    return YAML.parse(
      fs.readFileSync(path + name + ".yaml", "utf8")
    )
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

  /** 读取用户绑定的ck */
  async getBingCk() {
    let ck = {}
    let ckQQ = {}
    let dir = "./data/MysCookie/"
    let files = fs.readdirSync(dir).filter(file => file.endsWith(".yaml"))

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
    let files = fs.readdirSync(dir).filter(file => file.endsWith(".yaml"))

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
    let files = fs.readdirSync(dir).filter(file => file.endsWith(".yaml"))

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

  getBingCkSingle(userId) {
    let file = `./data/MysCookie/${userId}.yaml`
    try {
      let ck = fs.readFileSync(file, "utf-8")
      ck = YAML.parse(ck)
      return ck
    } catch (error) {
      return {}
    }
  }

  getBingCookie(userId) {
    let file = `./data/MysCookie/${userId}.yaml`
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

  saveBingStoken(userId, data) {
    const dir = `./plugins/${plugin}/data/yaml/`
    // 沿用已有文件（可能是历史命名），避免新旧两套文件各存一份
    let file = this.stokenFilePath(userId)
    if (lodash.isEmpty(data)) {
      fs.existsSync(file) && fs.unlinkSync(file)
      return
    }
    // 目录不存在时先创建，否则 writeFileSync 会直接抛异常导致整个绑定流程中断
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    } catch (error) {
      Bot.logger.error(`[stoken保存] 创建目录失败 ${dir}：${error.message}`)
      return
    }
    // 过滤掉非法uid，避免写入 undefined / [object Object] / "1" 这类脏数据
    let clean = {}
    for (let [ uid, item ] of Object.entries(data)) {
      if (!this.isValidUid(uid)) {
        Bot.logger.debug(`[stoken保存] 跳过非法uid:${uid} (qq:${userId})`)
        continue
      }
      clean[uid] = item
    }
    if (lodash.isEmpty(clean)) return
    let ck = {}
    if (fs.existsSync(file)) {
      try {
        ck = YAML.parse(fs.readFileSync(file, "utf-8")) || {}
      } catch (error) {
        Bot.logger.error(`[stoken保存] 读取 ${userId}.yaml 失败，将重建：${error.message}`)
        ck = {}
      }
    }
    // 旧格式（单uid平铺）直接覆盖为新格式
    if (ck.uid) ck = {}
    // 顺带清理历史遗留的非法key
    for (let uid of Object.keys(ck)) {
      if (!this.isValidUid(uid)) delete ck[uid]
    }
    Object.assign(ck, clean)
    // 先写临时文件再重命名，避免中断产生半截文件
    let tmp = `${file}.tmp`
    try {
      fs.writeFileSync(tmp, YAML.stringify(ck), "utf8")
      fs.renameSync(tmp, file)
      Bot.logger.mark(`[stoken保存] 已写入 ${file}`)
    } catch (error) {
      Bot.logger.error(`[stoken保存] 写入 ${file} 失败：${error.message}`)
    }
  }
}

export default new GsCfg()
