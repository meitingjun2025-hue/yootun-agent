---
description: "The WeChat scan-to-bind setup plugin: the state machine, four same-origin setup routes under /api/desktop/yootun/im/weixin/setup* and the persistence callback through the registry service, for deployers binding bots from the settings page."
kind: "package-reference"
---

# @yootun/dsh-im-weixin-setup

English | [中文](README.zh.md)

## Summary

This package is the WeChat half of the settings page's scan-to-bind flow (the platform-specific sibling of `@yootun/dsh-im-feishu-setup`): one binding attempt at a time — `start` supersedes the previous one — long-polls the QR status (35 s), submits the pairing code when the platform asks for one, and converges every failure to a fixed error code with fixed copy (response bodies and credentials never enter a snapshot). The QR request always targets the source-constant default endpoint; the endpoint the platform hands back (`scaned_but_redirect`'s redirect host, `confirmed`'s `baseurl`) must pass the full https + weixin-host trust rules before it is used. On `confirmed` the persistence callback joins the customer label, a digest-named per-bot working directory, the endpoint and the owner id into one `yootunImBots.upsert` (bot token into the credential store, reference only into the registry). Every platform request rides the injected `http` (the IM-isolated instance per the patch row); the deadline is owned by this module (its own abort controller and timer merged with the attempt's signal — the `timeout` config never reaches the host) and covers the request **and** the response-body read, so a head that arrives while the body never ends is cut off by the same window, the host's timeout-error shape is irrelevant to the classification, and no pending read outlives the attempt. Credentials never appear in any route response.

## Routes

All four mount under `/api/desktop/yootun/im/weixin/setup` whenever the webServer is available; trust decision, 64 KiB body cap and the 405 / 403 / 503 / 400 matrix match the `dsh-im-bots` routes, and a start on any other platform or mode answers 400. A pairing-code submit outside `awaiting_input` answers 409 `{ status: 'error', reason: 'invalid_state' }`.

| Method and path | Body | Success answer |
|---|---|---|
| `GET /api/desktop/yootun/im/weixin/setup` | empty or `{}` | `{ schemaVersion: 1, platforms: [{ id: 'weixin', modes: ['create'] }], attempt: snapshot \| null }` |
| `POST …/setup/start` | `{ platform: 'weixin', mode: 'create', label: string }` | the GET body (fresh snapshot) |
| `POST …/setup/input` | `{ platform: 'weixin', code: string }` | the GET body; 409 outside `awaiting_input` |
| `POST …/setup/cancel` | `{}` | the GET body |

Server-side validation (the settings page prechecks with the same rules): the customer label trims to 1–64 Unicode code points (counted per code point, not UTF-16 units) with no control characters (U+0000–U+001F, U+007F–U+009F); the pairing code trims to 1–16 ASCII digits or letters.

## Config

| Field | Default | Meaning |
|---|---|---|
| `qrTtlMs` | 300000 | QR validity floor (the client-side fallback; the platform's `expired` answer rules). |
| `requestTimeoutMs` | 10000 | Per-request timeout of the QR request. |
| `pollTimeoutMs` | 35000 | Long-poll timeout of the status polling. |
| `maxPollFailures` | 5 | Consecutive transport failures of the polling phase before the attempt fails. |
| `pollRetryDelaysMs` | [1000, 2000, 4000, 8000, 16000] | Waits after a poll failure; beyond the last entry the last value applies. |
| `locale` | `zh` | Copy language of the snapshot's fixed error messages (design spec §10). The settings page localizes by error code; this copy is the fallback. |

Credentials never ride the config — a successful scan writes them through `yootunImBots` (registry + credential store).

## States and error codes

States: `idle` → `starting` → `qr_ready` → `polling` ⇄ `awaiting_input` → `saving` → `succeeded`, with the terminal `expired` / `cancelled` / `error`. A settled attempt ignores its in-flight answers (the settled guard): a late response advances nothing and arms no timer. Error codes: `qr_request_rejected` (the QR request was refused or the transport failed), `poll_failed` (poll transport failures exhausted the budget, or HTTP 4xx), `invalid_response` (unknown status, unusable body, untrusted address), `already_bound` (the platform reported `binded_redirect`), `verify_code_blocked`, `credentials_incomplete` (the confirmed answer misses one of `bot_token` / `ilink_bot_id` / `ilink_user_id`; `baseurl` is optional — absent keeps the attempt's endpoint), `credentials_callback_failed` (directory creation or the registry commit failed; nothing persists).

## Commands

```sh
pnpm --filter @yootun/dsh-im-weixin-setup build   # tsc -p tsconfig.json && tsdown
pnpm --filter @yootun/dsh-im-weixin-setup test    # node --test tests/*.test.ts
```

## Work order

Owned by the WeChat ClawBot feature (implementation ticket `docs/1205/features/im-weixin.md`, design spec `docs/1205/features/im-weixin-design.md`); the setup surface shipped with work order M3.
