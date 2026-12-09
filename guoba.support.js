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

/**
 * push 段是嵌套的，面板字段用 `push.xxx` 展平，写回时由 setConfigFields 按层级处理。
 * 这里的默认值必须和 model/push.js 的 DEFAULT_CFG 保持一致，否则面板显示的值和实际行为会打架。
 */
const PUSH_DEFAULTS = {
  enable: false,
  onSign: true,
  onError: true,
  onRedeem: true,
  onNote: false,
  enableWecom: false,
  wecom: "",
  enableDingtalk: false,
  dingtalk: "",
  dingtalkSecret: "",
  enablePushplus: false,
  pushplus: "",
  enableServerchan: false,
  serverchan: "",
  enableTelegram: false,
  telegram: "",
  telegramChat: "",
  enableBark: false,
  bark: "",
  enableCoolpush: false,
  coolpush: "",
  enableTeams: false,
  teams: ""
}

/** push 段里的布尔字段：面板可能传 "true" 字符串，写盘前统一成布尔 */
const PUSH_BOOLS = new Set([
  "push.enable", "push.onSign", "push.onError", "push.onRedeem", "push.onNote",
  "push.enableWecom", "push.enableDingtalk", "push.enablePushplus", "push.enableServerchan",
  "push.enableTelegram", "push.enableBark", "push.enableCoolpush", "push.enableTeams"
])

const toBool = v => v === true || v === "true" || v === 1 || v === "1"

/** 8 个渠道：字段名与 push.js 的 enableXxx 一一对应；credential 是面板上显示的凭据类型 */
const CHANNELS = [
  {
    label: "企业微信", flag: "enableWecom", field: "wecom", credential: "Webhook",
    hint: "群聊右上角 → 群机器人 → 添加机器人 → 复制 Webhook，填 ?key= 后面那串，也可直接填完整地址"
  },
  {
    label: "钉钉", flag: "enableDingtalk", field: "dingtalk", credential: "Webhook",
    hint: "群设置 → 智能群助手 → 添加机器人，填完整 Webhook 地址（含 access_token）"
  },
  {
    label: "PushPlus", flag: "enablePushplus", field: "pushplus", credential: "Token",
    hint: "pushplus.plus 登录后复制 token，也可填带 ?token= 的完整地址"
  },
  {
    label: "Server酱", flag: "enableServerchan", field: "serverchan", credential: "SendKey",
    hint: "sct.ftqq.com 登录后复制 SendKey（SCT 开头），也可填完整地址"
  },
  {
    label: "Telegram", flag: "enableTelegram", field: "telegram", credential: "Bot Token",
    hint: "@BotFather 建 bot 拿 token；chat_id 可用 @userinfobot 查，填在下面那一栏"
  },
  {
    label: "Bark", flag: "enableBark", field: "bark", credential: "Key",
    hint: "Bark App 首页那串 key，也可以直接填完整 https://api.day.app/xxx"
  },
  {
    label: "CoolPush", flag: "enableCoolpush", field: "coolpush", credential: "Skey",
    hint: "酷推 cp.xuthus.cc 后台复制 Skey，也可填完整地址"
  },
  {
    label: "Microsoft Teams", flag: "enableTeams", field: "teams", credential: "Webhook",
    hint: "频道 → 连接器 → Incoming Webhook，填完整地址"
  }
]

/**
 * 游戏签到开关对应 config.yaml 的 signlist（数组，不另存一套字段）。
 * 名单必须与 defSet/json/mys.json 里 game !== false 的版块一致，
 * 也与 model/user.js 的 DEFAULT_SIGNLIST 一致。
 */
const SIGN_GAMES = ["原神", "崩坏3", "崩坏2", "未定事件簿", "崩坏星穹铁道", "绝区零", "星布谷地"]

/** 一个游戏一个开关，字段名 sign.game.<游戏>，保存时由 setConfigData 收成 signlist */
function signGameSchemas() {
  return SIGN_GAMES.map(name => ({
    field: `sign.game.${name}`,
    label: name,
    component: "Switch"
  }))
}

/** 渠道开关 + 取值字段，一个渠道一段 */
function channelSchemas() {
  const out = [{ component: "Divider", label: "推送渠道（先打开开关再填内容，默认全关）" }]
  for (const ch of CHANNELS) {
    out.push({
      field: `push.${ch.flag}`,
      label: `${ch.label} · 启用`,
      bottomHelpMessage: ch.hint,
      component: "Switch"
    })
    out.push({
      field: `push.${ch.field}`,
      label: `${ch.label} · ${ch.credential}`,
      component: "Input",
      componentProps: { placeholder: ch.hint }
    })
    if (ch.field === "dingtalk") {
      out.push({
        field: "push.dingtalkSecret",
        label: "钉钉 · 加签密钥",
        bottomHelpMessage: "安全设置里选了「加签」才需要，以 SEC 开头；没选就留空",
        component: "Input",
        componentProps: { placeholder: "SEC..." }
      })
    }
    if (ch.field === "telegram") {
      out.push({
        field: "push.telegramChat",
        label: "Telegram · chat_id",
        bottomHelpMessage: "机器人要推到哪个会话，填 chat_id",
        component: "Input",
        componentProps: { placeholder: "123456789" }
      })
    }
  }
  return out
}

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
        },
        // ---- 游戏签到开关（落到 config.yaml 的 signlist）----
        // 关掉的游戏连「有没有绑这个游戏」都不查，省一次请求加三秒等待
        { component: "Divider", label: "游戏签到（关掉的游戏不查询、不签到）" },
        ...signGameSchemas(),
        // ---- 外部推送（存 config/config.yaml 的 push 段）----
        // 只对主人开放：锅巴面板本身是主人权限，普通用户没有设置入口
        { component: "Divider", label: "外部推送（结果发到微信 / 钉钉 / 手机）" },
        {
          field: "push.enable",
          label: "推送总开关",
          bottomHelpMessage: "总开关关闭时不会发出任何请求；下面的渠道开关与内容都在这个开关打开后才起作用",
          component: "Switch"
        },
        {
          field: "push.onSign",
          label: "推送 · 三个签到结果",
          bottomHelpMessage: "米游签到 / 米游币签到 / 云原神签到跑完后推送",
          component: "Switch"
        },
        {
          field: "push.onError",
          label: "推送 · 任务异常",
          bottomHelpMessage: "定时任务崩了、签到被中断时推送。最该通知的往往就是这种时候",
          component: "Switch"
        },
        {
          field: "push.onRedeem",
          label: "推送 · 自动兑换码结果",
          bottomHelpMessage: "只有真的兑换出结果才会推，没结果的那几轮不会刷屏",
          component: "Switch"
        },
        {
          field: "push.onNote",
          label: "推送 · 体力提醒",
          bottomHelpMessage: "人多时比较吵，默认关闭",
          component: "Switch"
        },
        ...channelSchemas()
      ],
      getConfigData() {
        // cfg.json 的内容照旧返回，再把 config.yaml 里的兑换码字段和 push 段合并进来
        const data = Cfg.merged()
        try {
          const yamlCfg = gsCfg.getfileYaml(`./plugins/xiaoyao-cvs-plugin/config/`, "config") || {}
          for (const key of YAML_FIELDS) {
            if (yamlCfg[key] !== undefined) data[key] = yamlCfg[key]
          }
          // 嵌套的 push 段按 push.xxx 展平，字段名与上面 schema 一一对应
          const push = yamlCfg.push && typeof yamlCfg.push === "object" ? yamlCfg.push : {}
          for (const [ key, def ] of Object.entries(PUSH_DEFAULTS)) {
            data[`push.${key}`] = push[key] === undefined ? def : push[key]
          }
          // 游戏签到开关：signlist 反过来展平成 sign.game.<游戏>
          const rawSignlist = yamlCfg.signlist
          let signlist
          if (Array.isArray(rawSignlist)) signlist = rawSignlist.map(String)
          // 没配（或写成了空串）时与 user.js 的默认一致：全开
          else if (rawSignlist === undefined || rawSignlist === null || String(rawSignlist).trim() === "") {
            signlist = SIGN_GAMES.slice()
          } else {
            signlist = String(rawSignlist).split("|").map(s => s.trim()).filter(Boolean)
          }
          for (const name of SIGN_GAMES) {
            data[`sign.game.${name}`] = signlist.includes(name)
          }
        } catch (e) {
          Bot.logger.error(`[锅巴] 读取 config.yaml 失败：${e.message}`)
        }
        return data
      },
      setConfigData(data, { Result }) {
        const jsonPart = {}
        const yamlPart = {}
        const signPart = {}
        for (let [ key, value ] of Object.entries(data)) {
          // 面板上的 Switch 有时传字符串，先归一，否则 yaml 里会出现 enable: "true"
          const isBool = PUSH_BOOLS.has(key) || String(key).startsWith("sign.game.") || String(key) === "isRedeem"
          const val = isBool ? toBool(value) : value
          if (String(key).startsWith("sign.game.")) signPart[key] = val
          else if (isJsonField(key)) jsonPart[key] = val
          else yamlPart[key] = val
        }

        // 七个开关收成一个 signlist 数组再写回，不新增配置字段。
        // 面板没传到的按开启处理，避免某次只提交了部分字段时被误判成关闭
        if (Object.keys(signPart).length) {
          yamlPart.signlist = SIGN_GAMES.filter(name => {
            const v = signPart[`sign.game.${name}`]
            return v === undefined ? true : v
          })
        }

        for (let [ keyPath, value ] of Object.entries(jsonPart)) {
          Cfg.set(keyPath, value)
        }

        if (Object.keys(yamlPart).length) {
          try {
            // push.xxx 这类点路径由 setConfigFields 按层级写入，注释与其它段都不动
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
