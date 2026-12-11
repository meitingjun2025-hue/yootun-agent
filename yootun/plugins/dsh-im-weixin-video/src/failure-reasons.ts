/**
 * 视频任务提交失败时写给用户的整句回复：按服务端错误码给出，英文错误码与原始说明只进日志，
 * 不进入用户可见文本。
 * @module
 */

/** 按服务端错误码给出的回复。 */
const CREATE_FAILURE_REPLIES: Readonly<Record<string, string>> = {
  MEDIA_ROBOT_QUOTA_EXHAUSTED: '您的生成次数已用完，请联系业务员增加额度。',
  MEDIA_ROBOT_QUOTA_NOT_FOUND: '您还没有可用的生成次数，请联系业务员开通。',
  MEDIA_RATE_LIMITED: '提交太频繁了，请稍后再试。',
  MEDIA_PAYLOAD_MISSING: '图片没有收到，请重新发送。',
}

/** 错误码不在 {@link CREATE_FAILURE_REPLIES} 里时的回复。 */
const CREATE_FAILURE_FALLBACK_REPLY = '视频任务提交失败，请稍后重试；仍不行请联系业务员。'

/** 服务端错误码在工具错误文本里的形态：`<错误码> — <英文说明>`，前面可能带有框架加的文字。 */
const EMBEDDED_ERROR_CODE = /\b(MEDIA_[A-Z_]+)\b/u

/**
 * 读取一次失败调用的服务端错误码：结构化错误码优先，其次取错误文本里出现的第一个错误码。
 * 框架在结果不带结构化错误码时统一给 `MCP_TOOL_ERROR`，它不指明原因，不采用。
 * @param code - 工具结果携带的结构化错误码，没有时为 undefined。
 * @param message - 工具结果的原始错误文本。
 * @returns 服务端错误码；两处都没有时为 undefined。
 */
export function failureCodeOf(code: string | undefined, message: string): string | undefined {
  if (code !== undefined && code !== '' && code !== 'MCP_TOOL_ERROR') return code
  return EMBEDDED_ERROR_CODE.exec(message)?.[1]
}

/**
 * 视频任务没能提交时给用户读的那一句。
 * @param code - 服务端错误码，没有时为 undefined。
 * @returns 不含错误码与英文的中文整句。
 */
export function createFailureReply(code: string | undefined): string {
  return CREATE_FAILURE_REPLIES[code ?? ''] ?? CREATE_FAILURE_FALLBACK_REPLY
}
