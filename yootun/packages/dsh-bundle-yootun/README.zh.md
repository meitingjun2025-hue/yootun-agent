---
description: "yootun 产品 bundle：关闭官方品牌行、插入 yootun 客户端与企业插件的 patch 层，供组装桌面 profile 的部署者与扩展该层的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-bundle-yootun

[English](README.md) | 中文

## 概述

`dsh-bundle-yootun` 是 yootun 产品 bundle：实质内容是 `cordis.patch.yml`，经 `dsh.bundle.patch` manifest 字段声明，由 profile composer 在官方 bundle 之后应用（`DESKTOP_BUNDLES` 把 `@deepseek-ai/dsh-im-bundle` 排在它前面）。同 id 行覆盖官方层、后层胜出；`- insert:` 行插入 yootun 插件。node 模块本身不承载运行时 API——它是 Loader 要求的包入口占位。

## IM 行

桌面 profile 把 `@deepseek-ai/dsh-im-bundle` 排在本 bundle 之前组装，生效的 IM 面是下列官方行加 yootun 行。各行由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)推进（M5 收尾兼容门禁；扫码接入行 M4 落地），微信接入的两行与文本渲染器行由[微信 ClawBot 阶段工单](../../docs/1205/features/im-weixin-work-orders.md)推进。

官方 `@deepseek-ai/dsh-im-bundle` 行（原样挂载，除非是被覆盖行）：

| 行 | 插件 | 作用 |
|---|---|---|
| `im-http` | `@deepseek-ai/cordis-plugin-http` | 全部 IM 行共享的 im 隔离 `http` 域（`isolate: { http: im }`）；`timeout: 120000` 约束平台请求。 |
| `im-core` | `@deepseek-ai/cordis-plugin-im-core` | Satori 内核，各适配器在此登记 bot；同在 `http: im` 域。 |
| `im-markdown` | `@deepseek-ai/cordis-plugin-im-markdown` | 登记每条回答序列化所用的 `<markdown>` 元素与工厂。 |
| `im-feishu` | `@deepseek-ai/cordis-plugin-im-adapter-lark` | 飞书 / Lark 长连接；凭据走环境变量，由本 bundle 覆盖（下表）。 |
| `im-qq` | `@deepseek-ai/cordis-plugin-im-adapter-qq` | QQ 官方机器人，默认停用。 |
| `im` | `@deepseek-ai/dsh-im` | 持久 intake、`im/message` 瀑布流、托管会话与出站发布；由本 bundle 覆盖（下表）。 |
| `im-session-commands` | `@deepseek-ai/dsh-im-session-commands` | `/stop` `/clear` `/new` `/status` `/help`，在瀑布流中先于路由插件。 |

yootun 行：

| 行 | 类别 | 作用 |
|---|---|---|
| `im` | 覆盖 | 替换官方 IM 宿主行的 config：`sources` 出厂预置一条通配准入 `yootun-all`（`bot: '*'`、`writable: true`、`store: addressed`——只存 @ 消息，不扩大隐私面）。准入判定上移到注册表提供者按启用 bot 派生的路由规则；运维 patch 仍可改写本行或追加静态来源。`tools.readOnly: true` + `tools.publishFiles: true`：模型侧保留 `im_send_file`、不注册 `im_reply` / `im_send`——答案统一经会话渲染器发布的正文送出，模型侧回复不会在答案卡之外再发第二条重复消息，工作区文件仍可发成图片 / 视频 / 文件消息（飞书 mp4 内嵌可播放、其余为文件卡片）。media 按接入设计第 8 节的默认。 |
| `im-feishu` | 覆盖 | 加 `platform: feishu` 并把凭据钉在 `DSH_FEISHU_APP_ID` / `DSH_FEISHU_APP_SECRET`；未设 `DSH_FEISHU_APP_ID` 时整行停用（`!!js "!process.env.DSH_FEISHU_APP_ID"`）。`inject [im]` 与 `http: im` 隔离沿用官方行。静态适配器行与注册表的动态挂载互斥——产品组合出厂即停用。 |
| `im-session-commands` | 覆盖 | 把 `resettable` 钉在 `[dispatcher, yootun-im-router]`：官方默认只重置 dispatcher 名下的会话，路由插件名下的会话对话 `/clear` 与 `/new` 只会回复「没有可重置的会话」。其余字段沿用插件 schema 缺省。 |
| `yootun-im-router` | 插入 + 覆盖 | 消息路由（`@yootun/dsh-im-router`）：有序规则把 `im/message` 投递进托管会话。覆盖行把托管会话的审批策略钉成 `ask`——与下一行审批卡桥接成对：桥接只在 `ask` 下收得到请求；撤除桥接时必须在同一次改动里把路由默认改回 `never`。`inject [im]`。 |
| `yootun-im-approval` | 插入 | 审批卡桥接（`@yootun/dsh-im-approval`）：托管会话里需审批的工具调用在聊天里出「批准 / 拒绝」卡片，点按钮即决定（超时按拒绝、请求撤回按取消、非托管会话委托官方应答者）。`inject [im]`。 |
| `yootun-im-output` | 插入 | `yootun-card` 流式输出渲染器。 |
| `yootun-im-reactions` | 插入 | 轮次进度指示（`@yootun/dsh-im-reactions`）：在每个托管轮次的触发消息上以平台工作表情回应（开始加 running；结束撤掉并按终局加 done / error；cancelled 只撤不加），并对具备输入状态能力的 bot 维持「对方正在输入」（微信）。无相应能力的 bot 零调用，调用失败只记一条 warn、不触碰轮次本身。`inject [im]`。 |
| `yootun-im-bots` | 插入 | 机器人注册表（`@yootun/dsh-im-bots`）：从 credentials 解析每个注册表 bot 的 secret，按目录表动态挂载对应适配器，为每个启用 bot 派生一条路由规则（来源 `yootun-all`、composition 来自注册表、`output: yootun-card`），并承载三条同源状态/绑定路由。`inject [im]`、`isolate: { http: im }`。 |
| `yootun-im-feishu-setup` | 插入 | 飞书扫码接入（`@yootun/dsh-im-feishu-setup`）：RFC 8628 注册状态机、四条同源 setup 路由，凭据落盘经 `yootunImBots` 服务复用注册表写序。`isolate: { http: im }`——与其余 IM 行同口径取 im 隔离 `http` 实例（产品 profile 的根上没有 `http` 服务），平台请求与适配器走同一传输钩子。 |
| `yootun-ui-im` | 插入 | 设置页「IM机器人」分区（`@yootun/dsh-client-ui-im`）；浏览器半轮询状态路由，渲染扫码区块与补权限按钮，驱动绑定、解绑与 setup 路由。 |
| `im-wecom` | 插入 | 企微智能机器人长连接适配器（`@yootun/cordis-plugin-im-adapter-wecom`）；未设 `DSH_WECOM_BOT_ID` 时整行停用（`!!js "!process.env.DSH_WECOM_BOT_ID"`），`botId` / `secret` 在开发与服务器部署从环境读取（生产由 `yootun-im-bots` 从 credentials 注入）。`inject [im]` 与独立的 `isolate: { http: im }` 隔离，与官方飞书行同口径。 |
| `yootun-im-output-text` | 插入 | 纯文本输出渲染器（`@yootun/dsh-im-output-text`，id `yootun-text`）：轮次终态一次发送，无按钮卡平台的会话用它（目录条目按平台选 `yootun-card` / `yootun-text`；微信 bot 即用本行）。`inject [im]`。 |
| `yootun-im-weixin-setup` | 插入 | 微信扫码接入（`@yootun/dsh-im-weixin-setup`）：申请二维码与状态轮询状态机、四条同源 setup 路由，凭据落盘经 `yootunImBots` 服务。微信适配器没有静态行——凭据只来自扫码，机器人由注册表动态挂载。`isolate: { http: im }`。 |

## 配置样例

产品默认已用通配来源接纳全部 bot，绑定在设置页（或 `POST /api/desktop/yootun/im/bots` 路由）完成；运维 patch 收窄准入或追加静态规则：

```yaml
- id: im
  config:
    sources:
      - { id: yootun-all, bot: '*', writable: true, store: addressed }
      - { id: lark-team, bot: lark:cli_example, chats: [oc_example], users: [ou_operator], writable: true }
- id: yootun-im-router
  config:
    rules:
      - id: default
        sources: [lark-team]
        composition: { agentPreset: standard, provider: yootun, model: deepseek-v4-flash, cwd: /absolute/workspace }
        output: yootun-card
```

patch 挂载的每个裸插件名从本包 `dependencies`（`@yootun/*` 行）或与应用一起组装的官方 bundle 解析（`im`、`im-feishu` 覆盖行不自带 `name`）。

## 命令

```
pnpm --filter @yootun/dsh-bundle-yootun build
pnpm --filter @yootun/dsh-bundle-yootun test
```

组合测试（`tests/im-composition.test.ts`）以真实 Loader 启动官方 `@deepseek-ai/dsh-im-bundle` patch 与本 patch，飞书模块替换为假适配器，断言消息 → 每聊天会话 → 流式卡片路径（`tools.readOnly` + `tools.publishFiles` 下模型工具面：只读工具加 `im_send_file`，无 `im_reply` / `im_send`；脚本化调用把工作区文件经假平台发布）与 `/stop` 处理、假平台上的企微适配器端到端，以及注册表装配（`yootun-im-bots` 行动态挂载种子 bot 并由提供者规则路由其消息）与扫码接入：脚本化传输驱动 路由 → 状态机 → `yootunImBots.upsert`，注册表出现扫码创建的应用及其提供者规则。审批卡桥接用例脚本化一个探针工具（执行体在审批缝上挂起）：卡片出现在聊天里，派发的点击放行（批准）或按失败收场（拒绝）且轮次继续，审批卡就地落为不带按钮的终态。切换演练（`tests/switch-drill.test.ts`）复用同一装配助手（`tests/support/boot-composition.ts`），以聊天键方案不同于企微的占位适配器演练：存量绑定经维护模式 boot 由 `remapChatKeys` 迁移、第二次运行零改写（幂等），占位消息随后以零改动的提供者规则路由进占位方案的会话。切换官方适配器的手册见 [upstream-sync.md 附录 B.2](../../docs/upstream-sync.md)。

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
