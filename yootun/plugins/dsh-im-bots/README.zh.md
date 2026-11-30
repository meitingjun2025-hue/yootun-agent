---
description: "yootun IM 机器人注册表：凭据解析、飞书与企微适配器的动态挂载与机器人状态路由，供运维机器人的部署者与扩展注册表的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-im-bots

[English](README.md) | 中文

## 概述

`dsh-im-bots` 持有部署的机器人注册表：从 credentials 服务解析每个配置机器人的凭据，动态挂载对应的适配器插件（飞书或企微），禁用或重载时销毁旧挂载，并把机器人状态（含 displaced 与 fatal 状态）经向 web server 注册的状态路由对外呈现。注册表文件在 harness home 下原子写并带写回滚。

## 当前阶段

M0：骨架已定形——插件身份与注入面（`inject = ['im']`）。注册表、凭据解析、动态挂载与状态路由随 M3 落地（设计规格 7.3）。

## 配置

无。配置 schema 有意留空：部署值一律在注册表文件里（harness home 下的 `bots.json`，M3 引入），不进 cordis.yml。

## 命令

```
pnpm --filter @yootun/dsh-im-bots build
pnpm --filter @yootun/dsh-im-bots test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
