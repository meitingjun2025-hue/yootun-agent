/**
 * 服务端固定文案（设计规格 §10：setup 插件的服务端错误消息中英文成对，语言
 * 跟随插件的 Config `locale`，默认 `zh`——与 `dsh-im-output-text` 的
 * `locale` 字段同口径）。快照的 `error.message` 只从这两张表取词——响应原
 * 文、底层错误与凭据永不进入错误消息；设置页按 `error.code` 显示自己的本地
 * 化文案（`dsh-client-ui-im` 词条），这里的 message 只是读不到词典时的兜底。
 * @module
 */

/** setup 快照携带的公共错误码（与状态机词表同集）。 */
export type WeixinSetupErrorCode =
  | 'qr_request_rejected'
  | 'poll_failed'
  | 'invalid_response'
  | 'already_bound'
  | 'verify_code_blocked'
  | 'credentials_incomplete'
  | 'credentials_callback_failed'

/** 每个错误码的固定文案（zh）。 */
const ZH: Record<WeixinSetupErrorCode, string> = {
  qr_request_rejected: '微信拒绝了二维码申请，请稍后重试。',
  poll_failed: '连接微信失败，请稍后重试。',
  invalid_response: '微信返回了无法识别的响应，请重新开始。',
  already_bound: '该微信账号已接入，无需重复接入。',
  verify_code_blocked: '配对码多次错误，请重新生成二维码。',
  credentials_incomplete: '微信返回的凭据不完整，请重新扫码。',
  credentials_callback_failed: '凭据保存失败，请重新扫码。',
}

/** 每个错误码的固定文案（en；与 zh 键集成对）。 */
const EN: Record<WeixinSetupErrorCode, string> = {
  qr_request_rejected: 'WeChat rejected the QR-code request; try again shortly.',
  poll_failed: 'The connection to WeChat failed; try again shortly.',
  invalid_response: 'WeChat answered an unrecognized response; start again.',
  already_bound: 'This WeChat account is already connected.',
  verify_code_blocked: 'The pairing code failed too many times; generate a new QR code.',
  credentials_incomplete: 'WeChat returned incomplete credentials; scan again.',
  credentials_callback_failed: 'Storing the credentials failed; scan again.',
}

/** 服务端固定文案的语言（部署可配，默认 zh）。 */
export type SetupCopyLocale = 'zh' | 'en'

/** 每种语言的固定文案表。 */
const TABLE: Record<SetupCopyLocale, Record<WeixinSetupErrorCode, string>> = { zh: ZH, en: EN }

/**
 * The fixed copy of one public error code in the configured language.
 * @param locale - the configured copy language.
 * @param code - the public error code.
 * @returns the fixed sentence (never an underlying error's text).
 */
export function setupCopy(locale: SetupCopyLocale, code: WeixinSetupErrorCode): string {
  return TABLE[locale][code]
}
