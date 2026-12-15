/**
 * X1+X2 Host 基础测试：路由安全层（allowlist/schema/未知字段/体上限/同源/CSRF）、
 * action 处理器（browser/accounts/login/probe/removeLocal/collect）、本地投影
 * 与稳定错误收敛。
 * 运行：`node --test tests/host.test.ts`。
 */
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ACTION_SCHEMAS, ACTION_TOOL_MAP, MAX_BODY_BYTES, createRouteHandler, permitted, validateActionArgs } from '../src/route.ts'
import { LOCAL_ERROR_CODES, SERVER_COLLECT_ERROR_CODES, SERVER_REPORT_ERROR_CODES, STABLE_ERROR_CODES, XhsError, safeCode } from '../src/errors.ts'
import { disposeHostTasks } from '../src/lifecycle.ts'
import { buildRouteHandlers, createXhsHostDeps, type XhsHostDeps } from '../src/handlers.ts'
import { writeAccounts } from '../src/state.ts'
import { readRuns, updateRun } from '../src/runs.ts'
import { WORK_PUBLISH_SINCE_ISO } from '../src/parse.ts'
import { CollectError } from '../src/collector.ts'
import { Config } from '../src/index.ts'
import { createFakeChrome, createFakeWorkbench, postedPage, sessionCookie, userInfoPayload } from './fakes.ts'

/** 独立状态根目录（每用例新建，用后清理）。 */
async function tempRoot(): Promise<string> {
  const root = join(tmpdir(), `xhs-host-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(root, { recursive: true })
  return root
}

function fakeRes(responded: Array<{ status: number; payload: Record<string, unknown> }>): ServerResponse {
  let statusCode = 0
  return {
    get statusCode() { return statusCode },
    set statusCode(value: number) { statusCode = value },
    setHeader() {},
    end(payload: unknown) {
      responded.push({ status: statusCode, payload: JSON.parse(String(payload)) as Record<string, unknown> })
    },
  } as unknown as ServerResponse
}

/** 测试前置断言：即时占锁必须成功，失败的用例在此显式失败并收窄释放函数类型。 */
function mustRelease(release: (() => void) | null): () => void {
  if (release === null) throw new Error('测试前置失败：profile 锁未获取')
  return release
}

function fakeReq(body: unknown, headers: Record<string, unknown> = {}, remote = '127.0.0.1'): IncomingMessage {
  return {
    method: 'POST',
    socket: { remoteAddress: remote },
    headers: { 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    },
  } as unknown as IncomingMessage
}

/** 按名应答的默认 Workbench fake：采集入库链全链可应答，其余工具按 {} 应答（不依赖调用顺序）。 */
function defaultIngestWorkbench(runId = 'run-x'): ReturnType<typeof createFakeWorkbench>['face'] {
  return {
    async callTool(_caller, _domain, name, args) {
      const record = args as Record<string, unknown>
      const runIdArg = typeof record.runId === 'string' ? record.runId : runId
      switch (name) {
        case 'workbench_xhs_collect_run_start':
          return { structuredContent: { run: { run_id: runId, status: 'running' } }, content: null }
        case 'workbench_xhs_collect_run_set_list_meta':
          return { structuredContent: { run: { run_id: runIdArg } }, content: null }
        case 'workbench_xhs_collect_ingest_batch':
          return {
            structuredContent: {
              run: { run_id: runIdArg },
              batch: {
                batch_no: record.batchNo,
                status: 'completed',
                succeeded_work_ids: (Array.isArray(record.works) ? record.works as Array<{ work_id: string }> : []).map(work => work.work_id),
                failed_work_ids: [],
              },
              replayed: false,
            },
            content: null,
          }
        case 'workbench_xhs_collect_ingest_daily':
          return { structuredContent: { run: { run_id: runIdArg }, accountMetricsAccepted: 0, fansDailyAccepted: 0, fansProfileWritten: false }, content: null }
        case 'workbench_xhs_collect_run_finish':
          return { structuredContent: { run: { run_id: runIdArg, status: 'completed' }, settlement: { not_in_list_marked: 0, fan_count: null } }, content: null }
        default:
          return { structuredContent: {}, content: null }
      }
    },
  }
}

/** 组装带假 Chrome 与假 Workbench 的 deps（登录等待压缩为毫秒级）。 */
async function testDeps(root: string, options: {
  factory?: (state: import('./fakes.ts').FakeCreatorState) => import('../src/chrome.ts').ChromeFactory
  workbench?: ReturnType<typeof createFakeWorkbench>['face']
  probeFn?: import('../src/runner.ts').RunnerDeps['probeFn']
  collectFn?: import('../src/runner.ts').RunnerDeps['collectFn']
  /** 逐篇详情采集接缝（缺省空成果：详情阶段零请求零等待，按用例显式注入）。 */
  collectDetailsFn?: import('../src/runner.ts').RunnerDeps['collectDetailsFn']
} = {}): Promise<{ deps: XhsHostDeps; state: import('./fakes.ts').FakeCreatorState }> {
  const fake = createFakeChrome()
  const deps = createXhsHostDeps({
    root,
    workbench: options.workbench ?? defaultIngestWorkbench(),
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
    chromeFactory: options.factory === undefined ? fake.factory : options.factory(fake.state),
    ...(options.probeFn !== undefined ? { probeFn: options.probeFn } : {}),
    ...(options.collectFn !== undefined ? { collectFn: options.collectFn } : {}),
    // 详情阶段缺省空成果（1201）：无详情可采 → 无 ingest_detail_batch 调用，
    // 既有用例的应答脚本与断言不受影响。
    collectDetailsFn: options.collectDetailsFn ?? (async () => ({ details: [], failures: [], stopReason: null })),
  })
  deps.loginTimeoutMs = 80
  return { deps, state: fake.state }
}

// --- 采集入库测试夹具（1130 第 2 单）---

/** ok 探测接缝（runner 跳过真实 probeSession）。 */
function okProbeFn(accountId = 'acc-1'): NonNullable<import('../src/runner.ts').RunnerDeps['probeFn']> {
  return async () => ({ status: 'ok' as const, reason: null, profile: { accountId, nickname: '昵称甲', avatar: null } })
}

/** 固定成果（fakeCollectFn 与直接消费方共用）。 */
const FIXED_COLLECT_DATA: import('../src/collector.ts').CollectedAccountData = {
  works: [{ work_id: 'w1', title: '一', url: 'https://www.xiaohongshu.com/explore/w1', publish_time: '2026-06-15T00:00:00.000Z', imp_count: 10, view_count: 5 }],
  total: 1,
  pagesDone: 1,
  truncated: false,
  outOfRangeCount: 0,
  missingPublishTimeCount: 0,
  accountMetrics: [],
  fansDaily: [],
  fansSummary: null,
  fansProfile: null,
  audienceSnapshots: [],
}

/** 固定成果的数据中心采集接缝。 */
function fakeCollectFn(data: Partial<import('../src/collector.ts').CollectedAccountData> = {}): NonNullable<import('../src/runner.ts').RunnerDeps['collectFn']> {
  return async () => ({
    works: [{ work_id: 'w1', title: '一', url: 'https://www.xiaohongshu.com/explore/w1', publish_time: '2026-06-15T00:00:00.000Z', imp_count: 10, view_count: 5 }],
    total: 1,
    pagesDone: 1,
    truncated: false,
    outOfRangeCount: 0,
    missingPublishTimeCount: 0,
    accountMetrics: [],
    fansDaily: [],
    fansSummary: null,
    fansProfile: null,
    audienceSnapshots: [],
    ...data,
  })
}

/** 采集入库链的假 Workbench 应答脚本（account_list 对账 → ok 上报 → account_save → run_start → meta → batch → daily → finish → account_list 对账 → ok 上报）。 */
function ingestOutcomes(runId = 'run-x'): Array<{ structuredContent?: unknown }> {
  return [
    // 探测后 ok 上报的远端账号对账（状态非 ok → 走 floor 上报路径）。
    { structuredContent: { accounts: [{ account_id: 'acc-1', session_seq: 0, session_status: 'unknown' }] } },
    { structuredContent: {} }, // session_status_report（探测后 ok 上报）
    { structuredContent: {} }, // account_save（探测后自愈）
    { structuredContent: { run: { run_id: runId, status: 'running' } } }, // run_start
    { structuredContent: { run: { run_id: runId } } }, // set_list_meta
    { structuredContent: { run: { run_id: runId }, batch: { batch_no: 1, status: 'completed', succeeded_work_ids: ['w1'], failed_work_ids: [] }, replayed: false } },
    { structuredContent: { run: { run_id: runId }, accountMetricsAccepted: 0, fansDailyAccepted: 0, fansProfileWritten: false } },
    { structuredContent: { run: { run_id: runId, status: 'completed' }, settlement: { not_in_list_marked: 0, fan_count: null } } },
    // 采集后 ok 恢复上报的远端账号对账（同上，非 ok → 上报，remoteSync 'ok'）。
    { structuredContent: { accounts: [{ account_id: 'acc-1', session_seq: 1, session_status: 'unknown' }] } },
  ]
}

// --- 路由 schema 层 ---

test('连接器新码显式投影与本地新码登记（2026-11-26，分册 08 §5.2）', () => {
  const workbenchError = (code: string): Error => Object.assign(new Error(`x-${code}`), { name: 'WorkbenchMcpError', code })
  // 鉴权失败投影 UNAUTHORIZED（本地新码），不再收敛到兜底码。
  assert.equal(safeCode(workbenchError('workbench_unauthorized')), 'UNAUTHORIZED')
  // 服务端故障投影兜底码（xhs 无 WX_TOOL_UNAVAILABLE 同位码）。
  assert.equal(safeCode(workbenchError('workbench_server_error')), 'xhs_operation_request_failed')
  // host_unreachable 为本地新码，白名单直通。
  assert.equal(safeCode(workbenchError('host_unreachable')), 'host_unreachable')
  assert.equal(safeCode(new XhsError('host_unreachable', 'x')), 'host_unreachable')
  for (const code of ['UNAUTHORIZED', 'host_unreachable']) {
    assert.equal((STABLE_ERROR_CODES as readonly string[]).includes(code), true, code)
  }
})

test('稳定码集合无重复元素（本地码表与去重后的全集）', () => {
  assert.equal(new Set(LOCAL_ERROR_CODES).size, LOCAL_ERROR_CODES.length)
  assert.equal(new Set(STABLE_ERROR_CODES).size, STABLE_ERROR_CODES.length)
})

test('服务端码进路由 reason 槽的显式例外恰为 22 码（采集编排九码 + AI 报表十三码）', () => {
  // SERVER_COLLECT_ERROR_CODES / SERVER_REPORT_ERROR_CODES 默认只在编排内消化
  // 为 result.reason；进 STABLE_ERROR_CODES（路由顶层 reason 槽）的必须是显式
  // 登记的例外，防止 RUN_* 等编排码被误提升到页面可达的白名单。例外全集：
  // 账号作品读路径三码（WORK_NOT_FOUND / ACCOUNT_NOT_FOUND / ACCOUNT_DELETED）
  // + 账号总览读路径的窗口 / 排序两码（INVALID_TIME_WINDOW / INVALID_SORT）+
  // report.regenerate 幂等键模板的路由拒绝码 INVALID_IDEMPOTENCY_KEY（采集段）
  // + 账号删除路径三码（RUN_STILL_ACTIVE / DELETE_CLEANUP_FAILED /
  // LOCAL_CLEARED_REQUIRED）= 九码；AI 报表十三码（报表页直达 reason 槽）。
  const serverCodes = [...SERVER_COLLECT_ERROR_CODES, ...SERVER_REPORT_ERROR_CODES]
  const intersection = serverCodes.filter(code => (STABLE_ERROR_CODES as readonly string[]).includes(code))
  assert.deepEqual([...new Set(intersection)].sort(), [
    'ACCOUNT_DELETED', 'ACCOUNT_NOT_FOUND', 'DELETE_CLEANUP_FAILED', 'INVALID_IDEMPOTENCY_KEY', 'INVALID_SORT',
    'INVALID_TIME_WINDOW', 'LOCAL_CLEARED_REQUIRED', 'REPORT_DISABLED', 'REPORT_ENQUEUE_FAILED',
    'REPORT_INPUT_TOO_LARGE', 'REPORT_INSUFFICIENT_DATA', 'REPORT_LEASE_EXPIRED', 'REPORT_MODEL_CONFIG_MISSING',
    'REPORT_MODEL_FAILED', 'REPORT_NOT_FOUND', 'REPORT_PAYLOAD_TOO_LARGE', 'REPORT_PROMPT_INVALID',
    'REPORT_SCHEMA_INVALID', 'REPORT_TIMEOUT', 'REPORT_TRUNCATED', 'RUN_STILL_ACTIVE', 'WORK_NOT_FOUND',
  ])
})

test('action allowlist：白名单 45 项且全部有 schema（含 collect.cancel/running、账号删除 removeRemote、账号作品/账号总览读路径、AI 报表三 action、批量采集三 action 与 1201 作品详情两 action，XH1/1130/xhs-report-client/xhs-collect-all/xhs-work-detail-ingest）', () => {
  const expected = [
    'browser.status', 'accounts.list', 'account.beginLogin', 'account.loginStatus',
    'account.probe', 'account.removeLocal', 'account.removeRemote', 'collect.start', 'collect.status', 'collect.cancel', 'collect.running',
    'collectAll.start', 'collectAll.status', 'collectAll.cancel',
    'works.list', 'work.get', 'work.trend', 'work.detail', 'work.viewTrend',
    'overview.accounts', 'fans.profile.get',
    'task.create', 'task.status', 'task.result', 'task.cancel',
    'hotboard.overview', 'hotboard.noteDetail', 'hotboard.noteTagUpdate', 'hotboard.noteExclude',
    'hotboard.keywords', 'hotboard.keywordSave', 'hotboard.runStart', 'hotboard.runGet',
    'hotboard.candidates', 'hotboard.candidateReview', 'hotboard.labels', 'hotboard.labelReview',
    'hotboard.labelSave', 'hotboard.settings',
    'hotboard.settingsUpdate',
    'publish.start', 'publish.status',
    'report.list', 'report.get', 'report.regenerate',
  ]
  assert.deepEqual(Object.keys(ACTION_SCHEMAS).sort(), expected.sort())
})

test('插件 Config 可解析（stateDir 缺省空串、批量并发度缺省 3）', () => {
  assert.deepEqual(Config({}), { stateDir: '', batchConcurrency: 3, disposeBudgetMs: 20000, browserCloseTimeoutMs: 8000, launchTimeoutMs: 60000 })
})

// --- 批量采集契约（xhs-collect-all 实施单 2.1；T13）---

test('collectAll 三 action：schema 无字段；start 工具集 = 入库九工具（含 1201 详情批次）+ account_list，status/cancel 本地', () => {
  // 入参校验：三 action 均无字段（未知字段照常拒绝）。
  for (const action of ['collectAll.start', 'collectAll.status', 'collectAll.cancel']) {
    assert.deepEqual(ACTION_SCHEMAS[action]?.fields, {})
    assert.throws(() => validateActionArgs(action, { accountId: 'a' }), (error: unknown) =>
      error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  }
  // 工具映射：2.1 清单（COLLECT_INGEST_TOOLS 九工具，1201 起含 ingest_detail_batch
  // + 账号列表；探测上报已在入库工具集内，不重复列入）。
  const collectAllStart = ACTION_TOOL_MAP['collectAll.start']
  assert.ok(collectAllStart !== undefined && collectAllStart.kind === 'remote' && collectAllStart.domain === 'xhs')
  if (collectAllStart.kind === 'remote') {
    assert.deepEqual([...collectAllStart.tools], [
      'workbench_xhs_account_save',
      'workbench_xhs_session_status_report',
      'workbench_xhs_collect_run_start',
      'workbench_xhs_collect_run_set_list_meta',
      'workbench_xhs_collect_run_heartbeat',
      'workbench_xhs_collect_ingest_batch',
      'workbench_xhs_collect_ingest_detail_batch',
      'workbench_xhs_collect_ingest_daily',
      'workbench_xhs_collect_run_finish',
      'workbench_xhs_account_list',
    ])
  }
  assert.deepEqual(ACTION_TOOL_MAP['collectAll.status'], { kind: 'local' })
  assert.deepEqual(ACTION_TOOL_MAP['collectAll.cancel'], { kind: 'local' })
})

test('schema：未知字段拒绝、未知 action 拒绝、类型拒绝、字符串截断', () => {
  assert.throws(() => validateActionArgs('collect.start', { accountId: 'a', theme: 'x' }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  assert.throws(() => validateActionArgs('nonexistent', {}), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_UNKNOWN_ACTION')
  assert.throws(() => validateActionArgs('collect.start', { accountId: 1 }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  const args = validateActionArgs('collect.start', { accountId: '  abc  ', idempotencyKey: 'k'.repeat(200) })
  assert.equal(args.accountId, 'abc')
  assert.equal((args.idempotencyKey as string).length, 128)
})

test('体上限：超过 64KB 投影 XHS_ROUTE_PAYLOAD_TOO_LARGE（413）', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', { 'collect.status': async () => ({ status: 'ready' }) })
  const req = {
    method: 'POST',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.alloc(MAX_BODY_BYTES + 1, 0x61)
    },
  } as unknown as IncomingMessage
  await handler(req, fakeRes(responded))
  assert.equal(responded[0]?.status, 413)
  assert.equal(responded[0]?.payload.reason, 'XHS_ROUTE_PAYLOAD_TOO_LARGE')
})

test('路由信任：loopback 基础防线，浏览器标记缺失放行（Desktop 转发形态），显式跨站/异源/null 拒绝', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', { 'collect.status': async () => ({ status: 'ready' }) })
  const make = (headers: Record<string, unknown> = {}, remote = '127.0.0.1'): IncomingMessage => ({
    method: 'POST',
    socket: { remoteAddress: remote },
    headers: { 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() { yield Buffer.from('{"action":"collect.status"}') },
  } as unknown as IncomingMessage)
  await handler(make(), fakeRes(responded))
  assert.equal(responded.at(-1)?.status, 200)
  await handler(make({ origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'same-origin' }), fakeRes(responded))
  assert.equal(responded.at(-1)?.status, 200)
  await handler(make({ origin: 'http://127.0.0.1:1' }), fakeRes(responded))
  assert.equal(responded.at(-1)?.status, 200)
  await handler(make({ origin: 'https://evil.example' }), fakeRes(responded))
  assert.equal(responded.at(-1)?.status, 403)
  await handler(make({ origin: 'null' }), fakeRes(responded))
  assert.equal(responded.at(-1)?.status, 403)
  await handler(make({ origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'cross-site' }), fakeRes(responded))
  assert.equal(responded.at(-1)?.status, 403)
  await handler(make({ origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'same-origin' }, '10.0.0.1'), fakeRes(responded))
  assert.equal(responded.at(-1)?.status, 403)
})

test('permitted：loopback 各形态放行，标记语义与 connection fence 对齐', () => {
  const req = (headers: Record<string, unknown>, remote = '127.0.0.1'): IncomingMessage =>
    ({ socket: { remoteAddress: remote }, headers }) as unknown as IncomingMessage
  assert.equal(permitted(req({}), 'http://127.0.0.1:1'), true)
  assert.equal(permitted(req({}, '::1'), 'http://127.0.0.1:1'), true)
  assert.equal(permitted(req({}, '::ffff:127.0.0.1'), 'http://127.0.0.1:1'), true)
  assert.equal(permitted(req({ origin: 'http://127.0.0.1:1' }), 'http://127.0.0.1:1'), true)
  assert.equal(permitted(req({ origin: 'null' }), 'http://127.0.0.1:1'), false)
  assert.equal(permitted(req({ origin: 'https://evil.example' }), 'http://127.0.0.1:1'), false)
  assert.equal(permitted(req({ 'sec-fetch-site': 'cross-site' }), 'http://127.0.0.1:1'), false)
  assert.equal(permitted(req({}, '10.0.0.1'), 'http://127.0.0.1:1'), false)
})

test('未知 action 返回 unknown_action（400）；非 POST 返回 405', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', {})
  await handler(fakeReq({ action: 'collect.status' }), fakeRes(responded))
  assert.equal(responded[0]?.status, 400)
  assert.equal(responded[0]?.payload.reason, 'unknown_action')
  const getReq = { ...fakeReq({}), method: 'GET' } as unknown as IncomingMessage
  await handler(getReq, fakeRes(responded))
  assert.equal(responded.at(-1)?.status, 405)
  assert.equal(responded.at(-1)?.payload.reason, 'method_not_allowed')
})

test('handler 抛非稳定码错误收敛为稳定 reason，不透传原文', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', {
    'collect.status': async () => { throw new Error('internal stack with secret=abc') },
  })
  await handler(fakeReq({ action: 'collect.status' }), fakeRes(responded))
  assert.equal(responded[0]?.status, 200)
  assert.equal(responded[0]?.payload.reason, 'xhs_operation_request_failed')
  assert.equal(JSON.stringify(responded[0]?.payload).includes('secret'), false)
})

// --- action 处理器 ---

test('browser.status：布尔与平台投影，不回传设备路径', async () => {
  const root = await tempRoot()
  const { deps } = await testDeps(root)
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['browser.status']!({}) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  assert.equal(payload.chromeAvailable, true)
  assert.equal(payload.driverAvailable, true)
  assert.equal(payload.platform, 'linux')
  assert.equal(payload.hint, null)
  await rm(root, { recursive: true, force: true })
})

test('browser.status：无 Chrome 给阻断 hint', async () => {
  const root = await tempRoot()
  const deps = createXhsHostDeps({
    root,
    workbench: createFakeWorkbench().face,
    browserStatusFn: async () => ({ chromeAvailable: false, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
  })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['browser.status']!({}) as Record<string, unknown>
  assert.equal(payload.chromeAvailable, false)
  assert.equal(payload.hint, 'install_google_chrome')
  await rm(root, { recursive: true, force: true })
})

test('accounts.list：本地投影排序、头像白名单、快照摘要', async () => {
  const root = await tempRoot()
  await writeAccounts({
    version: 1,
    accounts: {
      'acc-b': { accountId: 'acc-b', nickname: '乙', avatar: 'javascript:alert(1)', sessionStatus: 'expired' },
      'acc-a': { accountId: 'acc-a', nickname: '甲', avatar: 'https://cdn.example/a.png', sessionStatus: 'ok', lastCollectedAt: '2026-11-20T00:00:00.000Z' },
    },
  }, root)
  const snapshotDir = join(root, 'data', 'acc-a')
  await mkdir(snapshotDir, { recursive: true })
  await writeFile(join(snapshotDir, 'notes-20261120-000000-x.json'), `${JSON.stringify({
    schemaVersion: 1, accountId: 'acc-a', capturedAt: '2026-11-20T00:00:00.000Z', source: 'creator-web',
    notes: [{ contentId: 'n1', title: '一', metrics: { plays: 10, likes: 2 } }, { contentId: 'n2', title: '二', metrics: {} }],
  })}\n`)
  const { deps } = await testDeps(root)
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['accounts.list']!({}) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  const accounts = payload.accounts as Array<Record<string, unknown>>
  assert.equal(accounts.length, 2)
  assert.equal(accounts[0]?.accountId, 'acc-a')
  assert.equal(accounts[0]?.avatar, 'https://cdn.example/a.png')
  const summary = accounts[0]?.summary as Record<string, unknown>
  assert.equal(summary.notesCount, 2)
  assert.deepEqual(summary.totals, { plays: 10, likes: 2, collects: 0, comments: 0, shares: 0 })
  // n2 metrics 为空对象：全部六项中 plays/likes 记 1 条缺口，其余 2 条。
  assert.deepEqual(summary.gaps, { plays: 1, likes: 1, collects: 2, comments: 2, shares: 2 })
  assert.equal(accounts[1]?.avatar, null)
  assert.equal(accounts[1]?.summary, undefined)
  await rm(root, { recursive: true, force: true })
})

// --- L 系列：登录终态记录保留（mount-restore 2.3） ---

test('L2 超过 30 分钟的登录终态记录在下一次读取时被清理，返回 idle', async () => {
  const root = await tempRoot()
  const { deps, state } = await testDeps(root)
  state.cookies = sessionCookie()
  state.profileJson = userInfoPayload('real-l2', null, null)
  const handlers = buildRouteHandlers(deps)
  const begin = await handlers['account.beginLogin']!({}) as Record<string, unknown>
  const waiting = begin.login as Record<string, unknown>
  await deps.taskRegistry.awaitSettled()
  // 回拨 settledAt 到 31 分钟前（等效时钟推进）。
  const run = deps.loginRuns.get(String(waiting.loginId))
  assert.ok(run !== undefined)
  run.settledAt = Date.now() - 31 * 60 * 1000
  if (run.accountId !== null && run.accountId !== run.key) {
    const mapped = deps.loginRuns.get(run.accountId)
    if (mapped !== undefined) mapped.settledAt = run.settledAt
  }
  const status = await handlers['account.loginStatus']!({ loginId: String(waiting.loginId) }) as Record<string, unknown>
  assert.equal((status.login as Record<string, unknown>).status, 'idle', '过期终态被清理 → idle')
  assert.equal(deps.loginRuns.size, 0, '过期记录的键全部清理')
  await rm(root, { recursive: true, force: true })
})

test('L3 dispose 后登录记录表为空', async () => {
  const root = await tempRoot()
  const { deps, state } = await testDeps(root)
  state.cookies = sessionCookie()
  state.profileJson = userInfoPayload('real-l3', null, null)
  const handlers = buildRouteHandlers(deps)
  const begin = await handlers['account.beginLogin']!({}) as Record<string, unknown>
  assert.equal(begin.status, 'ready')
  await deps.taskRegistry.awaitSettled()
  assert.ok(deps.loginRuns.size > 0)
  await disposeHostTasks({ deps }, { disposeBudgetMs: 5000 })
  assert.equal(deps.loginRuns.size, 0, '登录记录表随卸载清空')
  await rm(root, { recursive: true, force: true })
})

test('L4 pending 键与 resolvedId 指向同一条记录时同时清理', async () => {
  const root = await tempRoot()
  const { deps, state } = await testDeps(root)
  state.cookies = sessionCookie()
  state.profileJson = userInfoPayload('real-l4', null, null)
  const handlers = buildRouteHandlers(deps)
  const begin = await handlers['account.beginLogin']!({}) as Record<string, unknown>
  const waiting = begin.login as Record<string, unknown>
  await deps.taskRegistry.awaitSettled()
  const run = deps.loginRuns.get(String(waiting.loginId))
  assert.ok(run !== undefined)
  assert.ok(run.accountId !== null && run.accountId !== run.key, 'pending 键与 resolvedId 双映射存在')
  // 回拨后清理：两个键同时消失。
  run.settledAt = Date.now() - 31 * 60 * 1000
  const status = await handlers['account.loginStatus']!({ accountId: 'real-l4' }) as Record<string, unknown>
  assert.equal((status.login as Record<string, unknown>).status, 'idle')
  assert.equal(deps.loginRuns.has(String(waiting.loginId)), false, 'pending 键清理')
  assert.equal(deps.loginRuns.has('real-l4'), false, 'resolvedId 键清理')
  await rm(root, { recursive: true, force: true })
})

test('account.beginLogin：扫码成功落账号（pending → resolved 迁移），资料缺失落 unknown', async () => {
  const root = await tempRoot()
  const { deps, state } = await testDeps(root)
  state.cookies = sessionCookie()
  state.profileJson = userInfoPayload('real-id', '昵称甲', 'https://cdn.example/a.png')
  const handlers = buildRouteHandlers(deps)
  const begin = await handlers['account.beginLogin']!({}) as Record<string, unknown>
  assert.equal(begin.status, 'ready')
  const waiting = begin.login as Record<string, unknown>
  assert.equal(waiting.status, 'waiting')
  await deps.taskRegistry.awaitSettled()
  const status = await handlers['account.loginStatus']!({ loginId: String(waiting.loginId) }) as Record<string, unknown>
  const login = status.login as Record<string, unknown>
  assert.equal(login.status, 'ok')
  assert.equal(login.accountId, 'real-id')
  assert.equal(login.nickname, '昵称甲')
  // 2.3 终态保留 30 分钟：保留期内重复读取结果一致（不再读完即删）。
  const again = await handlers['account.loginStatus']!({ loginId: 'real-id' }) as Record<string, unknown>
  assert.equal((again.login as Record<string, unknown>).status, 'ok')
  assert.equal((again.login as Record<string, unknown>).accountId, 'real-id')
  // 账号记录 ok + storage_state 备份落盘。
  const record = JSON.parse(await readFile(join(root, 'accounts.json'), 'utf8')) as { accounts: Record<string, { sessionStatus: string }> }
  const savedRow = record.accounts['real-id']
  assert.ok(savedRow !== undefined, 'real-id 已落盘')
  assert.equal(savedRow.sessionStatus, 'ok')
  assert.ok(await readFile(join(root, 'storage-state', 'real-id.json'), 'utf8'))
  await rm(root, { recursive: true, force: true })
})

test('account.beginLogin：waiting 幂等复用；login 运行中同账号 probe 返回 PROFILE_BUSY', async () => {
  const root = await tempRoot()
  const { deps } = await testDeps(root)
  // cookie 一直不出现 → 等待态保持到超时。
  const handlers = buildRouteHandlers(deps)
  const first = await handlers['account.beginLogin']!({ accountId: 'acc-1' }) as Record<string, unknown>
  const second = await handlers['account.beginLogin']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal((first.login as Record<string, unknown>).loginId, (second.login as Record<string, unknown>).loginId)
  assert.ok(deps.locks.isProfileLocked('acc-1'))
  const probe = await handlers['account.probe']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(probe.status, 'error')
  assert.equal(probe.reason, 'PROFILE_BUSY')
  await deps.taskRegistry.awaitSettled()
  await rm(root, { recursive: true, force: true })
})

test('account.beginLogin：resolvedId 已被占用时丢弃扫码成果（PROFILE_BUSY）且不覆盖既有会话', async () => {
  const root = await tempRoot()
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'real-id.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const { deps, state } = await testDeps(root)
  state.cookies = sessionCookie()
  state.profileJson = userInfoPayload('real-id', null, null)
  const handlers = buildRouteHandlers(deps)
  // 模拟 real-id 已被其他浏览器操作占用。
  const release = mustRelease(deps.locks.acquireProfileLock('real-id'))
  const begin = await handlers['account.beginLogin']!({}) as Record<string, unknown>
  await deps.taskRegistry.awaitSettled()
  release()
  const login = begin.login as Record<string, unknown>
  // waiting run 终态为 failed + PROFILE_BUSY（占用期间 resolvedId 锁检查生效）。
  const status = await handlers['account.loginStatus']!({ loginId: String(login.loginId) }) as Record<string, unknown>
  const projected = status.login as Record<string, unknown>
  assert.equal(projected.status, 'failed')
  assert.equal(projected.reason, 'PROFILE_BUSY')
  // 既有备份未被覆盖（pending 目录内容不迁移过去）。
  const backup = await readFile(join(root, 'storage-state', 'real-id.json'), 'utf8')
  assert.equal(backup, '{"cookies":[]}\n')
  await rm(root, { recursive: true, force: true })
})

test('account.beginLogin：扫码超时收敛 LOGIN_TIMEOUT，窗口关闭无临时残留', async () => {
  const root = await tempRoot()
  const { deps, state } = await testDeps(root)
  const handlers = buildRouteHandlers(deps)
  await handlers['account.beginLogin']!({ accountId: 'acc-timeout' })
  await deps.taskRegistry.awaitSettled()
  const status = await handlers['account.loginStatus']!({ loginId: 'acc-timeout' }) as Record<string, unknown>
  const login = status.login as Record<string, unknown>
  assert.equal(login.status, 'timeout')
  assert.ok(state.closeCount >= 1)
  await rm(root, { recursive: true, force: true })
})

test('account.beginLogin：验证码出现收敛 CAPTCHA_DETECTED，绝不绕过', async () => {
  const root = await tempRoot()
  const { deps, state } = await testDeps(root)
  state.captchaVisible = true
  const handlers = buildRouteHandlers(deps)
  await handlers['account.beginLogin']!({ accountId: 'acc-captcha' })
  await deps.taskRegistry.awaitSettled()
  const status = await handlers['account.loginStatus']!({ loginId: 'acc-captcha' }) as Record<string, unknown>
  const login = status.login as Record<string, unknown>
  assert.equal(login.status, 'failed')
  assert.equal(login.reason, 'CAPTCHA_DETECTED')
  await rm(root, { recursive: true, force: true })
})

test('account.probe：ok 回写账号状态并刷新 storage_state 备份（上报 reported）', async () => {
  const root = await tempRoot()
  await writeAccounts({ version: 1, accounts: { 'acc-1': { accountId: 'acc-1', sessionStatus: 'unknown' } } }, root)
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const { deps, state } = await testDeps(root)
  state.url = 'https://creator.xiaohongshu.com/'
  state.profileJson = userInfoPayload('acc-1', '昵称甲', null)
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['account.probe']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  assert.equal(payload.sessionStatus, 'ok')
  // 1130 起探测结论上报（session_status_report；seq 单调）。
  assert.equal(payload.reported, true)
  const record = JSON.parse(await readFile(join(root, 'accounts.json'), 'utf8')) as { accounts: Record<string, { sessionStatus: string; sessionSeq: number }> }
  const savedRow = record.accounts['acc-1']
  assert.ok(savedRow !== undefined, 'acc-1 已落盘')
  assert.equal(savedRow.sessionStatus, 'ok')
  // 探测写 seq 1，结论上报再递增一次 → 2。
  assert.equal(savedRow.sessionSeq, 2)
  await rm(root, { recursive: true, force: true })
})

test('account.probe：登录页兜底判定 expired；缺 storage_state 不开浏览器直接 expired', async () => {
  const root = await tempRoot()
  const { deps, state } = await testDeps(root)
  const handlers = buildRouteHandlers(deps)
  const missing = await handlers['account.probe']!({ accountId: 'acc-none' }) as Record<string, unknown>
  assert.equal(missing.status, 'ready')
  assert.equal(missing.sessionStatus, 'expired')
  // 有备份但未登录（创作者中心 302 到 /login）：expired。
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-exp.json'), '{"cookies":[]}\n', { mode: 0o600 })
  state.creatorRedirectsToLogin = true
  const expired = await handlers['account.probe']!({ accountId: 'acc-exp' }) as Record<string, unknown>
  assert.equal(expired.status, 'ready')
  assert.equal(expired.sessionStatus, 'expired')
  await rm(root, { recursive: true, force: true })
})

test('account.probe：缺少 accountId 稳定拒绝', async () => {
  const root = await tempRoot()
  const { deps } = await testDeps(root)
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['account.probe']!({}) as Record<string, unknown>
  assert.equal(payload.reason, 'account_id_required')
  await rm(root, { recursive: true, force: true })
})

test('account.removeLocal：清理 profile/storage_state/快照/accounts 记录，幂等', async () => {
  const root = await tempRoot()
  await writeAccounts({ version: 1, accounts: { 'acc-1': { accountId: 'acc-1' } } }, root)
  await mkdir(join(root, 'profiles', 'acc-1'), { recursive: true })
  await mkdir(join(root, 'data', 'acc-1'), { recursive: true })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const { deps } = await testDeps(root)
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['account.removeLocal']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  const removed = payload.removed as Record<string, unknown>
  assert.equal(removed.profile, true)
  assert.equal(removed.storageState, true)
  const record = JSON.parse(await readFile(join(root, 'accounts.json'), 'utf8')) as { accounts: Record<string, unknown> }
  assert.equal(record.accounts['acc-1'], undefined)
  // 幂等：再删一次仍 ready。
  const again = await handlers['account.removeLocal']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(again.status, 'ready')
  await rm(root, { recursive: true, force: true })
})

test('account.removeLocal：锁占用即拒绝（PROFILE_BUSY），不删除任何文件', async () => {
  const root = await tempRoot()
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const { deps } = await testDeps(root)
  const release = mustRelease(deps.locks.acquireProfileLock('acc-1'))
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['account.removeLocal']!({ accountId: 'acc-1' }) as Record<string, unknown>
  release()
  assert.equal(payload.status, 'error')
  assert.equal(payload.reason, 'PROFILE_BUSY')
  assert.ok(await readFile(join(root, 'storage-state', 'acc-1.json'), 'utf8'))
  await rm(root, { recursive: true, force: true })
})

test('account.removeRemote：本机未清前置拒绝（LOCAL_CLEARED_REQUIRED），零远端调用', async () => {
  const root = await tempRoot()
  const fake = createFakeWorkbench()
  const { deps } = await testDeps(root, { workbench: fake.face })
  const handlers = buildRouteHandlers(deps)
  // accounts.json 有记录 → 拒绝。
  await writeAccounts({ version: 1, accounts: { 'acc-1': { accountId: 'acc-1' } } }, root)
  const withRecord = await handlers['account.removeRemote']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.deepEqual([withRecord.status, withRecord.reason], ['error', 'LOCAL_CLEARED_REQUIRED'])
  // 记录已清但 storage_state 残留 → 同样拒绝。
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-2.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const withFile = await handlers['account.removeRemote']!({ accountId: 'acc-2' }) as Record<string, unknown>
  assert.deepEqual([withFile.status, withFile.reason], ['error', 'LOCAL_CLEARED_REQUIRED'])
  // 前置复查失败绝不触达远端（零写入可重试）。
  assert.equal(fake.calls.length, 0)
  await rm(root, { recursive: true, force: true })
})

test('account.removeRemote：本机已清后调 account_remove（confirm/localCleared/幂等键带 stamp），deleteState 投影', async () => {
  const root = await tempRoot()
  const fake = createFakeWorkbench({ outcomes: [{ structuredContent: { delete_state: 'remote_deleted' } }] })
  const { deps } = await testDeps(root, { workbench: fake.face })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['account.removeRemote']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  assert.equal(payload.accountId, 'acc-1')
  assert.equal(payload.deleteState, 'remote_deleted')
  assert.equal(fake.calls.length, 1)
  const call = fake.calls[0]!
  assert.equal(call.name, 'workbench_xhs_account_remove')
  const args = call.args as Record<string, unknown>
  assert.equal(args.accountId, 'acc-1')
  assert.equal(args.confirm, true)
  assert.equal(args.localCleared, true)
  const key = typeof args.idempotencyKey === 'string' ? args.idempotencyKey : ''
  assert.ok(key.startsWith('xhs:account_remove:acc-1:'), `幂等键前缀: ${key}`)
  assert.ok(/^\d+$/.test(key.split(':').pop() ?? ''), `幂等键带 stamp 尾段: ${key}`)
  await rm(root, { recursive: true, force: true })
})

test('account.removeRemote：服务端失败信封原样透出（抛错与 structuredContent 两路）', async () => {
  const root = await tempRoot()
  // 抛错形态（WorkbenchMcpError payload.error.code）。
  const throwing = createFakeWorkbench({ outcomes: [{ throwCode: 'RUN_STILL_ACTIVE' }] })
  const throwDeps = await testDeps(root, { workbench: throwing.face })
  const throwHandlers = buildRouteHandlers(throwDeps.deps)
  const thrown = await throwHandlers['account.removeRemote']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.deepEqual([thrown.status, thrown.reason], ['error', 'RUN_STILL_ACTIVE'])
  // 响应体信封形态（structuredContent.error.code）。
  const enveloped = createFakeWorkbench({ outcomes: [{ structuredContent: { error: { code: 'DELETE_CLEANUP_FAILED' } } }] })
  const envDeps = await testDeps(root, { workbench: enveloped.face })
  const envHandlers = buildRouteHandlers(envDeps.deps)
  const viaEnvelope = await envHandlers['account.removeRemote']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.deepEqual([viaEnvelope.status, viaEnvelope.reason], ['error', 'DELETE_CLEANUP_FAILED'])
  await rm(root, { recursive: true, force: true })
})

test('account.removeRemote：批次运行中拒绝（collect_busy）', async () => {
  const root = await tempRoot()
  let releaseProbe: (() => void) | undefined
  const probeGate = new Promise<void>(resolve => { releaseProbe = resolve })
  const { deps } = await testDeps(root, {
    probeFn: async options => {
      await probeGate
      return { status: 'ok' as const, reason: null, profile: { accountId: options.accountId, nickname: null, avatar: null } }
    },
    // 批次阶段 2 用假采集成果（缺省会走真实采集，本用例不触网）。
    collectFn: fakeCollectFn(),
  })
  const handlers = buildRouteHandlers(deps)
  const started = deps.batch.start([{ accountId: 'acc-a', skipped: false, reason: null }])
  assert.equal(started.started, true)
  await new Promise(resolve => { setTimeout(resolve, 0) })
  const payload = await handlers['account.removeRemote']!({ accountId: 'acc-a' }) as Record<string, unknown>
  assert.deepEqual([payload.status, payload.reason], ['error', 'collect_busy'])
  // 收尾：放行挂起的探测，批次以假采集成果收敛，不留活任务。
  releaseProbe?.()
  await deps.taskRegistry.awaitSettled()
  await rm(root, { recursive: true, force: true })
})

test('collect.start：采集入库完成、快照 v2 落盘、result 投影 runId', async () => {
  const root = await tempRoot()
  const fake = createFakeWorkbench({ outcomes: ingestOutcomes('run-collect-1') })
  // 日度段非空（ingest_daily 真实发生，与应答脚本序列对齐）。
  const { deps } = await testDeps(root, { workbench: fake.face, probeFn: okProbeFn('acc-1'), collectFn: fakeCollectFn({ accountMetrics: [{ day: '2026-11-28', imp_count: 1 }], fansDaily: [{ day: '2026-11-28', fans_count: 72 }] }) })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['collect.start']!({ accountId: 'acc-1', idempotencyKey: 'k-collect-1' }) as Record<string, unknown>
  assert.equal(payload.status, 'started')
  assert.equal((payload.collect as Record<string, unknown>).collectStatus, 'running')
  await deps.taskRegistry.awaitSettled()
  const status = await handlers['collect.status']!({ collectId: String(payload.collectId) }) as Record<string, unknown>
  const collect = status.collect as Record<string, unknown>
  assert.equal(status.status, 'ready')
  assert.equal(collect.collectStatus, 'completed')
  assert.equal(collect.notesTotal, 1)
  const result = collect.result as Record<string, unknown>
  assert.equal(result.runId, 'run-collect-1')
  assert.equal(result.runStatus, 'completed')
  assert.equal(result.listComplete, true)
  assert.equal(result.expectedWorkCount, 1)
  assert.equal(result.publishSince, WORK_PUBLISH_SINCE_ISO)
  assert.equal(result.remoteSync, 'ok')
  assert.equal(collect.detailStopReason, null, '详情完整跑完投影 null（1201）')
  assert.equal(result.detailStopReason, null)
  // §2.8 ingest 明细：批账本 + 成功/失败作品 id 列表（Q3 验收口径）。
  const ingest = result.ingest as { batchLog: unknown[]; succeededWorkIds: string[]; failedWorkIds: string[] }
  assert.deepEqual(ingest.succeededWorkIds, ['w1'])
  assert.deepEqual(ingest.failedWorkIds, [])
  assert.equal(ingest.batchLog.length, 1)
  // 快照 v2 落盘（data-*.json；notes 族不写——数据中心入口不采集 posted）。
  const dataDir = join(root, 'data', 'acc-1')
  const entries = await readdir(dataDir)
  assert.equal(entries.filter(name => name.startsWith('data-')).length, 1)
  assert.equal(entries.filter(name => name.startsWith('notes-')).length, 0)
  // 远端调用序列（run_start → set_list_meta → ingest_batch → ingest_daily → run_finish）。
  const toolNames = fake.calls.map(call => call.name)
  for (const tool of ['workbench_xhs_account_save', 'workbench_xhs_session_status_report', 'workbench_xhs_collect_run_start', 'workbench_xhs_collect_run_set_list_meta', 'workbench_xhs_collect_ingest_batch', 'workbench_xhs_collect_ingest_daily', 'workbench_xhs_collect_run_finish']) {
    assert.ok(toolNames.includes(tool), `missing ${tool}`)
  }
  const startCall = fake.calls.find(call => call.name === 'workbench_xhs_collect_run_set_list_meta')
  assert.equal((startCall?.args as Record<string, unknown>).publishSince, WORK_PUBLISH_SINCE_ISO, 'publishSince 字面量随 list_meta 上报')
  // 采集完成回写 lastCollectedAt。
  const accounts = await readFile(join(root, 'accounts.json'), 'utf8')
  assert.ok(accounts.includes('"lastCollectedAt"'))
  await rm(root, { recursive: true, force: true })
})

test('collect.status：详情阶段停止的 detailStopReason 投影（1201）', async () => {
  const root = await tempRoot()
  const fake = createFakeWorkbench({ outcomes: ingestOutcomes('run-detail-stop') })
  const { deps } = await testDeps(root, {
    workbench: fake.face,
    probeFn: okProbeFn('acc-1'),
    collectFn: fakeCollectFn(),
    collectDetailsFn: async () => ({ details: [], failures: [{ workId: 'w1', error: 'CAPTCHA_DETECTED' }], stopReason: 'CAPTCHA_DETECTED' }),
  })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['collect.start']!({ accountId: 'acc-1', idempotencyKey: 'k-detail-stop' }) as Record<string, unknown>
  await deps.taskRegistry.awaitSettled()
  const status = await handlers['collect.status']!({ collectId: String(payload.collectId) }) as Record<string, unknown>
  const collect = status.collect as Record<string, unknown>
  assert.equal(collect.collectStatus, 'completed', '详情停止不改 run 终态')
  assert.equal(collect.detailStopReason, 'CAPTCHA_DETECTED')
  const result = collect.result as Record<string, unknown>
  assert.equal(result.detailStopReason, 'CAPTCHA_DETECTED')
  assert.equal(result.remoteSync, 'skipped', '出过验证码的会话不上报 ok')
  await rm(root, { recursive: true, force: true })
})

// --- X 系列：collect.status 按账号查询、终态保留与清理（mount-restore 2.1/2.2） ---

test('X1 按账号查询：运行中返回该 run；只有终态且在保留期内返回终态 run；无则 collect null', async () => {
  const root = await tempRoot()
  // 先完成一次采集：账号索引指向已完成的终态 run（数据中心采集，假 workbench 应答）。
  const { deps } = await testDeps(root, { probeFn: okProbeFn('acc-x1'), collectFn: fakeCollectFn({ works: [{ work_id: 'w-x1', publish_time: '2026-06-15T00:00:00.000Z' }] }) })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-x1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const handlers = buildRouteHandlers(deps) as Record<string, (args: Record<string, string>) => Promise<Record<string, unknown>>>
  const started = await handlers['collect.start']!({ accountId: 'acc-x1', idempotencyKey: 'k-x1' })
  assert.equal(started.status, 'started')
  await deps.taskRegistry.awaitSettled()
  const byAccount = await handlers['collect.status']!({ accountId: 'acc-x1' })
  assert.equal(byAccount.status, 'ready')
  const collect = byAccount.collect as Record<string, unknown>
  assert.notEqual(collect, null, '保留期内的终态 run 按账号返回')
  assert.equal(collect.collectStatus, 'completed')
  // 无记录账号 → collect: null。
  const missing = await handlers['collect.status']!({ accountId: 'acc-none' })
  assert.equal(missing.collect, null)
  await rm(root, { recursive: true, force: true })
})

test('X2 两者都缺 → collect_id_required；同时给且不一致 → 以 collectId 为准', async () => {
  const root = await tempRoot()
  const { deps, state } = await testDeps(root)
  const handlers = buildRouteHandlers(deps) as Record<string, (args: Record<string, string>) => Promise<Record<string, unknown>>>
  const missing = await handlers['collect.status']!({})
  assert.equal(missing.status, 'error')
  assert.equal(missing.reason, 'collect_id_required')
  state.postedResponses.push(postedPage([], null))
  const started = await handlers['collect.start']!({ accountId: 'acc-x2', idempotencyKey: 'k-x2' })
  const collectId = String(started.collectId)
  const both = await handlers['collect.status']!({ collectId, accountId: 'acc-other' })
  assert.equal(both.status, 'ready')
  assert.notEqual(both.collect, null, '以 collectId 为准')
  await deps.taskRegistry.awaitSettled()
  await rm(root, { recursive: true, force: true })
})

test('X3 终态 run 30 分钟后在下一次 collect.start / collect.status 被清理；运行中的不清理', async () => {
  const root = await tempRoot()
  const { deps } = await testDeps(root, { probeFn: okProbeFn('acc-x3'), collectFn: fakeCollectFn() })
  const handlers = buildRouteHandlers(deps) as Record<string, (args: Record<string, string>) => Promise<Record<string, unknown>>>
  const started = await handlers['collect.start']!({ accountId: 'acc-x3', idempotencyKey: 'k-x3' })
  const collectId = String(started.collectId)
  await deps.taskRegistry.awaitSettled()
  // 回拨 settledAt（等效时钟推进 31 分钟）。
  const run = deps.collectRuns.get(collectId)
  assert.ok(run !== undefined)
  run.settledAt = Date.now() - 31 * 60 * 1000
  // collect.status 入口触发清理。
  const status = await handlers['collect.status']!({ accountId: 'acc-x3' })
  assert.equal(status.collect, null, '过期终态 run 已清理')
  assert.equal(deps.collectRuns.has(collectId), false)
  assert.equal(deps.collectIdempotency.has('k-x3'), false, '幂等映射同步清理')
  assert.equal(deps.collectLatestByAccount.has('acc-x3'), false, '账号索引同步清理')
  // 运行中的不清理：再造一个 run（sweep 后幂等映射已清，用新键）。
  const running = await handlers['collect.start']!({ accountId: 'acc-x3', idempotencyKey: 'k-x3b' })
  const runningId = String(running.collectId)
  assert.equal(deps.collectRuns.get(runningId)?.status, 'running')
  await deps.taskRegistry.awaitSettled()
  await rm(root, { recursive: true, force: true })
})

test('X4 同一账号先后两次采集，按账号查询返回后一次', async () => {
  const root = await tempRoot()
  const { deps } = await testDeps(root, { probeFn: okProbeFn('acc-x4'), collectFn: fakeCollectFn() })
  const handlers = buildRouteHandlers(deps) as Record<string, (args: Record<string, string>) => Promise<Record<string, unknown>>>
  const first = await handlers['collect.start']!({ accountId: 'acc-x4', idempotencyKey: 'k-x4a' })
  await deps.taskRegistry.awaitSettled()
  const second = await handlers['collect.start']!({ accountId: 'acc-x4', idempotencyKey: 'k-x4b' })
  await deps.taskRegistry.awaitSettled()
  const byAccount = await handlers['collect.status']!({ accountId: 'acc-x4' })
  const collect = byAccount.collect as Record<string, unknown> | null
  assert.notEqual(collect, null)
  assert.equal(collect?.collectId, String(second.collectId), '索引指向后一次 run')
  assert.notEqual(String(first.collectId), String(second.collectId))
  await rm(root, { recursive: true, force: true })
})

test('X5 dispose 后 collectRuns / collectIdempotency / 账号索引为空', async () => {
  const root = await tempRoot()
  const { deps } = await testDeps(root, { probeFn: okProbeFn('acc-x5'), collectFn: fakeCollectFn() })
  const handlers = buildRouteHandlers(deps) as Record<string, (args: Record<string, string>) => Promise<Record<string, unknown>>>
  await handlers['collect.start']!({ accountId: 'acc-x5', idempotencyKey: 'k-x5' })
  await deps.taskRegistry.awaitSettled()
  assert.ok(deps.collectRuns.size > 0)
  await disposeHostTasks({ deps }, { disposeBudgetMs: 5000 })
  assert.equal(deps.collectRuns.size, 0)
  assert.equal(deps.collectIdempotency.size, 0)
  assert.equal(deps.collectLatestByAccount.size, 0)
  await rm(root, { recursive: true, force: true })
})

test('collect.start：幂等键重放既有 run；缺键稳定拒绝', async () => {
  const root = await tempRoot()
  const { deps } = await testDeps(root)
  const handlers = buildRouteHandlers(deps)
  const missing = await handlers['collect.start']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(missing.status, 'error')
  assert.equal(missing.reason, 'idempotency_key_required')
  const first = await handlers['collect.start']!({ accountId: 'acc-1', idempotencyKey: 'k-1' }) as Record<string, unknown>
  const replay = await handlers['collect.start']!({ accountId: 'acc-1', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(replay.collectId, first.collectId)
  await deps.taskRegistry.awaitSettled()
  await rm(root, { recursive: true, force: true })
})

test('collect.start：profile 锁占用时同账号操作即拒绝（即时占语义）', async () => {
  const root = await tempRoot()
  const { deps } = await testDeps(root)
  const handlers = buildRouteHandlers(deps)
  const release = mustRelease(deps.locks.acquireProfileLock('acc-1'))
  assert.ok(deps.locks.isProfileLocked('acc-1'))
  const probe = await handlers['account.probe']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(probe.reason, 'PROFILE_BUSY')
  const start = await handlers['collect.start']!({ accountId: 'acc-1', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(start.status, 'error')
  assert.equal(start.reason, 'PROFILE_BUSY')
  release()
  const status = await handlers['collect.status']!({ collectId: 'col-unknown' }) as Record<string, unknown>
  assert.equal(status.status, 'error')
  assert.equal(status.reason, 'collect_id_required')
  await deps.taskRegistry.awaitSettled()
  await rm(root, { recursive: true, force: true })
})

test('collect.start：采集期会话失效收敛 SESSION_EXPIRED，run 落 failed（XH4：非取消失败不被误判为取消）', async () => {
  const root = await tempRoot()
  const { deps } = await testDeps(root, {
    probeFn: okProbeFn('acc-1'),
    collectFn: async () => { throw new CollectError('SESSION_EXPIRED', 'session expired mid-collect') },
  })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['collect.start']!({ accountId: 'acc-1', idempotencyKey: 'k-1' }) as Record<string, unknown>
  await deps.taskRegistry.awaitSettled()
  const status = await handlers['collect.status']!({ collectId: String(payload.collectId) }) as Record<string, unknown>
  const collect = status.collect as Record<string, unknown>
  assert.equal(collect.collectStatus, 'failed')
  assert.equal(collect.error, 'SESSION_EXPIRED')
  assert.notEqual(collect.collectStatus, 'cancelled')
  await rm(root, { recursive: true, force: true })
})

test('collect.cancel：运行中取消落 cancelled/collect_cancelled，锁释放，abort 后迟到失败不改写（XH2）', async () => {
  const root = await tempRoot()
  // 挂起的数据中心采集让 run 停在 running，给取消留窗口；采集期再抛带码
  // CollectError——取消判定只认本 run 的 abort，迟到失败不得改判。
  const gate = Promise.withResolvers<void>()
  const collectFn: NonNullable<import('../src/runner.ts').RunnerDeps['collectFn']> = async () => {
    await gate
    throw new CollectError('SESSION_EXPIRED', 'late failure after cancel')
  }
  const { deps } = await testDeps(root, { probeFn: okProbeFn('acc-x'), collectFn })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-x.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const handlers = buildRouteHandlers(deps)
  const started = await handlers['collect.start']!({ accountId: 'acc-x', idempotencyKey: 'k-x1' }) as Record<string, unknown>
  assert.equal(started.status, 'started')
  assert.ok(deps.locks.isProfileLocked('acc-x'))
  const cancel = await handlers['collect.cancel']!({ collectId: String(started.collectId) }) as Record<string, unknown>
  assert.equal(cancel.status, 'ready')
  assert.equal((cancel.collect as Record<string, unknown>).collectStatus, 'cancelled')
  assert.equal((cancel.collect as Record<string, unknown>).error, 'collect_cancelled')
  // 释放挂起的采集：抛 SESSION_EXPIRED，catch 保持取消终态。
  gate.resolve()
  await deps.taskRegistry.awaitSettled()
  const status = await handlers['collect.status']!({ collectId: String(started.collectId) }) as Record<string, unknown>
  const collect = status.collect as Record<string, unknown>
  assert.equal(collect.collectStatus, 'cancelled')
  assert.equal(collect.error, 'collect_cancelled')
  // 锁随采集 promise 的 finally 释放：账号可立即再次采集。
  const release = mustRelease(deps.locks.acquireProfileLock('acc-x'))
  release()
  await rm(root, { recursive: true, force: true })
})

test('collect.cancel：取消时不写本次快照、不回写最近采集时间（XH2）', async () => {
  const root = await tempRoot()
  // 采集挂起：取消后收敛，全程不应有任何快照落盘。
  const gate = Promise.withResolvers<void>()
  const collectFn: NonNullable<import('../src/runner.ts').RunnerDeps['collectFn']> = async () => {
    await gate
    throw new CollectError('SESSION_EXPIRED', 'late failure after cancel')
  }
  const { deps } = await testDeps(root, { probeFn: okProbeFn('acc-snap'), collectFn })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-snap.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const handlers = buildRouteHandlers(deps)
  const started = await handlers['collect.start']!({ accountId: 'acc-snap', idempotencyKey: 'k-s1' }) as Record<string, unknown>
  const cancel = await handlers['collect.cancel']!({ collectId: String(started.collectId) }) as Record<string, unknown>
  assert.equal((cancel.collect as Record<string, unknown>).collectStatus, 'cancelled')
  gate.resolve()
  await deps.taskRegistry.awaitSettled()
  const dataDir = join(root, 'data', 'acc-snap')
  const entries = await readdir(dataDir).catch(() => [] as string[])
  assert.equal(entries.filter(name => name.startsWith('notes-')).length, 0, '取消不得写入快照文件')
  assert.equal(entries.filter(name => name.startsWith('data-')).length, 0, '取消不得写入快照 v2 文件')
  const accountsRaw = await readFile(join(root, 'accounts.json'), 'utf8').catch(() => '')
  assert.equal(accountsRaw.includes('lastCollectedAt'), false, '取消不得回写最近采集时间')
  await rm(root, { recursive: true, force: true })
})

test('collect.cancel：终态后取消不改写；未知 id 与 collect.status 同口径（XH3）', async () => {
  const root = await tempRoot()
  let failing = false
  const { deps } = await testDeps(root, {
    probeFn: okProbeFn('acc-1'),
    collectFn: async () => {
      if (failing) throw new CollectError('SESSION_EXPIRED', 'collect failed on demand')
      return { ...FIXED_COLLECT_DATA }
    },
  })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const handlers = buildRouteHandlers(deps)
  // 自然完成：completed 后取消原样返回既有终态，不改写为 cancelled。
  const started = await handlers['collect.start']!({ accountId: 'acc-1', idempotencyKey: 'k-c1' }) as Record<string, unknown>
  await deps.taskRegistry.awaitSettled()
  const cancel = await handlers['collect.cancel']!({ collectId: String(started.collectId) }) as Record<string, unknown>
  assert.equal(cancel.status, 'ready')
  const collect = cancel.collect as Record<string, unknown>
  assert.equal(collect.collectStatus, 'completed')
  assert.notEqual(collect.error, 'collect_cancelled')
  // 自然失败：failed 后取消同样不改写。
  failing = true
  const failedStart = await handlers['collect.start']!({ accountId: 'acc-1', idempotencyKey: 'k-c2' }) as Record<string, unknown>
  await deps.taskRegistry.awaitSettled()
  const failedCancel = await handlers['collect.cancel']!({ collectId: String(failedStart.collectId) }) as Record<string, unknown>
  assert.equal((failedCancel.collect as Record<string, unknown>).collectStatus, 'failed')
  assert.equal((failedCancel.collect as Record<string, unknown>).error, 'SESSION_EXPIRED')
  // 未知 id：collect_id_required（与 collect.status 同口径）。
  const unknown = await handlers['collect.cancel']!({ collectId: 'col-none' }) as Record<string, unknown>
  assert.equal(unknown.status, 'error')
  assert.equal(unknown.reason, 'collect_id_required')
  await rm(root, { recursive: true, force: true })
})

test('accounts.list：running 发布 run 投影 publishWindowOpen，终态/无 run 为 false（XH5）', async () => {
  const root = await tempRoot()
  await writeAccounts({
    version: 1,
    accounts: { 'acc-open': { accountId: 'acc-open' }, 'acc-closed': { accountId: 'acc-closed' } },
  }, root)
  const { deps } = await testDeps(root)
  const release = (): void => undefined
  deps.publishRuns.set('pub-open', { publishId: 'pub-open', accountId: 'acc-open', status: 'running', step: 'open', error: null, release })
  deps.publishRuns.set('pub-done', { publishId: 'pub-done', accountId: 'acc-closed', status: 'completed', step: 'done', error: null, release })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['accounts.list']!({}) as Record<string, unknown>
  const accounts = payload.accounts as Array<Record<string, unknown>>
  const open = accounts.find(account => account.accountId === 'acc-open')
  const closed = accounts.find(account => account.accountId === 'acc-closed')
  assert.equal(open?.publishWindowOpen, true)
  assert.equal(closed?.publishWindowOpen, false)
  await rm(root, { recursive: true, force: true })
})

test('稳定码白名单包含路由码与本地码（错误契约锁定）', () => {
  for (const code of ['XHS_ROUTE_UNKNOWN_ACTION', 'XHS_ROUTE_INVALID_REQUEST', 'XHS_ROUTE_PAYLOAD_TOO_LARGE', 'PROFILE_BUSY', 'SESSION_EXPIRED', 'CAPTCHA_DETECTED', 'LOGIN_TIMEOUT', 'COLLECT_FAILED', 'PROBE_FAILED', 'xhs_operation_request_failed']) {
    assert.ok((STABLE_ERROR_CODES as readonly string[]).includes(code), `missing ${code}`)
  }
})

// --- hotboard settings 读/写对（D-3：UI 只读，action 保留并测） ---

test('hotboard.settings：读投影透传 data/meta，白名单外错误码收敛', async () => {
  const root = await tempRoot()
  const workbench = createFakeWorkbench({ outcomes: [{ structuredContent: { data: { scheduleEnabled: true, publishWindowDays: 30 }, meta: null } }] })
  const { deps } = await testDeps(root, { workbench: workbench.face })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['hotboard.settings']!({}) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  const data = payload.data as Record<string, unknown>
  assert.equal(data.scheduleEnabled, true)
  assert.equal(workbench.calls[0]?.name, 'workbench_xhs_hotboard_settings_get')
  // 白名单外错误码 → XHS_HOTBOARD_INTERNAL_ERROR，不透传原文。
  const bad = createFakeWorkbench({ outcomes: [{ structuredContent: { error: { code: 'XHS_HOTBOARD_SOMETHING_NEW' } } }] })
  const deps2 = createXhsHostDeps({
    root, workbench: bad.face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
  })
  const handlers2 = buildRouteHandlers(deps2)
  const failed = await handlers2['hotboard.settings']!({}) as Record<string, unknown>
  assert.equal(failed.status, 'error')
  assert.equal(failed.reason, 'XHS_HOTBOARD_INTERNAL_ERROR')
  await rm(root, { recursive: true, force: true })
})

test('hotboard.settingsUpdate：确定性校验前置不烧键（confirm/幂等键/settings 白名单）', async () => {
  const root = await tempRoot()
  const workbench = createFakeWorkbench()
  const { deps } = await testDeps(root, { workbench: workbench.face })
  const handlers = buildRouteHandlers(deps)
  // confirm 非显式 true → confirmation_required（400 语义走 200 + status error）。
  const noConfirm = await handlers['hotboard.settingsUpdate']!({ settings: { scheduleEnabled: true }, idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(noConfirm.status, 'error')
  assert.equal(noConfirm.reason, 'confirmation_required')
  // 幂等键缺失 → idempotency_key_required。
  const noKey = await handlers['hotboard.settingsUpdate']!({ settings: { scheduleEnabled: true }, confirm: true }) as Record<string, unknown>
  assert.equal(noKey.reason, 'idempotency_key_required')
  // settings 键白名单外 → XHS_HOTBOARD_INVALID_ARGUMENT。
  const unknownKey = await handlers['hotboard.settingsUpdate']!({ settings: { notASetting: 1 }, confirm: true, idempotencyKey: 'k-2' }) as Record<string, unknown>
  assert.equal(unknownKey.reason, 'XHS_HOTBOARD_INVALID_ARGUMENT')
  // bool 字段非布尔 → 拒绝；cron 超长 → 拒绝；空对象 → 拒绝。
  const badBool = await handlers['hotboard.settingsUpdate']!({ settings: { scheduleEnabled: 'yes' }, confirm: true, idempotencyKey: 'k-3' }) as Record<string, unknown>
  assert.equal(badBool.reason, 'XHS_HOTBOARD_INVALID_ARGUMENT')
  const badCron = await handlers['hotboard.settingsUpdate']!({ settings: { fullScheduleCron: 'x'.repeat(65) }, confirm: true, idempotencyKey: 'k-4' }) as Record<string, unknown>
  assert.equal(badCron.reason, 'XHS_HOTBOARD_INVALID_ARGUMENT')
  const empty = await handlers['hotboard.settingsUpdate']!({ settings: {}, confirm: true, idempotencyKey: 'k-5' }) as Record<string, unknown>
  assert.equal(empty.reason, 'XHS_HOTBOARD_INVALID_ARGUMENT')
  // 确定性校验全部失败：Workbench 未被调用（幂等键未被烧毁）。
  assert.deepEqual(workbench.calls, [])
  await rm(root, { recursive: true, force: true })
})

test('hotboard.settingsUpdate：写成功只投影受控字段，TOML 管辖错误投影稳定码', async () => {
  const root = await tempRoot()
  const workbench = createFakeWorkbench({ outcomes: [{ structuredContent: { ok: true, updatedCount: 1, idempotentReplay: false, internalDiag: 'secret' } }] })
  const { deps } = await testDeps(root, { workbench: workbench.face })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['hotboard.settingsUpdate']!({ settings: { scheduleEnabled: false }, confirm: true, idempotencyKey: 'k-run-1' }) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  assert.equal(payload.ok, true)
  assert.equal(payload.updatedCount, 1)
  assert.equal(payload.idempotentReplay, false)
  assert.equal('internalDiag' in payload, false)
  const call = workbench.calls[0]
  assert.equal(call?.name, 'workbench_xhs_hotboard_settings_update')
  assert.deepEqual(call?.args, { settings: { scheduleEnabled: false }, confirm: true, idempotencyKey: 'k-run-1' })
  // 服务端 TOML 管辖码白名单透传。
  const toml = createFakeWorkbench({ outcomes: [{ throwCode: 'XHS_HOTBOARD_SETTING_TOML_MANAGED' }] })
  const deps2 = createXhsHostDeps({
    root, workbench: toml.face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
  })
  const handlers2 = buildRouteHandlers(deps2)
  const failed = await handlers2['hotboard.settingsUpdate']!({ settings: { scheduleEnabled: true }, confirm: true, idempotencyKey: 'k-run-2' }) as Record<string, unknown>
  assert.equal(failed.status, 'error')
  assert.equal(failed.reason, 'XHS_HOTBOARD_SETTING_TOML_MANAGED')
  await rm(root, { recursive: true, force: true })
})

// ---- 看板 12 action（X5；枚举/清洗/写前置，旧 hotboardArgs 同口径）----

test('hotboard.overview：缺省 window=30d、枚举外与评分区间越界拒绝、筛选透传', async () => {
  const root = await tempRoot()
  const workbench = createFakeWorkbench({ outcomes: [{ structuredContent: { data: { kpis: { totalCases: 3 } }, meta: { total: 3 } } }] })
  const { deps } = await testDeps(root, { workbench: workbench.face })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['hotboard.overview']!({ window: '90d', keyword: '车衣', scoreMin: 60, onlyMain: true }) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  assert.deepEqual((payload.data as Record<string, unknown>).kpis, { totalCases: 3 })
  assert.deepEqual(workbench.calls[0]?.args, { window: '90d', keyword: '车衣', scoreMin: 60, onlyMain: true })
  // 缺省 window=30d；枚举外 → INVALID_ARGUMENT（face 未调用）。
  await handlers['hotboard.overview']!({})
  assert.deepEqual((workbench.calls[1]?.args as Record<string, unknown>).window, '30d')
  const badSort = await handlers['hotboard.overview']!({ sort: 'bogus' }) as Record<string, unknown>
  assert.equal(badSort.reason, 'XHS_HOTBOARD_INVALID_ARGUMENT')
  const badScore = await handlers['hotboard.overview']!({ scoreMin: 101 }) as Record<string, unknown>
  assert.equal(badScore.reason, 'XHS_HOTBOARD_INVALID_ARGUMENT')
  assert.equal(workbench.calls.length, 2)
  await rm(root, { recursive: true, force: true })
})

test('hotboard 写前置：confirm/幂等键确定性失败不烧键；op→action 映射', async () => {
  const root = await tempRoot()
  const workbench = createFakeWorkbench({ outcomes: [{ structuredContent: { ok: true, updatedCount: 1, idempotentReplay: false } }] })
  const { deps } = await testDeps(root, { workbench: workbench.face })
  const handlers = buildRouteHandlers(deps)
  const noConfirm = await handlers['hotboard.noteTagUpdate']!({ noteId: 'n1', tagType: 'style', labelCode: 'c1' }) as Record<string, unknown>
  assert.equal(noConfirm.reason, 'confirmation_required')
  const noKey = await handlers['hotboard.noteTagUpdate']!({ noteId: 'n1', tagType: 'style', labelCode: 'c1', confirm: true }) as Record<string, unknown>
  assert.equal(noKey.reason, 'idempotency_key_required')
  const badTag = await handlers['hotboard.noteTagUpdate']!({ noteId: 'n1', tagType: 'bogus', labelCode: 'c1', confirm: true, idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(badTag.reason, 'XHS_HOTBOARD_INVALID_ARGUMENT')
  assert.deepEqual(workbench.calls.length, 0)
  const ok = await handlers['hotboard.noteTagUpdate']!({ noteId: 'n1', tagType: 'style', labelCode: 'c1', confirm: true, idempotencyKey: 'k-2' }) as Record<string, unknown>
  assert.equal(ok.status, 'ready')
  assert.deepEqual(workbench.calls[0]?.args, { noteId: 'n1', tagType: 'style', labelCode: 'c1', confirm: true, idempotencyKey: 'k-2' })
  // keywordSave/candidateReview/labelReview 的子动作走 op → action。
  await handlers['hotboard.keywordSave']!({ op: 'create', keyword: '车衣', category: 'product', confirm: true, idempotencyKey: 'k-3' })
  assert.deepEqual((workbench.calls.at(-1)?.args as Record<string, unknown>).action, 'create')
  await handlers['hotboard.candidateReview']!({ op: 'accepted', candidateIds: ['aaaa1111-1111-1111-1111-111111111111'], confirm: true, idempotencyKey: 'k-4' })
  const review = workbench.calls.at(-1)?.args as Record<string, unknown>
  assert.equal(review.action, 'accepted')
  assert.deepEqual(review.candidateIds, ['aaaa1111-1111-1111-1111-111111111111'])
  // 非法 id 拒绝且不烧键。
  const before = workbench.calls.length
  await handlers['hotboard.candidateReview']!({ op: 'rejected', candidateIds: ['not hex!'], confirm: true, idempotencyKey: 'k-5' })
  assert.equal(workbench.calls.length, before)
  // labelSave 别名透传（schema 档位 20×128）。
  await handlers['hotboard.labelSave']!({ tagType: 'style', code: 'jss', name: '竞技风', aliases: ['竞技', '竞速'], confirm: true, idempotencyKey: 'k-6' })
  const save = workbench.calls.at(-1)?.args as Record<string, unknown>
  assert.deepEqual(save.aliases, ['竞技', '竞速'])
  await rm(root, { recursive: true, force: true })
})

test('hotboard 读投影：keywords/candidates/labels/runGet 透传 data+meta；candidates 日期区间', async () => {
  const root = await tempRoot()
  const workbench = createFakeWorkbench({ outcomes: [
    { structuredContent: { data: { keywords: [{ keywordId: 'aaaa1111-1111-1111-1111-111111111111', keyword: '车衣', status: 'active' }] }, meta: { total: 1 } } },
    { structuredContent: { data: { candidates: [] }, meta: { total: 0 } } },
    { structuredContent: { data: { candidates: [] }, meta: { total: 0 } } },
    { structuredContent: { data: { run: { runId: 'r1', status: 'queued' } }, meta: null } },
  ] })
  const { deps } = await testDeps(root, { workbench: workbench.face })
  const handlers = buildRouteHandlers(deps)
  const keywords = await handlers['hotboard.keywords']!({ status: 'active', page: 2, pageSize: 20 }) as Record<string, unknown>
  assert.equal(keywords.status, 'ready')
  assert.equal(workbench.calls[0]?.name, 'workbench_xhs_hotboard_keywords_list')
  assert.deepEqual(workbench.calls[0]?.args, { status: 'active', page: 2, pageSize: 20 })
  await handlers['hotboard.candidates']!({ status: 'pending', dateFrom: '2026-11-01', dateTo: '2026-11-20' })
  assert.deepEqual((workbench.calls[1]?.args as Record<string, unknown>).dateRange, ['2026-11-01', '2026-11-20'])
  // 起止只填一个不透传；格式非法拒绝。
  await handlers['hotboard.candidates']!({ dateFrom: '2026-11-01' })
  assert.equal((workbench.calls[2]?.args as Record<string, unknown>).dateRange, undefined)
  const badDate = await handlers['hotboard.candidates']!({ dateFrom: '2026-11-1', dateTo: '2026-11-20' }) as Record<string, unknown>
  assert.equal(badDate.reason, 'XHS_HOTBOARD_INVALID_ARGUMENT')
  const run = await handlers['hotboard.runGet']!({}) as Record<string, unknown>
  assert.equal(workbench.calls.at(-1)?.name, 'workbench_xhs_hotboard_run_get')
  assert.deepEqual(run.data, { run: { runId: 'r1', status: 'queued' } })
  await rm(root, { recursive: true, force: true })
})

// ---- publish（X6；旧 index.js handlePublishStart/handlePublishStatus 同口径）----

test('publish.start：确定性校验（target 枚举/幂等键）与成功 started 投影', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  fake.state.profileJson = userInfoPayload('acc-1', '甲', null)
  const deps = createXhsHostDeps({
    root, workbench: createFakeWorkbench().face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
    chromeFactory: fake.factory,
  })
  const handlers = buildRouteHandlers(deps)
  const badTarget = await handlers['publish.start']!({ accountId: 'acc-1', target: 'audio', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(badTarget.reason, 'invalid_target')
  const noKey = await handlers['publish.start']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(noKey.reason, 'idempotency_key_required')
  // 会话 ok（user/info 探测主口径）→ completed + step done；浏览器保持打开（closeCount 0）。
  const started = await handlers['publish.start']!({ accountId: 'acc-1', target: 'video', idempotencyKey: 'k-2' }) as Record<string, unknown>
  assert.equal(started.status, 'started')
  const publish = started.publish as Record<string, unknown>
  assert.equal(publish.publishStatus, 'running')
  // 幂等重放：同键返回既有 publishId。
  const replay = await handlers['publish.start']!({ accountId: 'acc-1', target: 'video', idempotencyKey: 'k-2' }) as Record<string, unknown>
  assert.equal(replay.publishId, started.publishId)
  // 发布 run 为后台动作（浏览器保持打开，不进任务登记表）：轮询至终态。
  let done: Record<string, unknown> = {}
  for (let i = 0; i < 50; i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
    const status = await handlers['publish.status']!({ publishId: String(started.publishId) }) as Record<string, unknown>
    done = status.publish as Record<string, unknown>
    if (done.publishStatus !== 'running') break
  }
  assert.equal(done.publishStatus, 'completed')
  assert.equal(done.step, 'done')
  assert.equal(fake.state.closeCount, 0, '红线：任何结局浏览器保持打开')
  // 状态查询未知 id → publish_id_required。
  const unknown = await handlers['publish.status']!({ publishId: 'pub-none' }) as Record<string, unknown>
  assert.equal(unknown.reason, 'publish_id_required')
  await rm(root, { recursive: true, force: true })
})

test('publish.start：会话过期投影 SESSION_EXPIRED；profile 锁占用即拒绝', async () => {
  const root = await tempRoot()
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-exp.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const fake = createFakeChrome()
  fake.state.creatorRedirectsToLogin = true
  const deps = createXhsHostDeps({
    root, workbench: createFakeWorkbench().face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
    chromeFactory: fake.factory,
  })
  const handlers = buildRouteHandlers(deps)
  const started = await handlers['publish.start']!({ accountId: 'acc-exp', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(started.status, 'started')
  let failed: Record<string, unknown> = {}
  for (let i = 0; i < 150; i++) {
    await new Promise(resolve => setTimeout(resolve, 50))
    const status = await handlers['publish.status']!({ publishId: String(started.publishId) }) as Record<string, unknown>
    failed = status.publish as Record<string, unknown>
    if (failed.publishStatus !== 'running') break
  }
  assert.equal(failed.publishStatus, 'failed')
  assert.equal(failed.error, 'SESSION_EXPIRED')
  // 锁占用即拒绝（发布浏览器保持打开 → 锁随 context close 释放，测试里 close
  // 未触发所以锁仍被本发布 run 持有；锁实例随 deps，断言不再依赖跨用例残留）。
  assert.equal(deps.locks.acquireProfileLock('acc-exp'), null)
  const busy = await handlers['publish.start']!({ accountId: 'acc-exp', idempotencyKey: 'k-2' }) as Record<string, unknown>
  assert.equal(busy.reason, 'PROFILE_BUSY')
  await rm(root, { recursive: true, force: true })
})

test('hotboard.settingsUpdate：路由 schema 拒绝非对象 settings 与未知字段', () => {
  assert.throws(() => validateActionArgs('hotboard.settingsUpdate', { settings: 'x', confirm: true, idempotencyKey: 'k' }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  assert.throws(() => validateActionArgs('hotboard.settingsUpdate', { settings: [1], confirm: true, idempotencyKey: 'k' }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  assert.throws(() => validateActionArgs('hotboard.settingsUpdate', { settings: {}, confirm: true, idempotencyKey: 'k', extra: 1 }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
})

// --- task 四项（X4；真实 schema 按基线清单 §3 对账表） ---

test('task.create：images/video 参数投影、确定性校验失败稳定拒绝', async () => {
  const root = await tempRoot()
  const workbench = createFakeWorkbench({ outcomes: [{ structuredContent: { taskId: 'xhst-1', status: 'queued' } }] })
  const { deps } = await testDeps(root, { workbench: workbench.face })
  const handlers = buildRouteHandlers(deps)
  // 非法媒体类型 / 缺幂等键 / images 缺 URL / video 缺 URL。
  const badType = await handlers['task.create']!({ mediaType: 'text', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(badType.reason, 'invalid_media_type')
  const noKey = await handlers['task.create']!({ mediaType: 'images' }) as Record<string, unknown>
  assert.equal(noKey.reason, 'idempotency_key_required')
  const noImages = await handlers['task.create']!({ mediaType: 'images', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(noImages.reason, 'image_urls_required')
  const noVideo = await handlers['task.create']!({ mediaType: 'video', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(noVideo.reason, 'video_url_required')
  assert.deepEqual(workbench.calls.length, 0)
  // images 成功：versionCount 固定 1、coverIndex 0、对标投影 {source:'manual',url}/{name}。
  const created = await handlers['task.create']!({
    mediaType: 'images', idempotencyKey: 'k-2', theme: ' 主题 ', direction: '方向',
    refNote: 'https://xhslink.example/n1', refAccount: '甲', imageUrls: ['https://cdn.example/1.jpg'],
  }) as Record<string, unknown>
  assert.equal(created.status, 'created')
  assert.equal(created.taskId, 'xhst-1')
  assert.equal(created.versionCount, 1)
  const call = workbench.calls[0]
  assert.equal(call?.name, 'workbench_xhs_task_create')
  assert.deepEqual(call?.args, {
    mediaType: 'images', confirm: true, references: [{ source: 'manual', url: 'https://xhslink.example/n1' }],
    accounts: [{ name: '甲' }], versionCount: 1, idempotencyKey: 'k-2',
    theme: '主题', direction: '方向', imageUrls: ['https://cdn.example/1.jpg'], coverIndex: 0,
  })
  // video 成功：videoUnderstanding 透传。
  workbench.calls.length = 0
  const video = createFakeWorkbench({ outcomes: [{ structuredContent: { taskId: 'xhst-2', status: 'queued' } }] })
  const deps2 = createXhsHostDeps({
    root, workbench: video.face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
  })
  const handlers2 = buildRouteHandlers(deps2)
  const createdVideo = await handlers2['task.create']!({
    mediaType: 'video', idempotencyKey: 'k-3', videoUrl: 'https://cdn.example/v.mp4', videoUnderstanding: true,
  }) as Record<string, unknown>
  assert.equal(createdVideo.status, 'created')
  assert.deepEqual(video.calls[0]?.args, {
    mediaType: 'video', confirm: true, references: [], accounts: [], versionCount: 1,
    idempotencyKey: 'k-3', videoUrl: 'https://cdn.example/v.mp4', videoUnderstanding: true,
  })
  // 服务端无 taskId → create_failed_no_task。
  const empty = createFakeWorkbench({ outcomes: [{ structuredContent: {} }] })
  const deps3 = createXhsHostDeps({
    root, workbench: empty.face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
  })
  const handlers3 = buildRouteHandlers(deps3)
  const noTask = await handlers3['task.create']!({ mediaType: 'images', idempotencyKey: 'k-4', imageUrls: ['https://cdn.example/1.jpg'] }) as Record<string, unknown>
  assert.equal(noTask.status, 'error')
  assert.equal(noTask.reason, 'create_failed_no_task')
  await rm(root, { recursive: true, force: true })
})

test('task.create：服务端任务链业务错误经 face 抛出后收敛为稳定 reason（route 层）', async () => {
  const root = await tempRoot()
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const workbench = createFakeWorkbench({ outcomes: [{ throwCode: 'IDEMPOTENCY_CONFLICT' }] })
  const deps = createXhsHostDeps({
    root, workbench: workbench.face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
  })
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', buildRouteHandlers(deps))
  await handler(fakeReq({ action: 'task.create', mediaType: 'images', idempotencyKey: 'k-1', imageUrls: ['https://cdn.example/1.jpg'] }), fakeRes(responded))
  assert.equal(responded[0]?.status, 200)
  assert.equal(responded[0]?.payload.reason, 'IDEMPOTENCY_CONFLICT')
  await rm(root, { recursive: true, force: true })
})

test('task.status / task.result / task.cancel：投影与版本数契约', async () => {
  const root = await tempRoot()
  const workbench = createFakeWorkbench({ outcomes: [
    { structuredContent: { taskId: 'xhst-1', status: 'running', currentStep: 'copywriting', steps: [{ step: 'ingest', status: 'succeeded' }, { step: '', status: 'x' }, { step: 'asr', status: 'failed', errorCode: 'asr_failed', errorMessage: 'm'.repeat(600) }] } },
    { structuredContent: { taskId: 'xhst-1', status: 'succeeded', versions: [
      { version: 'A', title: 't', body: 'b', tags: ['x'], coverCopy: 'c', leadGuide: 'l', issues: ['similarity_high'], pages: [{ pageIndex: 0, copy: 'p' }] },
    ] } },
    { structuredContent: { taskId: 'xhst-1', status: 'cancel_requested' } },
  ] })
  const { deps } = await testDeps(root, { workbench: workbench.face })
  const handlers = buildRouteHandlers(deps)
  const status = await handlers['task.status']!({ taskId: 'xhst-1' }) as Record<string, unknown>
  assert.equal(status.status, 'ready')
  assert.equal(status.taskStatus, 'running')
  assert.equal(status.currentStep, 'copywriting')
  const steps = status.steps as Array<Record<string, unknown>>
  assert.equal(steps.length, 2)
  assert.equal((steps[1]?.errorMessage as string).length, 512, '错误原因短语截 512')
  const result = await handlers['task.result']!({ taskId: 'xhst-1' }) as Record<string, unknown>
  assert.equal(result.status, 'ready')
  const versions = result.versions as Array<Record<string, unknown>>
  assert.equal(versions.length, 1)
  assert.deepEqual(versions[0]?.tags, ['x'])
  assert.deepEqual(versions[0]?.issues, ['similarity_high'])
  assert.deepEqual(versions[0]?.pages, [{ pageIndex: 0, copy: 'p' }])
  const cancel = await handlers['task.cancel']!({ taskId: 'xhst-1', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(cancel.status, 'ready')
  assert.equal(cancel.taskStatus, 'cancel_requested')
  // 缺 taskId / 缺幂等键稳定拒绝；succeeded 版本越界 → versions_unavailable。
  const noId = await handlers['task.status']!({}) as Record<string, unknown>
  assert.equal(noId.reason, 'task_id_required')
  const noKey = await handlers['task.cancel']!({ taskId: 'xhst-1' }) as Record<string, unknown>
  assert.equal(noKey.reason, 'idempotency_key_required')
  const bad = createFakeWorkbench({ outcomes: [{ structuredContent: { taskId: 'xhst-1', status: 'succeeded', versions: [] } }] })
  const deps2 = createXhsHostDeps({
    root, workbench: bad.face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
  })
  const handlers2 = buildRouteHandlers(deps2)
  const unavailable = await handlers2['task.result']!({ taskId: 'xhst-1' }) as Record<string, unknown>
  assert.equal(unavailable.reason, 'versions_unavailable')
  assert.equal(unavailable.taskId, 'xhst-1')
  await rm(root, { recursive: true, force: true })
})

test('task.status / task.result / task.cancel：响应目标缺失或不一致拒绝，取消状态缺失不补造', async () => {
  const root = await tempRoot()
  // 真实 T 投影（get_task_projection / get_task_result / request_task_cancel 均含
  // taskId）；缺失或不一致的目标不假成功，取消状态缺失回空由前端回查原任务。
  const workbench = createFakeWorkbench({ outcomes: [
    { structuredContent: { status: 'succeeded' } },
    { structuredContent: { taskId: 'xhst-other', status: 'succeeded' } },
    { structuredContent: { taskId: 'xhst-other', status: 'cancelled' } },
    { structuredContent: { taskId: 'xhst-1', status: 'cancel_requested' } },
    { structuredContent: { taskId: 'xhst-1' } },
  ] })
  const { deps } = await testDeps(root, { workbench: workbench.face })
  const handlers = buildRouteHandlers(deps)
  const statusNoId = await handlers['task.status']!({ taskId: 'xhst-1' }) as Record<string, unknown>
  assert.equal(statusNoId.status, 'error')
  assert.equal(statusNoId.reason, 'task_target_mismatch')
  const resultForeign = await handlers['task.result']!({ taskId: 'xhst-1' }) as Record<string, unknown>
  assert.equal(resultForeign.status, 'error')
  assert.equal(resultForeign.reason, 'task_target_mismatch')
  const cancelForeign = await handlers['task.cancel']!({ taskId: 'xhst-1', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(cancelForeign.status, 'error')
  assert.equal(cancelForeign.reason, 'task_target_mismatch')
  const cancelOk = await handlers['task.cancel']!({ taskId: 'xhst-1', idempotencyKey: 'k-2' }) as Record<string, unknown>
  assert.equal(cancelOk.status, 'ready')
  assert.equal(cancelOk.taskId, 'xhst-1')
  assert.equal(cancelOk.taskStatus, 'cancel_requested')
  const cancelNoStatus = await handlers['task.cancel']!({ taskId: 'xhst-1', idempotencyKey: 'k-3' }) as Record<string, unknown>
  assert.equal(cancelNoStatus.status, 'ready')
  assert.equal(cancelNoStatus.taskStatus, '', '投影状态缺失不补造 cancel_requested')
  await rm(root, { recursive: true, force: true })
})

test('projectHotboardWrite：results 行级披露三键截 50，run 只投影 runId/status（旧口径）', async () => {
  const root = await tempRoot()
  const rows = Array.from({ length: 52 }, (_, index) => ({
    candidateId: `cand-${index}`,
    ok: index % 2 === 0,
    errorCode: index % 2 === 0 ? undefined : 'XHS_HOTBOARD_KEYWORD_CONFLICT',
    internalRowDiag: 'drop-me',
  }))
  const workbench = createFakeWorkbench({ outcomes: [{
    structuredContent: {
      ok: true, updatedCount: 27, idempotentReplay: false,
      results: rows,
      run: { runId: 'run-abcdef-0123456789-0123456789-0123456789-0123456789-0123456789', status: 'queued', startedAt: 'drop-me' },
      internalDiag: 'drop-me',
    },
  }] })
  const { deps } = await testDeps(root, { workbench: workbench.face })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['hotboard.settingsUpdate']!({ settings: { scheduleEnabled: true }, confirm: true, idempotencyKey: 'k-batch' }) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  const results = payload.results as Array<Record<string, unknown>>
  assert.equal(results.length, 50)
  assert.deepEqual(results[0], { candidateId: 'cand-0', ok: true, errorCode: null })
  assert.deepEqual(results[1], { candidateId: 'cand-1', ok: false, errorCode: 'XHS_HOTBOARD_KEYWORD_CONFLICT' })
  assert.ok(results.every(row => !('internalRowDiag' in row)))
  const run = payload.run as Record<string, unknown>
  assert.equal(typeof run.runId, 'string')
  assert.ok((run.runId as string).length <= 64)
  assert.equal(run.status, 'queued')
  assert.equal('startedAt' in run, false)
  assert.equal('internalDiag' in payload, false)
  await rm(root, { recursive: true, force: true })
})

// --- 1130 采集入库（ACTION_TOOL_MAP 对账 / collect.running / 恢复投影 / 登录远端同步）---

test('ACTION_TOOL_MAP 对账：remote 工具名全部在 2.1 清单内且前缀正确（1130 §2.8 + 账号总览 §2.1 + xhs-report-client §2.1 + 1201 §2）', () => {
  // 2.1 清单（10 个采集入库工具（1201 起含详情批次）+ 账号作品读路径 5 工具 + 账号总览读路径 3 工具 + AI 报表 3 工具）。
  const contractTools = new Set([
    'workbench_xhs_account_save',
    'workbench_xhs_session_status_report',
    'workbench_xhs_account_list',
    'workbench_xhs_account_remove',
    'workbench_xhs_collect_run_start',
    'workbench_xhs_collect_run_set_list_meta',
    'workbench_xhs_collect_run_heartbeat',
    'workbench_xhs_collect_ingest_batch',
    'workbench_xhs_collect_ingest_detail_batch',
    'workbench_xhs_collect_ingest_daily',
    'workbench_xhs_collect_run_finish',
    'workbench_xhs_collect_run_get',
    'workbench_xhs_work_list',
    'workbench_xhs_work_get',
    'workbench_xhs_work_trend',
    'workbench_xhs_work_detail_get',
    'workbench_xhs_work_view_trend',
    'workbench_xhs_account_overview',
    'workbench_xhs_accounts_overview',
    'workbench_xhs_fans_profile_get',
    'workbench_xhs_report_list',
    'workbench_xhs_report_get',
    'workbench_xhs_report_regenerate',
  ])
  for (const [action, binding] of Object.entries(ACTION_TOOL_MAP)) {
    if (binding.kind !== 'remote') continue
    assert.equal(binding.domain, 'xhs', action)
    assert.ok(binding.tools.length > 0, action)
    for (const tool of binding.tools) {
      assert.ok(tool.startsWith('workbench_xhs_'), `${action}: ${tool}`)
      assert.ok(contractTools.has(tool), `${action}: ${tool} 不在 2.1 清单内`)
    }
  }
  // collect.start 全链 9 工具（1201 起含详情批次）；collect.cancel/running/removeLocal 纯本地（无 run_cancel 绑定）。
  const collectStart = ACTION_TOOL_MAP['collect.start']
  assert.ok(collectStart?.kind === 'remote')
  assert.equal(collectStart.tools.length, 9)
  for (const action of ['collect.cancel', 'collect.running', 'account.removeLocal']) {
    assert.equal(ACTION_TOOL_MAP[action]?.kind, 'local', action)
  }
  // 两步删除：removeLocal 纯本地；removeRemote 一 action 一门面工具（account_remove）。
  assert.deepEqual(ACTION_TOOL_MAP['account.removeRemote'], { kind: 'remote', domain: 'xhs', tools: ['workbench_xhs_account_remove'] })
  assert.ok(!JSON.stringify(ACTION_TOOL_MAP).includes('collect_run_cancel'), 'run_cancel 不得出现在任何绑定')
  // 账号总览两个读 action（账号总览 §2.6）：overview.accounts 因单账号下钻合并
  // 冻结两个工具；fans.profile.get 一 action 一门面工具。
  const overviewBinding = ACTION_TOOL_MAP['overview.accounts']
  assert.ok(overviewBinding?.kind === 'remote')
  assert.deepEqual([...overviewBinding.tools].sort(), ['workbench_xhs_account_overview', 'workbench_xhs_accounts_overview'])
  assert.deepEqual(ACTION_TOOL_MAP['fans.profile.get'], { kind: 'remote', domain: 'xhs', tools: ['workbench_xhs_fans_profile_get'] })
})

test('collect.running：返回当前运行中的账号列表；无运行时为空', async () => {
  const root = await tempRoot()
  const gate = Promise.withResolvers<void>()
  const collectFn: NonNullable<import('../src/runner.ts').RunnerDeps['collectFn']> = async () => {
    await gate
    return { ...FIXED_COLLECT_DATA }
  }
  const { deps } = await testDeps(root, { probeFn: okProbeFn('acc-run'), collectFn })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-run.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const handlers = buildRouteHandlers(deps)
  const empty = await handlers['collect.running']!({}) as Record<string, unknown>
  assert.deepEqual(empty.runningAccountIds, [])
  await handlers['collect.start']!({ accountId: 'acc-run', idempotencyKey: 'k-run' }) as Record<string, unknown>
  const running = await handlers['collect.running']!({}) as Record<string, unknown>
  assert.deepEqual(running.runningAccountIds, ['acc-run'])
  gate.resolve()
  await deps.taskRegistry.awaitSettled()
  const done = await handlers['collect.running']!({}) as Record<string, unknown>
  assert.deepEqual(done.runningAccountIds, [])
  await rm(root, { recursive: true, force: true })
})

test('collect.status：进程内存丢失后读 runs.json；interrupted 无 runId 给 recovery_required', async () => {
  const root = await tempRoot()
  const { deps } = await testDeps(root)
  const handlers = buildRouteHandlers(deps)
  // 直接写一条 interrupted 记录（宿主重启后的恢复形态）。
  await updateRun(root, 'acc-g2', 'attempt-g2', { status: 'interrupted', runId: null })
  const payload = await handlers['collect.status']!({ accountId: 'acc-g2' }) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  assert.equal(payload.collect, null)
  assert.equal(payload.recovery, 'recovery_required')
  const lastRun = payload.lastRun as Record<string, unknown>
  assert.equal(lastRun.status, 'interrupted')
  await rm(root, { recursive: true, force: true })
})

test('collect.status：远端 run_get 终态同步本地 runs.json 并给 recovery_required；远端失败同样 recovery_required', async () => {
  const root = await tempRoot()
  await updateRun(root, 'acc-g3', 'attempt-g3', { status: 'interrupted', runId: 'run-g3' })
  // 远端终态 → 本地同步。
  const fakeOk = createFakeWorkbench({ outcomes: [{ structuredContent: { run: { run_id: 'run-g3', status: 'completed' } } }] })
  const depsOk = createXhsHostDeps({ root, workbench: fakeOk.face, browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }), logger: { warn: () => undefined } })
  const handlersOk = buildRouteHandlers(depsOk)
  const synced = await handlersOk['collect.status']!({ accountId: 'acc-g3' }) as Record<string, unknown>
  assert.equal(synced.recovery, 'recovery_required')
  assert.equal(synced.remoteStatus, 'completed')
  assert.equal((await readRuns(root))['attempt-g3']?.status, 'completed', '本地 runs.json 已同步远端终态')
  // 远端失败 → recovery_required（不伪造本地 running）。
  await updateRun(root, 'acc-g4', 'attempt-g4', { status: 'interrupted', runId: 'run-g4' })
  const fakeFail = createFakeWorkbench({ outcomes: [{ throwCode: 'workbench_network_error' }] })
  const depsFail = createXhsHostDeps({ root, workbench: fakeFail.face, browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }), logger: { warn: () => undefined } })
  const handlersFail = buildRouteHandlers(depsFail)
  const failed = await handlersFail['collect.status']!({ accountId: 'acc-g4' }) as Record<string, unknown>
  assert.equal(failed.recovery, 'recovery_required')
  assert.equal(failed.remoteStatus, undefined)
  await rm(root, { recursive: true, force: true })
})

test('account.beginLogin：登录成功后远端同步 account_save + ok 上报；失败不阻断登录', async () => {
  const root = await tempRoot()
  const fake = createFakeWorkbench({ outcomes: [
    { structuredContent: {} }, // account_save（登录后自愈）
    // ok 上报前的远端账号对账（状态非 ok → 走 floor 上报路径）。
    { structuredContent: { accounts: [{ account_id: 'acc-login', session_seq: 0, session_status: 'unknown' }] } },
    { structuredContent: { applied: true } }, // session_status_report
  ] })
  const { deps, state } = await testDeps(root, { workbench: fake.face })
  state.url = 'https://creator.xiaohongshu.com/'
  state.cookies = sessionCookie()
  state.profileJson = userInfoPayload('acc-login', '登录名', null)
  const handlers = buildRouteHandlers(deps)
  const begin = await handlers['account.beginLogin']!({ accountId: 'acc-login' }) as Record<string, unknown>
  assert.equal(begin.status, 'ready')
  await deps.taskRegistry.awaitSettled()
  const status = await handlers['account.loginStatus']!({ loginId: 'acc-login' }) as Record<string, unknown>
  const login = status.login as Record<string, unknown>
  assert.equal(login.status, 'ok')
  assert.equal(login.remoteSync, 'ok', '登录成功后的远端同步成功')
  const toolNames = fake.calls.map(call => call.name)
  assert.ok(toolNames.includes('workbench_xhs_account_save'), 'account_save 已调用')
  assert.ok(toolNames.includes('workbench_xhs_session_status_report'), 'ok 上报已调用')
  await rm(root, { recursive: true, force: true })
})

test('account.beginLogin：远端同步失败只记 remoteSync，登录结果仍 ok', async () => {
  const root = await tempRoot()
  const fake = createFakeWorkbench({ outcomes: [{ throwCode: 'workbench_network_error' }] })
  const { deps, state } = await testDeps(root, { workbench: fake.face })
  state.url = 'https://creator.xiaohongshu.com/'
  state.cookies = sessionCookie()
  state.profileJson = userInfoPayload('acc-sync-fail', '登录名', null)
  const handlers = buildRouteHandlers(deps)
  await handlers['account.beginLogin']!({ accountId: 'acc-sync-fail' }) as Record<string, unknown>
  await deps.taskRegistry.awaitSettled()
  const status = await handlers['account.loginStatus']!({ loginId: 'acc-sync-fail' }) as Record<string, unknown>
  const login = status.login as Record<string, unknown>
  assert.equal(login.status, 'ok', '登录结果不被远端同步失败阻断')
  assert.notEqual(login.remoteSync, 'ok')
  assert.notEqual(login.remoteSync, null)
  await rm(root, { recursive: true, force: true })
})

// --- 账号作品页读路径（1130 xhs-work-list §2.2–2.5）---

test('works.list：默认 sort/order 补齐、limit/offset 透传与 structuredContent 白名单平铺', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const workbench = {
    async callTool(_caller: unknown, _domain: unknown, name: string, args: unknown) {
      calls.push({ name, args: args as Record<string, unknown> })
      return {
        structuredContent: {
          account_id: 'acc-1',
          works: [{ work_id: 'w1', title: '一', imp_count: 10, data_gap: { imp_count: { reason: 'not_exposed' } } }],
          total: 3,
          limit: 10,
          offset: 0,
          summary: { work_count: 3, imp_count: null, view_count: 12, fans_gain_count: 1, cover_click_rate_pct: 5.5, gap_count: 0 },
        },
        content: null,
      }
    },
  }
  const root = await tempRoot()
  const { deps } = await testDeps(root, { workbench })
  const handlers = buildRouteHandlers(deps)
  const page = await handlers['works.list']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.deepEqual(calls[0], { name: 'workbench_xhs_work_list', args: { accountId: 'acc-1', sort: 'publish_time', order: 'desc' } })
  assert.equal(page.status, 'ready')
  assert.equal(page.accountId, 'acc-1')
  assert.equal(page.total, 3)
  assert.equal(page.limit, 10)
  assert.equal(page.offset, 0)
  assert.ok(Array.isArray(page.works) && page.works.length === 1, 'works 白名单平铺一行')
  const summary = page.summary as Record<string, unknown>
  assert.equal(summary.work_count, 3)
  assert.equal(summary.imp_count, null, '聚合列全 NULL 时 summary 原样带 null')
  await handlers['works.list']!({ accountId: 'acc-1', sort: 'imp_count', order: 'asc', limit: 20, offset: 20, includeNotInList: true }) as Record<string, unknown>
  assert.deepEqual(calls[1]?.args, { accountId: 'acc-1', sort: 'imp_count', order: 'asc', limit: 20, offset: 20, includeNotInList: true })
  await rm(root, { recursive: true, force: true })
})

test('works.list：sort/order 白名单外与 limit/offset 越界均投影 VALIDATION_ERROR，不发远端调用', async () => {
  const calls: string[] = []
  const workbench = {
    async callTool(_caller: unknown, _domain: unknown, name: string) {
      calls.push(name)
      return { structuredContent: {}, content: null }
    },
  }
  const root = await tempRoot()
  const { deps } = await testDeps(root, { workbench })
  const handlers = buildRouteHandlers(deps)
  for (const args of [
    { accountId: 'a', sort: 'star_count' },
    { accountId: 'a', order: 'up' },
    { accountId: 'a', limit: 0 },
    { accountId: 'a', limit: 101 },
    { accountId: 'a', limit: 1.5 },
    { accountId: 'a', offset: -1 },
    { accountId: 'a', offset: 10 },
  ]) {
    const payload = await handlers['works.list']!(args) as Record<string, unknown>
    assert.equal(payload.status, 'error', JSON.stringify(args))
    assert.equal(payload.reason, 'VALIDATION_ERROR', JSON.stringify(args))
  }
  assert.deepEqual(calls, [], '校验拒绝不发起远端调用')
  const noAccount = await handlers['works.list']!({ accountId: '' }) as Record<string, unknown>
  assert.equal(noAccount.reason, 'account_id_required', '空 accountId 走前置校验码')
  await rm(root, { recursive: true, force: true })
})

test('works.list / work.trend：工具抛错与服务端错误信封收敛为稳定码 reason', async () => {
  const root = await tempRoot()
  const workbench = {
    async callTool(_caller: unknown, _domain: unknown, name: string) {
      if (name === 'workbench_xhs_work_list') {
        throw Object.assign(new Error('x-account-missing'), { name: 'WorkbenchMcpError', payload: { error: { code: 'ACCOUNT_NOT_FOUND' } } })
      }
      if (name === 'workbench_xhs_work_get') {
        // 契约外的信封码收敛域兜底码（不用 hotboard 域 INTERNAL）。
        return { structuredContent: { error: { code: 'SOMETHING_UNCONTRACTED' } }, content: null }
      }
      return { structuredContent: { error: { code: 'WORK_NOT_FOUND' } }, content: null }
    },
  }
  const { deps } = await testDeps(root, { workbench })
  const handlers = buildRouteHandlers(deps)
  const listPayload = await handlers['works.list']!({ accountId: 'a' }) as Record<string, unknown>
  assert.equal(listPayload.status, 'error')
  assert.equal(listPayload.reason, 'ACCOUNT_NOT_FOUND')
  const trendPayload = await handlers['work.trend']!({ accountId: 'a', workId: 'w1' }) as Record<string, unknown>
  assert.equal(trendPayload.status, 'error')
  assert.equal(trendPayload.reason, 'WORK_NOT_FOUND')
  const getPayload = await handlers['work.get']!({ accountId: 'a', workId: 'w1' }) as Record<string, unknown>
  assert.equal(getPayload.reason, 'xhs_operation_request_failed')
  await rm(root, { recursive: true, force: true })
})

test('work.get：accountId/workId 前置校验与 structuredContent 原样透传 data', async () => {
  const calls: Array<Record<string, unknown>> = []
  const workbench = {
    async callTool(_caller: unknown, _domain: unknown, _name: string, args: unknown) {
      calls.push(args as Record<string, unknown>)
      return {
        structuredContent: {
          work: { work_id: 'w9', title: '九', imp_count: 7 },
          latest_snapshot: { day: '2026-11-29', imp_count: 7 },
        },
        content: null,
      }
    },
  }
  const root = await tempRoot()
  const { deps } = await testDeps(root, { workbench })
  const handlers = buildRouteHandlers(deps)
  const noAccount = await handlers['work.get']!({ workId: 'w9' }) as Record<string, unknown>
  assert.equal(noAccount.status, 'error')
  assert.equal(noAccount.reason, 'account_id_required')
  const noWork = await handlers['work.get']!({ accountId: 'a' }) as Record<string, unknown>
  assert.equal(noWork.reason, 'work_id_required')
  const ok = await handlers['work.get']!({ accountId: 'acc-1', workId: 'w9' }) as Record<string, unknown>
  assert.deepEqual(calls.at(-1), { accountId: 'acc-1', workId: 'w9' })
  assert.equal(ok.status, 'ready')
  const data = ok.data as Record<string, unknown>
  const work = data.work as Record<string, unknown>
  const snapshot = data.latest_snapshot as Record<string, unknown>
  assert.equal(work.work_id, 'w9')
  assert.equal(snapshot.day, '2026-11-29', 'data 信封保持服务端字段原样')
  await rm(root, { recursive: true, force: true })
})

// --- 1201 作品详情两读 action（xhs-work-detail-ingest §2）---

test('work.detail / work.viewTrend：前置校验、days 缺省不落字段与越界拒绝、WORK_NOT_FOUND 投影', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const workbench = {
    async callTool(_caller: unknown, _domain: unknown, name: string, args: unknown) {
      calls.push({ name, args: args as Record<string, unknown> })
      return {
        structuredContent: name === 'workbench_xhs_work_view_trend'
          ? { points: [{ day: '2026-11-01', viewCount: 2 }, { day: '2026-11-02', viewCount: 3 }] }
          : { kpi: { impCount: 10, viewCount: 5 }, fans: null, audience: null, capturedAt: '2026-12-01T00:00:00.000Z' },
        content: null,
      }
    },
  }
  const root = await tempRoot()
  const { deps } = await testDeps(root, { workbench })
  const handlers = buildRouteHandlers(deps)
  // 前置校验与 work.get 同口径。
  const noAccount = await handlers['work.detail']!({ workId: 'w9' }) as Record<string, unknown>
  assert.equal(noAccount.reason, 'account_id_required')
  const noWork = await handlers['work.viewTrend']!({ accountId: 'a' }) as Record<string, unknown>
  assert.equal(noWork.reason, 'work_id_required')
  // work.detail：一 action 一门面工具，data 原样透传。
  const detail = await handlers['work.detail']!({ accountId: 'acc-1', workId: 'w9' }) as Record<string, unknown>
  assert.equal(detail.status, 'ready')
  assert.deepEqual(calls.at(-1), { name: 'workbench_xhs_work_detail_get', args: { accountId: 'acc-1', workId: 'w9' } })
  const detailData = detail.data as Record<string, unknown>
  assert.equal((detailData.kpi as Record<string, unknown>).impCount, 10)
  // work.viewTrend：days 缺省不落字段；给了透传；越界（0/15/小数）路由 schema 层拒绝。
  await handlers['work.viewTrend']!({ accountId: 'acc-1', workId: 'w9' }) as Record<string, unknown>
  assert.deepEqual(calls.at(-1)?.args, { accountId: 'acc-1', workId: 'w9' })
  await handlers['work.viewTrend']!({ accountId: 'acc-1', workId: 'w9', days: 14 }) as Record<string, unknown>
  assert.equal(calls.at(-1)?.args.days, 14)
  const trend = await handlers['work.viewTrend']!({ accountId: 'acc-1', workId: 'w9' }) as Record<string, unknown>
  assert.equal(trend.status, 'ready')
  assert.equal((trend.data as Record<string, unknown>).points !== undefined, true)
  for (const bad of [{ days: 0 }, { days: 15 }, { days: 1.5 }]) {
    assert.throws(() => validateActionArgs('work.viewTrend', { accountId: 'acc-1', workId: 'w9', ...bad }),
      (error: unknown) => error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST', JSON.stringify(bad))
  }
  assert.equal(calls.filter(call => call.name === 'workbench_xhs_work_view_trend').length, 3, '越界拒绝不发远端调用（缺省 + days14 + ready 三次）')
  // WORK_NOT_FOUND 信封 → 路由 reason 槽（读路径既有收敛口径）。
  const missing = {
    async callTool() {
      return { structuredContent: { error: { code: 'WORK_NOT_FOUND' } }, content: null }
    },
  }
  const { deps: depsMissing } = await testDeps(await tempRoot(), { workbench: missing })
  const handlersMissing = buildRouteHandlers(depsMissing)
  const notFound = await handlersMissing['work.detail']!({ accountId: 'acc-1', workId: 'gone' }) as Record<string, unknown>
  assert.equal(notFound.status, 'error')
  assert.equal(notFound.reason, 'WORK_NOT_FOUND')
  await rm(root, { recursive: true, force: true })
})

// --- 账号总览读路径（1130 xhs-accounts-overview §2.6）---

test('overview.accounts：window/sort 缺省补齐透传；枚举外投影稳定码，不发远端调用', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const workbench = {
    async callTool(_caller: unknown, _domain: unknown, name: string, args: unknown) {
      calls.push({ name, args: args as Record<string, unknown> })
      return { structuredContent: { window: 'last_7d', summary: { accountCount: 0 }, accounts: [] }, content: null }
    },
  }
  const root = await tempRoot()
  const { deps } = await testDeps(root, { workbench })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['overview.accounts']!({}) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  assert.deepEqual(calls, [{ name: 'workbench_xhs_accounts_overview', args: { window: 'last_7d', sort: 'imp' } }])
  for (const args of [
    { window: 'this_week' },
    { sort: 'play' },
    { sessionStatus: 'banned' },
  ]) {
    const rejected = await handlers['overview.accounts']!(args) as Record<string, unknown>
    assert.equal(rejected.status, 'error', JSON.stringify(args))
    if (args.window !== undefined) assert.equal(rejected.reason, 'INVALID_TIME_WINDOW', JSON.stringify(args))
    if (args.sort !== undefined) assert.equal(rejected.reason, 'INVALID_SORT', JSON.stringify(args))
    if (args.sessionStatus !== undefined) assert.equal(rejected.reason, 'VALIDATION_ERROR', JSON.stringify(args))
  }
  assert.equal(calls.length, 1, '枚举拒绝不发起远端调用')
  await rm(root, { recursive: true, force: true })
})

test('overview.accounts：accountId 非空并发合并 accountDetail；custom 日期仅 custom 窗口透传', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  // 并发验证：先进入的调用挂起 200ms 等对方进入；两跳都在对方完成前进入即并发
  // （串行实现下第一跳会等满 200ms 而对方从未进入 → overlapped=false）。
  const entered = { accounts: false, detail: false }
  let overlapped = false
  const bothIn = Promise.withResolvers<void>()
  async function hold(tag: 'accounts' | 'detail'): Promise<void> {
    entered[tag] = true
    if (entered.accounts && entered.detail) {
      overlapped = true
      bothIn.resolve()
      return
    }
    await Promise.race([bothIn.promise, new Promise(resolve => setTimeout(resolve, 200))])
  }
  const workbench = {
    async callTool(_caller: unknown, _domain: unknown, name: string, args: unknown) {
      calls.push({ name, args: args as Record<string, unknown> })
      if (name === 'workbench_xhs_accounts_overview') {
        await hold('accounts')
        return { structuredContent: { window: 'last_7d', summary: { accountCount: 1, accountTotal: 1, viewDaily: [{ day: '2026-11-29', view_count: 150 }] }, accounts: [{ account_id: 'acc-1' }], availability: { account_metrics: 'ok', fans_trend: 'ok' } }, content: null }
      }
      if (name === 'workbench_xhs_account_overview') {
        await hold('detail')
        return {
          structuredContent: {
            metrics: { totals: { imp_count: 9 }, daysObserved: 7, daysExpected: 7, rowAvailability: 'ok', daily: [{ day: '2026-11-28', view_count: 5 }] },
            fans_trend: { totals: { rise_fans_count: 2, leave_fans_count: 1, net_rise_fans_count: 1 }, followerTotalCount: 100, daysObserved: 7, daysExpected: 7, rowAvailability: 'ok', daily: [{ day: '2026-11-28', fans_count: 100, net_rise_fans_count: 1 }] },
            audience: { seven: { window: 'seven', windowBeginDay: '2026-11-23', windowEndDay: '2026-11-29', viewSource: [{ sourceType: 1, title: '首页推荐', valuePct: 93, color: '#FF2442' }], viewPeriods: [{ startHour: 2, endHour: 3, viewCount: 335 }] }, thirty: null },
            availability: { account_metrics: 'ok', fans_trend: 'ok', fans_profile: 'ok', audience_snapshot: 'ok' },
          },
          content: null,
        }
      }
      throw new Error(`unexpected tool ${name}`)
    },
  }
  const root = await tempRoot()
  const { deps } = await testDeps(root, { workbench })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['overview.accounts']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(payload.status, 'ready')
  const toolNames = calls.map(call => call.name)
  assert.ok(toolNames.includes('workbench_xhs_accounts_overview'), 'accounts_overview 已调用')
  assert.ok(toolNames.includes('workbench_xhs_account_overview'), 'account_overview 已调用')
  assert.ok(overlapped, '两跳并发（第一跳完成前第二跳已进入）')
  const listArgs = calls.find(call => call.name === 'workbench_xhs_accounts_overview')?.args ?? {}
  assert.deepEqual(listArgs.accountIds, ['acc-1'], '单账号模式 accountIds 单元素')
  const detail = payload.accountDetail as Record<string, unknown>
  assert.ok(detail !== null && typeof detail === 'object', '单账号模式合并 accountDetail')
  const fansTrend = detail.fans_trend as Record<string, unknown>
  const daily = fansTrend.daily as Array<Record<string, unknown>>
  assert.equal(daily[0]?.fans_count, 100, '逐日粉丝序列随 accountDetail 透传')
  // 1201 单 C3：metrics.daily 随 metrics 整体透传；audience 快照与 audience_snapshot 可用性并入。
  const metrics = detail.metrics as Record<string, unknown>
  assert.deepEqual((metrics.daily as Array<Record<string, unknown>>)[0], { day: '2026-11-28', view_count: 5 }, '下钻逐日指标行随 metrics 透传')
  const audience = detail.audience as Record<string, unknown>
  assert.ok(audience !== null && typeof audience === 'object', '观众快照随 accountDetail 透传')
  assert.equal((audience.seven as Record<string, unknown>).windowBeginDay, '2026-11-23', 'seven 快照窗口日期透传')
  assert.equal((audience as Record<string, unknown>).thirty, null, 'thirty 快照缺失保持 null 不造块')
  assert.deepEqual((audience.seven as Record<string, unknown>).viewPeriods, [{ startHour: 2, endHour: 3, viewCount: 335 }], '观看时段小时档随快照整体透传')
  assert.deepEqual(
    (payload.summary as Record<string, unknown>).viewDaily,
    [{ day: '2026-11-29', view_count: 150 }],
    '合计观看逐日序列随 summary 整体透传（顶部趋势图数据源）',
  )
  assert.equal((payload.availability as Record<string, unknown>).audience_snapshot, 'ok', '下钻 audience_snapshot 并入顶层 availability')
  // custom 窗口：fromDay/toDay 透传到两跳；非 custom 不携带日期。
  await handlers['overview.accounts']!({ accountId: 'acc-1', window: 'custom', fromDay: '2026-11-01', toDay: '2026-11-15' }) as Record<string, unknown>
  for (const call of calls.slice(-2)) {
    assert.equal(call.args.window, 'custom')
    assert.equal(call.args.fromDay, '2026-11-01')
    assert.equal(call.args.toDay, '2026-11-15')
  }
  const nonCustom = await handlers['overview.accounts']!({ fromDay: '2026-11-01', toDay: '2026-11-15' }) as Record<string, unknown>
  const nonCustomArgs = calls.at(-1)?.args ?? {}
  assert.equal(nonCustom.status, 'ready')
  assert.equal(nonCustomArgs.fromDay, undefined, '非 custom 窗口不透传日期')
  assert.equal('audience_snapshot' in (nonCustom.availability as Record<string, unknown>), false, '多账号模式不注入 audience_snapshot')
  await rm(root, { recursive: true, force: true })
})

test('overview.accounts：custom 窗口缺任一日期投影 INVALID_TIME_WINDOW；两跳任一失败按信封收敛', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const workbench = {
    async callTool(_caller: unknown, _domain: unknown, name: string, args: unknown) {
      calls.push({ name, args: args as Record<string, unknown> })
      if (name === 'workbench_xhs_account_overview') {
        // 单账号第二跳抛稳定码：整体收敛该 reason，不返回残缺合并结果。
        throw Object.assign(new Error('x-account'), { name: 'WorkbenchMcpError', payload: { error: { code: 'ACCOUNT_NOT_FOUND' } } })
      }
      if (name === 'workbench_xhs_fans_profile_get') {
        return { structuredContent: { error: { code: 'INVALID_TIME_WINDOW' } }, content: null }
      }
      return { structuredContent: { summary: { accountCount: 1 }, accounts: [] }, content: null }
    },
  }
  const root = await tempRoot()
  const { deps } = await testDeps(root, { workbench })
  const handlers = buildRouteHandlers(deps)
  const missingDay = await handlers['overview.accounts']!({ window: 'custom', fromDay: '2026-11-01' }) as Record<string, unknown>
  assert.equal(missingDay.status, 'error')
  assert.equal(missingDay.reason, 'INVALID_TIME_WINDOW')
  const detailFailed = await handlers['overview.accounts']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(detailFailed.status, 'error')
  assert.equal(detailFailed.reason, 'ACCOUNT_NOT_FOUND', '下钻第二跳失败整个 action 报错')
  const envelopeFailed = await handlers['fans.profile.get']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(envelopeFailed.status, 'error')
  assert.equal(envelopeFailed.reason, 'INVALID_TIME_WINDOW', '服务端错误信封码直达 reason 槽')
  await rm(root, { recursive: true, force: true })
})

test('fans.profile.get：accountId 前置校验与 structuredContent 原样透传 data', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const workbench = {
    async callTool(_caller: unknown, _domain: unknown, name: string, args: unknown) {
      calls.push({ name, args: args as Record<string, unknown> })
      return {
        structuredContent: {
          account_id: 'acc-1',
          fans_profile: { day: '2026-11-29', gender: [{ title: '女', value: 6 }], age: null, city: null, interest: null, captured_at: '2026-11-29T10:00:00.000Z' },
          availability: 'ok',
        },
        content: null,
      }
    },
  }
  const root = await tempRoot()
  const { deps } = await testDeps(root, { workbench })
  const handlers = buildRouteHandlers(deps)
  const noAccount = await handlers['fans.profile.get']!({}) as Record<string, unknown>
  assert.equal(noAccount.status, 'error')
  assert.equal(noAccount.reason, 'account_id_required')
  const ok = await handlers['fans.profile.get']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.deepEqual(calls.at(-1), { name: 'workbench_xhs_fans_profile_get', args: { accountId: 'acc-1' } })
  assert.equal(ok.status, 'ready')
  const data = ok.data as Record<string, unknown>
  const profile = data.fans_profile as Record<string, unknown>
  assert.equal(profile.day, '2026-11-29', 'data 信封保持服务端字段原样')
  assert.equal(data.availability, 'ok')
  await rm(root, { recursive: true, force: true })
})

// --- AI 报表三 action（xhs-report-client 附录 B T5–T8）---

test('报表 action schema：未知字段/越界/非法日期/缺必填拒绝，幂等键模板不匹配拒绝（T5–T7）', () => {
  // report.list：未知字段拒绝；limit 越界拒绝；periodStart 非真实日历日期拒绝。
  assert.throws(() => validateActionArgs('report.list', { reportType: 'daily', hijacked: 'x' }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  assert.throws(() => validateActionArgs('report.list', { limit: 0 }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  assert.throws(() => validateActionArgs('report.list', { limit: 101 }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  assert.throws(() => validateActionArgs('report.list', { periodStart: '2026-02-30' }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  // report.list 封闭枚举：枚举外 reportType/status 本地拒绝（XHS_ROUTE_INVALID_REQUEST，
  // 与抖音同名 action 同款）；trim 归一后命中仍放行；既有 action 无 enums，行为不变。
  assert.throws(() => validateActionArgs('report.list', { reportType: 'whatever' }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  assert.throws(() => validateActionArgs('report.list', { status: 'archived' }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  const enumTrimmed = validateActionArgs('report.list', { reportType: '  daily  ' })
  assert.equal(enumTrimmed.reportType, 'daily')
  // 合法形态：integer 接受十进制字符串、date 归一 trim。
  const listArgs = validateActionArgs('report.list', { reportType: 'daily', periodStart: ' 2026-11-24 ', limit: '20', cursor: 'c1', allVersions: true })
  assert.equal(listArgs.limit, 20)
  assert.equal(listArgs.periodStart, '2026-11-24')
  // report.get：缺 reportId 拒绝（required；空串同样按缺失）。
  assert.throws(() => validateActionArgs('report.get', {}), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  assert.throws(() => validateActionArgs('report.get', { reportId: '   ' }), (error: unknown) =>
    error instanceof XhsError && error.code === 'XHS_ROUTE_INVALID_REQUEST')
  // report.regenerate：幂等键模板——段前缀或绑定 reportId 不匹配 → INVALID_IDEMPOTENCY_KEY。
  assert.throws(() => validateActionArgs('report.regenerate', { reportId: 'r1', idempotencyKey: `wx:report_regenerate:r1:${'a'.repeat(32)}` }), (error: unknown) =>
    error instanceof XhsError && error.code === 'INVALID_IDEMPOTENCY_KEY')
  assert.throws(() => validateActionArgs('report.regenerate', { reportId: 'r1', idempotencyKey: `xhs:report_regenerate:r2:${'a'.repeat(32)}` }), (error: unknown) =>
    error instanceof XhsError && error.code === 'INVALID_IDEMPOTENCY_KEY')
  assert.throws(() => validateActionArgs('report.regenerate', { reportId: 'r1', idempotencyKey: `xhs:report_regenerate:r1:not-hex` }), (error: unknown) =>
    error instanceof XhsError && error.code === 'INVALID_IDEMPOTENCY_KEY')
  // 匹配则放行（32 hex 与 UUID 两种后缀都合法）。
  const ok = validateActionArgs('report.regenerate', { reportId: 'r1', idempotencyKey: `xhs:report_regenerate:r1:${'a'.repeat(32)}` })
  assert.equal(ok.reportId, 'r1')
  const okUuid = validateActionArgs('report.regenerate', { reportId: 'r1', idempotencyKey: 'xhs:report_regenerate:r1:0b9e6c1a-2b3c-4d5e-8f90-1a2b3c4d5e6f' })
  assert.equal(okUuid.idempotencyKey, 'xhs:report_regenerate:r1:0b9e6c1a-2b3c-4d5e-8f90-1a2b3c4d5e6f')
})

test('report.list 枚举外值本地拒绝且零远端调用，合法值透传（P1-1）', async () => {
  // 路由分发层：validate 在业务 handler 之前执行，枚举外 reportType/status 400
  // 且 handler 未执行（report.list 的 handler 是远端调用的唯一入口 → 零远端调用）。
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  let handlerCalls = 0
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', {
    'report.list': async args => {
      handlerCalls += 1
      return { status: 'ready', echoed: args }
    },
  })
  await handler(fakeReq({ action: 'report.list', reportType: 'whatever' }), fakeRes(responded))
  assert.equal(responded[0]?.status, 400)
  assert.equal(responded[0]?.payload.reason, 'XHS_ROUTE_INVALID_REQUEST')
  assert.equal(handlerCalls, 0, '枚举外值在本地校验拒绝，业务 handler（远端入口）未执行')
  await handler(fakeReq({ action: 'report.list', status: 'archived' }), fakeRes(responded))
  assert.equal(responded[1]?.status, 400)
  assert.equal(handlerCalls, 0)
  // 合法值：handler 正常执行，args 归一后透传。
  await handler(fakeReq({ action: 'report.list', reportType: 'daily', status: ' succeeded ', limit: 20 }), fakeRes(responded))
  assert.equal(responded[2]?.status, 200)
  assert.equal(handlerCalls, 1)
  assert.deepEqual(responded[2]?.payload.echoed, { reportType: 'daily', status: 'succeeded', limit: 20 })
})

test('报表三透传：report.list 六字段白名单透传并携带请求级 signal；get/regenerate 透传对应字段（T5/T7）', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown>; signal: AbortSignal | null }> = []
  const workbench = {
    async callTool(_caller: unknown, _domain: unknown, name: string, args: unknown, signal?: AbortSignal) {
      calls.push({ name, args: args as Record<string, unknown>, signal: signal ?? null })
      return { structuredContent: { items: [], nextCursor: null }, content: null }
    },
  }
  const root = await tempRoot()
  const { deps } = await testDeps(root, { workbench })
  const handlers = buildRouteHandlers(deps)
  const controller = new AbortController()
  const list = await handlers['report.list']!({ reportType: 'daily', periodStart: '2026-11-24', status: 'succeeded', limit: 20, cursor: 'c1', allVersions: true, hijacked: 'drop-me' }, controller.signal) as Record<string, unknown>
  assert.equal(list.status, 'ready')
  const listCall = calls[0]
  assert.equal(listCall?.name, 'workbench_xhs_report_list')
  // 六字段白名单透传；handler 未列出的字段丢弃（与 schema 白名单双保险）。
  assert.deepEqual(listCall?.args, { reportType: 'daily', periodStart: '2026-11-24', status: 'succeeded', limit: 20, cursor: 'c1', allVersions: true })
  // 请求级 signal 形参经 handler 原样透传到 Workbench 调用（kit 分发当前不产
  // signal，形参预留与 works.* 同款；直调以锁定 handler 层的透传面）。
  assert.equal(listCall?.signal, controller.signal, 'report.list 的 signal 形参透传到 Workbench 调用')
  await handlers['report.get']!({ reportId: 'r9' }) as Record<string, unknown>
  assert.deepEqual(calls[1]?.args, { reportId: 'r9' })
  assert.equal(calls[1]?.name, 'workbench_xhs_report_get')
  await handlers['report.regenerate']!({ reportId: 'r9', idempotencyKey: 'xhs:report_regenerate:r9:abc' }) as Record<string, unknown>
  assert.deepEqual(calls[2]?.args, { reportId: 'r9', idempotencyKey: 'xhs:report_regenerate:r9:abc' })
  assert.equal(calls[2]?.name, 'workbench_xhs_report_regenerate')
  await rm(root, { recursive: true, force: true })
})

test('报表 13 码经信封与抛错两路原样投影；契约外码兜底域码；STABLE 与报表码分段交集恰为 13 码（T8）', async () => {
  // STABLE 与 SERVER_REPORT 分段的交集断言（照第 3 单三码交集用例写法）：
  // 13 码显式进 STABLE，且不缺不多。
  const intersection = SERVER_REPORT_ERROR_CODES.filter(code => (STABLE_ERROR_CODES as readonly string[]).includes(code))
  assert.deepEqual([...intersection].sort(), [...SERVER_REPORT_ERROR_CODES].sort())
  for (const code of SERVER_REPORT_ERROR_CODES) {
    // 信封路：structuredContent.error.code 原样投影。
    const envelopeRoot = await tempRoot()
    const envelope = { async callTool() { return { structuredContent: { error: { code } }, content: null } } }
    const envelopeDeps = await testDeps(envelopeRoot, { workbench: envelope })
    const envelopeHandlers = buildRouteHandlers(envelopeDeps.deps)
    const envelopePayload = await envelopeHandlers['report.get']!({ reportId: 'r1' }) as Record<string, unknown>
    assert.equal(envelopePayload.status, 'error')
    assert.equal(envelopePayload.reason, code, `信封路 ${code}`)
    await rm(envelopeRoot, { recursive: true, force: true })
    // 抛错路：Workbench 业务失败携带 payload.error.code，safeCode 原样投影。
    const thrownRoot = await tempRoot()
    const failure = Object.assign(new Error(`x-${code}`), { payload: { error: { code } } })
    const thrown = { async callTool() { throw failure } }
    const thrownDeps = await testDeps(thrownRoot, { workbench: thrown })
    const thrownHandlers = buildRouteHandlers(thrownDeps.deps)
    const thrownPayload = await thrownHandlers['report.regenerate']!({ reportId: 'r1', idempotencyKey: 'k' }) as Record<string, unknown>
    assert.equal(thrownPayload.status, 'error')
    assert.equal(thrownPayload.reason, code, `抛错路 ${code}`)
    await rm(thrownRoot, { recursive: true, force: true })
  }
  // 契约外码：信封与抛错两路都收敛域兜底码，不透传未知码。
  const fallbackRoot = await tempRoot()
  const fallbackEnvelope = { async callTool() { return { structuredContent: { error: { code: 'XHS_REPORT_MYSTERY' } }, content: null } } }
  const fallbackDeps = await testDeps(fallbackRoot, { workbench: fallbackEnvelope })
  const fallbackHandlers = buildRouteHandlers(fallbackDeps.deps)
  const fallbackPayload = await fallbackHandlers['report.list']!({}) as Record<string, unknown>
  assert.equal(fallbackPayload.reason, 'xhs_operation_request_failed')
  assert.equal(safeCode(Object.assign(new Error('x'), { payload: { error: { code: 'XHS_REPORT_MYSTERY' } } })), 'xhs_operation_request_failed')
  await rm(fallbackRoot, { recursive: true, force: true })
})
