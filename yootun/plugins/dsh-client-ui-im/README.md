---
description: "The message channels section of the yootun settings page: bot list with status lights, the binding form and a connection test, for users operating IM bots and maintainers extending the section."
kind: "package-reference"
---

# @yootun/dsh-client-ui-im

English | [中文](README.zh.md)

## Summary

`dsh-client-ui-im` contributes the message channels section of the settings page. The node half seats the browser half (`exports["./client"]`) for the Loader; the browser half renders the bot list with status lights fed by the bot status route, the credential binding form, and the connection test. All product copy routes through typed locale dictionaries.

## Status

Milestone M0: a skeleton — the node half holds the seat only. The settings section and its i18n dictionaries land in M3 (design spec 7.4).

## Configuration

None. The config schema is empty by design: deployment values live in the `@yootun/dsh-im-bots` registry, and the section reads bot state from the status route.

## Commands

```
pnpm --filter @yootun/dsh-client-ui-im build
pnpm --filter @yootun/dsh-client-ui-im test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
