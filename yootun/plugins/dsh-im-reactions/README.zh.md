---
description: "yootun IM 工作表情回应插件：托管轮次在触发消息上以平台表情回应表达处理中 / 已完成 / 出错；平台无表情能力时静默缺席。"
kind: "package-reference"
---

# @yootun/dsh-im-reactions

[English](README.md) | 中文

## 概述

`dsh-im-reactions` 监听 `im/activity`，在每个托管轮次的触发消息上用平台工作表情回应：轮次开始加 running 表情；结束撤掉 running，成功加 done、出错加 error——cancelled 只撤不加。表情 key 来自 `@yootun/dsh-im-kit` 的 `WORKING_REACTIONS` 表，按适配器的 `bot.platform` 查表；平台身份住在门面库，不进本插件。

没有表情能力的 bot 什么都不发生：插件对触发消息所在 bot 探测 `createReaction` / `deleteReaction`（两个方法都要有——只会加不会删的适配器会把 running 残留留在消息上），平台不在表内同样零动作。企微智能机器人没有表情 API，插件在该平台是空操作。所有表情调用 fire-and-forget：失败只记一条服务端 warn（同一轮次至多一条）并丢弃该次调用——绝不抛进事件发射方，绝不阻塞或改变轮次。

## 当前阶段

落地于飞书 + 企微接入真机联调修复轮 3（2026-12-01），由 `tests/reactions.test.ts` 覆盖（真实 Satori 宿主、带表情能力的假平台、经真实事件总线发 activity），另有 `@yootun/dsh-bundle-yootun` 组合测试三例（真实 Loader 全链路：触发消息上 THINKING → DONE、脚本化模型失败的 ERROR、无方法 bot 的零调用）。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否发布工作表情回应；`false` 时不订阅任何 `im/activity` 监听。 |

## 行为

| 输入 | 插件行为 |
|---|---|
| 轮次 `start` 且有触发消息 | 从 satori bot 表解析 bot（`trigger.chat.bot`），探测两个表情方法与平台表情表，加 running 表情。解析结果（bot、目标、表情集）由 end 复用。 |
| 轮次 `end`，终局 `done` / `error` | 撤掉 running 表情（飞书对不存在的回应撤除是 no-op），再加 done 或 error 表情。`cancelled` 只撤不加。 |
| 轮次毫秒内开始并结束 | 同一（触发消息，轮次）的调用串在一条链上：撤除永远不会跑在添加之前，running 不会残留在消息上。 |
| bot 缺任一表情方法，或平台不在表内 | 该轮次零动作——无调用、无日志。 |
| 表情调用失败（如飞书应用未开通 `im:message.reactions:write_only` 权限） | 该轮次记一条服务端 warn，丢弃该次调用，链继续；轮次本身不受影响。 |

飞书需开通「添加 / 删除表情回复」权限（`im:message.reactions:write_only`，已在扫码建应用的 scope 清单内）；手动绑定的应用由运营者在开放平台控制台自行开通。

## 命令

```
pnpm --filter @yootun/dsh-im-reactions build
pnpm --filter @yootun/dsh-im-reactions test
```

## 所属工单

Tracked by the [Feishu + WeCom integration work orders](../../docs/1130/features/im-feishu-wecom-work-orders.md).
