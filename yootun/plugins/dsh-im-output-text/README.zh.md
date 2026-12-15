---
description: "纯文本 IM 输出渲染器（id yootun-text）：托管会话每个轮次一条终态文本消息，供没有交互卡片的平台；按平台由适配器目录的 output 字段选用。"
kind: "package-reference"
---

# @yootun/dsh-im-output-text

[English](README.md) | 中文

## 概述

本包是 yootun IM 输出缝的纯文本渲染器槽位（id `yootun-text`）：按平台的选用是数据——适配器目录的 `output` 字段为需要的平台点名本渲染器，卡片渲染器继续服务其余平台。设计（设计规格 7.2）把托管会话的每个轮次渲染为一条在轮次终态发送的纯文本消息——不刷中间态，原因是微信的主动消息有服务端条数额度（设计规格 4.7）。`done` 发送文本段按序空行拼接的结果（拼接后空白则不发送——模型只调了工具）；`error` 追加固定出错行（`［处理出错］` 加错误文本，无错误文本时为 `未知错误`）；`cancelled` 追加固定停止行（`［已停止］`），已生成文本为空不发送。`showTools: true` 时追加一行去重、按首次出现排序的工具清单。发送走 `io.send`（经 core，平台文本模式对超长正文分段）；发送失败直接抛给宿主输出登记处——不吞错、不重试。注册经 `imKit.registerOutput` 挂在 effect 上，随插件释放渲染器 id。

## Config

| 字段 | 默认 | 含义 |
|---|---|---|
| `locale` | `zh` | 终稿状态后缀（出错 / 已停止）与工具清单行的文案语言。 |
| `showTools` | `false` | 终稿在正文后附一行去重的工具清单。 |

## 命令

```sh
pnpm --filter @yootun/dsh-im-output-text build   # tsc-compat -p tsconfig.json && tsdown
pnpm --filter @yootun/dsh-im-output-text test    # node --test tests/*.test.ts
```

## 所属工单

微信 ClawBot 特性（实施单 `docs/1205/features/im-weixin.md`，设计规格 `docs/1205/features/im-weixin-design.md`）；渲染器随工单 M3 交付。
