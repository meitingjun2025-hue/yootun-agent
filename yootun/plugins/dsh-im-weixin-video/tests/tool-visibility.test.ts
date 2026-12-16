/**
 * 专用 preset 工具可见性：根级 policy 不泄漏工具；preset tools 只进入专用
 * agent 模型请求，standard probe 请求只看到根级 MCP 假工具。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'
import { PRESET_TOOL_ALLOWLIST } from '../src/policy.ts'
import { validPolicyRoleConfig, validConfig } from './support/config.ts'
import {
  createToolName,
  getToolName,
  mountGenerationHarness,
  mountProbeHarness,
  GenerationHost,
  runUserTurn,
  textResponse,
  toolCall,
} from './support/generation-host.ts'

/** 工作流宿主工具的模型可见公共名。 */
const workflowToolNames = PRESET_TOOL_ALLOWLIST.filter(name => name.startsWith('im_'))

test('standard probe requests expose root MCP tools but no workflow tools', async () => {
  const host = new GenerationHost('/unused/workflow-probe')
  const harness = await mountProbeHarness(validConfig(), host)
  try {
    harness.adapter.script.push(toolCall('illegal-wait', 'im_wait', { seconds: 1 }), textResponse('standard agent stays on text tools'))
    await runUserTurn(harness, 'hello')
    const tools = harness.adapter.requests[0]?.tools ?? []
    assert.deepEqual(tools.map(tool => tool.name).sort(), [createToolName, getToolName].sort())
    assert.equal(tools.some(tool => tool.name.startsWith('im_')), false)
    assert.deepEqual(harness.workflowOrder, [])
    assert.deepEqual(host.mcpCalls, [])
    assert.deepEqual(host.toolResults, [])
    assert.equal(harness.adapter.requests.length, 2)
  } finally {
    await harness.cleanup()
  }
})

test('special preset requests expose orchestrated workflow tools plus internal MCP tools and passes restriction', async () => {
  const host = new GenerationHost('/unused/workflow-special')
  const harness = await mountGenerationHarness(validConfig(), host)
  try {
    harness.adapter.script.push(textResponse('special agent is mounted'))
    await runUserTurn(harness, 'hello')
    const tools = harness.adapter.requests[0]?.tools ?? []
    const names = tools.map(tool => tool.name)
    for (const name of workflowToolNames) assert.ok(names.includes(name), `${name} must be visible`)
    // 宿主编排下旧写入口不再对模型可见；内层 MCP 公共名保留解析所需项。
    assert.equal(names.includes('im_video_task_create'), false)
    assert.equal(names.includes('im_media_upload'), false)
    assert.equal(names.includes('im_wait'), false)
    assert.equal(names.includes('im_summary_send'), false)
    assert.ok(names.includes(getToolName))
    assert.ok(names.includes(createToolName))
    assert.equal(names.filter(name => name.startsWith('im_')).length, workflowToolNames.length)
    assert.equal(harness.adapter.requests.length, 1)
  } finally {
    await harness.cleanup()
  }
})

test('policy role provides preset policy without registering tools', async () => {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await apply(ctx, validPolicyRoleConfig())
  const policy = ctx.get('yootunImPresetPolicy')
  assert.ok(policy !== undefined)
  assert.deepEqual(policy.restrictFor('yootun-weixin-video'), { allow: [...PRESET_TOOL_ALLOWLIST] })
  assert.equal(policy.restrictFor('standard'), undefined)
  assert.equal(policy.approvalFor('yootun-weixin-video'), 'ask')
  assert.equal(policy.approvalFor('standard'), undefined)
  assert.equal(policy.deliveryFor?.('yootun-weixin-video'), 'followup')
  assert.equal(policy.deliveryFor?.('standard'), undefined)
  assert.equal(ctx.tools.getAll().some(tool => tool.name.startsWith('im_')), false)
  await ctx.fiber.dispose()
})

test('tools role rejects an unscoped context before any lifecycle work', () => {
  const ctx = new Context()
  assert.throws(() => apply(ctx, validConfig()), /role tools requires an agent-preset scope/u)
})
