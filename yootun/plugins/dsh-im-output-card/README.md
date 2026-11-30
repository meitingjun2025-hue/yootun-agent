---
description: "The yootun IM output renderer (id yootun-card): a streaming card per hosted-session turn with tool lines, terminal states and failure resend, for deployers tuning the card and maintainers extending it."
kind: "package-reference"
---

# @yootun/dsh-im-output-card

English | [中文](README.zh.md)

## Summary

`dsh-im-output-card` registers the `yootun-card` output renderer through `imKit.registerOutput`, so every hosted-session turn renders into the IM chat as one streaming card: a placeholder first frame, one line per tool call while the turn runs (opt-in), text increments, and the `done` / `cancelled` / `error` terminal states, with a resend when the final card update fails. The registration rides the plugin effect and is released with it.

## Status

Milestone M0: a skeleton with the plugin identity, injection surface (`inject = ['im']`) and the configuration schema below. The renderer behavior lands in M1 (design spec 7.2).

## Configuration

| Field | Default | Description |
|---|---|---|
| `showTools` | `false` | Append one line per tool call while the turn runs. |
| `showReasoning` | `false` | Include reasoning segments in the card. |
| `probeIntervalMs` | `120000` | After this much silence, refresh the card so watchers see progress. |
| `placeholder` | `正在处理…` | First-frame text of the placeholder stream. |
| `locale` | `zh` | Card copy language (`zh`, `en`). |

## Commands

```
pnpm --filter @yootun/dsh-im-output-card build
pnpm --filter @yootun/dsh-im-output-card test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
