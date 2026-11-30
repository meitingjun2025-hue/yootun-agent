---
description: "yootun 设置页的消息渠道分区：带状态灯的机器人列表、目录驱动的绑定表单与解绑，供运维 IM 机器人的用户与扩展分区的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-client-ui-im

[English](README.md) | 中文

## 概述

`dsh-client-ui-im` 为设置页提供消息渠道分区。node 半为 Loader 提供浏览器半席位（`exports["./client"]`）；浏览器半注册 `settings.section` 槽位并渲染：带状态灯的机器人列表（绿在线 / 黄连接中 / 红离线，displaced 与 fatal 有专属文案并附服务端原因，停用为灰）；绑定表单——平台下拉与字段按状态路由的 `platforms` 投影数据驱动（secret 字段渲染密码框，主键字段标签走 `field.<key>` 词典词条、目录外键回落原始键，各平台指引文案按平台 id 从词典取词）；每行一个解绑按钮。页面可见时每 5 秒轮询状态路由，隐藏即停。全部产品文案走类型化 locale 字典；平台名、各平台指引与字段标签只存在于 `src/client/locales.ts`。

## 当前阶段

M3：分区、可见性驱动的状态轮询器与词典已实现，由 `tests/client/section.test.tsx`（jsdom）覆盖。

## 配置

无。配置 schema 有意留空：部署值在 `@yootun/dsh-im-bots` 的注册表里，分区从状态路由（`GET /api/desktop/yootun/im/status`）读取目录与机器人状态，并驱动 `POST /api/desktop/yootun/im/bots` 与 `POST /api/desktop/yootun/im/bots/delete`。

## 命令

```
pnpm --filter @yootun/dsh-client-ui-im build
pnpm --filter @yootun/dsh-client-ui-im test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
