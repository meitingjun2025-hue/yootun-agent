/**
 * 只读工具测试：无入参契约、输出 schema 收紧、成功输出与稳定错误码。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runWorkflowPrompt, runWorkflowSpec, workflowTools } from '../src/tools.ts'
import { carAdVersion, validConfig } from './support/config.ts'

test('workflow tools register only the read-only W1 tools with empty inputs', () => {
  const tools = workflowTools(validConfig())
  assert.deepEqual(tools.map(tool => tool.name), ['im_workflow_spec', 'im_video_prompt'])
  for (const tool of tools) {
    assert.deepEqual(tool.parameters.properties, {})
    assert.equal(Object.keys(tool.output.schema).length > 0, true)
  }
})

test('workflow spec output keeps the configured order and defaults', async () => {
  const result = await runWorkflowSpec(validConfig())
  assert.ok(result.ok)
  assert.deepEqual(result.version.steps.map(step => step.key), ['scene', 'front', 'side', 'cabin', 'rear'])
  assert.deepEqual(result.version.steps.map(step => step.index), [1, 2, 3, 4, 5])
  assert.deepEqual(result.version.defaults, carAdVersion().defaults)
})

test('video prompt output returns the configured text verbatim', async () => {
  const result = await runWorkflowPrompt(validConfig())
  assert.ok(result.ok)
  assert.equal(result.prompt, carAdVersion().promptTemplate)
})

test('read-only tools reject unexpected input with a stable workflow error', async () => {
  const spec = await runWorkflowSpec(validConfig(), { unexpected: true })
  const prompt = await runWorkflowPrompt(validConfig(), { unexpected: true })
  assert.deepEqual(spec, { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } })
  assert.deepEqual(prompt, { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } })
})

test('workflow failures keep stable codes and static messages', async () => {
  const missing: Parameters<typeof runWorkflowSpec>[0] = { ...validConfig(), defaultVersion: 'missing' }
  const spec = await runWorkflowSpec(missing)
  const prompt = await runWorkflowPrompt(missing)
  assert.deepEqual(spec, { ok: false, error: { code: 'workflow_not_configured', message: 'Workflow is not configured.' } })
  assert.deepEqual(prompt, { ok: false, error: { code: 'workflow_not_configured', message: 'Workflow is not configured.' } })
})
