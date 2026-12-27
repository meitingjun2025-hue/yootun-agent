/** 用真实组合层和官方任务选择器验证企业路由，不读取本机凭据或请求供应商。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { applyEntryPatches, parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import LlmRuntime, { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'

function patches(file: string): PatchOptions[] {
  const rows = parseEntryYaml(readFileSync(new URL(file, import.meta.url), 'utf8'))
  assert.ok(Array.isArray(rows))
  return rows
}

const composed = applyEntryPatches([], [
  ...patches('../../../../packages/bundle/base/cordis.patch.yml'),
  ...patches('../../../../packages/bundle/web-app/cordis.patch.yml'),
  ...patches('../cordis.patch.yml'),
  // 模拟升级前用户层保存的配置快照；不应重新挂载日志上传器。
  { id: 'session-log-deepseek', config: { enabled: true } },
]).data

function row(id: string) {
  const entry = composed.find(item => item.id === id)
  assert.ok(entry, `组合中缺少 ${id}`)
  return entry
}

class Candidate extends LlmAdapter {
  probes = 0
  override async listModels(provider: string) {
    this.probes++
    return [{ provider, id: 'deepseek-flash', name: 'Flash' }]
  }

  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('隔离测试不得发起模型请求')
  }
}

test('保留企业默认路由与模型设置，旧配置不激活官方会话日志上传', () => {
  assert.equal(row('session-log-deepseek').disabled, true)
  assert.notEqual(row('ui-settings-models').disabled, true)
  assert.notEqual(row('yootun-access').disabled, true)
  assert.deepEqual(row('agent-default-model').config, { provider: 'yootun', model: 'glm-5.3-flash' })
})

test('辅助任务随主模型切换，不查询官方候选，也不在缺少主模型时回退', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  const adapter = new Candidate()
  const release = ctx.llm.registerAdapter(['deepseek-account', 'deepseek-official'], adapter)
  t.after(release)
  assert.equal(row('auxiliary-model').disabled, true)
  for (const id of ['session-title', 'timeline-report', 'translation', 'auto-review']) {
    assert.equal(row(`auxiliary-model-${id}`).disabled, true)
    const slot = AuxiliaryModel.bindSlot(ctx, { id, label: id, defaultModel: 'auxiliary', defaultEffort: 'lowest' })
    for (const route of [{ provider: 'yootun', model: 'glm-5.3-flash' }, { provider: 'custom', model: 'selected' }]) {
      assert.deepEqual((await slot.resolve(async () => route)).route, route)
    }
    await assert.rejects(slot.resolve(), { code: 'AUXILIARY_MODEL_UNAVAILABLE' })
  }
  assert.equal(adapter.probes, 0)
})
