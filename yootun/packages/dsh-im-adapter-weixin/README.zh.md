---
description: "微信 ClawBot（iLink 协议）Satori 适配器：HTTPS 长轮询消息同步、扫码绑定身份、纯文本模式与运行态文件，供配置机器人的部署者与维护扩展的维护者阅读。"
kind: "package-reference"
---

# @yootun/cordis-plugin-im-adapter-weixin

[English](README.md) | 中文

## 概述

每个配置的机器人一个实例，把微信 ClawBot 的 iLink 服务变成一个 Satori bot：bot id 为 `weixin:<ilink_bot_id>`，`selfId` 等于平台 `ilink_bot_id`。长连接是 HTTPS 长轮询（`notifystart` 握手、`getupdates` 批同步、停止时 `notifystop`）；一批消息只有在全部解码并接收完成后才推进游标（确认），intake 失败让整批保持未确认、下轮重拉，由宿主按消息幂等去重。适配器只声明一个 `text` 模式；聊天只有私聊（`user:<ilink_user_id>`），每个会话携带带版本号的适配器私有 referrer（`v: 1, kind: 'message'`）。

## 当前阶段

工单 M0（脚手架）：包可构建，并在进程内假平台（`tests/support/fake-weixin-platform.ts`）上完成握手、首批同步、一条文本消息接收与带停止通知的干净停止。`Config` 全字段、接入点校验、重试与退避、毒消息、媒体上传下载、输入状态与运行态文件随工单 M1 / M2 落地（设计规格 §5）。

## 命令

```sh
pnpm --filter @yootun/cordis-plugin-im-adapter-weixin build   # tsc -p tsconfig.json && tsdown
pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test    # node --test tests/*.test.ts
```

## 所属工单

微信 ClawBot 特性（实施单 `docs/1205/features/im-weixin.md`，设计规格 `docs/1205/features/im-weixin-design.md`）。本阶段是 M0；适配器其余面在 M1（文本收发闭环：config、轮询生命周期、intake、解码、发送、文本模式、错误分类、运行态文件）与 M2（媒体与输入状态、conformance）交付。
