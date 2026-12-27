---
description: "yootun IM 机器人注册表：bots.json 文件、凭据-only 的 secret、适配器动态挂载、路由消费的规则提供者与三条同源状态/绑定路由，供运维机器人的部署者与扩展注册表的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-im-bots

[English](README.md) | 中文

## 概述

`dsh-im-bots` 持有部署的机器人注册表：把每个绑定的 bot 存进 `$DSH_HOME/yootun/im/bots.json`（只存凭据引用——secret 绝不进文件），secret 经 `ctx.credentials` 解析，对每个启用 bot 从 `src/catalog.ts` 目录表动态挂载对应适配器（禁用、删除、重载时销毁旧挂载），为每个启用 bot 派生一条路由规则交给 `yootunImRules` 提供者（`@yootun/dsh-im-router` 在每条消息上消费），把 upsert / delete 的同一实现以进程内服务 `yootunImBots` 暴露（扫码建应用的落盘经它复用），并承载三条同源路由：目录投影、逐 bot 连接状态与绑定写入。每个机器人的派生工作目录登记为客户端侧栏的一个分组，该目录下的托管会话归入其中。被踢下线（displaced）与鉴权失败（fatal）落盘 `$DSH_HOME/yootun/im/state.json`，告警跨重启保留直到 bot 恢复。状态只经内存与状态文件流转——绝不写 session。

## 当前阶段

## 工作目录

`defaultCwd` 或 `$DSH_HOME/yootun/im/workspace` 是工作区根。机器人默认目录为 `<根>/<平台>/<主键安全化>`；显式 `composition.cwd` 仍然优先。注册表在启动迁移后、首次挂载前，upsert 提交后，以及每次挂载前创建派生目录；不创建显式覆写目录，也不创建部署自带的根目录。启动迁移删除该记录的旧 `composition.cwd` 键并写回注册表；写回成功后，再把旧目录移动到派生路径。源目录不存在则跳过；目标目录已存在时不移动并记 warn；写回或目录移动失败记 error 并继续启动，不影响其他机器人。upsert 预检在写凭据和写注册表之前拒绝同一平台下另一条记录主键安全化后与本次同名的目录名（`400 invalid_request`），提示为其中一台机器人设置自定义工作目录；更新自身主键不会与自身冲突。

## 侧栏分组

每个机器人的派生工作目录登记为一个工作区，即客户端侧栏工作区列表里的一个分组，标题为「<平台名> · <机器人名>」，平台名取自 `src/catalog.ts` 的 `groupLabel`（飞书 / 微信 / 企业微信）。工作区注册表与会话持久化就绪后，启动时对所有记录登记一次，每次 upsert 提交后对该记录再登记一次；登记排在分组共用的串行链上，不占机器人上线的路径。目录已登记时沿用现有工作区，不改标题、不移动位置，新登记的工作区追加到工作区列表末尾；官方注册表首次初始化时按目录名自建的分组例外，它接管为本机器人的标题并移到末尾。登记之后，工作目录落在该目录下的存量会话挂入分组；托管会话创建与恢复时，按会话工作目录找到分组并挂入；分组尚未登记时，入组请求排在登记之后执行。显式配置了 `composition.cwd` 的记录不登记分组。禁用或改名保留分组。显式解绑只归档本次绑定可核实的托管会话，重新绑定从新会话开始。只移除有创建记录、未共享且不含其他会话的派生分组，保留原目录和文件。归属和待完成的解绑记录保存在 `bots.json`，启动和同身份重绑时重试。工作区注册表或会话持久化缺席时不登记；登记或入组失败只记一条 warn，不阻断机器人挂载，也不影响轮次。仅以唯一匹配的默认环境主目录识别分组；已有工作区标识时还须一致。不接管已有其他归属的会话，解绑保留共享分组和多目录工作区。

## 绑定汇总上报

upsert 提交成功且挂载重载完成后，注册表向 Workbench 连接器上报一次 bind；remove 成功并卸载适配器后，上报一次 unbind。上报在写串行链之外的后台执行，不等待、不改变绑定或解绑响应。请求只携带匿名安装 id、平台、应用 id（`principalOf`）、显示名、本地首次绑定时间与启用旗标；bind 在记录有接入点时才携带 endpoint。请求绝不携带密钥、凭据引用、工作目录、绑定人的平台用户 id 或模型覆写。连接器缺席时记一条 warn 并跳过。调用失败只按稳定码记一条 error，不重试、不补报；服务端未部署新版工具时会记录 `workbench_tool_unavailable`。插件卸载会中止在途上报并等待其收敛，同时不再发起新上报。

M3（M4 增补进程内服务与 `principal` 投影；2026-12-01 增补跟随 DSH 默认模型与状态路由增量）：注册表、凭据编排、动态挂载、规则提供者（无 `model` 覆写的记录跟随 `agentDefaultModel` 服务的当前选择）、进程内写面 `yootunImBots` 与状态/绑定路由（现携带 `revision`、`workspaceDir` 与逐 bot `composition` 覆写）全部实现，由 `tests/registry.test.ts` 与 `tests/bots.test.ts` 覆盖（真实 agent 栈 + 假平台上的企微适配器 + 假 credentials 服务）。

## 注册表文件

`$DSH_HOME/yootun/im/bots.json`，按目录写队列原子写（`schemaVersion` 不符或文件损坏让插件加载失败）：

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

| 字段 | 说明 |
|---|---|
| `platform` | 适配器目录表（`src/catalog.ts`）的键——该文件是业务插件里唯一出现适配器与平台名的地方。 |
| `appId` / `botId` | 平台主键——飞书带 `appId`，企微、微信带 `botId`（按目录条目的 `fields`）。 |
| `secretRef` | `credentialRef('YOOTUN_IM_SECRET_' + platform.toUpperCase() + '_' + sha256(主键).hex 前 12 位)`。secret 本体只存凭据库。 |
| `composition` | 覆盖插件配置（见「配置」节）给出的可部署默认值；每个字段都可覆盖，缺省字段保持配置的默认值——无 `model` 覆写的记录其模型读 DSH 默认模型选择（见「规则提供者」节）。 |
| `endpoint` | 可选；平台在绑定时返回的接入点（https URL，仅部分平台有——微信扫码响应的 `baseurl`）。由目录条目的 `config` 映射注入适配器配置；更新缺省保留既有值。 |
| `ownerId` | 可选；绑定人的平台用户 id（准入用，本期仅微信）。注入方式同上；更新缺省保留既有值。任一字段出现必须是非空字符串（`endpoint` ≤ 2048 字符、`ownerId` ≤ 256）；违约即整个文件按损坏处理、插件加载失败。 |

`$DSH_HOME/yootun/im/state.json`（同目录、同写队列）按 bot id 落盘告警：

```json
{ "schemaVersion": 1, "bots": { "<bot id>": { "state": "displaced" | "fatal", "reason": "…", "lastErrorAt": "2026-11-30T00:00:00.000Z" } } }
```

bot 进入 displaced / fatal 时写入，离开时移除（恢复、禁用、删除），启动时装载为尚未挂载的启用 bot 的初态。displaced 按结构化标记识别：适配器在 `bot.error` 留下携带 `IM_DISPLACED_ERROR_CODE`（`@yootun/dsh-im-kit`）的 `PlatformError`——当前只有企微适配器会产生，飞书没有被接管概念；不带该标记的 fatal `PlatformError` 读作 fatal。

## 状态与绑定路由

同源路由，随 `webServer` 可用性注册（信任判定与其余 yootun Host 路由同口径：loopback 远端基线、显式 `sec-fetch-site: cross-site` 拒绝、显式 `Origin` 精确匹配、Desktop 剥双头形态放行）。请求体上限 64 KiB。错误 reason 沿用 `dsh-managed-mcp` 状态路由词汇；写路由另加 `500 internal_error`（凭据/注册表/挂载的内部故障）。响应永不携带 secret。

| 路由 | 方法 | 请求 | 响应 |
|---|---|---|---|
| `/api/desktop/yootun/im/status` | GET | 空体 | `{ schemaVersion: 1, revision?, workspaceDir?, platforms: [{ id, fields: [{ key, secret }], setup?, manual }], bots: [{ id, platform, label, principal, enabled, state, defaultCwd?, reason?, lastErrorAt?, composition?, endpoint? }] }`——`platforms` 是目录的 UI 投影；`principal` 是绑定的平台主键（`appId` / `botId`，缺主键的记录回落记录 id），设置页据此构造补权限扫码目标；`state ∈ online | connecting | offline | displaced | fatal`；`revision` 是注册表提交的进程内单调计数（只用于断言新鲜度，不落盘）；`workspaceDir` 是工作区根；`defaultCwd` 是该机器人的派生默认目录；`composition` 是记录覆写的原样回传，无覆写省略；`endpoint` 是记录绑定时间的接入点原样透传（便于排障；`ownerId` 不透传）；`setup` 是目录条目的扫码能力（`{ route, modes, label }`，无扫码流程的平台省略），`manual` 表示平台是否提供手动绑定表单——设置页据它们判定扫码入口。 |
| `/api/desktop/yootun/im/bots` | POST | `{ id?, platform, appId \| botId, secret?, label?, enabled?, composition?, endpoint?, ownerId? }` | 200 `{ status: 'ok', bot: { id } }`；400 `invalid_request`；500 `internal_error` |
| `/api/desktop/yootun/im/bots/delete` | POST | `{ id }` | 200 `{ status: 'ok' }`（id 不存在按幂等成功） |

upsert 语义：带 `id` 按 id 匹配，否则按平台 + 主键（重绑同一应用就地更新）。校验要求平台主键字段为非空字符串，拒绝未知平台，拒绝主键已绑定到其他 id 的请求，拒绝不带新 secret 的换主键更新（提交会落一个永不解析的 `secretRef`）。secret 创建必填、更新可选（缺省保留已存凭据）。`composition` 只收四个已知键、每键非空字符串，且更新不需要 secret：只改组合的更新（常用配置保存）省略 `secret`、保留已存凭据；携带的 `composition` 整体替换已存覆写集——`{}` 清空全部覆写，常用配置保存必须回传该行当前 `label` 与 `enabled`（缺省分别落主键值与 `true`）。`endpoint` 必须是可解析的 `https:` URL 且 ≤ 2048 字符，`ownerId` 必须是非空字符串且 ≤ 256；更新时体缺省任一字段保留既有值（常用配置保存不必回传这两个字段，也不会把它们清空），新建按体写入。`label` 缺省取主键值，`enabled` 缺省 `true`。「预检 → 凭据 → 注册表提交 → 换引用解绑」整段持一条写串行链——同一主键的并发 upsert 不可能都过预检或互相覆盖凭据——注册表草稿内的主键唯一不变量把绕过预检到达提交的写入收敛为显式拒绝。写序：先凭据、注册表提交其次（注册表写失败回滚刚写的凭据——新引用 unset、更新写回旧值），挂载重载最后、在出链之后。主键变更在提交成功后解绑旧引用。upsert / delete 的内部故障记日志（bot id、平台、主键）；凭据服务的错误只记错误名，错误原文不入日志。删除先解绑凭据（失败保留记录并回 500），再提交注册表移除、卸载并清除告警落盘。

## 进程内服务

路由之外插件提供 `yootunImBots`（`{ upsert(request): Promise<{ id }>, remove(id): Promise<void>, workspaceDir(): string, list(): readonly { platform, secretRef }[] }`，经 `declare module` 声明为 cordis `Context` 的可选成员）。它与 upsert / delete 路由 action 是同一实现——同一条写序、凭据回滚与挂载重载，不复制——进程内消费方直接拿到校验与内部错误原文（路由会把它们收敛为 HTTP 错误码）。`workspaceDir()` 返回工作区根（`defaultCwd` 或 IM 工作区目录），机器人默认目录在其下派生并由注册表负责创建；`list()` 返回注册表当前记录的平台 id 与凭据引用（绝不含凭据明文），按注册表顺序、含禁用记录——微信扫码的二维码申请用它组装 `local_token_list`。请求类型 `UpsertRequest` 从包入口再导出。

## 规则提供者

插件提供 `yootunImRules`（`{ list(): RouterRule[] }`，`RouterRule` 来自 `@yootun/dsh-im-router`）。每个启用 bot 一条：

```text
id: 'bot:<principal>', sources: ['*'], bots: ['<catalog bot id>'], chats: [], users: [],
scope / output / approval: <the catalog entry's rule values, table below>,
groupPolicy: 'mention', composition: <registry overrides over the deployable defaults>,
delivery: 'steer', sessionKey: 'conversation'
```

`scope`、`output` 与 `approval` 是目录条目的数据成员（平台相关的规则取值住在目录表，不写在本插件里）：

| 平台 | `rule.scope` | `rule.output` | `rule.approval` |
|---|---|---|---|
| 飞书（`lark`） | `both` | `yootun-card` | `inherit`（沿用路由的全局 `approval` 配置） |
| 企微（`wecom`） | `both` | `yootun-card` | `inherit` |
| 微信（`weixin`） | `p2p`（本期无群聊） | `yootun-text` | `never`（聊天里没有按钮卡应答审批请求，`ask` 会把轮次挂在占位卡） |

规则按 bot 匹配、不依赖准入来源 id：`sources: ['*']` 表示任意已准入来源（准入本身仍由 im 宿主的 sources 规则把关），`bots` 携带目录条目从主键派生的平台 bot id——飞书为 `lark:<appId>`（adapter-lark 注册的 id），企微为 `wecom:<botId>`（`wecomKeyScheme.bot`）。路由按完整 id 或平台主键（末个冒号后的远端 id）比对，替换适配器（同主键、不同 id 方案）零改动迁移。目录缺条目的记录不出规则：其挂载本就以 fatal 收场，空 `bots` 等于任意 bot，会让这条死记录的规则抢走别的 bot 的消息。提供者首次读取时对 im 宿主的准入来源探测一次，没有名为 `yootun-all` 的来源即记一条警告——把该来源改名的 profile 在旧的按来源 id 匹配下会静默丢弃每条消息；现行规则不再依赖来源 id，警告提示运维检查 `yootun-im-bots` 是否在 `im` 宿主就绪后加载并注册了 `yootun-all`。

组合按消息现读解析：记录覆写合并部署默认值，记录无 `model` 覆写时 `provider` / `model` 缺省来自 `agentDefaultModel` 服务（`ctx.get('agentDefaultModel')?.currentSelection()`）而非配置——有 `model` 覆写的记录对其缺失的 `provider` 保留配置缺省，服务缺席的部署回落配置值。清单每条消息现读，绑定变更下一条消息即生效，无需重载。

托管会话的组合在会话创建时固定：路由每条消息现读规则，但 `sessions.ensure` 幂等——组合或常用配置的变更对之后创建的会话生效，既有会话保持创建时的组合（其聊天保持该会话，直到 `/new` 重置）。

## 配置

配置承载记录覆写所合并的可部署组合默认值：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `defaultAgentPreset` | `standard` | 托管会话组合的默认 agent preset。 |
| `defaultProvider` | `yootun` | 默认模型提供方；自跟随 DSH 默认模型起，它是 `agentDefaultModel` 服务缺席时无 `model` 覆写记录的回落值，也是有 `model` 覆写而无 `provider` 覆写记录的 provider 缺省。 |
| `defaultModel` | `deepseek-v4-flash` | 默认模型 id；与 `defaultProvider` 同为回落值——`agentDefaultModel` 服务在场时，无 `model` 覆写的记录从该服务读模型。 |
| `defaultCwd` | 未设置 | 机器人工作区根目录，各机器人默认目录在其下派生。未设置时按调用解析为 `$DSH_HOME/yootun/im/workspace`（插件加载期创建根目录，mode 0700）；设置后根目录由部署自负——缺失时托管会话创建失败，路由失败回复带原因。 |
| `denyTools` | `[ask_user_question]` | 托管会话不可见的全局工具（组合的 `restrict.deny`）：聊天里没有用户问答的应答者，`ask_user_question` 会让轮次卡在占位卡直到 `/stop`；空 = 保留 preset 的全部工具。注册表覆写不能改写本项。 |

注册表覆写优先于所有默认值。目录条目还把绑定的主键映射为其适配器注册的平台 bot id（`botId`，路由规则 `bots` 的取值），并带有侧栏分组名（`groupLabel`）与各 patch 静态适配器行读取主键的 env 名（`DSH_FEISHU_APP_ID`、`DSH_WECOM_BOT_ID`）；加载时静态行与注册表绑定同指一个主键会产生告警——两条连接会互相踢下线。

## 命令

```
pnpm --filter @yootun/dsh-im-bots build
pnpm --filter @yootun/dsh-im-bots test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)、[2026-12-01 设置页实施单](../../docs/1201/features/im-settings-ui.md)与[微信 ClawBot 阶段工单](../../docs/1205/features/im-weixin-work-orders.md)跟踪（目录条目的 `rule` / `setup` / `manual` 成员、微信条目、记录的 `endpoint` / `ownerId` 字段与服务的 `workspaceDir()` / `list()`）；侧栏分组由 [2026-12-13 实施单](../../docs/1213/features/im-bot-sidebar-groups.md)跟踪。
