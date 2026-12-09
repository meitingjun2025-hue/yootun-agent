/**
 * TOS 授权与预签名直传的共享编排：授权响应校验复用 `dsh-media-upload` 的
 * 已发布实现；预签名 URL 只在本函数作用域内使用，绝不进入日志或返回值。
 * @module
 */
import { validateAuthorizationResponse, type AuthorizeMeta, type UploadAuthorization } from '@yootun/dsh-media-upload'
import type { ToolCallOutcome } from '@yootun/dsh-workbench-mcp'
import { MediaWorkflowError } from './errors.ts'

/** 本插件消费 Workbench 面的结构化签名。 */
export interface TosWorkbenchFace {
  /**
   * 调用一个 Workbench 工具。
   * @param caller - 本插件 caller。
   * @param domain - 固定为 tos。
   * @param name - 工具名。
   * @param args - 工具入参。
   * @param signal - 调用取消信号。
   * @returns Workbench 稳定输出。
   */
  callTool(caller: 'im-weixin-video', domain: 'tos', name: string, args: unknown, signal?: AbortSignal): Promise<ToolCallOutcome>
}

/** PUT 重试与传输注入选项。 */
export interface TosPutOptions {
  /** 总尝试次数；缺省一次原始 PUT 加两次瞬时重试。 */
  maxAttempts?: number
  /** 首次重试基础延迟；测试注入 0。 */
  retryDelayMs?: number
  /** 单次 PUT 超时；缺省只受调用方 signal 约束。 */
  timeoutMs?: number
  /** 测试注入 fetch；生产用全局 fetch。 */
  fetch?: typeof fetch
  /**
   * 最终失败时的诊断回调；detail 只含阶段、错误名与稳定码，绝不含 URL、密钥或 objectKey。
   * 重试中途的瞬时失败不触发，只在整批放弃前触发一次。
   */
  onFailure?: (stage: 'authorize' | 'validate' | 'put', detail: string) => void
}

/** 授权与直传成功后的最小公开信息。 */
export interface TosUploadResult {
  /** 公网下载 URL。 */
  publicUrl: string
}

/**
 * 从 Workbench 的 text content blocks 中提取首个 JSON 对象；这是无结构化
 * 输出时的回退投影，解析失败返回 undefined 并由调用方按稳定错误收敛。
 * @param content - Workbench 工具返回的 raw content blocks。
 * @returns 解析出的对象，或 undefined。
 */
function parseToolContent(content: unknown): unknown {
  if (!Array.isArray(content)) return undefined
  const text = content
    .map(block => typeof block === 'object' && block !== null && 'text' in block && typeof block.text === 'string'
      ? block.text
      : '')
    .join('\n')
    .trim()
  if (text === '') return undefined
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text)
  const body = fenced === null ? text : fenced[1] ?? text
  try {
    const parsed: unknown = JSON.parse(body.trim())
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined
  } catch {
    // text block 不是 JSON：返回 undefined，让授权响应校验 fail-closed。
    return undefined
  }
}

/** 一次可重试传输失败；状态码细节不进入日志或模型输出。 */
class TosTransportError extends Error {
  constructor() {
    super('The TOS transport failed.')
    this.name = 'TosTransportError'
  }
}

/** 是否属于 Workbench 接入配置不可用的稳定错误。 */
function isUploaderUnavailable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  const code = error.code
  return code === 'workbench_not_activated' || code === 'workbench_tool_denied' || code === 'workbench_unauthorized'
}

/**
 * 将 Workbench 授权调用失败映射为上传错误。
 * @param error - Workbench 或传输异常。
 * @returns 稳定工作流错误。
 */
function authorizationFailure(error: unknown): MediaWorkflowError {
  if (isUploaderUnavailable(error)) return new MediaWorkflowError('uploader_not_configured')
  return new MediaWorkflowError('upload_failed')
}

/**
 * 可取消的有限退避等待。
 * @param ms - 等待毫秒数。
 * @param signal - 调用取消信号。
 * @returns 等待完成的 Promise。
 * @throws DOMException 调用方取消时抛出 AbortError。
 */
async function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 执行一次预签名 PUT。
 * @param authorization - 已校验授权。
 * @param bytes - 暂存明文。
 * @param signal - 当前信号。
 * @param transport - 传输注入。
 * @returns nothing；成功后已消费响应体。
 * @throws {MediaWorkflowError} 4xx、最终网络失败或取消。
 */
async function putOnce(authorization: UploadAuthorization, bytes: Uint8Array, signal: AbortSignal, transport: TosPutOptions): Promise<void> {
  const doFetch = transport.fetch ?? fetch
  const timeout = transport.timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(transport.timeoutMs)])
  const payload = new Uint8Array(bytes.byteLength)
  payload.set(bytes)
  const response = await doFetch(authorization.url, {
    method: authorization.method,
    body: new Blob([payload]),
    // content-length 由 fetch 按 Blob 大小自行设置；手动声明会被 undici 以
    // UND_ERR_INVALID_ARG 拒绝，请求根本不会发出。
    headers: { ...authorization.headers },
    redirect: 'error',
    signal: timeout,
  })
  if (!response.ok) {
    // 只取消响应流释放连接；失败正文可能含存储侧内部细节，绝不读入内存。
    await response.body?.cancel().catch(() => undefined)
    transport.onFailure?.('put', `status ${response.status}`)
    if (response.status === 408 || response.status === 429 || response.status >= 500) throw new TosTransportError()
    throw new MediaWorkflowError('upload_failed')
  }
  await response.arrayBuffer()
}

/**
 * 把一次传输异常投影为可记日志的错误名与稳定码；不含 message，因为它可能带 URL。
 * @param error - fetch 抛出的异常。
 * @returns 形如 `TypeError / UND_ERR_INVALID_ARG` 的短描述。
 */
function describeTransport(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError'
  const cause = 'cause' in error ? (error.cause as { code?: unknown } | undefined) : undefined
  const code = typeof cause?.code === 'string' ? ` / ${cause.code}` : ''
  return `${error.name}${code}`
}

/**
 * 授权一个元数据并将字节直传 TOS。
 * @param workbench - Workbench 连接器面。
 * @param meta - 只含文件名、MIME 与大小的授权请求。
 * @param bytes - 要上传的明文。
 * @param signal - 工具执行取消信号。
 * @param opts - 重试、超时、失败诊断与测试注入。
 * @returns 公网 URL。
 * @throws {MediaWorkflowError} 授权配置不可用、响应非法或直传最终失败。
 */
export async function authorizeAndPut(
  workbench: TosWorkbenchFace,
  meta: AuthorizeMeta,
  bytes: Uint8Array,
  signal: AbortSignal | undefined,
  opts: TosPutOptions = {},
): Promise<TosUploadResult> {
  const callerSignal = signal ?? new AbortController().signal
  let outcome: ToolCallOutcome
  try {
    outcome = await workbench.callTool('im-weixin-video', 'tos', 'workbench_tos_upload_authorize', {
      filename: meta.filename,
      contentType: meta.contentType,
      size: meta.size,
    }, callerSignal)
  } catch (error: unknown) {
    const workbenchCode = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? ` / ${error.code}` : ''
    opts.onFailure?.('authorize', `${error instanceof Error ? error.name : 'UnknownError'}${workbenchCode}`)
    throw authorizationFailure(error)
  }
  let authorization: UploadAuthorization
  try {
    authorization = validateAuthorizationResponse(outcome.structuredContent ?? parseToolContent(outcome.content), meta)
  } catch (error: unknown) {
    // 校验文案是 validateAuthorizationResponse 内的固定措辞，不含 URL 或凭证。
    opts.onFailure?.('validate', error instanceof Error ? error.message : 'UnknownError')
    throw new MediaWorkflowError('upload_failed')
  }
  const maxAttempts = opts.maxAttempts ?? 3
  const retryDelayMs = opts.retryDelayMs ?? 250
  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (callerSignal.aborted) throw new MediaWorkflowError('upload_failed')
    try {
      await putOnce(authorization, bytes, callerSignal, opts)
      return { publicUrl: authorization.publicUrl }
    } catch (error: unknown) {
      lastError = error
      if (error instanceof MediaWorkflowError) {
        // 4xx 和确定性校验失败不重试；5xx / 网络失败进入剩余预算。
        throw error
      }
      if (callerSignal.aborted || attempt >= maxAttempts) break
      await delay(retryDelayMs * 2 ** (attempt - 1), callerSignal)
    }
  }
  if (lastError instanceof MediaWorkflowError) throw lastError
  opts.onFailure?.('put', callerSignal.aborted ? 'aborted' : describeTransport(lastError))
  throw new MediaWorkflowError('upload_failed')
}
