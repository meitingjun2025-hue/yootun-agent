---
description: "纯文本 IM 输出渲染器（id yootun-text）：托管会话每个轮次一条终态文本消息，供没有交互卡片的平台；按平台由适配器目录的 output 字段选用。"
kind: "package-reference"
---

# @yootun/dsh-im-output-text

[English](README.md) | 中文

## 概述

本包是 yootun IM 输出缝的纯文本渲染器槽位（id `yootun-text`）：按平台的选用是数据——适配器目录的 `output` 字段为需要的平台点名本渲染器（`yootun-text`），卡片渲染器继续服务其余平台。设计（设计规格 7.2）把托管会话的每个轮次渲染为一条在轮次终态发送的纯文本消息——不刷中间态，原因是微信的主动消息有服务端条数额度——`done` 发送已生成文本，`error` 与 `cancelled` 加固定状态行。本阶段只挂载插件身份与 `Config` schema；渲染器本体是后续工单的内容（见「当前阶段」）。

## 当前阶段

工单 M0（脚手架）：插件身份（`yootun-im-output-text`，inject `im`）与 `Config` schema（`locale`、`showTools`）已定。渲染器本体（`begin` 的 `ImTurnOutput`、终态发送与工具清单）经 `imKit.registerOutput` 随工单 M3 落地（设计规格 §7.2）。

## 命令

```sh
pnpm --filter @yootun/dsh-im-output-text build   # tsc -p tsconfig.json && tsdown
pnpm --filter @yootun/dsh-im-output-text test    # node --test tests/*.test.ts
```

## 所属工单

微信 ClawBot 特性（实施单 `docs/1205/features/im-weixin.md`，设计规格 `docs/1205/features/im-weixin-design.md`）。本阶段是 M0；渲染器在 M3 交付。
