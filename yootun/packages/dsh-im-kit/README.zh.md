---
description: "yootun IM 业务插件的共用门面库：能力探测、编码错误、对已挂载 IM 宿主的薄转发、企微与微信聊天键方案、im_sessions 键迁移、状态 wire 类型与工作表情回应表。"
kind: "package-reference"
---

# @yootun/dsh-im-kit

[English](README.md) | 中文

## 概述

`dsh-im-kit` 是 yootun IM 业务插件消费已挂载 `@deepseek-ai/dsh-im` 宿主的唯一入口。`probeIm` 不抛错地回答宿主具备哪些能力；`ImCompatError` 与 `RemapError` 携带稳定错误码供调用方分流；`imKit` 把六个操作（建会话、投递、发送、流式、消息监听、输出渲染器）薄转发进宿主，不加工参数、不吞错；`wecomKeyScheme` 构造与解析 `wecom:<botId>|group:<chatid>` / `user:<userid>` 聊天键，`weixinKeyScheme` 是微信的同构对（`weixin:<ilink_botId>|user:<ilink_user_id>`；平台本期没有群聊，`chat.group` 构造即抛错，而 `parseChat` 仍对 `group:` 前缀照常分类供迁移反向判定）；`remapChatKeys` 在部署切换聊天键方案时重写存储的 `bindings[].chat` 与相等的 meta 字符串；`IM_DISPLACED_ERROR_CODE` 与 `isDisplacedError` 是适配器留在 `bot.error`、宿主投影为 displaced 态的被接管结构化标记（宿主与适配器之间的私有约定，不是平台错误码）；`WORKING_REACTIONS` / `reactionsOf` 给出各平台的工作表情 key，`messageIdOf` 从消息键里逆出平台消息 id；`defaultSanitizeErrorPresets()` 是路由器与纯文本渲染器共享的 `sanitizeErrorPresets` 缺省值（每次调用返回新数组），`RESET_WELCOME_PLATFORMS` 是 `/new` 重置欢迎改写背后的平台目录（目录外平台保持官方回复）。状态 wire 类型（`ImStatusResponse` 等）也声明在本库：目录投影带 `setup?`（`ImPlatformSetup` 形态：route、modes、label 要求）与 `manual`，机器人行带 `defaultCwd?` / `endpoint?`。适配器与平台细节不入本库（平台身份约定除外）。

## 工作表情回应

`WORKING_REACTIONS` 把每个适配器上报的 `platform` 映射到它的三个工作表情 key（`reactionsOf(platform)` 返回条目或 `undefined`；飞书适配器按配置的 API 主机上报 `feishu`（默认）或 `lark`，两键同一套），`messageIdOf(key)` 从消息键里逆出平台消息 id——宿主键构造器的逆。适配器的 `createReaction` / `deleteReaction` 能力探测由消费方自己做；本模块只回答「该平台用哪些表情」，表情身份的对应关系只写在这一处。状态机器人行的 `defaultCwd` 是派生默认目录（`<工作区根>/<平台>/<应用 id 安全化>`），与是否携带 `composition.cwd` 覆写无关。

## 当前阶段

M0，已完成：上述导出全部实现并有测试覆盖。本包作为库被消费；真实行为随 M1 的业务插件与 M2 的企微适配器落地。

## 配置

无。本包是库，没有自己的 cordis 配置；部署值在消费它的插件里。

## 命令

```
pnpm --filter @yootun/dsh-im-kit build
pnpm --filter @yootun/dsh-im-kit test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪；微信增量（`weixinKeyScheme`、状态 wire 类型的 `setup?` / `manual` / `endpoint?`）随[微信 ClawBot 阶段工单](../../docs/1205/features/im-weixin-work-orders.md)的 M0 落地。
