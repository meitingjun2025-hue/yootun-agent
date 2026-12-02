/**
 * 采集缺省 Chrome 启动器回归（vitest 段；jsdom 环境仅作全局宿主，本文件不触
 * DOM）：未注入 chromeFactory 的生产路径必须回落真实 launchChrome（探测接缝与
 * 采集启动两处），绝不走「factory unavailable」死分支。模块 mock 只替换
 * chrome.ts 的 launchChrome 导出（其余导出保持真实实现），使 runCollect 全链
 * 路在「未注入工厂」前提下走通，不启动真实 Chrome。
 * 运行：`pnpm --filter @yootun/dsh-xhs-workbench test`（vitest 段）。
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test, vi } from 'vitest'
import { createProfileLocks } from '@yootun/dsh-workbench-host-kit'
import { createFakeChrome } from './fakes.ts'
import { launchChrome, type ChromeFactory } from '../src/chrome.ts'
import { NOTE_MANAGER_URL, type CollectedAccountData } from '../src/collector.ts'
import { createXhsHostDeps } from '../src/handlers.ts'
import { runCollect, type RunnerDeps } from '../src/runner.ts'
import { readRuns } from '../src/runs.ts'

/** mock 接缝状态（vi.hoisted：factory 内可安全引用）。 */
const seams = vi.hoisted(() => ({
  /** 真实 launchChrome 接缝被采集编排调用的实参记录。 */
  launched: [] as Array<{ headless: boolean; profileDir: string }>,
  /** 测试体注入的 launchChrome 替身实现（缺省未接线即失败，防止静默放行）。 */
  impl: null as null | ((options: { headless: boolean; profileDir: string }) => Promise<{ context: import('../src/session.ts').XhsBrowserContext }>),
}))

// 只对 launchChrome 生效的接缝：其余导出（launchWithTimeout/closeContext/预算常量）原样。
vi.mock('../src/chrome.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/chrome.ts')>()
  const launchSeam: typeof actual.launchChrome = async options => {
    seams.launched.push(options)
    if (seams.impl === null) throw new Error('collect-default-launcher test did not wire a fake launchChrome')
    return await seams.impl(options)
  }
  return { ...actual, launchChrome: launchSeam }
})

beforeEach(() => {
  seams.launched.length = 0
  seams.impl = null
})

async function readyRoot(): Promise<string> {
  const root = join(tmpdir(), `xhs-default-launcher-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  return root
}

/** 标准入库成功应答（run 结算 completed；account_list 等读路径落 default 空应答）。 */
function ingestOkCallTool(): RunnerDeps['callTool'] {
  return async (tool, args) => {
    const runId = typeof args.runId === 'string' ? args.runId : 'run-x'
    switch (tool) {
      case 'workbench_xhs_collect_run_start':
        return { structuredContent: { run: { run_id: 'run-x', status: 'running' } }, content: null }
      case 'workbench_xhs_collect_run_set_list_meta':
        return { structuredContent: { run: { run_id: runId } }, content: null }
      case 'workbench_xhs_collect_ingest_batch':
        return {
          structuredContent: {
            run: { run_id: runId },
            batch: {
              batch_no: args.batchNo,
              status: 'completed',
              succeeded_work_ids: (args.works as Array<{ work_id: string }>).map(work => work.work_id),
              failed_work_ids: [],
            },
          },
          content: null,
        }
      case 'workbench_xhs_collect_ingest_daily':
        return { structuredContent: { run: { run_id: runId }, accountMetricsAccepted: 1, fansDailyAccepted: 1, fansProfileWritten: true }, content: null }
      case 'workbench_xhs_collect_run_finish':
        return { structuredContent: { run: { run_id: runId, status: 'completed' }, settlement: { not_in_list_marked: 0, fan_count: null } }, content: null }
      default:
        return { structuredContent: {}, content: null }
    }
  }
}

/** 固定成果采集接缝（与 runner.test.ts 同一形态）。 */
function collectOf(): NonNullable<RunnerDeps['collectFn']> {
  return async (): Promise<CollectedAccountData> => ({
    works: [{ work_id: 'w1', title: '一', publish_time: '2026-06-15T00:00:00.000Z' }],
    total: 1, pagesDone: 1, truncated: false, outOfRangeCount: 0, missingPublishTimeCount: 0,
    accountMetrics: [{ day: '2026-11-28', imp_count: 1 }],
    fansDaily: [{ day: '2026-11-28', fans_count: 72 }],
    fansSummary: { fanCount: 72, rise: 17, loss: 2 },
    fansProfile: { gender: [{ title: '男性', value: 18, color: null }], age: null, city: null, interest: null },
    audienceSnapshots: [],
  })
}

/** ok 探测接缝（profile 与账号一致，ok 上报走远端对账 skip，不改采集结果）。 */
const okProbe: NonNullable<RunnerDeps['probeFn']> = async () => ({ status: 'ok', reason: null, profile: { accountId: 'acc-1', nickname: '昵称甲', avatar: null } })

/** launchChrome 替身：返回笔记管理页形态的假 context（非登录页，签名函数可见）。 */
function wireFakeLaunch(): void {
  seams.impl = async () => {
    const fake = createFakeChrome()
    fake.state.url = NOTE_MANAGER_URL
    return { context: fake.context }
  }
}

test('createXhsHostDeps：未注入 chromeFactory 时缺省落定 launchChrome，显式注入原样保留', async () => {
  const root = await readyRoot()
  try {
    const base = { root, workbench: { async callTool() { return { structuredContent: {}, content: null } } }, browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }), logger: { warn: () => undefined } }
    const defaulted = createXhsHostDeps(base)
    expect(defaulted.chromeFactory).toBe(launchChrome)
    const injected = createFakeChrome().factory
    const explicit = createXhsHostDeps({ ...base, chromeFactory: injected })
    expect(explicit.chromeFactory).toBe(injected)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runCollect 未注入工厂：探测接缝收到缺省 launchChrome（而非 undefined）', async () => {
  const root = await readyRoot()
  try {
    let received: ChromeFactory | undefined
    const deps: RunnerDeps = {
      callTool: ingestOkCallTool(),
      root,
      locks: createProfileLocks(),
      probeFn: async options => {
        received = options.chromeFactory
        return { status: 'expired', reason: 'login_page_detected', profile: null }
      },
      collectFn: collectOf(),
      logger: { warn: () => undefined },
    }
    const result = await runCollect(deps, { accountId: 'acc-1', root })
    expect(received).toBe(launchChrome)
    expect(result.status).toBe('collect_failed')
    expect(seams.launched).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runCollect 未注入工厂：采集启动走 launchChrome 接缝并全链路 ready（不走死分支）', async () => {
  const root = await readyRoot()
  try {
    wireFakeLaunch()
    const deps: RunnerDeps = {
      callTool: ingestOkCallTool(),
      root,
      locks: createProfileLocks(),
      probeFn: okProbe,
      collectFn: collectOf(),
      logger: { warn: () => undefined },
    }
    const result = await runCollect(deps, { accountId: 'acc-1', root })
    expect(result.status).toBe('ready')
    expect(seams.launched).toEqual([{ headless: true, profileDir: join(root, 'profiles', 'acc-1') }])
    const runs = await readRuns(root)
    const record = Object.values(runs)[0]
    expect(record?.status).toBe('completed')
    expect(record?.error).toBeNull()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
