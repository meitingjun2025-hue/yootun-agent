---
description: "yootun 设置页的消息渠道分区：带状态灯的机器人列表、绑定表单与连接测试，供运维 IM 机器人的用户与扩展分区的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-client-ui-im

[English](README.md) | 中文

## 概述

`dsh-client-ui-im` 为设置页提供消息渠道分区。node 半为 Loader 提供浏览器半席位（`exports["./client"]`）；浏览器半渲染带状态灯的机器人列表（状态来自机器人状态路由）、凭据绑定表单与连接测试。全部产品文案走类型化 locale 字典。

## 当前阶段

M0：骨架——node 半仅持席位。设置分区与其 i18n 字典随 M3 落地（设计规格 7.4）。

## 配置

无。配置 schema 有意留空：部署值在 `@yootun/dsh-im-bots` 的注册表里，分区从状态路由读取机器人状态。

## 命令

```
pnpm --filter @yootun/dsh-client-ui-im build
pnpm --filter @yootun/dsh-client-ui-im test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
