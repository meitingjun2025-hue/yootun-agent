/**
 * 采集 run 持久化测试（node --test；临时目录）：读写往返、run_state_corrupt
 * 五种非法结构、recoverInterruptedRuns、removeAccountRuns（实施单附录 B T13）。
 * 运行：`node --test tests/runs.test.ts`。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  RUNS_VERSION, createAttemptId, markRunInterruptedIfRunning, readRuns, recoverInterruptedRuns,
  removeAccountRuns, runsFilePath, updateRun,
} from '../src/runs.ts'
import { XhsError } from '../src/errors.ts'

async function tempRoot(): Promise<string> {
  const root = join(tmpdir(), `xhs-runs-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(root, { recursive: true })
  return root
}

test('createAttemptId：24 位 hex、各不相同', () => {
  const first = createAttemptId()
  assert.match(first, /^[0-9a-f]{24}$/u)
  assert.notEqual(first, createAttemptId())
})

test('updateRun：不存在时以 running 创建；存在时只合并 patch 字段', async () => {
  const root = await tempRoot()
  try {
    const created = await updateRun(root, 'acc-1', 'att-1', {})
    assert.equal(created.status, 'running')
    assert.equal(created.accountId, 'acc-1')
    assert.equal(created.runId, null)
    const startedAt = created.startedAt
    // accountId/attemptId 不可覆盖（patch 类型 Omit 掉两键）；startedAt 保留。
    const merged = await updateRun(root, 'acc-other', 'att-1', { runId: 'run-1', status: 'completed' })
    assert.equal(merged.accountId, 'acc-1')
    assert.equal(merged.attemptId, 'att-1')
    assert.equal(merged.runId, 'run-1')
    assert.equal(merged.status, 'completed')
    assert.equal(merged.startedAt, startedAt)
    const raw = JSON.parse(await readFile(runsFilePath(root), 'utf8')) as { version: number }
    assert.equal(raw.version, RUNS_VERSION)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readRuns：ENOENT 视为空；run_state_corrupt 五种非法结构稳定拒绝（原文件不改写）', async () => {
  const root = await tempRoot()
  try {
    assert.deepEqual(await readRuns(root), {})
    const file = runsFilePath(root)
    const cases: Array<[string, string]> = [
      ['非 JSON', '{not json'],
      ['顶层非对象', '[]'],
      ['version 不符', JSON.stringify({ version: 99, runs: {} })],
      ['runs 非对象', JSON.stringify({ version: RUNS_VERSION, runs: [] })],
      ['记录结构非法', JSON.stringify({ version: RUNS_VERSION, runs: { att: { startedAt: 1, status: 'running', accountId: 2 } } })],
      ['未知 status', JSON.stringify({ version: RUNS_VERSION, runs: { att: { accountId: 'a', startedAt: 't', status: 'weird' } } })],
    ]
    for (const [label, content] of cases) {
      await writeFile(file, content, 'utf8')
      await assert.rejects(() => readRuns(root), (error: unknown) => error instanceof XhsError && error.code === 'XHS_RUN_STATE_CORRUPT', label)
      assert.equal(await readFile(file, 'utf8'), content, `${label}: 原文件保持原样`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('recoverInterruptedRuns：running → interrupted 落盘；终态不动；返回去重账号摘要', async () => {
  const root = await tempRoot()
  try {
    await updateRun(root, 'acc-1', 'att-r1', { status: 'running', runId: 'run-r1' })
    await updateRun(root, 'acc-1', 'att-r2', { status: 'running' })
    await updateRun(root, 'acc-2', 'att-r3', { status: 'running' })
    await updateRun(root, 'acc-2', 'att-done', { status: 'completed', runId: 'run-done' })
    const summary = await recoverInterruptedRuns(root)
    assert.deepEqual(summary, { count: 2, accountIds: ['acc-1', 'acc-2'] })
    const runs = await readRuns(root)
    assert.equal(runs['att-r1']?.status, 'interrupted')
    assert.equal(runs['att-r2']?.status, 'interrupted')
    assert.equal(runs['att-r3']?.status, 'interrupted')
    assert.equal(runs['att-done']?.status, 'completed', '终态记录不动')
    // 二次恢复：无 running → count 0。
    assert.deepEqual(await recoverInterruptedRuns(root), { count: 0, accountIds: [] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('markRunInterruptedIfRunning：仅 running 标 interrupted（队列内原子，终态不覆盖）', async () => {
  const root = await tempRoot()
  try {
    await updateRun(root, 'acc-1', 'att-m1', { status: 'running', runId: 'run-m1' })
    await updateRun(root, 'acc-2', 'att-m2', { status: 'completed' })
    assert.equal(await markRunInterruptedIfRunning(root, 'acc-1'), true)
    const runs = await readRuns(root)
    assert.equal(runs['att-m1']?.status, 'interrupted')
    assert.ok(runs['att-m1']?.finishedAt !== null)
    // 迟到 settle 的真实终态不覆盖：已 interrupted/completed 再标为 false。
    assert.equal(await markRunInterruptedIfRunning(root, 'acc-1'), false)
    assert.equal(await markRunInterruptedIfRunning(root, 'acc-2'), false)
    assert.equal(runs['att-m2']?.status, 'completed')
    // 无记录账号 → false。
    assert.equal(await markRunInterruptedIfRunning(root, 'acc-none'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('removeAccountRuns：按账号清理全部记录；其他账号保留；幂等', async () => {
  const root = await tempRoot()
  try {
    await updateRun(root, 'acc-1', 'att-a', {})
    await updateRun(root, 'acc-1', 'att-b', {})
    await updateRun(root, 'acc-2', 'att-c', {})
    assert.equal(await removeAccountRuns(root, 'acc-1'), 2)
    const runs = await readRuns(root)
    assert.deepEqual(Object.keys(runs), ['att-c'])
    assert.equal(await removeAccountRuns(root, 'acc-1'), 0, '幂等：再删为 0')
    assert.equal(await removeAccountRuns(root, 'acc-none'), 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
