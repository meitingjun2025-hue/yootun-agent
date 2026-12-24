/**
 * 用户层模型路由对账计划（provider-route-sync）纯函数单测（node --test，不进
 * 官方 vitest scope）：无用户层 / 非 providers → 不写、已一致 → 不写、缺
 * `defaultInput` 补上、用户 models 保留、用户自建提供方不动、bundle 未声明
 * 字段丢弃、非对象条目跳过（实施单 docs/1206/features/provider-route-sync.md）。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-access test`（node ≥24 原生 type stripping）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planProviderRouteSync } from '../src/provider-route-sync.ts'

/** bundle patch 里 `llm-pi-ai` 行 providers 的简化真值（取 cordis.patch.yml 的字段形态）。 */
const bundleProviders = {
  yootun: {
    displayName: 'Yootun',
    apiKeyEnv: 'MODELS_API_KEY',
    api: 'openai-responses',
    baseURL: 'https://api.yootun.top/v1',
    defaultInput: ['text', 'image'],
    models: [{ id: 'deepseek-v4-flash' }, { id: 'glm-5.3' }],
  },
  official: { api: 'openai-responses', models: [{ id: 'official-a' }] },
}

/** 与 bundle 同构的旧快照（深度相等 → 不写）。 */
const alignedUserProviders = structuredClone(bundleProviders)

test('无用户行 / 用户行无 providers / inherited 无 providers → 不写', () => {
  assert.equal(planProviderRouteSync({}, { providers: bundleProviders }), undefined)
  assert.equal(planProviderRouteSync({ setupComplete: true }, { providers: bundleProviders }), undefined)
  assert.equal(planProviderRouteSync({ providers: bundleProviders }, {}), undefined)
})

test('providers 非普通对象（含数组与 null）→ 不写', () => {
  assert.equal(planProviderRouteSync({ providers: 'x' }, { providers: bundleProviders }), undefined)
  assert.equal(planProviderRouteSync({ providers: null }, { providers: bundleProviders }), undefined)
  assert.equal(planProviderRouteSync({ providers: [bundleProviders.yootun] }, { providers: bundleProviders }), undefined)
  assert.equal(planProviderRouteSync({ providers: bundleProviders }, { providers: 'x' }), undefined)
  assert.equal(planProviderRouteSync({ providers: bundleProviders }, { providers: null }), undefined)
})

test('用户条目已与 bundle 深度相等 → 不写', () => {
  assert.equal(
    planProviderRouteSync({ providers: alignedUserProviders }, { providers: bundleProviders }),
    undefined,
  )
})

test('缺 defaultInput 的旧快照 → 补上，其余非 models 字段跟随 bundle', () => {
  const patch = planProviderRouteSync(
    {
      providers: {
        yootun: {
          displayName: 'Yootun', apiKeyEnv: 'MODELS_API_KEY', api: 'openai-responses',
          baseURL: 'https://api.yootun.top/v1', models: [{ id: 'deepseek-v4-flash' }],
        },
      },
    },
    { providers: bundleProviders },
  )
  assert.deepEqual(patch, {
    yootun: {
      displayName: 'Yootun',
      apiKeyEnv: 'MODELS_API_KEY',
      api: 'openai-responses',
      baseURL: 'https://api.yootun.top/v1',
      defaultInput: ['text', 'image'],
      models: [{ id: 'deepseek-v4-flash' }],
    },
  })
})

test('用户 models 与 bundle 不同且被保留；bundle 未声明的字段被丢弃', () => {
  const patch = planProviderRouteSync(
    {
      providers: {
        yootun: {
          ...structuredClone(bundleProviders.yootun),
          models: [{ id: 'old-model-a' }, { id: 'old-model-b' }],
          legacyOnlyField: true,
        },
      },
    },
    { providers: bundleProviders },
  )
  assert.ok(patch, '存在差异 → 返回片段')
  assert.deepEqual(patch.yootun?.models, [{ id: 'old-model-a' }, { id: 'old-model-b' }])
  assert.equal('legacyOnlyField' in (patch.yootun ?? {}), false)
  assert.equal(patch.yootun?.displayName, 'Yootun')
  assert.deepEqual(patch.yootun?.defaultInput, ['text', 'image'])
})

test('用户自建提供方（bundle 未声明）不动；bundle 声明中无差异的提供方不进片段', () => {
  const patch = planProviderRouteSync(
    {
      providers: {
        yootun: { displayName: 'Yootun', models: [{ id: 'old-model-a' }] },
        ark: { models: [{ id: 'user-custom' }] },
        official: structuredClone(bundleProviders.official),
      },
    },
    { providers: bundleProviders },
  )
  assert.ok(patch, 'yootun 缺 defaultInput → 有改写')
  assert.deepEqual(Object.keys(patch), ['yootun'])
})

test('用户条目缺失的 bundle 字段逐一对齐（apiKeyEnv 改动也被矫正）', () => {
  const patch = planProviderRouteSync(
    { providers: { yootun: { ...structuredClone(bundleProviders.yootun), apiKeyEnv: 'OLD_KEY_ENV' } } },
    { providers: bundleProviders },
  )
  assert.equal(patch?.yootun?.apiKeyEnv, 'MODELS_API_KEY')
})

test('bundle 条目非普通对象跳过；用户条目非普通对象跳过', () => {
  assert.equal(
    planProviderRouteSync({ providers: { yootun: 'x' } }, { providers: { yootun: bundleProviders.yootun, broken: 3 } }),
    undefined,
  )
  const patch = planProviderRouteSync(
    { providers: { yootun: 'x', official: structuredClone(bundleProviders.official) } },
    { providers: bundleProviders },
  )
  assert.equal(patch, undefined, 'bundle 声明的条目用户层非对象 → 整条交给 bundle，不写')
})

test('用户条目无 models → 跟随 bundle 的 models', () => {
  const patch = planProviderRouteSync(
    { providers: { yootun: { displayName: 'Yootun' } } },
    { providers: bundleProviders },
  )
  assert.deepEqual(patch?.yootun?.models, bundleProviders.yootun.models)
})
