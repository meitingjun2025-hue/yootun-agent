/**
 * `@yootun/cordis-plugin-im-adapter-wecom` — 企业微信智能机器人 Satori 适配器。
 * 默认导出 {@link WecomBot}；另导出 config / api / reqid / ws / decode /
 * errors / send / stream / prepare / modes 十个模块。
 * @module @yootun/cordis-plugin-im-adapter-wecom
 */
import { WecomBot } from './bot.ts'

export default WecomBot
export { WecomBot } from './bot.ts'
export {
  Config, WsConfig, DEFAULT_WS_URL, assertSecureWs,
  type WecomConfig, type WecomWsConfig, type WecomReplyConfig, type WecomStreamConfig, type WecomRateConfig,
  type WecomAdmitConfig, type WecomCardsConfig,
} from './config.ts'
export {
  WecomApi, parseFrame,
  type WecomRequestFrame, type WecomReceipt, type WecomCallbackFrame,
} from './api.ts'
export { reqid } from './reqid.ts'
export { WecomWsClient } from './ws.ts'
export { decodeEvent } from './decode.ts'
export {
  classify, classifyReceipt, kindOfReceipt, WECOM_RATE_LIMIT, WECOM_STREAM_EXPIRED,
} from './errors.ts'
export {
  SendGate, asPayload, deletePart, editPayload, passiveReferrer, readWecomReferrer, sendPayload, streamStateOf,
  CARD_UPDATE_WINDOW_MS, CONTINUATION_HINT,
  type WecomPayload, type WecomReferrer, type WecomStreamState,
} from './send.ts'
export { createWecomStreamDriver, markdownContentOf } from './stream.ts'
export {
  decryptWecomMedia, registerMedia, serveMediaResource, mediaUrlOf, sizeLimitOf, uploadResource, uploadTypeOf,
  WECOM_CHUNK_BYTES, WECOM_FILE_LIMIT, WECOM_FILE_MIN, WECOM_IMAGE_LIMIT, WECOM_MEDIA_LIFETIME_MS,
  WECOM_MEDIA_TTL_MS, WECOM_VIDEO_LIMIT, WECOM_VOICE_LIMIT,
  type WecomMediaAsset, type WecomUploadType,
} from './prepare.ts'
export {
  createWecomModes, createWecomMarkdownMode, createWecomCardMode, cardButtonStyle, serializeCard,
  escapeWecomMd, escapeBlockStart,
  WECOM_MARKDOWN_BYTES, WECOM_CARD_TITLE_CHARS, WECOM_CARD_DESC_CHARS, WECOM_CARD_BUTTONS_ROW,
  WECOM_CARD_TASK_ID_PATTERN,
  type WecomModeId, type WecomModes,
} from './modes/index.ts'
