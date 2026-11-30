# Agent Note: Yootun IM integration rides the native `ctx.im` host, not the dsh-im runtime as a base

Status: proposed

English | [中文](2026-11-30-yootun-im-native-ctx-im-route.zh.md)

## Problem

Yootun connects Feishu and WeCom (智能机器人) chats to its desktop deployment. Two candidate foundations exist: the harness's own IM stack — vendored Satori core, `@deepseek-ai/cordis-plugin-im-adapter-lark`, the experimental `@deepseek-ai/dsh-im` host with its `ctx.im` service — and the standalone `@xmanrui/dsh-im` implementation (local reference copy at `/home/ubuntu/repo/dsh-im`), a non-Cordis runtime with its own bridges, channel controllers and configuration surface. The integration needs a durable answer for which of the two carries the runtime.

## Proposal

Ride the native stack: compose the official `@deepseek-ai/dsh-im-bundle`, reuse `adapter-lark` for Feishu with zero adapter code, add one new Satori adapter for WeCom (`@yootun/cordis-plugin-im-adapter-wecom`, structured after `adapter-lark` on the core `WsClientBase`), and keep all yootun-owned behavior in four platform-neutral plugins plus one facade library, `@yootun/dsh-im-kit`, which owns capability probing, the `ctx.im` forwarding surface, WeCom key schemes and the `im_sessions` chat-key migration. `@xmanrui/dsh-im` stays a protocol reference only; it never enters the runtime dependency graph, and its bridges are not copied.

The decision rests on three facts:

1. The official stack already implements the whole kernel — connection lifecycle, intake durability, session hosting, output rendering, mode resolution, conformance harnesses. Building a second kernel would fork maintenance of that behavior for every future harness release.
2. `@xmanrui/dsh-im` runs on its own process model (singleton bridges, controller wiring, its own config store). None of that aligns with Cordis effect registration, Loader composition, isolated realms, or the desktop approval surfaces; adopting it as the base would couple the yootun desktop to a runtime outside the harness's upgrade path.
3. The official IM plane is experimental and moves with upstream. One facade (`dsh-im-kit`) with capability probing confines that instability to one package; a `platform-neutral` red line keeps business plugins free of platform literals, so a future official WeCom adapter replaces the yootun adapter with a patch-row swap plus `remapChatKeys`, without touching the business plugins (switch manual in the feature doc, §2.3).

## Alternatives considered

**Install `@xmanrui/dsh-im` as the runtime base.** Rejected: it duplicates the kernel the harness already ships, escapes the Cordis lifecycle (no effect registration, no Loader composition, no isolated `http` realm), and puts Feishu/WeCom transport upgrades outside the upstream sync procedure. Feishu would also lose the official `adapter-lark` behavior the conformance suites and goldens pin.

**Reuse `@xmanrui/dsh-im` modules as a library** (its WeCom bridge, stream supervisor, card helpers). Rejected: the modules carry the same runtime assumptions as the whole (in-process singletons, own configuration and state files), so "library use" still forks the runtime; the parts with standalone value — protocol details — are checked against the official WeCom long-connection documentation instead, and the local copy stays read-only.

## Acceptance criteria

- M0–M5 land per the work orders, with the runtime dependency graph of every shipped yootun package free of `@xmanrui/dsh-im`.
- Business plugins (`dsh-im-router`, `dsh-im-output-card`, `dsh-im-bots`, `dsh-client-ui-im`) keep the platform-neutral red line green; all `wecom`/`lark`/`feishu` knowledge lives in the adapter packages, configuration values, or test fixtures.
- The upgrade checklist (IM appendix of `yootun/docs/upstream-sync.md`) and the official-adapter switch manual stay current with each upstream sync, and the switch rehearsal test passes with a placeholder official adapter via `remapChatKeys`.

## Risks

- Upstream keeps `@deepseek-ai/dsh-im` experimental and changes its surface: capability probing degrades loudly (missing `im` refuses plugin load, missing `outputs` disables renderers), and the facade is the only package that needs the migration edit.
- An official WeCom adapter arrives with different chat-id conventions: migration is bounded by the switch manual (adapter-row swap, source-bot edits, `remapChatKeys`); old message references degrade to ordinary sends, history is not lost.
- Vendored IM packages tighten contracts: adapter conformance and goldens fail at the adapter package instead of the business plugins, which only see the facade.
