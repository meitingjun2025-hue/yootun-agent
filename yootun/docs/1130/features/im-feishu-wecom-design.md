
# 飞书 + 企业微信接入 设计规格

状态：定稿（2026-11-30）｜ 适用分支：`feat/yootun-im-feishu-wecom`（基于 `main`）｜ 上游实施单：[im-feishu-wecom.md](im-feishu-wecom.md) ｜ 阶段工单：[im-feishu-wecom-work-orders.md](im-feishu-wecom-work-orders.md)

本文是实施智能体的唯一技术依据：路线、分层、包契约、企业微信长连接协议、适配器模块契约、业务插件契约、组合接线、编码红线、健壮性与安全要求、内核升级兼容与官方适配器切换手册。实施中遇到本文未覆盖的事实，以官方源码为准并在交付报告里列出偏差，不自行发明约定。

## 1. 路线与分层

路线 A：站在 DSH 0.2.3-alpha.3 原生 IM 框架之上接入。飞书零适配器代码复用官方 `@deepseek-ai/cordis-plugin-im-adapter-lark`；企业微信智能机器人新写 Satori 适配器，实现方式对照官方飞书适配器（`vendor/im/adapter-lark`）的内核结构；yootun 自有代码只写路由、渲染、监管、设置页四个业务插件与一个门面库。`@xmanrui/dsh-im` 不进入运行时依赖，只作协议参考（本地只读路径 `/home/ubuntu/repo/dsh-im`）。

| 层 | 内容 | 变更频率 | 隔离手段 |
|---|---|---|---|
| L1 平台协议 | `@deepseek-ai/cordis-plugin-im-core` 的 `Adapter` / `Mode` / `Bot` / `Session` / `StreamDriver` / `PlatformError`，`@deepseek-ai/satori-element` | 低 | 只依赖 vendored 类型；conformance 与 goldens 锁行为 |
| L2 IM 宿主 | `@deepseek-ai/dsh-im`：`ctx.im.*`、`im/message`、`im/activity`、`im/button`、`ImSessions`、`ImOutputRenderer` | 高（experimental） | `@yootun/dsh-im-kit` 门面 + 能力探测 + 真实组合契约测试 |
| L3 DSH 核心 | `ctx.credentials`、`ctx.connection` / `ctx.webServer`、settings | 中 | 门面只暴露用到的少数方法 |
| L4 profile 组合 | 官方 `im-bundle` 行、yootun bundle patch、`DESKTOP_BUNDLES` | 中 | 引用官方 bundle 不复制行；Loader 组合测试 |

## 2. 包清单与依赖方向

| 包 | 目录 | 职责 | 依赖 |
|---|---|---|---|
| `@yootun/dsh-im-kit` | `yootun/packages/dsh-im-kit` | `ctx.im` 薄门面、能力探测、键别名迁移、共享错误码 | peer `@deepseek-ai/dsh-im`、`@deepseek-ai/cordis`；dev `@deepseek-ai/dsh-storage-domain` |
| `@yootun/cordis-plugin-im-adapter-wecom` | `yootun/packages/dsh-im-adapter-wecom` | 企业微信智能机器人 Satori 适配器 | peer `@deepseek-ai/cordis`、`@deepseek-ai/cordis-plugin-im-core`、`@deepseek-ai/cordis-plugin-http`、`@deepseek-ai/satori-element`；dep `@deepseek-ai/schemastery`、`@deepseek-ai/cordis-plugin-im-markdown`、`dsh-im-kit`（仅 displaced 结构化标记常量） |
| `@yootun/dsh-im-router` | `yootun/plugins/dsh-im-router` | `im/message` 路由：按规则投递到托管会话 | `dsh-im-kit` |
| `@yootun/dsh-im-output-card` | `yootun/plugins/dsh-im-output-card` | `ImOutputRenderer`（id `yootun-card`） | `dsh-im-kit` |
| `@yootun/dsh-im-bots` | `yootun/plugins/dsh-im-bots` | 机器人注册表、凭据解析、动态挂载适配器、规则提供者、状态路由 | `dsh-im-kit`、`dsh-im-router`（`RouterRule` 类型）、`dsh-workbench-host-kit`、`@deepseek-ai/dsh-credentials`、`@deepseek-ai/dsh-home-paths`、`@deepseek-ai/cordis-plugin-im-core`、官方两个适配器（只经 `catalog.ts`） |
| `@yootun/dsh-client-ui-im` | `yootun/plugins/dsh-client-ui-im` | 设置页「消息渠道」 | client 入口、`dsh-im-kit` 类型 |
| `@yootun/dsh-im-feishu-setup` | `yootun/plugins/dsh-im-feishu-setup` | 飞书扫码建应用 / 补权限（RFC 8628 设备授权直连）与手动绑定校验；四条同源 `setup` 路由 | `@yootun/dsh-workbench-host-kit`（`permitted`）、`@yootun/dsh-im-bots`（`yootunImBots` 服务与 `UpsertRequest` 类型）；peer `@deepseek-ai/cordis-plugin-http` |
| `@yootun/dsh-im-reactions` | `yootun/plugins/dsh-im-reactions` | 工作表情回应：托管轮次在触发消息上加「处理中」表情，结束撤掉并按终局加「已完成」/「出错」表情（真机联调修复轮 3 增补，2026-12-01） | `@yootun/dsh-im-kit`（`WORKING_REACTIONS` / `reactionsOf` / `messageIdOf`）；类型 `@deepseek-ai/dsh-im`、`@deepseek-ai/cordis-plugin-im-core` |
| `@yootun/dsh-im-approval` | `yootun/plugins/dsh-im-approval` | 审批卡桥接：托管会话需审批的工具调用在聊天里出「批准 / 拒绝」按钮卡，点击即决定（真机联调修复轮 5 增补，2026-12-01） | `@yootun/dsh-im-kit`（`imKit.stream`）；类型 `@deepseek-ai/dsh-im`、`@deepseek-ai/dsh-user-approval`、`@deepseek-ai/cordis-plugin-im-core` |

依赖方向只能自上而下：业务插件 → `dsh-im-kit` → `@deepseek-ai/dsh-im`；业务插件不得 import 任何适配器包——唯一例外是 `dsh-im-bots/src/catalog.ts`，一张「平台 id → 适配器类 + 配置映射 + 表单字段投影 + 静态行环境名」的目录表（纯表，不含分支），动态挂载只经它取适配器；适配器不得 import 任何 yootun 业务插件。状态路由的响应类型（`ImPlatform`、`ImPlatformCatalogEntry`、`ImBotStatus`、`ImStatusResponse`）由 `dsh-im-kit` 导出：`dsh-im-bots` 产出，`dsh-client-ui-im` 只作类型消费。workspace 依赖写法遵循仓规：yootun 包依赖官方包用 `workspace:*`，vendor 包用 `workspace:~`，`@deepseek-ai/cordis` 写在 `peerDependencies` 与 `devDependencies`。

## 3. 身份、聊天键与 referrer 约定

- 企业微信 bot id 固定 `wecom:<botId>`，`platform` 为 `wecom`，`adapter` 名为 `wecom`，`selfId` 为平台 `botId`（帧内 `aibotid`）。
- 聊天 id：群聊 `group:<chatid>`，单聊 `user:<userid>`；`ChatRef.type` 分别为 `group` 与 `direct`。前缀保证 `sendPayload` 能无歧义决定主动推送的 `chat_type`（1 单聊 / 2 群聊）。该约定与官方 `adapter-qq` 的 `group:<openid>` / `user:<openid>` 同构，目的是未来官方企微适配器出现时零迁移或一键迁移。
- `ImChatKey` 因此形如 `wecom:<botId>|group:<chatid>` 与 `wecom:<botId>|user:<userid>`。
- 入站 `referrer` 是适配器私有 JSON，带版本号：`{ v: 1, kind: 'message' | 'card', reqId, chatType: 'single' | 'group', chatId, userid, msgid, at }`。出站只信任 `v === 1` 的 referrer；其他值视作无 referrer。
- 出站被动回复（`aibot_respond_msg` / `aibot_respond_update_msg`）必须透传 referrer 里的 `reqId`；没有 referrer 或超过回复窗时走主动推送 `aibot_send_msg`。
- 流式回复只能被动（需要回调 `req_id`）：`streamDriver` 在 `target.referrer` 缺失时返回 `undefined`，由 core 走缓冲终态策略。

## 4. 企业微信长连接协议（适配器实现依据）

来源：企业微信开放文档《智能机器人长连接》（2026-10-10 版，https://developer.work.weixin.qq.com/document/path/101463 ）与 dsh-im 参考实现。所有帧都是 JSON 文本，经同一条 WebSocket 双向传输；每个客户端请求带 `headers.req_id`，服务端响应用同一 `req_id` 回传并带 `errcode` / `errmsg`。

### 4.1 连接

- 地址 `wss://openws.work.weixin.qq.com`（私有化部署可配 `wsUrl`）。每个机器人同一时间只能保持一个有效长连接，新连接订阅成功后旧连接收到 `disconnected_event` 并被服务端断开。
- 连接建立后发送订阅帧 `{"cmd":"aibot_subscribe","headers":{"req_id":"…"},"body":{"bot_id":"…","secret":"…"}}`，响应 `{"headers":{"req_id":"…"},"errcode":0,"errmsg":"ok"}`。订阅有频率保护：每次连接只订阅一次，鉴权失败不自动循环重连。
- 心跳：每 30 秒发送 `{"cmd":"ping","headers":{"req_id":"…"}}`，响应同形。连续两个周期未收到 pong 视为连接失效，关闭 socket 让 core 重连。

### 4.2 入站回调

- 消息回调 `{"cmd":"aibot_msg_callback","headers":{"req_id":"…"},"body":{…}}`，`body` 字段：`msgid`（排重键）、`aibotid`、`chatid`（仅群聊）、`chattype`（`single` | `group`）、`from.userid`（可能为加密 id）、`msgtype`（`text` | `voice` | `mixed` | `image` | `file` | `video`）、按类型一组内容字段、可选 `quote`、可选 `compat_info.source`（`ai_assistant` | `channel`，表示非普通用户消息）、可选 `create_time`。
- 事件回调 `{"cmd":"aibot_event_callback","headers":{"req_id":"…"},"body":{…}}`，`body.event.eventtype` ∈ `enter_chat` | `template_card_event` | `feedback_event` | `disconnected_event`。`template_card_event` 的字段在 `body.event.template_card_event`（旧示例为平铺在 `body.event`）：`task_id`、`event_key`、可选 `selected_items.selected_item[].{question_key, option_ids.option_id | option_ids[]}`。
- 平台没有为回调定义应用层 ACK；`msgid` 是排重键。适配器按"平台可能重投"做幂等（宿主以 `<bot>|<msgid>` 为消息键），按"平台不重投"做不丢帧（intake 失败保留待处理帧重试，不关连接）。

### 4.3 出站命令

| 命令 | `headers.req_id` | `body` | 用途 |
|---|---|---|---|
| `aibot_respond_msg` | 回调的 `req_id` | `{"msgtype":"stream","stream":{"id","finish","content"}}` / `{"msgtype":"markdown","markdown":{"content"}}` / `{"msgtype":"template_card","template_card":{…}}` / `{"msgtype":"image","image":{"media_id"}}` / `{"msgtype":"file","file":{"media_id"}}` | 被动回复，回调后 24 小时内有效 |
| `aibot_respond_welcome_msg` | `enter_chat` 事件的 `req_id` | `{"msgtype":"text","text":{"content"}}` 或 `template_card` | 欢迎语，事件后 5 秒内 |
| `aibot_respond_update_msg` | `template_card_event` 的 `req_id` | `{"response_type":"update_template_card","template_card":{…}}` | 更新被点击的卡片，事件后 5 秒内 |
| `aibot_send_msg` | 自生成 | `{"chatid","chat_type":1|2,"msgtype":"markdown"|"template_card", …}` | 主动推送，需用户先在会话中发过消息 |
| `aibot_upload_media_init` | 自生成 | `{"type":"file"|"image"|"voice"|"video","filename","total_size","total_chunks","md5"?}` | 响应 `body.upload_id` |
| `aibot_upload_media_chunk` | 自生成 | `{"upload_id","chunk_index","base64_data"}` | 分片 ≤ 512KB（Base64 前），索引从 0 起 |
| `aibot_upload_media_finish` | 自生成 | `{"upload_id"}` | 响应 `body.{type, media_id, created_at}` |

流式回复规则：同一回调的所有流式帧透传同一 `req_id`，`stream.id` 标识一条流式消息，`stream.content` 为全量替换；首帧起 10 分钟内必须 `finish=true`，超时后 errcode `846608`，之后的刷新与终态都被拒绝。

### 4.4 平台限制常量

| 限制 | 值 |
|---|---|
| 每会话频率（回复 + 主动推送） | 30 条/分钟，1000 条/小时 |
| 回复窗 | 回调后 24 小时 |
| 流式窗 | 首帧起 10 分钟 |
| markdown 内容 | ≤ 20480 字节（UTF-8） |
| 媒体下载 URL | 5 分钟有效；`aeskey` 每 URL 唯一 |
| 媒体解密 | AES-256-CBC，key = aeskey 前 32 字节，IV = aeskey 前 16 字节，明文按 PKCS#7 填充至 32 字节的倍数（解密后手动去填充，Node 自动去填充只接受 16 字节块） |
| 上传 | 分片 ≤ 512KB（Base64 前）、≤ 100 片、会话 30 分钟、素材 3 天有效、30 次/分钟 1000 次/小时；图片 ≤ 10MB（png/jpg/gif）、语音 ≤ 2MB（amr）、视频 ≤ 10MB（mp4）、文件 ≥ 5 字节 ≤ 20MB |
| 欢迎语 / 卡片更新 | 事件后 5 秒内 |

## 5. 适配器 `@yootun/cordis-plugin-im-adapter-wecom`

### 5.1 目录

```
yootun/packages/dsh-im-adapter-wecom/
├── package.json  tsconfig.json  tsdown.config.ts
├── src/
│   ├── index.ts        # 默认导出 WecomBot；再导出 config/errors/ws/decode/send/stream/prepare/modes
│   ├── config.ts       # schemastery Config（5.2）
│   ├── bot.ts          # WecomBot extends Adapter（5.3）
│   ├── ws.ts           # WecomWsClient extends WsClientBase（5.4）
│   ├── decode.ts       # 帧 → Session[]（5.5）
│   ├── api.ts          # 出站命令封装与请求/响应关联、超时（5.6）
│   ├── send.ts         # sendPayload / editPayload / deletePart、按会话串行队列与令牌桶（5.6）
│   ├── stream.ts       # 流式驱动（5.7）
│   ├── prepare.ts      # 上传、`satori:` 媒体路由与解密（5.9）
│   ├── errors.ts       # 错误分类（5.10）
│   ├── reqid.ts        # req_id / stream_id 生成
│   └── modes/{index,markdown,card}.ts   # 两个模式（5.8）
└── tests/
    ├── support/fake-wecom-platform.ts   # 进程内假平台（5.11）
    ├── support/wecom-crypto.ts          # 测试用 AES 加密
    ├── *.test.ts                        # 5.11 清单
    └── fixtures/frames/*.json  goldens/*.json
```

### 5.2 Config

```ts
export interface WecomConfig {
  /** 平台 BotID；Satori bot id 'wecom:<botId>'，selfId 同值。 */
  botId: string
  /** 长连接专用 Secret，仅用于订阅；role('secret')。生产由 yootun-im-bots 从 credentials 注入。 */
  secret: string
  /** 长连接地址；默认 wss://openws.work.weixin.qq.com。 */
  wsUrl: string
  /** 允许非 wss:// 地址（私有化部署显式放开）。 */
  allowInsecureWs: boolean
  reply: {
    /** 被动回复窗口（官方 24 小时），提前量吸收时钟与网络误差。默认 23 小时。 */
    windowMs: number
    /** 单条出站命令等待回执的超时。默认 30 秒。 */
    timeoutMs: number
  }
  stream: {
    enabled: boolean        // 默认 true
    /** 距首帧多久后 core 停止中间刷新；官方 10 分钟硬关。默认 8.5 分钟。 */
    rotateAfterMs: number
    /** 声明给 core 的最小刷新间隔。默认 1500。 */
    intervalMs: number
  }
  rate: {
    perMinute: number       // 默认 30
    perHour: number         // 默认 1000
    /** 单会话排队上限，超出按 rate-limit 失败让 core 降级。默认 64。 */
    maxQueued: number
    /** 排队等待上限。默认 60 秒。 */
    queueTimeoutMs: number
  }
  admit: {
    /** 是否接纳 compat_info 来源（ai_assistant / channel）。默认 false。 */
    compatSources: boolean
    /** 进入会话欢迎语；省略不回复。 */
    welcome?: string
    /** 是否把 feedback_event 解码为 reaction 会话。默认 false。 */
    feedback: boolean
  }
  cards: { buttons: boolean }   // 默认 true；false 时卡片按钮降级为文本
  ws: {
    retryTimes: number; retryInterval: number; retryLazy: number   // 同 core WsClientConfig
    connectTimeoutMs: number     // 默认 20000
    heartbeatMs: number          // 默认 30000
    /** 收到 disconnected_event 后的重连退避。默认 5 分钟。 */
    displacedBackoffMs: number
    maxFrameBytes: number        // 默认 1 MiB
    /** 已接收未完成 intake 的回调上限。默认 64。 */
    maxPendingEvents: number
    /** 等待 intake 的回调帧累计字节数硬上限。默认 8 MiB；超过即关闭连接让平台重投（宿主按 msgid 幂等）。 */
    maxQueueBytes: number
    /** 同一帧 decode / receive 连续失败多少次后丢弃。默认 5。 */
    maxIntakeRetries: number
  }
}
```

所有可部署变化的量都是 Config 字段；平台常量（20480 字节、分片上限等）是源码常量。

### 5.3 `bot.ts`：`WecomBot extends Adapter<WecomConfig, WecomModes>`

构造：`super(ctx, config, { id: 'wecom:' + botId, platform: 'wecom', adapter: 'wecom' })`；`ctx.plugin(WsClient, this)` 安装长连接；定义内部媒体路由 `/messages/:msgid/resources/:index`（`prepare.ts`）。`static readonly Config = Config`。

| Adapter 成员 | 实现 |
|---|---|
| `modes` | `{ markdown, card }`，`card` 懒构建 |
| `modeOrder` | `['markdown', 'card']`：卡片只在内容带按钮时由降级计分选中 |
| `upload(ref, scope, ctx)` | `prepare.ts`：校验大小与类型 → 三步上传 → `{ key: media_id, expiresAt: now + 3 天 }` |
| `resourceScope()` | `botId`（素材按机器人隔离） |
| `idempotentSend()` | `false`（平台去重未证实） |
| `sendPayload(payload, target, ctx)` | `send.ts`：选被动/主动命令 → 会话串行队列 + 令牌桶 → 等回执 → `SentPart{ id, kind, time, referrer, raw }` |
| `editPayload(part, payload, handle, signal)` | 流式卡部件：`aibot_respond_msg` 流式帧 `finish=false`；普通 markdown：`invalid`（平台不支持编辑）；模板卡片且 referrer 来自点击事件且未超 5 秒：`aibot_respond_update_msg` |
| `deletePart(part, handle)` | 流式卡部件：`finish=true` 追加续接提示；其余：`not-found`（无撤回命令） |
| `streamDriver(mode)` | `markdown` 且 `stream.enabled` 且 `target.referrer?.reqId` 存在：`stream.ts` 驱动；否则 `undefined` |
| `classify(error)` | `errors.ts` |
| `connect()` / `disconnect()` | 委托 `WsClient.start()` / `stop()` |
| `decodeEvent(frame)` | `decode.ts` |
| `getMessage` | 抛 `PlatformError('not-found')`（平台无读取命令） |
| `members` | 返回 `{ data: [] }`（平台无成员命令） |

### 5.4 `ws.ts`：`WecomWsClient extends WsClientBase<WecomBot>`

对照 `vendor/im/adapter-lark/src/ws.ts`：core 的 `WsClientBase` 负责重连退避、状态与释放，本类只实现协议。

- `prepare(signal)`：`ctx.http.ws(wsUrl)` 取 socket；`wsUrl` 非 `wss:` 且未 `allowInsecureWs` 时抛错。
- `accept(socket, signal)`：发送订阅帧并等待 `errcode === 0`；启动心跳定时器；把每条入站文本帧交给 `receiveFrame`；`signal` 中止时清理。订阅回执非 0 → 抛 `PlatformError('fatal', …)`（core 置 OFFLINE 且不再重试）。
- 入站帧处理顺序：命令回执交给 `api.ts` 的 pending 表；`disconnected_event` → `displaced`（置 `getActive()` 为 false 阻止 core 重连、`bot.offline(Status.OFFLINE, displacedError)`、`logger.error`、启动 `displacedBackoffMs` 定时器后清标志并 `start()`；dispose 时清定时器）；`aibot_msg_callback` / 其他 `aibot_event_callback` → 限幅入队（`pendingEvents >= maxPendingEvents` 时暂停解码并打 `warn`，不关连接）→ `decodeEvent` → 逐个 `await bot.receive(session)`；`enter_chat` 配置了 `welcome` 时在解码阶段直接发欢迎语不入 intake。
- 入队帧的出队时机：全部会话接收成功后才出队。decode 或 receive 抛错时帧留在队首，由单一定时器按 `ws.retryInterval` 重试；同一帧连续失败达 `ws.maxIntakeRetries` 次后丢弃并记 `error`，连接保持、后续帧继续处理。多会话帧重试时已接收的会话由宿主按 `<bot>|<msgid>` 幂等去重。累计字节超过 `maxQueueBytes` 时关闭连接让平台重投。
- 出站命令统一经 `api.ts`：`request(cmd, body, reqId?)` 写入 socket、按 `req_id` 关联回执、`reply.timeoutMs` 超时抛 `retryable`。

### 5.5 `decode.ts`

| 帧 / 字段 | 处理 |
|---|---|
| `text` | `content = text.content`；群聊剥离前导 `@<名>`（正则 `^\s*@\S+(?:\s+|$)`） |
| `voice` | `content = voice.content`，前缀 `[语音] ` |
| `mixed` | `msg_item[]` 顺序拼接：`text` → 文本（群聊首个 `text` item 同样剥离前导 `@<名>`），`image` → `<img src="<内部 URL>">` |
| `image` / `file` / `video` | `<img>` / `<file src name=filename>` / `<video>` 占位；`src` 为 `getInternalUrl('/messages/<msgid>/resources/<idx>')` |
| `quote` | `message.quote = { id: quote.msgid ?? '', content: 文本预览 }` |
| `compat_info` | `admit.compatSources` 为 false：记 `warn`、返回空数组；为 true：`session.event.raw` 保留来源，宿主按普通消息处理 |
| `template_card_event` | `interaction/button` 会话：`button = { id: event_key, data: { taskId, selectedItems }, message: { id: task_id, chat }, user, chat, bot }`；`referrer = { v: 1, kind: 'card', reqId, … }`；不自动应答，由监听方在 5 秒内 `editPayload` |
| `feedback_event` | `admit.feedback` 为 true → `reaction` 会话，否则忽略 |
| 未知 `msgtype` / 缺必填字段 | `<text>[不支持的消息类型 <msgtype>]</text>`；`msgid` / `from.userid` 缺失时丢弃并 `warn` |

每条消息会话：`{ type: 'message', id: msgid, timestamp: create_time ?? now, message: { id, chat: { id, type }, sender: { id: userid }, content, mentions: { self, all: false, users: [] }, time, quote?, referrer, raw: body } }`。

`mentions.self` 只由 `chattype` 决定：平台只在用户于群聊中 @ 机器人时才推送群消息回调（不限 `msgtype`），因此群聊所有消息类型 `mentions.self = true`，单聊恒为 `false`；core 以 `chat.type === 'direct' || mentions.self` 得出 `addressed`，路由默认的 `groupPolicy: 'mention'` 据此放行。剥离后正文为空白的群消息给占位 `[空消息]`，content 永不为空。

### 5.6 `api.ts` 与 `send.ts`

命令选择：`sendPayload` 读 `target.referrer`；`v === 1 && kind === 'message' && now - at < reply.windowMs` → `aibot_respond_msg`（透传 `reqId`），否则 `aibot_send_msg`（`chatid` 去 channel 前缀，`chat_type` 按前缀 1/2）。流式部件的 `open` 必须有 referrer，否则 `streamDriver` 已返回 `undefined`。

每会话一把串行队列 + 一个令牌桶（`perMinute`、`perHour`），流式刷新与普通消息共用；预计等待超过 `queueTimeoutMs` 或队列长度超过 `maxQueued` 抛 `PlatformError('rate-limit', …)`。

队列空且两桶已回满的 gate 会被回收，gate 数不随聊天总数增长。

`sendPayload` 的 payload 由模式产出：`{ msgtype: 'markdown', markdown: { content } }`、`{ msgtype: 'image', image: { media_id } }`、`{ msgtype: 'file', file: { media_id } }`、`{ msgtype: 'template_card', template_card }`、`{ msgtype: 'stream', stream: { id, finish, content } }`。

### 5.7 `stream.ts`

自写驱动（core 的 `createEditDriver` 不带时间窗），结构对照 `createEditDriver`：

| 成员 | 行为 |
|---|---|
| `strategy` | `'edit'`（全量替换） |
| `open(first, payload, ctx)` | `streamId = reqid('stream')`；`sendPayload({ msgtype: 'stream', stream: { id, finish: false, content } }, target, …)`；返回 `MessageHandle{ parts: [part], createdAt, edits: 0, state: { openedAt, streamId, frame: referrer } }` |
| `tick` | `now >= openedAt + rotateAfterMs` 时直接返回（不再刷新）；否则 `editPayload`（`finish=false`） |
| `close` | `editPayload` 终态（`finish=true`）；平台拒绝（`limit`）时向上抛，由 core 走 recall-and-resend：`deletePart`（续接提示 `[回答继续，见下一条消息]`）→ 新消息 |
| `budget(handle)` | `{ updatesLeft: 由令牌桶推算——按到 until 为止的回填容量（当前令牌 + 剩余时间 × 回填速率，两桶取小后取整），使刷新节奏落在 stream.intervalMs 附近, until: openedAt + rotateAfterMs }` |

终态不可变：`close` 成功后任何 `tick`/`editPayload` 直接返回。

### 5.8 模式

- `markdown`：元素注册表对照 `vendor/im/adapter-lark/src/modes/post.ts`（`text`、`br`、`p`、`b`、`i`、`s`、`code`、`a`、`at`、`h1`–`h6`、`ul`、`ol`、`li`、`blockquote`、`pre`、`hr`、`table`、`tr`、`th`、`td`、`img`、`file`），方言按企业微信 markdown：标题、粗斜体、列表、引用、链接、分割线、代码、表格；行首元字符按需转义。`img` → 独立 `image` 部件（上传后 `media_id`），`file` → 独立 `file` 部件；`audio` / `video` 不注册——出站 payload 没有语音 / 视频形态，core 回退为 `<file>` 部件并在降级报告中体现；`limits: { 'limit.payload.bytes': 20480, 'limit.stream.interval': stream.intervalMs }`；`check` 对 markdown 部件按字节校验。
- `card`：`template_card`，`card_type` 为 `button_interaction`；声明 `button[type=action]`（`key` = 按钮 id、`text`、`style`）；正文进 `main_title.title`（≤ 26 字）与 `main_title.desc`（≤ 30 字，超出截断并在降级报告中体现）；按钮文案 ≤ 10 字、`button_list` ≤ 6、`style` 映射 info / success → 1、default → 2、warning / danger → 3；`task_id` = 部件 id，≤ 128 字节且字符集 `[0-9A-Za-z_-@]`；`limits: { 'limit.buttons.row': 6 }`。字段上限已按官方《模板卡片类型》文档核对。

### 5.9 `prepare.ts`

- `upload`：类型映射 `image` / `file` / `audio`→`voice` / `video`；大小校验为平台常量；`md5` 必带（官方建议提供）；分片 512KB；返回 `ResolvedResource`。
- 内部路由 `/messages/:msgid/resources/:idx`：解码时在 bot 内存登记 `msgid → [{ url, aeskey, name }]`（TTL 5 分钟，与 URL 有效期一致）；路由处理时 `ctx.http.get(url, { responseType: 'arraybuffer', signal })` → AES-256-CBC 解密（手动去填充）→ 以 `Response` 返回字节与 `Content-Type`；超 TTL 或登记缺失返回 404。

### 5.10 `errors.ts`

| 条件 | `PlatformErrorKind` |
|---|---|
| errcode `846608` | `limit` |
| errcode `45009` 或 errmsg 含频率限制语义 | `rate-limit` |
| 主动推送到未互动会话、无权限 | `permission` |
| 订阅鉴权失败 | `fatal` |
| `req_id` 过期 / 不存在 | `not-found` |
| 网络错误、超时、心跳丢失 | `retryable` |
| 负载超限（20480 字节等） | `limit` |
| 其余平台错误 | `invalid`，消息保留平台原句：`wecom <cmd> answered <errcode>: <errmsg>` |
| 畸形帧 | `invalid` |

### 5.11 测试清单（`node --test`，文件名 `tests/*.test.ts`）

| 文件 | 覆盖 |
|---|---|
| `config.test.ts` | 默认值、越界拒绝、`wsUrl` 非 wss 且未放开时拒绝 |
| `decode.test.ts` | 上表每行一例（含群 `mixed` 的 `mentions.self` 与剥 @、剥后空白的占位），goldens 放 `tests/goldens/decode/*.json`，帧放 `tests/fixtures/frames/*.json` |
| `errors.test.ts` | 错误表每行 + 原句保留 |
| `send.test.ts` | 被动/主动选择、24 小时降级、按会话串行、令牌桶（第 31 次排队、超时 rate-limit）、gate 空闲回收、`not-found` 后主动重试一次 |
| `stream.test.ts` | 假时钟：`until` 后不再刷新；终态后不可变；`846608` → `limit` → core resend 路径（`deletePart` 续接提示 + 新消息）；无 referrer 时 `streamDriver` 为 `undefined` |
| `ws-lifecycle.test.ts` / `ws-intake.test.ts` | 订阅成功/失败（`fatal` 不重连）、心跳与 pong 丢失、`disconnected_event` → 5 分钟内无重连且状态 OFFLINE、背压不关连接、命令回执关联与超时；receive 失败保留帧重试成功、毒帧达 `maxIntakeRetries` 后丢弃且连接保持 |
| `markdown.test.ts` / `card.test.ts` | goldens：每类元素、转义、表格、代码块、图片部件、按钮卡片 |
| `prepare.test.ts` | 大小校验、三步上传帧序列、解密（含 32 字节填充）、TTL 过期 404 |
| `conformance.test.ts` | `runConformance` + `renderCorpus` + `streamingScripts()` 全绿；`card` 模式下正文按截断进入 title / desc 的 20 个语料案不做文本守恒检查（结构性不适用），skip 清单写死在测试文件 |
| `platform-neutral.test.ts` | 红线：`dsh-im-router`、`dsh-im-output-card`、`dsh-im-bots`、`dsh-client-ui-im` 的 `src/**` 不含 `wecom` / `lark` / `feishu` 字面量（配置与测试夹具除外） |

假平台 `tests/support/fake-wecom-platform.ts` 是进程内对象：通过 `http/websocket` 瀑布流钩子向适配器交付一个 `EventTarget` 占位 socket；解析适配器发出的 JSON 帧，处理订阅、ping、回复、推送、上传三步，记录每条命令；`push(frame)` 注入回调，`close()` 模拟断线，`kick()` 推送 `disconnected_event` 后关闭；`media(buffer)` 产出 `{ url, aeskey }` 并登记密文，配合 `http/fetch` 钩子返回密文。`tests/support/wecom-crypto.ts` 提供测试用加密。

## 6. 门面 `@yootun/dsh-im-kit`

```ts
export interface ImCaps { im: boolean; sessions: boolean; outputs: boolean; stream: boolean; buttons: boolean }
export function probeIm(ctx: Context): ImCaps
export class ImCompatError extends HarnessError { code = 'YOOTUN_IM_CAP_MISSING' }
export const IM_DISPLACED_ERROR_CODE = 'displaced'
export function isDisplacedError(error: unknown): boolean
export const imKit: {
  ensureConversation(ctx: Context, spec: ImSessionSpec): Promise<ImSessionRecord>
  deliver(ctx: Context, target: SessionId | string, delivery: ImDelivery): Promise<void>
  send(ctx: Context, chat: ImChatKey, content: Fragment, options?: ImSendOptions): Promise<ImSendResult>
  stream(ctx: Context, chat: ImChatKey, options?: ImSendOptions & StreamOptions): Promise<MessageStream>
  onMessage(ctx: Context, handler: (event: ImMessageEvent, next: () => Promise<ImOutcome>) => Promise<ImOutcome>): () => void
  registerOutput(ctx: Context, renderer: ImOutputRenderer): () => void
}
export interface KeyScheme { bot: (remoteId: string) => string; chat: { group: (id: string) => string; direct: (id: string) => string } }
export const wecomKeyScheme: KeyScheme   // bot: wecom:<id>, chat: group:<id> / user:<id>
export async function remapChatKeys(ctx: Context, options: { from: KeyScheme; to: KeyScheme; dryRun?: boolean }): Promise<RemapReport>
```

`remapChatKeys` 只重写 `im_sessions` 表的 `bindings[].chat` 与 `meta`，并返回需要人工改写的 `im.sources` 清单；不改 `im_messages` 原文，不触碰 session 日志。`HarnessError` 来自 `@deepseek-ai/dsh-error`。实施期确立的四项事实：

- `KeyScheme` 带可选解析器 `parseBot(bot): string | undefined` 与 `parseChat(chat): { kind: 'group' | 'direct'; id } | undefined`；迁移用它们判定既有键是否属于 `from` 方案，缺解析器的方案在入口拒绝。
- `@deepseek-ai/dsh-im` 主入口不导出 `imSessionsDomain`，其 `src/sessions.ts` 带参数属性、运行时类型擦除无法加载，因此 `dsh-im-kit` 镜像一份 `im_sessions` 域声明（name / version / 表名 / 字段同官方 0.2.3-alpha.3，只声明 `sessions` 表，`looseObject` 保留其余字段）。存储域按记录写入，未声明的 `deliveries` / `resets` 表不受触碰；上游升版时 open 以 version-mismatch 失败，不静默。
- 同一 `DomainFacility` 上 `im_sessions` 只能打开一次：`remapChatKeys` 必须在 IM 宿主打开该域之前运行，即维护模式（先停用 IM 行再迁移）。
- `WecomBot` 声明 `inject = ['satori', 'http']`，与官方 `LarkBot` 的 `@Inject('http')` 同义：无声明时 cordis 属性代理读 `ctx.http` 直接抛错。
- displaced 的结构化标记：适配器以 `new PlatformError('fatal', message, { code: IM_DISPLACED_ERROR_CODE })` 把接管失败留在 `bot.error`，宿主状态投影用 `isDisplacedError` 识别，不依赖消息措辞（当前只有企微适配器产生该标记；飞书多客户端分流事件，没有被踢下线的概念）。

## 7. 业务插件契约

### 7.1 `@yootun/dsh-im-router`

`inject = ['im']`；`ctx.on('im/message', …)` 常规顺序（在 `im-session-commands` 之后）。配置：

```yaml
fallback: ignore            # ignore | default-dispatch
rules:
  - id: default
    sources: [lark-team, wecom-main]  # 成员 * = 任意已准入来源（准入仍由 im 宿主把关）
    bots: []                # 适用 bot id（挂载适配器注册的 <方案>:<主键> id）；空 = 任意 bot
    chats: []
    users: []
    scope: both             # p2p | group | both
    groupPolicy: mention    # mention | all
    composition: { agentPreset: standard, provider: yootun, model: deepseek-v4-flash, cwd: /absolute/workspace }
    output: yootun-card
    delivery: steer         # steer | followup | inject
    sessionKey: conversation # conversation | oneshot
    locale: zh                # zh | en，路由失败回复文案的语言
```

流程：未命中（`!message.addressed` 且 `groupPolicy: mention`、来源/bot/聊天/用户/范围不匹配）按 `fallback` 处置：`ignore` 直接返回 `{ kind: 'ignored', reason }` 短路，宿主默认分派器看不到该消息；`default-dispatch` 调用 `next()` 交给瀑布流后面的监听器。`sources` 成员 `*` 表示任意已准入来源；`bots` 按完整 bot id 或平台主键（末个冒号后的远端 id）比对，同主键、不同 id 方案的适配器替换零改动迁移。命中 → `imKit.ensureConversation({ key: 'conversation:' + chat.key 或 'oneshot:' + message.key, owner: 'yootun-im-router', composition, bindings: [{ chat: chat.key, writable: source.writable, home: true }], output, ephemeral: sessionKey === 'oneshot', meta: { ruleId } })` → `event.deliver(sessionId, { mode: delivery, header: '<im-chat key="<chat.key>" source="<source.id>" type="<chat.ref.type>" user="<sender.id>" />' })` → 返回 `{ kind: 'handled', by: 'yootun-im-router', sessions: [sessionId] }`。`composition` 引用失效由宿主 `ensure()` 或投递 admit 期抛错；路由捕获后用 `event.reply()` 回一条可读错误再重新抛出（fails loud），消息记录保持待处理。规则 `id` 重复、`sources` 为空、`composition` 缺字段在 Config 加载期拒绝。

> 2026-12-07 更新：默认工作目录条款由 `im-bot-workspace-layout` 实施单调整。`defaultCwd` 现在是工作区根，机器人默认目录为 `<根>/<平台>/<应用 id 安全化>`；显式 `composition.cwd` 仍优先，注册表在启动迁移后、upsert 提交后与挂载前创建派生目录。

托管会话审批策略（真机联调修复轮 4 回写，2026-12-01）：配置 `approval`（`ask` | `never`，默认 `never`）。IM 聊天里没有审批应答者，`ask` 下需审批的工具调用会让轮次停在占位卡直到 `/stop` 或重启（真机实证）；`never` 让每次询问确定性拒绝，模型收到明确说明后转告用户。实现在 `agent/created`（创建与恢复都发）上钉：经 `ctx.get('approval')` 机会读取审批服务，仅对 `ctx.im.sessions.get(agent.id)` 命中的托管会话、且当前策略不是目标值时 `setApprovalPolicy(agent.session, 'never')`；官方 `permission-presets` 在同一事件上以 `{ prepend: true }` 先钉初始值，本覆盖因此是最后一条 `approval/policy` 事件。非托管会话、`ask`、无审批服务的装配均零动作。聊天内审批卡桥接另立工单，落地时把默认改回 `ask`。

### 7.2 `@yootun/dsh-im-output-card`

`inject = ['im']`；`imKit.registerOutput(ctx, { id: 'yootun-card', begin })`。`begin(activity, io)`：`io.stream()` 无参打开流（官方 per-turn IO 已自动以 `activity.trigger` 作 quote/thread，`StreamOptions` 没有 `quote` 字段），首帧 `placeholder`（默认「正在处理…」）；`update(activity, change)`：按活动快照重绘整张卡——`'tool'` 的工具行（`showTools` 为 true 时）、`'delta'` 的助手文本、`showReasoning` 时的推理行；无增量超过 `probeIntervalMs`（默认 2 分钟，最小 1000）发一次探测刷新——因流式调度器对与已发布负载相同的内容按 noop 跳过，探测刷新在正文下追加一行「仍在处理…（n）」/「Still working… (n)」，真实增量到达即复位计数；`end(activity)`：`done` 只保留最终文本，`cancelled` 标注已停止并保留已生成部分，`error` 给出可读错误；流从未打开或 `close()` 失败时 `io.send()` 补发终态。配置：`showTools`（默认 false）、`showReasoning`（默认 false）、`probeIntervalMs`、`placeholder`、`locale`（zh | en）。

元素类型（真机联调修复轮 2 回写，2026-12-01）：每次 `update` / `end` 发布 `h('message', …元素)`，元素按来源分型——助手文本为 `<markdown>` 元素（`h.markdown`，源码为 GFM，由 `im-markdown` 展开为普通元素、再由各平台模式原生渲染：飞书 card JSON 2.0 的 `markdown` 组件按标题 / 列表 / 表格 / 代码块分块，企微 markdown 方言），多个 text 段以空行拼接；工具行为一份列表语法的 `<markdown>`；占位、已停止、出错原因、探测行、推理行为纯 `text` 元素（平台对纯文本逐字转义，错误原因里的 `*` / `|` 不会被解析成结构）。只用纯 `text` 承载助手文本会让平台把全部 markdown 语法按字面显示（M1 实施缺口），不得回退。

### 7.3 `@yootun/dsh-im-bots`

`inject = ['im', 'credentials']`，`isolate: { http: im }`。注册表 `$DSH_HOME/yootun/im/bots.json`（经 `dsh-workbench-host-kit` 原子写，加载期同步读，损坏或版本不符即加载失败）：`{ schemaVersion: 1, bots: [{ id, platform: 'lark' | 'wecom', appId | botId, secretRef, label, enabled, createdAt, composition? }] }`，只存 `secretRef`；`composition` 存覆写，缺省字段由 Config 的组合默认值补齐（`defaultAgentPreset` / `defaultProvider` / `defaultModel` / `defaultCwd`，默认 `standard` / `yootun` / `deepseek-v4-flash` / `$DSH_HOME/yootun/im/workspace`；默认工作区在加载期以 0700 创建，配置了 `defaultCwd` 的部署自负目录）。记录无 `model` 覆写时，组合的 `provider` / `model` 跟随 DSH 默认模型（`ctx.get('agentDefaultModel')?.currentSelection()`，可选读取，服务缺席回落 Config；自身有 `provider` 覆写时保留），组合在会话创建时固定，改配置只对新会话生效。状态响应增量：顶层 `revision`（进程内单调计数，每次注册表提交 +1，不落盘）与 `workspaceDir`（生效的默认工作目录），bot 行可选 `composition`（记录覆写原样回传，空覆写省略）；三者对旧客户端为未知字段，无害。凭据经 `ctx.credentials.resolve(secretRef)`，写序「凭据 → 注册表提交（失败回滚凭据）→ 挂载重载」，预检到提交整段持有写串行链（与挂载链分开，并发同主键 upsert 不会互删凭据，草稿内重复主键唯一不变量），换主键的更新必须带 secret。对每个 `enabled` bot 用 effect 动态挂载目录表里的适配器：`ctx.effect(async () => { const fiber = await ctx.plugin(impl, config); …; return async () => fiber.dispose() })`（`ctx.plugin()` 返回 Fiber 而非 disposer，字面 `ctx.effect(() => ctx.plugin(…))` 不可用），重载即销毁旧 effect 再挂新，单 bot 挂载失败记入自身 fatal 不拖垮其他 bot；与 patch 中 env 驱动的静态行互斥，加载期对同指一个 bot 的静态行与注册表绑定告警（目录项 `envKey`）。适配器类只来自 `src/catalog.ts`：`platform → { impl, config(bot, secret), fields, envKey? }`——`fields` 是绑定表单与 upsert 校验的字段投影（主键在前、secret 在后），`envKey` 是静态行读取的环境名，纯表成员不含分支；飞书映射为 `LarkBot` 的 `{ platform: 'feishu', appId, appSecret, cardStreaming: true, callbacks: true }`，企微映射为 `WecomBot` 的 `{ botId, secret }`；切换官方企微适配器时只改这一条目录项。状态：订阅适配器 `login-*` 事件投影 `status` / `error`，displaced 按 `@yootun/dsh-im-kit` 的 `IM_DISPLACED_ERROR_CODE` 结构化识别，displaced 与 fatal 写入 `$DSH_HOME/yootun/im/state.json` 并经同源路由 `GET /api/desktop/yootun/im/status` 暴露（注册方式参照 `yootun/plugins/dsh-managed-mcp/src/status-route.ts` 随 `webServer` 可用性注册），响应里的 `platforms: [{ id, fields: [{ key, secret }] }]` 是目录的 UI 投影（飞书 `appId` / `secret`，企微 `botId` / `secret`），永不携带 secret。路由语义：POST upsert 的 `secret` 创建必填、更新可选（缺省保留已存凭据），`composition` 可选且只收四个已知键（更新缺省保留既有覆写），`label` 缺省取主键值、`enabled` 缺省 `true`；POST delete 幂等，先 unset 凭据再提交注册表；写路由内部故障以 500 `internal_error` 收敛并在调用点记日志（凭据服务错误只记错误名）。状态只经内存与状态文件流转，不写 session。进程内写面 `yootunImBots`（`ctx.provide`，`{ upsert(request), remove(id) }`，与两条写路由的 action 是同一函数）供扫码建应用落盘；状态响应的 bot 行携带 `principal`（主键值，非 secret），设置页据此构造补权限链接。

规则提供者 `yootunImRules`（`ctx.provide`，接口 `{ list(): RouterRule[] }`，`RouterRule` 来自 `@yootun/dsh-im-router`）：每个启用 bot 一条 `sources: ['*']` + `bots: [目录派生的平台 bot id]`（目录条目 `botId(principal)`：飞书 `lark:<appId>`、企微 `wecom:<botId>`；路由按完整 id 或平台主键比对，适配器替换同主键零改动迁移）、`scope: 'both'`、`groupPolicy: 'mention'`、`composition` 为注册表覆写合并 Config 默认值、`output: 'yootun-card'`、`delivery: 'steer'`、`sessionKey: 'conversation'` 的规则；规则按 bot 匹配、不依赖准入来源 id（准入仍由 im 宿主的 sources 规则把关）；`dsh-im-router` 每条消息先读提供者再回退静态 `rules`（提供者在前），禁用的 bot 与目录缺条目的记录不出规则（后者的挂载本就以 fatal 收场，空 `bots` 会让死记录的规则抢走别的 bot 的消息），注册表变更下一条消息即生效；提供者首次读取对准入来源探测一次，im 宿主没有 `yootun-all` 来源即记一条警告（提示检查 `im` 行 sources 准入面，不打断加载与路由）。

### 7.4 `@yootun/dsh-client-ui-im`

client 插件，注册设置页分区「消息渠道」，按平台组织（交互参照 dsh-im，视觉走 `packages/client/ui-theme` 令牌与 `ui-primitives` 组件）：平台 tab 行（飞书 / 企业微信，带官方 logo 与绑定计数，右侧「n / m 在线」；官方 `SegmentedControl` 的 `label` 契约为 `string` 不接受段内 logo，故按原型自绘 tablist，`role=tablist/tab`、`aria-selected`、方向键 / Home / End 漫游、roving tabindex 逐条对齐官方语义）→ 当前平台的接入动作（飞书：`Button primary` 扫码接入 + `Button outline` 手动接入；企业微信：仅手动接入，能力表无 create）→ 手动接入内联展开（嵌套组 R16 + module 填充；字段来自 `GET …/im/status` 的 `platforms`，verify 先行）→ 扫码面板内联替换动作条（二维码 + 三步说明 + 过期倒计时；`succeeded` 收起并刷新）→ 「已接入的机器人」：每个机器人一张设置卡（R20 + `settings-card-stroke`；logo 头像、`label`、脱敏 principal（前 7 + `••••` + 后 4）、`StateDot` 五态（在线 / 连接中 / 离线 / 被接管 / 失败）、非在线且启用时的原因行、`Button outline sm` 补权限（仅 `repairSupported` 平台）与 `Button ghost sm` 解绑；仓库 Button 无 danger 变体）→ 卡内「常用配置」：工作区行（生效 `composition.cwd ?? workspaceDir`，行内编辑 `Input` + 「选择目录」（`ctx.uiWorkspace.pickDirectory()`，按调用 / 渲染时刻延迟读取服务））与模型行（首项「跟随 DSH 默认」，其余为 `ctx.remote.session.modelCatalog()` 目录，选中写 `provider` + `model` 两覆写，跟随则两键均不写；保存 = upsert `{ id, platform, principal, label, enabled, composition }`，更新不需 secret）→ 平台空态卡。状态与扫码轮询器随分区挂载创建、卸载销毁（注册期共享实例被卸载 dispose 后再打开永不再拉取，是真机「解绑 / 扫码后仍显示旧机器人」的根因）；解绑成功乐观移除该行并 `refresh()`，手动绑定成功与扫码 `succeeded` 同样 `refresh()`；状态 / 扫码 GET 带 `cache: 'no-store'`，pull 在途时跳过本次 tick。所有文案走类型化字典与 `t`，英文 sentence case；平台字面量只出现在 `locales.ts`（文案）与 `platform-art.tsx`（平台显示资产，平台中立扫描豁免同口径）。仓内 client 包引用带 `/client` 子路径。实现参照 `yootun/packages/dsh-client-ui-access/src` 与 `packages/client/ui-settings-*`。

### 7.5 `@yootun/dsh-im-feishu-setup`

飞书扫码建应用与增量补权限直连官方 SDK 公开的设备授权协议（RFC 8628；`@larksuiteoapi/node-sdk` 1.64.0–1.77.0 的 `registerApp` 线协议，不引入 SDK——它用模块级 axios 实例，无法经 `ctx.http` 下发超时 / 代理策略且不含状态机）：`POST https://accounts.feishu.cn/oauth/v1/app/registration`，`action=begin`（`archetype=PersonalAgent`、`auth_method=client_secret`、`request_user_info=open_id`）返回 `verification_uri_complete` / `device_code` / `expires_in` / `interval`，`action=poll` 以 HTTP 400 + JSON 携带 `authorization_pending` / `slow_down` / `access_denied` / `expired_token`，成功回传 `client_id` / `client_secret` / `user_info`（`tenant_brand: lark` 时后续 poll 改打 `accounts.larksuite.com`，只切一次）。验证链接 = `verification_uri_complete` + `from=sdk` + `source=node-sdk/<source>` + `tp=sdk` + `addons`（`JSON → gzip → base64url` 的 `{ preset: false, scopes, events, callbacks }`）+ 模式参数（create → `createOnly=true` 与应用预设 `name` / `desc`；repair → `clientID=<appId>`，二者互斥）。所有请求经 `ctx.http` 可调用形态（自行解码 400 体）并带 `timeout`；验证链接交给设置页前经 `assertLauncherUrl`（https、启动页主机、无端口凭据、`tp` 恰一、`addons` 恰一非空、无 `{{}}` 占位、repair 的 `clientID` 等于目标且无 `createOnly`）。

`RegistrationMachine` 一次只跑一个尝试：`idle | starting | qr_ready | polling | saving | succeeded | expired | cancelled | error`；`slow_down` 间隔 +5 秒；`settled` 守卫让被取代 / 取消 / 到期的尝试忽略在途答复且不再武装定时器；到期定时器按 `expires_in`；成功先清二维码再进 `saving` 执行落盘回调；时钟可注入，定时器 `unref` 并在终态清除。落盘：先 `verifyFeishuApp`（公开 API `tenant_access_token/internal` + `bot/v3/info`）取应用名作 label（失败回落 appId 并 warn），再 `yootunImBots.upsert({ platform: 'lark', principal: { key: 'appId' }, secret, label, enabled: true })`（创建与修复都写，同主键就地更新）；repair 的 `client_id` 必须等于目标 `appId`，否则 `app_mismatch` 不落盘。快照与错误只带固定码（`access_denied` / `expired_token` / `registration_failed` / `credentials_callback_failed` / `app_mismatch` / `invalid_credentials` / `bot_unavailable` / `verify_failed`），响应原文与 secret 不进任何错误消息；协议 / 校验的底层错误经 `onError` 与路由 `onInternalError` 记服务端日志（预期终态不记）。

路由（同源，随 `webServer` 可用性注册，信任判定与 64 KiB 体上限沿用 `dsh-im-bots` 口径）：`GET /api/desktop/yootun/im/setup` → `{ schemaVersion: 1, platforms: [{ id: 'lark', modes: ['create', 'repair'] }], attempt: 快照 | null }`；`POST …/im/setup/start`（`{ platform, mode, appId? }`，repair 的 `appId` 须匹配 `^cli_[A-Za-z0-9]+$`，重复 start 取代前一次）；`POST …/im/setup/cancel`；`POST …/im/setup/verify`（`{ platform, appId, secret }` → `{ valid: true, name?, openId?, activated? } | { valid: false, reason }`，不落盘）。Config：`accountsDomain` / `larkAccountsDomain` / `requestTimeoutMs`（默认 15000，经 `ctx.http` 的 `timeout` 下发）/ `source` / `appName` / `appDesc` / `extraTenantScopes`。权限清单以官方 `adapter-lark` 实际调用的 API 推导并逐项对照开放平台文档核实：`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message:send_as_bot`、`im:message:readonly`、`im:message.reactions:write_only`、`im:resource`、`im:chat:readonly`，事件 `im.message.receive_v1`，回调 `card.action.trigger`；不申请 `im:message.group_msg`（全群消息敏感权限；群聊历史工具随之不可用，运维可经 `extraTenantScopes` 追加）、Slash 面板与 CardKit 权限（列为不做 / 不适用）。

设置页的「扫码接入」区块按 `GET …/im/setup` 的 `platforms` 数据驱动（组件不含平台字面量）：平台下拉 → 「扫码创建并绑定」；进行中每 1 秒轮询、页面隐藏即停；二维码用 `qrcode.react` 的 `QRCodeSVG` 本地渲染（禁止把验证链接发给第三方二维码服务）+ 链接 + 剩余秒数 + 状态文案；取消；`succeeded` 触发机器人列表刷新；每个已绑定且平台支持 repair 的 bot 行有「补权限」按钮；手动绑定表单提交前先调 `verify`，失败就地显示原因且不保存。升级核对：端点属 SDK 内部协议，升级时对比新版 SDK `registerApp` 区段（新包 README「升级」节）。

### 7.6 `@yootun/dsh-im-reactions`

`inject = ['im']`；配置 `enabled`（默认 true，关闭时不订阅）。订阅 `im/activity`：`start` 时经 `ctx.get('satori').bots[trigger.chat.bot]` 取 bot，仅当 bot 同时实现 core `Bot` 的可选方法 `createReaction` / `deleteReaction`、且其 `platform` 在 kit 的 `WORKING_REACTIONS` 表内才动作（企微两者皆无 → 零动作；缺一会留下撤不掉的处理中表情，故要求齐全）；目标为 `MessageRef { id: messageIdOf(trigger.key), chat: trigger.chat.ref }`，先加 `running`（飞书 `THINKING`）。`end` 时先撤 `running`，再按终局加 `done`（`DONE`）/ `error`（`ERROR`），`cancelled` 只撤不加。同一（触发消息, 轮次）的调用串成一条 promise 链——轮次在毫秒内结束时撤除不得跑到添加之前；链结束即清理表项。所有表情调用 fire-and-forget：失败只记一条服务端 warn（同一轮次至多一条），绝不抛进事件发射方、绝不阻塞或改变轮次。表情 key 是平台目录常量，住 kit 表；插件源码不含平台字面量（在 `platform-neutral` 扫描清单内）。飞书需开通「添加 / 删除表情回复」（`im:message.reactions:write_only`；扫码建应用已申请，手动绑定的应用由运营者开通）。官方宿主已把机器人自己的表情从入站 `reaction-added` 过滤，无自循环。

### 7.7 `@yootun/dsh-im-approval`

`inject = ['im']`；配置 `enabled`（默认 true）、`approvers`（`sender` 默认：只有触发消息的发送者可点；`chat`：准入聊天内任何用户，官方 `users` 白名单已兜底）、`timeoutMs`（默认 300000，最小 10000，超时按拒绝收场）、`locale`。应答者以 `{ prepend: true }` 注册 `approval/request` 瀑布（先于根上其它应答者——官方 typert 网关会把无 UI 客户端的托管 agent 请求永久挂起）：非托管 agent 一律 `next()`；托管会话取可写主绑定聊天，经 `imKit.stream` 发卡（标题、工具、原因、超时提示为纯 `text`，按钮对 `h('button', { type: 'action', id, data: 'allow' | 'reject' })` 共用一个 uuid id）。触发发送者取 `ctx.im.sessions.trigger(sessionId)`，回退主绑定最近一条存储消息，皆缺时退化为任何人可点并记 warn。收场：点击（`im/button` 按 id 认领，`approvers: sender` 下非发送者忽略）→ `allowed-once` / `rejected`；超时 → `rejected`；`req.signal` 中止（`/stop`、轮次取消）→ `cancelled`；插件卸载 → 在途全部 `cancelled`。同一请求只收场一次；先 resolve 审批让工具继续，再异步把卡改为结果文案（失败只记 warn）。fail-closed 边界：无可写主绑定、发卡打开失败 → `unavailable`，不放行。与路由的配合：产品 patch 给 `yootun-im-router` 行覆盖 `approval: ask`（否则 `never` 在派发前短路，桥接收不到请求）；两行同插同撤。展示面（真机联调修复轮 6）：工具显示名取工具定义 `description` 首句（在首个全角/半角括号、冒号、句号处截断，2–30 字），取不到回退去掉 `mcp__<server>__` 前缀的短名；操作人姓名经 `ctx.im.members(chat)` 名册反查（点击回调只有 `open_id`；按聊天缓存 10 分钟，最多 3 页），查不到姓名时不显示操作人（不回退平台 id——真机单聊名册查无此人），且先放行工具再异步改卡。配色只能在飞书固定按钮类型里选（无自定义色值，yootun 界面的黑色主按钮无法复现）：批准 = 蓝色实心（`primary_filled`）、拒绝 = 灰色（`default`），与飞书「主操作 + 次操作」惯例一致；标题条请求卡 `orange`、已批准 `green`、已拒绝 `red`、取消 / 超时 `default`。

## 8. 组合接线

唯一官方目录内联改动（登记 `inline-changes.md` #12）：`apps/desktop/src/project-manager.ts` 的 `DESKTOP_BUNDLES` 改为 `[...WEB_PROFILE.bundles, '@deepseek-ai/dsh-im-bundle', '@yootun/dsh-bundle-yootun']`；若 `apps/desktop/scripts/prepare-package-set.ts` / `pack-local-packages.ts` 的打包闭包不会带入官方 `@deepseek-ai/dsh-im-bundle`，把必要改动一并纳入 #12 并更新其测试夹具。

yootun bundle patch 增量（`@yootun/dsh-bundle-yootun` 的 `dependencies` 必须列出每个裸插件名）。`im` 行是同 id 覆盖行（整体替换官方 im-bundle 对应行的 config）：profile patch 若再覆盖本行，必须整段照抄（含 `tools` 与 `media`），只改 `sources` 会让 `tools` / `media` 丢失：

```yaml
- id: im
  config:
    sources:
      - { id: lark-team, bot: lark:cli_example, chats: [oc_example], users: [ou_operator], writable: true }
      - { id: wecom-main, bot: wecom:aibVGv7Iexample, writable: true }
    media: { source: { file: false, internal: false } }
    # readOnly 不注册 im_send / im_reply（避免与渲染器正文卡重复，真机实证）；publishFiles 放开 im_send_file（模型可把工作区文件发成图片 / 视频 / 文件，飞书 mp4 内嵌可播放、其余为文件卡片）
    tools: { readOnly: true, publishFiles: true, fileDir: .dsh/im }
- id: im-feishu
  disabled: !!js "!process.env.DSH_FEISHU_APP_ID"
  config:
    platform: feishu
    appId: !!js process.env.DSH_FEISHU_APP_ID
    appSecret: !!js process.env.DSH_FEISHU_APP_SECRET
    cardStreaming: true
    callbacks: true
- insert:
    - id: im-wecom
      name: '@yootun/cordis-plugin-im-adapter-wecom'
      disabled: !!js !process.env.DSH_WECOM_BOT_ID
      inject: [im]
      isolate: { http: im }
      config:
        botId: !!js process.env.DSH_WECOM_BOT_ID
        secret: !!js process.env.DSH_WECOM_BOT_SECRET
    - { id: yootun-im-bots, name: '@yootun/dsh-im-bots', inject: [im], isolate: { http: im } }
    - { id: yootun-im-router, name: '@yootun/dsh-im-router', inject: [im] }
    - { id: yootun-im-output, name: '@yootun/dsh-im-output-card', inject: [im] }
    - { id: yootun-ui-im, name: '@yootun/dsh-client-ui-im' }
    - { id: yootun-im-feishu-setup, name: '@yootun/dsh-im-feishu-setup', isolate: { http: im } }
```

`sources` 里的 `lark:cli_example` / `wecom:aibVGv7Iexample` 是示例值，由运维 patch 覆盖；产品默认 `sources` 为空（不接纳任何聊天），直到运维 patch 写入来源。以 `!` 开头的 `!!js` 表达式必须加引号（YAML 会把第二个 `!` 当作 tag），与 `packages/bundle/sdk-app/cordis.patch.yml` 的既有写法一致。

`sources` 动态化（M3）：`im.sources` 是静态配置，设置页绑定机器人后无法改写。M3 采用"通配来源 + 路由规则运行时提供者"：产品 patch 预置一条 `sources: [{ id: 'yootun-all', bot: '*', writable: true, store: 'addressed' }]`（只存 @ 消息，不扩大隐私面），准入判定上移到路由规则；路由规则本身按 bot 匹配、不依赖来源 id（注册表派生规则为 `sources: ['*']` + `bots`，静态规则的 `sources` 也可用 `'*'` 成员表达任意已准入来源），来源 id 叫什么都能路由；`@yootun/dsh-im-bots` 注册一个规则提供者服务，`@yootun/dsh-im-router` 先问提供者、再回退静态 `rules`。不走 Loader 重载 `im` 行（插件层拿不到可靠的行级重载面）。

## 9. 编码红线与工程约束

- 不改 `vendor/**`；官方目录只允许 `inline-changes.md` 登记过的改动；每阶段结束用 `git diff main --stat -- packages vendor apps docs scripts .github native benchmarks website python ':(exclude).github/workflows/yootun-*.yml'` 对账。
- yootun 包测试用 `node --test tests/*.test.ts`，源码与测试只用可擦除语法（不用 `enum`、参数属性、命名空间）；跨包引用官方包走包名（解析到已构建的 `lib/`），本包内引用用相对 `.ts` 路径。
- 不新增 `as unknown` 断言（`verify-no-unknown-casts` 基线只减不增）；不读 `ctx.root`（`verify-cordis-root`）；每个导出有 JSDoc（`verify-export-jsdoc`）；空 `catch` 必须命名错误原因；文件以单个换行结尾；无 `TODO` 残留。
- 平台细节不上浮：`dsh-im-router`、`dsh-im-output-card`、`dsh-im-bots`、`dsh-client-ui-im` 的 `src/` 不出现 `wecom` / `lark` / `feishu` 字面量与平台分支，由 `platform-neutral.test.ts` 断言；两处精确豁免——`dsh-im-bots/src/catalog.ts`（目录表，用例另行断言其不含 `if (` 与 `switch (`）与 `dsh-client-ui-im/src/client/locales.ts`（用户可见文案字典）；其余文件零容忍。
- 注册即 effect：事件监听、输出渲染器、动态挂载的插件都经 `ctx.effect` / `ctx.on` 返回释放函数。
- README 命名 `README.md` 必须配对 `README.zh.md`（`verify-translation-pairing`）；yootun 文档用 `OVERVIEW.md` 命名索引。

## 10. 健壮性与安全要求

| 故障 | 要求 |
|---|---|
| 被另一部署踢下线 | `displaced` 状态（适配器以 `IM_DISPLACED_ERROR_CODE` 结构化标记，宿主不按消息措辞识别），`displacedBackoffMs` 退避，`error` 日志，状态路由红灯；5 分钟内不重连 |
| 鉴权失败 | `fatal`，停止重连，设置页指引重新生成 Secret |
| intake 失败 | 不丢帧：保留待处理帧按宿主 `retryIntervalMs` 重试；`msgid` 幂等 |
| 媒体 URL 过期 | intake 期同步下载解密；失败标注 `[资源已过期]` 不中断消息 |
| 流式卡 10 分钟硬关 | `rotateAfterMs` 停刷新；`846608` → `limit` → core resend；终态不可变 |
| 频控 | 按会话令牌桶 + 串行队列；超限 `rate-limit` 让 core 降级 |
| 回复窗过期 | 先被动后主动；`not-found` 重试一次主动推送 |
| 进程重启 | 宿主持久化投递与回执幂等；未完成流式卡由平台 10 分钟自动结束 |
| 未知帧 / 字段缺失 | 占位文本或丢弃并 `warn`，不抛出到事件循环 |
| 凭据 | 只存 `ctx.credentials`；日志脱敏；`cordis.yml` 的 `!!js process.env` 仅开发与服务器部署 |
| 准入 | `sources` 白名单；大群 `writable: false` + `store: 'addressed'`；`compat_info` 来源默认拒绝 |
| 传输 | 仅 `wss://`；`allowInsecureWs` 显式放开 |
| 审批 | 托管会话经 `yootun-im-approval` 在聊天里出批准 / 拒绝卡片（真机联调修复轮 5，见 7.7）；桥接缺席时路由 `approval: never` 自动拒绝，二者同插同撤 |

## 11. 内核升级兼容与官方适配器切换

升级清单与切换手册见 [im-feishu-wecom.md](im-feishu-wecom.md) 第 2.3 节与 [upstream-sync.md](../../upstream-sync.md) IM 附录。原则：门面而非直接调用；能力探测缺失时明确降级（缺 `outputs` → 渲染器禁用并 `warn`；缺 `im` → 插件不加载并 `error`）；不新增持久化格式；实验性退出预案为复制 `im` + `im-session-commands` 为 `@yootun/dsh-im-host`。

## 12. 参考实现索引

| 用途 | 路径 |
|---|---|
| 适配器结构与流式驱动 | `vendor/im/adapter-lark/src/{bot,ws,send,prepare,errors,decode}.ts`，`vendor/im/core/src/stream.ts`（`createEditDriver`） |
| markdown 模式模板 | `vendor/im/adapter-lark/src/modes/{post,shared}.ts` |
| 卡片按钮与回调 | `vendor/im/adapter-lark/src/modes/card.ts`，`src/ws.ts`（`answerCardAction`） |
| conformance 与假适配器 | `vendor/im/core/src/testing/{conformance,corpus,fake}.ts` |
| 长连接测试的占位 socket | `vendor/im/adapter-lark/tests/ws.spec.ts` |
| Loader 组合测试模板 | `packages/experimental/im-bundle/tests/loader-composition.spec.ts` |
| 宿主 API 与 intake | `packages/experimental/im/src/{api,intake,sessions,outputs}.ts` |
| yootun 插件范式 | `yootun/plugins/dsh-managed-mcp/src/{index,status-route,supervisor}.ts`，`yootun/packages/dsh-workbench-host-kit/src` |
| 企微协议参考 | `/home/ubuntu/repo/dsh-im/src/channels/wecom/{wecom-bridge,stream-supervisor,wecom-controller,wecom-cards}.mjs` |
| 飞书扫码建应用参考 | `/home/ubuntu/repo/dsh-im/src/channels/feishu/{registration-manager,repair-manager,plugin-controller}.mjs` |
