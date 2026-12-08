/**
 * 工作流解析测试：默认版本投影保持步骤顺序、默认参数与提示词原文一致。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveWorkflow } from '../src/workflow.ts'
import { carAdVersion, validConfig } from './support/config.ts'

test('resolveWorkflow preserves steps, defaults and prompt verbatim', () => {
  const version = carAdVersion()
  const workflow = resolveWorkflow(validConfig())
  assert.deepEqual(workflow.version, { id: 'car-ad', name: '汽车广告' })
  assert.deepEqual(workflow.steps, [
    { index: 1, key: 'scene', label: '图1', hint: '场景' },
    { index: 2, key: 'front', label: '图2', hint: '车头' },
    { index: 3, key: 'side', label: '图3', hint: '侧面' },
    { index: 4, key: 'cabin', label: '图4', hint: '座舱' },
    { index: 5, key: 'rear', label: '图5', hint: '车尾' },
  ])
  assert.deepEqual(workflow.defaults, version.defaults)
  assert.equal(workflow.prompt, version.promptTemplate)
})

test('resolveWorkflow reports a missing default version without naming versions', () => {
  const source = validConfig()
  assert.throws(() => resolveWorkflow({ ...source, defaultVersion: 'missing' }), (error: unknown) => {
    return error instanceof Error && error.message === 'Workflow is not configured.'
  })
})
