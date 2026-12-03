import { Cfg } from "./components/index.js"
import gsCfg from "./model/gsCfg.js"

/**
 *  支持锅巴
 *  锅巴插件：https://gitee.com/guoba-yunzai/guoba-plugin.git
 *
 * 这里有两套配置，落盘位置不同，不能混：
 * - sys.* / mb.*  → components/cfg.json，走 Cfg
 * - 其余顶层字段   → config/config.yaml，走 gsCfg（签到、兑换码等运行时配置都在这）
 * 面板保存时按前缀分流，否则兑换码开关写进 cfg.json 后代码读不到，看着保存成功其实没生效。
 */

/** 归 Cfg（cfg.json）管理的字段前缀 */
const JSON_FIELDS = ["sys.", "mb."]

const isJsonField = key => JSON_FIELDS.some(p => String(key).startsWith(p))

/** 兑换码在 config.yaml 里的字段，readYaml 时取出来给面板显示 */
const YAML_FIELDS = ["isRedeem"]

export function supportGuoba() {
  return {
    pluginInfo: {
      name: "xiaoyao-cvs-plugin",
      title: "xiaoyao-cvs-Plugin",
      author: "@逍遥 @cvs",
      authorLink: "https://gitee.com/Ctrlcvs",
      link: "https://gitee.com/Ctrlcvs/xiaoyao-cvs-plugin",
      isV3: true,
      isV2: true,
      description: "主要提供米游社签到、米游币、体力查询等功能",
      icon: "mdi:stove",
      iconColor: "#6bb9dd"
    },
    configInfo: {
      schemas: [
        {
          field: "sys.help",
          label: "默认帮助",
          bottomHelpMessage: "使用逍遥插件帮助为默认帮助",
          component: "Switch"
        },
        {
          field: "sys.Note",
          label: "体力",
          bottomHelpMessage: "使用逍遥插件体力为默认体力",
          component: "Switch"
        },
        {
          field: "mb.len",
          label: "体力模板",
          bottomHelpMessage: "体力模板类型",
          component: "Select",
          componentProps: {
            options: [
              { label: "随机", value: "0" },
              { label: "正方形模板", value: "1" },
              { label: "长方形模板", value: "2" }
            ],
            placeholder: "请选择体力模板类型"
          }
        },
        // ---- 兑换码（存 config/config.yaml）----
        // 只放总开关，与 xhh-TL 的 redeem_enable 保持一致。
        // 检查间隔、请求间隔属于调参项，放进面板容易被改坏（低于 6 秒会撞接口冷却），留在 yaml 里手改
        {
          field: "isRedeem",
          label: "兑换码功能",
          bottomHelpMessage: "#使用兑换码 / *使用兑换码 / %使用兑换码。关闭后手动与自动兑换都不可用；自动兑换需用户自行发送对应前缀的 自动兑换码开启",
          component: "Switch"
        }
      ],
      getConfigData() {
        // cfg.json 的内容照旧返回，再把 config.yaml 里的兑换码字段合并进来
        const data = Cfg.merged()
        try {
          const yamlCfg = gsCfg.getfileYaml(`./plugins/xiaoyao-cvs-plugin/config/`, "config") || {}
          for (const key of YAML_FIELDS) {
            if (yamlCfg[key] !== undefined) data[key] = yamlCfg[key]
          }
        } catch (e) {
          Bot.logger.error(`[锅巴] 读取 config.yaml 失败：${e.message}`)
        }
        return data
      },
      setConfigData(data, { Result }) {
        const jsonPart = {}
        const yamlPart = {}
        for (let [ key, value ] of Object.entries(data)) {
          if (isJsonField(key)) jsonPart[key] = value
          else yamlPart[key] = value
        }

        for (let [ keyPath, value ] of Object.entries(jsonPart)) {
          Cfg.set(keyPath, value)
        }

        if (Object.keys(yamlPart).length) {
          try {
            gsCfg.setConfigFields(yamlPart)
          } catch (e) {
            Bot.logger.error(`[锅巴] 写入 config.yaml 失败：${e.message}`)
            return Result.error(`写入配置文件失败：${e.message}`)
          }
        }

        return Result.ok({}, "保存成功~")
      }
    }
  }
}
