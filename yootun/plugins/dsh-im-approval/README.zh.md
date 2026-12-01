---
description: "yootun IM 审批卡桥接：需审批的工具调用在聊天里出「批准 / 拒绝」卡片，点按钮即决定，官方应答面行为不变。"
kind: "package-reference"
---

# @yootun/dsh-im-approval

[English](README.md) | 中文

## 概述

`dsh-im-approval` 让 im 宿主托管会话的审批请求在聊天里就地决定。应答面以 `{ prepend: true }` 注册在 `approval/request` 上，先于官方宿主按常规顺序注册的所有应答者（typert 网关、session-controller、ACP 桥）——它们会把托管 agent 的请求挂给 agent 没有的客户端，聊天卡必须先认领请求。对托管会话，桥接在会话的可写主绑定聊天里发一张卡：标题条、工具名、请求方的原因、时限提示，以及共用同一 uuid id 的「批准 / 拒绝」按钮对；请求由点击、时限或撤回收场。im 宿主不托管的会话一律 `next()` 委托，官方面行为不变。

卡片的外部文本（工具名、原因）都是纯 `text` 元素，标题条只携带固定的主题与文案，外部文本不改变卡片结构。平台调用全部 fire-and-forget——失败记一条 warn，绝不把异常抛进审批服务。

## 展示面

| 项 | 取法与回退 |
|---|---|
| 工具名 | 工具注册表描述的首句（截到第一个全角 / 半角括号、冒号、句号或换行，2–30 字即采用）；无描述、首句超长或注册表不可用（未选根、同名多定义）时，回退去掉 `mcp__<server>__` 前缀的短名。按工具名缓存，请求卡与收场卡一致。 |
| 操作人 | 点击事件自带的姓名直用；飞书卡片点击只回传 id，此时按聊天读成员名册找姓名（最多 3 页 / 150 人，按聊天缓存 10 分钟），读不到或查无此人回退平台 id 并各记一条 info。收场先放行工具，后查名改卡——姓名只是展示，不拖延决定。 |
| 配色 | 飞书按钮只能选平台固定类型，按 DSH 设计系统对齐语义：批准 = 蓝色实心（主操作，品牌主色）、拒绝 = 灰色次要（对齐确认弹窗的「取消」）；标题条：请求卡警示橙（待审批），收场卡已批准绿、已拒绝红、取消 / 超时默认灰。 |

## 谁可以批

| `approvers` | 接受谁的点击 |
|---|---|
| `sender`（默认） | 触发当前轮次的消息的发送者：先读 im 宿主保留的投递 trigger，回退到主绑定聊天最近一条存储记录；两者都取不到时，卡片接受聊天内任何人并记一条 warn。 |
| `chat` | 准入聊天内的任何用户；官方来源的 `users` 白名单已经先把关了谁能点。 |

不合格用户的点击被忽略并记一条 warn，卡片继续等待；按钮 id 命不中任何待决请求的点击（陌生 id、迟到的重复点击）被静默忽略。

## 当前阶段

落地于飞书 + 企微接入真机联调修复轮 5（2026-12-01），展示面（工具中文名、操作人姓名、配色）打磨于修复轮 6（2026-12-01），由 `tests/approval.test.ts`、`tests/display-names.test.ts` 与 `tests/smoke.test.ts` 覆盖（真实 `@deepseek-ai/dsh-im` 宿主 + 假平台、真实 `ApprovalService`、点击经真实 core 的 `interaction/button` 路径派发），另有 `@yootun/dsh-bundle-yootun` 组合测试两例（真实 Loader 全链路：探针工具的审批请求发卡、派发的点击放行 / 拒绝工具且轮次继续、审批卡就地落终态）。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否桥接审批卡；`false` 时不注册任何监听（路由的 `approval` 应回 `never`）。 |
| `approvers` | `sender` | 谁可以点按钮：`sender` 只认触发的发送者（见「谁可以批」），`chat` 接受准入聊天内任何用户。 |
| `timeoutMs` | `300000` | 等待点击的时长；最小 10000。超时的请求按 `'rejected'` 收场。 |
| `locale` | `zh` | 审批卡文案语言（`zh`、`en`）。 |

## 行为

| 输入 | 插件行为 |
|---|---|
| 托管会话的审批请求（路由 `approval: 'ask'`） | 在记录的可写主绑定聊天里发卡，返回由点击、时限或撤除解决的承诺。 |
| 批准点击 | 按 `'allowed-once'` 收场；卡片变为「✅ 已批准 · 操作人姓名」且不再含按钮。 |
| 拒绝点击（或任何非 `allow` 的 data） | 按 `'rejected'` 收场；卡片变为「❌ 已拒绝 · 操作人姓名」。 |
| 时限到 | 按 `'rejected'` 收场；卡片变为「已拒绝：超时未批准」。 |
| 请求方撤回（`req.signal` 中止）或插件卸载 | 按 `'cancelled'` 收场；卡片变为「已取消」。 |
| 会话没有可写主绑定，或发卡打开失败 | 按 `'unavailable'` 收场（fail-closed）并记 warn；平台上零操作。 |
| im 宿主不托管的会话的请求 | `next()`——由桥接后面的应答者决定，不发卡。 |

同一请求只收场一次；收场后的重复点击命中不到待决表项，零动作。请求只在路由 `approval: 'ask'` 下到达桥接——`never` 策略在应答链之前短路，所以产品 patch 在同一文件里把 `yootun-im-router` 行覆盖为 `ask`：桥接挂载 ⇒ 路由 `ask`；桥接撤除 ⇒ 路由改回 `never`，否则需审批操作回到挂占位卡的状态。

## 命令

```
pnpm --filter @yootun/dsh-im-approval build
pnpm --filter @yootun/dsh-im-approval test
```

## 所属工单

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
