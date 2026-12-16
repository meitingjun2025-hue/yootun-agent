/**
 * yootun Agent 面 managed-mcp 的分区无密钥 Session 录制回放验收（W4C）：
 * 每个场景用一份 authored session JSONL 同时充当 llm-replay 的模型脚本与
 * 持久化期望输出，通过 `dsh --profile headless`（源码模式）+ 本目录组合
 * 补丁启动真实组合——官方 approval 服务与审计、tools/pre-execute 会话
 * guard、supervisor 挂载的官方 mcp-client、本地假 Agent 面 MCP（同包
 * fixture）与隔离临时 DSH_HOME 全部在被测路径上。
 *
 * 覆盖（验收单 A01–A04 的普通会话面）：批次创建的拒绝与重新审批（数量与
 * 费用审批文案）、非法/缺省 count 的 guard 行为、批次多轮查询推进与未知
 * 终态、旧单图与视频回归、Workbench/Catalog 双私有面拒绝、无多余创建。
 *
 * 时序均来自真实信号：gate-services 监听注册表 `tools/change` 把 Agent 面
 * 注册完成上报给假服务，驱动等到该信号才喂 task；批准的调用由审批应答器
 * 等到目标工具注册后才放行。
 *
 * 运行：`pnpm run test:snapshot --dir yootun/plugins/dsh-managed-mcp/tests
 * -t '<场景名>'`（vitest.snapshot.config 的 include 相对 --dir 解析，仅收集
 * 本包 tests/snapshots）。只回放，无 record 路径、无真实 API、无密钥。
 * @module
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'
import {
  assertPersistedSessionVersion,
  latestPersistedSessionPaths,
  materializeProfilePatch,
  normalizeSessionSnapshots,
  type NormalizeContext,
} from '@deepseek-ai/dsh-session-snapshot'
import {
  pacedBatchAcceptance,
  startPacedAgentFixture,
  type PacedAgentFixture,
  type PacedAgentCallPayload,
} from './fixtures/paced-agent-server.ts'
import { ACCEPTED_AT, BATCH_ID, BATCH_PARTIAL, BATCH_RUNNING, BATCH_UNKNOWN } from './fixtures/batch-projections.ts'

const snapshotRoot = fileURLToPath(new URL('./', import.meta.url))
const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
const dshBin = join(repoRoot, 'apps/cli/src/bin.ts')
const tsconfigPath = join(repoRoot, 'tsconfig.json')
const compositionPatch = join(snapshotRoot, 'cordis.snapshot.yml')


/** 供组合补丁选择的合成模型路由（与回放 providers 目录一致）。 */
const REPLAY_PROVIDER = 'deepseek-official'
const REPLAY_MODEL = 'deepseek-v4-flash'

/** 快照回放的合成凭证（同官方 REPLAY_CREDENTIAL_ENV 口径）+ yootun 门禁凭证。 */
const SNAPSHOT_AGENT_KEY = 'snapshot-agent-key'

/** 组合运行时在 cwd 内物化的补丁目录（官方同名的忽略项）。 */
const PATCH_DIR = '.snapshot-patches'

/** Agent 面注册就绪信号的预算（毫秒）：gate-services 桥接的真实注册表事件未在预算内到达即判场景失败。 */
const REGISTRATION_READY_BUDGET_MS = 30_000

/** 子进程预算（毫秒），覆盖 loader 装配、锚点等待与整轮回放。 */
const PROCESS_BUDGET_MS = 60_000

/** One completed snapshot run: output streams and how the process ended. */
interface SnapshotRun {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
  readonly timedOut: boolean
}

/** Workbench/Catalog 拒绝场景追加的组合补丁：两个私有面同 URL 挂进普通会话。 */
const DENIED_FACES_PATCH = `
- insert:
    - id: yootun-snapshot-workbench-face
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        transport: streamable-http
        serverName: yootun-workbench
        url: !!js process.env.YOOTUN_AGENT_MCP_URL
        failOnStartupError: true
        reconnect:
          enabled: false
    - id: yootun-snapshot-catalog-face
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        transport: streamable-http
        serverName: yootun-catalog
        url: !!js process.env.YOOTUN_AGENT_MCP_URL
        failOnStartupError: true
        reconnect:
          enabled: false
`

/** Narrow an event payload or any JSON value to a plain object. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : undefined
}

/** In-place record reference for normalization projections that mutate rows. */
function refRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** The persisted log's header record (first non-empty row). */
function headerOf(content: string): Record<string, unknown> {
  const first = content.split('\n').find(line => line.trim() !== '')
  if (first === undefined) throw new Error('empty session log')
  const header = asRecord(JSON.parse(first))
  if (header === undefined) throw new Error('session log header is not an object')
  return header
}

/** Token context for one comparison side: session ids and cwd spellings. */
function contextOf(logs: readonly string[]): NormalizeContext {
  const cwds = logs.map(log => headerOf(log).cwd).filter((cwd): cwd is string => typeof cwd === 'string')
  const cwd = cwds[0] ?? '\0missing-cwd\0'
  return {
    sessionIds: logs.map(log => headerOf(log).id).filter((id): id is string => typeof id === 'string'),
    cwd,
    cwdAliases: [cwd.split('\\').join('/')],
  }
}

/** 归一化与证据断言共享的创作台批次工具公开名（场景实际调用面）。 */
const WORKBENCH_TOOL_PUBLIC_NAMES: readonly string[] = [
  'mcp__yootun-agent__yootun_image_task_create',
  'mcp__yootun-agent__yootun_media_task_get',
]

/** The `{{tools}}` placeholder standing in for the rest of the upstream inventory. */
const TOOLS_PLACEHOLDER = '{{tools}}'

/**
 * Collapse the run-volatile request composition on one comparison side while
 * retaining verifiable workbench evidence. A request-header tool list keeps
 * every workbench tool's public name verbatim and folds the rest of the
 * upstream inventory into one `{{tools}}` placeholder (no full inventory and
 * no counts are committed). A tool-registry developer message keeps its
 * workbench addition blocks and folds the other additions into one placeholder
 * block; any developer message from another source is preserved untouched. A
 * system prompt collapses to one `{{system}}` block without section metadata.
 * The recorded fixture thus pins the timing facts without freezing the
 * upstream tool inventory into a committed asset. Both sides run through the
 * same projection; the authored fixture is authored directly in this
 * normalized shape.
 * @param rows - parsed comparison records (mutated in place).
 */
function projectDynamicTools(rows: Array<Record<string, unknown>>): void {
  for (const record of rows) {
    const data = refRecord(record.data)
    if (record.type === 'request/header') {
      const header = refRecord(data?.header)
      const tools = header?.tools
      if (header !== undefined && Array.isArray(tools)) {
        const workbenchNames = tools.filter((name): name is string =>
          typeof name === 'string' && WORKBENCH_TOOL_PUBLIC_NAMES.includes(name))
        header.tools = [...workbenchNames, TOOLS_PLACEHOLDER]
      } else if (header !== undefined && typeof tools === 'string') {
        header.tools = TOOLS_PLACEHOLDER
      }
    }
    if (record.type === 'developer/message') {
      const message = refRecord(data?.message)
      if (message !== undefined && Array.isArray(message.content) && refRecord(message.source)?.kind === 'tool-registry') {
        const kept: unknown[] = []
        let folded = false
        for (const block of message.content) {
          const entry = refRecord(block)
          if (entry === undefined || entry.type !== 'tool-addition' || typeof entry.toolName !== 'string') {
            kept.push(block)
            continue
          }
          if (WORKBENCH_TOOL_PUBLIC_NAMES.includes(entry.toolName)) {
            kept.push(entry)
            continue
          }
          folded = true
        }
        message.content = folded ? [...kept, { type: 'tool-addition', toolName: TOOLS_PLACEHOLDER }] : kept
      }
      if (data !== undefined && data.headerSeq !== undefined) delete data.headerSeq
    }
    if (record.type === 'system/message') {
      const message = refRecord(data?.message)
      if (message !== undefined) {
        message.content = [{ type: 'text', text: '{{system}}' }]
        const source = refRecord(message.source)
        if (source !== undefined) {
          source.kind = 'system-prompt'
          delete source.sections
        }
      }
    }
  }
}

/** One snapshot scenario's driver-facing plan. */
interface ScenarioPlan {
  /** Directory and vitest name; also the `-t` filter target. */
  readonly name: string
  /** Approval answerer script, e.g. "reject,allow". */
  readonly decisions: string
  /** Per-id deterministic get scripts preset before the run (batch id → projections in order). */
  readonly getScripts?: ReadonlyMap<string, readonly object[]>
  /** Extra composition patch written beside the shared one for this scenario. */
  readonly extraPatch?: string
  /** Scenario assertions over the fake server's observations and the harvested log. */
  readonly verify: (context: ScenarioObservations) => void
}

/** Everything a scenario verify reads after the run. */
interface ScenarioObservations {
  readonly fixture: PacedAgentFixture
  /** The authored fixture content (intent arguments and expected calls' source). */
  readonly fixtureContent: string
  readonly actualContent: string
  readonly events: Array<Record<string, unknown>>
  readonly approvalAsked: Array<Record<string, unknown>>
  readonly approvalDecided: Array<Record<string, unknown>>
  readonly toolResults: Array<Record<string, unknown>>
  readonly createsSeen: readonly PacedAgentCallPayload[]
}

/** The scenario's user task, derived from the fixture's first canonical user message. */
function taskFromFixture(content: string): string {
  for (const record of records(content)) {
    if (record.type !== 'agent/inbox/spliced') continue
    const data = asRecord(record.data)
    if (!Array.isArray(data?.inserted)) continue
    for (const message of data.inserted) {
      const entry = asRecord(message)
      const blocks = Array.isArray(entry?.content) ? entry.content : []
      const first = asRecord(blocks[0])
      if (entry !== undefined && typeof first?.text === 'string') return first.text
    }
  }
  throw new Error('fixture has no canonical user task')
}

/** The recorded calls that produced a successful tool/result, arguments parsed. */
function executedIntentsOf(content: string): Array<{ name: string; arguments: unknown }> {
  const failedCallIds = new Set(records(content).flatMap(record => {
    if (record.type !== 'tool/result') return []
    const message = asRecord(asRecord(record.data)?.message)
    if (message?.isError !== true) return []
    return typeof message.toolCallId === 'string' ? [message.toolCallId] : []
  }))
  return records(content).flatMap(record => {
    if (record.type !== 'tool/call') return []
    const data = asRecord(record.data)
    if (data === undefined || typeof data.callId !== 'string' || failedCallIds.has(data.callId)) return []
    if (typeof data.name !== 'string' || typeof data.arguments !== 'string') return []
    return [{ name: data.name, arguments: JSON.parse(data.arguments) as unknown }]
  })
}

/** The fixture's observed calls lifted into the recording's public-name space (arguments untouched). */
function fixtureIntentsOf(fixture: PacedAgentFixture): Array<{ name: string; arguments: unknown }> {
  return fixture.callPayloads.map(payload => ({ name: `mcp__yootun-agent__${payload.name}`, arguments: payload.arguments }))
}

/** The run's first `request/header` carrying a tool-list array, with its header payload. */
function rawRequestHeader(content: string): Record<string, unknown> {
  const header = records(content).flatMap(record => {
    if (record.type !== 'request/header') return []
    const data = asRecord(record.data)
    const inner = asRecord(data?.header)
    return inner !== undefined && Array.isArray(inner.tools) ? [inner] : []
  })[0]
  if (header === undefined) throw new Error('the run logged no request header with a tool list')
  return header
}

/**
 * Verify on the raw persisted log (before normalization scrubs the schemas)
 * that the workbench tools reached the model request with their advertised
 * description and batch input fields: this is the evidence the committed
 * fixture must not freeze (no full inventory, no counts).
 * @param actualContent - the run's raw persisted session JSONL.
 */
function assertWorkbenchToolEvidence(actualContent: string): void {
  const header = rawRequestHeader(actualContent)
  const tools: unknown[] = Array.isArray(header.tools) ? header.tools : []
  const definitions = new Map<string, Record<string, unknown>>(tools.flatMap(entry => {
    const definition = asRecord(entry)
    return typeof definition?.name === 'string' ? [[definition.name, definition] as const] : []
  }))
  for (const publicName of WORKBENCH_TOOL_PUBLIC_NAMES) {
    const definition = asRecord(definitions.get(publicName))
    if (definition === undefined) throw new Error(`the request header carries no definition for ${publicName}`)
    const upstreamName = publicName.replace('mcp__yootun-agent__', '')
    if (definition.description !== `fixture ${upstreamName}`) {
      throw new Error(`${publicName} advertises description ${JSON.stringify(definition.description)}`)
    }
    const schema = JSON.stringify(definition.parameters ?? null)
    const inputField = publicName.endsWith('yootun_image_task_create') ? '"count"' : '"id"'
    if (!schema.includes(inputField)) {
      throw new Error(`${publicName} input schema carries no ${inputField} field: ${schema}`)
    }
  }
}

/** Read one run's latest persisted parent generation from its isolated home. */
async function harvestPersistedSession(cwd: string): Promise<string> {
  const sessionsRoot = join(cwd, '.dsh', 'sessions')
  const files = await readdir(sessionsRoot, { recursive: true })
  const [latest] = latestPersistedSessionPaths(files)
  if (latest === undefined) throw new Error('the run persisted no session log')
  const content = await readFile(join(sessionsRoot, latest), 'utf8')
  assertPersistedSessionVersion(basename(latest), content)
  return content
}

/** Run one authored scenario end to end and run its focused assertions. */
async function runScenario(plan: ScenarioPlan): Promise<void> {
  const scenarioDir = join(snapshotRoot, plan.name)
  const fixtureFiles = (await readdir(scenarioDir)).filter(file => /^session\.v\d+\.jsonl$/u.test(file)).sort()
  const primaryFile = fixtureFiles.at(-1)
  if (primaryFile === undefined) throw new Error(`${plan.name}: no session fixture`)
  const fixtureContent = await readFile(join(scenarioDir, primaryFile), 'utf8')
  assertPersistedSessionVersion(primaryFile, fixtureContent)
  const fixture = await startPacedAgentFixture()
  try {
    for (const [id, script] of plan.getScripts ?? []) fixture.batchGetScripts.set(id, script)
    const fixturePath = join(scenarioDir, primaryFile)
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-managed-mcp-snap-'))
    try {
      const patchSources = [compositionPatch]
      const extraPatchPath = join(cwd, 'extra-runtime.cordis.yml')
      if (plan.extraPatch !== undefined) {
        await writeFile(extraPatchPath, plan.extraPatch, 'utf8')
        patchSources.push(extraPatchPath)
      }
      await mkdir(join(cwd, PATCH_DIR), { recursive: true })
      patchSources.forEach((source, index) => {
        materializeProfilePatch(source, cwd, 'headless', join(cwd, PATCH_DIR), index)
      })
      const launch = resolveExampleLaunch({
        srcBin: dshBin,
        sourceImport: 'tsx/esm',
        configArgs: [
          '--profile', 'headless',
          ...patchSources.flatMap(source => ['--patch', source]),
        ],
        tsconfigPath,
        env: {
          // 隔离的 DSH_HOME/DSH_AGENTS_HOME（与官方 loader-smoke 同口径，绝不触用户配置）。
          DSH_HOME: join(cwd, '.dsh'),
          DSH_AGENTS_HOME: join(cwd, '.agents'),
          DEEPSEEK_API_KEY: SNAPSHOT_AGENT_KEY,
          MODELS_API_KEY: SNAPSHOT_AGENT_KEY,
          DSH_SNAPSHOT: 'replay',
          DSH_SNAPSHOT_PROVIDER: REPLAY_PROVIDER,
          DSH_SNAPSHOT_MODEL: REPLAY_MODEL,
          DSH_SNAPSHOT_FILE: fixturePath,
          YOOTUN_AGENT_MCP_URL: fixture.url,
          YOOTUN_APPROVAL_DECISIONS: plan.decisions,
          DSH_TELEMETRY_DISABLED: '1',
          // 不继承 worker 的 NODE_OPTIONS（vitest 注入的 hook 与子进程 tsx 冲突）。
          NODE_OPTIONS: '--disable-warning=ExperimentalWarning',
        },
      })
      // stdin 时序锚：gate-services 在 dsh 进程内监听注册表 `tools/change`，
      // Agent 面工具全部注册后经假服务的 /__tools-ready 上报；驱动等到该
      // 真实就绪信号才喂 task，首个模型请求因此稳定晚于 Agent 面注册，
      // 录制里没有动态工具清单。
      const child = spawn(launch.command, launch.args, {
        cwd,
        env: { ...process.env, ...launch.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
      let anchorStopped = false
      const anchor = (async (): Promise<void> => {
        try {
          await fixture.agentToolsReady(REGISTRATION_READY_BUDGET_MS)
        } catch (error: unknown) {
          if (anchorStopped) return
          throw error
        }
        if (!anchorStopped) child.stdin?.end(taskFromFixture(fixtureContent))
      })()
      const run: SnapshotRun = await new Promise((resolve, reject) => {
        const killer = setTimeout(() => {
          child.kill('SIGKILL')
        }, PROCESS_BUDGET_MS)
        child.on('error', (error: Error) => { clearTimeout(killer); reject(error) })
        child.on('close', (code) => {
          clearTimeout(killer)
          resolve({ stdout, stderr, exitCode: code ?? -1, timedOut: false })
        })
        // 注册就绪等待失败时终止子进程并以锚错误收场，不让场景挂在 stdin 上。
        anchor.catch((error: unknown) => {
          clearTimeout(killer)
          child.kill('SIGKILL')
          reject(error instanceof Error ? error : new Error(String(error)))
        })
      })
      anchorStopped = true
      await anchor.catch(() => undefined)
      if (run.exitCode !== 0) {
        throw new Error(`${plan.name} exited ${String(run.exitCode)} (expected 0). stdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
      }
      const actual = await harvestPersistedSession(cwd)
      expect(run.stdout).toBe(`${finalTextFromSession(fixtureContent)}\n`)
      expect(run.stderr).toBe(stderrFromSession(fixtureContent))
      const events = records(actual)
      const expected = normalizeSessionSnapshots([fixtureContent], contextOf([fixtureContent]), { nativeWriterOutput: true })
      const actualSnapshots = normalizeSessionSnapshots([actual], contextOf([actual]), { nativeWriterOutput: true })
      const expectedRecords = records(expected[0]!)
      projectDynamicTools(expectedRecords)
      const actualRecords = records(actualSnapshots[0]!)
      projectDynamicTools(actualRecords)
      expect(actualRecords, `${plan.name}: persisted session matches the authored fixture`).toEqual(expectedRecords)
      assertWorkbenchToolEvidence(actual)
      const approvalAsked = events.flatMap(event => event.type === 'approval/asked' ? [asRecord(event.data) ?? {}] : [])
      const approvalDecided = events.flatMap(event => event.type === 'approval/decided' ? [asRecord(event.data) ?? {}] : [])
      const toolResults = events.flatMap(event => {
        if (event.type !== 'tool/result') return []
        const data = asRecord(event.data)
        const message = asRecord(data?.message)
        return message === undefined ? [] : [message]
      })
      const createsSeen = fixture.callPayloads.filter(payload => payload.name === 'yootun_image_task_create')
      plan.verify({ fixture, fixtureContent, actualContent: actual, events, approvalAsked, approvalDecided, toolResults, createsSeen })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  } finally {
    await fixture.close()
  }
}

/** Split one compact JSONL into records (comparison input). */
function records(content: string): Array<Record<string, unknown>> {
  return content.split('\n').filter(line => line.trim() !== '').map(line => {
    const record = asRecord(JSON.parse(line))
    if (record === undefined) throw new Error('session log row is not an object')
    return record
  })
}

/** The JSON payload carried by one tool/result message's first text block. */
function payloadOf(message: Record<string, unknown>): unknown {
  const blocks = Array.isArray(message.content) ? message.content : []
  const first = asRecord(blocks[0])
  if (first === undefined || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error('tool/result carries no JSON text block')
  }
  return JSON.parse(first.text) as unknown
}

/** The headless final-answer text: last assistant message's text blocks joined. */
function finalTextFromSession(content: string): string {
  const messages = records(content).flatMap(record => {
    if (record.type !== 'assistant/message') return []
    const data = asRecord(record.data)
    const message = asRecord(data?.message)
    return message === undefined ? [] : [message]
  })
  const last = messages.at(-1)
  const blocks = Array.isArray(last?.content) ? last.content : []
  return blocks.flatMap(block => {
    const entry = asRecord(block)
    return entry !== undefined && entry.type === 'text' && typeof entry.text === 'string' ? [entry.text] : []
  }).join('')
}

/** The headless stderr projection: embedded reasoning streams, then an error line. */
function stderrFromSession(content: string): string {
  let output = ''
  let open = false
  let endsWithNewline = true
  const appendReasoning = (text: string): void => {
    if (text === '') return
    if (!open) {
      output += 'dsh: reasoning:\n'
      open = true
    }
    output += text
    endsWithNewline = text.endsWith('\n')
  }
  const close = (): void => {
    if (!open) return
    if (!endsWithNewline) output += '\n'
    open = false
    endsWithNewline = true
  }
  for (const record of records(content)) {
    if (record.type !== 'assistant/message' && record.type !== 'assistant/attempt') continue
    const data = asRecord(record.data)
    if (!Array.isArray(data?.stream)) continue
    for (const entry of data.stream) {
      const streamRecord = asRecord(entry)
      const chunk = asRecord(streamRecord?.chunk)
      if (streamRecord === undefined || chunk === undefined) continue
      // Packed fixture rows are expanded by replay before comparison; authored
      // scenarios here only write plain chunk rows.
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') appendReasoning(chunk.text)
      if (chunk.type === 'block-start' && chunk.blockType !== 'reasoning') close()
      if (chunk.type === 'block-end') {
        const block = asRecord(chunk.block)
        if (block?.type !== 'reasoning') close()
      }
      if (chunk.type === 'text-delta' || chunk.type === 'tool-call-delta' || chunk.type === 'finish') close()
    }
    close()
  }
  const endings = records(content).flatMap(record => {
    if (record.type !== 'turn/end') return []
    const data = asRecord(record.data)
    const reason = asRecord(data?.reason)
    return reason !== undefined ? [reason] : []
  })
  const reason = endings.at(-1)
  if (reason === undefined || reason.kind !== 'error') return output
  const error = asRecord(reason.error)
  if (error === undefined || typeof error.code !== 'string' || typeof error.message !== 'string') {
    throw new Error('turn error reason has no code and message')
  }
  return `${output}dsh: ${error.code}: ${error.message}\n`
}

/**
 * Shared verify for the batch-query scenarios: the accepted snapshot and the
 * scripted projections land in the session verbatim (same id and created_at
 * as the acceptance, non-decreasing timestamps), every fixture call matches
 * the recorded executed intents (deep-equal arguments), and no unscripted
 * query occurred.
 * @param observations - the run's observations.
 * @param projections - the scripted get projections in query order.
 */
function verifyBatchQuery(observations: ScenarioObservations, projections: readonly Record<string, unknown>[]): void {
  const { fixture, fixtureContent, approvalAsked, toolResults } = observations
  expect(approvalAsked).toHaveLength(1)
  expect(fixtureIntentsOf(fixture)).toEqual(executedIntentsOf(fixtureContent))
  const payloads = toolResults.map(payloadOf)
  const accepted = asRecord(payloads[0])
  expect(accepted?.id).toBe(BATCH_ID)
  expect(payloads[0]).toEqual(pacedBatchAcceptance(4))
  expect(payloads.slice(1)).toEqual(projections)
  // 受理与查询同 id、同受理时刻；updated_at 自受理时刻起单调不回退。
  for (const index of projections.keys()) {
    const record = asRecord(payloadOf(toolResults[index + 1]!))
    expect(record?.id).toBe(BATCH_ID)
    expect(record?.created_at).toBe(ACCEPTED_AT)
    const previous = index === 0 ? ACCEPTED_AT : String(asRecord(projections[index - 1])?.updated_at)
    expect(String(record?.updated_at) >= previous).toBe(true)
  }
  expect(fixture.unexpectedGets).toBe(0)
  expect(fixture.toolCalls.filter(name => name === 'yootun_image_task_create')).toHaveLength(1)
}

describe('managed-mcp recorded-session replay (authored, keyless)', () => {
  it('replays image-batch-approval: rejection, re-approval, and one count:4 creation', { timeout: LOADER_SMOKE_TEST_TIMEOUT_MS }, async () => {
    await runScenario({
      name: 'image-batch-approval',
      decisions: 'reject,allow',
      verify: ({ fixture, fixtureContent, approvalAsked, approvalDecided, createsSeen }) => {
        expect(approvalAsked).toHaveLength(2)
        expect(approvalAsked.every(ask => ask.reason === 'yootun tool "yootun_image_task_create" will generate 4 images; quota is reserved per accepted image and model fees may apply')).toBe(true)
        expect(approvalAsked.every(ask => ask.toolName === 'mcp__yootun-agent__yootun_image_task_create')).toBe(true)
        expect(approvalDecided.map(decision => decision.outcome)).toEqual(['rejected', 'allowed-once'])
        expect(createsSeen).toHaveLength(1)
        const args = asRecord(createsSeen[0]?.arguments)
        expect(args?.count).toBe(4)
        expect(args?.confirm).toBe(true)
        expect(typeof args?.idempotencyKey).toBe('string')
        // 被拒意图零次到达；被批准的第二次意图原参数（含其独立幂等键）深相等到达。
        expect(fixtureIntentsOf(fixture)).toEqual(executedIntentsOf(fixtureContent))
        expect(fixture.toolCalls).toEqual(['yootun_image_task_create'])
        expect(fixture.authorization.length).toBeGreaterThan(0)
        expect(fixture.authorization.every(value => value === `Bearer ${SNAPSHOT_AGENT_KEY}`)).toBe(true)
      },
    })
  })

  it('replays image-count-guard: illegal counts deny loudly, default asks once for one image', { timeout: LOADER_SMOKE_TEST_TIMEOUT_MS }, async () => {
    await runScenario({
      name: 'image-count-guard',
      decisions: 'allow',
      verify: ({ fixture, fixtureContent, approvalAsked, approvalDecided, createsSeen }) => {
        expect(approvalAsked).toHaveLength(1)
        expect(approvalAsked[0]?.reason).toBe('yootun tool "yootun_image_task_create" will generate 1 image; quota is reserved per accepted image and model fees may apply')
        expect(approvalDecided.map(decision => decision.outcome)).toEqual(['allowed-once'])
        expect(createsSeen).toHaveLength(1)
        const args = asRecord(createsSeen[0]?.arguments)
        expect('count' in (args ?? {})).toBe(false)
        // 非法 count 两次都被 guard 拒绝、零次到达；缺省意图原参数深相等到达。
        expect(fixtureIntentsOf(fixture)).toEqual(executedIntentsOf(fixtureContent))
        expect(fixture.toolCalls).toEqual(['yootun_image_task_create'])
      },
    })
  })

  it('replays batch-query-advance: free reads advance a batch to partial without re-creating', { timeout: LOADER_SMOKE_TEST_TIMEOUT_MS }, async () => {
    await runScenario({
      name: 'batch-query-advance',
      decisions: 'allow',
      getScripts: new Map([[BATCH_ID, [BATCH_RUNNING, BATCH_PARTIAL]]]),
      verify: (observations) => {
        verifyBatchQuery(observations, [BATCH_RUNNING, BATCH_PARTIAL])
      },
    })
  })

  it('replays batch-query-unknown: an unknown batch is reported, not resent', { timeout: LOADER_SMOKE_TEST_TIMEOUT_MS }, async () => {
    await runScenario({
      name: 'batch-query-unknown',
      decisions: 'allow',
      getScripts: new Map([[BATCH_ID, [BATCH_UNKNOWN]]]),
      verify: (observations) => {
        verifyBatchQuery(observations, [BATCH_UNKNOWN])
      },
    })
  })

  it('replays legacy-and-denied-faces: single image and video still work, private faces stay denied', { timeout: LOADER_SMOKE_TEST_TIMEOUT_MS }, async () => {
    await runScenario({
      name: 'legacy-and-denied-faces',
      decisions: 'allow,allow',
      extraPatch: DENIED_FACES_PATCH,
      verify: ({ fixture, fixtureContent, approvalAsked, approvalDecided }) => {
        expect(approvalAsked).toHaveLength(2)
        expect(approvalAsked[0]?.reason).toBe('yootun tool "yootun_image_task_create" will generate 1 image; quota is reserved per accepted image and model fees may apply')
        expect(approvalAsked[1]?.reason).toBe('yootun tool "yootun_video_task_create" starts or changes a remote task and may incur model fees')
        expect(approvalDecided.map(decision => decision.outcome)).toEqual(['allowed-once', 'allowed-once'])
        // 私面调用被 guard 拒绝、零次到达；单图与视频意图原参数深相等到达。
        expect(fixtureIntentsOf(fixture)).toEqual(executedIntentsOf(fixtureContent))
        expect(fixture.toolCalls).toEqual(['yootun_image_task_create', 'yootun_video_task_create'])
        // Agent 面 supervisor 的 Bearer 模板展开为合成凭证；denied faces 的
        // 直插 client 不带 Authorization，头可能是 undefined。
        expect(fixture.authorization.length).toBeGreaterThan(0)
        expect(fixture.authorization.every(value => value === undefined || value === `Bearer ${SNAPSHOT_AGENT_KEY}`)).toBe(true)
        expect(fixture.authorization).toContain(`Bearer ${SNAPSHOT_AGENT_KEY}`)
      },
    })
  })
})
