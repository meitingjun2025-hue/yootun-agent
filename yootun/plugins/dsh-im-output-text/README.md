---
description: "The plain-text IM output renderer (id yootun-text): one final text message per hosted turn, for platforms without interactive cards; selected per platform by the adapter catalog's output field."
kind: "package-reference"
---

# @yootun/dsh-im-output-text

English | [中文](README.zh.md)

## Summary

This package is the plain-text output renderer slot (id `yootun-text`) of the yootun IM output seam: the per-platform choice is data — the adapter catalog's `output` field names this renderer for the platforms that want it, and the card renderer keeps serving the others. The design (design spec 7.2) renders one hosted turn as one plain-text message at the turn's terminal state — no intermediate streaming, because WeChat bounds proactive messages with a server-side quota (design spec 4.7). `done` sends the text segments blank-line joined (a blank body sends nothing — the model only called tools); `error` appends the fixed failure line (`［处理出错］` plus the error text, or `未知错误`); `cancelled` appends the fixed stopped line (`［已停止］`), sending nothing without generated text. `showTools: true` appends one deduplicated, first-appearance tool-name line. Publication rides `io.send` (through core, so the platform's text mode splits long bodies); a send failure propagates to the host output registry — no swallowing, no retry. Registration rides `imKit.registerOutput` under an effect, so disposing the plugin releases the renderer id.

## Config

| Field | Default | Meaning |
|---|---|---|
| `locale` | `zh` | Copy language of the status suffixes (error / cancelled) and the tool line. |
| `showTools` | `false` | Append one deduplicated tool-name line to the final body. |

## Commands

```sh
pnpm --filter @yootun/dsh-im-output-text build   # tsc-compat -p tsconfig.json && tsdown
pnpm --filter @yootun/dsh-im-output-text test    # node --test tests/*.test.ts
```

## Work order

Owned by the WeChat ClawBot feature (implementation ticket `docs/1205/features/im-weixin.md`, design spec `docs/1205/features/im-weixin-design.md`); the renderer shipped with work order M3.
