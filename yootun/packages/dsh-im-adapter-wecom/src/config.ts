/**
 * 适配器配置（设计规格 5.2）：所有可部署变化的量都是 Config 字段；平台常量
 * （20480 字节、分片上限、媒体大小等）是源码常量。生产部署由 yootun-im-bots
 * 从 credentials 注入 `secret`，cordis.yml 的 `!!js process.env` 只用于开发与
 * 服务器部署。
 * @module @yootun/cordis-plugin-im-adapter-wecom/config
 */
import z from '@deepseek-ai/schemastery'
import { WsClientConfig } from '@deepseek-ai/cordis-plugin-im-core'

/** 默认长连接地址（企微智能机器人开放网关）。 */
export const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com'

/**
 * 长连接设置（`ws`）：重试策略与 core `WsClientConfig` 同形并在本节重述，
 * 外加企微协议自己的心跳、被踢退避、帧限幅与回调背压。
 */
export interface WecomWsConfig extends WsClientConfig {
  /** 连接建立超时（毫秒）。 */
  connectTimeoutMs: number
  /** 心跳周期（毫秒）。 */
  heartbeatMs: number
  /** 收到 disconnected_event（另一部署接管）后的重连退避（毫秒）。 */
  displacedBackoffMs: number
  /** 单帧最大字节数。 */
  maxFrameBytes: number
  /** 已接收未完成 intake 的回调上限；达到后暂停解码并告警，不关连接。 */
  maxPendingEvents: number
  /** 等待 intake 的回调帧累计字节数硬上限；超过即关闭连接让平台重投。 */
  maxQueueBytes: number
  /** 同一帧解码或接收连续失败多少次后丢弃；连接保持。默认 5。 */
  maxIntakeRetries: number
}

export const WsConfig: z<WecomWsConfig> = z.object({
  retryTimes: z.natural().description('初次连接时的最大重试次数。').default(6),
  retryInterval: z.natural().role('ms').description('初次连接时的重试时间间隔。').default(5 * 1000),
  retryLazy: z.natural().role('ms').description('连接关闭后的重试时间间隔。').default(60 * 1000),
  connectTimeoutMs: z.natural().min(1).role('ms').default(20_000).description('连接建立超时。'),
  heartbeatMs: z.natural().min(1).role('ms').default(30_000).description('心跳周期；连续两个周期无回执判定连接失效。'),
  displacedBackoffMs: z.natural().min(1).role('ms').default(5 * 60 * 1000).description('被另一部署踢下线后的重连退避。'),
  maxFrameBytes: z.natural().min(1).default(1024 * 1024).description('单个长连接帧的最大字节数。'),
  maxPendingEvents: z.natural().min(1).default(64).description('已接收未完成 intake 的回调上限；达到后暂停解码并告警。'),
  maxQueueBytes: z.natural().min(1).default(8 * 1024 * 1024).description('等待 intake 的回调帧累计字节数硬上限；超过即关闭连接让平台按其机制重投（宿主按 msgid 幂等去重）。'),
  maxIntakeRetries: z.natural().min(1).max(100).default(5).description('同一帧解码或接收连续失败多少次后丢弃；连接保持。'),
}).description('长连接设置')

/** 被动回复设置（`reply`）。 */
export interface WecomReplyConfig {
  /** 被动回复窗口（官方 24 小时），提前量吸收时钟与网络误差。默认 23 小时。 */
  windowMs: number
  /** 单条出站命令等待回执的超时。默认 30 秒。 */
  timeoutMs: number
}

/** 流式回复设置（`stream`）。 */
export interface WecomStreamConfig {
  /** 是否启用流式回复。 */
  enabled: boolean
  /** 距首帧多久后停止中间刷新；官方 10 分钟硬关，本值取提前量。默认 8.5 分钟。 */
  rotateAfterMs: number
  /** 声明给 core 的最小刷新间隔（毫秒）。默认 1500。 */
  intervalMs: number
}

/** 频控与排队设置（`rate`）。 */
export interface WecomRateConfig {
  /** 每会话每分钟出站上限（回复 + 主动推送；官方 30）。 */
  perMinute: number
  /** 每会话每小时出站上限（官方 1000）。 */
  perHour: number
  /** 单会话排队上限，超出按 rate-limit 失败让 core 降级。默认 64。 */
  maxQueued: number
  /** 排队等待上限（毫秒）。默认 60 秒。 */
  queueTimeoutMs: number
}

/** 准入设置（`admit`）。 */
export interface WecomAdmitConfig {
  /** 是否接纳 compat_info 来源（ai_assistant / channel）的消息；默认拒绝并告警。 */
  compatSources: boolean
  /** 进入会话欢迎语；省略不回复。 */
  welcome?: string
  /** 是否把 feedback_event 解码为 reaction 会话；默认忽略。 */
  feedback: boolean
}

/** 卡片设置（`cards`）。 */
export interface WecomCardsConfig {
  /** 卡片按钮开关；false 时卡片按钮降级为文本。 */
  buttons: boolean
}

/** 适配器配置。 */
export interface WecomConfig {
  /** 平台 BotID；Satori bot id `wecom:<botId>`，selfId 同值。 */
  botId: string
  /** 长连接专用 Secret，仅用于订阅；生产由 yootun-im-bots 从 credentials 注入。 */
  secret: string
  /** 长连接地址；默认 {@link DEFAULT_WS_URL}。 */
  wsUrl: string
  /** 允许非 wss:// 地址（私有化部署显式放开）。 */
  allowInsecureWs: boolean
  /** 被动回复设置。 */
  reply: WecomReplyConfig
  /** 流式回复设置。 */
  stream: WecomStreamConfig
  /** 频控与排队设置。 */
  rate: WecomRateConfig
  /** 准入设置。 */
  admit: WecomAdmitConfig
  /** 卡片设置。 */
  cards: WecomCardsConfig
  /** 长连接设置。 */
  ws: WecomWsConfig
}

export const Config: z<WecomConfig> = z.object({
  botId: z.string().required().description('机器人 BotID（帧内 aibotid）。'),
  secret: z.string().role('secret').required().description('长连接专用 Secret，仅用于订阅。'),
  wsUrl: z.string().role('url').default(DEFAULT_WS_URL).description('长连接地址。'),
  allowInsecureWs: z.boolean().default(false).description('允许非 wss:// 地址（私有化部署显式放开）。'),
  reply: z.object({
    windowMs: z.natural().min(1).role('ms').default(23 * 60 * 60 * 1000).description('被动回复窗口（官方 24 小时），提前量吸收时钟与网络误差。'),
    timeoutMs: z.natural().min(1).role('ms').default(30 * 1000).description('单条出站命令等待回执的超时。'),
  }).description('被动回复设置'),
  stream: z.object({
    enabled: z.boolean().default(true).description('是否启用流式回复。'),
    rotateAfterMs: z.natural().min(1).role('ms').default(8.5 * 60 * 1000).description('距首帧多久后停止中间刷新；官方 10 分钟硬关。'),
    intervalMs: z.natural().min(1).role('ms').default(1500).description('声明给 core 的最小刷新间隔。'),
  }).description('流式回复设置'),
  rate: z.object({
    perMinute: z.natural().min(1).default(30).description('每会话每分钟出站上限（官方 30）。'),
    perHour: z.natural().min(1).default(1000).description('每会话每小时出站上限（官方 1000）。'),
    maxQueued: z.natural().min(1).default(64).description('单会话排队上限，超出按 rate-limit 失败让 core 降级。'),
    queueTimeoutMs: z.natural().min(1).role('ms').default(60 * 1000).description('排队等待上限。'),
  }).description('频控与排队设置'),
  admit: z.object({
    compatSources: z.boolean().default(false).description('是否接纳 compat_info 来源（ai_assistant / channel）的消息。'),
    welcome: z.string().description('进入会话欢迎语；省略不回复。'),
    feedback: z.boolean().default(false).description('是否把 feedback_event 解码为 reaction 会话。'),
  }).description('准入设置'),
  cards: z.object({
    buttons: z.boolean().default(true).description('卡片按钮开关；false 时卡片按钮降级为文本。'),
  }).description('卡片设置'),
  ws: WsConfig,
}).description('企业微信智能机器人适配器设置')

/**
 * Reject a plaintext long-connection URL unless the operator explicitly opened
 * insecure transport (design spec §10: transport is `wss://` only).
 * @param config - adapter configuration.
 */
export function assertSecureWs(config: Pick<WecomConfig, 'wsUrl' | 'allowInsecureWs'>): void {
  if (new URL(config.wsUrl).protocol !== 'wss:' && !config.allowInsecureWs) {
    throw new Error(`wecom: wsUrl must use wss:// (got ${config.wsUrl}); set allowInsecureWs to allow plaintext transport`)
  }
}
