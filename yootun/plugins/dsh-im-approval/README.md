---
description: "The yootun IM approval-card bridge: tool calls that need approval surface an approve / reject card in the chat, and a click settles the request while the official answerers stay untouched."
kind: "package-reference"
---

# @yootun/dsh-im-approval

English | [中文](README.zh.md)

## Summary

`dsh-im-approval` answers approval requests of the im host's hosted sessions from the chat itself. The answerer registers on `approval/request` with `{ prepend: true }`, ahead of every answerer the official host registers in regular order (typert gateway, session controller, ACP bridge): those hang a hosted agent's request on a client the agent does not have, so the chat card must claim the request first. For a hosted session the bridge publishes one card into the session's writable home chat — a title bar, the tool name, the asker's reason, the deadline hint, and an approve / reject button pair sharing one uuid id — and settles the request by click, deadline or withdrawal. Sessions the im host does not host delegate with `next()`, so the official surfaces keep their behavior.

The external text of a card (tool name, reason) rides plain `text` elements, and the title bar carries only a fixed theme and copy, so external text cannot change the card structure. Platform calls are fire-and-forget — a failure logs one warn and never throws into the approval service.

## Presentation

| Item | Resolution and fallback |
|---|---|
| Tool name | The first sentence of the tool registry's description (cut at the first fullwidth/halfwidth parenthesis, colon, period or newline; adopted when 2–30 characters long). Without a description, an overlong first sentence, or an unusable registry (no selected root, several definitions of one name), the fallback is the short name without the `mcp__<server>__` prefix. Cached per tool name, so the pending and the settled card agree. |
| Operator | The name the click event carries is used directly; a Lark card click reports only the id, so the chat's member roster is read for the name (at most 3 pages / 150 members, cached per chat for 10 minutes). An unreadable roster or an unknown member names no operator (the card never shows a platform id) and logs one info line. The settle releases the tool first and reads the name afterwards — the name is presentation and never delays the decision. |
| Colors | Lark buttons only take platform-fixed types (gray, blue outline, solid blue, red outline, solid red, laser gradient) with no custom color, so the black primary button of the yootun UI cannot be reproduced on a card. The card follows Lark's own primary-plus-secondary convention: approve = solid blue (the primary action), reject = gray (the secondary action, where a confirm dialog puts its cancel). Title bars: the pending card is warning orange, a settled card is green after approval, red after rejection, and default gray after a cancel or timeout. |

## Who may approve

| `approvers` | Who a click is accepted from |
|---|---|
| `sender` (default) | The sender of the message that triggered the current turn: the im host's delivery trigger, falling back to the latest stored message of the home chat. When neither names a sender, the card accepts any chat member and one warn says so. |
| `chat` | Any user of the admitted chat; the im host's source `users` allowlist already gates who can click at all. |

A click whose user does not qualify is ignored with one warn and the card keeps waiting. Clicks whose button id matches no pending request (strangers, late duplicate clicks) are ignored silently.

## Status

Landed in the Feishu + WeCom integration hardening round 5 (2026-12-01); the presentation (tool display names, operator names, colors) was polished in round 6 (2026-12-01). Covered by `tests/approval.test.ts`, `tests/display-names.test.ts` and `tests/smoke.test.ts` (a real `@deepseek-ai/dsh-im` host over a fake platform, a real `ApprovalService`, clicks dispatched through the real core `interaction/button` path) and by two composition cases in `@yootun/dsh-bundle-yootun` (the full Loader path: a probe tool's ask publishes the card, a dispatched click lets the turn continue or fails the tool, and the card settles in place).

## Configuration

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Whether approval cards are bridged at all; `false` registers no listener (and the router's `approval` should go back to `never`). |
| `approvers` | `sender` | Who may click: `sender` restricts to the triggering sender (see who may approve above), `chat` accepts any user of the admitted chat. |
| `timeoutMs` | `300000` | How long a card waits for a click; minimum 10000. A timed-out request settles `'rejected'`. |
| `locale` | `zh` | Card copy language (`zh`, `en`). |

## Behavior

| Input | What the plugin does |
|---|---|
| An approval request of a hosted session (route `approval: 'ask'`) | Publishes the card into the record's writable home chat and returns a promise that the click, the deadline or the withdrawal resolves. |
| An approving click | Settles `'allowed-once'`; the card becomes "✅ Approved (by operator name)" without buttons. |
| A rejecting click (or any non-`allow` data) | Settles `'rejected'`; the card becomes "❌ Rejected (by operator name)". |
| The deadline passes | Settles `'rejected'`; the card becomes "Rejected: the approval deadline passed". |
| The asker withdraws (`req.signal` abort) or the plugin unloads | Settles `'cancelled'`; the card becomes "Cancelled". |
| The session has no writable home binding, or the card cannot be opened | Settles `'unavailable'` (fail-closed) with a warn; no platform operation happens. |
| A request of a session the im host does not host | `next()` — the answerers behind the bridge decide, no card is published. |

One request settles exactly once; a repeat click after the settle hits no pending entry and does nothing. Requests only reach the bridge under the router's `approval: 'ask'` — the `never` policy short-circuits before the answerer chain, which is why the product patch overrides the `yootun-im-router` row to `ask` in the same patch: bridge mounted ⇒ route `ask`; bridge removed ⇒ restore `never`, or approval-needing calls go back to parking on the placeholder card.

## Commands

```
pnpm --filter @yootun/dsh-im-approval build
pnpm --filter @yootun/dsh-im-approval test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
