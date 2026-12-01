---
description: "企业微信智能机器人长连接 Satori 适配器：基于内核 WsClientBase 的订阅握手、心跳与帧分发，解码、markdown/card 两模式、流式回复、媒体上传与 AES 解密下载，供配置机器人的部署者与维护扩展的维护者阅读。"
kind: "package-reference"
---

# @yootun/cordis-plugin-im-adapter-wecom

[English](README.md) | 中文

## 概述

每个配置的机器人一个实例，把企业微信智能机器人长连接网关变成一个 Satori bot：bot id 为 `wecom:<botId>`，`selfId` 等于平台 `botId`。客户端每次连接只订阅一次，按定时器心跳，出站命令回执按 `req_id` 关联，被另一部署接管（`disconnected_event`）后按退避重连。平台实际回执非 0 `errcode` 的订阅拒绝是 fatal，停止重连；超时与传输错误是 retryable，按内核重试预算重连。明文 `wsUrl` 在加载期失败，除非 `allowInsecureWs` 显式放开。

出站是完整的适配器面：`sendPayload` 在回复窗内经回调 `req_id` 被动回复，超窗后主动推送；每次发送都经单会话串行队列与每分钟 / 每小时双令牌桶，队列空且两桶回满的 gate 在下一个聊天需要新建 gate 时回收，gate 数不随历史聊天总数增长。流式回复刷新同一个平台 `stream.id`，`stream.rotateAfterMs` 之后停止刷新、尊重平台 10 分钟硬关（`846608` 分类 `limit`，由内核以 recall-and-resend 收尾）。入站帧解码为元素词汇：群聊回调一律视为 addressed（`mentions.self`，平台只在用户 @ 机器人时才推送群回调，不限消息类型），群聊文本与群聊 `mixed` 的首个 text item 剥离前导 `@`——群消息剥后正文空白时占位 `[空消息]`，content 永不为空——媒体引用是 `satori:` 内部 URL，由 AES-256-CBC 解密路由交付；模板卡片点击成为 `interaction/button` 会话，5 秒内可改写卡片。

## 当前阶段

M2：完整适配器——解码、错误分类、发送队列、流式驱动、markdown 与 card 两模式、媒体准备，以及两条组合用例——已落地，conformance 全绿（除已记录的 card 截断清单外无跳过）。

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
| `ws.maxQueueBytes` | `8388608`（8 MiB） | intake 队列的字节数硬上限；超过即关闭连接（见下文 intake 队列）。 |
| `ws.maxIntakeRetries` | `5` | 同一帧解码或接收连续失败多少次后丢弃该帧；连接保持打开。 |

## 错误分类

| 条件 | `PlatformErrorKind` |
|---|---|
| errcode `846608`（流式超 10 分钟窗被拒） | `limit` |
| errcode `45009`，或消息表述频率限制 | `rate-limit` |
| 消息表述权限拒绝（无权限、未互动） | `permission` |
| 消息表述 `req_id` 过期或不存在 | `not-found` |
| 消息表述负载超限 | `limit` |
| 网络错误、回执超时、心跳丢失 | `retryable` |
| 其余平台回执 | `invalid` |
| 取消（`AbortError`） | `fatal`，发布状态未知 |

回执错误一律保留平台原句 `wecom <cmd> answered <errcode>: <errmsg>`。被动回复被平台按过期拒收（`not-found`）时，重试一次主动推送。

## 流式与被踢行为

流式只在 `markdown` 模式、`stream.enabled` 且有新鲜消息 referrer 时开启，其余情况由内核按 `final` 策略缓冲终态。流式帧带 `finish: false` 与稳定的 `stream.id`；`stream.rotateAfterMs` 之后 tick 不再刷新，终态帧带 `finish: true`，终态不可变。终态被平台按 `846608` 拒收时分类 `limit`：内核调度器回收流式消息——`deletePart` 以续接提示收尾——终态作为新的被动消息送达。被另一部署接管时 bot 以携带结构化 `IM_DISPLACED_ERROR_CODE` 标记（`@yootun/dsh-im-kit`，注册表插件据此投影 displaced 态）的 `PlatformError` 离线，`ws.displacedBackoffMs`（默认 5 分钟）后才重连；订阅被拒是 fatal，重新挂载前不再重试。

## intake 队列

回调帧在每连接的 intake 队列等待；帧在其解码出的全部会话接收成功后才出队。解码或接收失败把帧留在队首并计数，按 `ws.retryInterval` 在单例定时器上重试；多会话帧重试会再次接收已成功的会话，由宿主按 `(bot, event id)` 幂等去重。连续失败达 `ws.maxIntakeRetries` 后丢弃该帧并记 error（含 cmd、msgid、次数与最后一次错误），后续帧继续处理——毒帧无法饿死队列，连接与 bot 状态不受影响。平台重投与宿主按 `msgid` 幂等仍是安全网。两个上限的取舍不同：超过 `ws.maxPendingEvents`（条数）暂停解码并告警，连接保持打开；超过 `ws.maxQueueBytes`（字节，默认 8 MiB）以 code 3000 `intake queue overflow` 关闭连接，让平台按自身机制重投。字节上限的存在是为了避免消费停滞时以无界进程内存换取帧安全；8 MiB 足以容纳数万条典型回调，比 `maxPendingEvents` 高出多个数量级。

`stop()` 与 drain 轮次以队列代数（epoch）协同：每次 `stop()` 递增代数，drain 轮次在每次队列变更与重试武装前校验代数——已在途的 admission 恰好完成一次，被取代的轮次把队列让给下一条连接、不在 stop 之后武装重试。drain 轮次经 core `WsClientBase.track()` 登记，`stop()` 等待在途 admission 落定而非中途放弃（`tests/ws-stop-race.test.ts`）；交接期间新连接入队帧的场景也有用例覆盖，此时被取代的轮次把 drain 移交给新一代数的轮次。

## 模式

- `markdown`——企业微信 markdown 方言（标题、粗斜体、列表、引用、链接、分割线、代码、GFM 表格），用户文本按需转义；`img` 与 `file` 拆分为独立部件。`limit.payload.bytes` 是平台 20480 字节的内容上限。
- `card`——`template_card` 的 `button_interaction`：正文截断进 `main_title.title`（建议 26 字）与 `main_title.desc`（建议 30 字），超出部分按 dropped 体现；`button[type=action]` 渲染为 `button_list` 项（`key` = 按钮 id，样式 1–4 按主题映射）。`limit.buttons.row` 是平台 6 的上限。

## 测试

```
pnpm --filter @yootun/cordis-plugin-im-adapter-wecom build
pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test
```

用例覆盖 config 默认值与越界、5.5 表逐行解码（goldens 在 `tests/goldens/decode`，含群聊 `mixed` 剥 @ 与 `[空消息]` 占位）、错误分类表、被动 / 主动 / 限流发送与 gate 空闲回收、流式驱动与 `846608` recall-and-resend 路径、订阅 / 心跳 / displaced / 背压 / 队列硬上限接线与 intake 重试、毒帧达上限丢弃、stop / 重启的 intake 竞态（在途 admission、无遗留重试定时器、重启后恰好一次接收）、模式 goldens 与转义和结构、上传与解密，以及离线 conformance（注册元素原生渲染、语料文本守恒、报告完整）并把每条流式脚本驱动到终态。载荷 goldens 用 `IM_GOLDENS=update` 重录。

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)跟踪。
