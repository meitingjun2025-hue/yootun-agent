---
description: "The yootun product bundle: the patch layer that disables official brand rows, inserts the yootun client and enterprise plugins, and overrides shared rows, for deployers composing the desktop profile and maintainers extending the layer."
kind: "package-reference"
---

# @yootun/dsh-bundle-yootun

English | [中文](README.zh.md)

## Summary

`dsh-bundle-yootun` is the yootun product bundle: its substance is `cordis.patch.yml`, declared through the `dsh.bundle.patch` manifest field and applied by the profile composer after the official bundles (`DESKTOP_BUNDLES` puts `@deepseek-ai/dsh-im-bundle` directly before it). Same-id rows override the official layer with the later layer winning; `- insert:` rows add yootun plugins. The node module itself carries no runtime API — it is the package entry the Loader requires.

## IM rows

The IM rows below follow the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md); later work orders add the remaining rows (`yootun-im-bots` and `yootun-ui-im` in M3).

| Row | Kind | What it does |
|---|---|---|
| `im` | override | Replaces the official IM host row's config: `sources` ships empty (nothing is admitted until an operator patch or the settings page binds a source), with the media and tool defaults from the integration design (section 8). |
| `im-feishu` | override | Adds `platform: feishu` and pins the credentials to `DSH_FEISHU_APP_ID` / `DSH_FEISHU_APP_SECRET`; the row is disabled unless `DSH_FEISHU_APP_ID` is set (`!!js "!process.env.DSH_FEISHU_APP_ID"`). `inject [im]` and the isolated `http: im` realm come from the official row. |
| `yootun-im-router` | insert | The `im/message` routing plugin; sees no rules in the product default, so nothing is routed until a deployment configures them. |
| `yootun-im-output` | insert | The `yootun-card` streaming output renderer. |
| `im-wecom` | insert | The WeCom smart-bot long-connection adapter (`@yootun/cordis-plugin-im-adapter-wecom`); disabled unless `DSH_WECOM_BOT_ID` is set (`!!js "!process.env.DSH_WECOM_BOT_ID"`), with `botId` / `secret` read from the environment for development and server deployments (production injects them from credentials via `yootun-im-bots`). `inject [im]` and its own `isolate: { http: im }` realm, mirroring the official Feishu row. |

## Configuration example

An operator patch fills in what the product default leaves empty:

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

Every bare plugin name the patch mounts resolves from this package's `dependencies` (`@yootun/*` rows) or from the official bundle the app composes alongside it (`im`, `im-feishu` override rows carry no `name` of their own).

## Commands

```
pnpm --filter @yootun/dsh-bundle-yootun build
pnpm --filter @yootun/dsh-bundle-yootun test
```

The composition test (`tests/im-composition.test.ts`) boots the official `@deepseek-ai/dsh-im-bundle` patch and this patch on a real Loader with the Feishu module replaced by a fake adapter, and asserts the message → per-chat session → streamed card path plus `/stop` handling.

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
