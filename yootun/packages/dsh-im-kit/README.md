---
description: "The shared facade of the yootun IM business plugins: capability probe, coded errors, thin forwarding into the mounted IM host, the wecom chat key scheme, and im_sessions key migration."
kind: "package-reference"
---

# @yootun/dsh-im-kit

English | [中文](README.zh.md)

## Summary

`dsh-im-kit` is the only way yootun IM business plugins consume the mounted `@deepseek-ai/dsh-im` host. `probeIm` answers, without throwing, which host abilities are present; `ImCompatError` and `RemapError` carry stable codes the callers route on; `imKit` forwards six operations (ensure conversation, deliver, send, stream, message listener, output renderer) into the host without reshaping arguments or swallowing errors; `wecomKeyScheme` builds and parses the `wecom:<botId>|group:<chatid>` / `user:<userid>` chat keys; `remapChatKeys` rewrites stored `bindings[].chat` and matching meta strings when a deployment switches chat key schemes; `IM_DISPLACED_ERROR_CODE` and `isDisplacedError` are the structured take-over marker adapters leave on `bot.error` and hosts project into the displaced state (a private host–adapter convention, not a platform error code). Adapters and platform details stay out of this library.

## Status

Milestone M0, complete: every export above is implemented and covered by tests. Consumers mount it as a library; real behavior arrives with the business plugins in M1 and the wecom adapter in M2.

## Configuration

None. This package is a library with no cordis config of its own; deployment values live in the plugins that consume it.

## Commands

```
pnpm --filter @yootun/dsh-im-kit build
pnpm --filter @yootun/dsh-im-kit test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
