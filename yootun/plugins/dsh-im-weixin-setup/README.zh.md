---
description: "微信扫码接入插件：状态机、/api/desktop/yootun/im/weixin/setup* 四条同源路由与经注册表服务的落盘回调，供在设置页绑定机器人的部署者阅读。"
kind: "package-reference"
---

# @yootun/dsh-im-weixin-setup

[English](README.md) | 中文

## 概述

本包是设置页扫码绑定流程的微信半边（`@yootun/dsh-im-feishu-setup` 的平台专属同类包）：设计（设计规格 7.5）同一时间只跑一次接入尝试，长轮询二维码状态，平台要求时提交配对码，把每种失败收敛到固定错误码，`confirmed` 后经 `yootunImBots` 服务落盘——bot_token 进凭据存储，客户名称、每 bot 独立工作目录、接入点与绑定人进注册表记录。所有平台请求经注入的 `http`（patch 行的 im 隔离实例）发出，任何路由响应永不携带凭据。本阶段只挂载插件身份与 `Config` schema；协议客户端、状态机、路由与落盘回调是后续工单的内容（见「当前阶段」）。

## 当前阶段

工单 M0（脚手架）：插件身份（`yootun-im-weixin-setup`，inject `http` / `yootunImBots` / `credentials`）与 `Config` schema（`qrTtlMs`、`requestTimeoutMs`、`pollTimeoutMs`、`maxPollFailures`、`pollRetryDelaysMs`）已定。协议客户端、状态机、路由与落盘回调随工单 M3 落地（设计规格 §7.5）。

## 命令

```sh
pnpm --filter @yootun/dsh-im-weixin-setup build   # tsc -p tsconfig.json && tsdown
pnpm --filter @yootun/dsh-im-weixin-setup test    # node --test tests/*.test.ts
```

## 所属工单

微信 ClawBot 特性（实施单 `docs/1205/features/im-weixin.md`，设计规格 `docs/1205/features/im-weixin-design.md`）。本阶段是 M0；接入面在 M3 交付。
