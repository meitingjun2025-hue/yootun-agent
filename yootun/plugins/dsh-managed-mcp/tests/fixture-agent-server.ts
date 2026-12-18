/**
 * 假 Agent 面 MCP server（stateless Streamable HTTP fixture）：按
 * `AGENT_TOOL_NAMES` 暴露已分类的 Agent 工具，记录每次 HTTP 请求的
 * Authorization 头（连接观测）、tools/call 调用名与完整入参载荷。图片创建
 * 与媒体任务查询按正式契约广播其结构子集 schema——不是 tools.dofe.ai 的
 * 真实 FastMCP/Pydantic schema，仅作结构示例——并返回合成的受理快照 / 批次
 * 查询投影（无密钥、example.invalid 域名）；受理 id 状态归属本 fixture
 * 实例，按幂等键合成分配——实例内同键重放同 id、不同键各得一个 id，与
 * 「每个意图一个键」的契约语义对齐，同进程先后启动的独立实例互不共享；
 * 其余工具保持空 schema 的固定应答。`arrivals` 记录入站 HTTP 请求
 * （total 到达总数、rejected 在 reject 模式下被拒数），用于证明某次调用
 * 确实发出（或从未发出）网络请求，防止「请求已发出但被服务端校验拒绝」
 * 冒充「guard 未放行」的假通过。请求行为可切换（healthy / hold / reject），
 * 供自愈与状态投影用例驱动官方连接状态机。服务端 zod 校验只模拟「原参数
 * 到达」这一层，不代表 tools.dofe.ai 的 FastMCP/Pydantic 语义。仅测试使用。
 * @module
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createMcpHandler, McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node'
import { z } from 'zod'
import { AGENT_TOOL_NAMES, IMAGE_TASK_CREATE_TOOL } from '../src/guard.ts'

/** 请求行为模式：healthy 正常 MCP；hold 挂起至 release；reject 直接 500 并断开既有连接。 */
export type AgentFixtureMode = 'healthy' | 'hold' | 'reject'

/** One tools/call arriving at the fixture: exact name and parsed arguments. */
export interface AgentFixtureCallPayload {
  /** Upstream tool name at tools/call. */
  name: string
  /** Parsed arguments object exactly as the client sent it. */
  arguments: unknown
}

/** {@link startAgentFixture} 的构造选项。 */
export interface AgentFixtureOptions {
  /** 受理快照的 created_at（本实例的受理时刻，须与该批查询投影的 created_at 一致）；缺省为固定合成时刻。 */
  acceptedCreatedAt?: string | undefined
}

/** Running agent fixture and its observation surfaces. */
export interface AgentFixture {
  url: string
  /** Every request's Authorization header, in arrival order (connection telemetry). */
  authorization: Array<string | undefined>
  /** 入站 HTTP 计数（可变字段，读取即最新值）：total 为到达本服务器的请求总数（含 hold 挂起与 reject 拒绝）；rejected 为 reject 模式下被 500 拒绝的到达数。 */
  arrivals: { total: number; rejected: number }
  /** Tool names seen at tools/call, in arrival order. */
  toolCalls: string[]
  /** Full tools/call payloads (name + arguments), in arrival order. */
  callPayloads: AgentFixtureCallPayload[]
  /** 预设批次查询投影：批次 id → 投影对象（部分成功 / unknown 等合成录制）；未预设的 id 返回 queued 单任务投影。 */
  batchGetResults: Map<string, object>
  /** 切换请求行为（见 {@link AgentFixtureMode}）。 */
  setMode: (mode: AgentFixtureMode) => void
  /** 放行 hold 模式挂起的全部请求。 */
  release: () => void
  close: () => Promise<void>
}

/** 图片创建工具的入参 schema（结构示例：两面共用同一外层形态，`count` 缺省 1）。 */
const imageCreateSchema = z.object({
  request: z.looseObject({ channel: z.string(), model: z.string(), prompt: z.string() }),
  count: z.number().int().min(1).max(4).optional(),
  confirm: z.literal(true),
  idempotencyKey: z.string().min(1).max(128),
})

/** 媒体任务查询工具的入参 schema（只收服务端 id）。 */
const mediaTaskGetSchema = z.object({ id: z.string() })

/** Text-only MCP result carrying one JSON payload. */
function jsonResult(payload: object): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

/** 缺省受理时刻（固定合成值，仅结构示例）。 */
const DEFAULT_ACCEPTED_CREATED_AT = '2026-12-15T08:32:00Z'

/** 单图受理快照（假通道合成；形态按正式契约 MediaTaskCreateResult 原键集，id 由幂等键分配，created_at 为本实例受理时刻）。 */
function singleImageSnapshot(id: string, acceptedCreatedAt: string): CallToolResult {
  return jsonResult({
    id,
    channel: 'ark',
    kind: 'image',
    status: 'queued',
    created_at: acceptedCreatedAt,
    idempotentReplay: false,
  })
}

/** 批次受理快照（假通道合成；形态按正式契约 §2.2，仅 N>1，id 由幂等键分配，created_at 为本实例受理时刻）。 */
function batchImageSnapshot(id: string, requestedCount: number, acceptedCreatedAt: string): CallToolResult {
  return jsonResult({
    id,
    channel: 'ark',
    kind: 'image',
    status: 'queued',
    requestedCount,
    created_at: acceptedCreatedAt,
    idempotentReplay: false,
  })
}

/** 单任务查询投影（假通道合成；批次 id 未预设时的兜底）。 */
function singleTaskGetProjection(id: string): CallToolResult {
  return jsonResult({
    id,
    channel: 'ark',
    kind: 'image',
    status: 'queued',
    channel_status: null,
    result: null,
    created_at: '2026-12-15T08:32:00Z',
    updated_at: '2026-12-15T08:32:00Z',
    createdBy: 'demo-artist',
    robotId: null,
    request: { model: 'doubao-seedream-5-5-261028', size: '1K' },
    prompt: '高山湖泊与白帆，复古旅行海报',
  })
}

/**
 * Start the fake Agent-face MCP server.
 * @param options - 构造选项（受理时刻等）；缺省全部采用固定合成值。
 * @returns the running fixture.
 */
export async function startAgentFixture(options: AgentFixtureOptions = {}): Promise<AgentFixture> {
  const acceptedCreatedAt = options.acceptedCreatedAt ?? DEFAULT_ACCEPTED_CREATED_AT
  // 受理 id 状态归属本 fixture 实例：实例内同键重放同 id、不同键各得一个互不
  // 相同的合成 id；同进程先后启动的独立实例互不共享。放在实例闭包而非模块
  // 全局，保证同一进程里的多个 fixture 不会互相污染；每个 HTTP 请求的
  // handler 回调共享同一份实例状态，同键重放不会因 handler 重建而重置。
  // 后缀为递增序号的 32 位十六进制，与正式契约的 id 形态一致（仅合成）。
  const acceptedIds = new Map<string, string>()
  let acceptedSeq = 0
  function acceptedId(prefix: string, idempotencyKey: string): string {
    const mapKey = `image:${idempotencyKey}`
    const existing = acceptedIds.get(mapKey)
    if (existing !== undefined) return existing
    acceptedSeq += 1
    const id = `${prefix}${acceptedSeq.toString(16).padStart(32, '0')}`
    acceptedIds.set(mapKey, id)
    return id
  }
  const authorization: Array<string | undefined> = []
  const arrivals = { total: 0, rejected: 0 }
  const toolCalls: string[] = []
  const callPayloads: AgentFixtureCallPayload[] = []
  const batchGetResults = new Map<string, object>()
  let mode: AgentFixtureMode = 'healthy'
  let held: Array<() => void> = []
  const handler = createMcpHandler(({ requestInfo }) => {
    const mcp = new McpServer(
      { name: 'yootun-agent', version: '1.0.0' },
      { capabilities: { tools: {} } },
    )
    for (const toolName of AGENT_TOOL_NAMES) {
      if (toolName === IMAGE_TASK_CREATE_TOOL) {
        mcp.registerTool(toolName, { description: `fixture ${toolName}`, inputSchema: imageCreateSchema }, (args) => {
          toolCalls.push(toolName)
          callPayloads.push({ name: toolName, arguments: args })
          const count = args.count ?? 1
          const id = acceptedId(count > 1 ? 'ark_image_batch_' : 'ark_image_', args.idempotencyKey)
          return count > 1 ? batchImageSnapshot(id, count, acceptedCreatedAt) : singleImageSnapshot(id, acceptedCreatedAt)
        })
        continue
      }
      if (toolName === 'yootun_media_task_get') {
        mcp.registerTool(toolName, { description: `fixture ${toolName}`, inputSchema: mediaTaskGetSchema }, (args) => {
          toolCalls.push(toolName)
          callPayloads.push({ name: toolName, arguments: args })
          const preset = batchGetResults.get(args.id)
          if (preset !== undefined) return jsonResult(preset)
          return singleTaskGetProjection(args.id)
        })
        continue
      }
      mcp.registerTool(toolName, { description: `fixture ${toolName}`, inputSchema: z.object({}) }, async (): Promise<CallToolResult> => {
        toolCalls.push(toolName)
        return { content: [{ type: 'text', text: `ok:${toolName}` }] }
      })
    }
    void requestInfo
    return mcp
  })
  const handle = toNodeHandler(handler)
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    arrivals.total += 1
    authorization.push(request.headers.authorization)
    if (mode === 'reject') {
      arrivals.rejected += 1
      response.writeHead(500).end('fixture reject')
      return
    }
    if (mode === 'hold') {
      const gate = Promise.withResolvers<void>()
      held.push(gate.resolve)
      void gate.promise.then(() => {
        handle(request as NodeIncomingMessageLike, response).catch((error: unknown) => {
          response.writeHead(500).end(String(error))
        })
      })
      return
    }
    handle(request as NodeIncomingMessageLike, response).catch((error: unknown) => {
      response.writeHead(500).end(String(error))
    })
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('agent fixture has no TCP address')
  return {
    url: `http://127.0.0.1:${String(address.port)}/mcp`,
    authorization,
    arrivals,
    toolCalls,
    callPayloads,
    batchGetResults,
    setMode: (next) => {
      mode = next
      // reject 同时断开既有连接：已连接的官方 client 立即进入重连状态机。
      if (next === 'reject') server.closeAllConnections()
    },
    release: () => {
      const pending = held
      held = []
      for (const resolve of pending) resolve()
    },
    close: async () => {
      await handler.close()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => { if (error === undefined) resolve(); else reject(error) })
      })
    },
  }
}
