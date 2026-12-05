---
description: "The yootun IM turn progress plugin: reacts on a hosted turn's trigger message with platform emoji (processing, done, error) and publishes the input status for bots carrying that capability, silently absent on platforms without either."
kind: "package-reference"
---

# @yootun/dsh-im-reactions

English | [中文](README.zh.md)

## Summary

`dsh-im-reactions` follows each hosted turn on `im/activity` and publishes two progress marks on the trigger message. The reactions face adds the platform's working emoji: the running emoji when the turn starts, removed at the end and replaced by the done emoji on success or the error emoji on failure — a cancelled turn only removes the running emoji. The input-status face starts the typing indicator on turn start and stops it on turn end, for bots that carry the `startTyping` / `stopTyping` capability (the WeChat adapter; Feishu carries only the reaction pair, the WeCom smart bot neither). The emoji keys come from the `WORKING_REACTIONS` table in `@yootun/dsh-im-kit`, looked up by the adapter's `bot.platform`; platform identity lives in the facade library, not in this plugin.

Capability probes are independent per face. Reactions require both `createReaction` / `deleteReaction` and a platform table entry (a create-only adapter would strand the running emoji). The input status requires both `startTyping` / `stopTyping` (a start-only adapter would leave an input status no `end` ever stops). Every call is fire-and-forget on one serialized chain per (trigger message, turn): a failure logs one server-side warn for the turn (at most one) and drops the call — it never throws into the event emitter, never blocks or changes the turn.

## Status

Landed in the Feishu + WeCom integration hardening round 3 (2026-12-01) for the reactions face; the input-status face shipped with the WeChat ClawBot work order M3 (2026-12-06). Covered by `tests/reactions.test.ts` (a real Satori host, reacting and typing-only fake platforms, and activity emits through the real event bus) and by the composition cases in `@yootun/dsh-bundle-yootun`.

## Configuration

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Whether progress marks are published at all; `false` subscribes no `im/activity` listener. |
| `typing` | `true` | Whether the input status is published for bots carrying the capability; `false` leaves the reactions untouched. |

## Behavior

| Input | What the plugin does |
|---|---|
| Turn `start` with a trigger message | Resolves the bot off the satori bot table (`trigger.chat.bot`), probes the two faces independently, then adds the running emoji and starts the input status. The resolution (bot, target, vocabulary) is what the end reuses. |
| Turn `end`, status `done` / `error` | Removes the running emoji (an absent reaction deletes as a no-op on Feishu), then adds the done or error emoji, and stops the input status. A `cancelled` turn removes only. |
| Turn start and end within milliseconds | The turn's calls serialize on one chain per (trigger message, turn): the removal never runs ahead of the add, so no running emoji strands on the message and no input status survives the turn. |
| Bot lacks a reaction method, or the platform has no table entry | The reaction face does nothing for that turn. |
| Bot lacks a typing method pair | The input-status face does nothing for that turn. |
| `typing: false` | The input-status face is off; the reactions face is unaffected. |
| A call fails (e.g. the Feishu app lacks the `im:message.reactions:write_only` permission) | One server-side warn for the turn, the call is dropped, the chain continues; the turn itself is unaffected. |

Feishu requires the "Add / remove message reactions" permission (`im:message.reactions:write_only`, already in the setup scanner's scope list); an operator binds the app manually and grants it in the open platform console.

## Commands

```
pnpm --filter @yootun/dsh-im-reactions build
pnpm --filter @yootun/dsh-im-reactions test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
