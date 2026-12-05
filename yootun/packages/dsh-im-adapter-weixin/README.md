---
description: "The WeChat ClawBot (iLink protocol) Satori adapter: HTTPS long-poll message sync, QR-bind identity, plain-text mode and the run-state file, for deployers configuring the bot and maintainers extending it."
kind: "package-reference"
---

# @yootun/cordis-plugin-im-adapter-weixin

English | [中文](README.zh.md)

## Summary

One instance per configured bot turns the WeChat ClawBot iLink service into a Satori bot: bot id `weixin:<botId>`, `selfId` equal to the platform `ilink_bot_id`. The long connection is an HTTPS long poll (`notifystart` handshake, `getupdates` batches, `notifystop` on shutdown); a batch is acknowledged (cursor advanced) only after every message of it was decoded and received, so a failed intake leaves the batch unacknowledged and the host deduplicates the replay. The adapter declares one `text` mode; chats are direct chats only (`user:<ilink_user_id>`), and each session carries a versioned adapter-private referrer (`v: 1, kind: 'message'`).

## Status

Work order M0 (scaffold): the package builds and boots against the in-process fake platform (`tests/support/fake-weixin-platform.ts`) — handshake, first sync, one text message received, clean stop with the stop notice. The full `Config` schema, endpoint validation, retries and backoff, poison messages, media upload/download, typing and the run-state file land with work orders M1 and M2 (design spec §5).

## Commands

```sh
pnpm --filter @yootun/cordis-plugin-im-adapter-weixin build   # tsc -p tsconfig.json && tsdown
pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test    # node --test tests/*.test.ts
```

## Work order

Owned by the WeChat ClawBot feature (implementation ticket `docs/1205/features/im-weixin.md`, design spec `docs/1205/features/im-weixin-design.md`). This stage is M0; the remaining adapter surface ships in M1 (text loop closed: config, poll lifecycle, intake, decode, send, text mode, errors, run-state file) and M2 (media and typing, conformance).
