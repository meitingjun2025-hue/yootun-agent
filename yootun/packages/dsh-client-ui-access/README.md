---
description: "The yootun enterprise access layer: the activation gate and its same-origin routes, the yootun-access settings section, and the startup reconciliation that aligns the user layer's model-route snapshot with the bundle."
kind: "package-reference"
---

# @yootun/dsh-client-ui-access

English | [中文](README.zh.md)

## Summary

The yootun enterprise access layer is a two-half plugin (`yootun-ui-access`): the host half owns the `yootun-access` settings namespace, the same-origin activation routes, and the startup model-route reconciliation; the client half renders the full-screen activation gate and the settings-page section and drives the activation write sequence. The bundle patch mounts this plugin as the `yootun-access` row; the managed gateway route itself lives in the `llm-pi-ai` row of `@yootun/dsh-bundle-yootun` (`providers.yootun`, OpenAI Responses protocol against `api.yootun.top/v1`, key resolved per request from the `MODELS_API_KEY` credential).

## Host responsibilities

- **Settings schema** (`src/index.ts`): the `yootun-access` namespace declares the authorization facts (`setupComplete`, `validationVersion`, `enabledPlugins`, `modelId`), all volatile with defaults; the client half submits them in the activation sequence, and the gate reads them back.
- **Same-origin activation routes** (`src/route.ts`): `POST /api/desktop/dofe/validate` and `POST /api/desktop/dofe/models` probe the TokenHub catalog endpoint (`GET https://api.yootun.top/v1/models`) with the key as the bearer token — one endpoint verifies the key and yields the standard `data[].id` catalog; the expected origin reads at request time, so the browser side has no cross-origin exposure. Failures classify into the coded reasons the client form renders.
- **Startup model-route reconciliation** (`src/provider-route-sync.ts`): after the initial assembly settles, the user layer's copy of the `llm-pi-ai` row is aligned with the bundle layer (see below).

## Startup reconciliation

Saving the model settings page and a successful activation both persist the live provider catalog through the settings `mutate` path, which stores the complete raw config of the `llm-pi-ai` row as a snapshot in the user's own profile patch. A profile-patch row with the same id replaces the bundle row's config wholesale — there is no deep merge. An installation that activated before an upgrade therefore keeps an old snapshot in its user layer (missing `defaultInput`, stale `api`/`baseURL`, and so on), and any bundle-side change to that route never reaches it.

The reconciliation closes that gap at startup, once per boot. It reads the row-level layers from `configEditor.configuration()` and computes the alignment with `planProviderRouteSync`: every provider entry the bundle declares is taken wholesale from the composed bundle value, except that the user layer keeps its own `models` list; fields the bundle does not declare are dropped, and providers the user added themselves (bundle-undeclared) are left untouched. When nothing differs, nothing is written and no Loader reconciliation runs; when a difference exists, the aligned entries are written back through `configEditor.editRow`, which works on inactive rows too and carries the file lock, Loader reconciliation, and rollback. The read runs after `loader.await()` resolves (the assembly is complete, the same pattern the settings service uses for its legacy migration) and never blocks startup; `configEditor` is injected optionally, so a composition without the editor service still starts the plugin, and any failure is one logged error — an unhandled rejection would be fatal under `installFailLoud`.

## Client

The client half (`src/client/`) gates the whole UI behind the activation state (`gate.tsx`), renders the activation form (`form.tsx`) that calls the same-origin routes, and adds the settings-page section. The activation write sequence commits the managed key first, the merged model catalog second, and the authorization facts last, so a partial write can never unlock the gate without a usable key.

## Configuration

The `yootun-access` section is the activation write surface (fields above); there are no deployment-tunable fields. The route declaration (`providers.yootun`, including `defaultInput`) belongs to the bundle patch and is not a config of this plugin.

## Commands

```
pnpm --filter @yootun/dsh-client-ui-access build
pnpm --filter @yootun/dsh-client-ui-access test
```

The node --test suite covers the route failure classification, the gate phases, the activation write sequence, the alignment planner, and one integration case that boots a real profile directory with the real ConfigEditor and patch files (the `llm-pi-ai` row rides a lenient probe stand-in; the real plugin needs the full llm service stack). The vitest suite covers the client components under jsdom.

## Work order

Owned by the startup reconciliation implementation ticket [provider-route-sync.md](../../docs/1206/features/provider-route-sync.md); the layer itself was established by batch 4 of the migration plan (implementation ticket under `docs/1110/`).
