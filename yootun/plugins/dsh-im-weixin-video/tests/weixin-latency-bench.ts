/**
 * 微信视频离线回复时延基准（独立可复跑命令；实施单 §3.11、验收单 §4.1–4.3）：
 * 九个场景驱动覆盖十个观测桶，走真实业务入口 → 真实存储域 → 真实 IM 宿主发送
 * 瀑布 → 真实微信适配器发送门 → 进程内假平台网络出口。每桶预热 10（独立夹具
 * 单列，不进正式分布）、正式 100；汇总驱动一次编排同时产出正文与确认行两个
 * 样本，分别计入各自的桶。双指标 `im_send - ready`（应用调度）与
 * `api_start - ready`（API 发起）按升序第 `ceil(0.95 × n)` 个样本取 P95（从
 * 1 起算），同时报 P50、最大值、样本数、未发起数、失败数与回执构成；漏点、
 * 意外错误与重试样本一律保留计数，不剔除。每个样本驱动前后核对假平台
 * sendmessage 增量恰为该驱动的预期条数，被测分件之外的前置或额外发送立即
 * 失败。计时全部走真实单调钟。
 *
 * 三个 250 ms 负对照验证基准能检出退化（未检出则本次结论无效）：其一包装真实
 * 账本实例的 `publishTextPart` 入口（调用方已预取 `readyAtMs`），在原方法前
 * 注入固定延迟——注入点在业务就绪之后、`im.send` 的 markSend 读数之前，整组
 * 十桶两项指标都应报超标；其二只在发送门为同用户串行链制造同量排队（前一条
 * 真实在途任务占住队列），发起变慢而调度正常，门控等待分布定位排队；其三在
 * `im.send` 入口注入（`markSend` 之后），只应使发起指标超标——它只影响 API
 * 面，不能替代前两个对照。
 *
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video bench:latency`。样本规模可
 * 用 `WEIXIN_VIDEO_BENCH_WARMUP` / `WEIXIN_VIDEO_BENCH_FORMAL` /
 * `WEIXIN_VIDEO_BENCH_NEGATIVE` 覆盖；`WEIXIN_VIDEO_BENCH_ONLY` 按观测桶名挑
 * 选主基准场景（逗号分隔，负对照不受影响）。正式数低于 100、预热低于 10、按
 * 桶过滤或未覆盖全量驱动的运行按冒烟口径报告，不构成正式达标结论。脱敏原始
 * 样本（匿名关联号与毫秒时点，无正文、无身份、无媒体）落盘独立临时文件避免
 * 同名覆盖，可用 `WEIXIN_VIDEO_BENCH_OUT` 指定。
 * @module
 */
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { LatencyScenes, type LatencyDistribution, type LatencyScene } from '../src/timing.ts'
import {
  bootLatencyBench,
  runCancelScene,
  runCandidatesScene,
  runFileReceiptScene,
  runGeneratingNoticeScene,
  runMissingScene,
  runProgressScene,
  runRejectionScene,
  runSummaryScene,
  runTerminalScene,
  type LatencyBench,
  type LatencyBenchOptions,
  type SceneOptions,
} from './support/latency-harness.ts'

/** 无阻塞固定回复的分场景预算（实施单 §3.11）；两种调度指标同值。 */
const SCHEDULE_BUDGET_MS = 200

/** 负对照注入的时延量（验收单 §4.2 P02 口径）。 */
const INJECTED_DELAY_MS = 250

/** 正式口径的每桶正式样本数下限；低于它的运行按冒烟口径报告。 */
const FORMAL_FLOOR = 100

/** 每桶预热样本数。 */
const WARMUP = countOf(process.env.WEIXIN_VIDEO_BENCH_WARMUP, 10)
/** 每桶正式样本数。 */
const FORMAL = countOf(process.env.WEIXIN_VIDEO_BENCH_FORMAL, FORMAL_FLOOR)
/** 负对照每桶正式样本数。 */
const NEGATIVE_FORMAL = countOf(process.env.WEIXIN_VIDEO_BENCH_NEGATIVE, 20)
/** 负对照每桶预热样本数。 */
const NEGATIVE_WARMUP = Math.max(2, Math.round(NEGATIVE_FORMAL / 10))

/** 解析一个规模环境变量；缺席或非正数回落缺省，避免 NaN 让整组静默空跑。 */
function countOf(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

/** 一个分布的紧凑投影。 */
type DistributionRow = { p50: number; p95: number; max: number } | undefined

/** 一个观测桶的正式样本分布行（验收单 §4.3 记录表的一行）。 */
interface SceneRow {
  /** 观测桶名。 */
  readonly scene: string
  /** 正式分段样本数。 */
  readonly samples: number
  /** 未发起样本数。 */
  readonly uninitiated: number
  /** 缺发起时点样本数。 */
  readonly missingApiStart: number
  /** 应用调度 `im_send - ready` 分布。 */
  readonly scheduled: DistributionRow
  /** API 发起 `api_start - ready` 分布。 */
  readonly apiInitiation: DistributionRow
  /** 门控等待 `gate_admit - gate_enter` 分布。 */
  readonly gateWait: DistributionRow
  /** 平台回执 `receipt - api_start` 分布。 */
  readonly receipt: DistributionRow
  /** 回执状态构成。 */
  readonly receiptStatuses: Record<string, number>
}

/**
 * 一个场景驱动与其观测桶：多数驱动一次产出一个桶的样本；汇总驱动一次编排
 * 同时产出正文与确认行两个样本（一次发送双件分别采样，验收单 §4.2 P01）。
 * `expectedSends` 是一次完整驱动在假平台上应有的 sendmessage 条数——受理类
 * 驱动先发布受理通知再发布被测分件，通知一并计入预期；被测分件之外出现前置
 * 或额外发送即判失败（无阻塞主基准结构上不允许意外发送）。
 */
interface SceneGroup {
  /** 本驱动产出样本的观测桶。 */
  readonly scenes: readonly LatencyScene[]
  /** 一次完整驱动的预期 sendmessage 条数。 */
  readonly expectedSends: number
  /** 真实业务入口的驱动；`options` 供同用户注入窗等场景参数透传。 */
  readonly run: (bench: LatencyBench, local: number, options?: SceneOptions) => Promise<unknown>
}

/** 九个驱动覆盖十个观测桶；桶顺序与验收单 §4.2 P01 的十类一致。 */
const GROUPS: readonly SceneGroup[] = [
  { scenes: [LatencyScenes.missingList], expectedSends: 1, run: (bench, local, options) => runMissingScene(bench, local, options) },
  { scenes: [LatencyScenes.candidateList], expectedSends: 1, run: (bench, local) => runCandidatesScene(bench, local) },
  { scenes: [LatencyScenes.summaryBody, LatencyScenes.summaryConfirm], expectedSends: 2, run: (bench, local) => runSummaryScene(bench, local) },
  { scenes: [LatencyScenes.generatingNotice], expectedSends: 1, run: (bench, local) => runGeneratingNoticeScene(bench, local) },
  { scenes: [LatencyScenes.rejection], expectedSends: 1, run: (bench, local) => runRejectionScene(bench, local) },
  // 取消场景先按真实批量入口整理一张图（批量后置发布缺口清单），再按 direct
  // 重置发布取消说明：前置的缺口清单是该驱动真实业务链的一部分，计入预期。
  { scenes: [LatencyScenes.cancel], expectedSends: 2, run: (bench, local) => runCancelScene(bench, local) },
  { scenes: [LatencyScenes.progress], expectedSends: 2, run: (bench, local, options) => runProgressScene(bench, local, options) },
  { scenes: [LatencyScenes.terminalText], expectedSends: 2, run: (bench, local) => runTerminalScene(bench, local) },
  { scenes: [LatencyScenes.fileReceipt], expectedSends: 3, run: (bench, local) => runFileReceiptScene(bench, local) },
]

/** 由聚合器基准视图构造报告行；分布单一事实来源是聚合器（观测缝合并后）。 */
function sceneRowOf(scene: string, bench: LatencyBench): SceneRow {
  const view = bench.aggregator.benchmarkOf(scene)
  return {
    scene,
    samples: view.samples,
    uninitiated: view.uninitiated,
    missingApiStart: view.missingApiStart,
    scheduled: compactOf(view.scheduled),
    apiInitiation: compactOf(view.apiInitiation),
    gateWait: compactOf(view.gateWait),
    receipt: compactOf(view.receipt),
    receiptStatuses: Object.fromEntries([...view.receiptStatuses.entries()]),
  }
}

/** 投影一个分布。 */
function compactOf(distribution: LatencyDistribution | undefined): DistributionRow {
  return distribution === undefined ? undefined : { p50: distribution.p50, p95: distribution.p95, max: distribution.max }
}

// ---------------------------------------------------------------------------------------------------------------
// 报告

/** 打印一个观测桶行。 */
function printRow(prefix: string, row: SceneRow): void {
  const fmt = (d: DistributionRow): string =>
    d === undefined ? '无样本' : `p50=${d.p50.toFixed(1)} p95=${d.p95.toFixed(1)} max=${d.max.toFixed(1)}`
  const statuses = Object.entries(row.receiptStatuses).map(([status, count]) => `${status}=${count}`).join(',') || '无'
  console.error(`${prefix}${row.scene}: n=${row.samples} 未发起=${row.uninitiated} 缺发起=${row.missingApiStart}`)
  console.error(`${prefix}  调度 ${fmt(row.scheduled)} | 发起 ${fmt(row.apiInitiation)}`)
  console.error(`${prefix}  门控 ${fmt(row.gateWait)} | 回执 ${fmt(row.receipt)} | 回执构成 ${statuses}`)
}

/** 脱敏样本落盘路径：独立临时文件名避免同名覆盖，可用环境变量指定。 */
const SAMPLES_OUT = process.env.WEIXIN_VIDEO_BENCH_OUT ?? join(tmpdir(), `weixin-latency-bench-samples-${Date.now()}-${process.pid}.json`)

/** 把脱敏结论与分布落盘，供复验（原始分段时点不含正文与身份）。 */
async function dumpSamples(payload: unknown): Promise<void> {
  await writeFile(SAMPLES_OUT, `${JSON.stringify(payload, null, 2)}\n`)
  console.error(`[基准] 脱敏样本已落盘 ${SAMPLES_OUT}`)
}

// ---------------------------------------------------------------------------------------------------------------
// 主基准与负对照

/**
 * 跑一个驱动样本并核对前置发送污染：驱动前后假平台的 sendmessage 增量必须恰
 * 为该驱动的预期条数；被测分件之外出现任何前置或额外发送立即失败。
 * @param bench - 本轮夹具。
 * @param group - 场景驱动。
 * @param local - 样本本地序号。
 * @param sceneOptions - 场景参数（如同用户注入窗的用户覆盖）。
 * @returns nothing。
 */
async function runSample(bench: LatencyBench, group: SceneGroup, local: number, sceneOptions?: SceneOptions): Promise<void> {
  const before = bench.platform.sends.length
  await group.run(bench, local, sceneOptions)
  const added = bench.platform.sends.length - before
  assert.equal(added, group.expectedSends,
    `[发送污染] ${group.scenes.join('/')}#${local} 预期 ${group.expectedSends} 条 sendmessage，实际 ${added} 条：被测分件之外出现了前置或额外发送`)
}

/**
 * 跑完一个驱动的预热与正式轮，返回各观测桶的正式行。预热与正式各用独立夹具
 * （预热单列，不进正式分布），统计桶互不串样；预热轮驱动失败直接判失败；正式
 * 轮驱动失败先保留计数跑完本轮、收尾时按失败整组判负——即使部分样本已在册，
 * 该组也不得按通过收场；发送污染断言不受失败捕获吞没，立即失败。每个夹具在
 * 清理（dispose，含编排收场）完成后核对告警为空：清理期间产生的告警同样算数。
 */
async function runScene(group: SceneGroup, warmup: number, formal: number, fixtureOptions: LatencyBenchOptions = {}, sceneOptions?: SceneOptions): Promise<SceneRow[]> {
  const label = group.scenes.join('/')
  if (warmup > 0) {
    const warmBench = await bootLatencyBench(fixtureOptions)
    try {
      for (let i = 0; i < warmup; i += 1) await runSample(warmBench, group, i, sceneOptions)
    } finally {
      await warmBench.dispose()
      assert.deepEqual(warmBench.warnings, [], `[预热] ${label} 夹具告警（含清理期间）`)
    }
  }
  const bench = await bootLatencyBench(fixtureOptions)
  const failed: string[] = []
  let rows: SceneRow[]
  try {
    for (let i = 0; i < formal; i += 1) {
      try {
        await runSample(bench, group, 1000 + i, sceneOptions)
      } catch (error) {
        // 正式轮的驱动失败先保留计数：本轮跑完后按失败整组判负，错误原文只留类别。
        if (error instanceof assert.AssertionError) throw error
        failed.push(`${label}#${i}:${error instanceof Error ? error.name : 'UnknownError'}`)
      }
    }
    rows = group.scenes.map(scene => sceneRowOf(scene, bench))
  } finally {
    await bench.dispose()
    assert.deepEqual(bench.warnings, [], `[正式] ${label} 夹具告警（含清理期间）`)
  }
  if (failed.length > 0) {
    throw new Error(`[正式] ${label} 驱动失败 ${failed.length}/${formal}（有失败即整组判负）：${failed.slice(0, 10).join('; ')}${failed.length > 10 ? ` …共 ${failed.length}` : ''}`)
  }
  return rows
}

/** 按驱动逐个跑预热与正式（每驱动独立夹具），行按驱动顺序拼接。 */
async function runRounds(groups: readonly SceneGroup[], warmup: number, formal: number, fixtureOptions: LatencyBenchOptions = {}, sceneOptions?: SceneOptions): Promise<SceneRow[]> {
  const rows: SceneRow[] = []
  for (const group of groups) rows.push(...await runScene(group, warmup, formal, fixtureOptions, sceneOptions))
  return rows
}

/** 断言无阻塞基准达标：样本齐全、零漏点、双 P95 在预算内、回执全部确认。 */
function assertUnblocked(rows: readonly SceneRow[], expected: number, label: string): void {
  for (const row of rows) {
    assert.equal(row.samples, expected, `[${label}] ${row.scene} 正式样本数`)
    assert.equal(row.uninitiated, 0, `[${label}] ${row.scene} 未发起样本`)
    assert.equal(row.missingApiStart, 0, `[${label}] ${row.scene} 缺发起时点样本`)
    assert.ok(row.scheduled !== undefined, `[${label}] ${row.scene} 没有调度样本`)
    assert.ok(row.scheduled.p95 <= SCHEDULE_BUDGET_MS, `[${label}] ${row.scene} 应用调度 P95 超预算：${row.scheduled.p95.toFixed(1)}ms > ${SCHEDULE_BUDGET_MS}ms`)
    assert.ok(row.apiInitiation !== undefined, `[${label}] ${row.scene} 没有 API 发起样本`)
    assert.ok(row.apiInitiation.p95 <= SCHEDULE_BUDGET_MS, `[${label}] ${row.scene} API 发起 P95 超预算：${row.apiInitiation.p95.toFixed(1)}ms > ${SCHEDULE_BUDGET_MS}ms`)
    const confirmed = row.receiptStatuses['confirmed'] ?? 0
    const others = Object.entries(row.receiptStatuses).filter(([status]) => status !== 'confirmed')
    assert.equal(confirmed, expected, `[${label}] ${row.scene} 确认回执数`)
    assert.deepEqual(others, [], `[${label}] ${row.scene} 无阻塞组出现非确认回执`)
    if (row.gateWait !== undefined) {
      assert.ok(row.gateWait.max < SCHEDULE_BUDGET_MS, `[${label}] ${row.scene} 无阻塞组出现门控等待：max=${row.gateWait.max.toFixed(1)}ms`)
    }
  }
}

/** 主基准选中的驱动；`WEIXIN_VIDEO_BENCH_ONLY` 按观测桶名过滤（逗号分隔）。 */
function selectedGroups(): readonly SceneGroup[] {
  const only = process.env.WEIXIN_VIDEO_BENCH_ONLY
  if (only === undefined || only.trim() === '') return GROUPS
  const wanted = new Set(only.split(',').map(name => name.trim()).filter(name => name !== ''))
  const groups = GROUPS.filter(group => group.scenes.some(scene => wanted.has(scene)))
  if (groups.length === 0) throw new Error(`WEIXIN_VIDEO_BENCH_ONLY 未命中任何观测桶：${only}`)
  return groups
}

/**
 * 负对照一（分段入口注入，验收单 §4.2 P02 第一组）：包装真实账本实例的
 * `publishTextPart` 入口，在原方法前注入 250 ms。调用方在业务事实确定时刻
 * 预取 `readyAtMs` 后才进入该入口，注入点在业务就绪之后、`im.send` 的
 * `markSend` 读数之前——整组十桶的两项指标都应报超标。包装只挂在本夹具实例
 * 上（局部、可逆，释放时还原原方法），不改类原型、不造假时钟。
 */
async function negativeControlOne(): Promise<SceneRow[]> {
  const rows = await runRounds(GROUPS, NEGATIVE_WARMUP, NEGATIVE_FORMAL, { publishDelayMs: INJECTED_DELAY_MS })
  for (const row of rows) {
    assert.equal(row.samples, NEGATIVE_FORMAL, `[负对照一] ${row.scene} 正式样本数`)
    assert.equal(row.uninitiated, 0, `[负对照一] ${row.scene} 未发起样本`)
    assert.equal(row.missingApiStart, 0, `[负对照一] ${row.scene} 缺发起时点样本`)
    assert.ok(row.scheduled !== undefined && row.scheduled.p95 >= SCHEDULE_BUDGET_MS,
      `[负对照一] ${row.scene} 调度指标未报超标：${row.scheduled?.p95.toFixed(1)}ms`)
    assert.ok(row.apiInitiation !== undefined && row.apiInitiation.p95 >= SCHEDULE_BUDGET_MS,
      `[负对照一] ${row.scene} 发起指标未报超标：${row.apiInitiation?.p95.toFixed(1)}ms`)
  }
  return rows
}

/**
 * 负对照二（仅发送门排队，验收单 §4.2 P02 第二组）：缺口场景走真实业务入口
 * （批量整理不发送，缺口清单是该样本唯一发送），同用户串行链上前一条真实
 * 在途任务占住发送门 250 ms，被测清单在其后排队。发起应超标而调度正常，
 * 门控等待分布（`gate_admit - gate_enter`）定位排队。预热与正式各用独立夹具。
 */
async function negativeControlTwo(): Promise<SceneRow> {
  const group = GROUPS.find(candidate => candidate.scenes.includes(LatencyScenes.missingList))
  assert.ok(group !== undefined, '缺口场景驱动缺失')
  if (NEGATIVE_WARMUP > 0) {
    const warmBench = await bootLatencyBench()
    try {
      for (let i = 0; i < NEGATIVE_WARMUP; i += 1) await gateBlockedSample(warmBench, group, i)
    } finally {
      await warmBench.dispose()
      assert.deepEqual(warmBench.warnings, [], '[负对照二][预热] 夹具告警（含清理期间）')
    }
  }
  const bench = await bootLatencyBench()
  const failed: string[] = []
  let row: SceneRow
  try {
    for (let i = 0; i < NEGATIVE_FORMAL; i += 1) {
      try {
        await gateBlockedSample(bench, group, 1000 + i)
      } catch (error) {
        // 正式轮的驱动失败先保留计数：本轮跑完后按失败整组判负，错误原文只留类别。
        if (error instanceof assert.AssertionError) throw error
        failed.push(`#${i}:${error instanceof Error ? error.name : 'UnknownError'}`)
      }
    }
    row = sceneRowOf(LatencyScenes.missingList, bench)
  } finally {
    await bench.dispose()
    assert.deepEqual(bench.warnings, [], '[负对照二] 夹具告警（含清理期间）')
  }
  if (failed.length > 0) {
    throw new Error(`[负对照二] 驱动失败 ${failed.length}/${NEGATIVE_FORMAL}（有失败即整组判负）：${failed.slice(0, 10).join('; ')}${failed.length > 10 ? ` …共 ${failed.length}` : ''}`)
  }
  assert.equal(row.samples, NEGATIVE_FORMAL, '[负对照二] 正式样本数')
  assert.equal(row.uninitiated, 0, '[负对照二] 未发起样本')
  assert.ok(row.scheduled !== undefined && row.scheduled.p95 <= SCHEDULE_BUDGET_MS,
    `[负对照二] 调度分段不应含门控等待：${row.scheduled?.p95.toFixed(1)}ms`)
  assert.ok(row.apiInitiation !== undefined && row.apiInitiation.p95 >= SCHEDULE_BUDGET_MS,
    `[负对照二] 发起指标未报超标：${row.apiInitiation?.p95.toFixed(1)}ms`)
  assert.ok(row.gateWait !== undefined && row.gateWait.p95 >= SCHEDULE_BUDGET_MS,
    `[负对照二] 门控等待分布未定位排队：${row.gateWait?.p95.toFixed(1)}ms`)
  return row
}

/** 一个被注入窗挡住的缺口样本：同用户串行链先占 250 ms，批量后置的发布在其后排队。 */
async function gateBlockedSample(bench: LatencyBench, group: SceneGroup, local: number): Promise<void> {
  const victim = `u-gate-${local}`
  const blocker = bench.bot.sendGate.run(`user:${victim}`, () => new Promise<void>(resolve => setTimeout(resolve, INJECTED_DELAY_MS)))
  try {
    await runSample(bench, group, local, { userId: victim })
  } finally {
    await blocker
  }
}

/**
 * 负对照三（发送面注入）：业务就绪之后、发送面开始之前（`markSend` 之后）在
 * `im.send` 入口对整组样本注入 250 ms。发起指标应报超标；调度分段在注入点
 * 之前闭合。该对照只影响 API 面，不能替代负对照一、二；终态与收尾两桶由后台
 * 管线驱动、样本成本高，按受限口径不进本组（报告标注）。
 */
async function negativeControlThree(): Promise<SceneRow[]> {
  const light = GROUPS.filter(group => !group.scenes.includes(LatencyScenes.terminalText) && !group.scenes.includes(LatencyScenes.fileReceipt))
  const small = Math.max(4, Math.round(NEGATIVE_FORMAL / 2))
  const rows = await runRounds(light, Math.max(1, Math.round(NEGATIVE_WARMUP / 2)), small, { sendDelayMs: INJECTED_DELAY_MS })
  for (const row of rows) {
    assert.equal(row.samples, small, `[负对照三] ${row.scene} 正式样本数`)
    assert.equal(row.uninitiated, 0, `[负对照三] ${row.scene} 未发起样本`)
    assert.ok(row.apiInitiation !== undefined && row.apiInitiation.p95 >= SCHEDULE_BUDGET_MS,
      `[负对照三] ${row.scene} 发起指标未报超标：${row.apiInitiation?.p95.toFixed(1)}ms`)
  }
  return rows
}

// ---------------------------------------------------------------------------------------------------------------
// 入口

/** 基准主流程：主基准 + 三个负对照 + 报告落盘；任何一项失败退出码非 0。 */
async function main(): Promise<void> {
  const sceneFilter = process.env.WEIXIN_VIDEO_BENCH_ONLY
  const hasFilter = sceneFilter !== undefined && sceneFilter.trim() !== ''
  const selected = selectedGroups()
  // 正式达标口径要求全量十桶、正式数达下限且预热达每桶 10：按桶过滤、缩样或
  // 缩预热的运行按冒烟口径报告，不构成正式达标结论。
  const formalScale = FORMAL >= FORMAL_FLOOR && WARMUP >= 10 && !hasFilter && selected.length === GROUPS.length
  console.error(`[基准] 每桶预热 ${WARMUP}、正式 ${FORMAL}${formalScale ? '（正式口径）' : '（冒烟口径，不构成正式达标结论）'}；负对照 ${NEGATIVE_FORMAL}/桶 × ${INJECTED_DELAY_MS}ms`)
  if (!formalScale) {
    const reasons = [
      ...(FORMAL < FORMAL_FLOOR ? [`正式 ${FORMAL}/桶 < ${FORMAL_FLOOR}`] : []),
      ...(WARMUP < 10 ? [`预热 ${WARMUP}/桶 < 10`] : []),
      ...(hasFilter ? [`按观测桶过滤：${sceneFilter}`] : []),
      ...(selected.length !== GROUPS.length ? [`仅覆盖 ${selected.length}/${GROUPS.length} 组驱动`] : []),
    ]
    console.error(`[基准] 冒烟口径原因：${reasons.join('；')}`)
  }
  if (hasFilter) console.error(`[基准] 主基准按观测桶过滤：${sceneFilter}（负对照不受影响）`)
  console.error('[基准] 额外模型请求：夹具无模型面，固定回复路径结构上为 0（生产分支不发推理请求）')

  console.error('=== 主基准（无阻塞） ===')
  const rows = await runRounds(selected, WARMUP, FORMAL)
  for (const row of rows) printRow('  ', row)
  assertUnblocked(rows, FORMAL, '主基准')

  console.error(`=== 负对照一（publishTextPart 入口注入 ${INJECTED_DELAY_MS}ms：ready 后、im_send 读数前，整组十桶） ===`)
  const nc1Rows = await negativeControlOne()
  for (const row of nc1Rows) printRow('  ', row)

  console.error(`=== 负对照二（仅发送门排队 ${INJECTED_DELAY_MS}ms） ===`)
  const nc2Row = await negativeControlTwo()
  printRow('  ', nc2Row)

  console.error(`=== 负对照三（发送面注入 ${INJECTED_DELAY_MS}ms：除终态/收尾，发起指标口径） ===`)
  const nc3Rows = await negativeControlThree()
  for (const row of nc3Rows) printRow('  ', row)

  await dumpSamples({
    mode: formalScale ? 'formal' : 'smoke',
    budgetMs: SCHEDULE_BUDGET_MS,
    injectedDelayMs: INJECTED_DELAY_MS,
    warmupPerScene: WARMUP,
    formalPerScene: FORMAL,
    negativeFormalPerScene: NEGATIVE_FORMAL,
    ...(hasFilter ? { sceneFilter } : {}),
    rows,
    negativeControlOne: nc1Rows,
    negativeControlTwo: nc2Row,
    negativeControlThree: nc3Rows,
  })
  if (formalScale) {
    console.error('[基准] 正式口径全部通过：十桶双指标 P95 ≤ 200ms；分段入口注入两项超标，门控排队定位为排队，发送面注入发起超标')
  } else {
    console.error('[基准] 冒烟通过：基准行为验证有效，不构成正式达标结论')
  }
}

main().catch(error => {
  console.error(`[基准] 失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
