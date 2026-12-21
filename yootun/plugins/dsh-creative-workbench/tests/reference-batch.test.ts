/**
 * 参考批处理编排的确定性测试（node --test；1221 实施单）：{@linkcode mapBounded}
 * 的冻结下标装配——失败项在 worker 内部被移除（rejectEntry 语义）后其结果仍
 * 按原下标写回（一成功一失败与全失败都不丢计数）；取消（shouldContinue）后
 * 未启动批次的结果保持未定义且 worker 不再被调用；isActive 只决定启动不参与
 * 装配。不依赖任何 React 渲染时序（2026-12-21 复验阻断：错误提示静默丢失且
 * 游标错位的确定性回归）。
 * 运行：`node --test tests/reference-batch.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mapBounded } from '../src/client/references.ts'
import { PREPROCESS_CONCURRENCY } from '../src/client/use-references.ts'

/** 模拟 rejectEntry 语义的 worker：失败即把项从在册集合移除，再返回稳定码。 */
function failingRemovalWorker<T extends { id: string }>(
  registry: Set<string>,
  outcomeOf: (item: T) => 'ready' | string,
): (item: T) => Promise<'ready' | string> {
  return async item => {
    const outcome = outcomeOf(item)
    if (outcome !== 'ready') registry.delete(item.id)
    return outcome
  }
}

test('一成功一失败：失败项被移除后其结果仍按冻结下标写回（计数不丢）', async () => {
  const registry = new Set(['a', 'b'])
  const items = [
    { id: 'a' },
    { id: 'b' },
  ]
  const outcomes = await mapBounded(items, 2, failingRemovalWorker(registry, item => (item.id === 'a' ? 'ready' : 'undecodable')), {
    isActive: item => registry.has(item.id),
  })
  assert.deepEqual(outcomes, ['ready', 'undecodable'], 'the removed failure keeps its frozen index and result')
})

test('全失败：全部结果写回（整批计数完整）', async () => {
  const registry = new Set(['a', 'b', 'c'])
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const outcomes = await mapBounded(items, 2, failingRemovalWorker(registry, () => 'too_large'), {
    isActive: item => registry.has(item.id),
  })
  assert.deepEqual(outcomes, ['too_large', 'too_large', 'too_large'])
})

test('取消（shouldContinue）：后续批不启动、worker 不再被调用、结果保持未定义', async () => {
  const calls: string[] = []
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]
  const outcomes = await mapBounded(
    items,
    2,
    async item => {
      calls.push(item.id)
      return 'ready'
    },
    { shouldContinue: () => calls.length < 2 },
  )
  assert.deepEqual(calls, ['a', 'b'], 'the cancelled batch never starts')
  assert.deepEqual([...outcomes], ['ready', 'ready', undefined, undefined])
})

test('isActive 只决定启动：已移除项不调用 worker，在册项照常处理', async () => {
  const registry = new Set(['b'])
  const items = [{ id: 'a' }, { id: 'b' }]
  const calls: string[] = []
  const outcomes = await mapBounded(
    items,
    2,
    async item => {
      calls.push(item.id)
      return 'ready'
    },
    { isActive: item => registry.has(item.id) },
  )
  assert.deepEqual(calls, ['b'], 'the removed item never starts a worker call')
  assert.deepEqual([...outcomes], [undefined, 'ready'])
})

test('顺序稳定：乱序完成不改变结果下标（多批交互）', async () => {
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }]
  const outcomes = await mapBounded(items, 2, async item => {
    // 反序延迟：后批先完成也不改变装配下标。
    await new Promise(resolve => { setTimeout(resolve, item.id.charCodeAt(0) % 3) })
    return `done-${item.id}`
  })
  assert.deepEqual(outcomes, ['done-a', 'done-b', 'done-c', 'done-d', 'done-e'])
})

test('窗口常量：批处理在途并发为 2（与宿主常量同源声明）', () => {
  assert.equal(PREPROCESS_CONCURRENCY, 2)
})
