---
description: "The WeChat ClawBot (iLink protocol) Satori adapter: HTTPS long-poll message sync, direct-chat text loop, per-user send gating, the run-state file and the error taxonomy, for deployers configuring the bot and maintainers extending it."
kind: "package-reference"
---

# @yootun/cordis-plugin-im-adapter-weixin

English | [中文](README.zh.md)

## Summary

One instance per configured bot turns the WeChat ClawBot iLink service into a Satori bot: bot id `weixin:<botId>`, `selfId` equal to the platform `ilink_bot_id`. The long connection is an HTTPS long poll (`notifystart` handshake with retry, `getupdates` batches, `notifystop` on shutdown); a batch is acknowledged (cursor advanced) only after every message of it was decoded and received, so a failed intake leaves the batch unacknowledged and the platform replays it against the old cursor — the runtime `seen` list and the host's per-message idempotence absorb the replay. Chats are direct chats only (`user:<ilink_user_id>`); each session carries a versioned adapter-private referrer (`v: 1, kind: 'message'`) whose `contextToken` rides every reply. Admission defaults to the binding owner plus an explicit `allowFrom` list; every other sender is dropped before decode and counted.

## Responsibilities

- **Poll lifecycle** (`src/poll.ts`): the handshake retries retryable transport failures per `poll.startRetryDelaysMs`; the business code `-14` is the fixed fatal credential error (the bot goes offline with the sentence the settings page shows verbatim). The background loop sets `RECONNECT` on a failed sync with exponential backoff (capped), returns to online on recovery, and drops a message that keeps failing intake after `poll.maxIntakeRetries`. Status changes contain a throwing `login-*` listener; the loop keeps running and no unhandled rejection escapes. `stop()` bumps the queue generation (epoch), aborts the in-flight request, waits for the in-flight intake (including the first batch), and sends the stop notice.
- **Run-state file** (`src/state.ts`): one `<sha256(botId) first 16 hex>.json` per bot under `state.dir` (default `$DSH_HOME/yootun/im/weixin`), written through `atomicWriteJson` (0600). It carries the cursor, the deduplication list and per-user reply-context tokens. A damaged file, a foreign `schemaVersion` or a foreign `botIdDigest` starts empty with an error; a rotated `tokenDigest` clears the cursor and the context tokens and keeps the seen list. The file never carries the token itself, message bodies or download parameters.
- **Decode** (`src/decode.ts`): one wire message becomes at most one session. Text and voice transcripts render into the content; media items and unknown types render a placeholder (media registration and decryption land with work order M2); a `ref_msg` item becomes the message quote. The timestamp falls back to the message id's embedded time (`BigInt(id) >> 22n`, refused outside the accepted window).
- **Send** (`src/send.ts`): direct chats only; the context token comes from the referrer, else from the runtime state. Every request goes through one per-user serial queue with per-minute and per-hour token buckets; an enqueue whose predicted wait exceeds `send.rate.queueTimeoutMs` (or whose queue is at `send.rate.maxQueued`) fails `rate-limit` for the core to degrade. Only a `network-error` is retried (`send.networkRetryDelaysMs`, same `client_id`); a `timeout`, an HTTP error or a business rejection may already have delivered the message.
- **Text mode** (`src/modes/text.ts`): every element degrades to readable plain text; `assemble` splits the full text into platform messages of at most 1800 characters (line breaks preferred, a hard cut past 60% of the window, surrogate pairs never split) and truncates beyond `limit.message.parts` (default 8) with a degradation report. Image, file, video and audio parts land with work order M2.
- **Errors** (`src/errors.ts`): the platform answer maps onto the core taxonomy — `-14` fatal, `-2` and 401/403 permission, 413 limit, 429 rate-limit, transport failures retryable with unknown publication, everything else `invalid` with the platform's own sentence preserved.

## Configuration

Every deployable quantity is a `Config` field (design spec §5.2); the protocol constants (`channel_version`, client-version header, base timeout tiers, 1800-character cap, 64 KiB upload chunk) are source constants. `baseUrl` is validated at load time: https, a `weixin.qq.com` / `wechat.com` host, no port other than 443, no user credentials, no query or hash; a missing trailing slash is added, so a registry `endpoint` value passes with or without one. `botId` and `token` must be non-empty; a violation fails the load.

| Section | Fields (default) | Purpose |
|---|---|---|
| — | `botId`, `token` (secret), `baseUrl`, `ownerId`, `botAgent` | Identity and credentials; `ownerId` is the binding user the admission gate expects |
| `admit` | `ownerOnly` (true), `allowFrom` ([]) | Admission of senders |
| `poll` | `requestTimeoutMs` (35000), `startRetryDelaysMs` ([250, 1000, 3000]), `failureBackoffBaseMs` (2000), `failureBackoffMaxMs` (300000), `maxIntakeRetries` (5) | Long-poll timing, handshake retry, loop backoff, poison budget |
| `send` | `requestTimeoutMs` (15000), `rate.perMinute` (8), `rate.perHour` (100), `rate.maxQueued` (16), `rate.queueTimeoutMs` (60000), `networkRetryDelaysMs` ([400, 1200]) | Outbound timeout, per-user rate, queue bounds, network-error retry |
| `media` | `maxUploadBytes`, `maxInboundBytes`, `uploadIdleTimeoutMs`, `uploadRetries`, `inboundTtlMs` | Media bounds (work order M2 consumes them) |
| `typing` | `enabled`, `keepaliveMs`, `retryDelayMs` | Input-status service (work order M2) |
| `state` | `dir`, `seenLimit` (1000), `contextLimit` (100) | Run-state file location and retention |

## Status and failures

Handshake complete plus the first sync turn the bot online; a loop failure sets `RECONNECT` (the settings page shows "connecting"); `-14` takes the bot offline with the fixed sentence 「微信登录凭据已失效，请解绑后重新扫码接入。」— unbind and scan again to recover. The stop notice is best-effort: a refusal is a warning, the platform resumes delivering without it.

**Residual duplicate-send risk.** A `network-error` retry repeats the request with the same `client_id` because no HTTP response arrived; the platform does not deduplicate by `client_id`, so a request that reached the service right before the connection died can still arrive twice and the reader may see the same text twice. This is accepted (design spec §4.4): the retry is what keeps a reply from being lost to a dropped connection.

## Protocol basis

The iLink protocol follows the reference implementation in `dsh-im` (`src/channels/weixin/*.mjs` of `@xmanrui/dsh-im`, read-only), which follows Tencent's open-source `Tencent/openclaw-weixin` protocol documentation. Field names, endpoints, header names, timeout tiers and error codes are checked against that source (design spec §4). Several platform facts are still unverified on a real device (sending quota, the business-error table, whether the cursor replays) and are tracked as T-items in the design spec §12; the implementation follows the pre-verification decisions until then.

## Commands

```sh
pnpm --filter @yootun/cordis-plugin-im-adapter-weixin build   # tsc -p tsconfig.json && tsdown
pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test    # node --test tests/*.test.ts
```

The test suite runs against the in-process fake platform (`tests/support/fake-weixin-platform.ts`), which rides the `http/fetch` waterfall hook — no network access happens. Goldens for decode and the text mode live under `tests/goldens/` and re-record with `IM_GOLDENS=update pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`.

## Work order

Owned by the WeChat ClawBot feature (implementation ticket [im-weixin.md](../../docs/1205/features/im-weixin.md), design spec [im-weixin-design.md](../../docs/1205/features/im-weixin-design.md)). This stage is M1 (text loop closed: config validation, poll lifecycle, intake, decode, send, text mode, errors, run-state file, composition contract test); M2 ships media upload/download, typing and the conformance suite.
