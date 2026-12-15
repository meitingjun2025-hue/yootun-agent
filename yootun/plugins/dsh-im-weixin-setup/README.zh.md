---
description: "微信扫码接入插件：状态机、/api/desktop/yootun/im/weixin/setup* 四条同源路由与经注册表服务的落盘回调，供在设置页绑定机器人的部署者阅读。"
kind: "package-reference"
---

# @yootun/dsh-im-weixin-setup

[English](README.md) | 中文

## 概述

本包是设置页扫码绑定流程的微信半边（`@yootun/dsh-im-feishu-setup` 的平台专属同类包）：同一时间只跑一次接入尝试（`start` 取代上一次），35 秒长轮询二维码状态，平台要求时提交配对码，把每种失败收敛到固定错误码与固定文案（响应原文与凭据永不进快照）。二维码申请固定发往源码常量默认接入点；平台下发的接入点（`scaned_but_redirect` 的 redirect host、`confirmed` 的 `baseurl`）必须先通过 https + 微信域名的完整信任校验才被使用。`confirmed` 后落盘回调把客户名称、接入点与绑定人并成一次 `yootunImBots.upsert`（bot_token 进凭据存储，注册表只存引用）；每 bot 工作目录由注册表派生并创建。所有平台请求经注入的 `http`（patch 行的 im 隔离实例）发出；超时由本模块自管（私有 AbortController 与定时器、与尝试的中止信号合并——`timeout` 不交给宿主），并覆盖「请求 + 读体」全过程：头到达而体挂起的应答被同一窗口截断，宿主的超时错误形态不参与分类，挂起的读体不会活过本次尝试。任何路由响应永不携带凭据。

## 路由

四条路由随 webServer 可用性挂在 `/api/desktop/yootun/im/weixin/setup` 下；信任判定、64 KiB 体上限与 405 / 403 / 503 / 400 矩阵沿用 `dsh-im-bots` 路由口径，`platform` / `mode` 不支持即 400。非 `awaiting_input` 状态提交配对码返回 409 `{ status: 'error', reason: 'invalid_state' }`。

| 方法与路径 | 请求体 | 成功响应 |
|---|---|---|
| `GET /api/desktop/yootun/im/weixin/setup` | 空或 `{}` | `{ schemaVersion: 1, platforms: [{ id: 'weixin', modes: ['create'] }], attempt: 快照 \| null }` |
| `POST …/setup/start` | `{ platform: 'weixin', mode: 'create', label: string }` | 同 GET 的响应体（新快照） |
| `POST …/setup/input` | `{ platform: 'weixin', code: string }` | 同上；非 `awaiting_input` 状态 409 |
| `POST …/setup/cancel` | `{}` | 同上 |

服务端校验（设置页同规则预检）：客户名称去首尾空白后 1–64 个 Unicode 码点（按码点计，不是 UTF-16 代码单元）、不含控制字符（U+0000–U+001F、U+007F–U+009F）；配对码去首尾空白后 1–16 位数字或英文字母。

## Config

| 字段 | 默认 | 含义 |
|---|---|---|
| `qrTtlMs` | 300000 | 二维码有效期兜底（客户端兜底；服务端返回 expired 为准）。 |
| `requestTimeoutMs` | 10000 | 申请二维码的单次请求超时。 |
| `pollTimeoutMs` | 35000 | 状态长轮询超时。 |
| `maxPollFailures` | 5 | 轮询阶段连续传输失败多少次后判失败。 |
| `pollRetryDelaysMs` | [1000, 2000, 4000, 8000, 16000] | 轮询失败后的等待；超出按下标取最后一项。 |
| `locale` | `zh` | 快照固定错误文案的语言（设计规格 §10）。设置页按错误码本地化，此处文案是兜底。 |

凭据不进配置——扫码成功经 `yootunImBots` 写入注册表与凭据存储。

## 状态与错误码

状态：`idle` → `starting` → `qr_ready` → `polling` ⇄ `awaiting_input` → `saving` → `succeeded`，终态 `expired` / `cancelled` / `error`。终态之后的在途响应不推进状态、不再武装定时器（settled 守卫）。错误码：`qr_request_rejected`（申请被拒或传输失败）、`poll_failed`（轮询传输失败达上限或 HTTP 4xx）、`invalid_response`（未知状态、响应体不可用、地址不可信）、`already_bound`（平台报 `binded_redirect`）、`verify_code_blocked`（配对码多次错误）、`credentials_incomplete`（confirmed 答复缺 `bot_token` / `ilink_bot_id` / `ilink_user_id` 任一；`baseurl` 可选——缺失沿用本次尝试的接入点）、`credentials_callback_failed`（注册表提交失败；不落盘）。

## 命令

```sh
pnpm --filter @yootun/dsh-im-weixin-setup build   # tsc-compat -p tsconfig.json && tsdown
pnpm --filter @yootun/dsh-im-weixin-setup test    # node --test tests/*.test.ts
```

## 所属工单

微信 ClawBot 特性（实施单 `docs/1205/features/im-weixin.md`，设计规格 `docs/1205/features/im-weixin-design.md`）；接入面随工单 M3 交付。
