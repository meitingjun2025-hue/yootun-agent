/**
 * `@yootun/cordis-plugin-im-adapter-weixin` — 微信 ClawBot（iLink 协议）Satori
 * 适配器。默认导出 {@link WeixinBot}；另导出 config / errors / api / poll /
 * decode / modes 模块（send / state / typing / prepare 随工单 M1 / M2 落地后
 * 一并导出）。
 * @module @yootun/cordis-plugin-im-adapter-weixin
 */
import { WeixinBot } from './bot.ts'

export default WeixinBot
export { WeixinBot } from './bot.ts'
export {
  Config, WEIXIN_BOT_TYPE, WEIXIN_CLIENT_VERSION, WEIXIN_DEFAULT_BASE_URL, WEIXIN_LONG_POLL_TIMEOUT_MS,
  WEIXIN_MAX_TEXT_CHARS, WEIXIN_PROTOCOL_VERSION, WEIXIN_SHORT_TIMEOUT_MS,
  type WeixinConfig,
} from './config.ts'
export { WeixinApi, type WeixinBody, type WeixinHttp, type WeixinUpdates } from './api.ts'
export { WeixinPollClient } from './poll.ts'
export { decodeEvent } from './decode.ts'
export { type WeixinReferrer } from './decode.ts'
export { classify, WeixinApiError, type WeixinApiErrorCode } from './errors.ts'
export { createWeixinModes, type WeixinModes } from './modes/index.ts'
export { createWeixinTextMode } from './modes/text.ts'
