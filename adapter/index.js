import plugin from "../../../lib/plugins/plugin.js"
import * as Apps from "../apps/index.js"
import { render } from "./render.js"
import { checkAuth, getMysApi } from "./mys.js"

/**
 * 插件优先级，数字越小越先执行
 *
 * 必须低于 genshin 插件的兑换码规则（priority 1000）：`#兑换码使用XXX` 是对方
 * 「兑换」按钮的回调写法，两边正则都能命中。只有这里先接管，才能走本插件的
 * 多角色兑换、账号级节流和批量逻辑；一旦调高，就会被对方先接走，只兑一个角色。
 */
const PRIORITY = 50

export class atlas extends plugin {
  constructor(e) {
    let rule = { reg: ".+", fnc: "dispatch" }
    let event = e?.event || e?.sub_type
    super({
      name: "xiaoyao-cvs-plugin",
      desc: "逍遥插件",
      event: event === "poke" ? "notice.*.poke" : "message",
      priority: PRIORITY,
      rule: [ rule ]
    })
    Object.defineProperty(rule, "log", {
      get: () => !!this.isDispatch
    })
  }

  accept() {
    if (!this.e.msg && (this.e.file || (Array.isArray(this.e.message) && this.e.message.some(m => m?.type === 'file')))) this.e.msg = '[文件]'
    if (this.event === "notice.*.poke" && this.e.target_id === Bot.uin) {
      this.e.user_id = this.e.operator_id
      this.e.msg = "#poke#"
    }
    this.e.original_msg = this.e.original_msg || this.e.msg
  }

  async dispatch(e) {
    const hasFile = Boolean(e.file || (Array.isArray(e.message) && e.message.some(m => m?.type === 'file')))
    let msg = e.original_msg || e.msg || (hasFile ? '[文件]' : '')
    if (!msg) return false

    e.checkAuth = async function(cfg) {
      return await checkAuth(e, cfg)
    }
    e.getMysApi = async function(cfg) {
      return await getMysApi(e, cfg)
    }
    msg = msg.replace(/#|＃/, "#").trim()
    for (let fn in Apps.rule) {
      let cfg = Apps.rule[fn]
      // eslint-disable-next-line import/namespace
      let handler = Apps[fn]
      if (handler && ((cfg.file && hasFile) || new RegExp(cfg.reg).test(msg))) {
        let ret = await handler(e, { render })
        if (ret === true) return true
      }
    }
    return false
  }
}
