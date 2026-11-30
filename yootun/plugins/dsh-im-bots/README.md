---
description: "The yootun IM bot registry: credential resolution, dynamic mount of the Feishu and WeCom adapters, and bot status routing, for deployers operating bots and maintainers extending the registry."
kind: "package-reference"
---

# @yootun/dsh-im-bots

English | [中文](README.zh.md)

## Summary

`dsh-im-bots` owns the bot registry of a deployment: it resolves each configured bot's credential from the credentials service, dynamically mounts the matching adapter plugin (Feishu or WeCom), tears the previous mount down on disable or reload, and routes bot status (including displaced and fatal states) through a status route registered with the web server. The registry file persists atomically under the harness home with write rollback.

## Status

Milestone M0: a skeleton with the plugin identity and injection surface (`inject = ['im']`). The registry, credential resolution, dynamic mounting and status routing land in M3 (design spec 7.3).

## Configuration

None. The config schema is empty by design: every deployment value lives in the registry file (`bots.json` under the harness home, introduced in M3), not in cordis.yml.

## Commands

```
pnpm --filter @yootun/dsh-im-bots build
pnpm --filter @yootun/dsh-im-bots test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
