---
description: "The yootun IM bot registry: the bots.json file, credential-only secrets, dynamic adapter mounts, the rule provider the router consumes, and the three same-origin status and binding routes, for deployers operating bots and maintainers extending the registry."
kind: "package-reference"
---

# @yootun/dsh-im-bots

English | [中文](README.zh.md)

## Summary

`dsh-im-bots` owns the bot registry of a deployment: it stores each bound bot in `$DSH_HOME/yootun/im/bots.json` (credential references only — a secret never enters the file), resolves secrets through `ctx.credentials`, dynamically mounts the matching adapter from `src/catalog.ts` for every enabled bot (tearing the previous mount down on disable, delete or reload), derives one routing rule per enabled bot for the `yootunImRules` provider that `@yootun/dsh-im-router` consumes per message, exposes the same upsert / delete implementation in process as the `yootunImBots` service (the QR setup of `@yootun/dsh-im-feishu-setup` persists through it), and serves three same-origin routes that carry the catalog projection, the per-bot connection state and the binding writes. Each bot's derived working directory is registered as one group of the client sidebar's workspace list, and the hosted sessions of that directory belong to it. Displaced and fatal states latch into `$DSH_HOME/yootun/im/state.json`, so an alarm survives a restart until the bot recovers. Status flows through memory and the state file only — never through session logs.

## Status

## Working directories

`defaultCwd` or `$DSH_HOME/yootun/im/workspace` is the workspace root. A bot's default directory is `<root>/<platform>/<safeDirName(principal)>`; an explicit `composition.cwd` still wins. The registry creates a derived directory after startup migration and before the first mounts, after each upsert commits, and before each mount; it does not create explicit overrides or a deployment-provided root. Startup migration removes the record's exact legacy `composition.cwd` override, writes the registry back, and only then moves the legacy directory to the derived path. A missing source directory is skipped; an existing target directory is not moved and logs a warning; write-back or move failures log errors and startup continues without affecting other records. An upsert precheck rejects a same-platform record whose principal has the same safe directory name as this request (`400 invalid_request`) before credentials or the registry are written and asks the user to set a custom working directory for one of the bots; updating a record's own principal does not collide with itself.

## Sidebar groups

Each bot's derived working directory is registered as a workspace, i.e. one group of the client sidebar's workspace list, titled "<platform name> · <bot label>" with the platform name taken from the catalog entry's `groupLabel` in `src/catalog.ts` (飞书 / 微信 / 企业微信). Once the workspace registry and the session persistence are active, registration runs once for every record at startup and once more for the upserted record after each upsert commits; it runs on the serial chain the groups share and never delays a bot's mount. A directory that is already registered keeps its workspace, title and position, and a newly registered workspace is appended to the end of the workspace list — except a group the official registry created under the directory's own name on its first initialization, which takes this bot's title and moves to the end. After registration, stored sessions whose working directory is that directory are attached to the group; a hosted session is attached to the group owning its working directory when it is created or resumed, after the group's registration when that registration is still pending. A record with an explicit `composition.cwd` gets no group. Disabling or renaming a bot keeps its group. Unbinding archives only verified conversations for that binding. Binding again starts a new conversation. Only a dedicated group with a matching creation record and no unrelated sessions is removed. Directories and files stay intact. The registry stores ownership and unfinished cleanup in `bots.json` for retry on startup and before rebinding. Nothing is registered without the workspace registry or the session persistence; a failing registration or attach logs one warning and blocks neither the bot's mount nor a turn. Only a unique default-environment main directory can identify a group. A recorded workspace ID must also match. Grouping leaves sessions already owned by another workspace in place; unbinding preserves shared and multi-directory workspaces.

## Binding aggregation

After a successful upsert commits and its mount reload finishes, the registry reports one bind to the Workbench connector; after a successful removal unmounts the adapter, it reports one unbind. Reports run in the background, outside the write serial chain, and never delay or change the binding response. The request carries the anonymous installation id, platform, application id (`principalOf`), display label, first-bound time and enabled flag; a bind also carries an endpoint when present. It never carries secrets, credential references, working directories, binding-user platform ids or model overrides. A missing connector is skipped with a warning. A failed call is logged once with its stable code and is not retried or compensated; a server that has not deployed the new tools therefore logs `workbench_tool_unavailable`. In-flight reports are aborted and awaited during plugin disposal, and disposal prevents new reports.

Milestone M3, extended by the DSH default-model follow-up and the 2026-12-01 settings-page work: the registry, credential orchestration, dynamic mounts, the rule provider (now following the `agentDefaultModel` selection for records without a `model` override), the status/binding routes (now carrying `revision`, `workspaceDir` and the per-bot `composition` overrides) are implemented and covered by `tests/registry.test.ts` and `tests/bots.test.ts` (a real agent stack with the WeCom adapter on a fake platform and a fake credential store).

## Registry file

`$DSH_HOME/yootun/im/bots.json`, written atomically under a per-directory write queue (`schemaVersion` mismatch or a corrupt file fails the plugin load):

```json
{
  "schemaVersion": 1,
  "bots": [
    {
      "id": "bot-<uuid>",
      "platform": "weixin",
      "botId": "ilink_bot_demo",
      "secretRef": "YOOTUN_IM_SECRET_WEIXIN_<主键 sha256 前 12 位 hex>",
      "label": "Demo",
      "enabled": true,
      "createdAt": "2026-11-30T00:00:00.000Z",
      "composition": { "agentPreset": "standard", "provider": "yootun", "model": "glm-5.3-flash", "cwd": "$DSH_HOME/yootun/im/workspace" },
      "endpoint": "https://ilinkai.weixin.qq.com/",
      "ownerId": "user_u1"
    }
  ]
}
```

| Field | Notes |
|---|---|
| `platform` | A key of the adapter catalog (`src/catalog.ts`), the only file that names adapters and platforms. |
| `appId` / `botId` | The platform principal — Feishu carries `appId`, WeCom and Weixin carry `botId` (per the catalog entry's `fields`). |
| `secretRef` | `credentialRef('YOOTUN_IM_SECRET_' + platform.toUpperCase() + '_' + sha256(principal).hex.slice(0, 12))`. The secret itself lives only in the credential store. |
| `composition` | Overrides merged over the deployable defaults from the plugin config (see Configuration); every field may be overridden, absent fields keep the configured default — and a record without a `model` override reads its model from the DSH default-model selection (see Rule provider). |
| `endpoint` | Optional; the https endpoint the platform returned at binding time (only some platforms have one — WeChat's scan response carries a `baseurl`). Injected into the adapter config by the catalog entry's `config` mapping; absent on update keeps the stored value. |
| `ownerId` | Optional; the binding user's platform id (admission use, WeChat only today). Injected the same way; absent on update keeps the stored value. Either field present must be a non-empty string (`endpoint` ≤ 2048 chars, `ownerId` ≤ 256); a violation corrupts the whole file and fails the plugin load. |

`$DSH_HOME/yootun/im/state.json` (same directory, same write queue) latches alarms per bot id:

```json
{ "schemaVersion": 1, "bots": { "<bot id>": { "state": "displaced" | "fatal", "reason": "…", "lastErrorAt": "2026-11-30T00:00:00.000Z" } } }
```

A latched row is written when a bot enters displaced or fatal, removed when it leaves (recovery, disable, delete) and restored as the boot-time state of an enabled bot that has not mounted yet. Displaced is recognized structurally: the adapter leaves a `PlatformError` carrying the `IM_DISPLACED_ERROR_CODE` marker (`@yootun/dsh-im-kit`) on `bot.error` — today only the WeCom adapter produces it, Feishu has no take-over concept; a fatal `PlatformError` without the marker reads fatal.

## Status and binding routes

Same-origin routes, registered while `webServer` is available (the same trust decision as every yootun Host route: loopback remote baseline, explicit `sec-fetch-site: cross-site` refused, explicit `Origin` exact-matched, the Desktop forwarded no-marker form allowed). Request bodies are capped at 64 KiB. Error reasons follow the `dsh-managed-mcp` status-route vocabulary; write routes add `500 internal_error` for internal (credential/registry/mount) failures. Responses never carry a secret.

| Route | Method | Request | Response |
|---|---|---|---|
| `/api/desktop/yootun/im/status` | GET | Empty body | `{ schemaVersion: 1, revision?, workspaceDir?, platforms: [{ id, fields: [{ key, secret }], setup?, manual }], bots: [{ id, platform, label, principal, enabled, state, defaultCwd?, reason?, lastErrorAt?, composition?, endpoint? }] }` — `platforms` is the catalog's UI projection; `principal` is the binding's platform principal (`appId` / `botId`, falling back to the record id), the settings page builds a repair scan target from it; `state ∈ online | connecting | offline | displaced | fatal`; `revision` is the in-process monotonic count of registry commits (freshness assertions only, never persisted); `workspaceDir` is the workspace root; `defaultCwd` is the row's derived default directory; `composition` is the record's override set verbatim, omitted when the record carries none; `endpoint` is the record's binding-time endpoint verbatim (troubleshooting; `ownerId` is not exposed); `setup` is the catalog entry's QR-setup capability (`{ route, modes, label }`, absent where the platform has none) and `manual` whether the platform offers a manual binding form — the settings page judges the scan-to-bind entry by them. |
| `/api/desktop/yootun/im/bots` | POST | `{ id?, platform, appId \| botId, secret?, label?, enabled?, composition?, endpoint?, ownerId? }` | 200 `{ status: 'ok', bot: { id } }`; 400 `invalid_request`; 500 `internal_error` |
| `/api/desktop/yootun/im/bots/delete` | POST | `{ id }` | 200 `{ status: 'ok' }` (absent id is a no-op success) |

Upsert semantics: the record is matched by `id` when given, otherwise by platform + principal (re-binding the same application updates in place). Validation requires the platform's principal field as a non-empty string, rejects an unknown platform, rejects a principal already bound to another id, and rejects changing a record's principal without a new secret (the commit would leave a `secretRef` that never resolves). The secret is required on create and optional on update (absent keeps the stored credential). `composition` accepts the four known keys, each a non-empty string, and never needs a secret: an update that changes only the composition (a preference save) omits `secret` and keeps the stored credential; the body replaces the stored set wholesale, so `{}` clears every override, and a preference save must ride the row's current `label` and `enabled` (their absences default to the principal value and `true`). `endpoint` must be a parseable `https:` URL within 2048 chars and `ownerId` a non-empty string within 256; on update, a body that omits either keeps the stored value (a preference save never needs to carry them back, and never clears them), while a create writes what the body carries. `label` defaults to the principal value and `enabled` to `true`. The precheck, the credential writes, the registry commit and the replaced-reference unset hold one write serial chain — concurrent upserts of one principal cannot both pass the precheck or overwrite each other's credential — and a duplicate-principal invariant inside the registry draft rejects anything that reaches the commit past the precheck. The write order is credentials first, registry commit second (a registry failure rolls the just-written credential back — unset for a new reference, the previous value restored for an update), the mount reload last, after the chain is released. A changed principal unsets the previous reference after the commit. Internal failures of an upsert or delete are logged with the bot id, platform and principal; credential-service errors are logged by error name only, never with the error text. Delete unsets the credential first (a failure keeps the record and answers 500), then commits the registry removal, unmounts and clears the latched alarm.

## In-process service

Alongside the routes the plugin provides `yootunImBots` (`{ upsert(request): Promise<{ id }>, remove(id): Promise<void>, workspaceDir(): string, list(): readonly { platform, secretRef }[] }`, declared on the cordis `Context` as an optional member). It is the same implementation the upsert / delete route actions drive — one write order, credential rollback and mount reload, no copy — so in-process consumers get the raw validation and internal errors the routes would converge to HTTP codes. `workspaceDir()` answers the workspace root (`defaultCwd` or the IM workspace directory); per-bot defaults derive below it and the registry owns their creation; `list()` answers the registry's current records as their platform id and credential reference (never the secret itself), in registry order including disabled bots — the WeChat QR setup assembles its `local_token_list` from it. The request type `UpsertRequest` is re-exported from the package entry.

## Rule provider

The plugin provides `yootunImRules` (`{ list(): RouterRule[] }`, with `RouterRule` from `@yootun/dsh-im-router`). Every enabled bot contributes:

```text
id: 'bot:<principal>', sources: ['*'], bots: ['<catalog bot id>'], chats: [], users: [],
scope / output / approval: <the catalog entry's rule values, table below>,
groupPolicy: 'mention', composition: <registry overrides over the deployable defaults>,
delivery: 'steer', sessionKey: 'conversation'
```

`scope`, `output` and `approval` are data members of the catalog entry (the platform-dependent rule values live there, not in this plugin):

| Platform | `rule.scope` | `rule.output` | `rule.approval` |
|---|---|---|---|
| Feishu (`lark`) | `both` | `yootun-card` | `inherit` (the router's global `approval` config applies) |
| WeCom (`wecom`) | `both` | `yootun-card` | `inherit` |
| WeChat (`weixin`) | `p2p` (no group chats this release) | `yootun-text` | `never` (the chat has no button card to answer an approval request, so `ask` would park the turn) |

The rule matches by bot, not by an admission source id: `sources: ['*']` means any admitted source (admission itself stays with the im host's `sources` rules), and `bots` carries the platform bot id the catalog entry derives from the principal — `lark:<appId>` for Feishu (the id adapter-lark registers), `wecom:<botId>` for WeCom (`wecomKeyScheme.bot`). The router compares the full id or the platform principal (the segment after the last `:`), so replacing an adapter with one that renames the id scheme around the same principal keeps routing without a registry or rule change. A record whose platform is missing from the catalog contributes no rule: its mount fails as fatal anyway, and an empty `bots` list would let that dead rule capture other bots' messages. On its first read the provider also probes the im host's admission sources once and logs a warning when no source named `yootun-all` exists — profiles that renamed that source silently dropped every message under the old source-id matching; rules no longer depend on the source id, and the warning asks the operator to check that the `im` row's sources admit the bot.

The composition is resolved per message: the record's overrides merge over the deployable defaults, and when the record carries no `model` override the `provider` / `model` defaults come from the `agentDefaultModel` service (`ctx.get('agentDefaultModel')?.currentSelection()`) instead of the config — a record that overrides `model` keeps the config provider default for its absent `provider`, and a deployment without the service falls back to the config values. The list is read per message, so a binding change reaches the next message without a reload.

A hosted session's composition is fixed at its creation: the router resolves the rule per message but `sessions.ensure` is idempotent, so a composition or preference change takes effect for sessions created afterwards — an existing conversation keeps the composition it was created with (its chat keeps the session until `/new` resets it).

## Configuration

The config carries the deployable composition defaults a record's overrides merge over:

| Field | Default | Description |
|---|---|---|
| `defaultAgentPreset` | `standard` | Default agent preset of a hosted session composition. |
| `defaultProvider` | `yootun` | Default model provider route; since the DSH default-model follow-up this is the fallback for records without a `model` override when the `agentDefaultModel` service is absent, and for records that override `model` without `provider`. |
| `defaultModel` | `deepseek-v4-flash` | Default model id; same fallback role as `defaultProvider` — a record without a `model` override reads the model from the `agentDefaultModel` service when it is mounted. |
| `defaultCwd` | unset | Workspace root below which per-bot working directories derive. Unset, it resolves per call to `$DSH_HOME/yootun/im/workspace`, whose root the plugin creates at load (mode 0700); set, the deployment owns the root — a missing one fails the hosted session's creation and the routing failure reply carries the reason. |
| `denyTools` | `[ask_user_question]` | Global tools withdrawn from every hosted session (the composition's `restrict.deny`): a chat has no answerer for user questions, so `ask_user_question` parks the turn on the placeholder card until `/stop`; empty keeps every tool of the preset. Registry overrides cannot change this field. |

Registry overrides win over every default. Each catalog entry also maps the binding's principal to the platform bot id its adapter registers under (`botId`, the routing rule's `bots` value), and carries the sidebar group name (`groupLabel`) and the env name each patch's static adapter row reads its principal from (`DSH_FEISHU_APP_ID`, `DSH_WECOM_BOT_ID`); at load, a static row and a registry binding addressing the same principal produce a warning — the two connections would kick each other offline.

## Commands

```
pnpm --filter @yootun/dsh-im-bots build
pnpm --filter @yootun/dsh-im-bots test
```

## Work order

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md), the [2026-12-01 settings-page implementation note](../../docs/1201/features/im-settings-ui.md) and the [WeChat ClawBot work orders](../../docs/1205/features/im-weixin-work-orders.md) (the catalog entry's `rule` / `setup` / `manual` members, the WeChat entry, the record's `endpoint` / `ownerId` fields and the service's `workspaceDir()` / `list()`); the sidebar groups are tracked by the [2026-12-13 implementation note](../../docs/1213/features/im-bot-sidebar-groups.md).
