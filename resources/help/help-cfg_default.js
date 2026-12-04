/*
* 请勿直接修改此文件，可能会导致后续更新冲突
* 如需自定义可将文件复制一份，重命名为 help-cfg.js 后编辑
* */

export const helpCfg = {
  title: "逍遥帮助",
  subTitle: "Yunzai-Bot & xiaoyao-cvs-Plugin"
}

export const helpList = [
  {
    group: "信息查询",
    list: [
      {
        icon: 14,
        title: "#体力",
        desc: "重写原有的查询当前米游社体力"
      },
      {
        icon: 61,
        title: "#米游币查询",
        desc: "查询米游社账号米游币余额"
      }
    ]
  },
  {
    group: "stoken功能",
    list: [
      {
        icon: 75,
        title: "#更新抽卡记录",
        desc: "（更新|获取） 抽卡记录"
      },
      {
        icon: 74,
        title: "#mys原神签到",
        desc: "米游币社区签到（各版块共享进度，签一次即可）"
      },
      {
        icon: 92,
        title: "#刷新ck",
        desc: "手动刷新登录凭据（通常不用：失效会自动刷新）"
      }
    ]
  },
  {
    group: "其他功能",
    list: [
      {
        icon: 79,
        title: "#扫码绑定",
        desc: "扫码绑定米游社账号（群聊 / 私聊均可，取决于配置）"
      },
      {
        icon: 77,
        title: "#云原神签到",
        desc: "云原神签到"
      },
      {
        icon: 78,
        title: "#米游签到",
        desc: "一键签到所有已勾选游戏，也可只签单个（原神 / 星铁 / 绝区零 等）"
      },
      {
        icon: 78,
        title: "#崩坏3签到",
        desc: "单游戏签到（崩坏3|崩坏2|未定事件簿|原神|崩坏星穹铁道|绝区零|星布谷地）"
      },
      {
        icon: 80,
        title: "#使用兑换码",
        desc: "前缀区分游戏：# 原神、* 星铁、% 绝区零；不带码时兑换近期收录的码"
      },
      {
        icon: 82,
        title: "#星布谷地使用兑换码",
        desc: "星布谷地暂时没有符号前缀，写游戏名即可；码只能自己收集，没有自动码源"
      },
      {
        icon: 83,
        title: "#一键使用兑换码",
        desc: "把攒在本地码文件里的码全部试一遍，带上新码会先存进去再试"
      },
      {
        icon: 81,
        title: "#自动兑换码开启",
        desc: "订阅官方前瞻直播码，每 10 分钟检查一次；关闭 / 状态同前缀"
      }
    ]
  },
  {
    group: "管理命令，仅管理员可用",
    auth: "master",
    list: [
      {
        icon: 57,
        title: "#开启体力推送",
        desc: "同样可用 #关闭体力推送；群里可按阈值设置（阈值|上限+数字）"
      },
      {
        icon: 58,
        title: "#逍遥模板更新",
        desc: "用于获取最新的体力模板"
      },
      {
        icon: 60,
        title: "#逍遥插件更新",
        desc: "用于获取最新的插件包数据"
      }
    ]
  }
]
