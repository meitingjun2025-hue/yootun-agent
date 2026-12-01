---
description: "The yootun Feishu QR setup: scan-to-create and scope repair over the device-authorization protocol, manual binding verification, and the four same-origin setup routes, for deployers onboarding Feishu tenants and maintainers extending the flow."
kind: "package-reference"
---

# @yootun/dsh-im-feishu-setup

English | [中文](README.zh.md)

## Summary

`dsh-im-feishu-setup` lowers the manual steps of onboarding a Feishu bot. It implements the RFC 8628 device-authorization flow of the Feishu open platform directly (`POST https://accounts.feishu.cn/oauth/v1/app/registration`, form-encoded) instead of importing `@larksuiteoapi/node-sdk` — the SDK ships a module-level axios instance that cannot ride `ctx.http`, so a direct client keeps every platform request behind the host's transport hooks, timeouts and proxy policy. One scan either creates an application under the scanning user's tenant (`create` mode) or adds incremental scopes to an already bound one (`repair` mode); on success the plugin hands the credentials to the `yootunImBots` service of `@yootun/dsh-im-bots`, reusing the registry's write order (credential first, atomic registry commit, mount reload) instead of duplicating it. A manual-binding check (`verifyFeishuApp`) validates an appId/secret pair through two public APIs without persisting anything. Four same-origin routes carry the capability table, the attempt snapshot and the control actions; responses never carry a secret.

## Status

Milestone M4: the protocol layer, the registration state machine, the shared scope manifest, the verify client and the four routes are implemented and covered by `tests/protocol.test.ts`, `tests/state-machine.test.ts`, `tests/verify.test.ts`, `tests/routes.test.ts` and `tests/smoke.test.ts`; the composition test in `@yootun/dsh-bundle-yootun` drives route → machine → scripted transport → `yootunImBots.upsert` end to end.

## Configuration

| Field | Default | Description |
|---|---|---|
| `accountsDomain` | `accounts.feishu.cn` | The Feishu-brand accounts host the protocol begins and polls on. |
| `larkAccountsDomain` | `accounts.larksuite.com` | The Lark-brand accounts host a brand switch (`user_info.tenant_brand: 'lark'`) moves to, once. The configured pair also picks the brand for the launcher-host check and the open-platform API host (equal hosts read as Lark). |
| `requestTimeoutMs` | 15000 | Timeout of every protocol / verify request, delivered as the `timeout` config of `ctx.http`. |
| `source` | `yootun-agent` | The `source` suffix of the verification link (`node-sdk/<source>`). |
| `appName` | `{user} 的 yootun 助手` | Application-name preset of a create link; the landing page fills `{user}` with the scanning user's name. Carried on create links only — a repair link never renames the existing application. |
| `appDesc` | 在飞书聊天中直接对话的企业智能体。 | Application-description preset of a create link. |
| `extraTenantScopes` | `[]` | Tenant scopes appended after the shared manifest (see Scopes) for deployments that need more, e.g. the sensitive group-history scope. |

## Routes

Same-origin routes registered while `webServer` is available (the same trust decision as every yootun Host route; 64 KiB body cap; `405` wrong method, `403` untrusted, `503` disposing, `400` rejected body). Responses never carry a secret or a token.

| Route | Method | Request | Response |
|---|---|---|---|
| `/api/desktop/yootun/im/setup` | GET | Empty body | `{ schemaVersion: 1, platforms: [{ id: 'lark', modes: ['create', 'repair'] }], attempt: <snapshot \| null> }` |
| `/api/desktop/yootun/im/setup/start` | POST | `{ platform, mode: 'create' }` or `{ platform, mode: 'repair', appId }` (`^cli_[A-Za-z0-9]+$`) | 200 with the GET body; an unsupported platform or mode answers 400. A repeated start supersedes the previous attempt. |
| `/api/desktop/yootun/im/setup/cancel` | POST | Empty or `{}` | 200 with the GET body after cancellation; no active attempt is a no-op. |
| `/api/desktop/yootun/im/setup/verify` | POST | `{ platform, appId, secret }` | 200 `{ valid: true, name?, openId?, activated? }` or `{ valid: false, reason }` with `reason ∈ invalid_credentials \| bot_unavailable \| verify_failed`. Nothing is persisted. |

The snapshot shape is `{ platform, mode, appId?, state, qrUrl?, expiresAt?, remainingSeconds?, pollIntervalSeconds?, error?: { code, message } }`. `error` carries only the fixed codes `access_denied` / `expired_token` / `registration_failed` / `credentials_callback_failed` / `app_mismatch` / `invalid_credentials` with fixed copy — SDK, network and response text never surface.

## State machine

`RegistrationMachine` holds one attempt at a time. States: `idle | starting | qr_ready | polling | saving | succeeded | expired | cancelled | error`.

- `start({ platform, mode, appId? })` supersedes the previous attempt first (timers cleared, in-flight requests aborted) and opens the new one without blocking; the route answers with the fresh `starting` snapshot.
- A successful `begin` builds the verification link (`from=sdk`, `source=node-sdk/<source>`, `tp=sdk`, mode parameter, presets, `addons`) and passes `assertLauncherUrl` before the link reaches the settings page; the machine enters `qr_ready`, arms the expiry timer (`expires_in`) and polls every `interval` seconds.
- Poll handling: `authorization_pending` keeps polling; `slow_down` adds 5000 ms to the interval; a success carrying `tenant_brand: 'lark'` switches the accounts host once and re-polls immediately (the credentials arrive from the switched domain); `access_denied` settles `error{access_denied}`; a polled `expired_token` or the local expiry timer settles `expired`.
- Success clears the QR and expiry bookkeeping, enters `saving` and awaits the credential callback (the plugin verifies once more for the label — a verify failure falls back to the appId with a warning — then calls `yootunImBots.upsert`, so create and repair both persist and a repair of a rotated secret updates in place); a callback failure settles `error{credentials_callback_failed}`. In repair mode a poll answering a different `client_id` settles `error{app_mismatch}` without persisting.
- The settled guards make an in-flight answer arriving after supersede, cancel or expiry advance nothing and arm no timer (the class of bug the SDK fixed in 1.77.0 for issue #211). Timers are `unref()`-ed and cleared on every terminal state; `dispose` aborts and clears.

## Scopes

The manifest both modes share (`src/scopes.ts`): `preset: false`, tenant scopes, the receive event and the card callback — encoded for the link as `JSON → gzip → base64 → URL-safe`.

```text
tenant scopes: im:message.p2p_msg:readonly, im:message.group_at_msg:readonly,
               im:message:send_as_bot, im:message:readonly, im:message.reactions:write_only,
               im:resource, im:chat:readonly
events.items.tenant: ['im.message.receive_v1']
callbacks.items: ['card.action.trigger']
```

Every name below was checked against the open-platform documentation's 「权限要求」 section on 2026-11-30 (any-of semantics: one of the listed scopes grants the call).

| Adapter API (`vendor/im/adapter-lark/src/api/client.ts`) | Documented scopes (any of) | Manifest entry | Document |
|---|---|---|---|
| `POST /im/v1/messages` (create) | `im:message`, `im:message:send_as_bot`, `im:message:send` | `im:message:send_as_bot` | [发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create) |
| `POST /im/v1/messages/{id}/reply` | same as create | `im:message:send_as_bot` | [回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply) |
| `PATCH /im/v1/messages/{id}` (card in place) | `im:message`, `im:message:send_as_bot`, `im:message:update` | `im:message:send_as_bot` | [更新已发送的消息卡片](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/patch) |
| `PUT /im/v1/messages/{id}` (edit text/post) | same family as patch | `im:message:send_as_bot` | same page, 编辑消息 section |
| `DELETE /im/v1/messages/{id}` (recall) | `im:message`, `im:message:recall`, `im:message:send_as_bot` | `im:message:send_as_bot` | [撤回消息](https://open.feishu.cn/document/server-docs/im-v1/message/delete) |
| `GET /im/v1/messages/{id}` | `im:message`, `im:message:readonly` — group chats additionally require `im:message.group_msg` | `im:message:readonly` | [获取指定消息的内容](https://open.feishu.cn/document/server-docs/im-v1/message/get) |
| `GET /im/v1/messages` (history) | `im:message`, `im:message:readonly`, `im:message.history:readonly` — group chats additionally require `im:message.group_msg` | `im:message:readonly` | [获取会话历史消息](https://open.feishu.cn/document/server-docs/im-v1/message/list) |
| `GET /im/v1/chats/{chat_id}` | `im:chat`, `im:chat:read`, `im:chat:readonly` | `im:chat:readonly` | [获取群信息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/get) |
| `GET /im/v1/chats/{chat_id}/members` | `im:chat`, `im:chat:readonly`, `im:chat.members:read`, `im:chat.group_info:readonly` | `im:chat:readonly` | [获取群成员列表](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/get) |
| `POST /im/v1/images` (upload) | `im:resource`, `im:resource:upload` | `im:resource` | [上传图片](https://open.feishu.cn/document/server-docs/im-v1/image/create) |
| `POST /im/v1/files` (upload) | `im:resource`, `im:resource:upload` | `im:resource` | [上传文件](https://open.feishu.cn/document/server-docs/im-v1/file/create) |
| `GET /im/v1/messages/{id}/resources/{key}` | `im:message`, `im:message:readonly`, `im:message.history:readonly` | `im:message:readonly` | [获取消息中的资源文件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-resource/get) |
| `GET /im/v1/images/{key}` (download) | none | — | [下载图片](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/image/get) |
| `POST /im/v1/messages/{id}/reactions` | `im:message`, `im:message.reactions:write_only` | `im:message.reactions:write_only` | [添加消息表情回复](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create) |
| `GET /im/v1/messages/{id}/reactions` | `im:message.reactions:read`, `im:message:readonly` | `im:message:readonly` | [获取消息表情回复](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/list) |
| `DELETE /im/v1/messages/{id}/reactions/{id}` | `im:message`, `im:message.reactions:write_only` | `im:message.reactions:write_only` | [删除消息表情回复](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/delete) |
| `GET /bot/v3/info` | none (bot capability only) | — | [获取机器人信息](https://open.feishu.cn/document/ukTMukTMukTM/uAjMxEjLwITMx4CMyETM) |
| Event `im.message.receive_v1` | single-chat: `im:message.p2p_msg` / `im:message.p2p_msg:readonly`; group @-mentions: `im:message.group_at_msg` / `im:message.group_at_msg:readonly`; broader group coverage needs the sensitive `im:message.group_msg` family | the two `:readonly` names | [接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) |
| Callback `card.action.trigger` | none | — | [卡片回调](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-callback-communication) |

Deliberately not requested: `im:message.group_msg` (all group messages — sensitive; the design admits @-mentions only, so group-chat history reads fail without it; a deployment that accepts the cost appends it via `extraTenantScopes`), the Slash-command scopes `application:app_slash_command:*` (the native Slash panel is out of scope), and `cardkit:card:write` (the official adapter's cards are `interactive` messages patched in place, not CardKit entities).

Manual verification uses two public APIs with no scope requirement beyond bot capability: `POST /open-apis/auth/v3/tenant_access_token/internal` and `GET /open-apis/bot/v3/info/`. A non-zero platform code on the token step maps to `invalid_credentials`, on the bot step to `bot_unavailable`, transport and malformed answers to `verify_failed`; the token lives only in the second request's `Authorization` header.

## Upgrading

The registration endpoint is an SDK-internal protocol, not a documented open-platform API page. The constants in `src/protocol.ts` (endpoint path, `begin` form fields, URL parameter names, default `expires_in` / `interval`, the 5000 ms `slow_down` increment) were observed in `@larksuiteoapi/node-sdk` 1.64.0 through 1.77.0 (`lib/index.js`, the `registerApp` section) and the core wire format has not changed since 1.64. To upgrade: extract the new SDK tarball, diff its `registerApp` / `encodeAddons` / `startPolling` section against this package's `src/protocol.ts`, and port any changed field. Unknown protocol answers converge to the fixed `registration_failed` code, and the settings page keeps the manual binding form as the fallback, so a drifted field degrades to the manual path instead of misbinding.

## Commands

```
pnpm --filter @yootun/dsh-im-feishu-setup build
pnpm --filter @yootun/dsh-im-feishu-setup test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md) (M4).
