---
description: "The yootun IM working reactions plugin: reacts on a hosted turn's trigger message with platform emoji (processing, done, error), silently absent on platforms without the reaction capability."
kind: "package-reference"
---

# @yootun/dsh-im-reactions

English | [中文](README.zh.md)

## Summary

`dsh-im-reactions` follows each hosted turn on `im/activity` and reacts on its trigger message with the platform's working emoji: the running emoji when the turn starts, removed at the end and replaced by the done emoji on success or the error emoji on failure — a cancelled turn only removes the running emoji. The emoji keys come from the `WORKING_REACTIONS` table in `@yootun/dsh-im-kit`, looked up by the adapter's `bot.platform`; platform identity lives in the facade library, not in this plugin.

A bot without the reaction capability gets nothing: the plugin probes `createReaction` / `deleteReaction` on the bot serving the trigger's chat (both are required — a create-only adapter would strand the running emoji), and a platform without a table entry behaves the same. The WeCom smart bot has no emoji API, so the plugin is a no-op there. Every reaction call is fire-and-forget: a failure logs one server-side warn for the turn (at most one) and drops the call — it never throws into the event emitter, never blocks or changes the turn.

## Status

Landed in the Feishu + WeCom integration hardening round 3 (2026-12-01), covered by `tests/reactions.test.ts` (a real Satori host, a reacting fake platform, and activity emits through the real event bus) and by three composition cases in `@yootun/dsh-bundle-yootun` (the full Loader path: THINKING → DONE on the trigger message, ERROR on a scripted model failure, and zero calls for a method-less bot).

## Configuration

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Whether working reactions are published at all; `false` subscribes no `im/activity` listener. |

## Behavior

| Input | What the plugin does |
|---|---|
| Turn `start` with a trigger message | Resolves the bot off the satori bot table (`trigger.chat.bot`), probes the two reaction methods and the platform's emoji table, then adds the running emoji. The resolution (bot, target, vocabulary) is what the end reuses. |
| Turn `end`, status `done` / `error` | Removes the running emoji (an absent reaction deletes as a no-op on Feishu), then adds the done or error emoji. A `cancelled` turn removes only. |
| Turn start and end within milliseconds | The turn's calls serialize on one chain per (trigger message, turn): the removal never runs ahead of the add, so no running emoji strands on the message. |
| Bot lacks a reaction method, or the platform has no table entry | Nothing happens for that turn — no calls, no logs. |
| A reaction call fails (e.g. the Feishu app lacks the `im:message.reactions:write_only` permission) | One server-side warn for the turn, the call is dropped, the chain continues; the turn itself is unaffected. |

Feishu requires the "Add / remove message reactions" permission (`im:message.reactions:write_only`, already in the setup scanner's scope list); an operator binds the app manually and grants it in the open platform console.

## Commands

```
pnpm --filter @yootun/dsh-im-reactions build
pnpm --filter @yootun/dsh-im-reactions test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
