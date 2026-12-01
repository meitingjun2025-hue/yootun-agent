---
description: "yootun 设置页的消息渠道分区：带状态灯与逐 bot 补权限的机器人列表、扫码接入区块与先校验后绑定的表单，供运维 IM 机器人的用户与扩展分区的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-client-ui-im

[English](README.md) | 中文

## 概述

`dsh-client-ui-im` 为设置页提供消息渠道分区。node 半为 Loader 提供浏览器半席位（`exports["./client"]`）；浏览器半注册 `settings.section` 槽位并渲染：带状态灯的机器人列表（绿在线 / 黄连接中 / 红离线，displaced 与 fatal 有专属文案并附服务端原因，停用为灰）；绑定表单——平台下拉与字段按状态路由的 `platforms` 投影数据驱动（secret 字段渲染密码框，主键字段标签走 `field.<key>` 词典词条、目录外键回落原始键，各平台指引文案按平台 id 从词典取词）；每行一个解绑按钮，外加逐 bot 的补权限按钮（仅当 setup 能力表给该平台列出 `repair`）；扫码接入区块（仅当 setup 路由能力表非空时渲染，平台下拉按同一能力表数据驱动）；绑定表单在所选平台出现在能力表时先经 setup 路由校验凭据对——失败就地显示固定原因并阻断绑定，校验成功时把返回的应用名作为绑定 label（未返回或为空则沿用服务端缺省——主键值，与扫码路径同一 label 来源）。扫码区块用 `qrcode.react` 的 `QRCodeSVG` 在本地渲染验证链接（链接绝不发给第三方二维码服务），附浏览器打开兜底、人性化倒计时（两分钟及以上按整分钟、以下按原始秒数）、状态文案与取消按钮；attempt 进行中每 1 秒轮询 setup 路由，终态与页面隐藏即停；attempt 成功立即刷新机器人列表。状态轮询页面可见时每 5 秒、隐藏即停。全部产品文案走类型化 locale 字典；平台名、各平台指引、字段标签与全部扫码状态 / 错误文案只存在于 `src/client/locales.ts`。

## 当前阶段

M3（M4 扩展）：分区、可见性驱动的状态轮询器（新增 `refresh()`）、终态即停的 1 秒扫码轮询器、扫码区块、逐 bot 补权限按钮、先校验后绑定的提交与词典，由 `tests/client/section.test.tsx`（jsdom）覆盖，含打磨轮（verify 应用名作绑定 label、倒计时分钟化）。

## 配置

无。配置 schema 有意留空：部署值在 `@yootun/dsh-im-bots` 的注册表里，分区从状态路由（`GET /api/desktop/yootun/im/status`）读取目录与机器人状态，从 `GET /api/desktop/yootun/im/setup` 读取扫码能力表与 attempt 快照，并驱动 `POST /api/desktop/yootun/im/bots`、`POST /api/desktop/yootun/im/bots/delete`、`POST /api/desktop/yootun/im/setup/start`、`POST /api/desktop/yootun/im/setup/cancel` 与 `POST /api/desktop/yootun/im/setup/verify`。M4 新增绑定文案：`setup*` 区块文案、状态词条 `setupState*` 与按码错误词条 `setupError.<code>`（每个宿主固定码一条）、校验原因 `verifyInvalidCredentials` / `verifyBotUnavailable` / `verifyFailed`，以及倒计时词条 `setupRemainingMinutes` / `setupRemainingSeconds`（由 `src/client/status.ts` 的 `remainingCopy` 渲染）。

## 命令

```
pnpm --filter @yootun/dsh-client-ui-im build
pnpm --filter @yootun/dsh-client-ui-im test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
