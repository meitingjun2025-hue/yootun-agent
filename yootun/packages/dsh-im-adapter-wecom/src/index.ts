/**
 * `@yootun/cordis-plugin-im-adapter-wecom` — 企业微信智能机器人 Satori 适配器。
 * 默认导出 {@link WecomBot}；M0 另导出 config / api / reqid / ws / modes。
 * decode / errors / send / stream / prepare 五个模块随 M2 落地后并入再导出。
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
export {
  createWecomModes,
  type WecomModeId, type WecomModeTypes, type WecomModes,
} from './modes/index.ts'
