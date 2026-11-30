---
description: "yootun IM 消息路由：按有序准入规则把 im/message 事件投递到托管会话，供决定谁能触达哪个 agent 的部署者与扩展规则的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-im-router

[English](README.md) | 中文

## 概述

`dsh-im-router` 以常规顺序（在 `im-session-commands` 之后）监听 `im/message`，把每条被寻址的消息路由进其第一条命中规则指定的托管会话：按来源、聊天、发送者与聊天类型做规则匹配，按聊天的 conversation 会话键（或每消息一次性会话）与配置的投递方式进入会话 agent。未命中消息按 `fallback` 处置（不处理，或交给宿主默认 dispatcher）。产品默认不带规则，未配置前不接纳任何消息。

## 当前阶段

M0：骨架已定形——插件身份、注入面（`inject = ['im']`）与下方配置 schema。路由行为随 M1 落地（设计规格 7.1）。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `fallback` | `ignore` | 未命中被寻址消息的处置：不处理，或交给宿主默认 dispatcher。 |
| `rules` | `[]` | 有序路由规则；第一条命中即路由。 |
| `rules[].id` | 必填 | 规则 id；重复 id 在配置加载期拒绝（自 M1 起）。 |
| `rules[].sources` | `[]` | 规则适用的准入来源 id；空表示任意来源。 |
| `rules[].chats` | `[]` | 规则适用的聊天键；空表示任意聊天。 |
| `rules[].users` | `[]` | 规则适用的发送者 id；空表示任意发送者。 |
| `rules[].scope` | `both` | 规则接纳的聊天类型（`p2p`、`group`、`both`）。 |
| `rules[].groupPolicy` | `mention` | 群聊准入：@机器人 才触发，或每条消息都触发。 |
| `rules[].composition.agentPreset` | 必填 | 托管会话的 agent preset。 |
| `rules[].composition.provider` | 必填 | 模型提供方。 |
| `rules[].composition.model` | 必填 | 模型 id。 |
| `rules[].composition.cwd` | 必填 | 托管会话的绝对工作目录。 |
| `rules[].output` | `yootun-card` | 会话的输出渲染器 id。 |
| `rules[].delivery` | `steer` | 被路由消息进入会话 agent 的方式（`steer`、`followup`、`inject`）。 |
| `rules[].sessionKey` | `conversation` | 每聊天一个 conversation 会话，或每消息一次性会话。 |

## 命令

```
pnpm --filter @yootun/dsh-im-router build
pnpm --filter @yootun/dsh-im-router test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
