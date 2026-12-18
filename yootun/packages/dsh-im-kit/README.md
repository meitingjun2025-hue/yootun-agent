---
description: "The shared facade of the yootun IM business plugins: capability probe, coded errors, thin forwarding into the mounted IM host, the WeCom and WeChat chat key schemes, im_sessions key migration, the status wire types and the working-reaction emoji table."
kind: "package-reference"
---

# @yootun/dsh-im-kit

English | [中文](README.zh.md)

## Summary

`dsh-im-kit` is the only way yootun IM business plugins consume the mounted `@deepseek-ai/dsh-im` host. `probeIm` answers, without throwing, which host abilities are present; `ImCompatError` and `RemapError` carry stable codes the callers route on; `imKit` forwards six operations (ensure conversation, deliver, send, stream, message listener, output renderer) into the host without reshaping arguments or swallowing errors; `wecomKeyScheme` builds and parses the `wecom:<botId>|group:<chatid>` / `user:<userid>` chat keys and `weixinKeyScheme` the WeChat pair (`weixin:<ilink_botId>|user:<ilink_user_id>`; the platform has no group chats this release, so its `chat.group` constructor throws while `parseChat` still classifies a `group:` prefix for migration); `remapChatKeys` rewrites stored `bindings[].chat` and matching meta strings when a deployment switches chat key schemes; `IM_DISPLACED_ERROR_CODE` and `isDisplacedError` are the structured take-over marker adapters leave on `bot.error` and hosts project into the displaced state (a private host–adapter convention, not a platform error code); `WORKING_REACTIONS` / `reactionsOf` name each platform's working-reaction emoji keys and `messageIdOf` recovers the platform message id inside a key; `defaultSanitizeErrorPresets()` is the shared `sanitizeErrorPresets` default of the router and the text renderer (a fresh array per call), and `RESET_WELCOME_PLATFORMS` is the platform table behind the `/new` reset-welcome rewrite (platforms outside it keep the official reply). The status wire types (`ImStatusResponse` and friends) are declared here too, including the catalog projection's `setup?` (the `ImPlatformSetup` shape: route, modes, label requirement) and `manual` fields and the per-bot `defaultCwd?` / `endpoint?`. Adapters and platform details stay out of this library (platform identity conventions excepted).

## Working reactions

`WORKING_REACTIONS` maps the `platform` each adapter reports to its three working-reaction emoji keys (`reactionsOf(platform)` answers the entry or `undefined`; the Lark adapter reports its configured API host, `feishu` by default or `lark`, and both keys carry the same set), and `messageIdOf(key)` recovers the platform message id inside a message key — the inverse of the host's key constructor. Consumers probe the adapter's `createReaction` / `deleteReaction` methods themselves; this module only answers which emoji a platform uses, so the table is the one place platform emoji identity is written down. In status rows, `defaultCwd` is the derived per-bot default (`<workspace root>/<platform>/<safe principal>`), independent of any explicit `composition.cwd`.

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

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md); the WeChat additions (`weixinKeyScheme`, the status wire types `setup?` / `manual` / `endpoint?`) landed with M0 of the [WeChat ClawBot work orders](../../docs/1205/features/im-weixin-work-orders.md).
