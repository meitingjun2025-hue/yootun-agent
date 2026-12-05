---
description: "The WeChat scan-to-bind setup plugin: the state machine, four same-origin setup routes under /api/desktop/yootun/im/weixin/setup* and the persistence callback through the registry service, for deployers binding bots from the settings page."
kind: "package-reference"
---

# @yootun/dsh-im-weixin-setup

English | [中文](README.zh.md)

## Summary

The settings page binds a WeChat bot by scanning a QR code: the plugin opens one binding attempt at a time (request the QR code, long-poll its status, submit the pairing code when the platform asks for one), converges every failure to a fixed error code, and on `confirmed` persists the credentials through the `yootunImBots` service — bot token into the credential store, the record with its customer label, per-bot working directory, endpoint and owner id into the registry. Every platform request rides the injected `http` (the IM-isolated instance per the patch row). Credentials never appear in any route response.

## Status

Work order M0 (scaffold): plugin identity (`yootun-im-weixin-setup`, inject `http` / `yootunImBots` / `credentials`) and the `Config` schema (`qrTtlMs`, `requestTimeoutMs`, `pollTimeoutMs`, `maxPollFailures`, `pollRetryDelaysMs`) are in place. The protocol client, state machine, routes and persistence callback land with work order M3 (design spec §7.5).

## Commands

```sh
pnpm --filter @yootun/dsh-im-weixin-setup build   # tsc -p tsconfig.json && tsdown
pnpm --filter @yootun/dsh-im-weixin-setup test    # node --test tests/*.test.ts
```

## Work order

Owned by the WeChat ClawBot feature (implementation ticket `docs/1205/features/im-weixin.md`, design spec `docs/1205/features/im-weixin-design.md`). This stage is M0; the setup surface ships in M3.
