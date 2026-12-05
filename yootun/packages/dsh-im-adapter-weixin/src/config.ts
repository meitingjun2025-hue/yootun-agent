/**
 * 适配器配置与协议常量（设计规格 5.2 / 4.1）。协议常量（版本编码、接入点、
 * 超时档位）是源码常量，不做 Config；可部署变化的量是 Config 字段。本文件是
 * 工单 M0 的最小集（连接启动所需）；`admit` / `poll` / `send` / `media` /
 * `typing` / `state` 全部字段与加载期校验随工单 M1 落地。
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

/** 消息同步长轮询单次超时。 */
export const WEIXIN_LONG_POLL_TIMEOUT_MS = 35_000

/** 单条文本上限（按 JS 字符串长度计）。 */
export const WEIXIN_MAX_TEXT_CHARS = 1800

/** 适配器配置（工单 M0 最小集；全字段随工单 M1 落地）。 */
export interface WeixinConfig {
  /** 平台 ilink_bot_id；Satori bot id `weixin:<botId>`，selfId 同值。 */
  botId: string
  /** bot_token；生产由 yootun-im-bots 从 credentials 注入。 */
  token: string
  /** iLink 接入点；扫码成功响应的 `baseurl` 经注册表 endpoint 字段注入。 */
  baseUrl: string
  /** `base_info.bot_agent`（产品名/版本标识）。 */
  botAgent: string
}

export const Config: z<WeixinConfig> = z.object({
  botId: z.string().required().description('平台 ilink_bot_id（扫码成功响应的 ilink_bot_id）。'),
  token: z.string().role('secret').required().description('bot_token；生产由 yootun-im-bots 从 credentials 注入。'),
  baseUrl: z.string().default(WEIXIN_DEFAULT_BASE_URL).description('iLink 接入点；扫码成功响应的 baseurl 经注册表 endpoint 字段注入。'),
  botAgent: z.string().default('DeepSeekHarness/1.1.0').description('base_info.bot_agent（产品名/版本标识，服务端是否校验待核实）。'),
}).description('微信 ClawBot 适配器设置')
