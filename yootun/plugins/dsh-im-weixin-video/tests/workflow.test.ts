/**
 * 工作流解析测试：默认版本投影保持步骤顺序、默认参数与提示词原文一致。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listWorkflowVersions, resolveWorkflow } from '../src/workflow.ts'
import { carAd10sVersion, carAdVersion, validConfig, validMultiVersionConfig } from './support/config.ts'

test('resolveWorkflow preserves steps, defaults and prompt verbatim', () => {
  const version = carAdVersion()
  const workflow = resolveWorkflow(validConfig())
  assert.deepEqual(workflow.version, { id: 'car-ad', name: '汽车广告 15 秒版' })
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

test('resolveWorkflow keeps the default version when no session choice is given', () => {
  const workflow = resolveWorkflow(validMultiVersionConfig())
  assert.equal(workflow.version.id, 'car-ad')
  assert.equal(workflow.prompt, carAdVersion().promptTemplate)
})

test('resolveWorkflow projects the session-selected version', () => {
  const version = carAd10sVersion()
  const workflow = resolveWorkflow(validMultiVersionConfig(), 'car-ad-10s')
  assert.deepEqual(workflow.version, { id: 'car-ad-10s', name: '汽车广告 10 秒版' })
  assert.deepEqual(workflow.steps, [
    { index: 1, key: 'front', label: '图1', hint: '前脸' },
    { index: 2, key: 'side', label: '图2', hint: '正侧' },
    { index: 3, key: 'rear', label: '图3', hint: '车尾' },
    { index: 4, key: 'cabin', label: '图4', hint: '内饰' },
    { index: 5, key: 'scene', label: '图5', hint: '场地' },
  ])
  assert.deepEqual(workflow.defaults, version.defaults)
  assert.equal(workflow.prompt, version.promptTemplate)
})

test('resolveWorkflow reports a session-selected version that is absent', () => {
  assert.throws(() => resolveWorkflow(validMultiVersionConfig(), 'missing'), (error: unknown) => {
    return error instanceof Error && error.message === 'Workflow is not configured.'
  })
})

test('listWorkflowVersions keeps the declared order', () => {
  assert.deepEqual(listWorkflowVersions(validMultiVersionConfig()), [
    { id: 'car-ad', name: '汽车广告 15 秒版' },
    { id: 'car-ad-10s', name: '汽车广告 10 秒版' },
  ])
})
