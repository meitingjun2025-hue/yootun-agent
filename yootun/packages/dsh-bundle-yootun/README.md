---
description: "The yootun product bundle: the patch layer that disables official brand rows, inserts the yootun client and enterprise plugins, and overrides shared rows, for deployers composing the desktop profile and maintainers extending the layer."
kind: "package-reference"
---

# @yootun/dsh-bundle-yootun

English | [中文](README.zh.md)

## Summary

`dsh-bundle-yootun` is the yootun product bundle: its substance is `cordis.patch.yml`, declared through the `dsh.bundle.patch` manifest field and applied by the profile composer after the official bundles (`DESKTOP_BUNDLES` puts `@deepseek-ai/dsh-im-bundle` directly before it). Same-id rows override the official layer with the later layer winning; `- insert:` rows add yootun plugins. The node module itself carries no runtime API — it is the package entry the Loader requires.

## Model routing and Session logs

The product disables the optional auxiliary model service and its four preference rows. Titles, timeline reports, model translation and automatic review follow the current primary model, including a user selection made in model settings. The default route remains Yootun through TokenHub. The official Session log uploader is disabled independently of model choice. A saved settings row that overrides only its configuration does not reactivate it. This policy does not disable local Session persistence.

## IM rows

The desktop profile composes `@deepseek-ai/dsh-im-bundle` directly before this bundle, so the effective IM surface is the official rows below plus the yootun rows after them. The rows follow the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md) (M5 closed out the compatibility gates; the QR setup row landed in M4); the two WeChat rows and the text-renderer row are advanced by the [WeChat ClawBot work orders](../../docs/1205/features/im-weixin-work-orders.md).

Official `@deepseek-ai/dsh-im-bundle` rows (mounted as-is, unless the row is an override target):

| Row | Plugin | What it does |
|---|---|---|
| `im-http` | `@deepseek-ai/cordis-plugin-http` | The IM-isolated `http` realm (`isolate: { http: im }`) every IM row shares; `timeout: 120000` bounds platform requests. |
| `im-core` | `@deepseek-ai/cordis-plugin-im-core` | The Satori core every adapter registers its bot with; also in the `http: im` realm. |
| `im-markdown` | `@deepseek-ai/cordis-plugin-im-markdown` | Registers the `<markdown>` element and factory each answer is serialized with. |
| `im` | `@deepseek-ai/dsh-im` | Durable intake, the `im/message` waterfall, hosted sessions, outbound publication; overridden by this bundle (below). |
| `im-session-commands` | `@deepseek-ai/dsh-im-session-commands` | `/stop` `/clear` `/new` `/status` `/help` before the router in the waterfall. |
| `im-connector` / `im-connector-ui` / `im-connector-lark` / `im-connector-qq` | `@deepseek-ai/dsh-im-connector*` | The official IM connector (new in 0.3.0): scan-to-create bots, credential storage, per-bot adapter mounts and its settings page. **This product disables the whole group** — bot management is the tier's own registry (`yootun-im-bots` + the `yootun-ui-im` settings section); keeping both would surface two settings pages and two backends. |

yootun rows:

| Row | Kind | What it does |
|---|---|---|
| `im` | override | Replaces the official IM host row's config (`media` / `tools`). **Since 0.3.0 this row carries no admission source**: upstream removed `im.config.sources`, and a `sources` key written here is silently ignored. The wildcard source `yootun-all` (`bot: '*'`, `writable: true`, `store: addressed` — only @-messages are stored, so the privacy surface does not grow) is registered by `yootun-im-bots` at load through `ctx.im.sources.provide`. **Narrow the admission surface with `yootun-im-bots`'s `admitChats` / `admitUsers`** (empty = admit everything, the product default); note that a routing rule's `chats` / `users` filter routing only and never affect admission or storage. `tools.readOnly: true` + `tools.publishFiles: true`: the model side keeps `im_send_file` and drops `im_reply` / `im_send` — the answer goes out through the turn text the session's renderer publishes, so a model-side reply cannot post a second, duplicate message next to the answer card, while a workspace file can still be published as an image / video / file message (Feishu plays an mp4 inline; anything else arrives as a file card). Media comes from the integration design (section 8). |
| `im-feishu` | insert | The static environment-variable mount of the Feishu/Lark long connection (development and server deployments; desktop users mount through the settings-page registry). **Since 0.3.0 the official im-bundle no longer ships a static `im-feishu` row, so this row changed from an override to an insert** and carries its own `name`, `inject [im]` and `isolate: { http: im }`. Credentials are pinned to `DSH_FEISHU_APP_ID` / `DSH_FEISHU_APP_SECRET`; the row is disabled unless `DSH_FEISHU_APP_ID` is set (`!!js "!process.env.DSH_FEISHU_APP_ID"`). Static adapter rows and the registry's dynamic mounts are mutually exclusive — the product composition ships them disabled. |
| `im-session-commands` | override | Pins `resettable` to `[dispatcher, yootun-im-router]`: the official default resets only the dispatcher-owned session, so `/clear` and `/new` would answer "nothing to reset" for the conversation sessions the router owns. Every other field keeps the plugin schema's default. |
| `yootun-im-router` | insert + override | The message router (`@yootun/dsh-im-router`): ordered rules deliver `im/message` into hosted sessions. The override row pins the hosted-session approval policy to `ask` — paired with the approval-card bridge row below: the bridge can only see requests under `ask`, and removing the bridge must restore the router default `never` in the same change. `inject [im]`. |
| `yootun-im-approval` | insert | The approval-card bridge (`@yootun/dsh-im-approval`): an approval-needing tool call in a hosted session surfaces an approve / reject card in the chat, and a click settles the request (timeout rejects, a withdrawn request cancels, non-hosted sessions delegate to the official answerers). `inject [im]`. |
| `yootun-im-output` | insert | The `yootun-card` streaming output renderer. |
| `yootun-im-reactions` | insert | Turn progress indicator (`@yootun/dsh-im-reactions`): reacts to each hosted turn's trigger message with the platform working reaction (running on start; removed on end with done / error by outcome; cancelled removes without adding), and holds a "typing" indicator for bots with the input-status capability (WeChat). Bots without the matching capability see zero calls; a failure logs one warn and never touches the turn. `inject [im]`. |
| `yootun-im-bots` | insert | The bot registry (`@yootun/dsh-im-bots`): resolves each registry bot's secret from credentials, dynamically mounts the matching adapter from its catalog, derives one routing rule per enabled bot (source `yootun-all`, composition from the registry, `output: yootun-card`), and serves the three same-origin status/binding routes. `inject [im]`, `isolate: { http: im }`. |
| `yootun-im-feishu-setup` | insert | The Feishu QR setup (`@yootun/dsh-im-feishu-setup`): the RFC 8628 registration state machine, the four same-origin setup routes, and credential persistence through the `yootunImBots` service. `isolate: { http: im }` — the row takes the IM-isolated `http` instance like every other IM row (the product profile has no root-level `http` service), so the platform requests ride the same transport hooks as the adapters. |
| `yootun-ui-im` | insert | The settings-page "IM bots" section (`@yootun/dsh-client-ui-im`); the browser half polls the status route, renders the QR setup block and repair buttons, and drives the binding, unbinding and setup routes. |
| `im-wecom` | insert | The WeCom smart-bot long-connection adapter (`@yootun/cordis-plugin-im-adapter-wecom`); disabled unless `DSH_WECOM_BOT_ID` is set (`!!js "!process.env.DSH_WECOM_BOT_ID"`), with `botId` / `secret` read from the environment for development and server deployments (production injects them from credentials via `yootun-im-bots`). `inject [im]` and its own `isolate: { http: im }` realm, mirroring the official Feishu row. |
| `yootun-im-output-text` | insert | The plain-text output renderer (`@yootun/dsh-im-output-text`, id `yootun-text`): one send at the settled turn, used by sessions on platforms without button cards (catalog entries pick `yootun-card` / `yootun-text` per platform; WeChat bots use this row). `inject [im]`. |
| `yootun-im-weixin-setup` | insert | WeChat scan-to-bind (`@yootun/dsh-im-weixin-setup`): the QR request and status-poll state machine, four same-origin setup routes, credentials persisted through the `yootunImBots` service. The WeChat adapter has no static row — credentials come only from a scan, and bots mount dynamically from the registry. `isolate: { http: im }`. |

Switching the WeCom adapter to an official one is a patch-row and `catalog.ts` change; the migration manual lives in [upstream-sync.md appendix B.2](../../docs/upstream-sync.md), and `tests/switch-drill.test.ts` drills it: a placeholder adapter with a different chat-key scheme routes through unchanged rules after `remapChatKeys` migrates the stored bindings.

## Configuration example

By default `yootun-im-bots` registers the wildcard source `yootun-all` and admits every bot; binding happens in the settings page (or through the `POST /api/desktop/yootun/im/bots` route). Two operator-patch shapes:

```yaml
# 1) Narrow admission and storage (the only correct place; a routing rule's chats / users filter routing only):
- id: yootun-im-bots
  config:
    admitChats: [lark:cli_example|oc_example]
    admitUsers: [ou_operator]

# 2) Add static routing rules (do not put admission sources on the `im` row — that field was removed in 0.3.0 and is silently ignored):
- id: yootun-im-router
  config:
    rules:
      - id: lark-team
        sources: ['*']
        bots: [lark:cli_example]
        composition: { agentPreset: standard, provider: yootun, model: glm-5.3-flash, cwd: /absolute/workspace }
        output: yootun-card
```

Every bare plugin name the patch mounts resolves from this package's `dependencies` (`@yootun/*` rows, `@deepseek-ai/cordis-plugin-im-adapter-lark`, `@deepseek-ai/dsh-agent-preset`, `@deepseek-ai/dsh-persona`) or from the official bundle the app composes alongside it (the `im` override row carries no `name` of its own).

## Commands

```
pnpm --filter @yootun/dsh-bundle-yootun build
pnpm --filter @yootun/dsh-bundle-yootun test
```

The composition test (`tests/im-composition.test.ts`) boots the official `@deepseek-ai/dsh-im-bundle` patch and this patch on a real Loader with the Feishu module replaced by a fake adapter, and asserts the message → per-chat session → streamed card path (with the model tool face under `tools.readOnly` + `tools.publishFiles`: the read tools plus `im_send_file`, no `im_reply` / `im_send`; a scripted call publishes a workspace file through the fake platform) plus `/stop` handling, the WeCom adapter end-to-end on a fake platform, the registry boot (the `yootun-im-bots` row dynamically mounts the seeded bot and the provider's rule routes it), and the QR setup scan: a scripted transport drives route → state machine → `yootunImBots.upsert`, and the registry gains the scanned application with its provider rule. The approval-card bridge cases script a probe tool whose execute asks at the approval seam: the card appears in the chat, a dispatched click lets the turn continue (approve) or fails the tool (reject), and the card settles in place without buttons. The switch drill (`tests/switch-drill.test.ts`) reuses the same boot helper (shared in `tests/support/boot-composition.ts`) with a placeholder adapter whose chat-key scheme differs from the WeCom one: stored bindings migrate through `remapChatKeys` under a maintenance boot, the second run reports nothing (idempotent), and the placeholder message then routes into the placeholder-scheme session with unchanged provider rules.

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
