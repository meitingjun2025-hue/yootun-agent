/**
 * 适配器配置与协议常量（设计规格 5.2 / 4.1）。协议常量（版本编码、接入点、超时
 * 档位、文本上限、上传分片）是源码常量，不做 Config；所有可部署变化的量都是
 * Config 字段。`baseUrl` 的接入点校验与尾斜杠归一、`botId` / `token` 的非空校
 * 验都写在 schemastery Config 上，cordis 在加载期拒绝错误配置
 * （misconfiguration fails loud）。
 * @module @yootun/cordis-plugin-im-adapter-weixin/config
 */
import z from '@deepseek-ai/schemastery'

/** 默认 iLink 接入点（扫码成功响应的 `baseurl` 可给出其他 host）。 */
export const WEIXIN_DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com/'

/** iLink 协议版本（`base_info.channel_version`）。 */
export const WEIXIN_PROTOCOL_VERSION = '2.4.6'

/** 扫码申请的 `bot_type`。 */
export const WEIXIN_BOT_TYPE = '3'

/** `iLink-App-ClientVersion` 请求头的十进制值。 */
export const WEIXIN_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6

/** 短请求超时（二维码申请、getconfig、sendtyping、notifystart、notifystop）。 */
export const WEIXIN_SHORT_TIMEOUT_MS = 10_000

/** 普通请求超时（sendmessage、getuploadurl 等非长轮询、非短档请求；发送与取地址同一档）。 */
export const WEIXIN_ORDINARY_TIMEOUT_MS = 15_000

/** 消息同步长轮询单次超时。 */
export const WEIXIN_LONG_POLL_TIMEOUT_MS = 35_000

/** 单条文本上限（按 JS 字符串长度计）。 */
export const WEIXIN_MAX_TEXT_CHARS = 1800

/** CDN 出站上传分片大小（AES-128-ECB 逐片加密）。 */
export const WEIXIN_UPLOAD_CHUNK_BYTES = 64 * 1024

/** AES 块长（字节）；媒体加密是 AES-128-ECB + PKCS#7 填充。 */
const AES_BLOCK_BYTES = 16

/**
 * 一份 `size` 字节明文在 PKCS#7 下的密文长度（至少一个填充字节，空输入填满一
 * 块）。既是 CDN 上传的 `content-length`，也是图片消息携带的 `mid_size`
 * （设计规格 4.5；dsh-im 同款实现）。
 * @param size - 明文字节数。
 * @returns 填充后密文字节数。
 */
export function aesEcbPaddedSize(size: number): number {
  return Math.ceil((size + 1) / AES_BLOCK_BYTES) * AES_BLOCK_BYTES
}

/** 媒体 CDN 主机（上传与下载都固定在此 host）。 */
export const WEIXIN_CDN_HOST = 'novac2c.cdn.weixin.qq.com'

/** 媒体 CDN 根地址（下载地址与 `upload_param` 形态的自拼地址都在它下面）。 */
export const WEIXIN_CDN_BASE_URL = `https://${WEIXIN_CDN_HOST}/c2c`

/** 二维码有效期兜底（扫码接入插件用；服务端返回 `expired` 为准）。 */
export const WEIXIN_QR_TTL_MS = 5 * 60_000

/**
 * Whether `hostname` is a weixin iLink host: `weixin.qq.com`, `*.weixin.qq.com`,
 * `wechat.com` or `*.wechat.com` (case-insensitive, trailing dot ignored).
 * @param hostname - the host name of a URL.
 * @returns whether the host is trusted for iLink traffic.
 */
export function isWeixinHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '')
  return normalized === 'weixin.qq.com' || normalized.endsWith('.weixin.qq.com')
    || normalized === 'wechat.com' || normalized.endsWith('.wechat.com')
}

/**
 * Normalize one iLink base URL and reject anything outside the trust rules of
 * design spec §4.1: https, a weixin host, no port other than 443, no user
 * credentials, no query or hash, and a path that ends in `/` (a missing
 * trailing slash is added, so a registry `endpoint` value passes with or
 * without one). Endpoint paths are appended to the normalized string, so a
 * base URL that carried a query would corrupt every request — hence the
 * explicit refusal.
 * @param value - the configured base URL.
 * @returns the normalized base URL (trailing slash).
 * @throws Error describing the violated rule when the URL is not trusted.
 */
export function normalizeWeixinBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch (cause: unknown) {
    throw new Error(`weixin: baseUrl ${JSON.stringify(value)} is not a valid URL`, { cause })
  }
  if (url.protocol !== 'https:') {
    throw new Error(`weixin: baseUrl must use https:// (got ${url.protocol})`)
  }
  if (!isWeixinHost(url.hostname)) {
    throw new Error(`weixin: baseUrl must be on a weixin.qq.com or wechat.com host (got ${url.hostname})`)
  }
  if (url.port !== '' && url.port !== '443') {
    throw new Error(`weixin: baseUrl must not carry a port other than 443 (got ${url.port})`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('weixin: baseUrl must not carry user credentials')
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('weixin: baseUrl must not carry a query or a fragment')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}

/**
 * Normalize one required string field at load time: surrounding whitespace is
 * trimmed away (the platform token is compared trimmed, dsh-im practice) and a
 * blank value fails the load.
 * @param field - the field name for the error message.
 * @param value - the configured value.
 * @returns the trimmed value.
 * @throws Error when the value is blank.
 */
function assertFilled(field: string, value: string): string {
  const trimmed = value.trim()
  if (trimmed === '') throw new Error(`weixin: ${field} must be a non-empty string`)
  return trimmed
}

/** 适配器配置。 */
export interface WeixinConfig {
  /** 平台 ilink_bot_id；Satori bot id `weixin:<botId>`，selfId 同值。 */
  botId: string
  /** bot_token；role('secret')。生产由 yootun-im-bots 从 credentials 注入。 */
  token: string
  /** 接入点；默认 {@link WEIXIN_DEFAULT_BASE_URL}。扫码成功响应的 `baseurl` 经注册表 endpoint 字段注入。 */
  baseUrl: string
  /** 绑定人的 ilink_user_id（准入用）；缺省时只有 allowFrom 清单内的发送者被接纳。 */
  ownerId?: string
  /** `base_info.bot_agent`（产品名/版本标识）。 */
  botAgent: string
  /** 准入设置。 */
  admit: {
    /** 是否拒绝绑定人与 allowFrom 之外的发送者。默认 true。 */
    ownerOnly: boolean
    /** 额外接纳的发送者 id。默认 []。 */
    allowFrom: string[]
  }
  /** 长轮询设置。 */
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
  /** 出站发送设置。 */
  send: {
    /** 出站请求超时。默认 15000。 */
    requestTimeoutMs: number
    /** 限速与排队设置。 */
    rate: {
      /** 每用户每分钟发送上限。默认 8：不高于一次真机观测到的额度（4.7）。 */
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
  /** 媒体设置。 */
  media: {
    /** 单个出站文件上限（字节）。默认 20 MiB。 */
    maxUploadBytes: number
    /** 单个入站媒体下载上限（字节）。默认 50 MiB。 */
    maxInboundBytes: number
    /** 出站上传空闲超时。默认 60000。 */
    uploadIdleTimeoutMs: number
    /** 出站上传对 5xx 与网络错误的最大尝试次数。默认 3。 */
    uploadRetries: number
    /** 入站媒体登记有效期，过期后内部路由回 404。默认 1800000。 */
    inboundTtlMs: number
  }
  /** 输入状态设置。 */
  typing: {
    /** 是否响应进度指示插件的输入状态请求。默认 true。 */
    enabled: boolean
    /** 刷新间隔。默认 5000。 */
    keepaliveMs: number
    /** 任一步失败后不再重试的时长。默认 60000。 */
    retryDelayMs: number
  }
  /** 运行态文件设置。 */
  state: {
    /** 运行态目录；缺省 `$DSH_HOME/yootun/im/weixin`。 */
    dir?: string
    /** 去重消息 id 保留条数。默认 1000。 */
    seenLimit: number
    /** 上下文凭证保留的用户数。默认 100。 */
    contextLimit: number
  }
}

// 输入类型是 schemastery object 的部分形状（每个键可选），输出是完整
// `WeixinConfig`——测试与部署 patch 都可以只写关心的字段。
export const Config = z.object({
  botId: z.transform(z.string().required(), value => assertFilled('botId', value))
    .description('平台 ilink_bot_id（扫码成功响应的 ilink_bot_id）。'),
  token: z.transform(z.string().required(), value => assertFilled('token', value))
    .role('secret')
    .description('bot_token；生产由 yootun-im-bots 从 credentials 注入。'),
  baseUrl: z.transform(z.string(), value => normalizeWeixinBaseUrl(value))
    .default(WEIXIN_DEFAULT_BASE_URL)
    .description('iLink 接入点；扫码成功响应的 baseurl 经注册表 endpoint 字段注入。校验 https 与微信域名，尾斜杠自动补齐。'),
  ownerId: z.string()
    .description('绑定人的 ilink_user_id（准入用）；缺省时只有 allowFrom 清单内的发送者被接纳。'),
  botAgent: z.string().default('DeepSeekHarness/1.1.0').description('base_info.bot_agent（产品名/版本标识，服务端是否校验待核实）。'),
  admit: z.object({
    ownerOnly: z.boolean().default(true).description('是否拒绝绑定人与 allowFrom 之外的发送者。'),
    allowFrom: z.array(z.string()).default([]).description('额外接纳的发送者 id。'),
  }).description('准入设置'),
  poll: z.object({
    requestTimeoutMs: z.natural().min(1).role('ms').default(WEIXIN_LONG_POLL_TIMEOUT_MS).description('消息同步长轮询的单次超时。'),
    startRetryDelaysMs: z.array(z.natural().min(0)).default([250, 1000, 3000]).description('启动通知可重试错误的重试间隔。'),
    failureBackoffBaseMs: z.natural().min(1).role('ms').default(2000).description('循环内失败退避的基数；第 n 次失败等待 base × 2^(n-1)。'),
    failureBackoffMaxMs: z.natural().min(1).role('ms').default(300_000).description('循环内失败退避上限。'),
    maxIntakeRetries: z.natural().min(1).max(100).default(5).description('同一条消息连续 intake 失败多少次后丢弃（毒消息）。'),
  }).description('长轮询设置'),
  send: z.object({
    requestTimeoutMs: z.natural().min(1).role('ms').default(WEIXIN_ORDINARY_TIMEOUT_MS).description('出站请求超时。'),
    rate: z.object({
      perMinute: z.natural().min(1).default(8).description('每用户每分钟发送上限（保守估计，随真机核实调整）。'),
      perHour: z.natural().min(1).default(100).description('每用户每小时发送上限。'),
      maxQueued: z.natural().min(1).default(16).description('单用户排队上限，超出按 rate-limit 失败让 core 降级。'),
      queueTimeoutMs: z.natural().min(1).role('ms').default(60_000).description('排队等待上限。'),
    }).description('限速与排队设置'),
    networkRetryDelaysMs: z.array(z.natural().min(0)).default([400, 1200]).description('文本发送仅对 network-error 重试的间隔。'),
  }).description('出站发送设置'),
  media: z.object({
    maxUploadBytes: z.natural().min(1).default(20 * 1024 * 1024).description('单个出站文件上限（字节）。'),
    maxInboundBytes: z.natural().min(1).default(50 * 1024 * 1024).description('单个入站媒体下载上限（字节）。'),
    uploadIdleTimeoutMs: z.natural().min(1).role('ms').default(60_000).description('出站上传空闲超时。'),
    uploadRetries: z.natural().min(1).default(3).description('出站上传对 5xx、网络错误与空闲超时的最大尝试次数。'),
    inboundTtlMs: z.natural().min(1).role('ms').default(1_800_000).description('入站媒体登记有效期；过期后内部路由回 404。'),
  }).description('媒体设置'),
  typing: z.object({
    enabled: z.boolean().default(true).description('是否响应进度指示插件的输入状态请求。'),
    keepaliveMs: z.natural().min(1).role('ms').default(5000).description('输入状态刷新间隔。'),
    retryDelayMs: z.natural().min(1).role('ms').default(60_000).description('任一步失败后不再重试的时长。'),
  }).description('输入状态设置'),
  state: z.object({
    dir: z.string().description('运行态目录；缺省 $DSH_HOME/yootun/im/weixin。'),
    seenLimit: z.natural().min(1).default(1000).description('去重消息 id 保留条数。'),
    contextLimit: z.natural().min(1).default(100).description('上下文凭证保留的用户数。'),
  }).description('运行态文件设置'),
}).description('微信 ClawBot 适配器设置')
