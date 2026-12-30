import fs from "fs"
import lodash from "lodash"

const _path = process.cwd()
const _cfgPath = `${_path}/plugins/xiaoyao-cvs-plugin/components/`
const _cfgFile = _cfgPath + "cfg.json"
let cfg = {}

try {
  if (fs.existsSync(_cfgFile)) {
    cfg = JSON.parse(fs.readFileSync(_cfgFile, "utf8")) || {}
  }
} catch (e) {
  // 读不出来就按空配置继续，保持历史行为（不因为坏文件挡住插件加载）
}

let Cfg = {
  get(rote, def = "") {
    return lodash.get(cfg, rote, def)
  },
  set(rote, val) {
    const next = lodash.cloneDeep(cfg)
    lodash.set(next, rote, val)

    // 1) 序列化并回读校验：写出去的内容必须能解析回来，且这个键的值就是准备写的值
    let text
    let parsed
    try {
      text = JSON.stringify(next, null, "\t")
      parsed = JSON.parse(text)
    } catch (err) {
      throw new Error(`配置序列化失败：${rote}：${err.message}`)
    }
    if (JSON.stringify(lodash.get(parsed, rote)) !== JSON.stringify(val)) {
      throw new Error(`配置写入校验失败：${rote}`)
    }

    // 2) 临时文件 + 原子替换：中途崩溃不会留下半截 json；失败不污染内存中的 cfg
    const tmp = `${_cfgFile}.${process.pid}.${Date.now()}.tmp`
    try {
      fs.writeFileSync(tmp, text, "utf8")
      fs.renameSync(tmp, _cfgFile)
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
      } catch {}
    }
    cfg = next
  },
  scale(pct = 1) {
    let scale = Cfg.get("sys.scale", 100)
    scale = Math.min(2, Math.max(0.5, scale / 100))
    pct = pct * scale
    return `style=transform:scale(${pct})`
  },
  isDisable(e, rote) {
    return !Cfg.get(rote, true)
  },
  /** 合并默认配置和用户配置 */
  merged() {
    return lodash.merge({}, cfg)
  }
}

export default Cfg
