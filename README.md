# xiaoyao-cvs-plugin

yunzai-bot 扩展插件，提供米游社签到、米游币、体力查询等功能

项目仅供学习交流使用，严禁用于任何商业用途和非法行为

> **图鉴功能已拆分为独立插件。** 本仓库只管米游社账号凭据、签到、体力与兑换码，
> 不含任何图鉴功能，也不占用 `#图鉴` 开头的任何指令，`#xx图鉴` 请装
> [ObservationPivot-Plugin](https://github.com/Small-JiaJia/ObservationPivot-Plugin)
> （查询时实时读米游社观测枢，官方更新后自动跟上，不用等图库同步）。

## 介绍

逍遥插件为 Yunzai-Bot 提供米游社相关功能支持。

## 先看这里：
> 本插件由 AI 辅助编写，不保证所有 Yunzai 版本 100% 能用，遇到问题自己喂 AI 帮你解决。

## 关于米游社 v2 凭据

米游社改版后，扫码登录返回的凭据从 v1（纯字母数字）变为 **v2 格式**（`v2_xxx`），
原先用于换取登录态的接口只认 v1，会导致扫码成功但后续查询全部失效。

当前版本已全面改用版本无关的换取方式，扫码登录、签到、查询都不再受 v1/v2 影响。
如果遇到登录相关的问题，直接发送 `#刷新ck` 或重新 `#扫码绑定` 即可。

## 功能特性

- 扫码登录 / stoken 绑定
- 登录失效自动刷新（无需手动干预，凭据到期自动续上）
- 体力查询与推送
- 米游币查询与社区签到（各版块共享进度，签一次即可拿满当日奖励）
- 游戏签到（`#米游签到` 一键全签，也可单游戏签：原神、崩坏3、崩坏2、未定事件簿、崩坏星穹铁道、绝区零、星布谷地）
- 云原神签到
- 抽卡记录更新
- 兑换码（原神 / 星铁 / 绝区零手动 + 官方前瞻直播自动兑换；星布谷地手动兑换）

## 安装教程

使用 github：
```
git clone https://github.com/Small-JiaJia/xiaoyao-cvs-plugin.git ./plugins/xiaoyao-cvs-plugin/
pnpm install -P
```

## 使用说明

配合云崽使用：https://gitee.com/Le-niao/Yunzai-Bot

配合喵崽使用：https://gitee.com/yoimiya-kokomi/Miao-Yunzai.git

安装 [锅巴插件](https://gitee.com/guoba-yunzai/guoba-plugin) 后，可在锅巴面板中开关兑换码功能；
其余参数（签到游戏、自动兑换检查间隔等）直接改 `config.yaml`。

## 相关插件

| 插件 | 说明 |
| --- | --- |
| [ObservationPivot-Plugin](https://github.com/Small-JiaJia/ObservationPivot-Plugin) | 原图鉴部分剥离出来的独立插件，`#xx图鉴` 系列指令都由它提供。实时读取米游社观测枢出图 |
| [miao-plugin](https://github.com/yoimiya-kokomi/miao-plugin) | 常用的角色面板插件，与本插件无依赖关系，可自行选择 |

## 命令说明

1. 发送 `#逍遥帮助` 获取帮助面板
2. 发送 `#逍遥版本` 获取更新日志
3. 发送 `#逍遥插件更新` 获取最新代码
4. 发送 `#扫码绑定`（或 `#扫码登录`）扫码绑定米游社账号，群聊 / 私聊均可，取决于配置
5. 发送 `#体力` 查询当前米游社体力，可配合 `#开启体力推送` 定时推送
6. 发送 `#刷新ck` 手动刷新登录凭据。通常不需要：查询遇到登录失效会自动刷新并重试，
   只有长期凭据本身也过期时才需要重新 `#扫码绑定`
7. 游戏签到：`#米游签到` 一次签完所有已勾选的游戏，也可单独签某个游戏，
   如 `#原神签到` / `#崩坏星穹铁道签到` / `#星布谷地签到`；
   签到范围在 `config.yaml` 的 `signlist` 中配置
8. 发送 `#云原神签到` 签到云原神，`#米游币查询` 查询米游币；
   `#米游币全部签到` 手动跑一次米游币社区签到（`#米社全部签到` 同义）
9. 支持 stoken 绑定以及相关操作，如 `#更新抽卡记录`、`#我的stoken`
10. 兑换码：`#使用兑换码` 原神、`*使用兑换码` 星铁、`%使用兑换码` 绝区零；
    不带码时自动取近期收录的码，也可直接跟码。`#自动兑换码开启` 订阅官方前瞻直播码
    （关闭 / 状态同理，前缀换游戏即可）。星布谷地还没有符号前缀，写游戏名即可：
    `#星布谷地使用兑换码 你的码`（`#星布使用兑换码` 同义）；该游戏没有可自动获取的码源，
    码得自己收集。攒了一堆码就一行一个放进 `data/redeem/codes-hyg.txt`（`#` 后面可写备注），
    再发 `#星布谷地一键使用兑换码` 全部试一遍；也可以直接把码跟在指令后面，会先存进文件再试。
    兑换成功的码会记住 7 天，重跑时自动跳过
11. 默认配置文件位于 `./plugins/xiaoyao-cvs-plugin/defSet/config/config.yaml`

## 后续计划

关于插件兼容以及支持问题：

由于喵崽目前 uid 以及 ck 管理部分正在重写，盲目兼容只会不断的进行修改以及完善，如非必要情况可以先不急更新主体

画个大饼，等随缘咕咕咕

## 其他

- [爱发电](https://afdian.net/a/Ctrlcvs)
- 最后再求个 star，你的支持是维护本项目的动力~~
- 素材来源于网络，仅供交流学习使用
- 严禁用于任何商业用途和非法行为
- Yunzai-Bot 官方 QQ 群：213938015（暂时停止新加入）
- 喵喵 Miao-Plugin QQ 群：755269874（暂时停止新加入）
- 闲聊群 342996701

## 致谢

| 项目 | 说明 |
| --- | --- |
| [xiaoyao-cvs-plugin](https://github.com/Ctrlcvs/xiaoyao-cvs-plugin) | 原项目作者 [@ctrlcvs](https://github.com/Ctrlcvs) |
| [xiaoyao-cvs-plugin](https://gitee.com/qsyhh/xiaoyao-cvs-plugin) | 热心二改作者 [@qsyhh](https://gitee.com/qsyhh) |
| [xhh-TL](https://github.com/cchanlan/xhh-TL) | 社区签到校验问题的排查思路、三游戏兑换码的取码源与指令前缀约定、登录失效自动刷新的设计思路参考自该项目，作者 [@cchanlan](https://github.com/cchanlan) |