/**
 * 激活写入裁决回归（node --test，不进官方 vitest scope）：丢响应以可证明的
 * 当前读回裁决、与明确拒绝分开——凭据读回缺目标记录不算显式不存在；目录并
 * 集取写前最新就绪快照并绑定其修订号（并发新增项不被旧列表覆盖）；默认模
 * 型与授权以写前读数为归因基线，旧授权不算换 Key 已成功。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-access test`（node ≥24 原生 type stripping）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activationFailureKey, resumeActivation, saveActivation, type AccessForms, type AccessSettings, type CredentialsFace, type ProviderModelsSection } from '../src/client/logic.ts'
import { ACCESS_CREDENTIAL_REF, VALIDATION_VERSION } from '../src/access-constants.ts'
import type { GatewayModel } from '../src/route.ts'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'

/** 网关目录项的最简形态。 */
const model = (id: string): GatewayModel => ({ id, name: id })

/** 授权分区就绪快照的未授权初值。 */
const unauthorized: AccessSettings = { setupComplete: false, validationVersion: 0, enabledPlugins: [], modelId: '' }

/** 可编排的 ConfigForm 测试替身：快照值经 holder 间接引用（用例可在写入等待期间或写入提交时更新），mutate 行为由 onMutate 提供（缺省全接受）。 */
function stagedForm<T>(holder: { value: T }, options: {
  revision?: number
  status?: ConfigFormSnapshot<T>['status']
  events?: string[]
  label?: string
  onMutate?: (ops: readonly SettingsPathOpView[]) => Promise<boolean>
} = {}): ConfigForm<T> & { calls: SettingsPathOpView[][]; revisionArgs: Array<number | undefined> } {
  const calls: SettingsPathOpView[][] = []
  const revisionArgs: Array<number | undefined> = []
  const onMutate = options.onMutate ?? (async () => true)
  return {
    calls,
    revisionArgs,
    getSnapshot: () => ({ status: options.status ?? 'ready', value: holder.value, base: undefined, user: undefined, revision: options.revision, writable: true }),
    subscribe: () => () => undefined,
    mutate: async (ops, expectedRevision) => {
      calls.push([...ops])
      revisionArgs.push(expectedRevision)
      if (options.label !== undefined) options.events?.push(options.label)
      return onMutate(ops)
    },
    set: async () => true,
    unset: async () => true,
  }
}

/** 全接受的静态 ConfigForm 替身（记录调用，用于不关心其裁决的分区）。 */
function acceptingForm<T>(value: T, events: string[], label: string): ConfigForm<T> & { calls: SettingsPathOpView[][] } {
  const calls: SettingsPathOpView[][] = []
  return {
    calls,
    getSnapshot: () => ({ status: 'ready', value, base: undefined, user: undefined, revision: 1, writable: true }),
    subscribe: () => () => undefined,
    mutate: async (ops) => {
      calls.push([...ops])
      events.push(label)
      return true
    },
    set: async () => true,
    unset: async () => true,
  }
}

/** 组装 AccessForms。 */
function formsOf(
  access: ConfigForm<AccessSettings>,
  defaultModel: ConfigForm<{ provider: string; model: string }>,
  models: ConfigForm<ProviderModelsSection> | undefined,
): AccessForms {
  return { access, defaultModel, models }
}

/** 凭证 seam 替身：缺省全成功，按用例覆写单步行为。 */
function seam(plan: {
  describe?: CredentialsFace['describe']
  set?: CredentialsFace['set']
  unset?: CredentialsFace['unset']
} = {}): CredentialsFace {
  return {
    describe: plan.describe ?? (async () => ({ ok: true, value: { [ACCESS_CREDENTIAL_REF]: { configured: true } } })),
    set: plan.set ?? (async () => ({ ok: true })),
    unset: plan.unset ?? (async () => ({ ok: true })),
  }
}

test('凭据丢响应且读回缺目标记录：按未核实中止，不冒充未写入', async () => {
  const events: string[] = []
  const outcome = await saveActivation(
    formsOf(
      acceptingForm(unauthorized, events, 'auth'),
      acceptingForm<{ provider: string; model: string }>({ provider: '', model: '' }, events, 'default'),
      undefined,
    ),
    seam({
      set: async () => { throw new Error('lost response') },
      describe: async () => ({ ok: true, value: {} }),
    }),
    'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.credential, 'unverified', 'describe 响应缺目标记录不能证明凭据不存在')
  assert.equal(outcome.ok, false)
  assert.equal(activationFailureKey(outcome), 'credentialUnverified')
  assert.deepEqual(events, [], '凭据未核实即中止，不写后续步骤')
})

test('凭据丢响应且读回明确未配置：按未写入中止，保留重试路径', async () => {
  const events: string[] = []
  const outcome = await saveActivation(
    formsOf(
      acceptingForm(unauthorized, events, 'auth'),
      acceptingForm<{ provider: string; model: string }>({ provider: '', model: '' }, events, 'default'),
      undefined,
    ),
    seam({
      set: async () => { throw new Error('lost response') },
      describe: async () => ({ ok: true, value: { [ACCESS_CREDENTIAL_REF]: { configured: false } } }),
    }),
    'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.credential, 'absent', '仅明确 configured === false 才认定未写入')
  assert.equal(activationFailureKey(outcome), 'saveCredentialFailed')
  assert.deepEqual(events, [])
})

test('凭据明确拒绝不触发读回，按未写入报告', async () => {
  const events: string[] = []
  const outcome = await saveActivation(
    formsOf(
      acceptingForm(unauthorized, events, 'auth'),
      acceptingForm<{ provider: string; model: string }>({ provider: '', model: '' }, events, 'default'),
      undefined,
    ),
    seam({
      set: async () => ({ ok: false }),
      describe: async () => { throw new Error('明确拒绝不得触发读回') },
    }),
    'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.credential, 'absent')
  assert.equal(activationFailureKey(outcome), 'saveCredentialFailed')
  assert.deepEqual(events, [])
})

test('目录写入绑定写前快照修订号，并集保留凭据写入等待期间的并发新增', async () => {
  const events: string[] = []
  const holder: { value: ProviderModelsSection } = { value: { providers: { yootun: { models: [{ id: 'custom' }] } } } }
  const models = stagedForm(holder, { revision: 7, events, label: 'catalog' })
  const outcome = await saveActivation(
    formsOf(
      acceptingForm(unauthorized, events, 'auth'),
      acceptingForm<{ provider: string; model: string }>({ provider: '', model: '' }, events, 'default'),
      models,
    ),
    seam({
      set: async () => {
        // 凭据写入等待期间，其他会话向托管分区提交了新增模型。
        holder.value = { providers: { yootun: { models: [{ id: 'custom' }, { id: 'another' }] } } }
        return { ok: true }
      },
    }),
    'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.ok, true)
  const write = models.calls[0]?.[0]
  assert.equal(write?.op, 'set')
  assert.deepEqual(write?.value, [{ id: 'custom' }, { id: 'another' }, { id: 'picked' }], '并集基于写前最新就绪快照：并发新增保留、实时目录追加在后')
  assert.equal(models.revisionArgs[0], 7, '目录写入绑定读取快照的修订号')
  assert.deepEqual(outcome.catalog, [{ id: 'custom' }, { id: 'another' }, { id: 'picked' }])
})

test('目录写丢响应且当前读回已覆盖实时目录：按已同步继续完成', async () => {
  const events: string[] = []
  const holder: { value: ProviderModelsSection } = { value: { providers: { yootun: { models: [] } } } }
  const models = stagedForm(holder, {
    revision: 3,
    events,
    label: 'catalog',
    onMutate: async (ops) => {
      // 模拟写入已提交（快照更新）但响应丢失。
      const op = ops[0]
      if (op?.op === 'set') holder.value = { providers: { yootun: { models: op.value as Array<{ id: string }> } } }
      throw new Error('lost response')
    },
  })
  const outcome = await saveActivation(
    formsOf(
      acceptingForm(unauthorized, events, 'auth'),
      acceptingForm<{ provider: string; model: string }>({ provider: '', model: '' }, events, 'default'),
      models,
    ),
    seam(),
    'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.catalogSynced, true, '当前读回已覆盖实时目录 → 可核实的已同步')
  assert.equal(outcome.ok, true)
  assert.deepEqual(events, ['catalog', 'default', 'auth'])
})

test('目录写被拒且当前读回确不含所选模型：中止，不写默认模型与授权', async () => {
  const events: string[] = []
  const models = stagedForm<ProviderModelsSection>(
    { value: { providers: { yootun: { models: [{ id: 'built-in' }] } } } },
    { revision: 2, events, label: 'catalog', onMutate: async () => false },
  )
  const outcome = await saveActivation(
    formsOf(
      acceptingForm(unauthorized, events, 'auth'),
      acceptingForm<{ provider: string; model: string }>({ provider: '', model: '' }, events, 'default'),
      models,
    ),
    seam(),
    'sk-key', 'picked', [model('picked')],
  )
  assert.deepEqual(events, ['catalog'], '目录写失败且当前读回不含所选模型时，默认模型与授权不得写入')
  assert.equal(outcome.ok, false)
  assert.equal(outcome.catalogSynced, false)
})

test('目录写被拒但当前读回已覆盖实时目录：按读回核实继续完成', async () => {
  const events: string[] = []
  const holder: { value: ProviderModelsSection } = { value: { providers: { yootun: { models: [] } } } }
  const models = stagedForm(holder, {
    revision: 4,
    events,
    label: 'catalog',
    onMutate: async () => {
      // Host 拒绝后的恢复读数已含实时目录全部模型（如并发会话已提交同内容）。
      holder.value = { providers: { yootun: { models: [{ id: 'picked' }] } } }
      return false
    },
  })
  const outcome = await saveActivation(
    formsOf(
      acceptingForm(unauthorized, events, 'auth'),
      acceptingForm<{ provider: string; model: string }>({ provider: '', model: '' }, events, 'default'),
      models,
    ),
    seam(),
    'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.catalogSynced, true, '拒绝后读回确认目标已达成，不误报未同步')
  assert.equal(outcome.ok, true)
  assert.deepEqual(events, ['catalog', 'default', 'auth'])
})

test('默认模型写丢响应且写前并非目标：读回确认本次写入提交', async () => {
  const events: string[] = []
  const holder: { value: { provider: string; model: string } } = { value: { provider: '', model: '' } }
  const defaultModel = stagedForm(holder, {
    events,
    label: 'default',
    onMutate: async () => {
      holder.value = { provider: 'yootun', model: 'picked' }
      throw new Error('lost response')
    },
  })
  const outcome = await saveActivation(
    formsOf(acceptingForm(unauthorized, events, 'auth'), defaultModel, undefined),
    seam(),
    'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.defaultModelWritten, true)
  assert.equal(outcome.ok, true)
  assert.deepEqual(events, ['default', 'auth'])
})

test('默认模型写丢响应但写前已是目标：旧值不冒充本次写入', async () => {
  const events: string[] = []
  const defaultModel = stagedForm<{ provider: string; model: string }>(
    { value: { provider: 'yootun', model: 'picked' } },
    { events, label: 'default', onMutate: async () => { throw new Error('lost response') } },
  )
  const outcome = await saveActivation(
    formsOf(acceptingForm(unauthorized, events, 'auth'), defaultModel, undefined),
    seam(),
    'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.defaultModelWritten, false, '写前已匹配时读回匹配无法归因于本次写入')
  assert.equal(outcome.ok, false)
  assert.equal(activationFailureKey(outcome), 'saveDefaultModelFailed')
})

test('授权写丢响应且写前并非目标：读回确认本次授权提交', async () => {
  const events: string[] = []
  const holder: { value: AccessSettings } = { value: unauthorized }
  const access = stagedForm(holder, {
    events,
    label: 'auth',
    onMutate: async () => {
      holder.value = { setupComplete: true, validationVersion: Number(VALIDATION_VERSION), enabledPlugins: [], modelId: 'picked' }
      throw new Error('lost response')
    },
  })
  const outcome = await saveActivation(
    formsOf(access, acceptingForm<{ provider: string; model: string }>({ provider: '', model: '' }, events, 'default'), undefined),
    seam(),
    'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.ok, true, '写前并非目标而当前读回已是目标 → 本次授权已提交')
  assert.deepEqual(events, ['default', 'auth'])
})

test('授权写丢响应但写前已是旧授权：旧授权不算换 Key 已成功', async () => {
  const events: string[] = []
  const access = stagedForm<AccessSettings>(
    { value: { setupComplete: true, validationVersion: Number(VALIDATION_VERSION), enabledPlugins: [], modelId: 'picked' } },
    { events, label: 'auth', onMutate: async () => { throw new Error('lost response') } },
  )
  const outcome = await saveActivation(
    formsOf(access, acceptingForm<{ provider: string; model: string }>({ provider: 'yootun', model: 'picked' }, events, 'default'), undefined),
    seam(),
    'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.credential, 'written', '本次换 Key 已确认保存')
  assert.equal(outcome.ok, false, '写前已是同版本同模型的旧授权时，读回匹配不构成授权凭证')
  assert.equal(activationFailureKey(outcome), 'saveAuthorizeFailed')
})

test('目录合并保留已有模型的完整配置与顺序，实时目录新增项只写 id', async () => {
  const events: string[] = []
  const stored = { id: 'custom', name: 'Custom model', contextWindow: 64000, maxTokens: 1024, input: ['text', 'image'], reasoningEfforts: false }
  const models = stagedForm<ProviderModelsSection>(
    { value: { providers: { yootun: { models: [stored] } } } },
    { revision: 5, events, label: 'catalog' },
  )
  const outcome = await saveActivation(
    formsOf(
      acceptingForm(unauthorized, events, 'auth'),
      acceptingForm<{ provider: string; model: string }>({ provider: '', model: '' }, events, 'default'),
      models,
    ),
    seam(), 'sk-key', 'picked', [model('picked')],
  )
  assert.equal(outcome.ok, true)
  const write = models.calls[0]?.[0]
  assert.equal(write?.op, 'set')
  assert.deepEqual(write?.value, [stored, { id: 'picked' }], '既有条目原样保留（llm-pi-ai 有效配置），目录新增项只含 id')
  assert.deepEqual(outcome.catalog, [stored, { id: 'picked' }])
  assert.deepEqual(events, ['catalog', 'default', 'auth'])
})

test('恢复步目录并集同样保留已有模型的完整配置', async () => {
  const events: string[] = []
  const stored = { id: 'picked', name: 'Picked model', contextWindow: 128000, maxTokens: 4096, input: ['text'], reasoningEfforts: { off: null } }
  const models = stagedForm<ProviderModelsSection>(
    { value: { providers: { yootun: { models: [stored] } } } },
    { revision: 9, events, label: 'catalog' },
  )
  const outcome = await resumeActivation(
    formsOf(
      stagedForm<AccessSettings>({ value: unauthorized }, { events, label: 'auth' }),
      stagedForm<{ provider: string; model: string }>({ value: { provider: '', model: '' } }, { events, label: 'default' }),
      models,
    ),
    seam(), 'sk-key', 'picked', [model('added')],
    true,
  )
  assert.equal(outcome.ok, true)
  const write = models.calls[0]?.[0]
  assert.equal(write?.op, 'set')
  assert.deepEqual(write?.value, [stored, { id: 'added' }], 'save 与 resume 的并集口径一致：既有条目完整保留，新增项只含 id')
  assert.deepEqual(outcome.catalog, [stored, { id: 'added' }])
  assert.deepEqual(events, ['catalog', 'default', 'auth'])
})

test('默认模型或授权明确拒绝：按未写入报告，与丢响应分开', async () => {
  // 默认模型明确拒绝 → 在授权写入前中止。
  const refusedEvents: string[] = []
  const refusingDefault = stagedForm<{ provider: string; model: string }>(
    { value: { provider: '', model: '' } },
    { events: refusedEvents, label: 'default', onMutate: async () => false },
  )
  const refused = await saveActivation(
    formsOf(acceptingForm(unauthorized, refusedEvents, 'auth'), refusingDefault, undefined),
    seam(),
    'sk-key', 'picked', [model('picked')],
  )
  assert.deepEqual(refusedEvents, ['default'], '明确拒绝按未写入处理且不触发授权写入')
  assert.equal(refused.ok, false)
  assert.equal(activationFailureKey(refused), 'saveDefaultModelFailed')

  // 授权明确拒绝 → 按未授权报告。
  const authEvents: string[] = []
  const refusingAccess = stagedForm<AccessSettings>({ value: unauthorized }, { events: authEvents, label: 'auth', onMutate: async () => false })
  const authRefused = await saveActivation(
    formsOf(refusingAccess, acceptingForm<{ provider: string; model: string }>({ provider: '', model: '' }, authEvents, 'default'), undefined),
    seam(),
    'sk-key', 'picked', [model('picked')],
  )
  assert.deepEqual(authEvents, ['default', 'auth'])
  assert.equal(authRefused.ok, false)
  assert.equal(activationFailureKey(authRefused), 'saveAuthorizeFailed')
})
