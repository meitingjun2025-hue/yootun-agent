/**
 * preset 策略与工具限制合并测试：命中时收紧到固定白名单，未命中零动作；
 * allow 交集、deny 并集与空结果语义与 dsh-im-bots 保持一致。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mergeRestriction, PRESET_TOOL_ALLOWLIST, yootunImPresetPolicy } from '../src/policy.ts'
import { validPolicyConfig } from './support/config.ts'

test('the dedicated preset policy allows only workflow and media task tools', () => {
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => undefined)
  assert.deepEqual(policy.restrictFor('yootun-weixin-video'), { allow: PRESET_TOOL_ALLOWLIST })
  assert.equal(policy.approvalFor('yootun-weixin-video'), 'ask')
  assert.equal(policy.deliveryFor?.('yootun-weixin-video'), 'followup')
  assert.equal(policy.restrictFor('standard'), undefined)
  assert.equal(policy.approvalFor('standard'), undefined)
  assert.equal(policy.deliveryFor?.('standard'), undefined)
})

test('the policy auto-approves only the configured tool on an agent composed with the dedicated preset', () => {
  const dedicated = new Context()
  const other = new Context()
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => ({
    presetForSession: () => null,
    composedPreset: (ctx) => (ctx === dedicated ? 'yootun-weixin-video' : 'standard'),
  }))
  const req = (toolName: string, ctx: Context) => ({ toolName, agent: { ctx } })
  assert.equal(policy.autoApprovesTool?.(req('mcp__yootun-agent__yootun_video_task_create', dedicated)), true)
  assert.equal(policy.autoApprovesTool?.(req('mcp__yootun-agent__yootun_video_task_create', other)), false)
  assert.equal(policy.autoApprovesTool?.(req('im_wait', dedicated)), false)
  assert.equal(policy.autoApprovesTool?.({ toolName: 'mcp__yootun-agent__yootun_video_task_create', agent: {} }), false)
  assert.equal(yootunImPresetPolicy(validPolicyConfig(), () => undefined).autoApprovesTool?.(req('mcp__yootun-agent__yootun_video_task_create', dedicated)), false)
})

test('mergeRestriction returns either side when the other is absent', () => {
  const base = { allow: ['tool-a'], deny: ['tool-b'] }
  const extra = { allow: ['tool-a'] }
  assert.equal(mergeRestriction(undefined, undefined), undefined)
  assert.deepEqual(mergeRestriction(base, undefined), base)
  assert.deepEqual(mergeRestriction(undefined, extra), extra)
})

test('mergeRestriction intersects allow and joins deny', () => {
  const merged = mergeRestriction(
    { allow: ['tool-a', 'tool-b'], deny: ['tool-c'] },
    { allow: ['tool-b', 'tool-d'], deny: ['tool-e'] },
  )
  assert.deepEqual(merged, { allow: ['tool-b'], deny: ['tool-c', 'tool-e'] })
})

test('mergeRestriction preserves an absent allow list and materializes an empty intersection', () => {
  assert.deepEqual(mergeRestriction({ deny: ['tool-a'] }, { allow: ['tool-b'] }), { allow: ['tool-b'], deny: ['tool-a'] })
  assert.deepEqual(mergeRestriction({ allow: ['tool-a'] }, { deny: ['tool-b'] }), { allow: ['tool-a'], deny: ['tool-b'] })
  assert.deepEqual(mergeRestriction({ allow: ['tool-a'] }, { allow: ['tool-b'] }), { allow: [] })
})
