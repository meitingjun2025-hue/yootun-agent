---
description: "The WeChat ClawBot (iLink protocol) Satori adapter: HTTPS long-poll message sync, the direct-chat text and media loop, three-step media upload with inbound decryption, input status, per-user send gating, the run-state file and the error taxonomy, for deployers configuring the bot and maintainers extending it."
kind: "package-reference"
---

# @yootun/cordis-plugin-im-adapter-weixin

English | [中文](README.zh.md)

## Summary

One instance per configured bot turns the WeChat ClawBot iLink service into a Satori bot: bot id `weixin:<botId>`, `selfId` equal to the platform `ilink_bot_id`. The long connection is an HTTPS long poll (`notifystart` handshake with retry, `getupdates` batches, `notifystop` on shutdown); a batch is acknowledged (cursor advanced) only after every message of it was decoded and received, so a failed intake leaves the batch unacknowledged and the platform replays it against the old cursor — the runtime `seen` list and the host's per-message idempotence absorb the replay. Chats are direct chats only (`user:<ilink_user_id>`); each session carries a versioned adapter-private referrer (`v: 1, kind: 'message'`) whose `contextToken` rides every reply. Admission defaults to the binding owner plus an explicit `allowFrom` list; every other sender is dropped before decode and counted. Media closes in both directions: outbound through the three-step upload (fetch the address, stream the encrypted chunks to the CDN, send with the media object), inbound through the decode-time registration and the `satori:` internal route that downloads and decrypts; input status (typing) keeps the "typing" indicator per user.

## Responsibilities

- **Poll lifecycle** (`src/poll.ts`): the handshake retries retryable transport failures per `poll.startRetryDelaysMs`; the business code `-14` is the fixed fatal credential error (the bot goes offline with the sentence the settings page shows verbatim). The background loop sets `RECONNECT` on a failed sync with exponential backoff (capped), returns to online on recovery, and drops a message that keeps failing intake after `poll.maxIntakeRetries`. Status changes contain a throwing `login-*` listener; the loop keeps running and no unhandled rejection escapes. `stop()` bumps the queue generation (epoch), aborts the in-flight request, waits for the in-flight intake (including the first batch), and sends the stop notice.
- **Run-state file** (`src/state.ts`): one `<sha256(botId) first 16 hex>.json` per bot under `state.dir` (default `$DSH_HOME/yootun/im/weixin`), written through `atomicWriteJson` (0600). It carries the cursor, the deduplication list and per-user reply-context tokens. A damaged file, a foreign `schemaVersion` or a foreign `botIdDigest` starts empty with an error; a rotated `tokenDigest` clears the cursor and the context tokens and keeps the seen list. The file never carries the token itself, message bodies or download parameters.
- **Decode** (`src/decode.ts`): one wire message becomes at most one session. Text and voice transcripts render into the content; image, file and video items resolve their key (three encodings) and download address, register them in the media table, and render as a `satori:` internal URL — an item that fails to parse degrades to a `[媒体解密失败]` placeholder without disturbing the rest of the message; unknown types render a placeholder; a `ref_msg` item becomes the message quote. The timestamp falls back to the message id's embedded time (`BigInt(id) >> 22n`, refused outside the accepted window).
- **Send** (`src/send.ts`): direct chats only; the context token comes from the referrer, else from the runtime state. Every request goes through one per-user serial queue with per-minute and per-hour token buckets; an enqueue whose predicted wait exceeds `send.rate.queueTimeoutMs` (or whose queue is at `send.rate.maxQueued`) fails `rate-limit` for the core to degrade. Text retries a `network-error` only (`send.networkRetryDelaysMs`, same `client_id`); a `timeout`, an HTTP error or a business rejection may already have delivered the message. The final send step of an image or a file goes out once and never retries; an uncertain outcome reports with `published: 'unknown'`. The send path suspends and resumes the user's typing indicator around the request.
- **Text mode** (`src/modes/text.ts`): every element degrades to readable plain text; `assemble` splits the running text into platform messages of at most 1800 characters (line breaks preferred, a hard cut past 60% of the window, surrogate pairs never split); `img`, `file`, `video` and `audio` each become their own draft with the surrounding text as its own blocks, and media inside any block container (a list item, a quote, a heading, a table cell) keeps the same part semantics; an inline position that cannot carry a part (link text, a button label, an inline mark) reports the media as dropped instead of dropping it silently. List markers are allocated per `li` element — every `li` takes one slot (an empty item and a media-only item included; whitespace text nodes between children take none), and the text after a media part uses continuation indent as wide as the marker. Text segments and media drafts share the `limit.message.parts` (default 8) budget, and the surplus is truncated locally with a degradation report (the platform's active-message quota counts drafts, design spec §4.7).
- **Errors** (`src/errors.ts`): the platform answer maps onto the core taxonomy — `-14` fatal, `-2` and 401/403 permission, 413 limit, 429 rate-limit, transport failures retryable with unknown publication, everything else `invalid` with the platform's own sentence preserved.

## Media

Outbound (`src/prepare.ts`) runs the three-step upload (the address request uses the 15-second ordinary tier; an idle timeout retries like a network error — a CDN re-upload is an idempotent overwrite of the same object, not a message delivery): the `getuploadurl` body carries a random 16-byte `filekey` and `aeskey` (hex), the `media_type` (image 1, everything else 3), the raw size and its MD5, the AES-padded size and `no_need_thumb: true`; the answer's `upload_full_url` must be the fixed CDN upload endpoint (an `upload_param` answer self-assembles that same address with `encrypted_query_param` and the `filekey`), and an untrusted address is refused without a fallback. The ciphertext then streams to the CDN as `application/octet-stream` in 64 KiB chunks (AES-128-ECB, PKCS#7, `content-length` pinned to the padded size, redirects refused); an upload idle for more than `media.uploadIdleTimeoutMs` aborts, only a 5xx and a transport failure retry up to `media.uploadRetries`, and the `x-encrypted-param` response header is the download parameter. Type mapping: an image goes out as an `image` message (`mid_size` is the padded size); video and audio go out as files (iLink has no outbound native video or voice message type, and a video keeps its `.mp4` name). A file past `media.maxUploadBytes` is refused as `limit` after its bytes arrive.

Inbound media registers at decode time (`msgid → download address + key`, an in-memory table); the key accepts three encodings (an item-level 32-hex `aeskey`; a `media.aes_key` base64 that decodes to 16 bytes; or one that decodes to 32 bytes whose ASCII is 32 hex chars). The internal route `/messages/:msgid/resources/:index` downloads and decrypts within the registration's validity (`media.inboundTtlMs`, 30 minutes by default; the platform's real download-parameter lifetime is unverified, T9): a missing or expired registration answers 404, the download reads under the `media.maxInboundBytes` cap and aborts past it, a decryption failure answers 500 with a warning. The download address only accepts `https://novac2c.cdn.weixin.qq.com/c2c/…` (fixed host, redirects refused). An uploaded media object carries no expiry — the same turn is the only usage window the adapter promises.

**Residual media-send risk.** The outbound upload retries 5xx and transport failures within a budget (the upload is idempotent: every retry overwrites the same CDN object); but the final `sendmessage` step never retries — a `timeout`, a `network-error` or a 5xx may all have delivered, and iLink does not deduplicate by `client_id`, so a blind resend would duplicate the message. The failed delivery reports through the error classification with `published: 'unknown'` (uncertain) for the core to record; nothing is swallowed.

## Input status

`bot.startTyping(target)` / `bot.stopTyping(target)` (`src/typing.ts`) serve the progress-indicator plugin; the adapter resolves the `userId` from `target.chat` (a non-`direct` chat is refused). The ticket caches per user and refetches through `getconfig` (carrying that user's most recent reply-context token) when missing; any failure drops the ticket and backs off for `typing.retryDelayMs` (no request goes out inside the window). Once started, the indicator repeats `status: 1` every `typing.keepaliveMs` (the timer is `unref()`d); `stopTyping` disarms the timer and sends one `status: 2` (idempotent, a refusal is a warning only). Every operation of one user serializes on a single promise chain — a stop cannot outrun a start in a turn that ends within milliseconds. Every call is fire-and-forget: a failure logs one warning, throws nothing at the caller and blocks no turn. With `typing.enabled` false everything refuses silently; `disconnect()` stops every running indicator and clears the timers. The send path suspends and resumes the indicator around the request (`suspend` sends `status: 2`, and the resume sends `status: 1` only when the user is still typing). `getconfig` and `sendtyping` use the 10-second short timeout tier.

## Configuration

Every deployable quantity is a `Config` field (design spec §5.2); the protocol constants (`channel_version`, client-version header, base timeout tiers, 1800-character cap, 64 KiB upload chunk) are source constants. `baseUrl` is validated at load time: https, a `weixin.qq.com` / `wechat.com` host, no port other than 443, no user credentials, no query or hash; a missing trailing slash is added, so a registry `endpoint` value passes with or without one. `botId` and `token` must be non-empty; a violation fails the load.

| Section | Fields (default) | Purpose |
|---|---|---|
| — | `botId`, `token` (secret), `baseUrl`, `ownerId`, `botAgent` | Identity and credentials; `ownerId` is the binding user the admission gate expects |
| `admit` | `ownerOnly` (true), `allowFrom` ([]) | Admission of senders |
| `poll` | `requestTimeoutMs` (35000), `startRetryDelaysMs` ([250, 1000, 3000]), `failureBackoffBaseMs` (2000), `failureBackoffMaxMs` (300000), `maxIntakeRetries` (5) | Long-poll timing, handshake retry, loop backoff, poison budget |
| `send` | `requestTimeoutMs` (15000), `rate.perMinute` (8), `rate.perHour` (100), `rate.maxQueued` (16), `rate.queueTimeoutMs` (60000), `networkRetryDelaysMs` ([400, 1200]) | Outbound timeout, per-user rate, queue bounds, network-error retry |
| `media` | `maxUploadBytes` (20 MiB), `maxInboundBytes` (50 MiB), `uploadIdleTimeoutMs` (60000), `uploadRetries` (3), `inboundTtlMs` (1800000) | Outbound upload cap, inbound download cap, upload idle timeout, upload retry budget, inbound registration validity |
| `typing` | `enabled` (true), `keepaliveMs` (5000), `retryDelayMs` (60000) | Input-status switch, refresh cadence, failure back-off |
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

Owned by the WeChat ClawBot feature (implementation ticket [im-weixin.md](../../docs/1205/features/im-weixin.md), design spec [im-weixin-design.md](../../docs/1205/features/im-weixin-design.md)). M1 (the text loop) and M2 (media and input status: the three-step upload, inbound decryption and the internal route, the input-status service, the conformance suite) are implemented; M3 ships the scan-to-bind setup and the settings page, M4 the scale stress tests and the documentation closeout.
