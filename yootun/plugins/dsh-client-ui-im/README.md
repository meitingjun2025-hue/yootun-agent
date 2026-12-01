---
description: "The message channels section of the yootun settings page: a per-platform tab layout with platform glyphs, bot cards with masked principals and per-bot preferences (workspace and model overrides), the QR setup panel, and the verify-gated manual form, for users operating IM bots and maintainers extending the section."
kind: "package-reference"
---

# @yootun/dsh-client-ui-im

English | [中文](README.zh.md)

## Summary

`dsh-client-ui-im` contributes the message channels section of the settings page. The node half seats the browser half (`exports["./client"]`) for the Loader; the browser half registers the `settings.section` slot and renders a per-platform layout: a platform tablist (Feishu and WeCom, each segment carrying the official platform glyph and a bound-bot count badge, with the online count of the active platform on the right), the platform's setup actions (a primary scan button on platforms whose setup capability table carries `create`, a manual-setup outline button everywhere the status catalog projects fields), the connected-bot list filtered to the active platform, and a per-platform empty state (a dashed card with the platform glyph, the guidance copy and the platform's own setup actions). Bots on the inactive platforms never render.

Each bot renders as a settings card: the platform glyph as the avatar, the display label, the masked platform principal (`maskPrincipal` — twelve characters and below read as-is, longer ones keep the first 7 and last 4 with a fixed mask between), a `StateDot` with the five-state copy (online / connecting / ongoing ring / offline / displaced / fatal, gray disabled) and, for an enabled bot that is not online, the server reason in a highlighted row. The card's action row carries the per-bot scope-repair button (only on platforms whose setup capability table carries `repair`) and the unbind button. Inside the card a preferences block shows the workspace (the effective working directory) and the model (the override, or `Follow the DSH default` with the default model's display name when the model catalog is readable); expanding a row edits it inline — the workspace editor is an input plus a native directory chooser when the `uiWorkspace` service is present, and the model editor lists the catalog entries grouped by provider with `Follow the DSH default` first. Saving submits an upsert update that carries the row's current label, enabled flag and principal plus the complete override set (choosing a model writes `provider` and `model`; choosing follow clears both; the existing `agentPreset` and any untouched override survive); a failed save shows the error inline, a successful one refreshes the list.

The manual setup form expands inline (nested group) with the platform title and guidance from the dictionary and fields data-driven from the status route's `platforms` projection (secret fields render as password inputs, principal-field labels come from the `field.<key>` dictionary entries with the raw key as the out-of-catalog fallback); it verifies the credential pair through the setup route before binding whenever the platform appears in that table — a failed verify shows the fixed reason inline and blocks the binding, and a successful verify hands the returned application name to the binding as its label (an absent or empty name keeps the server default, the principal value — the same label source as the QR path). While a setup attempt is active on the active platform, the QR panel replaces the action row inline: the QR link renders locally with `qrcode.react`'s `QRCodeSVG` (the link never reaches a third-party QR service), the three-step instructions, the humanized countdown (whole minutes from two minutes up, raw seconds below), the open-in-browser fallback and a cancel button; a terminal attempt collapses the panel and shows the state copy, and a succeeded attempt triggers an immediate refresh of the bot list.

Both pollers live for the section's mount: each mount creates fresh status and setup pollers (an immediate pull on open) and disposes them on unmount — a closed settings page never leaves a shared poller behind, so reopening always shows fresh data (the unmount-and-stale-list defect of the shared-poller layout is pinned by the lifecycle tests). The status poller runs every 5 seconds while visible and stops while hidden; the setup poller keeps a 1-second interval only while an attempt is active. A tick or an explicit `refresh()` arriving while a pull is still in flight is skipped, so a slow request converges instead of being aborted cycle after cycle; hiding aborts the in-flight request and discards its late result. Unbind removes the row optimistically and refreshes; a successful manual bind refreshes; both GET routes are fetched with `cache: 'no-store'`. All product copy routes through typed locale dictionaries; platform names, per-platform guidance, the manual titles and button labels, the field labels and every setup state / error copy live only in `src/client/locales.ts`.

## Status

Implemented across the integration work orders and the 2026-12-01 settings-page rework: the per-platform layout, the platform glyphs, the bot cards, the preferences block, the mount-scoped pollers with the refresh convergence and the optimistic unbind are covered by `tests/client/section.test.tsx`, `tests/client/refresh.test.tsx` and `tests/client/bot-config.test.tsx` (jsdom).

## Configuration

None. The config schema is empty by design: deployment values live in the `@yootun/dsh-im-bots` registry, and the section reads the catalog, bot state, per-bot composition overrides and the deployment's default workspace directory from the status route (`GET /api/desktop/yootun/im/status`), the setup capability table and attempt snapshot from `GET /api/desktop/yootun/im/setup`, drives `POST /api/desktop/yootun/im/bots` (binding and preference saves), `POST /api/desktop/yootun/im/bots/delete`, `POST /api/desktop/yootun/im/setup/start`, `POST /api/desktop/yootun/im/setup/cancel` and `POST /api/desktop/yootun/im/setup/verify`, reads the model catalog through `ctx.remote.session.modelCatalog()` (an unreadable catalog degrades the model row to the follow-the-default label) and the native directory picker through the optional `uiWorkspace` service (absent, the workspace editor keeps only the input). Dictionary keys added by the rework: the platform tab (`platformSwitch`, `onlineCount`), the per-platform manual titles and buttons (`manualTitle.<id>`, `manualButton.<id>` with generic fallbacks), the QR panel steps (`setupQrHeading`, `setupStep1`–`setupStep3`), and the preferences block (`config*`).

## Commands

```
pnpm --filter @yootun/dsh-client-ui-im build
pnpm --filter @yootun/dsh-client-ui-im test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md) and the [2026-12-01 settings-page implementation note](../../docs/1201/features/im-settings-ui.md).
