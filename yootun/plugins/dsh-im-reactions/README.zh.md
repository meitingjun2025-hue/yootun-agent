---
description: "yootun IM 轮次进度指示插件：托管轮次在触发消息上以平台表情回应表达处理中 / 已完成 / 出错，并为具备输入状态能力的 bot 发布输入状态；两类能力皆缺席的平台静默缺席。"
kind: "package-reference"
---

# @yootun/dsh-im-reactions

[English](README.md) | 中文

## 概述

`dsh-im-reactions` 监听 `im/activity`，在每个托管轮次的触发消息上发布两类进度标记。表情回应面按平台工作表情回应：轮次开始加 running 表情；结束撤掉 running，成功加 done、出错加 error——cancelled 只撤不加。输入状态面在轮次开始开启输入指示、结束停止，面向具备 `startTyping` / `stopTyping` 能力的 bot（微信适配器；飞书只有表情一对，企微智能机器人两者皆无）。表情 key 来自 `@yootun/dsh-im-kit` 的 `WORKING_REACTIONS` 表，按适配器的 `bot.platform` 查表；平台身份住在门面库，不进本插件。

两类能力探测互相独立。表情回应要求 `createReaction` / `deleteReaction` 成对且平台在表情表内（只会加不会删的适配器会把 running 残留留在消息上）；输入状态要求 `startTyping` / `stopTyping` 成对（只会开始不会停止的适配器会留下停不下来的输入态）。所有调用经同一（触发消息，轮次）一条串行链 fire-and-forget：失败只记一条服务端 warn（同一轮次至多一条）并丢弃该次调用——绝不抛进事件发射方，绝不阻塞或改变轮次。

## 当前阶段

表情回应面落地于飞书 + 企微接入真机联调修复轮 3（2026-12-01）；输入状态面随微信 ClawBot 工单 M3 交付（2026-12-06）。由 `tests/reactions.test.ts` 覆盖（真实 Satori 宿主、带表情能力的假平台与只有输入状态能力的假平台、经真实事件总线发 activity），另有 `@yootun/dsh-bundle-yootun` 组合测试（真实 Loader 全链路）。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否发布轮次进度指示；`false` 时不订阅任何 `im/activity` 监听。 |
| `typing` | `true` | 是否为具备输入状态能力的 bot 发布输入状态；`false` 不影响表情。 |

## 行为

| 输入 | 插件行为 |
|---|---|
| 轮次 `start` 且有触发消息 | 从 satori bot 表解析 bot（`trigger.chat.bot`），独立探测两类能力，加 running 表情并开启输入状态。解析结果（bot、目标、表情集）由 end 复用。 |
| 轮次 `end`，终局 `done` / `error` | 撤掉 running 表情（飞书对不存在的回应撤除是 no-op），再加 done 或 error 表情，并停止输入状态。`cancelled` 只撤表情。 |
| 轮次毫秒内开始并结束 | 同一（触发消息，轮次）的调用串在一条链上：撤除永远不会跑在添加之前，running 不会残留在消息上，输入状态不会活过轮次。 |
| bot 缺任一表情方法，或平台不在表内 | 该轮次表情面零动作。 |
| bot 缺输入状态方法对 | 该轮次输入状态面零动作。 |
| `typing: false` | 输入状态面关闭；表情面不受影响。 |
| 表情调用失败（如飞书应用未开通 `im:message.reactions:write_only` 权限） | 该轮次记一条服务端 warn，丢弃该次调用，链继续；轮次本身不受影响。 |

飞书需开通「添加 / 删除表情回复」权限（`im:message.reactions:write_only`，已在扫码建应用的 scope 清单内）；手动绑定的应用由运营者在开放平台控制台自行开通。

## 命令

```
pnpm --filter @yootun/dsh-im-reactions build
pnpm --filter @yootun/dsh-im-reactions test
```

## 所属工单

表情回应面由[飞书 + 企微接入工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪；输入状态面由微信 ClawBot 工单（实施单 `docs/1205/features/im-weixin.md`，工单 M3）跟踪。
