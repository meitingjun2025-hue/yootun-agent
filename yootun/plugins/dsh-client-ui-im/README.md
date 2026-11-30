---
description: "The message channels section of the yootun settings page: the bot list with status lights, the catalog-driven binding form and unbinding, for users operating IM bots and maintainers extending the section."
kind: "package-reference"
---

# @yootun/dsh-client-ui-im

English | [中文](README.zh.md)

## Summary

`dsh-client-ui-im` contributes the message channels section of the settings page. The node half seats the browser half (`exports["./client"]`) for the Loader; the browser half registers the `settings.section` slot and renders the bot list with status lights (green online / yellow connecting / red offline, with dedicated copy and the server reason for displaced and fatal, gray for disabled), the binding form whose platform dropdown and fields are data-driven from the status route's `platforms` projection (secret fields render as password inputs, principal-field labels come from the `field.<key>` dictionary entries with the raw key as the out-of-catalog fallback, and each platform's guidance copy comes from the dictionary by platform id), and an unbind button per bot. The section polls the status route every 5 seconds while the page is visible and stops while hidden. All product copy routes through typed locale dictionaries; platform names, per-platform guidance and the field labels live only in `src/client/locales.ts`.

## Status

Milestone M3: the section, the visibility-driven status poller and the dictionaries are implemented and covered by `tests/client/section.test.tsx` (jsdom).

## Configuration

None. The config schema is empty by design: deployment values live in the `@yootun/dsh-im-bots` registry, and the section reads the catalog and bot state from the status route (`GET /api/desktop/yootun/im/status`) and drives `POST /api/desktop/yootun/im/bots` and `POST /api/desktop/yootun/im/bots/delete`.

## Commands

```
pnpm --filter @yootun/dsh-client-ui-im build
pnpm --filter @yootun/dsh-client-ui-im test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
