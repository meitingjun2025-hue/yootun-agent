---
description: "The plain-text IM output renderer (id yootun-text): one final text message per hosted turn, for platforms without interactive cards; selected per platform by the adapter catalog's output field."
kind: "package-reference"
---

# @yootun/dsh-im-output-text

English | [中文](README.zh.md)

## Summary

One hosted turn renders as one plain-text message sent at the turn's terminal state — no intermediate streaming. `done` sends the generated text (nothing when the turn produced no text); `error` and `cancelled` prefix a fixed status line. WeChat bounds proactive messages with a server-side quota, so the renderer sends once instead of refreshing; the per-platform choice is data — the adapter catalog's `output` field names this renderer (`yootun-text`) for the platforms that want it, and the card renderer keeps serving the others.

## Status

Work order M0 (scaffold): plugin identity (`yootun-im-output-text`, inject `im`) and the `Config` schema (`locale`, `showTools`) are in place. The renderer body (`begin`'s `ImTurnOutput`, the terminal send and the tool list) registers through `imKit.registerOutput` with work order M3 (design spec §7.2).

## Commands

```sh
pnpm --filter @yootun/dsh-im-output-text build   # tsc -p tsconfig.json && tsdown
pnpm --filter @yootun/dsh-im-output-text test    # node --test tests/*.test.ts
```

## Work order

Owned by the WeChat ClawBot feature (implementation ticket `docs/1205/features/im-weixin.md`, design spec `docs/1205/features/im-weixin-design.md`). This stage is M0; the renderer ships in M3.
