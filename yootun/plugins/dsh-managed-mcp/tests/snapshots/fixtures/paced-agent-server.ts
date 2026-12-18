/**
 * 快照场景专用的稳定 Agent 面 MCP 假服务（stateless Streamable HTTP）：
 * 行为与 `tests/fixture-agent-server.ts` 的 healthy 模式同形——按
 * `AGENT_TOOL_NAMES` 广播、图片创建按 `count` 返回合成受理快照、媒体查询
 * 按每 id 脚本逐次返回预设投影、记录 Authorization 头与全部 tools/call
 * 载荷。差异三点：受理 id 是固定合成值（authored 录制必须预先引用确定的
 * id）；媒体查询没有单任务兜底——脚本耗尽或未预设 id 的查询一律失败并
 * 计入 `unexpectedGets`，避免会话意外退到单任务投影；另开 `/__tools-ready`
 * 控制端点接收 gate-services 对 Agent 面工具注册完成的真实上报。改动该
 * 上游 fixture 的工具广播或投影形态时需同步本文件。仅本目录快照场景使用。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createMcpHandler, McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node'
import { z } from 'zod'
import { AGENT_TOOL_NAMES, IMAGE_TASK_CREATE_TOOL } from '../../../src/guard.ts'

/** 一次 tools/call 到达假服务的完整载荷。 */
export interface PacedAgentCallPayload {
  /** Upstream tool name at tools/call. */
  name: string
  /** Parsed arguments object exactly as the client sent it. */
  arguments: unknown
}

/** 运行中的稳定假服务与观测面。 */
export interface PacedAgentFixture {
  url: string
  /** 每个请求的 Authorization 头（连接观测，按到达顺序）。 */
  authorization: Array<string | undefined>
  /** tools/call 的工具名（按到达顺序）。 */
  toolCalls: string[]
  /** tools/call 的完整载荷（按到达顺序）。 */
  callPayloads: PacedAgentCallPayload[]
  /** 每实例每 id 的确定性逐次查询脚本：第 n 次查询返回脚本第 n 项。 */
  batchGetScripts: Map<string, readonly object[]>
  /** 脚本耗尽后或未预设 id 的媒体查询次数（场景收尾断言恒为 0）。 */
  unexpectedGets: number
  /**
   * 等待 Agent 面工具在 dsh 进程内完成注册：gate-services 监听注册表
   * `tools/change`，观察到 `mcp__yootun-agent__` 前缀注册数达到广播数后
   * 经 `/__tools-ready` 上报；本方法在预算内未等到即拒绝。
   * @param budgetMs - 注册就绪预算（毫秒）。
   */
  agentToolsReady: (budgetMs: number) => Promise<void>
  close: () => Promise<void>
}

/** 图片创建入参 schema（结构示例：`count` 缺省 1）。 */
const pacedImageCreateSchema = z.object({
  request: z.looseObject({ channel: z.string(), model: z.string(), prompt: z.string() }),
  count: z.number().int().min(1).max(4).optional(),
  confirm: z.literal(true),
  idempotencyKey: z.string().min(1).max(128),
})

/** 媒体任务查询入参 schema（只收服务端 id）。 */
const pacedMediaTaskGetSchema = z.object({ id: z.string() })

/** 固定合成受理 id（authored 录制引用的确定性值）。 */
export const PACED_BATCH_ACCEPT_ID = 'ark_image_batch_0f1e2d3c4b5a69788796a5b4c3d2e1f0'
export const PACED_SINGLE_ACCEPT_ID = 'ark_image_0f1e2d3c4b5a69788796a5b4c3d2e1f0'

/** 批次受理时刻（authored 录制与查询投影共用的固定合成值）。 */
export const PACED_ACCEPTED_AT = '2026-12-15T08:32:00Z'

/** Text-only MCP result carrying one JSON payload. */
function pacedJsonResult(payload: object): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

/** 批次受理快照的投影对象（驱动期望与响应共用同一事实源）。 */
export function pacedBatchAcceptance(requestedCount: number): object {
  return {
    id: PACED_BATCH_ACCEPT_ID,
    channel: 'ark',
    kind: 'image',
    status: 'queued',
    requestedCount,
    created_at: PACED_ACCEPTED_AT,
    idempotentReplay: false,
  }
}

/** 单图受理快照（固定合成 id）。 */
function pacedSingleSnapshot(): CallToolResult {
  return pacedJsonResult({
    id: PACED_SINGLE_ACCEPT_ID,
    channel: 'ark',
    kind: 'image',
    status: 'queued',
    created_at: PACED_ACCEPTED_AT,
    idempotentReplay: false,
  })
}

/** 批次受理快照（固定合成 id，仅 N>1）。 */
function pacedBatchSnapshot(requestedCount: number): CallToolResult {
  return pacedJsonResult(pacedBatchAcceptance(requestedCount))
}

/** 媒体查询失败信封：脚本不覆盖的查询按未找到失败，绝不退回单任务投影。 */
function pacedQueryFailed(id: string, served: number): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({
      code: 'MEDIA_TASK_NOT_FOUND',
      message: `no scripted projection for get ${String(served + 1)} of id ${id}`,
    }) }],
    isError: true,
  }
}

/**
 * 启动稳定假服务。
 * @returns the running fixture.
 */
export async function startPacedAgentFixture(): Promise<PacedAgentFixture> {
  const authorization: Array<string | undefined> = []
  const toolCalls: string[] = []
  const callPayloads: PacedAgentCallPayload[] = []
  const batchGetScripts = new Map<string, readonly object[]>()
  const servedGets = new Map<string, number>()
  let unexpectedGets = 0
  let lastObservedAgentToolCount = 0
  const ready = Promise.withResolvers<void>()
  const handler = createMcpHandler(({ requestInfo }) => {
    const mcp = new McpServer(
      { name: 'yootun-agent', version: '1.0.0' },
      { capabilities: { tools: {} } },
    )
    for (const toolName of AGENT_TOOL_NAMES) {
      if (toolName === IMAGE_TASK_CREATE_TOOL) {
        mcp.registerTool(toolName, { description: `fixture ${toolName}`, inputSchema: pacedImageCreateSchema }, (args) => {
          toolCalls.push(toolName)
          callPayloads.push({ name: toolName, arguments: args })
          const count = args.count ?? 1
          return count > 1 ? pacedBatchSnapshot(count) : pacedSingleSnapshot()
        })
        continue
      }
      if (toolName === 'yootun_media_task_get') {
        mcp.registerTool(toolName, { description: `fixture ${toolName}`, inputSchema: pacedMediaTaskGetSchema }, (args) => {
          toolCalls.push(toolName)
          callPayloads.push({ name: toolName, arguments: args })
          // 逐次推进在 handler 内同步完成：第 n 次查询必得脚本第 n 项，
          // 与请求到达时序、并发轮询都无关。
          const served = servedGets.get(args.id) ?? 0
          servedGets.set(args.id, served + 1)
          const projection = batchGetScripts.get(args.id)?.[served]
          if (projection === undefined) {
            unexpectedGets += 1
            return pacedQueryFailed(args.id, served)
          }
          return pacedJsonResult(projection)
        })
        continue
      }
      mcp.registerTool(toolName, { description: `fixture ${toolName}`, inputSchema: z.looseObject({}) }, async (args): Promise<CallToolResult> => {
        toolCalls.push(toolName)
        callPayloads.push({ name: toolName, arguments: args })
        return { content: [{ type: 'text', text: `ok:${toolName}` }] }
      })
    }
    void requestInfo
    return mcp
  })
  const handle = toNodeHandler(handler)
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.url === '/__tools-ready' && request.method === 'POST') {
      let body = ''
      request.on('data', (chunk: Buffer) => { body += chunk.toString() })
      request.on('end', () => {
        try {
          const report = JSON.parse(body) as { count?: unknown }
          lastObservedAgentToolCount = typeof report.count === 'number' ? report.count : lastObservedAgentToolCount
          if (report.count === AGENT_TOOL_NAMES.length) ready.resolve()
          response.writeHead(204).end()
        } catch (error: unknown) {
          response.writeHead(400).end(String(error))
        }
      })
      return
    }
    authorization.push(request.headers.authorization)
    handle(request as NodeIncomingMessageLike, response).catch((error: unknown) => {
      response.writeHead(500).end(String(error))
    })
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('paced agent fixture has no TCP address')
  return {
    url: `http://127.0.0.1:${String(address.port)}/mcp`,
    authorization,
    toolCalls,
    callPayloads,
    batchGetScripts,
    get unexpectedGets(): number {
      return unexpectedGets
    },
    agentToolsReady: (budgetMs: number): Promise<void> => {
      if (lastObservedAgentToolCount === AGENT_TOOL_NAMES.length) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`the Agent face never completed tool registration: last observed ${String(lastObservedAgentToolCount)} of ${String(AGENT_TOOL_NAMES.length)} within ${String(budgetMs)}ms`))
        }, budgetMs)
        void ready.promise.then(() => {
          clearTimeout(timer)
          resolve()
        }, () => undefined)
      })
    },
    close: async () => {
      await handler.close()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      })
    },
  }
}
