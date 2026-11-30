---
description: "yootun IM 机器人注册表：bots.json 文件、凭据-only 的 secret、适配器动态挂载、路由消费的规则提供者与三条同源状态/绑定路由，供运维机器人的部署者与扩展注册表的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-im-bots

[English](README.md) | 中文

## 概述

`dsh-im-bots` 持有部署的机器人注册表：把每个绑定的 bot 存进 `$DSH_HOME/yootun/im/bots.json`（只存凭据引用——secret 绝不进文件），secret 经 `ctx.credentials` 解析，对每个启用 bot 从 `src/catalog.ts` 目录表动态挂载对应适配器（禁用、删除、重载时销毁旧挂载），为每个启用 bot 派生一条路由规则交给 `yootunImRules` 提供者（`@yootun/dsh-im-router` 在每条消息上消费），并承载三条同源路由：目录投影、逐 bot 连接状态与绑定写入。被踢下线（displaced）与鉴权失败（fatal）落盘 `$DSH_HOME/yootun/im/state.json`，告警跨重启保留直到 bot 恢复。状态只经内存与状态文件流转——绝不写 session。

## 当前阶段

M3：注册表、凭据编排、动态挂载、规则提供者与状态/绑定路由全部实现，由 `tests/registry.test.ts` 与 `tests/bots.test.ts` 覆盖（真实 agent 栈 + 假平台上的企微适配器 + 假 credentials 服务）。

## 注册表文件

`$DSH_HOME/yootun/im/bots.json`，按目录写队列原子写（`schemaVersion` 不符或文件损坏让插件加载失败）：

```json
{
  "schemaVersion": 1,
  "bots": [
    {
      "id": "bot-<uuid>",
      "platform": "wecom",
      "botId": "aibot_demo",
      "secretRef": "YOOTUN_IM_SECRET_WECOM_<sha256 of the principal, first 12 hex>",
      "label": "Demo",
      "enabled": true,
      "createdAt": "2026-11-30T00:00:00.000Z",
      "composition": { "agentPreset": "standard", "provider": "yootun", "model": "deepseek-v4-flash", "cwd": "$DSH_HOME" }
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `platform` | 适配器目录表（`src/catalog.ts`）的键——该文件是业务插件里唯一出现适配器与平台名的地方。 |
| `appId` / `botId` | 平台主键——飞书带 `appId`，企微带 `botId`（按目录条目的 `fields`）。 |
| `secretRef` | `credentialRef('YOOTUN_IM_SECRET_' + platform.toUpperCase() + '_' + sha256(主键).hex 前 12 位)`。secret 本体只存凭据库。 |
| `composition` | 覆盖可部署默认值 `{ agentPreset: 'standard', provider: 'yootun', model: 'deepseek-v4-flash', cwd: $DSH_HOME }`；每个字段都可覆盖，缺省字段保持默认。 |

`$DSH_HOME/yootun/im/state.json`（同目录、同写队列）按 bot id 落盘告警：

```json
{ "schemaVersion": 1, "bots": { "<bot id>": { "state": "displaced" | "fatal", "reason": "…", "lastErrorAt": "2026-11-30T00:00:00.000Z" } } }
```

bot 进入 displaced / fatal 时写入，离开时移除（恢复、禁用、删除），启动时装载为尚未挂载的启用 bot 的初态。

## 状态与绑定路由

同源路由，随 `webServer` 可用性注册（信任判定与其余 yootun Host 路由同口径：loopback 远端基线、显式 `sec-fetch-site: cross-site` 拒绝、显式 `Origin` 精确匹配、Desktop 剥双头形态放行）。请求体上限 64 KiB。错误 reason 沿用 `dsh-managed-mcp` 状态路由词汇；写路由另加 `500 internal_error`（凭据/注册表/挂载的内部故障）。响应永不携带 secret。

| 路由 | 方法 | 请求 | 响应 |
|---|---|---|---|
| `/api/desktop/yootun/im/status` | GET | 空体 | `{ schemaVersion: 1, platforms: [{ id, fields: [{ key, secret }] }], bots: [{ id, platform, label, enabled, state, reason?, lastErrorAt? }] }`——`platforms` 是目录的 UI 投影；`state ∈ online | connecting | offline | displaced | fatal`。 |
| `/api/desktop/yootun/im/bots` | POST | `{ id?, platform, appId \| botId, secret?, label?, enabled?, composition? }` | 200 `{ status: 'ok', bot: { id } }`；400 `invalid_request`；500 `internal_error` |
| `/api/desktop/yootun/im/bots/delete` | POST | `{ id }` | 200 `{ status: 'ok' }`（id 不存在按幂等成功） |

upsert 语义：带 `id` 按 id 匹配，否则按平台 + 主键（重绑同一应用就地更新）。校验要求平台主键字段为非空字符串，拒绝未知平台，拒绝主键已绑定到其他 id 的请求。secret 创建必填、更新可选（缺省保留已存凭据）。`composition` 只收四个已知键、每键非空字符串；更新缺省保留已存覆写。`label` 缺省取主键值，`enabled` 缺省 `true`。写序：先凭据、注册表提交其次（注册表写失败回滚刚写的凭据——新引用 unset、更新写回旧值），挂载重载最后。主键变更在提交成功后解绑旧引用。删除先解绑凭据（失败保留记录并回 500），再提交注册表移除、卸载并清除告警落盘。

## 规则提供者

插件提供 `yootunImRules`（`{ list(): RouterRule[] }`，`RouterRule` 来自 `@yootun/dsh-im-router`）。每个启用 bot 一条：

```text
id: 'bot:<principal>', sources: ['yootun-all'], chats: [], users: [], scope: 'both',
groupPolicy: 'mention', composition: <registry overrides over the deployable defaults>,
output: 'yootun-card', delivery: 'steer', sessionKey: 'conversation'
```

禁用的 bot 不出规则；清单每条消息现读，绑定变更下一条消息即生效，无需重载。

## 配置

无。配置 schema 有意留空：部署值一律在注册表文件里，不进 cordis.yml。

## 命令

```
pnpm --filter @yootun/dsh-im-bots build
pnpm --filter @yootun/dsh-im-bots test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
