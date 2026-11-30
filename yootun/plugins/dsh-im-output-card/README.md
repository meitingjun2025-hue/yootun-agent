---
description: "The yootun IM output renderer (id yootun-card): a streaming card per hosted-session turn with tool lines, terminal states and failure resend, for deployers tuning the card and maintainers extending it."
kind: "package-reference"
---

# @yootun/dsh-im-output-card

English | [中文](README.zh.md)

## Summary

`dsh-im-output-card` registers the `yootun-card` output renderer through `imKit.registerOutput`, so every hosted-session turn renders into the IM chat as one streaming card. The card opens with the configured placeholder, follows the turn's text and tool segments, carries a liveness line when nothing changed for `probeIntervalMs`, and closes into the turn's terminal state; when the terminal update is refused, the final card is resent as an ordinary message. The registration rides the plugin effect and is released with it.

## Status

Milestone M1: the renderer behavior is implemented and covered by `tests/renderer.test.ts` against a real `@deepseek-ai/dsh-im` output registry with a fake platform.

## Configuration

| Field | Default | Description |
|---|---|---|
| `showTools` | `false` | Append one line per tool call while the turn runs. |
| `showReasoning` | `false` | Include reasoning segments in the card. |
| `probeIntervalMs` | `120000` | After this much silence, republish the unchanged body with a liveness line (the stream scheduler skips an identical payload). |
| `placeholder` | `正在处理…` | First-frame text of the placeholder stream. |
| `locale` | `zh` | Card copy language (`zh`, `en`); every visible sentence lives in the per-locale dictionary. |

## Behavior

| Turn event | What the card shows |
|---|---|
| Turn starts | The stream opens with the configured placeholder. |
| Tool segment (with `showTools`) | One line per call, with the running / done / failed status word. |
| Text or reasoning delta | The accumulated assistant text replaces the placeholder; reasoning lines carry the locale label when `showReasoning` is on. |
| Silence beyond `probeIntervalMs` | The unchanged body is republished with a `仍在处理…（n）` / `Still working… (n)` line. |
| `done` | Only the final assistant text (the placeholder returns when the turn produced no text). |
| `cancelled` | A "stopped" line above the output generated so far. |
| `error` | A readable failure line with the turn's error text above any generated output. |
| Terminal update refused | The terminal card is resent through a plain message. |

## Commands

```
pnpm --filter @yootun/dsh-im-output-card build
pnpm --filter @yootun/dsh-im-output-card test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
