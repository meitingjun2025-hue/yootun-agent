---
description: "The plain-text IM output renderer (id yootun-text): one final text message per hosted turn, for platforms without interactive cards; selected per platform by the adapter catalog's output field."
kind: "package-reference"
---

# @yootun/dsh-im-output-text

English | [中文](README.zh.md)

## Summary

This package is the plain-text output renderer slot (id `yootun-text`) of the yootun IM output seam: the per-platform choice is data — the adapter catalog's `output` field names this renderer for the platforms that want it, and the card renderer keeps serving the others. The design (design spec 7.2) renders one hosted turn as one plain-text message at the turn's terminal state — no intermediate streaming, because WeChat bounds proactive messages with a server-side quota — with `done` sending the generated text and `error` / `cancelled` prefixing a fixed status line. This stage mounts the plugin identity and its `Config` schema only; the renderer body is future work (see Status).

## Status

Work order M0 (scaffold): plugin identity (`yootun-im-output-text`, inject `im`) and the `Config` schema (`locale`, `showTools`) are in place. The renderer body (`begin`'s `ImTurnOutput`, the terminal send and the tool list) registers through `imKit.registerOutput` with work order M3 (design spec §7.2).

## Commands

```sh
pnpm --filter @yootun/dsh-im-output-text build   # tsc -p tsconfig.json && tsdown
pnpm --filter @yootun/dsh-im-output-text test    # node --test tests/*.test.ts
```

## Work order

Owned by the WeChat ClawBot feature (implementation ticket `docs/1205/features/im-weixin.md`, design spec `docs/1205/features/im-weixin-design.md`). This stage is M0; the renderer ships in M3.
