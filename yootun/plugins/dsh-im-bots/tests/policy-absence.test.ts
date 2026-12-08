/**
 * 策略服务缺席基线：没有 `yootunImPresetPolicy` 时，规则提供者的审批、投递
 * 与组合字段保持改造前值。
 * 运行：`pnpm --filter @yootun/dsh-im-bots test`。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { secretRefOf } from '../src/registry.ts'
import { boot } from './support/host.ts'

test('ruleOf keeps the pre-policy approval, delivery and composition without the policy service', async () => {
  const ref = String(secretRefOf('wecom', 'aibot_demo'))
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [ref]: 'wecom-secret-1' } })
  try {
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    assert.equal(harness.ctx.get('yootunImPresetPolicy'), undefined)
    const rule = provider.list().find(candidate => candidate.id === 'bot:aibot_demo')
    assert.ok(rule !== undefined)
    assert.equal(rule.approval, 'inherit')
    assert.equal(rule.delivery, 'steer')
    assert.deepEqual(rule.composition, {
      agentPreset: 'standard',
      provider: 'yootun',
      model: 'deepseek-v4-flash',
      cwd: join(harness.root, 'yootun', 'im', 'workspace', 'wecom', 'aibot_demo'),
      restrict: { deny: ['ask_user_question'] },
    })
  } finally {
    await harness.close()
  }
})
