---
description: "The WeCom (WeChat Work smart bot) long-connection Satori adapter: subscription handshake, heartbeat, frame dispatch and displaced backoff over core WsClientBase, for deployers configuring the bot and maintainers extending it."
kind: "package-reference"
---

# @yootun/cordis-plugin-im-adapter-wecom

English | [中文](README.zh.md)

## Summary

One instance per configured bot turns the WeCom smart-bot long-connection gateway into a Satori bot: bot id `wecom:<botId>`, `selfId` equal to the platform `botId`. The client subscribes once per connection, heartbeats on a timer, correlates every outbound command receipt by `req_id`, backoffs when another deployment takes the connection (`disconnected_event`), and hands callback frames to the decoder through an intake queue that warns past `ws.maxPendingEvents` and keeps the connection open (a hard queue bound lands in M2). A platform-refused subscription (`errcode` non-0) is fatal and stops reconnects; timeouts and transport errors are retryable and reconnect through the core retry budget. A plaintext `wsUrl` fails at load unless `allowInsecureWs` opens it.

## Status

Milestone M0: the long-connection skeleton, the protocol core (subscription, heartbeat, frame dispatch, receipt correlation, timeouts, displaced backoff) and the in-process fake platform for tests are in place. `upload`, `sendPayload`, `editPayload`, `deletePart` and the frame-to-session decoder fail explicitly until M2.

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

## Commands

```
pnpm --filter @yootun/cordis-plugin-im-adapter-wecom build
pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
