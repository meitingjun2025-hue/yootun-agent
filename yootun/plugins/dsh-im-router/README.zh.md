---
description: "yootun IM 消息路由：按有序准入规则把 im/message 事件投递到托管会话，供决定谁能触达哪个 agent 的部署者与扩展规则的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-im-router

[English](README.md) | 中文

## 概述

`dsh-im-router` 以常规顺序（在 `im-session-commands` 之后）监听 `im/message`，把每条消息路由进其第一条命中规则指定的托管会话：按准入来源（成员 `*` 表示任意已准入来源）、bot id、聊天键、发送者与聊天类型做规则匹配（群聊在 `mention` 策略下需 @到机器人），按聊天的 `conversation:` 会话键或每消息的 `oneshot:` 键与配置的投递方式进入会话 agent。被投递的消息带 `<im-chat key="…" source="…" type="…" user="…" />` 头供模型阅读，消息自带的媒体随投递进入会话（下载与准入仍由 im 宿主的 media 配置把关）。未命中消息按 `fallback` 处置：`ignore` 短路为 `ignored`，宿主默认 dispatcher（waterfall 最内层）与后置监听器都看不到它；`default-dispatch` 才 `next()` 委托给它们。宿主无法解析规则的 composition 时，路由器向聊天回复一条可读的失败说明并重新抛出，消息在 intake 保持待处理。产品默认不带规则，未配置前不接纳任何消息。

候选规则每条消息现读：`yootunImRules` 提供者（`{ list(): RouterRule[] }`，由 `@yootun/dsh-im-bots` 按注册表每个启用 bot 派生一条）在服务时排在静态 `rules` 之前，注册表变更下一条消息即生效、无需重载；提供者缺席时只看静态规则。

规则命中并 `ensureConversation` 之后、投递之前，路由器按结构化最小面询问可选的 `yootunImPresetPolicy` 投递前钩子。钩子裁决为 `collect` 时以 `inject` 静默投递，并在投递成功后调用 `intakeCollected` 登记回调；裁决为 `deliver` 时按规则配置投递。钩子缺席时行为与以前完全一致。钩子抛错按 composition 无法解析处理：路由器回复一条可读失败说明并重新抛出，消息在 intake 保持待处理。

## 当前阶段

M1（路由）与 M3（`yootunImRules` 提供者接入点）：路由行为由 `tests/router.test.ts` 在真实 `@deepseek-ai/dsh-im` 宿主与假平台上覆盖，含提供者在服、缺席与变更三例。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `fallback` | `ignore` | 未命中消息的处置：`ignore` 结算为 `{ kind: 'ignored', reason: 'yootun-im-router: no rule matched' }`——本路由之后什么都看不到；`default-dispatch` 以 `next()` 委托给宿主默认 dispatcher 与路由之后的监听器。 |
| `locale` | `zh` | 路由失败回复文案的语言（`zh`、`en`）。 |
| `approval` | `never` | 钉到 im 宿主每个托管会话上的审批策略（见下方「托管会话审批策略」）。产品 patch 在审批卡桥接（`@yootun/dsh-im-approval`）挂载时把本行覆盖为 `ask`；两行必须同插同撤。 |
| `rules` | `[]` | 有序路由规则；第一条命中即路由。 |
| `rules[].id` | 必填 | 规则 id；重复 id 在加载期拒绝。 |
| `rules[].sources` | 必填 | 规则适用的准入来源 id；成员 `*` 表示任意已准入来源（准入本身仍由 im 宿主的 sources 规则把关）；空清单在加载期拒绝。 |
| `rules[].bots` | `[]` | 规则适用的 bot id——挂载适配器注册的 `<方案>:<主键>` id（飞书 `lark:<appId>`、企微 `wecom:<botId>`）；空表示任意 bot。完整 id 或平台主键（末个冒号后的远端 id）一致即命中，替换适配器（同主键、不同 id 方案）零改动迁移。条目写带方案的完整 id；两个平台主键同名时顺序首条规则对两者胜出（composition 串用，聊天不串——聊天键含完整 bot id）。 |
| `rules[].chats` | `[]` | 规则适用的聊天键（`bot\|chat.id`）；空表示任意聊天。 |
| `rules[].users` | `[]` | 规则适用的发送者 id；空表示任意发送者。 |
| `rules[].scope` | `both` | 规则接纳的聊天类型（`p2p`、`group`、`both`）。 |
| `rules[].groupPolicy` | `mention` | 群聊准入：@机器人才触发，或每条消息都触发。 |
| `rules[].composition.agentPreset` | 必填 | 托管会话的 agent preset。 |
| `rules[].composition.provider` | 必填 | 模型提供方。 |
| `rules[].composition.model` | 必填 | 模型 id。 |
| `rules[].composition.cwd` | 必填 | 托管会话的绝对工作目录。 |
| `rules[].output` | `yootun-card` | 会话的输出渲染器 id。 |
| `rules[].approval` | `inherit` | 本规则创建的托管会话的规则级审批策略（`inherit`、`ask`、`never`；见下方「托管会话审批策略」）。缺省值必须是 `inherit`：schemastery 会把缺省填成具体值，只有显式成员才能区分「未声明」与「显式 never」。 |
| `rules[].delivery` | `steer` | 被路由消息进入会话 agent 的方式（`steer`、`followup`、`inject`）。 |
| `rules[].sessionKey` | `conversation` | 每聊天一个会话（`conversation:<chatKey>`），或每消息一次性会话（`oneshot:<messageKey>`，首次空闲后销毁）。 |

## 行为

| 输入 | 路由器的动作 |
|---|---|
| 无规则命中（来源、bot、聊天、发送者、聊天类型或群聊 @） | `fallback: ignore`（默认）时结算为 `{ kind: 'ignored', reason: 'yootun-im-router: no rule matched' }`——宿主默认 dispatcher 与路由之后的监听器都看不到；`default-dispatch` 时以 `next()` 把决定权委托给它们。 |
| 规则命中 | 以规则的 composition、默认 `chat`、记录来源写权限的 `meta.yootunWritable`、`output`、按 `sessionKey` 的 `ephemeral` 与 `meta.ruleId` 执行 `ensureConversation`；再由可选投递前钩子选择 `inject` 收集或保留配置方式，以选定方式、`<im-chat>` 头与 `media: true` 执行 `deliver`；结果为 `{ kind: 'handled', by: 'yootun-im-router', sessions: [sessionId] }`。 |
| composition 无法解析（未知 preset、提供方不可用） | 经 `event.reply` 回一条可读失败说明，随后重新抛出——intake 保持消息待处理。 |
| 配置加载 | 拒绝重复规则 id 与 `sources` 为空的规则；schema 拒绝枚举外取值与缺失的 composition 字段。 |

### 托管会话审批策略

在 `agent/created` 上（新建与恢复同样适用），路由把一个审批策略钉到 im 宿主名下的每个会话，会话的 override 已是该策略时不再追加。策略按规则优先：会话记录的 `meta.ruleId` 指回创建它的规则，在与消息路由同一读取顺序的规则集里查找（提供者规则在前、静态规则在后）；显式钉 `ask` / `never` 的规则覆盖全局配置，`inherit`（schema 缺省）、成员缺席、`meta.ruleId` 缺失与规则已不存在（已删除规则的旧会话记录）都沿用全局 `approval` 配置值。会话日志里陈旧的策略（早期部署或旧规则集写入的值）在 resume 时被覆盖，桥接挂载或修改规则的钉定值后无需重建会话。追加落在官方 `permission-presets` 的初始钉之后——后者在同一事件上以 `{ prepend: true }` 注册——因此路由的 override 是最后一个 `approval/policy` 事件，即生效策略。默认 `never` 对需审批的工具调用确定性拒绝：IM 聊天里没有审批人，没有应答者时 `ask` 下这类调用会把轮次一直挂在占位卡上，直到 `/stop` 或进程重启。产品 patch 把 `ask` 与审批卡桥接（`@yootun/dsh-im-approval`）成对使用，由桥接在聊天里应答托管会话的请求；撤除桥接时必须改回 `never`。托管会话之外的 agent、没有桥接的 `approval: ask` 与没有 approval 服务的宿主零动作。

## 命令

```
pnpm --filter @yootun/dsh-im-router build
pnpm --filter @yootun/dsh-im-router test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪；规则级审批策略随[微信 ClawBot 阶段工单](../../docs/1205/features/im-weixin-work-orders.md)的 M0 落地（缺省 `inherit`、显式 `ask` / `never`）。
