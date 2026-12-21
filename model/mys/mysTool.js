// 米游社 App 版本号，跟着官方 APK 走。2.121.0 实测：原有 DS 盐未轮换，
// createQRLogin / getGameList 均 retcode=0，签到签名也照旧被接受（假 stoken 回 -100 而非 -10001）
const APP_VERSION = "2.121.0"
const mhyVersion = "2.11.1"
const salt = "S9Hrn38d2b55PamfIR9BNA3Tx9sQTOem" // k2
// POST 类（社区签到 signIn）的 DS2 盐。旧盐 LyD1rXqMv2GJhnwdvCBjFOKGiKuLY3aO
// 已被服务端拒绝，signIn 固定返回 -10001 invalid request，换这个才通。
// GET 类仍用上面的 salt，不受影响。
const salt2 = "t0qEgfub6cvueAPgR5m9aQWWVciEer7v" // x6
const saltWeb = "sjdNFJB7XxyDWGIAk0eTV8AOCfMJmyEo"// lk2
const oldsalt = "z8DRIUjNDT7IT5IZXvrUAxyupA1peND9"
const passSalt = "JwYDpKvLj6MrMqqYU6jTKF17KNO2PXoS"
// const osSalt = "" // 599uqkwc0dlqu3h6epzjzfhgyyrd44ae rk4xg2hakoi26nljpr099fv9fck1ah10
const osSaltWeb = "" // os 浏览帖子需要用到的salt
const web_api = "https://api-takumi.mihoyo.com"
const os_web_api = "https://api-os-takumi.mihoyo.com"
const os_hk4_api = "https://hk4e-api-os.hoyoverse.com"
const hk4_api = "https://hk4e-api.mihoyo.com"
const hk4_sdk = "https://hk4e-sdk.mihoyo.com"
// 绝区零的签到走独立域名，路径也要多一层 /zzz，不能套 api-takumi 那套
const nap_api = "https://act-nap-api.mihoyo.com"
// bbs-api.mihoyo.com 已废弃，新版 App（2.118+）走 miyoushe 域
const bbs_api = "https://bbs-api.miyoushe.com"
const cloud_api = "https://api-cloudgame.mihoyo.com"
const pass_api = "https://passport-api.mihoyo.com"
const app_id = 2// 崩三 1 未 2 原 4 崩二 7 铁 8 绝 12
const publicKey = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDDvekdPMHN3AYhm/vktJT+YJr7cI5DcsNKqdsx5DZX0gDuWFuIjzdwButrIYPNmRJ1G8ybDIF7oDW2eEpm5sMbL9zs
9ExXCdvqrn51qELbqj0XxtMTIpaCHFSI50PfPpTFV9Xt/hmyVwokoOXFlAEgCn+Q
CgGs52bFoYMtyi+xEQIDAQAB
-----END PUBLIC KEY-----`
const boards = {
  honkai3rd: {
    forumid: 1,
    key: "honkai3rd",
    biz: "bh3_cn",
    // 崩坏3 的签到活动换过 id。旧 id（e202207181446311）仍能取到奖励表，
    // 但 info/sign 固定返回 -500007「签到功能维护中」，看着像官方关停，其实是 id 过期
    actid: "e202306201626331",
    name: "崩坏3",
    url: "https://bbs.mihoyo.com/bh3/",
    signUrl(data, type, api) {
      let dataUrl = {}
      switch (type) {
        case "isSign":
          dataUrl = {
            url: `${api}/event/luna/info`,
            query: `lang=zh-cn&region=${data.region}&act_id=${this.actid}&uid=${data.game_uid}`
          }
          break
        case "sign":
          dataUrl = {
            url: `${api}/event/luna/sign`,
            body: {
              lang: "zh-cn",
              region: data.region,
              act_id: this.actid,
              uid: data.game_uid
            }
          }
          break
        case "home":
          dataUrl = {
            url: `${api}/event/luna/home`,
            query: `lang=zh-cn&act_id=${this.actid}`
          }
          break
      }
      dataUrl.types = "sign"
      return dataUrl
    },
    getReferer() {
      return `https://webstatic.mihoyo.com/bh3/event/euthenia/index.html?bbs_presentation_style=fullscreen&bbs_game_role_required=${this.biz}&bbs_auth_required=true&act_id=${this.actid}&utm_source=bbs&utm_medium=mys&utm_campaign=icon`
    }
  },
  genShin: {
    forumid: 26,
    key: "genshin",
    biz: "hk4e_cn",
    osbiz: "hk4e_global",
    actid: "e202311201442471",
    name: "原神",
    url: "https://bbs.mihoyo.com/ys/",
    signUrl(data, type, api) {
      let dataUrl = {}
      switch (type) {
        case "isSign":
          dataUrl = {
            url: `${api}/event/luna/info`,
            query: `region=${data.region}&act_id=${this.actid}&uid=${data.game_uid}`
          }
          break
        case "sign":
          dataUrl = {
            url: `${api}/event/luna/sign`,
            body: {
              region: data.region,
              act_id: this.actid,
              uid: data.game_uid
            }
          }
          break
        case "home":
          dataUrl = {
            url: `${api}/event/luna/home`,
            query: `act_id=${this.actid}`
          }
          break
      }
      dataUrl.types = "sign"
      return dataUrl
    },
    getReferer() {
      return `https://act.mihoyo.com/bbs/event/signin-ys/index.html?bbs_auth_required=true&act_id=${this.actid}&utm_source=bbs&utm_medium=mys&utm_campaign=icon`
    }
  },
  honkai2: {
    forumid: 30,
    biz: "bh2_cn",
    actid: "e202203291431091",
    name: "崩坏2",
    url: "https://bbs.mihoyo.com/bh2/",
    signUrl(data, type, api) {
      let dataUrl = {}
      switch (type) {
        case "isSign":
          dataUrl = {
            url: `${api}/event/luna/info`,
            query: `lang=zh-cn&region=${data.region}&act_id=${this.actid}&uid=${data.game_uid}`
          }
          break
        case "sign":
          dataUrl = {
            url: `${api}/event/luna/sign`,
            body: {
              lang: "zh-cn",
              region: data.region,
              act_id: this.actid,
              uid: data.game_uid
            }
          }
          break
        case "home":
          dataUrl = {
            url: `${api}/event/luna/home`,
            query: `lang=zh-cn&act_id=${this.actid}`
          }
          break
      }
      dataUrl.types = "sign"
      return dataUrl
    },
    getReferer() {
      return `https://webstatic.mihoyo.com/bbs/event/signin/bh2/index.html?bbs_auth_required=true&act_id=${this.actid}&bbs_presentation_style=fullscreen&utm_source=bbs&utm_medium=mys&utm_campaign=icon`
    }
  },
  tears: {
    forumid: 37,
    biz: "nxx_cn",
    name: "未定事件簿",
    actid: "e202202251749321",
    url: "https://bbs.mihoyo.com/wd/",
    signUrl(data, type) {
      let dataUrl = {}
      switch (type) {
        case "isSign":
          dataUrl = {
            url: `${web_api}/event/luna/info`,
            query: `lang=zh-cn&region=${data.region}&act_id=${this.actid}&uid=${data.game_uid}`
          }
          break
        case "sign":
          dataUrl = {
            url: `${web_api}/event/luna/sign`,
            body: {
              lang: "zh-cn",
              region: data.region,
              act_id: this.actid,
              uid: data.game_uid
            }
          }
          break
        case "home":
          dataUrl = {
            url: `${web_api}/event/luna/home`,
            query: `lang=zh-cn&act_id=${this.actid}`
          }
          break
      }
      dataUrl.types = "sign"
      return dataUrl
    },
    getReferer() {
      return `https://webstatic.mihoyo.com/bbs/event/signin/nxx/index.html?bbs_auth_required=true&bbs_presentation_style=fullscreen&act_id=${this.actid}`
    }
  },
  /** 以下数据待定 由于并未有存在签到入口可能后续会开放 */
  house: {
    forumid: 34,
    name: "大别野",
    url: "https://bbs.mihoyo.com/dby/",
    signUrl(data, type, api) { // 预留方法方便后续迭代
      let dataUrl = {}
      return dataUrl
    }
  },
  honkaisr: {
    forumid: 52,
    name: "崩坏星穹铁道",
    actid: "e202304121516551",
    biz: "hkrpg_cn",
    osbiz: "hkrpg_global",
    url: "https://bbs.mihoyo.com/sr/",
    signUrl(data, type, api) { // 预留方法方便后续迭代
      let dataUrl = {}
      switch (type) {
        case "isSign":
          dataUrl = {
            url: `${api}/event/luna/info`,
            query: `region=${data.region}&act_id=${this.actid}&uid=${data.game_uid}`
          }
          break
        case "sign":
          dataUrl = {
            url: `${api}/event/luna/sign`,
            body: {
              region: data.region,
              act_id: this.actid,
              uid: data.game_uid
            }
          }
          break
        case "home":
          dataUrl = {
            url: `${api}/event/luna/home`,
            query: `act_id=${this.actid}`
          }
          break
      }
      dataUrl.types = "sign"
      return dataUrl
    },
    getReferer() {
      return `https://webstatic.mihoyo.com/bbs/event/signin/hkrpg/index.html?bbs_auth_required=true&act_id=${this.actid}&bbs_auth_required=true&bbs_presentation_style=fullscreen&utm_source=h5&utm_medium=mys&utm_campaign=zj`
    }
  },
  zzz: {
    forumid: 57,
    key: "zzz",
    name: "绝区零",
    biz: "nap_cn",
    osbiz: "nap_global",
    // 绝区零每日签到活动的 act_id（国服）。与其它游戏不同，它的接口在 nap_api 上，
    // 路径固定带一层 /zzz，请求头还要 x-rpc-signgame: zzz
    actid: "e202406242138391",
    url: "https://bbs.mihoyo.com/zzz/",
    signUrl(data, type, api) {
      let dataUrl = {}
      switch (type) {
        case "isSign":
          dataUrl = {
            url: `${nap_api}/event/luna/zzz/info`,
            query: `lang=zh-cn&region=${data.region}&act_id=${this.actid}&uid=${data.game_uid}`
          }
          break
        case "sign":
          dataUrl = {
            url: `${nap_api}/event/luna/zzz/sign`,
            body: {
              lang: "zh-cn",
              region: data.region,
              act_id: this.actid,
              uid: data.game_uid
            }
          }
          break
        case "home":
          dataUrl = {
            url: `${nap_api}/event/luna/zzz/home`,
            query: `lang=zh-cn&act_id=${this.actid}`
          }
          break
      }
      dataUrl.types = "sign"
      return dataUrl
    },
    getReferer() {
      return `https://act.mihoyo.com/`
    }
  },

  /**
   * 星布谷地（2026-12 上线）
   *
   * 与其它游戏的差异：
   * 1. biz 是 `hyg_cn`，不是 `planet_cn`——`planet` 只是米游社版块的 en_name
   * 2. 签到接口本身在 api-takumi 上，但**必须带 `x-rpc-signgame: hyg` 请求头**，
   *    不带会被判成参数不合法（-500001），看起来像接口坏了，实际只是少了这个头
   * 3. 参数结构与其它游戏一致：act_id + region + uid
   *
   * act_id 的来源（2026-12-04 从官方签到页核对）：
   * `https://act.mihoyo.com/planet/community/signin/index.html` 的
   * `__SIGNIN_CONFIG_CACHE__` 里直接写着 act_id / gameId=10 / gameBiz=hyg_cn / biz=hyg，
   * 与这里配置一致。接口路径仍是 `/event/luna/{info,sign,home}`，没有换新接口。
   */
  planet: {
    forumid: 48,
    key: "planet",
    name: "星布谷地",
    biz: "hyg_cn",
    osbiz: "hyg_global",
    actid: "e202611241658231",
    url: "https://bbs.mihoyo.com/planet/",
    signgame: "hyg",
    signUrl(data, type, api) {
      let dataUrl = {}
      switch (type) {
        case "isSign":
          dataUrl = {
            url: `${api}/event/luna/info`,
            query: `lang=zh-cn&region=${data.region}&act_id=${this.actid}&uid=${data.game_uid}`
          }
          break
        case "sign":
          dataUrl = {
            url: `${api}/event/luna/sign`,
            body: {
              lang: "zh-cn",
              region: data.region,
              act_id: this.actid,
              uid: data.game_uid
            }
          }
          break
        case "home":
          dataUrl = {
            url: `${api}/event/luna/home`,
            query: `lang=zh-cn&act_id=${this.actid}`
          }
          break
      }
      dataUrl.types = "sign"
      return dataUrl
    },
    getReferer() {
      // 星布谷地是首页那套「新版签到页」，页面地址带 act_id；
      // 旧游戏仍是 webstatic 上的独立页面
      return `https://act.mihoyo.com/planet/community/signin/index.html?act_id=${this.actid}`
    }
  }
}
export default {
  APP_VERSION,
  mhyVersion,
  salt,
  salt2,
  cloud_api,
  saltWeb,
  oldsalt,
  osSaltWeb,
  web_api,
  os_web_api,
  os_hk4_api,
  app_id,
  hk4_api,
  hk4_sdk,
  nap_api,
  bbs_api,
  publicKey,
  pass_api,
  passSalt,
  boards
}
