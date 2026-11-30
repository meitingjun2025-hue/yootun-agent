---
description: "yootun IM 输出渲染器（id yootun-card）：托管会话每轮次一张流式卡片，含工具行、终态与失败补发，供调整卡片的部署者与扩展渲染的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-im-output-card

[English](README.md) | 中文

## 概述

`dsh-im-output-card` 经 `imKit.registerOutput` 注册 `yootun-card` 输出渲染器，让每个托管会话轮次以一张流式卡片渲染进 IM 聊天：占位首帧、轮次运行中逐行工具调用（可选）、文本增量，以及 `done` / `cancelled` / `error` 终态，终态卡片更新失败时补发。注册随插件 effect 释放。

## 当前阶段

M0：骨架已定形——插件身份、注入面（`inject = ['im']`）与下方配置 schema。渲染行为随 M1 落地（设计规格 7.2）。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `showTools` | `false` | 轮次运行中逐行追加工具调用。 |
| `showReasoning` | `false` | 卡片中包含推理片段。 |
| `probeIntervalMs` | `120000` | 无增量超过该时长后刷新卡片，让观察者看到进展。 |
| `placeholder` | `正在处理…` | 流式首帧占位文本。 |
| `locale` | `zh` | 卡片文案语言（`zh`、`en`）。 |

## 命令

```
pnpm --filter @yootun/dsh-im-output-card build
pnpm --filter @yootun/dsh-im-output-card test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
