---
description: "微信 ClawBot（iLink 协议）Satori 适配器：HTTPS 长轮询消息同步、私聊文本与媒体闭环、三步媒体上传与入站解密、输入状态、按用户发送门控、运行态文件与错误分类，供配置机器人的部署者与扩展维护本包的维护者阅读。"
kind: "package-reference"
---

# @yootun/cordis-plugin-im-adapter-weixin

[English](README.md) | 中文

## 概述

每个配置的机器人一个实例，把微信 ClawBot 的 iLink 服务变成一个 Satori bot：bot id 为 `weixin:<ilink_bot_id>`，`selfId` 等于平台 `ilink_bot_id`。长连接是 HTTPS 长轮询（`notifystart` 握手带重试、`getupdates` 批同步、停止时 `notifystop`）；一批消息只有在全部解码并接收完成后才推进游标（确认），intake 失败让整批保持未确认，平台对旧游标重放同批——运行态 `seen` 列表与宿主按消息 id 的幂等共同吸收重放。聊天只有私聊（`user:<ilink_user_id>`）；每个会话携带带版本号的适配器私有 referrer（`v: 1, kind: 'message'`），其中的 `contextToken` 随每条回复带回。准入默认只接纳绑定人与显式 `allowFrom` 清单；其余发送者在解码前丢弃并计数。媒体在两个方向都闭环：出站经三步上传（取地址 → CDN 分片加密上传 → 携媒体对象发送），入站经解码登记与 `satori:` 内部路由下载解密；输入状态（typing）按用户维持「对方正在输入」。

## 职责

- **轮询生命周期**（`src/poll.ts`）：握手对可重试传输失败按 `poll.startRetryDelaysMs` 重试；业务码 `-14` 是固定的凭据失效 fatal（bot 下线，设置页原样显示固定文案）。后台循环对失败同步置 `RECONNECT` 并指数退避（有上限），恢复后回到在线；同一条消息连续 intake 失败达 `poll.maxIntakeRetries` 后丢弃。状态变更收容抛错的 `login-*` 监听器——循环照常继续，绝无未处理拒绝。`stop()` 递增队列代数（epoch）、中止在途请求、等待在途 intake（含首批）并发出停止通知。
- **运行态文件**（`src/state.ts`）：每 bot 一个 `<sha256(botId) 前 16 位 hex>.json`，位于 `state.dir`（默认 `$DSH_HOME/yootun/im/weixin`），经 `atomicWriteJson` 原子写（0600）。承载游标、去重列表与每用户的回复上下文凭证。损坏文件、外来 `schemaVersion` 或外来 `botIdDigest` 记 error 并以空状态启动；`tokenDigest` 变化清空游标与上下文凭证、保留去重列表。文件永不含 token 明文、消息正文与下载参数。
- **解码**（`src/decode.ts`）：一条线上消息至多产出一个会话。文本与语音转写进正文；图片 / 文件 / 视频项解析密钥（三种编码）与下载地址后登记到媒体表并以 `satori:` 内部 URL 进正文，解析失败的项替换为 `[媒体解密失败]` 占位、不中断整条消息；未知类型输出占位；带 `ref_msg` 的项产出消息引用。时间戳回退到消息 id 高位内嵌时间（`BigInt(id) >> 22n`，落在可接受窗口外则弃用）。
- **发送**（`src/send.ts`）：只接受私聊；上下文凭证取 referrer，缺省回退运行态文件。每个请求经该用户一把串行队列 + 分钟 / 小时两个令牌桶；预计等待超过 `send.rate.queueTimeoutMs`（或队列达到 `send.rate.maxQueued`）按 `rate-limit` 拒绝交由 core 降级。文本仅 `network-error` 重试（`send.networkRetryDelaysMs`，同一 `client_id`）；`timeout`、HTTP 错误与业务拒绝可能已经送达，不重试。图片与文件的最终发送步骤一次发出、从不重试，不确定的结果以 `published: 'unknown'` 报告。发送前后暂停与恢复该用户的输入状态。
- **文本模式**（`src/modes/text.ts`）：所有元素按可读性降级为纯文本；`assemble` 把连续文本切成至多 1800 字符的平台消息（换行处优先、早于窗口 60% 时硬切、不拆代理对）；`img` / `file` / `video` / `audio` 各自独立成 draft，前后的文本各自成块，任何块级容器（列表项、引用、标题、表格单元格）内的媒体同样保持部件语义；确实放不进部件流的行内位置（链接文字、按钮标签、行内标记）以降级报告说明该媒体未发送。列表的 marker 按 `li` 元素分配，每个 `li` 占一个序号——内容为空或仅有媒体的项也占号，子元素之间的空白文本节点不占号；媒体之后的文字用与 marker 等宽的续行缩进。文本分段与媒体部件共同占用 `limit.message.parts`（默认 8）的条数预算，超出时本地截断并产生降级报告（微信的主动消息额度按条计，设计规格 §4.7）。
- **错误**（`src/errors.ts`）：平台应答映射到 core 分类——`-14` fatal、`-2` 与 401/403 permission、413 limit、429 rate-limit、传输失败 retryable（发布结果未知）、其余 invalid 并保留平台原句。

## 媒体

出站（`src/prepare.ts`）三步上传（取地址走普通请求 15 秒超时档；CDN 上传的空闲超时与网络错误同计重试预算——重传是对同一 CDN 对象的幂等覆盖写）：`getuploadurl` 请求体带 16 字节随机 `filekey` 与 `aeskey`（hex）、`media_type`（图片 1，其余 3）、原始大小与 MD5、AES 填充后大小、`no_need_thumb: true`；响应的 `upload_full_url` 必须是固定 CDN 上传端点（`upload_param` 形态自拼同一地址并带 `encrypted_query_param` 与 `filekey`），不受信地址一律拒绝、不降级；随后以 `application/octet-stream` 把密文按 64 KiB 分片流式上传到 CDN（AES-128-ECB、PKCS#7，`content-length` 等于填充后大小，禁止重定向），空闲超过 `media.uploadIdleTimeoutMs` 即中止，仅对 5xx 与网络错误按 `media.uploadRetries` 有限重试，响应头 `x-encrypted-param` 是下载参数。发送时媒体对象的 `aes_key` 是 32 位 hex 密钥文本的 base64（44 字符，与平台入站消息的同一形态，不是 16 字节原始密钥的 base64）。类型映射：图片走 `image` 消息（`mid_size` 是填充后大小）；视频与音频按文件发送（iLink 出站没有原生视频与语音消息类型，视频保留 `.mp4` 名）。超过 `media.maxUploadBytes` 的文件在抓取字节后按 `limit` 拒绝。

入站媒体在解码时登记（`msgid → 下载地址 + 密钥`，内存表），密钥支持三种编码（条目级 32 位 hex `aeskey`；`media.aes_key` base64 解出 16 字节；或解出 32 字节且 ASCII 是 32 位 hex）。内部路由 `/messages/:msgid/resources/:index` 先对路径里的消息 id 做百分号解码再查登记（平台消息 id 含 `@`，内部 URL 写作 `%40`），在登记的有效期（`media.inboundTtlMs`，默认 30 分钟；平台下载参数的实际有效期未核实，T9）内下载密文并解密交付：登记缺失或过期 404，下载按 `media.maxInboundBytes` 上限流式读取、超限中止，解密失败 500 并告警。下载地址优先用消息里平台给的 `full_url`（真机入站消息在 `encrypted_query_param` 之外还带 `taskid`；只带 `encrypted_query_param` 的自拼地址 CDN 返回 400）；`full_url` 缺失或不在 `https://novac2c.cdn.weixin.qq.com/c2c/…`（host 固定）时不采用，改由 `encrypt_query_param` 自拼固定 CDN 下载端点，两者都不可用则该项占位。下载禁止重定向。上传的媒体对象不设过期时间——同一轮内使用是唯一承诺的窗口。

**媒体发送的残余风险。** 出站上传对 5xx 与网络错误有限重试（上传幂等：每次重试写同一 CDN 对象）；但最终那一步 `sendmessage` 从不重试——`timeout` / `network-error` / 5xx 都可能已经送达，iLink 不按 `client_id` 去重，盲目重发会造成重复消息。失败的投递结果由错误分类以 `published: 'unknown'`（结果不确定）报告，交由 core 记录，不静默吞掉。

## 输入状态

`bot.startTyping(target)` / `bot.stopTyping(target)`（`src/typing.ts`）供进度指示插件调用；`userId` 由适配器从 `target.chat` 解析（非 `direct` 聊天直接拒绝）。票据按用户缓存，缺失时经 `getconfig` 重新获取（带该用户最近一次回复上下文凭证）；任一步失败清票据并退避 `typing.retryDelayMs`（期间不再发请求）。启动成功后以 `typing.keepaliveMs` 周期重复 `status: 1`（定时器 `unref()`）；`stopTyping` 清定时器并发一次 `status: 2`（幂等，失败只告警）。每个用户的全部操作在一条 promise 链上串行——毫秒内结束的轮次里停止不会跑到启动之前。所有调用 fire-and-forget：失败只记一条告警，不抛给调用方、不阻塞轮次。`typing.enabled` 为 false 时全部静默拒绝；`disconnect()` 停止所有进行中的指示并清定时器。发送路径在请求前后暂停与恢复指示（`suspend` 发 `status: 2`，结束后该用户仍在输入才恢复 `status: 1`）。`getconfig` 与 `sendtyping` 用 10 秒短超时档。

## 规模

多 bot 规模下的资源与稳定性有实测数据（`tests/scale.test.ts` 与 `tests/soak.test.ts`；默认规模秒级完成，与放大运行覆盖同一组断言，放大由环境变量产出数据）。

**50 实例压测**（默认即 50；`WX_SCALE_BOTS` / `WX_SCALE_MSGS` 可改）：一个进程内 Context 挂载 50 个 bot（贴近注册表动态挂载的真实形态），每个推送 20 条文本。2026-12-06 本机实测（Node 26）：总耗时约 0.8 秒；堆内存增量 10–30 MiB（GC 时机波动）；活跃句柄保持 4 个，不随 bot 数增长；长轮询并发峰值恰为 50（每 bot 一个在途同步，无共享瓶颈）；断言 1000 条消息无丢失、无跨 bot 串扰、收消息不建发送 gate、每 bot 一次回复后 gate 数为 1（每用户一个）。`SendGate` 的空闲回收另有假时钟确定性用例：200 个用户并发发送后 gate 数为 200，令牌回满后下一次新建 gate 全部回收——gate 数不随历史用户总数增长。

**单 bot 长稳**（默认 5 秒短跑；`WX_SOAK_MS=1800000` 放大 30 分钟，`WX_SOAK_MAX_MESSAGES` 限制推送条数，`WX_SOAK_INJECT_EVERY_MS` 是纯注入阶段的注入间隔——也是每轮的真实任务让出，放大运行建议 2000，见测试文件注释）：假平台轮换注入网络错误、超时与业务拒绝，断言每轮注入后在线、游标序号单调不回退、注入不丢消息且各接收恰好一次、全程无未处理拒绝；`stop()` 以「在途长轮询归零」的确定性信号前后对比活跃句柄（`Timeout` 计数 2 → 0）。2026-12-06 的 30 分钟放大运行（2000 条消息 + 每 2 秒一次注入，2710 次）：2710 次注入后均在线、2000 条消息恰好各接收一次、游标单调推进；heap 起点 19.3 MiB、终点 161.4 MiB，量级与假平台约 12.1 万条请求与 11.8 万条批次观测记录的累积相符（未做堆快照确认，本次运行不能单独给出适配器自身的增长上限）；`stop()` 后句柄由 5（3 管道 + 2 定时器）回落到 3，与默认运行一致。

## 配置

所有可部署变化的量都是 `Config` 字段（设计规格 §5.2）；协议常量（`channel_version`、客户端版本头、超时档位、1800 字上限、64 KiB 上传分片）是源码常量。`baseUrl` 在加载期校验：https、`weixin.qq.com` / `wechat.com` 域名、无非 443 端口、无用户名密码、无 query 与 hash；缺尾斜杠自动补齐，注册表 `endpoint` 有无尾斜杠都能通过。`botId` 与 `token` 必须非空；违规在加载期失败。

| 节 | 字段（默认值） | 用途 |
|---|---|---|
| — | `botId`、`token`（secret）、`baseUrl`、`ownerId`、`botAgent` | 身份与凭据；`ownerId` 是准入门控期望的绑定人 |
| `admit` | `ownerOnly`（true）、`allowFrom`（[]） | 发送者准入 |
| `poll` | `requestTimeoutMs`（35000）、`startRetryDelaysMs`（[250, 1000, 3000]）、`failureBackoffBaseMs`（2000）、`failureBackoffMaxMs`（300000）、`maxIntakeRetries`（5） | 长轮询超时、握手重试、循环退避、毒消息预算 |
| `send` | `requestTimeoutMs`（15000）、`rate.perMinute`（8）、`rate.perHour`（100）、`rate.maxQueued`（16）、`rate.queueTimeoutMs`（60000）、`networkRetryDelaysMs`（[400, 1200]） | 出站超时、按用户限速、排队上限、network-error 重试 |
| `media` | `maxUploadBytes`（20 MiB）、`maxInboundBytes`（50 MiB）、`uploadIdleTimeoutMs`（60000）、`uploadRetries`（3）、`inboundTtlMs`（1800000） | 出站上传上限、入站下载上限、上传空闲超时、上传重试预算（5xx、网络错误与空闲超时同计）、入站登记有效期 |
| `typing` | `enabled`（true）、`keepaliveMs`（5000）、`retryDelayMs`（60000） | 输入状态开关、刷新周期、失败退避 |
| `state` | `dir`、`seenLimit`（1000）、`contextLimit`（100） | 运行态文件位置与保留量 |

## 状态与失败

握手完成且首次同步成功后 bot 在线；循环内失败置 `RECONNECT`（设置页显示「连接中」）；`-14` 让 bot 下线并显示固定文案「微信登录凭据已失效，请解绑后重新扫码接入。」——解绑后重新扫码恢复。停止通知尽力而为：被拒不阻断（只告警），平台在没有通知时照常投递。

**重复发送的残余风险。** `network-error` 重试以同一 `client_id` 重发请求，因为一个 HTTP 响应都没收到；平台不按 `client_id` 去重，所以一个在连接断开前已到达服务的请求仍可能送达两次，用户可能看到同样的文本两遍。这是设计规格 §4.4 接受的取舍：重试让回复不因连接断开而丢失。

## 协议依据

iLink 协议跟随 `dsh-im`（`@xmanrui/dsh-im` 的 `src/channels/weixin/*.mjs`，只读参考实现）实现，后者出自腾讯开源 `Tencent/openclaw-weixin` 的协议文档。字段名、端点、请求头、超时档位与错误码逐项对照过该来源（设计规格 §4）。部分平台事实（发送额度、业务错误码全集、游标是否重放）尚未真机核实，作为 T 项跟踪在设计规格 §12；核实前实现按「核实前的实现」执行。

## 命令

```sh
pnpm --filter @yootun/cordis-plugin-im-adapter-weixin build   # tsc-compat -p tsconfig.json && tsdown
pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test    # node --test tests/*.test.ts
```

测试套件在进程内假平台（`tests/support/fake-weixin-platform.ts`）上运行——它挂在 `http/fetch` 瀑布钩子上，不发生网络访问。解码与文本模式的 goldens 在 `tests/goldens/` 下，`IM_GOLDENS=update pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test` 重录。

## 所属工单

微信 ClawBot 特性（实施单 [im-weixin.md](../../docs/1205/features/im-weixin.md)，设计规格 [im-weixin-design.md](../../docs/1205/features/im-weixin-design.md)）。M1（文本收发闭环）与 M2（媒体与输入状态：三步上传、入站解密与内部路由、输入状态服务、conformance 套件）均已实施；M3 交付扫码接入与设置页，M4 交付规模压测与文档收尾。
