---
description: "yootun IM 输出渲染器（id yootun-card）：托管会话每个轮次一张流式卡片，带工具行、终态与失败补发，供调优卡片的部署者与扩展它的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-im-output-card

[English](README.md) | 中文

## 概述

`dsh-im-output-card` 经 `imKit.registerOutput` 注册 `yootun-card` 输出渲染器，托管会话的每个轮次在 IM 聊天里渲染为一张流式卡片。卡片以配置的占位文本开场，跟随轮次的文本与工具分段，`probeIntervalMs` 内无变化时补一行活性提示，并按轮次终态收尾；终态刷新被拒绝时，以普通消息补发终态卡片。注册挂在插件 effect 上，随插件释放。

助手正文按 GFM 源码经 `markdown` 元素发布，由平台原生渲染（飞书卡片渲染为 card JSON 2.0 的 `markdown` 组件：标题、列表、表格、代码块；企微按自家 markdown 方言）。状态性质的文案——占位、探测行、思考行、已停止与出错行——一律是纯 `text` 元素，网关失败文案里的 markdown 形近记号按字面显示。

## 当前阶段

M1：渲染行为已实现，`tests/renderer.test.ts` 在真实 `@deepseek-ai/dsh-im` 输出注册表与假平台上覆盖：行为用例断言发布的元素树，另有两例走真实飞书 card 管线（挂 im-markdown），钉住「结构化 markdown 组件」与「纯 text 转义」两条路径。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `showTools` | `false` | 轮次运行中逐行追加工具调用。 |
| `showReasoning` | `false` | 卡片中包含推理分段。 |
| `probeIntervalMs` | `120000` | 沉默超过该时长后，把未变化的内容带一行活性提示重发（流式调度器会跳过完全相同的负载）。 |
| `placeholder` | `正在处理…` | 流式首帧占位文本。 |
| `locale` | `zh` | 卡片文案语言（`zh`、`en`）；每句可见文案都在对应语言的字典里。 |

## 行为

| 轮次事件 | 卡片内容 |
|---|---|
| 轮次开始 | 流式打开，首帧为配置的占位文本。 |
| 工具分段（开启 `showTools`） | 一份 `- 名称（状态词）` 列表，每次调用一项，带运行中 / 完成 / 失败状态词。 |
| 文本或推理增量 | 累积的助手文本（GFM，`markdown` 元素）替换占位；开启 `showReasoning` 时推理行是带语言标签的纯文本。 |
| 沉默超过 `probeIntervalMs` | 未变化的内容带 `仍在处理…（n）` / `Still working… (n)` 纯文本行重发。 |
| `done` | 只保留最终助手文本，多段之间空行相接（轮次没有产出文本时回到占位）。 |
| `cancelled` | 在已生成内容之上加一行纯文本"已停止"。 |
| `error` | 在已生成内容之上给出带轮次错误文本的纯文本失败行。 |
| 终态刷新被拒绝 | 终态卡片以普通消息补发。 |

## 命令

```
pnpm --filter @yootun/dsh-im-output-card build
pnpm --filter @yootun/dsh-im-output-card test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
