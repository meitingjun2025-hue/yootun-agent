---
description: "企业微信智能机器人长连接 Satori 适配器：基于内核 WsClientBase 的订阅握手、心跳、帧分发与被踢退避，供配置机器人的部署者与维护扩展的维护者阅读。"
kind: "package-reference"
---

# @yootun/cordis-plugin-im-adapter-wecom

[English](README.md) | 中文

## 概述

每个配置的机器人一个实例，把企业微信智能机器人长连接网关变成一个 Satori bot：bot id 为 `wecom:<botId>`，`selfId` 等于平台 `botId`。客户端每次连接只订阅一次，按定时器心跳，出站命令回执按 `req_id` 关联，被另一部署接管（`disconnected_event`）后按退避重连，回调帧经 intake 队列交给解码器，队列超过 `ws.maxPendingEvents` 时告警并保持连接（硬上限随 M2 落地）。平台实际回执非 0 `errcode` 的订阅拒绝是 fatal，停止重连；超时与传输错误是 retryable，按内核重试预算重连。明文 `wsUrl` 在加载期失败，除非 `allowInsecureWs` 显式放开。

## 当前阶段

M0：长连接骨架、协议核心（订阅、心跳、帧分发、回执关联、超时、被踢退避）与供测试用的进程内假平台已就位。`upload`、`sendPayload`、`editPayload`、`deletePart` 与帧到会话的解码器在 M2 前显式失败。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `botId` | 必填 | 平台 BotID；Satori bot id 为 `wecom:<botId>`，`selfId` 同值。 |
| `secret` | 必填 | 长连接专用 Secret，仅用于订阅；生产由 credentials 注入。 |
| `wsUrl` | `wss://openws.work.weixin.qq.com` | 长连接地址；明文地址在加载期拒绝，除非 `allowInsecureWs`。 |
| `allowInsecureWs` | `false` | 显式允许非 `wss://` 地址（私有化部署）。 |
| `reply.windowMs` | `82800000`（23 小时） | 被动回复窗口（官方 24 小时），提前量吸收时钟与网络误差。 |
| `reply.timeoutMs` | `30000` | 单条出站命令等待回执的超时。 |
| `stream.enabled` | `true` | 是否启用流式回复。 |
| `stream.rotateAfterMs` | `510000`（8.5 分钟） | 距首帧该时长后停止中间刷新；官方 10 分钟硬关。 |
| `stream.intervalMs` | `1500` | 声明给内核的最小刷新间隔。 |
| `rate.perMinute` | `30` | 每会话每分钟出站上限（官方 30）。 |
| `rate.perHour` | `1000` | 每会话每小时出站上限（官方 1000）。 |
| `rate.maxQueued` | `64` | 单会话排队上限；超出按 `rate-limit` 失败并由内核降级。 |
| `rate.queueTimeoutMs` | `60000` | 排队等待上限。 |
| `admit.compatSources` | `false` | 接纳 `compat_info` 来源；默认拒绝并告警。 |
| `admit.welcome` | 未设置 | 进入会话欢迎语；未设置不回复。 |
| `admit.feedback` | `false` | 把 `feedback_event` 解码为 reaction 会话。 |
| `cards.buttons` | `true` | 卡片按钮开关；`false` 降级为文本。 |
| `ws.retryTimes` | `6` | 初次连接的重试预算。 |
| `ws.retryInterval` | `5000` | 初次连接的重试间隔。 |
| `ws.retryLazy` | `60000` | 连接关闭后的重试间隔。 |
| `ws.connectTimeoutMs` | `20000` | 连接建立超时。 |
| `ws.heartbeatMs` | `30000` | 心跳周期；连续两个周期无回执判定连接失效。 |
| `ws.displacedBackoffMs` | `300000` | 被另一部署接管后的重连退避。 |
| `ws.maxFrameBytes` | `1048576` | 单个长连接帧的最大字节数。 |
| `ws.maxPendingEvents` | `64` | 已接收未完成 intake 的回调上限；达到后暂停解码并告警，连接保持打开。 |

## 命令

```
pnpm --filter @yootun/cordis-plugin-im-adapter-wecom build
pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
