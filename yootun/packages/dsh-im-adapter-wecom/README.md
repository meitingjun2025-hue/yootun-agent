---
description: "The WeCom (WeChat Work smart bot) long-connection Satori adapter: subscription handshake, heartbeat, frame dispatch, decoding, markdown/card modes, streamed replies, media upload and download with AES decryption, for deployers configuring the bot and maintainers extending it."
kind: "package-reference"
---

# @yootun/cordis-plugin-im-adapter-wecom

English | [中文](README.zh.md)

## Summary

One instance per configured bot turns the WeCom smart-bot long-connection gateway into a Satori bot: bot id `wecom:<botId>`, `selfId` equal to the platform `botId`. The client subscribes once per connection, heartbeats on a timer, correlates every outbound command receipt by `req_id`, and backoffs when another deployment takes the connection (`disconnected_event`). A platform-refused subscription (`errcode` non-0) is fatal and stops reconnects; timeouts and transport errors are retryable and reconnect through the core retry budget. A plaintext `wsUrl` fails at load unless `allowInsecureWs` opens it.

Outbound traffic is a full adapter: `sendPayload` replies passively through the callback `req_id` inside the reply window and pushes actively otherwise; every send runs on a per-chat serial queue with per-minute and per-hour token buckets, and a gate with nothing queued and both buckets refilled is reclaimed when the next chat needs a gate, so gates do not accumulate per chat ever seen. Streamed replies refresh one platform `stream.id` until `stream.rotateAfterMs`, then the platform's 10-minute hard stop is honored (`846608` classifies `limit`, and the core finishes the turn by recall-and-resend). Inbound frames decode to the element vocabulary: every group callback is addressed (`mentions.self`, the platform pushes group callbacks only when the user mentions the bot, whatever the message kind), group text and the first text item of a group `mixed` strip the leading `@` — a group message whose body is blank after the strip decodes to the `[空消息]` placeholder, so content is never empty — media references become `satori:` internal URLs served by an AES-256-CBC decryption route, and template-card clicks become `interaction/button` sessions that may rewrite the card within 5 seconds.

## Status

Milestone M2: the full adapter — decoding, error taxonomy, send queue, stream driver, markdown and card modes, media prepare, and the two composition tests — is in place with the conformance suite green (no skips beyond the documented card truncation list).

## Configuration

| Field | Default | Description |
|---|---|---|
| `botId` | required | Platform BotID; the Satori bot id is `wecom:<botId>` and `selfId` carries the same value. |
| `secret` | required | Long-connection secret, used for the subscription only; production injects it from credentials. |
| `wsUrl` | `wss://openws.work.weixin.qq.com` | Long-connection endpoint; a plaintext endpoint is rejected at load unless `allowInsecureWs`. |
| `allowInsecureWs` | `false` | Explicitly allow a non-`wss://` endpoint (private deployments). |
| `reply.windowMs` | `82800000` (23 h) | Passive-reply window (platform 24 h) with slack for clock and network error. |
| `reply.timeoutMs` | `30000` | Receipt deadline of one outbound command. |
| `stream.enabled` | `true` | Streamed replies on or off. |
| `stream.rotateAfterMs` | `510000` (8.5 min) | Stop intermediate refreshes this long after the first frame; the platform hard-stops at 10 min. |
| `stream.intervalMs` | `1500` | Minimum refresh interval declared to the core. |
| `rate.perMinute` | `30` | Outbound cap per chat per minute (platform 30). |
| `rate.perHour` | `1000` | Outbound cap per chat per hour (platform 1000). |
| `rate.maxQueued` | `64` | Per-chat queue cap; beyond it a send fails `rate-limit` and the core degrades. |
| `rate.queueTimeoutMs` | `60000` | Queue wait cap. |
| `admit.compatSources` | `false` | Admit `compat_info` sources; the default refuses them with a warning. |
| `admit.welcome` | unset | Enter-chat welcome text; unset sends nothing. |
| `admit.feedback` | `false` | Decode `feedback_event` into reaction sessions. |
| `cards.buttons` | `true` | Card buttons; `false` degrades them to text. |
| `ws.retryTimes` | `6` | Retry budget of the initial connection. |
| `ws.retryInterval` | `5000` | Retry interval of the initial connection. |
| `ws.retryLazy` | `60000` | Retry interval after the connection has closed. |
| `ws.connectTimeoutMs` | `20000` | Connection-establishment deadline. |
| `ws.heartbeatMs` | `30000` | Heartbeat period; two consecutive missed receipts invalidate the connection. |
| `ws.displacedBackoffMs` | `300000` | Reconnect backoff after another deployment takes over the connection. |
| `ws.maxFrameBytes` | `1048576` | Maximum byte size of one long-connection frame. |
| `ws.maxPendingEvents` | `64` | Received-but-not-admitted callback cap; beyond it decode pauses with a warning and the connection stays open. |
| `ws.maxQueueBytes` | `8388608` (8 MiB) | Hard byte bound of the intake queue; beyond it the connection closes (see Intake queue below). |
| `ws.maxIntakeRetries` | `5` | Consecutive failed decodes or receives one callback frame tolerates before it is dropped; the connection stays open. |

## Error classification

| Condition | `PlatformErrorKind` |
|---|---|
| errcode `846608` (stream expired past the 10-minute window) | `limit` |
| errcode `45009`, or the message names a frequency limit | `rate-limit` |
| The message names a permission refusal (no permission, no prior interaction) | `permission` |
| The message names an expired or unknown `req_id` | `not-found` |
| The message names an oversize payload | `limit` |
| Network errors, receipt timeouts, lost heartbeats | `retryable` |
| Any other platform receipt | `invalid` |
| A cancellation (`AbortError`) | `fatal`, publication unknown |

A receipt keeps the platform's own sentence — `wecom <cmd> answered <errcode>: <errmsg>` — as the error message. A passive reply the platform refuses as expired (`not-found`) retries exactly once as an active push.

## Streaming and displaced behavior

A stream opens only in `markdown` mode with `stream.enabled` and a fresh message referrer; everything else buffers to the core `final` strategy. Frames carry `finish: false` and one stable `stream.id`; after `stream.rotateAfterMs` ticks stop refreshing, the terminal frame carries `finish: true`, and a finished stream is immutable. A terminal frame the platform refuses with `846608` classifies `limit`: the core scheduler recalls the streamed message — `deletePart` finishes it with a continuation hint — and sends the final state as a fresh passive message. When another deployment takes the connection, the bot goes offline with a `PlatformError` carrying the structured `IM_DISPLACED_ERROR_CODE` marker (`@yootun/dsh-im-kit`), which the registry plugin projects into the displaced state, and reconnects only after `ws.displacedBackoffMs` (5 min by default); a refused subscription is fatal until the bot is remounted.

## Intake queue

Callback frames wait in a per-connection intake queue; a frame leaves it only once every session of its decode was received. A failed decode or receive keeps the frame at the head, counts the attempt, and retries on one tracked timer after `ws.retryInterval`; a multi-session frame that retries receives its already-succeeded sessions again, which the host deduplicates by `(bot, event id)`. After `ws.maxIntakeRetries` consecutive failures the frame is dropped with an error (cmd, msgid, attempt count and last error) and the frames behind it keep flowing — a poison frame cannot starve the queue, and the connection and bot status stay untouched. The platform's redelivery and the host's `msgid` dedup stay the safety net. Two bounds trade differently: past `ws.maxPendingEvents` (callbacks) decode pauses with a warning and the connection stays open; past `ws.maxQueueBytes` (bytes, default 8 MiB) the connection closes with code 3000 `intake queue overflow` and the platform redelivers by its own mechanism. The byte bound exists so a stalled consumer can never trade unbounded process memory for frame safety; 8 MiB covers tens of thousands of typical callbacks, orders of magnitude above `maxPendingEvents`.

`stop()` and the drain run are coordinated by a queue generation (epoch): every `stop()` bumps it, and the drain run re-checks it before every queue mutation and retry arm, so an admission already in flight completes once while the run leaves the queue to the next connection and arms no retry past the stop. The run registers itself with the core `WsClientBase.track()`, so `stop()` waits for an in-flight admission instead of abandoning it mid-receive (`tests/ws-stop-race.test.ts`); a frames-enqueued-during-handover case is covered too, where the superseded run hands draining to a fresh run under the new generation.

## Modes

- `markdown` — the WeCom markdown dialect (headings, bold/italic, lists, quotes, links, dividers, code, GFM tables) with user text escaped; `img` and `file` split into their own parts. `limit.payload.bytes` is the platform's 20480-byte content cap.
- `card` — `template_card` of type `button_interaction`: the body is cut into `main_title.title` (recommended 26 chars) and `main_title.desc` (recommended 30 chars) with the overflow reported as dropped; `button[type=action]` renders as a `button_list` entry (`key` = button id, style 1–4 from the theme). `limit.buttons.row` is the platform's 6.

## Tests

```
pnpm --filter @yootun/cordis-plugin-im-adapter-wecom build
pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test
```

The suite covers config defaults and bounds, one decode case per frame row (goldens under `tests/goldens/decode`) including the group `mixed` mention strip and the `[空消息]` placeholder, the error table, passive/active/rate-limited sends plus idle-gate reclamation, the stream driver and the `846608` recall-and-resend path, subscription/heartbeat/displaced/backpressure/queue-overflow wiring plus intake retry and poison-frame drop, the stop/restart intake race (in-flight admission, no stale retry timer, exactly-once admission after restart), mode goldens plus escaping and structure, upload and decryption, and the offline conformance suite (registered elements render natively, corpus text is conserved, reports are complete) with every streaming script driven to a finished stream. Payload goldens rewrite with `IM_GOLDENS=update`.

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
