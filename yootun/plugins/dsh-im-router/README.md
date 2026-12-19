---
description: "The yootun IM message router: ordered admission rules deliver im/message events into hosted sessions, for deployers shaping who reaches which agent and maintainers extending the rules."
kind: "package-reference"
---

# @yootun/dsh-im-router

English | [中文](README.zh.md)

## Summary

`dsh-im-router` listens on `im/message` in regular order (after `im-session-commands`) and routes each message into the hosted session its first matching rule names: rule matching on admission source (a `'*'` member means any admitted source), bot id, chat key, sender and chat kind (groups under the `mention` policy need the bot addressed), the per-chat `conversation:` session key or a per-message `oneshot:` key, and the configured delivery mode into the session agent. The delivered message carries an `<im-chat key="…" source="…" type="…" user="…" />` header the model reads, with the message's own media attached to the delivery (the im host's `media` configuration still governs download and admission). An unmatched message settles per `fallback`: `ignore` short-circuits as `ignored` so neither the host's default dispatcher (the innermost waterfall outcome) nor later listeners see it, while `default-dispatch` delegates with `next()` to them. When the host cannot resolve a rule's composition, the router answers the chat with one readable failure line and rethrows, which keeps the message pending at the intake. The product default ships no rules, so nothing is admitted until a deployment configures them.

The candidate rules are read per message: a mounted `yootunImRules` provider (`{ list(): RouterRule[] }`, mounted by `@yootun/dsh-im-bots`, which derives one rule per enabled registry bot) contributes its rules ahead of the static `rules`, and a registry change reaches the next message without a reload; with the provider absent only the static rules apply.

After rule matching and `ensureConversation`, but before delivery, the router asks the optional `yootunImPresetPolicy` intake hook through its structural face. A `collect` verdict delivers with `inject` and calls `intakeCollected` only after that delivery succeeds; a `deliver` verdict uses the rule's configured mode. With the hook absent, routing is unchanged. A hook error follows the unresolvable-composition path: the router sends one readable failure line and rethrows, leaving the message pending at the intake.

## Status

Milestone M1 (routing) and M3 (the `yootunImRules` provider hook): the routing behavior is implemented and covered by `tests/router.test.ts` against a real `@deepseek-ai/dsh-im` host with a fake platform, including the provider-present, provider-absent and provider-change cases.

## Configuration

| Field | Default | Description |
|---|---|---|
| `fallback` | `ignore` | What an unmatched message does: `ignore` settles it as `{ kind: 'ignored', reason: 'yootun-im-router: no rule matched' }` — nothing after this router sees it; `default-dispatch` delegates with `next()` to the host's default dispatcher and the listeners behind the router. |
| `locale` | `zh` | Copy language of the reply a failed routing produces (`zh`, `en`). |
| `approval` | `never` | Approval policy pinned onto every hosted session of the im host (see the hosted-session approval policy below). The product patch overrides this row to `ask` while the approval-card bridge (`@yootun/dsh-im-approval`) is mounted; the two rows must be inserted and removed together. |
| `rules` | `[]` | Ordered routing rules; the first match routes. |
| `rules[].id` | required | Stable rule id; duplicate ids are rejected at load. |
| `rules[].sources` | required | Admission source ids the rule applies to; a `'*'` member means every admitted source (admission itself stays with the im host's `sources` rules); an empty list is rejected at load. |
| `rules[].bots` | `[]` | Bot ids the rule applies to — the `<scheme>:<principal>` id the mounted adapter registers under (Feishu `lark:<appId>`, WeCom `wecom:<botId>`); empty means any bot. A bot matches by its full id or by its platform principal (the segment after the last `:`), so an adapter replacement that renames the id scheme around the same principal keeps matching without a rule change. List full scheme-carrying ids: if two platforms share a principal, the first rule in order wins for both (a shared composition — chats never mix, the chat key carries the full bot id). |
| `rules[].chats` | `[]` | Chat keys (`bot\|chat.id`) the rule applies to; empty means any chat. |
| `rules[].users` | `[]` | Sender ids the rule applies to; empty means any sender. |
| `rules[].scope` | `both` | Chat kinds the rule admits (`p2p`, `group`, `both`). |
| `rules[].groupPolicy` | `mention` | Group admission: only when the bot is addressed, or every message. |
| `rules[].composition.agentPreset` | required | Agent preset of the hosted session. |
| `rules[].composition.provider` | required | Model provider. |
| `rules[].composition.model` | required | Model id. |
| `rules[].composition.cwd` | required | Absolute working directory of the hosted session. |
| `rules[].output` | `yootun-card` | Output renderer id of the session. |
| `rules[].approval` | `inherit` | Rule-level approval policy for the hosted sessions this rule creates (`inherit`, `ask`, `never`; see the hosted-session approval policy below). The default must stay `inherit`: schemastery fills the configured default into every rule, so only an explicit member distinguishes "not declared" from "pinned `never`". |
| `rules[].delivery` | `steer` | How a routed message reaches the session agent (`steer`, `followup`, `inject`). |
| `rules[].sessionKey` | `conversation` | One conversation session per chat (`conversation:<chatKey>`), or a one-shot session per message (`oneshot:<messageKey>`, disposed after its first idle). |

## Behavior

| Input | What the router does |
|---|---|
| No rule matches (source, bot, chat, sender, chat kind, or group mention) | With `fallback: ignore` (the default), settles as `{ kind: 'ignored', reason: 'yootun-im-router: no rule matched' }` — the host's default dispatcher and the listeners behind the router see nothing; with `default-dispatch`, `next()` delegates the decision to them. |
| A rule matches | `ensureConversation` with the rule's composition, the default `chat`, the source's write permission in `meta.yootunWritable`, `output`, `ephemeral` per `sessionKey` and `meta.ruleId`; then an optional intake-policy verdict selects `inject` collection or keeps the configured mode; then `deliver` with the selected mode, the `<im-chat>` header and `media: true`; the outcome is `{ kind: 'handled', by: 'yootun-im-router', sessions: [sessionId] }`. |
| The composition cannot resolve (unknown preset, offline provider) | One readable failure line via `event.reply`, then rethrow — the intake keeps the message pending. |
| Config load | Rejects duplicate rule ids and rules with an empty `sources` list; the schema rejects out-of-enum values and missing composition fields. |

### Hosted-session approval policy

On `agent/created` (fresh creation and resume alike) the router pins an approval policy onto every session the im host hosts, unless the session's override is already that policy. The policy is rule-level first: the session record's `meta.ruleId` names the rule that created it, looked up within the same rule set the message routing reads (the provider's rules ahead of the static rules); a rule that explicitly pins `ask` / `never` wins over the global config, while `inherit` (the schema default), an absent member, a missing `meta.ruleId` and a rule that is gone (a stale record of a deleted rule) all keep the global `approval` config value. a stale policy in the session log (a value written by an earlier deployment or rule set) is overridden on resume, so mounting the bridge or changing a rule's pin needs no fresh session. The append lands after the official `permission-presets` initial pin — that listener registers with `{ prepend: true }` on the same event — so the router's override is the last `approval/policy` event and the effective one. The default `never` rejects approval-needing tool calls deterministically: an IM chat has no approval answerer, and under `ask` without an answerer such a call holds its turn open with the chat showing only the placeholder card until `/stop` or the process restart. The product patch pairs `ask` with the approval-card bridge (`@yootun/dsh-im-approval`), which answers hosted requests from the chat; removing the bridge must restore `never`. Agents outside the hosted sessions, `approval: ask` without the bridge, and hosts without the approval service are untouched.

## Commands

```
pnpm --filter @yootun/dsh-im-router build
pnpm --filter @yootun/dsh-im-router test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md); the rule-level approval policy landed with M0 of the [WeChat ClawBot work orders](../../docs/1205/features/im-weixin-work-orders.md) (default `inherit`, explicit `ask` / `never`).
