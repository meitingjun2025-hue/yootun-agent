/**
 * 视频任务提交失败时写给用户的整句回复与错误分类：按服务端错误码给出，英文错误码与
 * 原始说明只进日志，不进入用户可见文本。
 *
 * 分类契约以 tools.dofe.ai 为准（本仓只消费）：
 * - 受理事务前明确拒绝的码集合是 media_generation/acceptance.py 的
 *   `ACCEPTANCE_RETRIABLE_REJECTIONS`，只有这些码能证明本次创建零副作用；
 * - `MEDIA_RATE_LIMITED` 与 `MEDIA_PAYLOAD_MISSING` 也会出现在受理后的执行结果，
 *   保留解释文案，但不作为受理前零副作用的证据；
 * - 幂等三类回执码说明键已到达服务端，同样不是零副作用证据，调用方按三类分别给
 *   核对指引。
 *
 * 官方 MCP 客户端（`createMcpToolDefinition`）对 `isError=true` 的结果抛
 * `McpToolError`（code `MCP_TOOL_ERROR`），`message` 为 T `tool_error` 产出的未改写
 * 信封 JSON 文本 `{"error":{code,message,retryable,requestId}}`（`requestId` 可为
 * null）。错误码分类只采信这两条可靠来源：非包装的结构化业务码，或该包装下完整、
 * 严格的信封；错误文本里出现的业务码不参与判定。
 * @module
 */

/**
 * 按服务端错误码给出的回复。`MEDIA_RATE_LIMITED` 与 `MEDIA_PAYLOAD_MISSING` 只为
 * 解释保留：它们也会出现在受理后的执行结果，不在 T 的受理前零副作用集合里。
 */
const CREATE_FAILURE_REPLIES: Readonly<Record<string, string>> = {
  // T `ACCEPTANCE_RETRIABLE_REJECTIONS`：受理事务前明确拒绝，可释放确认资格。
  MEDIA_ROBOT_QUOTA_EXHAUSTED: '您的生成次数已用完，请联系业务员增加额度。',
  MEDIA_ROBOT_QUOTA_NOT_FOUND: '您还没有可用的生成次数，请联系业务员开通。',
  MEDIA_BUDGET_EXHAUSTED: '生成服务额度已用完，请稍后再试或联系业务员处理。',
  MEDIA_ACTOR_BUDGET_EXHAUSTED: '您的账号生成额度已用完，请联系业务员处理。',
  MEDIA_MODEL_NOT_ALLOWED: '当前模型暂时不能生成，请联系业务员调整配置。',
  MEDIA_CHANNEL_NOT_CONFIGURED: '生成通道还没有配置好，请联系业务员处理。',
  MEDIA_CHANNEL_INVALID: '生成通道配置无效，请联系业务员处理。',
  MEDIA_PARAM_UNSUPPORTED_FOR_MODEL: '本次提交的参数当前模型不支持，请调整后重新确认；仍不行请联系业务员。',
  VALIDATION_ERROR: '提交的内容没有通过校验，请检查后重新确认；仍不行请联系业务员。',
  // 仅解释：受理后的执行结果也可能出现，不能证明本次创建未受理。
  MEDIA_RATE_LIMITED: '提交太频繁了，请稍后再试。',
  MEDIA_PAYLOAD_MISSING: '图片没有收到，请重新发送。',
}

/** 错误码不在 {@link CREATE_FAILURE_REPLIES} 里时的回复。 */
const CREATE_FAILURE_FALLBACK_REPLY = '视频任务提交失败，请稍后重试；仍不行请联系业务员。'

/** 服务端错误码在工具错误文本里的形态：`<错误码> — <英文说明>`，前面可能带有框架加的文字。 */
const EMBEDDED_ERROR_CODE = /\b(MEDIA_[A-Z_]+)\b/u

/** T `ACCEPTANCE_RETRIABLE_REJECTIONS` 的镜像：受理事务前明确拒绝，可证明零副作用。 */
const ZERO_SIDE_EFFECT_REJECTION_CODES: ReadonlySet<string> = new Set([
  'MEDIA_CHANNEL_INVALID',
  'MEDIA_MODEL_NOT_ALLOWED',
  'MEDIA_PARAM_UNSUPPORTED_FOR_MODEL',
  'MEDIA_CHANNEL_NOT_CONFIGURED',
  'MEDIA_BUDGET_EXHAUSTED',
  'MEDIA_ACTOR_BUDGET_EXHAUSTED',
  'MEDIA_ROBOT_QUOTA_NOT_FOUND',
  'MEDIA_ROBOT_QUOTA_EXHAUSTED',
  'VALIDATION_ERROR',
])

/** T 幂等机制的三类回执码：键已到达服务端，不是零副作用证据，也不能换键自动重发。 */
const IDEMPOTENCY_OUTCOME_CODES: ReadonlySet<string> = new Set([
  'IDEMPOTENCY_CONFLICT',
  'IDEMPOTENCY_IN_PROGRESS',
  'IDEMPOTENCY_OUTCOME_UNKNOWN',
])

/** 分类器采信的全部已知创建错误码：零副作用拒绝、幂等回执与仅解释三类。 */
const KNOWN_CREATION_CODES: ReadonlySet<string> = new Set([
  ...ZERO_SIDE_EFFECT_REJECTION_CODES,
  ...IDEMPOTENCY_OUTCOME_CODES,
  'MEDIA_RATE_LIMITED',
  'MEDIA_PAYLOAD_MISSING',
])

/** 官方 MCP 客户端包装 `isError=true` 结果时的错误类型名与包装码。 */
const MCP_TOOL_ERROR_NAME = 'McpToolError'
const MCP_TOOL_ERROR_CODE = 'MCP_TOOL_ERROR'

/**
 * 判断一个错误码是否属于 T 的受理事务前明确拒绝集合：只有这些码能释放确认资格。
 * 集合按字符串成员命中，原型链属性名（如 `toString`）不可能是服务端错误码。
 * @param code - 工具结果携带的错误码，没有时为 undefined。
 * @returns 可证明本次创建零副作用时为 true。
 */
export function isZeroSideEffectRejection(code: string | undefined): boolean {
  return code !== undefined && ZERO_SIDE_EFFECT_REJECTION_CODES.has(code)
}

/**
 * 判断一个错误码是否是 T 幂等机制的三类回执码之一。回执说明键已到达服务端：
 * 停止自动重发、禁止换键，已有可信 ID 只查原任务；它不是零副作用的证据。
 * @param code - 工具结果携带的错误码，没有时为 undefined。
 * @returns 属于三类幂等回执码时为 true。
 */
export function isIdempotencyOutcomeCode(code: string | undefined): boolean {
  return code !== undefined && IDEMPOTENCY_OUTCOME_CODES.has(code)
}

/** 是否为普通对象：数组与 null 都不算。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 已知创建错误码查表：命中原样返回，未知码为 undefined。 */
function knownCreationCodeOf(code: string): string | undefined {
  return KNOWN_CREATION_CODES.has(code) ? code : undefined
}

/**
 * 从错误文本解析 T 错误信封并读出已知码。信封必须与 T `tool_error` 的产出完全一致：
 * 顶层只有 `error` 一个键，`error` 内 `code`/`message` 为字符串、`retryable` 为布尔、
 * `requestId` 为字符串或 null；任一不符或码未知都视为没有可靠码。
 * @param message - 工具结果的原始错误文本。
 * @returns 信封完整且码已知时返回该码，否则 undefined。
 */
function knownCodeOfEnvelope(message: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(message)
  } catch {
    return undefined
  }
  if (!isPlainObject(parsed)) return undefined
  const keys = Object.keys(parsed)
  if (keys.length !== 1 || keys[0] !== 'error') return undefined
  const error = parsed['error']
  if (!isPlainObject(error)) return undefined
  const { code, message: detail, retryable, requestId } = error
  if (typeof code !== 'string' || typeof detail !== 'string' || typeof retryable !== 'boolean') return undefined
  if (requestId !== null && typeof requestId !== 'string') return undefined
  return knownCreationCodeOf(code)
}

/**
 * 把一次创建失败的错误身份规范化为服务端错误码，供受理结果分类使用。只采信两条
 * 可靠来源：结构化错误码本身是已知业务码，或官方 MCP 客户端包装（错误类型
 * `McpToolError` 与包装码 `MCP_TOOL_ERROR` 同时成立）下完整、严格的 T 信封里的已知
 * 业务码。包装码缺错误类型名、信封不完整、正文夹带码与未知码都返回 undefined，
 * 调用方一律按结果不明收场，不得据它释放确认资格或决定再次写入。
 * @param info - 工具失败的结构化错误身份（`ToolErrorInfo` 的 `name`/`code`），没有时为 undefined。
 * @param message - 工具失败的原始错误文本。
 * @returns 可靠来源读出的已知错误码；无法证明时为 undefined。
 */
export function canonicalCreationErrorCodeOf(
  info: { name?: string; code?: string } | undefined,
  message: string,
): string | undefined {
  const code = info?.code
  if (code === undefined || code === '') return undefined
  if (code !== MCP_TOOL_ERROR_CODE) return knownCreationCodeOf(code)
  if (info?.name !== MCP_TOOL_ERROR_NAME) return undefined
  return knownCodeOfEnvelope(message)
}

/**
 * 读取一次失败调用的服务端错误码：结构化错误码优先，其次取错误文本里出现的第一个错误码。
 * 框架在结果不带结构化错误码时统一给 `MCP_TOOL_ERROR`，它不指明原因，不采用。
 * 只用于解释用户可见原因；是否受理、能否再次创建由
 * {@link canonicalCreationErrorCodeOf} 与零副作用判定决定，不据此判断。
 * @param code - 工具结果携带的结构化错误码，没有时为 undefined。
 * @param message - 工具结果的原始错误文本。
 * @returns 服务端错误码；两处都没有时为 undefined。
 */
export function failureCodeOf(code: string | undefined, message: string): string | undefined {
  if (code !== undefined && code !== '' && code !== 'MCP_TOOL_ERROR') return code
  return EMBEDDED_ERROR_CODE.exec(message)?.[1]
}

/**
 * 视频任务没能提交时给用户读的那一句。按 {@link CREATE_FAILURE_REPLIES} 的自有键命中：
 * 原型链属性名不是服务端错误码，未知码走兜底整句。
 * @param code - 服务端错误码，没有时为 undefined。
 * @returns 不含错误码与英文的中文整句。
 */
export function createFailureReply(code: string | undefined): string {
  const key = code ?? ''
  if (!Object.hasOwn(CREATE_FAILURE_REPLIES, key)) return CREATE_FAILURE_FALLBACK_REPLY
  return CREATE_FAILURE_REPLIES[key] ?? CREATE_FAILURE_FALLBACK_REPLY
}
