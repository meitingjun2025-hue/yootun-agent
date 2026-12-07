# Agent Note: Yootun IM integration rides the native `ctx.im` host, not the dsh-im runtime as a base

Status: implemented

English | [中文](2026-11-30-yootun-im-native-ctx-im-route.zh.md)

## Problem

Yootun connects Feishu and WeCom (智能机器人) chats to its desktop deployment. Two candidate foundations exist: the harness's own IM stack — vendored Satori core, `@deepseek-ai/cordis-plugin-im-adapter-lark`, the experimental `@deepseek-ai/dsh-im` host with its `ctx.im` service — and the standalone `@xmanrui/dsh-im` implementation (local reference copy at `/home/ubuntu/repo/dsh-im`), a non-Cordis runtime with its own bridges, channel controllers and configuration surface. The integration needs a durable answer for which of the two carries the runtime.

## Decision

Yootun IM integration rides the native stack. The yootun bundle composes the official `@deepseek-ai/dsh-im-bundle`. Feishu reuses `adapter-lark` with zero adapter code. Each platform without an official adapter gets one yootun Satori adapter: `@yootun/cordis-plugin-im-adapter-wecom` for WeCom (智能机器人), structured after `adapter-lark` on the core `WsClientBase`, and `@yootun/cordis-plugin-im-adapter-weixin` for WeChat ClawBot, the third platform on the same route. Behavior shared across platforms stays in platform-neutral business plugins that consume the IM host only through one facade library, `@yootun/dsh-im-kit`: message routing, the output renderers, the bot registry that mounts adapters dynamically, the settings page, working reactions, and the approval-card bridge. The scan-to-setup flows are platform-specific and live in their own packages. The facade owns capability probing, the `ctx.im` forwarding surface, the WeCom and WeChat key schemes, and the chat-key migration. `@xmanrui/dsh-im` stays a protocol reference only; it never enters the runtime dependency graph, and its bridges are not copied.

The decision rests on three facts:

1. The official stack already implements the whole kernel — connection lifecycle, intake durability, session hosting, output rendering, mode resolution, conformance harnesses. Building a second kernel would fork maintenance of that behavior for every future harness release.
2. `@xmanrui/dsh-im` runs on its own process model (singleton bridges, controller wiring, its own config store). None of that aligns with Cordis effect registration, Loader composition, isolated realms, or the desktop approval surfaces; adopting it as the base would couple the yootun desktop to a runtime outside the harness's upgrade path.
3. The official IM plane is experimental and moves with upstream. One facade (`dsh-im-kit`) with capability probing confines that instability to one package; the `platform-neutral` red line keeps business plugins free of platform literals, so a future official WeCom or WeChat adapter replaces the yootun adapter with an adapter-row swap plus `remapChatKeys`, without touching the business plugins (switch manual in the IM appendix of `yootun/docs/upstream-sync.md`).

## Alternatives considered

**Install `@xmanrui/dsh-im` as the runtime base.** Rejected: it duplicates the kernel the harness already ships, escapes the Cordis lifecycle (no effect registration, no Loader composition, no isolated `http` realm), and puts Feishu/WeCom transport upgrades outside the upstream sync procedure. Feishu would also lose the official `adapter-lark` behavior the conformance suites and goldens pin.

**Reuse `@xmanrui/dsh-im` modules as a library** (its WeCom bridge, stream supervisor, card helpers). Rejected: the modules carry the same runtime assumptions as the whole (in-process singletons, own configuration and state files), so "library use" still forks the runtime; the parts with standalone value — protocol details — are checked against the official WeCom long-connection documentation instead, and the local copy stays read-only.

## Consequences

- The yootun desktop carries one IM kernel, the harness's own. No shipped yootun package depends on `@xmanrui/dsh-im`; its protocol details are consulted only through the read-only reference copy.
- The `platform-neutral` test in the WeCom adapter package fails on any `wecom`, `lark`, `feishu`, or `weixin` literal under the `src` of the seven business plugins (routing, both output renderers, the bot registry, the settings page, working reactions, approval cards). Platform knowledge lives in the adapter packages, the platform-specific setup packages, three exempted files (the adapter catalog table, the settings locale dictionary, the platform artwork), configuration values, and test fixtures.
- The IM appendix of `yootun/docs/upstream-sync.md` and the official-adapter switch manual carry the upgrade procedure, and the switch rehearsal test in `@yootun/dsh-bundle-yootun` passes a placeholder official adapter through `remapChatKeys`.
- An upstream change to the experimental `@deepseek-ai/dsh-im` surface degrades loudly at the facade — a missing `im` refuses plugin load, a missing `outputs` disables renderers — and the facade is the only package that needs the migration edit.
- An official WeCom or WeChat adapter with different chat-id conventions stays a bounded migration (adapter-row swap, source-bot edits, `remapChatKeys`); old message references degrade to ordinary sends and history is not lost.
- When vendored IM packages tighten contracts, adapter conformance and goldens fail at the adapter package instead of the business plugins, which see only the facade.
