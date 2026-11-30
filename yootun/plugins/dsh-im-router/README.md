---
description: "The yootun IM message router: ordered admission rules deliver im/message events into hosted sessions, for deployers shaping who reaches which agent and maintainers extending the rules."
kind: "package-reference"
---

# @yootun/dsh-im-router

English | [中文](README.zh.md)

## Summary

`dsh-im-router` listens on `im/message` in regular order (after `im-session-commands`) and routes each addressed message into the hosted session its first matching rule names: rule matching on source, chat, sender and chat kind, the per-chat conversation session key (or a one-shot session per message), and the configured delivery mode into the session agent. An unmatched message falls back per `fallback` (do nothing, or the host's default dispatcher). The product default ships no rules, so nothing is admitted until a deployment configures them.

## Status

Milestone M0: a skeleton with the plugin identity, injection surface (`inject = ['im']`) and the configuration schema below. The routing behavior lands in M1 (design spec 7.1).

## Configuration

| Field | Default | Description |
|---|---|---|
| `fallback` | `ignore` | What an unmatched addressed message does: nothing, or the host's default dispatcher. |
| `rules` | `[]` | Ordered routing rules; the first match routes. |
| `rules[].id` | required | Stable rule id; duplicate ids are rejected at config load (from M1). |
| `rules[].sources` | `[]` | Admission source ids the rule applies to; empty means any source. |
| `rules[].chats` | `[]` | Chat keys the rule applies to; empty means any chat. |
| `rules[].users` | `[]` | Sender ids the rule applies to; empty means any sender. |
| `rules[].scope` | `both` | Chat kinds the rule admits (`p2p`, `group`, `both`). |
| `rules[].groupPolicy` | `mention` | Group admission: only when the bot is mentioned, or every message. |
| `rules[].composition.agentPreset` | required | Agent preset of the hosted session. |
| `rules[].composition.provider` | required | Model provider. |
| `rules[].composition.model` | required | Model id. |
| `rules[].composition.cwd` | required | Absolute working directory of the hosted session. |
| `rules[].output` | `yootun-card` | Output renderer id of the session. |
| `rules[].delivery` | `steer` | How a routed message reaches the session agent (`steer`, `followup`, `inject`). |
| `rules[].sessionKey` | `conversation` | One conversation session per chat, or a one-shot session per message. |

## Commands

```
pnpm --filter @yootun/dsh-im-router build
pnpm --filter @yootun/dsh-im-router test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
