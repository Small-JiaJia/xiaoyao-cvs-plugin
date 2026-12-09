import { Cfg } from "./components/index.js"
import gsCfg, { SIGN_GAMES, resolveEnabledGames } from "./model/gsCfg.js"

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

/**
 * 三类签到任务的启用开关、定时与成功推送：落 config.yaml 顶层。
 *
 * 启用与定时在 apps/index.js 的 task() 注册任务时读一次，改完需重启；
 * 三个成功推送开关由每次任务实例化时读取，改完即时生效。
 */
const SIGN_DEFAULTS = {
  isSign: false,
  allSignTime: "0 2 0 * * ?",
  isAllSign: false,
  ismysSign: false,
  mysBbsTime: "0 2 0 * * ?",
  isPushSign: false,
  isCloudSign: false,
  cloudSignTime: "0 2 4 * * ?",
  isCloudSignMsg: false
}

/** 上面这批里的布尔字段：面板可能传 "true" 字符串，写盘前要归一 */
const SIGN_BOOLS = new Set([
  "isSign", "isAllSign", "ismysSign", "isPushSign", "isCloudSign", "isCloudSignMsg"
])

/** 定时表达式对应的面板名称与启用开关：任务没启用时允许留空 */
const SIGN_TIME_TASKS = {
  allSignTime: { label: "米游社签到 · 定时", enabled: "isSign" },
  mysBbsTime: { label: "米游币签到 · 定时", enabled: "ismysSign" },
  cloudSignTime: { label: "云原神签到 · 定时", enabled: "isCloudSign" }
}

/** config.yaml 顶层字段，readYaml 时取出来给面板显示 */
const YAML_FIELDS = [ ...Object.keys(SIGN_DEFAULTS), "isRedeem" ]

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

/** 一个游戏一个开关，字段名 sign.game.<游戏>，保存时由 setConfigData 写回 signGames */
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
        // ---- 自动签到：三个任务各自独立，开关 + 定时 + 推送 ----
        // 开关与时间只在启动时读一次，所以每组都标明「重启生效」
        { component: "Divider", label: "自动签到（启用与定时改完需重启）" },
        {
          field: "isSign",
          label: "米游社签到 · 启用",
          bottomHelpMessage: "每天按下面的时间自动签游戏内每日签到，签哪些游戏看下一段的游戏清单；改完需重启",
          component: "Switch"
        },
        {
          field: "allSignTime",
          label: "米游社签到 · 定时",
          bottomHelpMessage: "Cron 六位：秒 分 时 日 月 周。默认 0 2 0 * * ?（每天 00:02）；任务启用时不能留空，改完需重启",
          component: "Input",
          componentProps: { placeholder: "0 2 0 * * ?" }
        },
        {
          field: "isAllSign",
          label: "米游社签到 · 成功推送",
          bottomHelpMessage: "签到成功后私聊发一条「自动签到成功」。当天已签、失败都不推；改完即时生效，不用重启",
          component: "Switch"
        },
        // ---- 游戏签到开关（落到 config.yaml 的 signGames，旧 signlist 仍兼容）----
        // 签到时不查关掉游戏的绑定，省一次请求加三秒等待；#签到查询、#体力、面板等查询只看 CK，不受这里影响
        { component: "Divider", label: "游戏清单（关掉只影响签到，#体力/面板等查询不受影响）" },
        ...signGameSchemas(),
        { component: "Divider", label: "米游币签到（社区，和游戏内签到是两件事）" },
        {
          field: "ismysSign",
          label: "米游币签到 · 启用",
          bottomHelpMessage: "米游币任务与社区签到，按米游社账号跑，与游戏内签到互不影响；改完需重启",
          component: "Switch"
        },
        {
          field: "mysBbsTime",
          label: "米游币签到 · 定时",
          bottomHelpMessage: "Cron 六位：秒 分 时 日 月 周。默认 0 2 0 * * ?（每天 00:02）；任务启用时不能留空，改完需重启",
          component: "Input",
          componentProps: { placeholder: "0 2 0 * * ?" }
        },
        {
          field: "isPushSign",
          label: "米游币签到 · 成功推送",
          bottomHelpMessage: "只有本轮真的签到成功才推，已签和失败都不推；改完即时生效，不用重启",
          component: "Switch"
        },
        { component: "Divider", label: "云原神签到（每天 04:00 重置）" },
        {
          field: "isCloudSign",
          label: "云原神签到 · 启用",
          bottomHelpMessage: "按天领云原神奖励，和游戏内签到互不影响；凭据需先 #云原神绑定；改完需重启",
          component: "Switch"
        },
        {
          field: "cloudSignTime",
          label: "云原神签到 · 定时",
          bottomHelpMessage: "Cron 六位：秒 分 时 日 月 周。默认 0 2 4 * * ?（每天 04:02）；任务启用时不能留空，改完需重启",
          component: "Input",
          componentProps: { placeholder: "0 2 4 * * ?" }
        },
        {
          field: "isCloudSignMsg",
          label: "云原神签到 · 成功推送",
          bottomHelpMessage: "只有本轮确认领到奖励才推；当天已领、失败都不推；改完即时生效，不用重启",
          component: "Switch"
        },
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
          // 老部署的 config.yaml 可能缺这些字段（模板只在整份文件不存在时复制，从不补字段），
          // 缺了就给默认值，否则面板上开关是空的，用户以为配置丢了
          for (const key of YAML_FIELDS) {
            const val = yamlCfg[key] === undefined ? SIGN_DEFAULTS[key] : yamlCfg[key]
            if (val !== undefined) data[key] = val
          }
          // 嵌套的 push 段按 push.xxx 展平，字段名与上面 schema 一一对应
          const push = yamlCfg.push && typeof yamlCfg.push === "object" ? yamlCfg.push : {}
          for (const [ key, def ] of Object.entries(PUSH_DEFAULTS)) {
            data[`push.${key}`] = push[key] === undefined ? def : push[key]
          }
          // 游戏签到开关：从 signGames 展开，旧配置的 signlist 会自动兼容
          const enabled = resolveEnabledGames(yamlCfg)
          for (const name of SIGN_GAMES) {
            data[`sign.game.${name}`] = enabled.includes(name)
          }
        } catch (e) {
          Bot.logger.error(`[锅巴] 读取 config.yaml 失败：${e.message}`)
        }
        return data
      },
      setConfigData(data, { Result }) {
        // 只校验已启用的任务：停用的任务允许留空，避免「关掉功能却连别的设置都存不了」
        for (const [ key, { label, enabled } ] of Object.entries(SIGN_TIME_TASKS)) {
          if (!toBool(data[enabled])) continue
          const v = data[key]
          if (v === undefined) continue
          const cron = String(v ?? "").trim()
          if (!cron) {
            return Result.error(`${label} 不能留空：该任务已启用。想暂停请先关掉启用开关`)
          }
          const parts = cron.split(/\s+/).length
          if (parts !== 6) {
            return Result.error(`${label} 的 Cron 应为六位：秒 分 时 日 月 周，当前是 ${parts} 段`)
          }
        }
        const jsonPart = {}
        const yamlPart = {}
        const signPart = {}
        for (let [ key, value ] of Object.entries(data)) {
          // 面板上的 Switch 有时传字符串，先归一，否则 yaml 里会出现 enable: "true"
          const isBool = PUSH_BOOLS.has(key) || SIGN_BOOLS.has(key)
            || String(key).startsWith("sign.game.") || String(key) === "isRedeem"
          const val = isBool ? toBool(value) : value
          if (String(key).startsWith("sign.game.")) signPart[key] = val
          else if (isJsonField(key)) jsonPart[key] = val
          else yamlPart[key] = val
        }

        // 七个开关写成 signGames；signlist 同步一份镜像，旧版本或手改旧字段仍可用
        if (Object.keys(signPart).length) {
          // 面板没传到的开关按当前配置保留，不因为一次部分提交把别的游戏关掉
          const current = new Set(resolveEnabledGames(
            gsCfg.getfileYaml(`./plugins/xiaoyao-cvs-plugin/config/`, "config") || {}
          ))
          const signGames = {}
          for (const name of SIGN_GAMES) {
            const v = signPart[`sign.game.${name}`]
            signGames[name] = v === undefined ? current.has(name) : v
          }
          yamlPart.signGames = signGames
          yamlPart.signlist = SIGN_GAMES.filter(name => signGames[name])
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
