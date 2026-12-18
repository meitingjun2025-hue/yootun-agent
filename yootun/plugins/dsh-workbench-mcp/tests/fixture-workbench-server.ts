/**
 * 假 Workbench 面 MCP server（stateless Streamable HTTP fixture）：按域各注册
 * 少量工具覆盖测试路径（业务错误、慢调用、悬挂调用由指定工具承担），记录
 * Authorization 头与连接观测；可注入 serverName 不匹配、多广播一个额外工具、
 * 运行中新增工具、全请求 HTTP 状态故障与全请求延迟五种形态。工具名不代表
 * 服务端契约清单。仅测试使用。
 * @module
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createMcpHandler, McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node'
import { z } from 'zod'
import type { WorkbenchDomain } from '../src/whitelist.ts'

export interface WorkbenchFixtureOptions {
  /** initialize 返回的 serverInfo.name（缺省 'yootun-workbench'）。 */
  serverName?: string
  /** 多广播形态注入：额外广播的服务端先行工具名（缺省不广播）。 */
  extraTool?: string
  /**
   * 不合规广播形态注入：在 tools/list 响应里追加一个 outputSchema 顶层**没有**
   * `type: "object"` 的合成工具（缺省不注入）。SDK 自带的 McpServer 会把对象形态的
   * outputSchema 自动补成 type:"object"，所以这里改写响应而不是注册工具——复现
   * 2026-12-06 线上事故里 Python FastMCP 广播的 `{$defs, anyOf}` 形态。该工具只存在于
   * 广播，调用会得到服务端的 unknown-tool 错误。
   */
  malformedOutputSchemaTool?: string
  /**
   * 畸形条目注入：原样追加到 tools/list 的 `tools[]`（如 `null`、无 name 的对象），
   * 覆盖宽松取名的"逐条跳过、不致命"路径。缺省不注入。
   */
  malformedEntries?: readonly unknown[]
}

/** 一个到达 fixture 的请求观测：交错测试据此区分握手、刷新、业务调用与会话关闭。 */
export interface ObservedWorkbenchRequest {
  /** HTTP 方法（POST / DELETE / GET）。 */
  httpMethod: string
  /** 请求体的 JSON-RPC `method`；DELETE/GET 或不可解析为 JSON-RPC 对象的体为 undefined。 */
  rpcMethod: string | undefined
  /** Authorization 头原值。 */
  authorization: string | undefined
}

export interface WorkbenchFixture {
  url: string
  /** 每个请求的 Authorization 头（连接观测；也用作请求计数）。 */
  authorization: Array<string | undefined>
  /** 到达 fixture 的每个请求（含被屏障挂起的），按到达顺序。 */
  requests: ObservedWorkbenchRequest[]
  /** 到达 tools/call 的工具名。 */
  toolCalls: string[]
  /** 运行中向服务端新增一个广播工具（下一次请求起生效）。 */
  addExtraTool: (name: string) => void
  /** 注入全请求 HTTP 状态故障（null 恢复正常服务）。 */
  setFault: (status: number | null) => void
  /** 注入全请求延迟毫秒数（null 恢复立即分发；并发刷新观测用）。 */
  setRequestDelay: (ms: number | null) => void
  /**
   * 拦截后续匹配的请求并挂起（等待 {@linkcode releaseHeldRequests} 放行）；
   * 传 null 解除拦截（已挂起的不受影响）。放行时按到达顺序 dispatch，
   * 故障与延迟按放行时刻的状态生效。
   */
  holdRequests: (match: ((request: ObservedWorkbenchRequest) => boolean) | null) => void
  /** 放行挂起请求；传 match 只放行匹配的，其余保持挂起。 */
  releaseHeldRequests: (match?: (request: ObservedWorkbenchRequest) => boolean) => void
  /** 当前仍挂起的请求数。 */
  heldRequestCount: () => number
  close: () => Promise<void>
}

/** 业务错误工具：isError + 稳定错误 envelope。 */
const BUSINESS_ERROR_TOOL = 'workbench_xhs_task_cancel'
/** 慢工具：超过缺省调用预算后触发超时投影。 */
const SLOW_TOOL = 'workbench_douyin_export'
const SLOW_DELAY_MS = 1_500
/** 悬挂工具：永不返回，验证取消与卸载中止。 */
const HANG_TOOL = 'workbench_wx_collect_run_start'

/** 每域的 fixture 工具名；只覆盖测试路径，不表示服务端契约清单。 */
const FIXTURE_TOOLS: Readonly<Record<WorkbenchDomain, readonly string[]>> = Object.freeze({
  wx: ['workbench_wx_account_list', 'workbench_wx_work_list', HANG_TOOL],
  xhs: ['workbench_xhs_task_create', BUSINESS_ERROR_TOOL, 'workbench_xhs_hotboard_overview'],
  douyin: ['workbench_douyin_account_list', SLOW_TOOL, 'workbench_douyin_publish_schedule_list'],
  viral: ['workbench_viral_rewrite_rules_list', 'workbench_viral_workflow_start', 'workbench_viral_dashboard_get'],
  tos: ['workbench_tos_upload_authorize', 'workbench_tos_upload_commit', 'workbench_tos_upload_abort'],
  hr: ['workbench_hr_comptime_summary_list', 'workbench_hr_comptime_ledger_list'],
  im: ['workbench_im_bot_bind', 'workbench_im_bot_unbind'],
  media: ['workbench_media_tasks_list', 'workbench_media_tasks_summary', 'workbench_media_task_get'],
  image: ['workbench_image_task_create'],
})

/**
 * Rewrite one tools/list response (SSE frame or plain JSON) so it also
 * advertises a tool whose outputSchema lacks a root `type`. Any other body is
 * passed through untouched.
 * 仅适用于本夹具的文本（JSON / SSE）响应；二进制响应不在夹具范围内。
 * @param body - the buffered response body.
 * @param extras - the raw entries to append (malformed tool and/or arbitrary entries).
 * @returns the rewritten body, or `undefined` when the body is not a tools/list result.
 */
function appendMalformedTools(body: string, extras: readonly unknown[]): string | undefined {
  const isSse = body.startsWith('event:') || body.startsWith('data:')
  const dataLine = isSse ? body.split('\n').find(line => line.startsWith('data: ')) : undefined
  const jsonText = isSse ? (dataLine === undefined ? '' : dataLine.slice('data: '.length)) : body
  let parsed: unknown
  try { parsed = JSON.parse(jsonText) } catch { return undefined }
  const tools = (parsed as { result?: { tools?: unknown } } | null)?.result?.tools
  if (!Array.isArray(tools)) return undefined
  tools.push(...extras)
  const serialized = JSON.stringify(parsed)
  return isSse ? `event: message\ndata: ${serialized}\n\n` : serialized
}

/**
 * Drop `content-length` from writeHead headers (object or flat array form):
 * the rewritten body has a different length, and once `writeHead` runs the
 * header string is frozen (removeHeader would throw ERR_HTTP_HEADERS_SENT).
 */
function withoutContentLength(headers: Record<string, string> | string[]): Record<string, string> | string[] {
  if (Array.isArray(headers)) {
    const kept: string[] = []
    for (let index = 0; index < headers.length; index += 2) {
      if (String(headers[index]).toLowerCase() !== 'content-length') kept.push(String(headers[index]), String(headers[index + 1]))
    }
    return kept
  }
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'content-length') kept[name] = String(value)
  }
  return kept
}

/**
 * Normalize one response chunk (Buffer, Uint8Array, or string) to a Buffer
 * without stringifying byte arrays.
 */
function toBufferChunk(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof Uint8Array) return Buffer.from(chunk)
  return Buffer.from(String(chunk))
}

/**
 * Buffer a response and, if it turns out to be a tools/list result, append the
 * synthetic malformed tool before the body is flushed. `writeHead` generates
 * the header string immediately, so content-length must be kept out of the
 * headers from the start (the response goes out chunked).
 * @param response - the Node response to rewrite.
 * @param extras - the raw entries to append to every tools/list result.
 */
function rewriteToolListResponse(response: ServerResponse, extras: readonly unknown[]): void {
  const chunks: Buffer[] = []
  const originalEnd = response.end.bind(response)
  const originalWriteHead = response.writeHead.bind(response)
  const originalSetHeader = response.setHeader.bind(response)
  response.writeHead = ((status: number, ...rest: unknown[]) => {
    const [reasonOrHeaders, maybeHeaders] = rest
    if (typeof reasonOrHeaders === 'object' && reasonOrHeaders !== null) {
      return originalWriteHead(status, withoutContentLength(reasonOrHeaders as Record<string, string> | string[]))
    }
    if (maybeHeaders !== undefined && typeof maybeHeaders === 'object' && maybeHeaders !== null) {
      return originalWriteHead(status, reasonOrHeaders as string, withoutContentLength(maybeHeaders as Record<string, string> | string[]))
    }
    return originalWriteHead(status, ...(rest as [] | [string]))
  }) as typeof response.writeHead
  response.setHeader = ((name: string, value: string | string[]) => {
    if (name.toLowerCase() === 'content-length') return response
    return originalSetHeader(name, value)
  }) as typeof response.setHeader
  response.write = ((chunk: unknown) => {
    chunks.push(toBufferChunk(chunk))
    return true
  }) as typeof response.write
  response.end = ((...args: unknown[]) => {
    const trailing = args[0]
    if (typeof trailing === 'string' || trailing instanceof Uint8Array) {
      chunks.push(toBufferChunk(trailing))
    }
    const body = Buffer.concat(chunks).toString('utf8')
    const rewritten = appendMalformedTools(body, extras)
    if (rewritten === undefined) {
      originalEnd(body)
      return
    }
    originalEnd(rewritten)
  }) as typeof response.end
}

/**
 * Parse one request body into its JSON-RPC object. The observation consumes
 * the request stream, so the parsed object is also handed back to the MCP
 * handler as its pre-parsed body（`toNodeHandler` 用它重建 content-length）；
 * bodies without an object form (DELETE, GET streams, malformed JSON) return
 * `undefined` and fall through to the handler's own stream read.
 * @param body - the buffered request body.
 * @returns the parsed JSON-RPC object, or `undefined` when the body is not one.
 */
function parseRpcBody(body: Buffer): { method?: unknown } | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch (_bodyIsNotJson: unknown) {
    // DELETE / GET 流 / 非 JSON 体没有 RPC method；不是可诊断的失败。
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  return parsed as { method?: unknown }
}

/**
 * Start the fake Workbench-face MCP server.
 * @param options - identity and extra-advertisement injection.
 * @returns the running fixture.
 */
export async function startWorkbenchFixture(options: WorkbenchFixtureOptions = {}): Promise<WorkbenchFixture> {
  const authorization: Array<string | undefined> = []
  const requests: ObservedWorkbenchRequest[] = []
  const toolCalls: string[] = []
  const extraTools = new Set<string>(options.extraTool !== undefined ? [options.extraTool] : [])
  let faultStatus: number | null = null
  let requestDelayMs: number | null = null
  let holdMatch: ((request: ObservedWorkbenchRequest) => boolean) | null = null
  const held: Array<{ request: ObservedWorkbenchRequest; dispatch(): void; destroy(): void }> = []
  const serverName = options.serverName ?? 'yootun-workbench'
  const malformedTool = options.malformedOutputSchemaTool
  const listExtras: unknown[] = []
  if (malformedTool !== undefined) {
    listExtras.push({
      name: malformedTool,
      description: 'fixture: outputSchema without a root type (non-compliant broadcast)',
      inputSchema: { type: 'object', properties: {}, required: [] },
      outputSchema: { $defs: { A: { type: 'object' } }, anyOf: [{ $ref: '#/$defs/A' }] },
    })
  }
  if (options.malformedEntries !== undefined) listExtras.push(...options.malformedEntries)
  const handler = createMcpHandler(() => {
    const mcp = new McpServer(
      { name: serverName, version: '1.0.0' },
      { capabilities: { tools: {} } },
    )
    // 工厂按请求重建（stateless）：运行中新增的工具在下一次请求即广播。
    const names = [...Object.values(FIXTURE_TOOLS).flat(), ...extraTools]
    for (const toolName of names) {
      mcp.registerTool(toolName, { description: `fixture ${toolName}`, inputSchema: z.object({}) }, async (): Promise<CallToolResult> => {
        toolCalls.push(toolName)
        if (toolName === BUSINESS_ERROR_TOOL) {
          // 真实 Tools 稳定错误 envelope 形态（docs/1116/yootun-mcp.md §6.4）。
          return {
            content: [],
            isError: true,
            structuredContent: {
              error: { code: 'TASK_ALREADY_CANCELLED', message: 'task already cancelled', retryable: false, requestId: null },
            },
          }
        }
        if (toolName === SLOW_TOOL) await new Promise(resolve => setTimeout(resolve, SLOW_DELAY_MS))
        if (toolName === HANG_TOOL) await new Promise<void>(() => {})
        return { content: [], structuredContent: { ok: true, tool: toolName } }
      })
    }
    return mcp
  })
  const handle = toNodeHandler(handler)
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      const rpcBody = parseRpcBody(Buffer.concat(chunks))
      const observed: ObservedWorkbenchRequest = {
        httpMethod: request.method ?? '',
        rpcMethod: typeof rpcBody?.method === 'string' ? rpcBody.method : undefined,
        authorization: request.headers.authorization,
      }
      authorization.push(observed.authorization)
      requests.push(observed)
      const dispatch = (): void => {
        if (listExtras.length > 0) rewriteToolListResponse(response, listExtras)
        if (faultStatus !== null) {
          // 网关形态故障：不带 MCP 语义的原始状态响应（含上游形态的响应体）。
          response.writeHead(faultStatus, { 'content-type': 'text/plain' }).end('secret-upstream-body-must-not-leak')
          return
        }
        // 请求体已被观测消费：以预解析体供给 handler，避免其再读已耗尽的流。
        handle(request as NodeIncomingMessageLike, response, rpcBody).catch((error: unknown) => {
          response.writeHead(500).end(String(error))
        })
      }
      // 屏障命中的请求挂起等待放行；放行时按到达顺序 dispatch。
      if (holdMatch !== null && holdMatch(observed)) {
        held.push({ request: observed, dispatch, destroy: () => { response.destroy() } })
        return
      }
      if (requestDelayMs !== null) setTimeout(dispatch, requestDelayMs)
      else dispatch()
    })
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('workbench fixture has no TCP address')
  return {
    url: `http://127.0.0.1:${String(address.port)}/mcp`,
    authorization,
    requests,
    toolCalls,
    addExtraTool: (name: string) => { extraTools.add(name) },
    setFault: (status: number | null) => { faultStatus = status },
    setRequestDelay: (ms: number | null) => { requestDelayMs = ms },
    holdRequests: (match) => { holdMatch = match },
    releaseHeldRequests: (match?: (request: ObservedWorkbenchRequest) => boolean) => {
      const remaining: typeof held = []
      for (const entry of held.splice(0)) {
        if (match === undefined || match(entry.request)) entry.dispatch()
        else remaining.push(entry)
      }
      held.push(...remaining)
    },
    heldRequestCount: () => held.length,
    close: async () => {
      // 挂起的请求先销毁，否则其连接阻止 server.close 完成。
      for (const entry of held.splice(0)) entry.destroy()
      // 缺陷复现类用例可能留下未关闭的泄漏连接（旧世代产物覆盖缓存）：先强制断开，
      // 避免 handler/server 的关闭等待活动连接而挂起；正常关闭的用例不受影响。
      server.closeAllConnections()
      await handler.close()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      })
    },
  }
}
