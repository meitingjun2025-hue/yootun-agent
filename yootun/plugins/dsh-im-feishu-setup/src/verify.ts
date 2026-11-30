/**
 * 手动绑定校验：走两个公开 API——自建应用换取 `tenant_access_token`
 * （`POST /open-apis/auth/v3/tenant_access_token/internal`）与读取机器人信息
 * （`GET /open-apis/bot/v3/info/`，文档权限要求「无」）。凭据错误收敛为
 * `invalid_credentials`、机器人能力未开启收敛为 `bot_unavailable`、其余传输
 * 与协议故障收敛为 `verify_failed`；平台 code 记入 {@link SetupError}，token
 * 与响应原文不进错误消息。
 * @module
 */
import { openHostOf, type SetupDomain } from './protocol.ts'
import { SetupError, type VerifyFailureReason } from './errors.ts'

/** 换取 tenant token 的端点路径。 */
export const TENANT_TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal'

/** 读取机器人信息的端点路径（平台文档的路径带尾斜杠）。 */
export const BOT_INFO_PATH = '/open-apis/bot/v3/info/'

/** One manual-binding verify answer. */
export interface FeishuVerifyAnswer {
  /** The application the credentials belong to (echoed input). */
  appId: string
  /** The application / bot display name when the platform answered one. */
  name?: string
  /** The bot's open id when the platform answered one. */
  openId?: string
  /** Whether the bot capability is activated (`activate_status === 1`). */
  activated?: boolean
}

/** Decode one response body as JSON; a non-JSON body maps to the fallback reason. */
async function decodeJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await response.text())
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // 非 JSON 体按空对象处理，由缺字段分支收敛为 verify_failed。
    void response
  }
  return {}
}

/**
 * Raise one verify failure with its fixed public reason: a platform code on
 * the token step means the credentials are wrong, on the bot step the bot
 * capability is missing; everything else reads as an infrastructure failure.
 * @param step - which public API failed.
 * @param platformCode - the platform's numeric code when it answered one.
 * @throws {SetupError} always (kind `'verify'`).
 */
function verifyFailed(step: 'token' | 'bot', platformCode?: number): never {
  const reason: VerifyFailureReason = step === 'token' && platformCode !== undefined
    ? 'invalid_credentials'
    : step === 'bot' && platformCode !== undefined
      ? 'bot_unavailable'
      : 'verify_failed'
  throw new SetupError('verify', `the ${step} step of the verify failed`, { reason, ...(platformCode !== undefined ? { platformCode } : {}) })
}

/**
 * Verify one application's manual binding: exchange the credentials for a
 * tenant access token, then read the bot's identity. The token lives only in
 * the second request's `Authorization` header — never in the answer, a log or
 * an error message.
 * @param http - the `ctx.http` callable form.
 * @param options - the credentials to check, the brand (the open-platform host follows it), the request timeout and an abort signal.
 * @returns the bot identity the platform answered.
 * @throws {SetupError} kind `'verify'` with the fixed public reason.
 */
export async function verifyFeishuApp(
  http: (url: string, config: { method: string; data?: unknown; headers?: Record<string, string>; timeout?: number; signal?: AbortSignal }) => Promise<Response>,
  options: { appId: string; secret: string; domain: SetupDomain; timeoutMs: number; signal?: AbortSignal },
): Promise<FeishuVerifyAnswer> {
  const host = openHostOf(options.domain)
  let tokenResponse: Response
  try {
    tokenResponse = await http(`https://${host}${TENANT_TOKEN_PATH}`, {
      method: 'POST',
      data: { app_id: options.appId, app_secret: options.secret },
      timeout: options.timeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
  } catch (error: unknown) {
    void error
    verifyFailed('token')
  }
  if (!tokenResponse.ok) verifyFailed('token')
  const tokenBody = await decodeJson(tokenResponse)
  const code = typeof tokenBody.code === 'number' ? tokenBody.code : undefined
  if (code === undefined || code !== 0) verifyFailed('token', code)
  const token = typeof tokenBody.tenant_access_token === 'string' ? tokenBody.tenant_access_token : ''
  if (token.length === 0) verifyFailed('token')

  let botResponse: Response
  try {
    botResponse = await http(`https://${host}${BOT_INFO_PATH}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      timeout: options.timeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
  } catch (error: unknown) {
    void error
    verifyFailed('bot')
  }
  if (!botResponse.ok) verifyFailed('bot')
  const botBody = await decodeJson(botResponse)
  const botCode = typeof botBody.code === 'number' ? botBody.code : undefined
  if (botCode === undefined || botCode !== 0) verifyFailed('bot', botCode)
  const bot = typeof botBody.bot === 'object' && botBody.bot !== null ? botBody.bot as Record<string, unknown> : undefined
  const name = typeof bot?.app_name === 'string' && bot.app_name.length > 0
    ? bot.app_name
    : typeof bot?.bot_name === 'string' && bot.bot_name.length > 0 ? bot.bot_name : undefined
  const openId = typeof bot?.open_id === 'string' && bot.open_id.length > 0 ? bot.open_id : undefined
  const activated = bot?.activate_status === 1 ? true : bot?.activate_status === 2 ? false : undefined
  return {
    appId: options.appId,
    ...(name !== undefined ? { name } : {}),
    ...(openId !== undefined ? { openId } : {}),
    ...(activated !== undefined ? { activated } : {}),
  }
}
