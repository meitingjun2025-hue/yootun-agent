/**
 * `@yootun/cordis-plugin-im-adapter-weixin` — 微信 ClawBot（iLink 协议）Satori
 * 适配器。默认导出 {@link WeixinBot}；另导出 config / errors / api / poll /
 * state / send / decode / typing / prepare / modes 模块。
 * @module @yootun/cordis-plugin-im-adapter-weixin
 */
import { WeixinBot } from './bot.ts'

export default WeixinBot
export { WeixinBot } from './bot.ts'
export {
  Config,
  aesEcbPaddedSize, isWeixinHost, normalizeWeixinBaseUrl,
  WEIXIN_BOT_TYPE, WEIXIN_CDN_BASE_URL, WEIXIN_CDN_HOST, WEIXIN_CLIENT_VERSION, WEIXIN_DEFAULT_BASE_URL,
  WEIXIN_LONG_POLL_TIMEOUT_MS, WEIXIN_MAX_TEXT_CHARS, WEIXIN_ORDINARY_TIMEOUT_MS, WEIXIN_PROTOCOL_VERSION,
  WEIXIN_QR_TTL_MS, WEIXIN_SHORT_TIMEOUT_MS, WEIXIN_UPLOAD_CHUNK_BYTES,
  type WeixinConfig,
} from './config.ts'
export {
  encryptWeixinUploadChunks,
  WeixinApi, type WeixinApiOptions, type WeixinBody, type WeixinHttp, type WeixinUpdates,
} from './api.ts'
export { WeixinPollClient } from './poll.ts'
export { WeixinState, type WeixinStateOptions } from './state.ts'
export {
  asPayload, noopTypingSeam, readWeixinReferrer, SendGate, sendPayload,
  type WeixinPayload, type WeixinSendObserver, type WeixinTypingSeam,
} from './send.ts'
export { decodeEvent } from './decode.ts'
export { type WeixinReferrer } from './decode.ts'
export {
  decryptWeixinMedia, mediaObjectOf, mediaTypeOf, mediaUrlOf, parseInboundAesKey, resolveInboundDownloadUrl,
  resolveInboundMedia, serveMediaResource, serveMediaRoute, uploadResource,
  type InboundMediaFailure, type WeixinMediaAsset, type WeixinSendMedia,
} from './prepare.ts'
export { WeixinTyping, type WeixinTypingApi, type WeixinTypingClock, type WeixinTypingOptions } from './typing.ts'
export {
  classify, isStaleTokenError, localLimitError, WEIXIN_STALE_TOKEN_MESSAGE, WeixinApiError, type WeixinApiErrorCode,
} from './errors.ts'
export { createWeixinModes, type WeixinModes } from './modes/index.ts'
export {
  createWeixinTextMode, splitWeixinText,
  type WeixinTextDraft, type WeixinTextNode, type WeixinTextPayload, type WeixinTextTypes,
} from './modes/text.ts'
