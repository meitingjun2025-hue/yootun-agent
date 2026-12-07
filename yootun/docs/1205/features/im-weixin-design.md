# 微信 ClawBot 通用接入 设计规格

状态：定稿（2026-12-05，复审通过，进入实施）｜ 适用分支：`feat/yootun-im-weixin`（基于 `main`）｜ 上游实施单：[im-weixin.md](im-weixin.md) ｜ 阶段工单：[im-weixin-work-orders.md](im-weixin-work-orders.md) ｜ UI demo：[浅色全页](assets/im-weixin/ui-demo-light.png)、[深色扫码](assets/im-weixin/ui-demo-dark-setup.png)、[深色列表](assets/im-weixin/ui-demo-dark-list.png)

本文是实施智能体与开发同事的唯一技术依据：路线、包契约、微信 iLink 协议、适配器模块契约、业务插件契约、组合接线、UI 规格、编码红线、健壮性与安全要求、待核实事实与核实方法。**本文未覆盖的事实以源码为准**：宿主行为读 `packages/experimental/im/src/*.ts`，适配器范式读 `yootun/packages/dsh-im-adapter-wecom/src/*.ts` 与 `vendor/im/adapter-lark/src/*.ts`，微信协议读 `/home/ubuntu/personal/projects/dsh-im/src/channels/weixin/*.mjs`（本机检出的 main：v5.11.0 之后 10 个提交，2026-12-04；只读，不修改、不另下载）。实施中发现本文与源码不符，以源码为准并在交付报告「与设计规格的偏差」一节列出，不自行发明约定。

## 0. 阅读指引

| 读者 | 必读 |
|---|---|
| 实施智能体 / 开发同事 | 全文；开工前另读根目录 `AGENTS.md`、[yootun/AGENTS.md](../../../AGENTS.md)、[plugin-ui-ux-standard.md](../../plugin-ui-ux-standard.md)、[test-type-safety-standard.md](../../test-type-safety-standard.md) |
| 验收人 | 第 1、2、11、12 节与[实施单](im-weixin.md)第 5 节 |
| 复审人 | 全文；重点看第 3、5、7、12 节的契约与「待核实」表 |

事实来源标注约定：带文件路径与行号的陈述是 2026-12-05 对源码的核对结果；标「待核实」的是外部平台事实（见第 12 节），核实前按表中「核实前的实现」一列开发。

## 1. 目标、范围与路线

### 1.1 目标

把微信 ClawBot（腾讯官方 iLink 协议）作为第三个 IM 平台接入 yootun-agent，复用飞书、企业微信已经在跑的「注册表 → 动态挂载适配器 → 每 bot 一条路由规则 → 托管会话」链路。业务人员每开发一个客户，就在设置页扫一次码、填一个客户名称，多一个机器人；下一条消息即生效；规模 20–50 个 bot。

本期接入后，微信 bot 与飞书、企微 bot 同等待遇：部署默认预设与模型、独立工作目录、每个聊天一个持续会话、`/new` 与 `/clear` 可重置。

### 1.2 做

- 新写微信适配器 `@yootun/cordis-plugin-im-adapter-weixin`（HTTPS 长轮询、扫码绑定协议、媒体加解密、typing），结构对照企微适配器。
- 新写微信扫码接入插件 `@yootun/dsh-im-weixin-setup`（状态机 + 同源路由 + 落盘），结构对照飞书扫码插件。
- 新写文本输出渲染器 `@yootun/dsh-im-output-text`（id `yootun-text`，终稿一次发送）。
- 既有包增量：适配器目录加微信条目；注册表记录增加两个可选平台字段；路由规则增加规则级审批策略；设置页增加微信平台入口、客户名称输入、配对码输入与按平台取词的文案；工作进度指示插件增加 typing 能力探测；门面库增加微信键方案。
- 组合接线：`@yootun/dsh-bundle-yootun` 的 patch 与 `dependencies` 增量。

### 1.3 不做

- 视频创作预设、逐 bot 工具白名单、文字确认、失败中文映射、余额查询 —— 图片 / 视频 MCP 契约到位后另立实施单（衔接点见第 15 节）。
- 微信群聊：iLink 群消息的字段与准入机制未核实（第 12 节 T4），本期只接私聊。
- 微信「手动接入」表单：凭据（bot_token）与接入点只由扫码成功响应给出，手动录入无从校验。
- 设置页启停开关、机器人改名：现有设置页没有这两个入口，本期不新增。
- 被另一部署接管的检测（displaced）：同凭据多客户端并存时服务端的行为未核实（第 12 节 T5），本期不宣称。
- 语音消息发送、出站原生视频消息：iLink 出站没有语音与视频消息类型，视频以文件发送。
- 服务端 headless 常驻部署。

### 1.4 路线

站在 DSH 原生 IM 框架之上接入，不引入 `@xmanrui/dsh-im` 作运行时依赖。dsh-im 只作协议参考：其微信实现用自家的 harness 客户端直连 DSH，不经 `ctx.im`；yootun 把同样的协议实现放进 Satori 适配器，由现有路由、注册表、设置页体系承载。官方开源的 `Tencent/openclaw-weixin` 是协议的上游出处，协议常量跟随它（第 13 节）。

| 层 | 内容 | 变更频率 | 隔离手段 |
|---|---|---|---|
| L1 平台协议 | `@deepseek-ai/cordis-plugin-im-core` 的 `Adapter` / `Mode` / `Bot` / `Session` / `PlatformError`，`@deepseek-ai/satori-element` | 低 | 只依赖 vendored 类型；conformance 与 goldens 锁行为 |
| L2 IM 宿主 | `@deepseek-ai/dsh-im`：`ctx.im.*`、`im/message`、`im/activity`、`ImSessions`、`ImOutputRenderer` | 高（experimental） | `@yootun/dsh-im-kit` 门面 + 能力探测 |
| L3 DSH 核心 | `ctx.credentials`、`ctx.http`、`ctx.webServer`、`@deepseek-ai/dsh-home-paths` | 中 | 门面只暴露用到的方法 |
| L4 profile 组合 | 官方 `im-bundle` 行、yootun bundle patch | 中 | 引用官方 bundle 不复制行；组合契约测试 |

## 2. 包清单与依赖方向

| 包 | 目录 | 状态 | 职责 | 依赖 |
|---|---|---|---|---|
| `@yootun/cordis-plugin-im-adapter-weixin` | `yootun/packages/dsh-im-adapter-weixin` | 新增 | 微信 ClawBot Satori 适配器：长轮询、入站解码、出站发送、媒体加解密与上传、typing、文本模式、运行态文件 | peer `@deepseek-ai/cordis`、`@deepseek-ai/cordis-plugin-http`、`@deepseek-ai/cordis-plugin-im-core`、`@deepseek-ai/satori-element`；dep `@deepseek-ai/schemastery`、`@deepseek-ai/dsh-home-paths`、`@yootun/dsh-workbench-host-kit`（运行态文件原子写）；不依赖 `dsh-im-kit`（本期不做接管检测，用不到 displaced 标记常量；bot id 由目录表经 `weixinKeyScheme.bot` 给出） |
| `@yootun/dsh-im-weixin-setup` | `yootun/plugins/dsh-im-weixin-setup` | 新增 | 扫码接入：状态机、四条同源 `setup` 路由（独立路径前缀 `/api/desktop/yootun/im/weixin/setup*`）、落盘回调 | `@yootun/dsh-workbench-host-kit`（`permitted`）、`@yootun/dsh-im-bots`（`yootunImBots` 服务与 `UpsertRequest` 类型）；peer `@deepseek-ai/cordis-plugin-http`、`@deepseek-ai/dsh-credentials` |
| `@yootun/dsh-im-output-text` | `yootun/plugins/dsh-im-output-text` | 新增 | `ImOutputRenderer`（id `yootun-text`）：轮次终态一次发送 | `@yootun/dsh-im-kit`；类型 `@deepseek-ai/dsh-im` |
| `@yootun/dsh-im-kit` | `yootun/packages/dsh-im-kit` | 改动 | 增加 `weixinKeyScheme` | 不变 |
| `@yootun/dsh-im-router` | `yootun/plugins/dsh-im-router` | 改动 | 规则级审批策略 | 不变 |
| `@yootun/dsh-im-bots` | `yootun/plugins/dsh-im-bots` | 改动 | 目录微信条目与规则投影、记录两个可选字段、upsert 保留缺省平台字段 | 不变 |
| `@yootun/dsh-client-ui-im` | `yootun/plugins/dsh-client-ui-im` | 改动 | 微信平台显示资产与文案、客户名称表单、配对码输入、扫码面板按平台取词、按平台的失败文案 | 不变 |
| `@yootun/dsh-im-reactions` | `yootun/plugins/dsh-im-reactions` | 改动 | 轮次进度指示增加 typing 能力探测 | 不变 |
| `@yootun/dsh-bundle-yootun` | `yootun/packages/dsh-bundle-yootun` | 改动 | patch 增两行，`dependencies` 增三个包 | 不变 |

依赖方向只能自上而下：业务插件 → `dsh-im-kit` → `@deepseek-ai/dsh-im`；业务插件不得 import 任何适配器包 —— 唯一例外是 `dsh-im-bots/src/catalog.ts`（平台目录表，纯表）。`dsh-im-weixin-setup` 是平台专属插件（与 `dsh-im-feishu-setup` 同类），源码可以出现平台字面量，不在平台中立扫描范围内。

`@yootun/*` 包版本沿用 `0.2.2-rc.5`；新包的 `package.json`、`tsconfig.json`、`tsdown.config.ts` 分别对照 `yootun/packages/dsh-im-adapter-wecom/` 与 `yootun/plugins/dsh-im-feishu-setup/` 的同名文件。

## 3. 身份、聊天键、准入与 referrer 约定

- 微信 bot id 固定 `weixin:<ilink_bot_id>`，`platform` 为 `weixin`，`adapter` 名为 `weixin`，`selfId` 为平台 `ilink_bot_id`（扫码成功响应的 `ilink_bot_id`，注册表记录的 `botId`）。`ilink_bot_id` 的字符形态不做假设，只要求非空字符串。
- 聊天 id 只有一种：私聊 `user:<ilink_user_id>`，`ChatRef.type` 为 `direct`。`ImChatKey` 形如 `weixin:<ilink_bot_id>|user:<ilink_user_id>`。
- 门面库增加 `weixinKeyScheme`（[keys.ts](../../../packages/dsh-im-kit/src/keys.ts) 的 `KeyScheme` 接口）：`bot: (id) => 'weixin:' + id`，`chat.group` 抛错（本期无群聊），`chat.direct: (id) => 'user:' + id`，带 `parseBot` / `parseChat` 解析器（`group:` 前缀解析结果照常返回，迁移工具需要反向判定）。
- 准入：每个微信 bot 对应一个完成扫码的微信用户（绑定人，`ilink_user_id`）。适配器默认只接纳绑定人发来的私聊消息；其他发送者的消息在解码前丢弃，不进入宿主、不存储、不回复，计数 `ignoredSenders` 供测试观测。部署可经 Config `admit.allowFrom` 追加发送者 id。原因：微信 bot 是客户专属入口，平台侧非绑定用户能否私聊未核实（第 12 节 T2），默认收紧。
- 入站 `referrer` 是适配器私有 JSON，带版本号：`{ v: 1, kind: 'message', messageId, userId, contextToken? }`。出站只信任 `v === 1` 的 referrer；其他值视作无 referrer。
- 出站发送带上 referrer 的 `contextToken`（没有 referrer 时用适配器内存里该用户最近一次入站的 `contextToken`）。微信用 `context_token` 关联回复上下文；没有上下文的主动发送可能被服务端以 `ret=-2` 拒绝（dsh-im 真机记录，第 4.7 节）。
- 托管会话键由路由器按 `conversation:<chat.key>` 生成，与其他平台同一规则。

## 4. 微信 iLink 协议（适配器实现依据）

来源：dsh-im（`@xmanrui/dsh-im`，MIT；本机检出 v5.11.0 之后 10 个提交的 main，2026-12-04）的 `src/channels/weixin/weixin-api.mjs`（968 行）、`weixin-runtime.mjs`、`weixin-controller.mjs`、`state-store.mjs`；上游出处是腾讯官方开源仓库 `Tencent/openclaw-weixin` 附带的协议文档。本节字段名、端点、默认值逐项对照过源码。

### 4.1 通用约定

| 项 | 值 |
|---|---|
| 协议 | HTTPS + JSON；每个 bot 一个接入点 `baseUrl`，默认 `https://ilinkai.weixin.qq.com/`，扫码成功响应的 `baseurl` 可能给出其他 host |
| 接入点校验 | `https`，host 为 `weixin.qq.com`、`*.weixin.qq.com`、`wechat.com`、`*.wechat.com` 之一，端口空或 443，无用户名密码，无 query 与 hash，路径以 `/` 结尾（缺尾斜杠时加载期补齐，注册表 `endpoint` 有无尾斜杠都可）；不满足即抛错，不降级到 http |
| 请求头 | `iLink-App-Id: bot`；`iLink-App-ClientVersion: <(2<<16)\|(4<<8)\|6 的十进制>`；鉴权请求另有 `content-type: application/json`、`AuthorizationType: ilink_bot_token`、`Authorization: Bearer <bot_token>`、`X-WECHAT-UIN: <每次请求随机生成一个 4 字节无符号整数，取其十进制文本再 base64>` |
| 请求体公共字段 | `base_info: { channel_version: '2.4.6', bot_agent: '<产品名>/<版本>' }` |
| 超时 | 普通请求 15 秒（`sendmessage`、`getuploadurl` 等非长轮询、非短档请求；发送与取上传地址同一档）；长轮询（二维码状态、消息同步）35 秒；二维码申请、`getconfig`、`sendtyping`、`notifystart`、`notifystop` 10 秒 |
| 业务错误 | 响应体 `ret` 或 `errcode` 非 `0` / `'0'` 即拒绝；已知码：`-14` 凭据失效（`stale-token`），`-2` 消息被拒（`prepare failed`，常见于无上下文的主动发送或额度用尽）。其余码按错误消息语义分类（5.11） |
| 传输错误 | `http-error`（带 HTTP 状态）、`network-error`（没有任何响应）、`timeout`、`invalid-response`（响应体不是 JSON） |

协议常量（`channel_version`、客户端版本编码、`bot_type`）是源码常量，不做 Config；升级跟随方式见第 13 节。`bot_agent` 是 Config 字段（部署可改产品名），默认值形态沿用 dsh-im 已验证可用的 `DeepSeekHarness/1.1.0` —— 服务端是否校验该字段未核实（第 12 节 T10）。

### 4.2 绑定（扫码）

| 步骤 | 请求 | 响应 |
|---|---|---|
| 申请二维码 | `POST ilink/bot/get_bot_qrcode?bot_type=3`，不鉴权，**固定发往源码常量默认接入点**（不随 `scaned_but_redirect` 改写：请求体携带本机凭据，只能发往默认接入点），体 `{ local_token_list: [本机已存的 bot_token，最多 10 个] }` | `{ qrcode, qrcode_img_content, errcode? }`；`qrcode` 是轮询令牌，`qrcode_img_content` 是 `https://` 微信域名的扫码地址 |
| 轮询状态 | `GET ilink/bot/get_qrcode_status?qrcode=<qrcode>[&verify_code=<配对码>]`，不鉴权，35 秒长轮询 | `{ status, ... }`，状态见下表 |

| `status` | 含义 | 处理 |
|---|---|---|
| `wait` | 等待扫码 | 继续轮询 |
| `scaned` | 已扫码，等待确认 | 继续轮询，快照 `detail: 'scanned'` |
| `need_verifycode` | 需要配对码 | 进入 `awaiting_input`，等用户在设置页输入配对码后带 `verify_code` 继续轮询 |
| `confirmed` | 绑定成功 | 响应带 `bot_token`、`ilink_bot_id`、`ilink_user_id`、`baseurl`；落盘 |
| `expired` | 二维码过期 | 终态 `expired` |
| `verify_code_blocked` | 配对码多次错误 | 终态 `error`，错误码 `verify_code_blocked` |
| `scaned_but_redirect` | 已扫码，接入点切换 | 记录 `redirect_host`，后续轮询改打新接入点，状态视为已扫码 |
| `binded_redirect` | 该微信账号已绑定过 | 不返回新凭据，也不返回主键，本机无从判定对应哪条记录 → 终态 `error`，错误码 `already_bound`（文案不区分本机是否已有该账号的记录） |

二维码有效期：客户端按 5 分钟兜底，服务端返回 `expired` 为准；过期后重新申请即可，每次申请是独立的一次尝试。`local_token_list` 的用途是让服务端识别本机已绑定的账号；是否必须传未核实，传已知 token 无副作用。

### 4.3 接收

| 步骤 | 请求 | 响应 |
|---|---|---|
| 启动通知 | `POST ilink/bot/msg/notifystart`，鉴权，体 `{ base_info }` | `errcode` 非 0 即失败；`-14` 为凭据失效 |
| 消息同步 | `POST ilink/bot/getupdates`，鉴权，体 `{ get_updates_buf, base_info }`，35 秒长轮询 | `{ ret, msgs: [...], get_updates_buf }`；请求超时按「空批、游标不变」处理 |
| 停止通知 | `POST ilink/bot/msg/notifystop`，鉴权 | 失败只记警告 |

入站消息字段（`msgs[]` 每项）：

| 字段 | 用途 |
|---|---|
| `message_id` | 消息 id（64 位整数的字符串形式）；缺失时回退 `client_id`；两者皆缺则丢弃并告警 |
| `from_user_id` | 发送者的 `ilink_user_id` |
| `message_type` | 值为 `2` 表示机器人自己发出的消息，跳过 |
| `item_list[]` | 内容项：`type: 1` `text_item.text` 文本；`type: 2` `image_item` 图片；`type: 3` `voice_item.text` 语音转写；`type: 4` `file_item { file_name, len, media }` 文件；`type: 5` `video_item` 视频；带 `ref_msg` 的项是引用消息 |
| `context_token` | 回复上下文凭证，出站回复时原样带回 |
| `seq` / `create_time_ms` | 批内排序键；时间缺失时用消息 id 高位解码的毫秒时间戳回退 |
| `run_id` | 平台运行标识，本实现不使用 |

### 4.4 发送

| 内容 | `item_list` 项 | 说明 |
|---|---|---|
| 文本 | `{ type: 1, text_item: { text } }` | 单条上限 1800（dsh-im 按 JS 字符串长度 `.length` 计）；超长按换行优先切分，切点早于上限的 60% 时直接在上限处切 |
| 图片 | `{ type: 2, image_item: { media, mid_size } }` | `media_type: 1`；`mid_size` 是 AES 填充后的字节数 |
| 文件 | `{ type: 4, file_item: { media, file_name, len } }` | `media_type: 3`；视频以文件发送，保留 `.mp4` 文件名 |

外层体：`{ msg: { from_user_id: '', to_user_id, client_id, message_type: 2, message_state: 2, item_list, context_token?, run_id? }, base_info }`。`client_id` 形如 `yootun-weixin-<uuid 或确定性摘要>`；iLink 不按 `client_id` 去重。

文本发送只对 `network-error` 重试（间隔 400 毫秒、1200 毫秒，同一 `client_id`）：`timeout`、`http-error`、业务拒绝都可能已经送达。媒体发送不重试最终那一步：结果不确定的失败（`timeout`、`http-error`、传输失败）由 `classify()` 归为 `published: 'unknown'`，宿主输出登记处据此记 `uncertain` 回执（dsh-im 参考实现称 `artifact-delivery-uncertain`）；`published: 'no'` 的失败记 `failed`。残余风险：`network-error` 也可能是请求已到达、只是响应没回来，而 iLink 不按 `client_id` 去重，重试会造成极少数重复发送；适配器 README 写明这一点，不做额外去重。

### 4.5 媒体

出站三步（每个文件独立）：

1. `POST ilink/bot/getuploadurl`，体 `{ filekey: <16 字节随机 hex>, media_type, to_user_id, rawsize, rawfilemd5, filesize: <AES 填充后大小>, no_need_thumb: true, aeskey: <16 字节随机 key 的 hex>, base_info }` → `{ upload_full_url | upload_param }`。
2. 向 CDN `https://novac2c.cdn.weixin.qq.com/c2c/upload` 以 `application/octet-stream` 流式上传密文：AES-128-ECB、PKCS#7、分片 64 KiB 逐片加密；`content-length` = 填充后大小；`redirect: 'error'`；空闲 60 秒无进展即中止（每加密一片重置计时，中止的是停止进展的上传而不是慢而稳定的传输）；空闲超时、5xx 与传输失败进入下一次尝试，总共最多尝试 `media.uploadRetries`（默认 3）次，4xx 与缺少 `x-encrypted-param` 响应头是确定性拒绝、不重试；响应头 `x-encrypted-param` 是下载参数。
3. 发送消息，`media: { encrypt_query_param: <下载参数>, aes_key: <key 的 hex 再 base64>, encrypt_type: 1 }`。

出站地址校验：`upload_full_url` 必须是 `https://novac2c.cdn.weixin.qq.com/c2c/upload`，无端口、无用户名密码；地址携带的 fragment 在使用前清除；校验不过抛 `invalid-response`，不换用其他地址。`upload_param` 形态时自行拼该地址并带 `encrypted_query_param` 与 `filekey`。两个形态都没有 → `invalid-response`。

入站图片 / 文件 / 视频都带 `media` 与密钥：下载地址是 `https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=...`（或 `media.full_url`，必须是同一 host 且路径以 `/c2c/` 开头）；密钥取 `aeskey`（32 位 hex）或 `media.aes_key`（base64，解码后 16 字节，或 32 字节 hex 的 ascii）；解密 AES-128-ECB。下载跟随重定向禁止，host 固定，响应体有大小上限（Config `media.maxInboundBytes`）。

### 4.6 typing

| 步骤 | 请求 | 响应 |
|---|---|---|
| 取票据 | `POST ilink/bot/getconfig`，体 `{ ilink_user_id, context_token?, base_info }` | `{ typing_ticket, ret? }` |
| 发状态 | `POST ilink/bot/sendtyping`，体 `{ ilink_user_id, typing_ticket, status, base_info }` | `ret` 非 0 即拒绝；`status` 1 = 开始输入，2 = 停止 |

刷新节奏沿用 dsh-im：默认每 5 秒刷新一次；任一步失败后 60 秒内不再重试；票据失效（发送被拒）后丢弃票据并重新获取。票据有效期与服务端频率上限未核实（第 12 节 T7）。

### 4.7 平台限制常量与主动推送约束

| 限制 | 值 | 来源 |
|---|---|---|
| 单条文本 | 1800 字符 | dsh-im `DEFAULT_WEIXIN_MAX_MESSAGE_CHARS` |
| 上传分片 | 64 KiB | dsh-im `WEIXIN_CDN_UPLOAD_CHUNK_BYTES` |
| 上传空闲超时 | 60 秒 | 同上 |
| 二维码有效期 | 5 分钟（客户端兜底） | dsh-im `QR_TTL_MS` |
| 主动消息额度 | 用户发完一条消息后，机器人连续发送约 10 条即被服务端拒绝（`ret=-2`），用户再发一条后恢复；10 条是一次真机观测值，不是平台承诺 | dsh-im `docs/方案/Issue-151-微信主动投递复现与修复记录.md` |

主动推送约束对设计的直接影响：

- 回复必须在响应用户消息的同一轮内发出。延迟任务、后台任务、定时任务的结果推送在微信里不可靠 —— 本期文本渲染器只在轮次终态发送，不分段刷中间态。
- 一轮回复的条数要省，且有预算：长回复按 1800 字分段，每段算一条；`im_send_file` 发出的每个文件也算一条；两者共同占用单轮条数预算。预算默认 8（`limit.message.parts` 与 `send.rate.perMinute` 的默认值都不高于一次真机观测到的额度）：超出的分段在本地截断并报告，不发给服务端；预算之外仍被服务端以 `-2` 拒绝的发送归 `permission`，core 记录该次投递失败，不重试。渲染器不追加「仍在处理」探测行（卡片渲染器的做法）。预算数值随 T8 的核实结论调整。

## 5. 适配器 `@yootun/cordis-plugin-im-adapter-weixin`

### 5.1 目录

```text
yootun/packages/dsh-im-adapter-weixin/
├── package.json  tsconfig.json  tsdown.config.ts
├── src/
│   ├── index.ts        # 默认导出 WeixinBot；再导出 config/errors/poll/state/decode/send/typing/prepare/modes
│   ├── config.ts       # schemastery Config（5.2）与源码常量
│   ├── bot.ts          # WeixinBot extends Adapter（5.3）
│   ├── poll.ts         # 长轮询客户端 WeixinPollClient（5.4）
│   ├── state.ts        # 运行态文件：游标、去重、上下文凭证（5.5）
│   ├── decode.ts       # 入站消息 → Session[]，入站媒体登记（5.6）
│   ├── api.ts          # iLink 端点封装、地址校验、请求头、超时、业务错误识别（5.7）
│   ├── send.ts         # sendPayload、按会话串行队列与令牌桶、文本分段（5.7）
│   ├── typing.ts       # 输入状态：票据、刷新、退避（5.8）
│   ├── prepare.ts      # 出站三步上传、入站下载解密、satori: 内部路由（5.9）
│   ├── errors.ts       # 错误分类（5.11）
│   └── modes/text.ts   # 纯文本模式（5.10）
└── tests/
    ├── support/fake-weixin-platform.ts   # 进程内假平台（5.12）
    ├── support/weixin-crypto.ts          # 测试用 AES-128-ECB
    ├── *.test.ts                         # 5.12 清单
    └── fixtures/messages/*.json  goldens/decode/*.json  goldens/text/*.json
```

### 5.2 Config

```ts
export interface WeixinConfig {
  /** 平台 ilink_bot_id；Satori bot id 'weixin:<botId>'，selfId 同值。 */
  botId: string
  /** bot_token；role('secret')。生产由 yootun-im-bots 从 credentials 注入。 */
  token: string
  /** 接入点；默认 https://ilinkai.weixin.qq.com/。扫码成功响应的 baseurl 经注册表 endpoint 字段注入。 */
  baseUrl: string
  /** 绑定人的 ilink_user_id（准入用）；缺省时只有 allowFrom 清单内的发送者被接纳。 */
  ownerId?: string
  /** base_info.bot_agent。 */
  botAgent: string
  admit: {
    /** 是否拒绝绑定人与 allowFrom 之外的发送者。默认 true。 */
    ownerOnly: boolean
    /** 额外接纳的发送者 id。默认 []。 */
    allowFrom: string[]
  }
  poll: {
    /** 消息同步与二维码状态长轮询的单次超时。默认 35000。 */
    requestTimeoutMs: number
    /** 启动通知（notifystart）可重试错误的重试间隔。默认 [250, 1000, 3000]。 */
    startRetryDelaysMs: number[]
    /** 循环内失败退避的基数；第 n 次失败等待 base × 2^(n-1)。默认 2000。 */
    failureBackoffBaseMs: number
    /** 循环内失败退避上限。默认 300000。 */
    failureBackoffMaxMs: number
    /** 同一条消息连续 intake 失败多少次后丢弃（毒消息）。默认 5。 */
    maxIntakeRetries: number
  }
  send: {
    /** 出站请求超时。默认 15000。 */
    requestTimeoutMs: number
    rate: {
      /** 每用户每分钟发送上限。默认 8：不高于一次真机观测到的额度（4.7），T8 核实后调整。 */
      perMinute: number
      /** 每用户每小时发送上限。默认 100。 */
      perHour: number
      /** 单用户排队上限，超出按 rate-limit 失败让 core 降级。默认 16。 */
      maxQueued: number
      /** 排队等待上限。默认 60000。 */
      queueTimeoutMs: number
    }
    /** 文本发送仅对 network-error 重试的间隔。默认 [400, 1200]。 */
    networkRetryDelaysMs: number[]
  }
  media: {
    /** 单个出站文件上限（字节）。默认 20 MiB。 */
    maxUploadBytes: number
    /** 单个入站媒体下载上限（字节）。默认 50 MiB。 */
    maxInboundBytes: number
    /** 出站上传空闲超时。默认 60000。 */
    uploadIdleTimeoutMs: number
    /** 出站上传对 5xx 与网络错误的最大尝试次数。默认 3。 */
    uploadRetries: number
    /** 入站媒体登记有效期，过期后内部路由回 404。默认 1800000（覆盖长轮次；平台下载参数的有效期未核实，T9 核实后对齐）。 */
    inboundTtlMs: number
  }
  typing: {
    /** 是否响应进度指示插件的输入状态请求。默认 true。 */
    enabled: boolean
    /** 刷新间隔。默认 5000。 */
    keepaliveMs: number
    /** 任一步失败后不再重试的时长。默认 60000。 */
    retryDelayMs: number
  }
  state: {
    /** 运行态目录；缺省 $DSH_HOME/yootun/im/weixin。 */
    dir?: string
    /** 去重消息 id 保留条数。默认 1000。 */
    seenLimit: number
    /** 上下文凭证保留的用户数。默认 100。 */
    contextLimit: number
  }
}
```

源码常量（协议规定，不进 Config）：`WEIXIN_DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com/'`、`WEIXIN_CDN_HOST = 'novac2c.cdn.weixin.qq.com'`、`WEIXIN_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'`、`WEIXIN_PROTOCOL_VERSION = '2.4.6'`、`WEIXIN_BOT_TYPE = '3'`、`WEIXIN_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6`、`WEIXIN_MAX_TEXT_CHARS = 1800`、`WEIXIN_UPLOAD_CHUNK_BYTES = 64 * 1024`、`WEIXIN_QR_TTL_MS = 5 * 60_000`（扫码插件用）、`WEIXIN_SHORT_TIMEOUT_MS = 10_000`。所有 Config 字段都是可部署变化的量；`rate` 的默认值是保守估计（平台频控上限未核实，第 12 节 T8），部署可调。

`baseUrl`、`ownerId`、`admit.*`、`rate.*` 在 Config 加载期校验：`baseUrl` 不满足 4.1 的接入点校验即加载失败（misconfiguration fails loud）；`botId`、`token` 为非空字符串（空白值拒绝，首尾空白在加载期去除）；带 `min` / `max` 约束的数值字段越界即加载失败。

### 5.3 `bot.ts`：`WeixinBot extends Adapter<WeixinConfig, WeixinModes>`

构造：`super(ctx, config, { id: 'weixin:' + botId, platform: 'weixin', adapter: 'weixin' })`；`ctx.plugin(WeixinPollClient, this)` 安装长连接客户端；定义内部媒体路由 `/messages/:msgid/resources/:index`（5.9）；`static override readonly inject = ['satori', 'http']`（与企微、飞书同口径：无声明时 cordis 属性代理读 `ctx.http` 直接抛错）；`static readonly Config = Config`。

| Adapter 成员 | 实现 |
|---|---|
| `modes` | `{ text }`（5.10） |
| `modeOrder` | `['text']` |
| `upload(ref, scope, ctx)` | `prepare.ts`：校验大小与类型 → 三步上传（4.5）→ `{ key: <媒体对象 JSON>, extra: { midSize } }`；上传失败的分类见 5.11 |
| `resourceScope()` | `botId` |
| `idempotentSend()` | `false`（平台不去重） |
| `sendPayload(payload, target, ctx)` | `send.ts`（5.7）；只接受 `direct` 聊天 |
| `editPayload` / `deletePart` | 不声明：平台没有编辑与撤回命令；core 对未声明的可选成员按不支持处理 |
| `streamDriver()` | 恒 `undefined`：core 走内置 `final` 策略，终稿一次发送 |
| `classify(error)` | `errors.ts`（5.11） |
| `getMessage` | 抛 `PlatformError('not-found', ...)`（平台无读取命令） |
| `members` | 返回 `{ data: [] }`（平台无成员命令） |
| `connect()` / `disconnect()` | 委托 `pollClient.start()` / `pollClient.stop()` |
| `decodeEvent(message, now?)` | `decode.ts`：一条入站消息 → 0 或 1 个 `Session` |
| `startTyping(target)` / `stopTyping(target)` | 可选成员（不在 core 抽象里），供 `dsh-im-reactions` 的能力探测调用（7.6）；签名见 5.8 |
| `typingActive(userId)` | 测试观测：该用户当前是否处于输入状态 |

bot 状态由长轮询客户端维护：握手完成且首批同步成功 → `bot.online()`；循环内失败 → `Status.RECONNECT`（设置页显示「连接中」）；凭据失效 → `bot.offline(PlatformError('fatal', ...))`（设置页显示「连接失败」+ 原因）。core 的 `Bot.start()` 只调用一次 `connect()`，不替非 WebSocket 适配器重连，重连完全由 `poll.ts` 的循环承担。

### 5.4 `poll.ts`：`WeixinPollClient`

一个实例随 bot 存活。对照 `WecomWsClient`（`yootun/packages/dsh-im-adapter-wecom/src/ws.ts`）的生命周期约定与 `vendor/im/core/src/ws.ts` 的 `WsClientBase` 行为，只实现 HTTP 长轮询协议。

```ts
export class WeixinPollClient {
  constructor(ctx: Context, bot: WeixinBot)
  /** 幂等；已在运行直接返回。握手失败抛 PlatformError（fatal 或 retryable）。 */
  start(): Promise<void>
  /** 幂等；中止在途请求、等待在途 intake、发送停止通知。 */
  stop(): Promise<void>
  get running(): boolean
  /** 测试观测：连续失败次数。 */
  get consecutiveFailures(): number
}
```

`start()`：

1. `running` 为真直接返回；否则 `epoch += 1`，新建 `AbortController`，`running = true`。
2. 握手：`notifystart`。可重试错误（`network-error`、`timeout`、HTTP 408 / 425 / 429 / 5xx）按 `startRetryDelaysMs` 重试；业务码 `-14` → 抛 `PlatformError('fatal', '微信登录凭据已失效，请解绑后重新扫码接入。', { code: -14 })`（固定文案，与 5.11 一致）；重试耗尽或其余错误 → 抛 `PlatformError('retryable', ...)`。两种抛出都先把 `running` 置回 false；core 的 `start()` 捕获后调用 `bot.offline(error)`，状态投影得到 `fatal` 或 `offline`。
3. 首次 `getupdates(state.cursor)` 成功（含空批）→ `bot.online()`。首次同步带运行态文件里的持久化游标（全新接入或凭据轮换后为空串），进程重启后以落盘游标续拉；首批带回的消息在 `start()` 返回前 intake，游标随批收尾落盘（M1 验收修订）。
4. 进入后台循环（不 await；循环内捕获全部异常，绝不让未处理拒绝逃到事件循环）。`bot.status` 赋值与 `bot.online()` / `bot.offline()` 会同步派发 `login-*` 事件，任一监听器抛错同样不得终止循环：状态变更处局部捕获并记 warn，循环照常继续；循环 promise 另挂兜底 `.catch` 记 error（M0 验收实测：监听器抛错会让循环从状态赋值语句拒绝）。

循环（每轮）：

```text
若 signal 已中止 → 退出
try
  response = getupdates(state.cursor)
  业务码检查：-14 → bot.offline(fatal) 并退出循环；其他非 0 → 抛 retryable
  按批处理（下文）；处理中途 signal 中止 → 不推进游标，退出；批处理返回「未完成」→ 不推进游标，consecutiveFailures += 1，走 catch 分支同样的退避后重拉（连接正常，不置 RECONNECT）
  response.get_updates_buf 是非空字符串 → state.setCursor(...) 并落盘
  consecutiveFailures = 0；bot.status 不是 ONLINE → bot.online()
catch error
  signal 已中止 → 退出
  consecutiveFailures += 1
  bot.status = Status.RECONNECT
  记 warn（节流：同一 bot 每 60 秒最多一条，含端点名、错误码、HTTP 状态；不含请求体与凭据）
  await delay(min(failureBackoffBaseMs × 2^(consecutiveFailures-1), failureBackoffMaxMs), signal)
```

批处理（串行，决定游标能否推进）：

```text
msgs 按 seq 升序（全部消息都有数值或数值字符串 seq 时），否则按 create_time_ms 升序，否则保持服务端顺序
对每条 message：
  signal 已中止 → 返回「未完成」
  message_type === 2 → 跳过（机器人自己发的）
  messageId = message_id 非空字符串，否则 client_id；两者皆缺 → warn 并跳过
  state.seen(messageId) 为真 → 跳过
  sender = from_user_id；缺失 → warn 并跳过
  不满足准入（admit.ownerOnly 且 sender 既不是 ownerId 也不在 allowFrom）→ ignoredSenders += 1，跳过
  attempts = poison.get(messageId) ?? 0
  try
    sessions = await bot.decodeEvent(message)
    对每个 session：await bot.receive(session)
    state.markSeen(messageId)；state.rememberContextToken(sender, context_token, seq, create_time_ms)；poison.delete(messageId)
  catch error
    attempts += 1；poison.set(messageId, attempts)
    attempts >= maxIntakeRetries → state.markSeen(messageId)；poison.delete；logger.error（丢弃毒消息）
    否则 logger.warn；返回「未完成」
返回「完成」
```

「未完成」时本轮不推进游标：按循环的失败退避等待后，下一轮用旧游标重拉，服务端重放这批消息，已接收的由 `state.seen` 与宿主的 `<bot>|<msgid>` 幂等共同去重，失败的那条重试。这是与 dsh-im 的刻意差异：dsh-im 把消息处理做成 fire-and-forget 后立即推进游标，进程崩溃会丢消息。

`stop()`：`epoch += 1` → 中止在途请求 → 等待在途批处理结束（批处理每条消息前检查 signal，最多等待一条消息的 intake）→ `notifystop`（10 秒超时，失败只警告）→ `running = false`。`stop()` 在途时再次调用 `stop()` 共享同一收尾；在途时调用 `start()` 先等收尾完成再挂新一代；收尾末尾仅当 epoch 未再变化才复位运行标志（M1 验收修订）。`stop()` 之后再 `start()` 必须拿到新 controller；过期循环在每次队列变更与定时器武装前校验 `epoch`（对照企微 `ws.ts` 的 epoch 约定与 `ws-stop-race.test.ts` 的用例形态）。

### 5.5 `state.ts`：运行态文件

每个 bot 一个文件，适配器独占读写，不与其他实例共享：

```text
路径：<state.dir 或 $DSH_HOME/yootun/im/weixin>/<sha256(botId) 前 16 位 hex>.json
{
  schemaVersion: 1,
  botIdDigest: string,                  // 同文件名摘要；读到不一致的文件按损坏处理
  tokenDigest: string,                  // sha256(token) 前 12 位 hex
  cursor: string,                       // get_updates_buf
  seenMessageIds: string[],             // 最多 seenLimit 条，新的在尾部
  contextTokens: { [userId]: { token: string, seq: number, messageTimeMs: number } },
  contextOrder: string[]                // contextTokens 的淘汰顺序，先进先出，最多 contextLimit 个
}
```

规则：

- 启动时读文件：不存在 → 空状态；JSON 损坏、`schemaVersion` 不是 1、`botIdDigest` 不一致 → 记 error 并以空状态启动（不中断连接；丢失的只是游标与去重列表，宿主幂等兜底）。
- `tokenDigest` 与当前 token 不一致 → 清空 `cursor` 与 `contextTokens`（凭据可能已轮换，旧游标与旧上下文不可信），保留 `seenMessageIds`，并把新摘要标记为待写（随下一次写入落盘）。
- `contextTokens` 的条目在加载时逐项校验（`token` 非空；`seq` 为空或十进制字符串；`messageTimeMs` 为空或非负有限数），不合格条目丢弃——文件内容是不可信输入，脏条目不得进入 `seq` 的 `BigInt` 比较（M1 验收修订）。
- `seq` 单调保护：同一 userId 的新 context_token 只有在 `seq` 更大（无 `seq` 时 `messageTimeMs` 更大或相等）时才覆盖；重复或更旧的 seq 忽略。`seq` 可能超出安全整数范围，按 dsh-im 的做法用精确整数比较（字符串形态先转 `BigInt`，失败则忽略更新）。
- 启动时确保目录存在：`mkdir(state.dir, { recursive: true, mode: 0o700 })`（`atomicWriteJson` 要求所在目录已存在）；失败记 error 并以无持久化状态运行，连接不中断。
- 解绑（注册表删除记录）不清理运行态文件：文件小、不含消息正文；同一微信账号重新接入时复用（凭据摘要变化会清空游标与上下文凭证）。
- 写入经 `@yootun/dsh-workbench-host-kit` 的 `atomicWriteJson`；每批处理结束、`markSeen` 批量变更后各至多写一次（批内合并），不做每条消息一次写盘。
- 文件不含 token 明文、消息正文、下载参数；`contextTokens` 是平台上下文凭证，按敏感数据处理，不进日志。

### 5.6 `decode.ts`

`decodeEvent(message, now?)` → `Session[]`。先在 bot 的媒体登记表登记媒体，再组装 content。

| `item_list[]` 项 | 处理 |
|---|---|
| `type: 1` + `text_item.text` | 文本元素；去除首尾空白后为空则跳过该项 |
| `type: 3` + `voice_item.text` | `[语音] ` 前缀 + 转写文本 |
| `type: 2` + `image_item.media` | `<img src="<内部 URL>">`；登记 `{ encryptQueryParam 或 fullUrl, aesKey, kind: 'image', expiresAt }` |
| `type: 4` + `file_item` | `<file src="<内部 URL>" name="<file_name>">`；登记 `kind: 'file'`、名字 |
| `type: 5` + `video_item.media` | `<video src="<内部 URL>">`；登记 `kind: 'video'` |
| 带 `ref_msg` 的项 | `message.quote = { id: ref.message_item.msg_id ?? '', content: 文本预览 }`；预览取 `message_item.text_item.text`，没有则 `ref.title` |
| 未知 `type` 或缺必填字段 | `<text>[不支持的消息类型 <type>]</text>` |
| `item_list` 为空或全部跳过 | content 用 `<text>[空消息]</text>` 占位，content 永不为空 |

媒体密钥解析（`aeskey` 32 位 hex，或 `media.aes_key` base64 解出 16 字节，或 32 字节 hex 的 ascii）失败时，该媒体项替换为 `<text>[媒体解密失败]</text>` 并 warn，不中断整条消息。下载地址只接受 `https://novac2c.cdn.weixin.qq.com/c2c/...`；其他地址同样替换为占位文本。

每条消息会话：

```ts
bot.session({
  type: 'message',
  id: messageId,
  timestamp: create_time_ms ?? 消息 id 高位解码的毫秒时间戳 ?? now,
  message: {
    id: messageId,
    chat: { id: 'user:' + from_user_id, type: 'direct' },
    sender: { id: from_user_id },
    content,
    mentions: { self: false, all: false, users: [] },   // 单聊恒 false；core 以 chat.type === 'direct' 得出 addressed
    time,
    quote?,                                            // 有 ref_msg 时
    referrer: { v: 1, kind: 'message', messageId, userId: from_user_id, contextToken? },
    raw: message,
  },
})
```

消息 id 高位解码（仅作时间戳回退）：id 是 16–20 位数字字符串时取 `BigInt(id) >> 22n`，结果不在 `[2020-01-01, now + 24h]` 内则弃用。

### 5.7 `api.ts` 与 `send.ts`

`api.ts` 导出 `WeixinApi` 类，构造注入 `fetch` 形态的 HTTP 面（生产是 `ctx.http` 的请求形态，测试注入假平台）。每个端点一个方法，统一经私有 `request()`：接入点校验 → 拼接端点 → 请求头 → 超时 → 响应 JSON 解析 → 传输错误归类（4.1）→ 业务错误识别（`ret` / `errcode`）。业务错误识别在 `request()` 内统一执行，任何端点都不会漏检；长轮询超时取 `poll.requestTimeoutMs`（M1 验收修订）。

| 方法 | 端点 | 备注 |
|---|---|---|
| `notifyStart()` / `notifyStop()` | `ilink/bot/msg/notifystart`、`…/notifystop` | `notifyStart`：`-14` 归 `stale-token`；`notifyStop`：任何业务拒绝（含 `-14`）归 `rejected`，调用方只告警 |
| `getUpdates(cursor)` | `ilink/bot/getupdates` | `timeout` 归一为 `{ ret: 0, msgs: [], get_updates_buf: cursor }` |
| `sendText({ toUserId, text, contextToken, clientId })` | `ilink/bot/sendmessage` | 仅 `network-error` 按 `networkRetryDelaysMs` 重试，`clientId` 不变；HTTP 200 且回包 `ret` / `errcode` 非 0 同样是拒绝 |
| `getUploadUrl({...})` | `ilink/bot/getuploadurl` | 校验响应地址（4.5） |
| `uploadCdn(url, bytes, aesKey, signal)` | CDN `/c2c/upload` | 流式分片加密、空闲超时、有限重试（4.5） |
| `sendMessageWithMedia({...})` | `ilink/bot/sendmessage` | 图片 / 文件；最终一步不重试，结果不确定单独报告 |
| `getTypingTicket({ toUserId, contextToken })` / `sendTyping({...})` | `ilink/bot/getconfig`、`…/sendtyping` | 10 秒超时 |
| `downloadMedia(url, signal)` | CDN `/c2c/download` | 禁止重定向、host 固定、大小上限 |

`send.ts`：

- payload 形态（由文本模式 `serialize` 产出）：`{ kind: 'text', text }`、`{ kind: 'image', media: string, midSize: number }`、`{ kind: 'file', media: string, name: string, size: number }`（`media` 是 `upload()` 返回的 `key`，即媒体对象 JSON）。
- `sendPayload`：`target.chat.ref.type` 不是 `direct` → 抛 `PlatformError('invalid', ...)`；`userId` 取聊天 id 去掉 `user:` 前缀；`contextToken` 取 `target.referrer`（`v === 1` 且 `kind === 'message'`）里的值，没有则取 `state.contextTokenFor(userId)`；经 `SendGate.run(userId, …)` 串行并限速后调用 `api`；返回 `SentPart { id: clientId, kind: payload.kind, time: now, referrer: { v: 1, kind: 'message', messageId: clientId, userId, contextToken } }`。
- `SendGate`：按会话一把串行队列 + 分钟 / 小时两个令牌桶，流式刷新与普通消息共用同一 gate（微信无流式，只有普通消息）；预计等待超过 `queueTimeoutMs` 或队列长度超过 `maxQueued` 抛 `PlatformError('rate-limit', …)`；队列空且令牌回满的 gate 回收。实现与企微 `send.ts` 的 `SendGate` 同构（适配器之间不互相 import；第三个适配器需要时下沉到 `dsh-im-kit`）。
- 发送前后暂停输入状态：`sendPayload` 开头 `typing.suspend(userId)`（发 `status: 2`，失败忽略），结束后 `typing.resume(userId)`（该用户仍处于输入状态才发 `status: 1`）。
- 文本超长不在 `sendPayload` 处理：分段由文本模式的 `assemble` 完成（每个分段一个 draft = 一条平台消息 = 一个 part）。

### 5.8 `typing.ts`

```ts
interface TypingTarget { chat: ChatRef }
bot.startTyping(target): Promise<boolean>   // 成功启动或已在进行 → true；禁用、非私聊、失败 → false
bot.stopTyping(target): Promise<void>       // 幂等；失败只记 warn
```

- `userId` 由适配器从 `target.chat` 解析：`type` 不是 `direct` → `startTyping` 返回 false、`stopTyping` 直接返回；是则取聊天 id 去掉 `user:` 前缀。调用方（`dsh-im-reactions`）是平台中立插件，只传 `trigger.chat.ref`，不知道前缀约定。
- 票据按 `userId` 缓存；没有则 `getconfig`（带该用户最近一次 `context_token`）。取不到票据或请求被拒 → 清票据、记 `retryAt = now + retryDelayMs`，返回 false；`retryAt` 未到不再发请求。
- 启动成功后用 `setInterval(keepaliveMs)` 重复发 `status: 1`；`unref()`；同一用户的重复 `startTyping` 复用进行中的定时器。
- `stopTyping` 清定时器并发 `status: 2`。bot `disconnect()` 时对所有进行中的用户发停止并清定时器。
- 每个用户一条 promise 链串行化调用，轮次在毫秒内结束时停止不得跑到启动之前（对照 `dsh-im-reactions` 对表情调用的处理）。
- 所有调用 fire-and-forget：失败只记一条 warn，不抛给调用方、不阻塞轮次。

### 5.9 `prepare.ts`

- `upload(ref, scope, ctx)`：类型映射 `image` → `media_type: 1`、`video` / `file` / `audio` → `media_type: 3`（`audio` 按文件发送）；大小校验（`media.maxUploadBytes`）；文件名取 `ref.meta.name`，没有则 `image` 用 `image.png`、`video` 用 `video.mp4`、其余 `file`；`ctx.fetch(ref.src, signal)` 取字节 → `rawfilemd5` → 三步上传（4.5）→ `ResolvedResource { key: JSON.stringify({ encryptQueryParam, aesKey }), extra: { midSize } }`。不设 `expiresAt`（下载参数有效期未核实，第 12 节 T9；同一轮内使用足够）。
- 内部路由 `/messages/:msgid/resources/:index`：`index` 不是纯十进制数字串（正则 `/^\d+$/`；`Number()` 会放过 `1e3`、`0x10` 与带空白的写法）→ 404；登记不存在或超 `inboundTtlMs` → 404；下载失败（传输失败、host 校验拒绝）或响应体超过 `media.maxInboundBytes` → 404 并 warn；否则 AES-128-ECB 解密 → `new Response(bytes, { headers: { 'content-type': <按文件名或类型推导> } })`。解密失败 → 500 并 warn。`Content-Type` 表沿用企微 `prepare.ts` 的 `contentTypeOf`（同构复制）。
- 入站登记表（`bot.media`，内存态，不进运行态文件）：解码时按 `msgid` 登记该消息的资产数组，下标即媒体项在该消息媒体项中的序号；同一 `msgid` 重放解码时先清旧登记再登记。每次登记后摊还清扫：登记表达到 256 条消息，或距上次清扫已满一个 `inboundTtlMs`，删除所有资产都已过期的消息；清扫以最近一次登记时刻为时钟（与 `expiresAt` 的计算同源，注入时钟与真实时钟不会不一致）。清扫只提前释放内存，读取路径无论如何按 `expiresAt` 判 404。
- 内部 URL：`bot.getInternalUrl('/messages/<encodeURIComponent(msgid)>/resources/<index>')`，前缀 `satori:weixin/<botId>/…`。

### 5.10 文本模式 `modes/text.ts`

`createWeixinTextMode()`：`Mode`，`id: 'text'`。平台只收纯文本，所有元素按「可读性优先」降级，不用 markdown 标记（微信文本是否渲染 markdown 未核实，第 12 节 T3；核实前按纯文本）。

| 元素 | 渲染 |
|---|---|
| `text` | 原文 |
| `br` | 换行 |
| `p` | 子元素渲染后，段落之间空一行 |
| `b` / `i` / `s` / `u` | 只保留子元素文本（无标记） |
| `code` | 子元素文本（行内代码不加反引号） |
| `pre` | 代码原文；不带围栏与语言标注 |
| `a` | 有文字且文字不等于地址 → `文字（地址）`；否则只输出地址 |
| `h1`–`h6` | 标题文字单独一行，后空一行；不加 `#` |
| `ul` / `ol` / `li` | marker 按 `li` 元素分配：无序用 `- `，有序从 `start`（默认 1）起每个 `li` 递增一次；内容为空或仅有媒体的 `li` 也占一个序号，`li` 之间的空白文本节点不占号。项内的其余行与嵌套列表用与 marker 等宽的缩进续行（`- ` 为 2 个空格，`1. ` 为 3 个） |
| `blockquote` | 引用内容前后各空一行，不加前缀标记（纯文本里 `>` 只是噪音） |
| `hr` | 一行 `——————`（8 个全角破折号） |
| `table` / `tr` / `th` / `td` | 每行一条记录，单元格以 ` ｜ ` 连接；首行是表头时表头行后空一行，不画分隔线 |
| `img` | 独立 `image` 部件（`ctx.resource('image', src)`） |
| `file` / `video` | 独立 `file` 部件（`ctx.resource('file', src, { name })`），视频以文件发送 |
| `audio` | 独立 `file` 部件 |
| `button` / `select` / `check` 等交互元素 | 文本降级为按钮文字，逐行输出；按钮不可点（微信无交互回调） |
| `at` | 平台无 @ 语法，输出 `@名字` |
| 未注册元素 | 子元素文本 |

`assemble`：把根元素的子节点按顺序累积成文本块；块内累积文本超过 `WEIXIN_MAX_TEXT_CHARS` 时在最近的换行处切分（切点早于上限的 60% 则在上限处硬切，且不切开代理对），每块一个 draft；`img` / `file` 部件各自独立成 draft，前后文本各自成块，块级容器（列表项、引用、标题、表格单元格）内的媒体同样保持部件语义——列表项被媒体断开后，媒体之后的文字属于同一项并用续行缩进；表格被断开后的续块不重复表头后的空行；放不进部件流的行内位置（链接文字、按钮标签、行内标记、下拉选项）以降级报告（`dropped`）说明该媒体未发送，不静默丢弃；draft 数超过 `limit.message.parts`（默认 8）时截断并产生降级报告（`实际条数超出平台上限`）。空块丢弃；整条消息没有任何可发送内容时产生一个 draft「[空消息]」。

`limits`：`{ 'limit.text.chars': 1800, 'limit.message.parts': 8 }`。`check`：按 JS 字符串长度校验单个 draft。8 不高于一次真机观测到的主动消息额度（4.7）：单轮回复的条数预算由文本分段与 `im_send_file` 发出的文件消息共同占用，超出的分段在本轮本地截断并报告，不发给服务端。

### 5.11 `errors.ts`

| 条件 | `PlatformErrorKind` | `code` / 备注 |
|---|---|---|
| 业务码 `-14`（任意鉴权请求；`notifystop` 除外，停止通知的失败只告警） | `fatal` | `code: -14`；固定文案「微信登录凭据已失效，请解绑后重新扫码接入。」（设置页原样显示） |
| 文本超过 1800（本地校验，分段后不应出现） | `limit` | `published: 'no'` |
| 出站文件超过 `maxUploadBytes` | `limit` | `published: 'no'` |
| HTTP 413 或平台消息含「too large / size limit / 超出」 | `limit` | |
| HTTP 429 或平台消息含「rate limit / too many / 频繁」 | `rate-limit` | |
| 业务码 `-2`、HTTP 401 / 403、平台消息含「permission / forbidden / 未互动 / prepare failed」 | `permission` | 主动发送被拒的典型分类；core 据此放弃该发送并报告 |
| 平台消息含「expired / 失效 / 过期 / not exist」且不是 `-14` | `not-found` | |
| `network-error` / `timeout` / HTTP 408、425、5xx | `retryable` | `published: 'unknown'`（请求可能已到达） |
| 中止（`AbortError`） | `fatal` | `published: 'unknown'`（与企微一致：请求可能已在路上） |
| 其余 HTTP 4xx、其余业务拒绝、畸形响应 | `invalid` | 保留平台原句：`weixin <endpoint> answered <ret 或 HTTP 状态>: <消息>` |

`classify(error)`：`PlatformError` 原样透传；中止按上表；其余传输层错误 → `retryable`。日志只记端点名、错误码、HTTP 状态；不记请求体、响应体、凭据。

### 5.12 测试清单（`node --test`，文件名 `tests/*.test.ts`）

| 文件 | 覆盖 |
|---|---|
| `config.test.ts` | 默认值；越界拒绝；`baseUrl` 非法 host / 非 https / 带端口时加载失败；`botId`、`token` 空串拒绝 |
| `decode.test.ts` | 5.6 表每行至少一例（文本、语音转写、图片、文件、视频、引用、未知类型、空消息、缺 id 丢弃）；媒体项渲染内部 URL 并登记资产、媒体序号按媒体项顺序计数、重放解码替换登记；`message_id` 缺失回退 `client_id`；时间戳 id 高位回退与窗口外拒绝；content 永不为空；goldens 放 `tests/goldens/decode/*.json`，消息放 `tests/fixtures/messages/*.json` |
| `text-mode.test.ts` | 5.10 表每行一例；长文本分段（换行切、硬切、代理对不拆开）；媒体部件独立成 draft 并与文本分段共用 `limit.message.parts` 预算；块级容器内的媒体保持部件语义、行内位置出降级报告；列表 marker 按 `li` 分配（媒体断开列表后序号不跳、空项占号、媒体在项首、`li` 间空白节点不占号、媒体后的文字用续行缩进）；goldens 放 `tests/goldens/text/*.json` |
| `errors.test.ts` | 5.11 表每行 + 平台原句保留 |
| `send.test.ts` | 文本 / 图片 / 文件 payload；`contextToken` 取 referrer 与回退；每用户串行；令牌桶（第 21 次排队、超时 `rate-limit`）；gate 回收；`network-error` 重试两次后抛出、`timeout` 不重试；HTTP 200 且回包业务码非 0 在真实发送路径被识别（`-2` → permission、`-14` → fatal）；图片 payload 带 `mid_size`、文件 payload 带 `file_name` 与原始字节数 `len`；媒体最终发送一步不重试、结果不确定的失败报告为 `published: 'unknown'`；非 direct 聊天与畸形态媒体 payload 在触达平台前拒绝；`SendGate` 的排队上限、空闲回收与入队时的等待上限；发送前后输入状态暂停与恢复 |
| `prepare.test.ts` | 大小校验；三步上传请求序列（`getuploadurl` 体字段、分片密文长度与 `content-length`、`x-encrypted-param`；图片 `media_type: 1`、视频按文件 `3`）；`upload_param` 形态拼地址；上传地址校验拒绝且不触达 CDN；CDN 上传重试（空闲超时与 5xx 在预算内进入下一次尝试、4xx 立即拒绝）；取上传地址被业务码拒绝时按分类抛出；非 direct 目标在取字节前拒绝；解密（三种密钥编码）；内部路由 404 的四种来源（index 非十进制、越界、未知消息、登记过期）；入站体超过 `maxInboundBytes` → 404；下载 host 校验；登记表摊还清扫；带媒体的连接周期保持在线 |
| `poll-lifecycle.test.ts` | 握手成功；握手可重试错误按延迟重试后成功；`-14` → `fatal` 且不进入循环；重试耗尽 → `retryable`；循环内失败置 `RECONNECT` 并退避、恢复后 `online`；`stop()` 中止在途长轮询并发 `notifystop`；`stop()` 后再 `start()` 不受旧循环干扰且无遗留定时器；循环内状态派发的监听器抛错不终止循环且无未处理拒绝；重启后首个同步携带持久化游标、凭据轮换后带空游标 |
| `poll-intake.test.ts` | 批内排序；游标推进时机（完成后推进、未完成不推进且按退避重拉）；`seen` 去重；准入外发送者丢弃且不 `receive`；`message_type === 2` 跳过；毒消息达到上限后丢弃并推进；处理中 `stop()` 不推进游标 |
| `typing.test.ts` | 取票据与刷新节奏（假时钟，带该用户最近的上下文凭证）；取票据失败后 `retryDelayMs` 内不再请求、续期帧被拒即停刷新并进入退避；`stopTyping` 发 `status: 2` 且幂等、被拒只告警；发送前暂停、发送后在用户仍在输入时恢复续期；`stopAll` 停止全部并清定时器；毫秒内启停的帧顺序；禁用时返回 false 且零请求；非 direct 聊天拒绝；`disconnect` 清理；经真实 typing 服务的发送暂停与恢复 |
| `state.test.ts` | 缺文件、损坏文件、摘要不一致时的空状态启动；`tokenDigest` 变化清游标与上下文；`seenLimit`、`contextLimit` 裁剪；`seq` 单调保护（含超出安全整数的值）；原子写后文件可读 |
| `conformance.test.ts` | `runConformance` + `renderCorpus` 全绿（入口 `@deepseek-ai/cordis-plugin-im-core/testing`）；不跑流式脚本；skip 清单写死在测试文件并逐条注明原因 |

时序敏感用例一律等待确定性信号（事件已派发、请求已发出、标志位已置位），不使用固定 `sleep` 猜时长：`receive` 事件派发之后适配器还要落盘才发起下一轮同步，不加等待的同步断言能否通过取决于落盘耗时与轮询相位的重叠，在落盘延迟出现尖峰的机器上间歇失败（M1 验收修订）。时序敏感文件在 CPU 与磁盘竞争负载下连跑全过是工单完成定义的一部分；验收人另以模拟慢落盘的对照确认这类断言不依赖落盘速度。

平台中立红线用例住企微适配器包（`yootun/packages/dsh-im-adapter-wecom/tests/platform-neutral.test.ts`，扫描正则加 `weixin`、扫描目录加 `plugins/dsh-im-output-text`）；微信适配器包内不重复放一份，避免两份清单漂移（企微适配器是 bundle 的必改依赖，该用例总会运行）。

假平台 `tests/support/fake-weixin-platform.ts` 是进程内对象：经 `http/fetch` 瀑布钩子接管适配器发出的请求，按端点分发（申请二维码、轮询状态、启动 / 停止通知、消息同步、发送、取上传地址、CDN 上传与下载、取票据、发输入状态）；解析并记录每条请求的方法、路径与体；`push(message)` 把入站消息排进下一次 `getupdates` 的响应；`failNext(kind)` 让下一次请求返回指定错误（`network-error`、`timeout`、HTTP 状态、业务码）；`expireToken()` 让后续鉴权请求统一返回 `-14`；`close()` 模拟断网。`tests/support/weixin-crypto.ts` 提供测试用 AES-128-ECB 加密与三种密钥编码。

## 6. 门面 `@yootun/dsh-im-kit`

只增一项：`keys.ts` 增加 `weixinKeyScheme: KeyScheme`（第 3 节）。其余导出不变。`WORKING_REACTIONS` 表不加微信（微信没有表情回应 API，输入状态不走表情表）。

## 7. 业务插件契约

### 7.1 `@yootun/dsh-im-router`：规则级审批策略

现状：`approval` 是路由全局配置，产品 patch 设为 `ask`（给审批卡桥接用）；`never` 让每次需审批的询问确定性拒绝。微信没有按钮卡，`ask` 会让需审批的工具调用把轮次挂死（真机实证见 [飞书 + 企业微信设计规格](../../1130/features/im-feishu-wecom-design.md) 7.1），所以微信 bot 的会话必须是 `never`，而飞书、企微保持 `ask`。

增量：

- `RouterRule` 增加可选成员 `approval?: 'inherit' | 'ask' | 'never'`；静态规则 schema 增加 `approval: z.union(['inherit', 'ask', 'never']).default('inherit')`。缺省值必须是 `inherit` 而不是 `never`：schemastery 会把缺省填成具体值，路由需要区分「未声明」与「显式 never」。
- `agent/created` 钉策略时：读 `ctx.im.sessions.get(agent.id)?.meta`，`meta.ruleId` 是字符串才使用；在当前规则集（规则提供者的规则在前、静态规则在后，与消息路由同一读取顺序）里找 `id === ruleId` 的规则；`effective = rule?.approval === undefined || rule.approval === 'inherit' ? config.approval : rule.approval`；`approval.overrideOf(agent.session) === effective` 时不追加事件，否则 `setApprovalPolicy(agent.session, effective)`。找不到规则（规则已删除的旧会话）按全局配置。
- 创建与恢复都钉（现状不变）。非托管会话、无审批服务的装配零动作（现状不变）。
- 飞书、企微的目录条目声明 `approval: 'inherit'`（7.3），行为与现状逐位一致：`inherit` → `ask`。

### 7.2 `@yootun/dsh-im-output-text`（新增）

`inject = ['im']`；`imKit.registerOutput(ctx, { id: 'yootun-text', begin })`。职责：轮次终态一次发送，不分段刷中间态（原因见 4.7 的额度约束）。

```ts
Config {
  locale: 'zh' | 'en'     // 文案语言，默认 zh
  showTools: boolean      // 默认 false；true 时终稿在正文后附「已调用工具」清单
}
```

`begin(activity, io)` 返回 `ImTurnOutput`：`update` 空实现；`end(next)`：

| `next.status` | 发送内容 |
|---|---|
| `done` | `next.segments` 中 `kind === 'text'` 的文本按出现顺序以空行拼接；拼接结果去首尾空白后为空 → 不发送（模型只有工具调用、没有文本输出） |
| `error` | 已生成文本 + 空行 + `［处理出错］<next.error 或「未知错误」>` |
| `cancelled` | 已生成文本 + 空行 + `［已停止］`；已生成文本为空 → 不发送 |

发送用 `io.send(h('message', h.text(text)))`（经 core → 微信文本模式 `assemble` 分段）。发送失败直接抛给宿主的输出登记处（它记录投递失败），不吞错、不重试。`showTools` 为 true 时追加一行 `已调用工具：<名称，逗号分隔>`（去重、按首次出现排序）。

该渲染器对任何平台都可选用（飞书、企微不会用它：它们的目录条目 `output` 仍是 `yootun-card`）。

### 7.3 `@yootun/dsh-im-bots`

#### 7.3.1 目录条目（`src/catalog.ts`，纯表）

`CatalogEntry` 增加三个成员，三个平台条目都填：

```ts
/** 该平台托管会话规则里与平台相关的取值。 */
rule: {
  scope: 'p2p' | 'both'        // 微信 p2p（本期无群聊）；其余 both
  output: string               // 渲染器 id：lark / wecom → 'yootun-card'；weixin → 'yootun-text'
  approval: 'inherit' | 'ask' | 'never'   // lark / wecom → 'inherit'；weixin → 'never'
}
/** 扫码接入能力；缺席表示该平台没有扫码接入。 */
setup?: {
  route: string                          // setup 路由前缀
  modes: readonly ('create' | 'repair')[]
  label: 'required' | 'optional'         // 接入前是否必须填显示名
}
/** 是否提供手动绑定表单。 */
manual: boolean
```

| 平台 | `impl` | `config(bot, secret)` | `botId(principal)` | `fields` | `rule` | `setup` | `manual` |
|---|---|---|---|---|---|---|---|
| `lark` | `LarkBot`（不变） | 不变 | 不变 | 不变 | `{ scope: 'both', output: 'yootun-card', approval: 'inherit' }` | `{ route: '/api/desktop/yootun/im/setup', modes: ['create', 'repair'], label: 'optional' }` | `true` |
| `wecom` | `WecomBot`（不变） | 不变 | 不变 | 不变 | 同上 | 无 | `true` |
| `weixin` | `WeixinBot` | `{ botId: principalOf(bot), token: secret, baseUrl: bot.endpoint ?? undefined, ownerId: bot.ownerId ?? undefined }` | `weixinKeyScheme.bot` | `[{ key: 'botId', secret: false }]` | `{ scope: 'p2p', output: 'yootun-text', approval: 'never' }` | `{ route: '/api/desktop/yootun/im/weixin/setup', modes: ['create'], label: 'required' }` | `false` |

`fields` 对微信只列主键字段：upsert 校验与状态路由的主键投影需要它；`manual: false` 让设置页不渲染手动接入入口。`catalogPlatforms()` 的 UI 投影增加 `setup?`、`manual`、`endpoint`（无）。`dsh-im-kit` 的 `ImPlatformCatalogEntry` 同步增加 `setup?` 与 `manual`。

目录表保持无分支：`platform-neutral.test.ts` 的「不含 `if (` / `switch (`」断言继续成立；`config` 与 `botId` 是函数成员，`rule` / `setup` / `manual` 是数据成员。

#### 7.3.2 注册表记录（`src/registry.ts`）

`BotRecord` 增加两个可选字段；`REGISTRY_VERSION` 保持 1（新增可选字段，旧文件可读、新文件被旧版本读取时多余键被丢弃）：

```ts
/** 服务端在绑定时返回的接入点（https URL）；仅部分平台有。 */
endpoint?: string | undefined
/** 绑定人的平台用户 id（准入用）；仅部分平台有。 */
ownerId?: string | undefined
```

解析校验：两者出现时必须是非空字符串，`endpoint` 长度 ≤ 2048、`ownerId` 长度 ≤ 256；不合即整个注册表文件按损坏处理（加载失败）。

#### 7.3.3 upsert（`src/routes.ts`、`src/index.ts`）

- `UpsertRequest` 增加可选 `endpoint?`、`ownerId?`；`validateUpsert` 校验非空字符串与长度上限，`endpoint` 另要求能被 `new URL()` 解析且协议为 `https:`。
- 提交语义：新建记录直接写入；更新记录时**请求体缺省的字段保留既有值**（与 `composition` 的既有口径一致）：`target.endpoint = request.endpoint ?? target.endpoint`，`ownerId` 同。这样设置页保存工作目录或模型时不必带回这两个字段，也不会把它们清空。
- 服务 `yootunImBots`（`ImBotsRegistry`）增加两个只读方法：`workspaceDir(): string` 返回部署生效的默认工作目录（`defaults.cwd ?? defaultWorkspaceDir()`），供扫码插件拼接新 bot 的工作目录；`list(): readonly { platform: string; secretRef: string }[]` 返回注册表当前记录的平台与凭据引用（不含凭据明文），供扫码插件申请二维码时组装 `local_token_list`（7.5.1）。
- 状态路由每行增加可选 `endpoint`（原样透传，便于排障）；`ownerId` 不透传。`ImBotStatus`（`dsh-im-kit/src/status.ts`）同步。

#### 7.3.4 规则提供者（`src/index.ts` 的 `ruleOf`）

派生规则的平台相关取值改读目录条目：

```ts
{
  id: `bot:${principalOf(record)}`,
  sources: ['*'],
  bots: [entry.botId(principalOf(record))],
  chats: [], users: [],
  scope: entry.rule.scope,
  groupPolicy: 'mention',
  composition: compositionOf(record, defaults, ctx.get('agentDefaultModel')?.currentSelection()),
  output: entry.rule.output,
  approval: entry.rule.approval,
  delivery: 'steer',
  sessionKey: 'conversation',
}
```

飞书、企微的派生规则与现状逐字段一致（`both` / `yootun-card` / 新增的 `inherit`，行为不变）。

### 7.4 `@yootun/dsh-client-ui-im`

UI 规格见第 9 节（demo 截图与场景表）。本节是代码契约。

| 文件 | 增量 |
|---|---|
| `client/platform-art.tsx` | `GLYPHS.weixin`：`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#07C160" d="<dsh-im `WeixinLogoGlyph` 的 path>"/></svg>`；白底托品牌绿，与飞书条目同口径；模块注释里「glyph 来源」的说明同步补微信条目的出处 |
| `client/locales.ts` | 新词条见下表；`sectionIntro` 改为覆盖三平台；`en` 成对 |
| `client/routes.ts` | 平台视图增加 `setup?`、`manual?`，机器人行增加 `endpoint?`；setup 读取器与动作按平台的 `setup.route` 取路径（`startImSetup` 现在写死飞书路径，需改为入参带路径前缀）。**wire 词表同步**，漏掉任何一项 `parseImSetup` 对微信快照就返回 `undefined`，整个扫码区块显示「未加载」：`SetupStateView` 与 `SETUP_STATES` 增加 `awaiting_input`，`ACTIVE_SETUP_STATES` 加入它（轮询器据此继续拉取）；`SetupErrorCodeView` 与 `SETUP_ERROR_CODES` 增加 `qr_request_rejected`、`poll_failed`、`invalid_response`、`already_bound`、`verify_code_blocked`、`credentials_incomplete`；本文件内联的 `ImSetupView['attempt']` 增加可选 `label?`、`detail?: 'scanned'`，`parseImSetup` 同步投影这两个字段；`SetupStartInput` 的 `create` 成员增加**可选** `label?: string`（飞书调用点只传 `platform` 与 `mode`，不改）；新增 `submitImSetupCode(route: string, input: { platform: string; code: string }): Promise<SetupSubmitOutcome>`，结果四态：`ok`（200 且带快照）、`invalid`（400，服务端格式拒绝）、`conflict`（409 或应答不可解析）、`unreachable`（传输失败或其余非 200）；提交按钮只在 `invalid` 时显示格式错误文案，其余失败显示通用失败提示 |
| `client/status.ts` | `setupStatePresentation` 覆盖 `awaiting_input` 与 `detail: 'scanned'`；`botStatusPresentation` 保持平台无关，`fatal` 的平台词条由 `section.tsx` 的平台词缝（`setupWord(platform, 'stateFatal')`）在渲染层取——`status.ts` 在平台中立扫描范围内，不写平台分支 |
| `client/section.tsx` | 接入表单（`label: 'required'` 的平台）；扫码面板标题带客户名称、文案按平台取词；`awaiting_input` 时渲染配对码输入；`manual` 为假的平台不渲染手动接入按钮；判定「尝试进行中」的状态集合加入 `awaiting_input`（否则配对码面板不渲染） |
| `client/index.ts` | 注入 `submitSetupCode` 动作 |
| `tests/*.test.ts` | 见工单 M3 |

与飞书扫码区块的兼容：前端判断「哪些平台支持扫码」改为只读状态路由 `platforms[].setup`（7.3.1）；`GET /api/desktop/yootun/im/setup` 响应里的 `platforms` 字段保留，但前端不再用它判断能力（`dsh-im-feishu-setup` 源码零改动）。飞书的 poller 仍读它自己的路由前缀，微信的 poller 读 `/api/desktop/yootun/im/weixin/setup`；`section.tsx` 里 `active` 平台变化时切换 poller（随区块挂载创建、切换时释放旧的再建新的，页面隐藏即停的口径不变）。

新词条（zh 为键集源，en 跟随）：

| 键 | 中文 |
|---|---|
| `sectionIntro`（改） | 绑定飞书、企业微信或微信机器人后，聊天消息会进入托管会话并由智能体回复。 |
| `platform.weixin` | 微信 |
| `platform.weixin.hint` | 每个微信账号扫码接入一个机器人，仅完成扫码的微信用户可与之对话；二维码约 5 分钟内有效，过期后重新生成即可。 |
| `setupFormTitle` | 接入微信机器人 |
| `setupLabel` | 客户名称 |
| `setupLabelPlaceholder` | 例如：星辰传媒 · 张三 |
| `setupLabelHint` | 用于在机器人列表中区分客户，仅作显示，不会出现在对话里。 |
| `setupGenerateQr` | 生成二维码 |
| `setupQrHeading.weixin` | 使用微信扫码接入机器人 |
| `setupQrHeadingWithLabel` | 使用微信扫码接入机器人（{label}） |
| `setupStep1.weixin` | 打开微信，扫描左侧二维码 |
| `setupStep2.weixin` | 在微信页面确认绑定 |
| `setupStep3.weixin` | 返回这里等待接入完成 |
| `setupStateScanned` | 已扫码，等待确认 |
| `setupStateAwaitingInput` | 需要输入配对码 |
| `setupVerifyCodeLabel` | 配对码 |
| `setupVerifyCodePlaceholder` | 输入微信页面显示的配对码 |
| `setupVerifyCodeHint` | 微信提示需要验证时，请输入手机上显示的配对码。 |
| `setupVerifyCodeSubmit` | 提交配对码 |
| `setupVerifyCodeSubmitting` | 正在提交… |
| `setupVerifyCodeInvalid` | 配对码格式不正确，请重新输入 |
| `setupError.already_bound` | 该微信账号已接入，无需重复接入；凭据失效请先解绑再重新扫码 |
| `setupError.verify_code_blocked` | 配对码多次错误，请重新生成二维码 |
| `setupError.qr_request_rejected` | 微信拒绝了二维码申请，请稍后重试 |
| `setupError.poll_failed` | 连接微信失败，请稍后重试 |
| `setupError.invalid_response` | 微信返回了无法识别的响应，请重新开始 |
| `setupError.credentials_incomplete` | 微信返回的凭据不完整，请重新扫码 |
| `setupError.credentials_callback_failed`（复用） | 凭据保存失败，请重新扫码 |
| `stateFatal.weixin` | 连接失败，请解绑后重新扫码接入 |

客户名称校验（服务端为准，前端同规则预检）：去首尾空白后长度 1–64（按 Unicode 码点计），不含控制字符（U+0000–U+001F、U+007F–U+009F）；前端预检不通过时「生成二维码」按钮禁用；服务端不通过 → 400 `invalid_request`，前端显示通用失败提示。长度按 Unicode 码点计（`[...label].length`），前后端同一规则。不强制唯一。

### 7.5 `@yootun/dsh-im-weixin-setup`（新增）

`inject = ['http', 'yootunImBots', 'credentials']`；patch 行 `isolate: { http: im }`（与飞书 setup 同口径）。

```ts
Config {
  /** 快照固定错误文案的语言（设计规格第 10 节的中英成对；与 `dsh-im-output-text` 同口径）。默认 zh。 */
  locale: 'zh' | 'en'
  /** 二维码有效期兜底（毫秒）。默认 300000。 */
  qrTtlMs: number
  /** 申请二维码、校验接入点的单次请求超时。默认 10000。 */
  requestTimeoutMs: number
  /** 状态长轮询超时。默认 35000。 */
  pollTimeoutMs: number
  /** 轮询阶段连续传输失败多少次后判失败。默认 5。 */
  maxPollFailures: number
  /** 轮询失败后的等待。默认 [1000, 2000, 4000, 8000, 16000]，超出按下标取最后一项。 */
  pollRetryDelaysMs: number[]
}
```

#### 7.5.1 状态机（`src/state-machine.ts`，`WeixinSetupMachine`）

```ts
start(request: { label: string }): WeixinSetupSnapshot        // 取代进行中的尝试；label 已校验
submitVerifyCode(code: string): WeixinSetupSnapshot           // 仅 awaiting_input 接受；其他状态抛错
cancel(): WeixinSetupSnapshot | undefined
status(): WeixinSetupSnapshot | undefined
dispose(): void                                               // 中止在途请求并清定时器
```

状态与迁移：

```text
start ──► starting ──申请二维码成功──► qr_ready ──首次轮询──► polling ⇄（need_verifycode）awaiting_input
              │                                                  │  ↑ scaned / scaned_but_redirect：detail = 'scanned'
              │ 申请被拒 / 传输失败耗尽                            │  confirmed → saving → succeeded
              ▼                                                  │  expired → expired
            error(error=qr_request_rejected | poll_failed)       │  verify_code_blocked → error
                                                               │  binded_redirect → error(already_bound)
qr_ready / polling / awaiting_input：到期定时器先到 → expired；cancel() → cancelled
```

- 一次只跑一个尝试；`start` 先中止上一次再开新的，不阻塞。`settled` 守卫：终态之后到达的在途响应不推进状态、不再武装定时器（对照飞书状态机的同名约定）。
- 申请二维码：`local_token_list` = 本机注册表里微信 bot 的凭据 —— 经 `yootunImBots.list()`（7.3.3）取记录的平台与凭据引用，只保留 `platform === 'weixin'` 的，逐个 `ctx.credentials.resolve`，解析失败的跳过，去重后取最后 10 个。
- `qrcode_img_content` 经接入点同款校验（https、微信域名）后作为 `qrUrl`；校验不过 → `error(invalid_response)`。
- 超时保护：申请二维码与状态轮询的超时都由插件自管（私有的 `AbortController` 加定时器，不把超时交给宿主 `http`），覆盖请求与读响应体全过程——响应头已到而响应体不结束时同样在超时处归 `timeout`，读体阶段的调用方中止原样透传，不留下挂起的读体。
- 轮询：35 秒长轮询。`timeout` 按一次空答复继续；`network-error` 与 HTTP 408 / 429 / 5xx 按 `pollRetryDelaysMs` 退避，连续失败达 `maxPollFailures` → `error(poll_failed)`；HTTP 4xx → 立即 `error(poll_failed)`；未识别的 `status` → `error(invalid_response)`。
- `scaned_but_redirect`：`redirect_host` 经接入点校验后替换本次尝试的 `baseUrl`（仍要求 https 与微信域名；地址不带 scheme 时补 `https://`；不要求等于默认接入点），状态置 `polling` 且 `detail: 'scanned'`；校验不过 → `error(invalid_response)`。
- `confirmed`：先清二维码再进 `saving`；`bot_token`、`ilink_bot_id`、`ilink_user_id` 任一缺失 → `error(credentials_incomplete)`，不落盘。`baseurl` 是可选项：缺失时沿用本次尝试的当前接入点（默认接入点，或 `scaned_but_redirect` 切换后的 host）；存在时按接入点校验（不带 scheme 的先补 `https://`），校验不过 → `error(invalid_response)`。
- `binded_redirect`：`error(already_bound)`。
- 快照与错误只带固定码与固定文案（词典键）；响应原文、凭据不进任何错误消息；底层错误经 `onError` 记服务端日志（预期终态不记）。时钟、`setTimeout`、`clearTimeout` 可注入；真实定时器 `unref()` 并在终态清除。

快照：

```ts
interface WeixinSetupSnapshot {
  platform: 'weixin'
  mode: 'create'
  state: 'idle' | 'starting' | 'qr_ready' | 'polling' | 'awaiting_input' | 'saving' | 'succeeded'
       | 'expired' | 'cancelled' | 'error'
  /** 本次尝试的客户名称。 */
  label: string
  qrUrl?: string            // qr_ready / polling / awaiting_input
  expiresAt?: number        // 活动且未拿到凭据时
  remainingSeconds?: number
  detail?: 'scanned'        // polling 且已扫码
  error?: { code: WeixinSetupErrorCode; message: string }
}
type WeixinSetupErrorCode =
  | 'qr_request_rejected' | 'poll_failed' | 'invalid_response' | 'already_bound' | 'verify_code_blocked'
  | 'credentials_incomplete' | 'credentials_callback_failed'
```

配对码校验（服务端为准，前端同规则预检）：去首尾空白后 1–16 位数字或英文字母；不通过 → 400 `invalid_request`。

#### 7.5.2 落盘回调（`src/index.ts` 的 `onCredentials`）

```text
入参：{ botToken, botId, ownerUserId, baseUrl, label }
1. botToken / botId / ownerUserId 三项非空（baseUrl 已由状态机校验或回填为本次尝试的接入点）→ 否则抛 credentials_incomplete（状态机转 error，不落盘）
2. cwd = join(registry.workspaceDir(), 'weixin_' + sha256(botId) 前 16 位 hex)
   目录名不含平台主键原文（主键形态未核实，T14）；按摘要命名，避免不同主键经字符替换后同名、共用目录
3. mkdir(cwd, { recursive: true, mode: 0o700 })；失败 → 抛 credentials_callback_failed
4. registry.upsert({
     platform: 'weixin',
     principal: { key: 'botId', value: botId },
     secret: botToken,
     label,
     enabled: true,
     composition: { cwd },
     endpoint: baseUrl,
     ownerId: ownerUserId,
   })；失败 → 抛 credentials_callback_failed（注册表已完成凭据回滚）
```

> 2026-12-07 更新：第 2、3 步由 `im-bot-workspace-layout` 实施单取代。落盘回调不再拼接摘要目录、不再执行 `mkdir`、不再写 `composition.cwd`；注册表按 `<根>/<平台>/<应用 id 安全化>` 派生目录，并在 upsert 提交后创建。

同主键再次扫码（重新接入同一微信账号）：`upsert` 就地更新凭据、`endpoint`、`ownerId`、`label`；`cwd` 幂等；挂载重载后旧适配器实例销毁、新实例启动。

#### 7.5.3 路由（`src/routes.ts`）

四条同源路由，信任判定、64 KiB 体上限、405 / 403 / 503 / 400 口径与 `dsh-im-bots`、飞书 setup 路由一致；响应永不携带凭据。路径前缀来自目录条目 `setup.route`，本插件与常量一致：

| 方法与路径 | 请求体 | 成功响应 |
|---|---|---|
| `GET /api/desktop/yootun/im/weixin/setup` | 空或 `{}` | `{ schemaVersion: 1, platforms: [{ id: 'weixin', modes: ['create'] }], attempt: 快照 \| null }` |
| `POST /api/desktop/yootun/im/weixin/setup/start` | `{ platform: 'weixin', mode: 'create', label: string }` | 同 GET 的响应体 |
| `POST /api/desktop/yootun/im/weixin/setup/input` | `{ platform: 'weixin', code: string }` | 同上；非 `awaiting_input` 状态时 409 `{ status: 'error', reason: 'invalid_state' }` |
| `POST /api/desktop/yootun/im/weixin/setup/cancel` | `{}` | 同上 |

`platform` 不是 `weixin` 或 `mode` 不是 `create` → 400。路由随 `webServer` 可用性注册（`ctx.inject(['webServer'], …)`），与飞书 setup 同一写法。

### 7.6 `@yootun/dsh-im-reactions`：进度指示增加输入状态

现状：订阅 `im/activity`，轮次开始加「处理中」表情，结束撤掉并按终局加「已完成」/「出错」表情；能力探测要求 bot 同时实现 `createReaction` / `deleteReaction`。增补：

- Config 增加 `typing: boolean`（默认 `true`）。
- 能力探测：bot 同时实现 `startTyping` / `stopTyping`（5.8 的可选成员，入参 `{ chat: ChatRef }`）即调用；微信适配器只实现这一对，飞书只实现表情那一对，企微两者皆无 → 零动作。
- `start` 变更：`typing` 开启且 bot 具备输入状态能力 → `bot.startTyping({ chat: trigger.chat.ref })`；`end` 变更 → `bot.stopTyping({ chat: trigger.chat.ref })`。与表情调用同一条每轮次 promise 链、同一 fire-and-forget 口径（失败只记一条 warn，不抛进事件发射方、不阻塞轮次）。
- 插件 README 的职责表述改为「轮次进度指示：表情回应与输入状态」；源码仍不含平台字面量（在平台中立扫描范围内）。

## 8. 组合接线

`@yootun/dsh-bundle-yootun`：

- `package.json` 的 `dependencies` 增加 `@yootun/cordis-plugin-im-adapter-weixin`、`@yootun/dsh-im-weixin-setup`、`@yootun/dsh-im-output-text`（均为 `workspace:*`）。
- `cordis.patch.yml` 的 insert 块增加两行（微信适配器不设静态行：凭据只来自扫码，没有环境变量驱动的开发入口）：

```yaml
    - { id: yootun-im-output-text, name: '@yootun/dsh-im-output-text', inject: [im] }
    - { id: yootun-im-weixin-setup, name: '@yootun/dsh-im-weixin-setup', isolate: { http: im } }
```

- 官方目录零改动：本特性全部落在 `yootun/` 内，不需要在 [inline-changes.md](../../inline-changes.md) 登记。
- `im` 行、`yootun-im-router` 行、`im-session-commands` 行的既有覆盖不变；微信 bot 的消息经通配来源 `yootun-all` 准入，由注册表派生规则按 bot id 路由（与飞书、企微同一机制）。
- `im.tools.publishFiles: true` 保持：模型可经 `im_send_file` 把工作区文件发到微信（经适配器的文件上传）。

## 9. UI 规格

### 9.1 demo

| 图 | 内容 |
|---|---|
| [ui-demo-light.png](assets/im-weixin/ui-demo-light.png) | 浅色主题全页：五个场景 |
| [ui-demo-dark-setup.png](assets/im-weixin/ui-demo-dark-setup.png) | 深色主题：扫码中 |
| [ui-demo-dark-list.png](assets/im-weixin/ui-demo-dark-list.png) | 深色主题：已接入列表 |
| [web-light-1120-empty.png](assets/im-weixin/web-light-1120-empty.png) 等 30 张 `web-<主题>-<宽度>-<场景>.png` | 真实 Web 实例设置页「消息渠道」微信 tab 的截图（2026-12-06）：浅色 / 深色 × 640 / 880 / 1120 × 空态、填客户名称、扫码面板、配对码、连接失败；「在线」态卡片需真实扫码，随真机验收补齐 |

demo 的样式来源是仓库 CSS 源文件的原样内联：`packages/client/ui-theme/src/styles/base.css` 与 `design-platform.css`（主题 token）、`yootun/plugins/dsh-client-ui-im/src/client/im.module.css`（本分区既有样式）、`packages/client/ui-primitives/src/client/{Button,Input,StateDot}.module.css`（官方原子控件）。微信 logo 的 path 取自 dsh-im `plugin-src/client/channel-logos.js` 的 `WeixinLogoGlyph`，填色 `#07C160`（与 dsh-im `.dim-logoWeixin` 的品牌绿一致），在 `platform-art.tsx` 的白底托彩色 glyph 容器内显示。demo 里的二维码是占位图案，真实实现用 `qrcode.react` 的 `QRCodeSVG` 本地渲染，禁止把扫码地址发给第三方二维码服务。交互版 HTML 不入库：分区规则（[yootun/OVERVIEW.md](../../../OVERVIEW.md) 的目录表）规定 `features/assets/` 只放 PNG 与脱敏样本；需要交互预览时，按本段的样式来源与 9.2 的场景表用仓库 CSS 源文件重建。微信图形是腾讯的商标，只用于在平台选择处标识微信，不作产品标识。

### 9.2 场景与状态

| 场景 | 触发 | 界面 | 复用的样式类 |
|---|---|---|---|
| ① 空态 | 微信 tab 下没有机器人 | 动作行「扫码接入机器人」+ 空态卡（logo、`noBots`、`platform.weixin.hint`、同款按钮） | `.actions` `.empty` `.emptyTitle` `.emptyHint` `.logo` `.logoLg` |
| ② 填客户名称 | 点击「扫码接入机器人」 | 内联展开的嵌套组：标题 `setupFormTitle`、字段「客户名称」（`Input`）、`setupLabelHint`、右对齐「取消」「生成二维码」（名称为空时禁用）；表单打开时空态卡与「已接入的机器人」小节标题都不显示 | `.form` `.formLabel` `.field` `.fieldLabel` `.fieldInput` `.hint` `.formButtons` |
| ③ 扫码中 | 二维码已生成 | 二维码框 + 标题 `setupQrHeadingWithLabel` + 三步 + 倒计时行（`detail: 'scanned'` 时追加「已扫码，等待确认」）+「取消」+「无法扫码？在浏览器打开链接」；扫码面板占位期间空态卡与「已接入的机器人」小节标题都不显示（接入成功后面板收起，列表与标题照常） | `.qr` `.qrBox` `.qrHeading` `.steps` `.qrRemaining` `.qrLink` |
| ④ 配对码 | 快照 `state === 'awaiting_input'` | 扫码面板右栏在倒计时行下增加字段「配对码」（`Input`，`inputmode="numeric"`）+ `setupVerifyCodeHint` + 「取消」「提交配对码」；提交中禁用，失败就地 `role="alert"` | 同 ③ + `.field` |
| ⑤ 已接入列表 | 有微信机器人 | 机器人卡：头像、`label`（客户名称）、脱敏主键、状态灯（在线 / 连接中 / 连接失败）、原因行、常用配置（工作区、模型）、「解绑」；无「手动接入」「补权限」 | `.list` `.card` `.cardIdentity` `.cardName` `.cardPrincipal` `.cardState` `.reason` `.config*` `.cardTools` |

平台 tab 行：飞书 ｜ 企业微信 ｜ 微信，各带机器人计数徽标；右侧「n / m 在线」。tab 的顺序即目录表键序（`lark`、`wecom`、`weixin`）。

### 9.3 状态与文案映射

| 机器人状态（状态路由） | 状态点 | 文案 |
|---|---|---|
| `online` | `done`（绿） | 在线 |
| `connecting` | `ongoing`（转圈） | 连接中 |
| `offline` | `error`（红） | 离线 |
| `displaced` | `error` | 被其他设备接管，稍后自动恢复（微信本期不产生该状态） |
| `fatal` | `error` | 连接失败；微信的原因行显示适配器固定文案「微信登录凭据已失效，请解绑后重新扫码接入。」；状态标签用 `stateFatal.weixin`（「连接失败，请解绑后重新扫码接入」），其他平台保持通用词条 |
| `enabled: false` | `idle` | 已停用（现有 UI 没有产生该状态的入口，仅为状态路由兼容） |

### 9.4 无障碍、响应式、主题、国际化

- 客户名称与配对码的 `Input` 都有 `<label for>` 关联；错误用 `role="alert"`，状态行用 `role="status"`；tab 列表保持 `role="tablist"` / `role="tab"` 与方向键漫游（`PlatformTabs` 现状）。
- 按钮禁用态：客户名称为空白时「生成二维码」禁用；提交中、取消中按钮文案切换为进行时（与现有 `setupScanStarting` / `setupCancelling` 同口径）。
- 响应式：沿用 `im.module.css` 的 520px 断点（二维码面板单栏、字段单栏）；验收按 640 / 880 / 1120 三档容器目检。
- 主题：全部颜色经 `--dsw-*` token，无字面色值（平台品牌色只在 `platform-art.tsx`）；明暗双主题目检。
- 国际化：全部文案经 `locales.ts`（zh 为键集源，en 成对）；`verify-client-ui-i18n` 通过。
- 自创组件：无。接入表单与配对码输入复用既有样式类与官方原子控件，不需要走 UI 规范 8.2 的自创准入流程。

## 10. 编码红线与工程约束

- 官方目录零改动：`packages/` `vendor/` `apps/` `docs/` `scripts/` `.github/` 等一律不动；本特性全部落在 `yootun/` 内。每阶段结束用 `git diff main --stat -- packages vendor apps docs scripts .github native benchmarks website python ':(exclude).github/workflows/yootun-*.yml'` 对账，输出应为空。
- yootun 包测试用 `node --test tests/*.test.ts`；源码与测试只用可擦除语法（不用 `enum`、参数属性、命名空间）；跨包引用走包名（解析到已构建的 `lib/`），本包内引用用相对 `.ts` 路径。新增或修改被其他包引用的源码后先 `pnpm run build:artifacts` 再跑依赖方的测试。
- 不新增 `as unknown` 断言；不读 `ctx.root`；每个导出有 JSDoc（函数-like 导出带 `@param` / `@returns`）；空 `catch` 命名错误原因；文件以单个换行结尾；无 `TODO` 残留。
- 测试文件放包的 `tests/` 下、文件名 `*.test.ts`、按被测功能命名（不带章节号、用例编号、轮次号），并接入 `package.json` 的 `test` 脚本；假对象用 `satisfies` 对齐真实类型；禁止 `any`、`@ts-ignore`、`@ts-nocheck` 与两段式断言；提交前对改动包运行 `node yootun/scripts/typecheck-tests.mjs --package <包目录名>`。
- 注册即 effect：事件监听、输出渲染器、动态挂载、定时器、中止控制器都经 `ctx.effect` / `ctx.on` 返回释放函数或在 `dispose` 中清理。
- 平台细节不上浮：`dsh-im-router`、`dsh-im-output-card`、`dsh-im-output-text`、`dsh-im-bots`、`dsh-client-ui-im`、`dsh-im-reactions`、`dsh-im-approval` 的 `src/` 不出现 `wecom` / `lark` / `feishu` / `weixin` 字面量与平台分支；精确豁免三处不变（`dsh-im-bots/src/catalog.ts`、`dsh-client-ui-im/src/client/locales.ts`、`dsh-client-ui-im/src/client/platform-art.tsx`）。`platform-neutral.test.ts` 的扫描正则加 `weixin`，扫描目录加 `plugins/dsh-im-output-text`。`dsh-im-weixin-setup` 与适配器包是平台专属包，不在扫描范围。
- README 命名：包内 `README.md` 必须配对 `README.zh.md`；分区文档索引用 `OVERVIEW.md`；文档不写裸 commit hash。
- 文案 locale-owned：设置页文案全部经 `locales.ts`；适配器与 setup 插件的服务端固定文案（原因行、错误消息）中英文成对（包内 `locales.ts`），日志用英文。
- 所有可部署变化的量都是 Config 字段；协议常量、平台限制、安全不变量（接入点校验、CDN host 校验、地址不允许 http）是源码常量。

## 11. 健壮性与安全要求

| 故障 / 威胁 | 要求 |
|---|---|
| 凭据失效（业务码 `-14`） | `fatal`：适配器停止长轮询，设置页红灯 + 固定原因文案「微信登录凭据已失效，请解绑后重新扫码接入。」；不自动重试；解绑后重新扫码恢复（恢复路径待核实 T11） |
| 启动通知失败 | 可重试错误按 `startRetryDelaysMs` 重试；耗尽 → `retryable`，设置页「离线」+ 原因；重新挂载（设置页保存配置、启停）可再试 |
| 长轮询循环内失败 | 不退出循环：置 `RECONNECT`（「连接中」）、指数退避（上限 5 分钟）、恢复后 `online`；告警节流每 bot 每 60 秒一条 |
| 进程重启 | 游标、去重列表、上下文凭证从运行态文件恢复；重启后以持久化游标继续拉取，不重复处理（宿主 `<bot>\|<msgid>` 幂等 + 适配器 `seen` 双重去重） |
| 游标已推进但消息未处理完 | 设计上不会发生：整批 intake 成功才推进游标；崩溃发生在「推进游标并落盘」之后的最多重放一批，由去重吸收（T17） |
| 毒消息 | 同一条消息连续 intake 失败达 `maxIntakeRetries`（默认 5）后标记已见并丢弃，记 error，连接与其余消息不受影响 |
| 处理中途被停止（`stop`） | 每条消息处理前检查中止信号；未完成则不推进游标；`stop()` 等待在途 intake（最多一条）后发停止通知 |
| 非绑定用户发消息 | 解码前丢弃，不进宿主、不存储、不回复；计数可观测 |
| 机器人自己发的消息（`message_type === 2`） | 跳过，不进宿主，避免自循环 |
| 主动消息被服务端拒绝（`-2`） | 归 `permission`，core 记录该次投递失败并报告，不重试；渲染器只在终态发送以减少条数（4.7） |
| 频控 | 每用户串行队列 + 令牌桶；超限 `rate-limit` 让 core 降级 |
| 文本超长 | 文本模式 `assemble` 按 1800 字分段，每段一条消息；段数超过上限时截断并产生降级报告 |
| 媒体上传失败 | 取上传地址被拒 → `invalid` / `permission`；CDN 5xx 与网络错误有限重试；最终发送结果不确定 → 单独报告，不盲目重发 |
| 入站媒体下载参数过期 | 内部路由回 404，宿主把该资源标注为不可用，不中断消息文本 |
| 运行态文件损坏 / 版本不符 | 记 error，以空状态启动；连接不中断 |
| 凭据轮换 | 运行态文件的 `tokenDigest` 变化 → 清游标与上下文凭证；注册表更新时旧凭据引用解绑（现状） |
| 二维码过期 / 取消 / 重复开始 | 终态互斥；`settled` 守卫忽略终态后的在途响应；重复 `start` 取代前一次并中止其请求 |
| 配对码错误 | 用户可重新输入；`verify_code_blocked` → 终态并提示重新生成二维码 |
| 接入点 / 二维码地址 / 上传下载地址不可信 | 全部校验 https + 固定域名 / 微信域名；不接受 http、非 443 端口、带用户名密码的地址；CDN 下载与上传禁止重定向 |
| 凭据与隐私 | `bot_token` 只存 `ctx.credentials`（注册表只存引用）；`context_token` 只存运行态文件（0600）；日志不含凭据、请求体、响应体、消息正文；状态路由与 setup 响应永不回传 secret；`cordis.yml` 的 `!!js process.env` 不用于本特性 |
| 同源路由 | 信任判定、64 KiB 体上限、方法与字段校验沿用 `dsh-im-bots` 路由口径；输入校验在服务端，前端预检只是体验 |
| 被另一部署接管 | 本期不检测（T5）；文档与 README 明确「同一 bot 只能在一处运行」 |
| 多 bot 规模（50 个） | 每 bot 一个长轮询循环、一个串行 intake、一个运行态文件；无共享瓶颈；握手与退避有随机抖动避免同时重连；内存与句柄占用在 M4 以假平台 50 实例压测给出实测值 |
| 插件卸载 | 长轮询中止、定时器清除、输入状态停止、内部路由随 effect 释放；卸载期间到达的 setup 请求得到 503 |

## 12. 待核实事实与核实方法

下表每项在核实前按「核实前的实现」开发；核实结论回填本表与实施单 5.3，结论不同时按「核实后的调整点」改。

回填情况（2026-12-07）：实施单 5.2 的 R1–R21 真机验收通过（版本 `0.2.3-alpha.3.4`）。本表 T1–T18 的逐项核实结论未回填；真机验收修复轮按实测改了媒体收发三处实现（出站 `media.aes_key` 编码、入站消息 id 的百分号解码、入站下载地址优先采用 `full_url`），记录在适配器 README 媒体一节。

| 编号 | 事项 | 当前依据 | 核实方法 | 核实前的实现 | 核实后的调整点 |
|---|---|---|---|---|---|
| T1 | 配对码（`need_verifycode`）的形态与长度 | dsh-im 接口层只做非空字符串透传，提交入口校验 4–8 位数字 | 真机触发一次配对码流程，记录微信页面显示的形态 | 校验 1–16 位字母数字 | 服务端与前端校验规则 |
| T2 | 非绑定用户能否给 bot 发私聊 | 平台机制未核实；dsh-im 默认只允许绑定人 | 用另一个微信号给已接入的 bot 发消息 | 只接纳绑定人与 `allowFrom` | 是否需要更细的白名单 UI |
| T3 | 文本消息是否渲染 markdown；1800 按字符还是字节 | dsh-im 发纯文本，按 JS `.length` 计 | 发含 `**粗体**`、表格、超长中英文混排的消息各一条 | 纯文本降级；按 UTF-16 长度 | 文本模式的元素规则与 `WEIXIN_MAX_TEXT_CHARS` |
| T4 | 群聊支持与群消息字段 | dsh-im 微信实现只有私聊 | 官方协议文档 + 真机拉 bot 进群 | 不接群聊（`scope: 'p2p'`） | 目录条目 `rule.scope`、`weixinKeyScheme.chat.group`、decode 的群消息分支 |
| T5 | 同凭据多客户端并存的行为 | 未核实 | 两个进程用同一 token 启动长轮询，记录错误码与互踢表现 | 不检测 displaced | `errors.ts` 映射 + displaced 退避 |
| T6 | 二维码：服务端实际有效期；`qrcode_img_content` 是否总返回、是扫码地址还是图片；`confirmed` 是否总返回 `baseurl` | dsh-im 客户端 5 分钟兜底 | 真机观察从申请到 `expired` 的时间；抓包看响应 | 5 分钟兜底；缺字段报 `invalid_response` | `qrTtlMs` 默认值；前端渲染方式（地址 → `QRCodeSVG`；图片 → 直接展示） |
| T7 | typing：票据有效期、发送频率上限、长轮询期间持续 typing 的表现 | dsh-im 5 秒刷新、失败 60 秒退避 | 真机观察输入态持续时长与被拒情况 | 沿用 dsh-im 节奏 | `typing.keepaliveMs` / `retryDelayMs` 默认值 |
| T8 | 发送频控：每用户每分钟 / 小时上限；额度规则 | dsh-im 真机记录约 10 条后拒发 | 真机连续发送并记录首次被拒的条数与错误码 | `rate` 默认 8 / 100 | `rate` 默认值与 `errors.ts` 的频控码 |
| T9 | 媒体：出站大小上限、支持的文件类型、下载参数与入站下载地址的有效期 | dsh-im 未显式限制大小 | 真机发送 1 / 10 / 20 / 50 MB 文件与常见类型；延迟 10 分钟后重试同一下载参数 | `maxUploadBytes` 20 MiB、`maxInboundBytes` 50 MiB、`inboundTtlMs` 30 分钟 | 默认值与类型白名单 |
| T10 | `bot_agent` 是否被校验；`X-WECHAT-UIN` 是否必需 | dsh-im 每次请求都带 | 去掉任一头各发一次请求 | 沿用 dsh-im 的值与行为 | `api.ts` 请求头构造 |
| T11 | 凭据失效后解绑再扫码能否拿到新 token（恢复路径） | dsh-im 文案指引「移除后重新扫码」 | 真机让 token 失效（或在微信侧解除绑定）后重新扫码 | 文案指引「解绑后重新扫码」 | 是否需要「重新接入」入口 |
| T12 | 已绑定账号再次扫码的行为（`binded_redirect` 还是 `confirmed` + 新 token）；`local_token_list` 是否必需 | dsh-im 两种状态都处理 | 用已绑定的微信号再扫一次 | 两种状态都处理；传已知 token | 状态机与文案 |
| T13 | 业务错误码全集（额度用尽、内容违规、频控的码） | 已知 `-14`、`-2` | 官方协议文档 + 真机触发 | 按错误消息语义分类（5.11） | `errors.ts` 映射表 |
| T14 | `ilink_bot_id` / `ilink_user_id` 的字符形态 | 未核实 | 真机看状态路由的主键 | 不做格式假设；目录名经 sanitize | 主键脱敏显示与 sanitize 规则 |
| T15 | `context_token` 的有效期与是否必须 | dsh-im Issue-151：有上下文才能稳定发送 | 真机：不带上下文发送、用过期上下文发送 | 总是带最近一次上下文；持久化 | 是否需要过期清理策略 |
| T16 | token 轮换后旧游标是否仍有效 | 未核实 | 重新接入后观察首批消息 | token 摘要变化即清游标 | 是否保留游标 |
| T17 | 游标未推进时服务端是否重放消息 | 未核实（dsh-im 假设推进即消费） | 不推进游标连续拉取两次，对比消息 | 按「会重放」设计，`seen` 去重兜底 | 若不重放，改为「处理前先落盘待处理列表」 |
| T18 | 二维码状态串是否只有精确的 `need_verifycode`，还是会出现带前缀的变体 | 官方客户端按「包含 `need_verifycode`」匹配（含 `confirmed_but_need_verifycode`）；dsh-im 与本仓状态机的封闭清单都是精确匹配 | 真机触发一次配对码流程，记录 `get_qrcode_status` 返回的 `status` 原值 | 精确匹配；未识别的状态归未知状态 | 状态机的状态清单、协议常量与前端词条 |

## 13. 协议跟随、内核升级与官方适配器切换

- 协议出处与跟随：腾讯官方开源仓库 `Tencent/openclaw-weixin`（npm `@tencent-weixin/openclaw-weixin`）附带的微信后端 API 协议文档；dsh-im 的 `weixin-api.mjs` 是一份可运行的参考实现。每次上游同步（流程见 [upstream-sync.md](../../upstream-sync.md)）时核对第 4 节六张表与 5.2 的源码常量，差异记入 `upstream-sync.md` 的 IM 附录。官方仓库的核对状态（2026-12-06）：已对照其协议文档与设计规格第 4 节一次，12 项差异与验收裁决记入 `upstream-sync.md` 的 IM 附录 B.4；协议字段仍以 dsh-im 实现与真机记录为准。
- 升级核对点：`channel_version`、客户端版本编码、`bot_type`、端点名、请求头名、`item_list` 的 `type` 取值、错误码。任一变化先在假平台的 fixtures 里落一份新样本，再改实现与 goldens。
- IM 宿主升级：业务插件只经 `dsh-im-kit` 门面消费 `ctx.im`；能力缺失时明确降级（现状不变）。本特性依赖的宿主面：`im/message`、`im/activity`、`ctx.im.sessions.ensure / get`、`ImOutputRenderer`。
- 官方微信适配器出现时的切换：目录条目 `weixin` 换 `impl` 与 `config` 映射，`rule` / `setup` / `manual` 按官方能力重填；bot id 方案若不同，用 `remapChatKeys` 从 `weixinKeyScheme` 迁移（演练方式见飞书 + 企微设计规格第 11 节）。

## 14. 参考实现索引

| 用途 | 路径 |
|---|---|
| 适配器结构与模块划分 | `yootun/packages/dsh-im-adapter-wecom/src/{bot,ws,decode,send,prepare,errors}.ts` |
| 长连接生命周期、epoch 与 stop 竞态 | `yootun/packages/dsh-im-adapter-wecom/src/ws.ts`，`tests/ws-stop-race.test.ts`、`tests/ws-intake.test.ts` |
| 按会话串行队列与令牌桶 | `yootun/packages/dsh-im-adapter-wecom/src/send.ts`（`SendGate`） |
| 入站媒体登记与 `satori:` 内部路由 | `yootun/packages/dsh-im-adapter-wecom/src/prepare.ts`、`bot.ts` |
| 模式定义（`ElementRegistry`、`assemble`、`check`、`limits`） | `yootun/packages/dsh-im-adapter-wecom/src/modes/markdown.ts`，`vendor/im/core/src/{mode,registry}.ts` |
| conformance 与假适配器 | `@deepseek-ai/cordis-plugin-im-core/testing`（`runConformance`、`renderCorpus`、`streamingScripts`），用例形态见 `yootun/packages/dsh-im-adapter-wecom/tests/conformance.test.ts` |
| 进程内假平台与测试加解密 | `yootun/packages/dsh-im-adapter-wecom/tests/support/{fake-wecom-platform,wecom-crypto}.ts` |
| 扫码状态机与同源 setup 路由 | `yootun/plugins/dsh-im-feishu-setup/src/{state-machine,routes,index}.ts` |
| 注册表、目录表、规则提供者、upsert 写序与回滚 | `yootun/plugins/dsh-im-bots/src/{catalog,registry,routes,index,status}.ts` |
| 路由与审批策略钉定 | `yootun/plugins/dsh-im-router/src/index.ts` |
| 输出渲染器 | `yootun/plugins/dsh-im-output-card/src/index.ts` |
| 轮次进度指示（表情回应） | `yootun/plugins/dsh-im-reactions/src/index.ts` |
| 设置页组件与样式 | `yootun/plugins/dsh-client-ui-im/src/client/{section,routes,status,locales,platform-art,platform-tabs}.tsx`、`im.module.css` |
| 官方原子控件样式 | `packages/client/ui-primitives/src/client/{Button,Input,StateDot}.module.css` |
| 主题 token | `packages/client/ui-theme/src/styles/{base,design-platform}.css` |
| 宿主 API、intake、会话 | `packages/experimental/im/src/{api,intake,sessions,outputs,hosting,media-source}.ts` |
| IM core 的 `Bot` / `Adapter` 契约 | `vendor/im/core/src/{bot,protocol,resource,stream}.ts` |
| 微信协议参考实现 | `/home/ubuntu/personal/projects/dsh-im/src/channels/weixin/{weixin-api,weixin-runtime,weixin-controller,weixin-bridge,state-store}.mjs` |
| 微信主动推送额度实测 | `/home/ubuntu/personal/projects/dsh-im/docs/方案/Issue-151-微信主动投递复现与修复记录.md` |
| 微信 logo 素材 | `/home/ubuntu/personal/projects/dsh-im/plugin-src/client/channel-logos.js`（`WeixinLogoGlyph`） |
| yootun 包范式 | `yootun/plugins/dsh-managed-mcp/package.json`、`yootun/packages/dsh-im-adapter-wecom/{package.json,tsconfig.json,tsdown.config.ts}` |

## 15. 下一阶段衔接：视频创作身份（不在本期）

MCP 契约到位后另立实施单。已定的事实，供届时直接采用：

- 图片与视频的 MCP 都是「提交任务 + 轮询查询」两步形态（用户 2026-12-05 决定）；每次调用都是短请求，与 yootun 托管 MCP 的单次工具调用 60 秒超时（`yootun/plugins/dsh-managed-mcp/src/supervisor.ts` 的 `TOOL_CALL_TIMEOUT_MS`）不冲突。
- 生成结果必须在响应用户消息的同一轮内发出：微信主动推送有服务端额度（4.7），轮次结束后的结果推送不可靠。
- 文字确认天然跨两轮（bot 问 → 轮次结束 → 用户答「确认」→ 新轮次提交生成）；确认需要在工具层做服务端校验，不能只靠提示词。
- 「逐 bot 工具白名单」需要记录级的工具限制：当前注册表记录只持久化 `agentPreset` / `provider` / `model` / `cwd` 四个覆写键，`restrict` 只有部署级 `denyTools`（`yootun/plugins/dsh-im-bots/src/registry.ts` 的 `COMPOSITION_KEYS`）。届时作为契约增量提出。
- 失败中文描述由 MCP 的错误码映射承担，模型只转述。
- 余额查询是设想中的可选项，取决于余额接口的契约；若余额按客户维度查询，需要的是结构化的客户标识字段，不是设置页的显示名（显示名只用于列表辨认，不进入模型上下文）。
