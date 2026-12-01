---
description: "The message channels section of the yootun settings page: the bot list with status lights and per-bot scope repair, the QR setup block, and the verify-gated binding form, for users operating IM bots and maintainers extending the section."
kind: "package-reference"
---

# @yootun/dsh-client-ui-im

English | [中文](README.zh.md)

## Summary

`dsh-client-ui-im` contributes the message channels section of the settings page. The node half seats the browser half (`exports["./client"]`) for the Loader; the browser half registers the `settings.section` slot and renders the bot list with status lights (green online / yellow connecting / red offline, with dedicated copy and the server reason for displaced and fatal, gray for disabled), the binding form whose platform dropdown and fields are data-driven from the status route's `platforms` projection (secret fields render as password inputs, principal-field labels come from the `field.<key>` dictionary entries with the raw key as the out-of-catalog fallback, and each platform's guidance copy comes from the dictionary by platform id), an unbind button per bot plus a per-bot scope-repair button on every platform whose setup capability table carries `repair`, a QR setup block (rendered only while the setup route's capability table is non-empty; its platform dropdown is data-driven from the same table), and a binding form that verifies the credential pair through the setup route before binding whenever the selected platform appears in that table — a failed verify shows the fixed reason inline and blocks the binding, and a successful verify hands the returned application name to the binding as its label (an absent or empty name keeps the server default, the principal value — the same label source as the QR path). The QR block renders the verification link locally with `qrcode.react`'s `QRCodeSVG` (the link never reaches a third-party QR service) plus an open-in-browser fallback, the humanized countdown (whole minutes from two minutes up, raw seconds below), the state copy and a cancel button; while an attempt is active it polls the setup route every 1 second, stopping on terminal states and while the page is hidden; a succeeded attempt triggers an immediate refresh of the bot list. The status poller runs every 5 seconds while visible and stops while hidden. All product copy routes through typed locale dictionaries; platform names, per-platform guidance, the field labels and every setup state / error copy live only in `src/client/locales.ts`.

## Status

Milestone M3, extended in M4: the section, the visibility-driven status poller (now with `refresh()`), the 1-second setup poller with terminal-state stop, the QR block, the per-bot repair button, the verify-gated submission and the dictionaries are covered by `tests/client/section.test.tsx` (jsdom), including the polish round (the verify application name as the binding label, the humanized countdown).

## Configuration

None. The config schema is empty by design: deployment values live in the `@yootun/dsh-im-bots` registry, and the section reads the catalog and bot state from the status route (`GET /api/desktop/yootun/im/status`), the setup capability table and attempt snapshot from `GET /api/desktop/yootun/im/setup`, drives `POST /api/desktop/yootun/im/bots`, `POST /api/desktop/yootun/im/bots/delete`, `POST /api/desktop/yootun/im/setup/start`, `POST /api/desktop/yootun/im/setup/cancel` and `POST /api/desktop/yootun/im/setup/verify`. Binding-form copy added in M4: `setup*` block copy, the state keys `setupState*` and the per-code error keys `setupError.<code>` (one entry per fixed host code), the verify reasons `verifyInvalidCredentials` / `verifyBotUnavailable` / `verifyFailed`, and the countdown keys `setupRemainingMinutes` / `setupRemainingSeconds` (rendered by `remainingCopy` in `src/client/status.ts`).

## Commands

```
pnpm --filter @yootun/dsh-client-ui-im build
pnpm --filter @yootun/dsh-client-ui-im test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
