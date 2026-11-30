---
description: "yootun 飞书扫码接入：设备授权协议直连的扫码建应用与增量补权限、手动绑定校验与四条同源 setup 路由，供接入飞书租户的运维与扩展本流程的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-im-feishu-setup

[English](README.md) | 中文

## 摘要

`dsh-im-feishu-setup` 降低企业接入飞书机器人的手工步骤。它直连实现飞书开放平台的 RFC 8628 设备授权流程（`POST https://accounts.feishu.cn/oauth/v1/app/registration`，form 编码），不引入 `@larksuiteoapi/node-sdk`——SDK 持有模块级 axios 实例，无法注入 `ctx.http`，直连客户端让所有平台请求留在宿主的传输钩子、超时与代理策略之内。一次扫码要么在扫码人所属租户下创建应用（create 模式），要么为已绑定应用增量叠加权限（repair 模式）；成功后插件把凭据交给 `@yootun/dsh-im-bots` 的 `yootunImBots` 服务，复用注册表的写序（凭据先写、注册表原子提交、挂载重载）而不复制它。手动绑定校验（`verifyFeishuApp`）经两个公开 API 校验 appId/secret 对，不落任何盘。四条同源路由承载能力表、attempt 快照与控制动作；响应永不携带 secret。

## 状态

里程碑 M4：协议层、注册状态机、共用权限清单、verify 客户端与四条路由均已实现，由 `tests/protocol.test.ts`、`tests/state-machine.test.ts`、`tests/verify.test.ts`、`tests/routes.test.ts` 与 `tests/smoke.test.ts` 覆盖；`@yootun/dsh-bundle-yootun` 的组合测试端到端驱动 路由 → 状态机 → 假传输 → `yootunImBots.upsert`。

## 配置

| 字段 | 缺省 | 说明 |
|---|---|---|
| `accountsDomain` | `accounts.feishu.cn` | 飞书品牌的 accounts 域，协议 begin / poll 主机。 |
| `larkAccountsDomain` | `accounts.larksuite.com` | Lark 品牌的 accounts 域，`user_info.tenant_brand: 'lark'` 时切换（只切一次）。配置的这对域同时决定启动页主机校验与开放平台 API 主机的品牌（两域相等按 Lark 处理）。 |
| `requestTimeoutMs` | 15000 | 每次协议 / 校验请求的超时，经 `ctx.http` 的 `timeout` 配置下发。 |
| `source` | `yootun-agent` | 验证链接的 `source` 后缀（`node-sdk/<source>`）。 |
| `appName` | `{user} 的 yootun 助手` | 创建链接的应用名预设；落地页把 `{user}` 替换为扫码人姓名。仅 create 链接携带——repair 链接不改既有应用名。 |
| `appDesc` | 在飞书聊天中直接对话的企业智能体。 | 创建链接的应用描述预设。 |
| `extraTenantScopes` | `[]` | 追加在共用清单之后的 tenant scopes（见「权限清单」），供需要更多权限的部署使用，如敏感的群历史权限。 |

## 路由

同源路由，随 `webServer` 可用性注册（与其余 yootun Host 路由同一信任判定；64 KiB 体上限；`405` 非本方法、`403` 不信任、`503` 卸载中、`400` 请求体违约）。响应永不携带 secret 或 token。

| 路由 | 方法 | 请求 | 响应 |
|---|---|---|---|
| `/api/desktop/yootun/im/setup` | GET | 空体 | `{ schemaVersion: 1, platforms: [{ id: 'lark', modes: ['create', 'repair'] }], attempt: <快照 \| null> }` |
| `/api/desktop/yootun/im/setup/start` | POST | `{ platform, mode: 'create' }` 或 `{ platform, mode: 'repair', appId }`（`^cli_[A-Za-z0-9]+$`） | 200 返回 GET 体；未知平台 / 不支持模式 400。重复 start 取代前一次。 |
| `/api/desktop/yootun/im/setup/cancel` | POST | 空体或 `{}` | 200 返回取消后的 GET 体；无进行中 attempt 为 no-op。 |
| `/api/desktop/yootun/im/setup/verify` | POST | `{ platform, appId, secret }` | 200 `{ valid: true, name?, openId?, activated? }` 或 `{ valid: false, reason }`，`reason ∈ invalid_credentials \| bot_unavailable \| verify_failed`。不落盘。 |

快照形态：`{ platform, mode, appId?, state, qrUrl?, expiresAt?, remainingSeconds?, pollIntervalSeconds?, error?: { code, message } }`。`error` 只带固定码 `access_denied` / `expired_token` / `registration_failed` / `credentials_callback_failed` / `app_mismatch` / `invalid_credentials` 与固定文案——SDK、网络与响应原文不外露。

## 状态机

`RegistrationMachine` 同一时间持有一个 attempt。状态：`idle | starting | qr_ready | polling | saving | succeeded | expired | cancelled | error`。

- `start({ platform, mode, appId? })` 先取代上一次（清定时器、中止在途请求）再开新的，不阻塞；路由以全新 `starting` 快照应答。
- `begin` 成功后构建验证链接（`from=sdk`、`source=node-sdk/<source>`、`tp=sdk`、模式参数、预设、`addons`），进入设置页之前过 `assertLauncherUrl`；状态机进入 `qr_ready`，武装到期定时器（`expires_in`）并按 `interval` 秒轮询。
- 轮询处置：`authorization_pending` 保持轮询；`slow_down` 间隔 +5000 ms；成功答复携带 `tenant_brand: 'lark'` 时切换 accounts 域（只切一次）并立即重投（凭据由切换后的域下发）；`access_denied` 收敛 `error{access_denied}`；轮询返回 `expired_token` 或本地到期定时器收敛 `expired`。
- 成功先清二维码与到期簿记，进入 `saving` 并等待凭据回调（插件先取一次应用名作 label——verify 失败回落 appId 并记 warn——再调 `yootunImBots.upsert`，创建与修复都落盘，修复轮换后的 secret 就地更新）；回调失败收敛 `error{credentials_callback_failed}`。repair 模式下 poll 返回的 `client_id` 与目标不一致收敛 `error{app_mismatch}` 且不落盘。
- settled 守卫：被取代、取消或到期之后到达的在途答复不推进状态、不武装定时器（SDK 1.77.0 为 issue #211 修复的同类问题）。定时器 `unref()` 并在终态清除；`dispose` 中止并清场。

## 权限清单

两种模式共用的清单（`src/scopes.ts`）：`preset: false`、tenant scopes、接收事件与卡片回调——按 `JSON → gzip → base64 → URL-safe` 编码进链接。

```text
tenant scopes: im:message.p2p_msg:readonly, im:message.group_at_msg:readonly,
               im:message:send_as_bot, im:message:readonly, im:message.reactions:write_only,
               im:resource, im:chat:readonly
events.items.tenant: ['im.message.receive_v1']
callbacks.items: ['card.action.trigger']
```

下表每个名称都对照开放平台文档「权限要求」核实过（2026-11-30；任一语义：列出台项任一权限即可调用）。

| 适配器 API（`vendor/im/adapter-lark/src/api/client.ts`） | 文档权限（任一） | 清单项 | 文档 |
|---|---|---|---|
| `POST /im/v1/messages`（发送） | `im:message`、`im:message:send_as_bot`、`im:message:send` | `im:message:send_as_bot` | [发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create) |
| `POST /im/v1/messages/{id}/reply`（回复） | 同发送 | `im:message:send_as_bot` | [回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply) |
| `PATCH /im/v1/messages/{id}`（卡片原地更新） | `im:message`、`im:message:send_as_bot`、`im:message:update` | `im:message:send_as_bot` | [更新已发送的消息卡片](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/patch) |
| `PUT /im/v1/messages/{id}`（编辑文本 / 富文本） | 与 patch 同族 | `im:message:send_as_bot` | 同页「编辑消息」节 |
| `DELETE /im/v1/messages/{id}`（撤回） | `im:message`、`im:message:recall`、`im:message:send_as_bot` | `im:message:send_as_bot` | [撤回消息](https://open.feishu.cn/document/server-docs/im-v1/message/delete) |
| `GET /im/v1/messages/{id}`（读单条） | `im:message`、`im:message:readonly`——群聊另需 `im:message.group_msg` | `im:message:readonly` | [获取指定消息的内容](https://open.feishu.cn/document/server-docs/im-v1/message/get) |
| `GET /im/v1/messages`（会话历史） | `im:message`、`im:message:readonly`、`im:message.history:readonly`——群聊另需 `im:message.group_msg` | `im:message:readonly` | [获取会话历史消息](https://open.feishu.cn/document/server-docs/im-v1/message/list) |
| `GET /im/v1/chats/{chat_id}` | `im:chat`、`im:chat:read`、`im:chat:readonly` | `im:chat:readonly` | [获取群信息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/get) |
| `GET /im/v1/chats/{chat_id}/members` | `im:chat`、`im:chat:readonly`、`im:chat.members:read`、`im:chat.group_info:readonly` | `im:chat:readonly` | [获取群成员列表](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/get) |
| `POST /im/v1/images`（上传图片） | `im:resource`、`im:resource:upload` | `im:resource` | [上传图片](https://open.feishu.cn/document/server-docs/im-v1/image/create) |
| `POST /im/v1/files`（上传文件） | `im:resource`、`im:resource:upload` | `im:resource` | [上传文件](https://open.feishu.cn/document/server-docs/im-v1/file/create) |
| `GET /im/v1/messages/{id}/resources/{key}` | `im:message`、`im:message:readonly`、`im:message.history:readonly` | `im:message:readonly` | [获取消息中的资源文件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-resource/get) |
| `GET /im/v1/images/{key}`（下载图片） | 无 | — | [下载图片](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/image/get) |
| `POST /im/v1/messages/{id}/reactions` | `im:message`、`im:message.reactions:write_only` | `im:message.reactions:write_only` | [添加消息表情回复](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create) |
| `GET /im/v1/messages/{id}/reactions` | `im:message.reactions:read`、`im:message:readonly` | `im:message:readonly` | [获取消息表情回复](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/list) |
| `DELETE /im/v1/messages/{id}/reactions/{id}` | `im:message`、`im:message.reactions:write_only` | `im:message.reactions:write_only` | [删除消息表情回复](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/delete) |
| `GET /bot/v3/info` | 无（仅需机器人能力） | — | [获取机器人信息](https://open.feishu.cn/document/ukTMukTMukTM/uAjMxEjLwITMx4CMyETM) |
| 事件 `im.message.receive_v1` | 单聊：`im:message.p2p_msg` / `im:message.p2p_msg:readonly`；群聊 @ 机器人：`im:message.group_at_msg` / `im:message.group_at_msg:readonly`；更大的群覆盖需敏感的 `im:message.group_msg` 族 | 前两个 `:readonly` 名称 | [接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) |
| 回调 `card.action.trigger` | 无 | — | [卡片回调](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-callback-communication) |

刻意不申请：`im:message.group_msg`（全群消息，敏感权限；设计只接纳 @ 消息，因此群聊历史读取不可用——接受代价的部署经 `extraTenantScopes` 追加）、Slash 命令面 `application:app_slash_command:*`（原生 Slash 面板列为不做）、`cardkit:card:write`（官方适配器的卡片是原地 PATCH 的 `interactive` 消息，不是 CardKit 实体）。

手动校验走两个公开 API，除机器人能力外不要求权限：`POST /open-apis/auth/v3/tenant_access_token/internal` 与 `GET /open-apis/bot/v3/info/`。token 步的非零平台 code 归类 `invalid_credentials`，bot 步归类 `bot_unavailable`，传输与畸形应答归类 `verify_failed`；token 只出现在第二个请求的 `Authorization` 头里。

## 升级

注册端点属 SDK 内部协议，不是开放平台 API 文档页。`src/protocol.ts` 的协议常量（端点路径、`begin` 表单字段、URL 参数名、缺省 `expires_in` / `interval`、`slow_down` 的 5000 ms 增量）观察自 `@larksuiteoapi/node-sdk` 1.64.0–1.77.0（`lib/index.js` 的 `registerApp` 区段），核心线格式自 1.64 起未变。升级核对步骤：解包新版 SDK tarball，把其 `registerApp` / `encodeAddons` / `startPolling` 区段与本包 `src/protocol.ts` 对照，改动字段随迁。未知协议答复统一收敛为固定 `registration_failed` 码，设置页保留手动绑定表单兜底——字段漂移退化为手动路径，不会错绑。

## 命令

```
pnpm --filter @yootun/dsh-im-feishu-setup build
pnpm --filter @yootun/dsh-im-feishu-setup test
```

## 工单

由 [飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)（M4）跟踪。
