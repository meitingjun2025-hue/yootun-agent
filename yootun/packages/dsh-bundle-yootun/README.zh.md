---
description: "yootun 产品 bundle：关闭官方品牌行、插入 yootun 客户端与企业插件的 patch 层，供组装桌面 profile 的部署者与扩展该层的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-bundle-yootun

[English](README.md) | 中文

## 概述

`dsh-bundle-yootun` 是 yootun 产品 bundle：实质内容是 `cordis.patch.yml`，经 `dsh.bundle.patch` manifest 字段声明，由 profile composer 在官方 bundle 之后应用（`DESKTOP_BUNDLES` 把 `@deepseek-ai/dsh-im-bundle` 排在它前面）。同 id 行覆盖官方层、后层胜出；`- insert:` 行插入 yootun 插件。node 模块本身不承载运行时 API——它是 Loader 要求的包入口占位。

## IM 行

下表 IM 行由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)推进；其余行由后续工单补齐（M3 加 `yootun-im-bots` 与 `yootun-ui-im`）。

| 行 | 类别 | 作用 |
|---|---|---|
| `im` | 覆盖 | 替换官方 IM 宿主行的 config：`sources` 出厂为空（运维 patch 或设置页绑定来源之前不接纳任何聊天），media 与 tools 按接入设计第 8 节的默认。 |
| `im-feishu` | 覆盖 | 加 `platform: feishu` 并把凭据钉在 `DSH_FEISHU_APP_ID` / `DSH_FEISHU_APP_SECRET`；未设 `DSH_FEISHU_APP_ID` 时整行停用（`!!js "!process.env.DSH_FEISHU_APP_ID"`）。`inject [im]` 与 `http: im` 隔离沿用官方行。 |
| `yootun-im-router` | 插入 | `im/message` 路由插件；产品默认不带规则，未配置前不路由任何消息。 |
| `yootun-im-output` | 插入 | `yootun-card` 流式输出渲染器。 |
| `im-wecom` | 插入 | 企微智能机器人长连接适配器（`@yootun/cordis-plugin-im-adapter-wecom`）；未设 `DSH_WECOM_BOT_ID` 时整行停用（`!!js "!process.env.DSH_WECOM_BOT_ID"`），`botId` / `secret` 在开发与服务器部署从环境读取（生产由 `yootun-im-bots` 从 credentials 注入）。`inject [im]` 与独立的 `isolate: { http: im }` 隔离，与官方飞书行同口径。 |

## 配置样例

运维 patch 补齐产品默认留空的部分：

```yaml
- id: im
  config:
    sources:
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

组合测试（`tests/im-composition.test.ts`）以真实 Loader 启动官方 `@deepseek-ai/dsh-im-bundle` patch 与本 patch，飞书模块替换为假适配器，断言消息 → 每聊天会话 → 流式卡片路径与 `/stop` 处理。

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
