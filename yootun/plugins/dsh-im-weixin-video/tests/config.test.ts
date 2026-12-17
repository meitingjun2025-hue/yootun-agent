/**
 * 配置解析与加载期交叉校验测试：正常值原样解析，字段级越界由 Config 拒绝，
 * 版本关系越界由 assertConfig 拒绝。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertConfig, Config, type CollectConfig, type ToolsConfig, resolvedWaitOf } from '../src/config.ts'
import { carAdVersion, validConfig, validPolicyConfig } from './support/config.ts'

test('收图分组拒绝遗漏、重复、未知角度和空白指引', () => {
  const config = validConfig()
  const version = carAdVersion()
  config.versions = [version]
  const keys = version.steps.map(step => step.key)
  for (const group of [
    { keys: keys.slice(1), guide: '请发图' },
    { keys: [...keys, 'scene'], guide: '请发图' },
    { keys: [...keys.slice(1), 'unknown'], guide: '请发图' },
    { keys, guide: ' ' },
  ]) {
    version.collectionGroups = [group]
    assert.throws(() => assertConfig(config), /collectionGroups/u)
  }
})

/** Config schema 的输入形状。 */
type VersionInput = object

/** 用宽松测试边界调用同一个 schema 函数，让非法 JSON 值能到达运行时校验。 */
const parseConfig = Config as (input: object) => Config

/**
 * 复制一份 Config 输入，并把 defaults 里的字段改到运行时非法值。
 * @param mutate - 修改复制出来的 defaults。
 * @returns 传给 Config 的非法输入。
 */
function invalidDefaults(mutate: (defaults: { duration: number; resolution: string }) => void): object {
  const raw = structuredClone({ versions: [carAdVersion()], defaultVersion: 'car-ad' }) as {
    versions: [{ defaults: { duration: number; resolution: string } }]
  }
  mutate(raw.versions[0].defaults)
  return raw
}

/**
 * 创建指定 collect 设置的 policy 配置，直接进入加载期范围校验。
 * @param collect - 被测配置。
 * @returns policy 角色配置。
 */
function policyWithCollect(collect: CollectConfig): Config {
  return { role: 'policy', approval: validPolicyConfig(), collect }
}

test('config schema parses the car-ad workflow and fills deployment defaults', () => {
  const version = carAdVersion()
  const config = parseConfig({
    role: 'tools',
    versions: [version as VersionInput],
    defaultVersion: version.id,
  })
  assertConfig(config)
  assert.deepEqual(config, validConfig())
})

test('config schema parses policy role and fills collect defaults', () => {
  assert.throws(() => parseConfig({ role: 'policy' }), /approval/u)
  const policy = parseConfig({ role: 'policy', approval: {} })
  assertConfig(policy)
  assert.equal(policy.role, 'policy')
  assert.equal(policy.approval.preset, 'yootun-weixin-video')
  assert.equal(policy.approval.toolName, 'mcp__yootun-agent__yootun_video_task_create')
  assert.deepEqual(policy.collect, { windowMs: 2_500, maxItems: 9, judgeTimeoutMs: 90_000 })
})

test('assertConfig rejects a collect window outside the service contract', () => {
  const below = policyWithCollect({ windowMs: 499, maxItems: 9, judgeTimeoutMs: 90_000 })
  const above = policyWithCollect({ windowMs: 10_001, maxItems: 9, judgeTimeoutMs: 90_000 })
  assert.throws(() => assertConfig(below), /collect\.windowMs 499/u)
  assert.throws(() => assertConfig(above), /collect\.windowMs 10001/u)
})

test('assertConfig rejects a collect maximum outside the service contract', () => {
  const below = policyWithCollect({ windowMs: 2_500, maxItems: 4, judgeTimeoutMs: 90_000 })
  const above = policyWithCollect({ windowMs: 2_500, maxItems: 10, judgeTimeoutMs: 90_000 })
  assert.throws(() => assertConfig(below), /collect\.maxItems 4/u)
  assert.throws(() => assertConfig(above), /collect\.maxItems 10/u)
})

test('assertConfig rejects a judge timeout outside the service contract', () => {
  const below = policyWithCollect({ windowMs: 2_500, maxItems: 9, judgeTimeoutMs: 9_999 })
  const above = policyWithCollect({ windowMs: 2_500, maxItems: 9, judgeTimeoutMs: 600_001 })
  assert.throws(() => assertConfig(below), /collect\.judgeTimeoutMs 9999/u)
  assert.throws(() => assertConfig(above), /collect\.judgeTimeoutMs 600001/u)
})

test('config schema rejects missing role-specific required fields', () => {
  assert.throws(() => parseConfig({ role: 'policy', approval: { preset: '', toolName: '' } }), /approval|preset|toolName/u)
  assert.throws(() => parseConfig({ role: 'tools', defaultVersion: 'car-ad' }), /versions/u)
})

test('config schema rejects an unknown plugin role', () => {
  assert.throws(() => parseConfig({ role: 'global' }), /role|policy|tools/u)
})

test('config schema rejects invalid steps and resolution before plugin load', () => {
  const source = carAdVersion()
  const emptySteps = parseConfig({ role: 'tools', versions: [{ ...source, steps: [] } as VersionInput], defaultVersion: source.id })
  assert.throws(() => assertConfig(emptySteps), /versions\[0\].steps/u)
  assert.throws(() => parseConfig(invalidDefaults(defaults => { defaults.resolution = '1080p' })), /resolution/u)
})

test('config schema rejects a duration outside the service contract', () => {
  assert.throws(() => parseConfig(invalidDefaults(defaults => { defaults.duration = 0 })), /duration/u)
  assert.throws(() => parseConfig(invalidDefaults(defaults => { defaults.duration = 3.5 })), /duration/u)
})

test('assertConfig rejects a default version that no version declares', () => {
  const config: Config = { ...validConfig(), defaultVersion: 'missing' }
  assert.throws(() => assertConfig(config), /defaultVersion.*absent/u)
})

test('assertConfig rejects duplicate version ids', () => {
  const version = carAdVersion()
  const config: Config = { ...validConfig(), versions: [version, version] }
  assert.throws(() => assertConfig(config), /declared more than once/u)
})

test('assertConfig rejects a blank prompt template', () => {
  const version = carAdVersion()
  const config = parseConfig({
    role: 'tools',
    versions: [{ ...version, promptTemplate: ' \n\t ' } as VersionInput],
    defaultVersion: version.id,
  })
  assert.throws(() => assertConfig(config), /promptTemplate must not be blank/u)
})

test('config schema rejects an example image address that is not https', () => {
  const version = carAdVersion()
  const input = (exampleImageUrl: string): object => ({
    role: 'tools',
    versions: [{ ...version, exampleImageUrl }],
    defaultVersion: version.id,
  })
  assert.equal(parseConfig(input('https://example.test/guide.png')).role, 'tools')
  for (const address of ['http://example.test/guide.png', 'example.test/guide.png', 'https://']) {
    assert.throws(() => parseConfig(input(address)), /exampleImageUrl/u)
  }
})

/** 把 tools 配置的等待预算改成指定形状（保留合法的显式续查成员）。 */
function configWithWait(wait: Partial<ToolsConfig['wait']>): ToolsConfig {
  return { ...validConfig(), wait: { ...validConfig().wait, ...wait } }
}

/** 构造缺省续查成员的等待预算输入：走解析阶段「缺省补齐」路径。 */
function configWithDefaultContinuation(wait: { maxSeconds?: number; pollIntervalSeconds?: number; maxPolls?: number; continuationIntervalSeconds?: number }): ToolsConfig {
  const base = validConfig().wait
  return { ...validConfig(), wait: { minSeconds: base.minSeconds, maxSeconds: base.maxSeconds, pollIntervalSeconds: base.pollIntervalSeconds, maxPolls: base.maxPolls, ...wait } }
}

test('缺省续查次数与显式提供同一口径：两段合计同受轮询总预算约束', () => {
  // 9994 + 缺省 6 = 10000：恰好用满预算可加载。
  const boundary = configWithDefaultContinuation({ maxPolls: 9994 })
  assertConfig(boundary)
  assert.equal(boundary.wait.continuationMaxPolls, 6)
  // 缺省续查 6 次与显式 6 次同一口径：9995 + 6 超出总预算即拒绝。
  assert.throws(() => assertConfig(configWithDefaultContinuation({ maxPolls: 9995 })), /polling budget/u)
  assert.throws(() => assertConfig(configWithWait({ maxPolls: 9995, continuationMaxPolls: 6 })), /polling budget/u)
})

test('轮询间隔不得超过定时器可表达的最大延迟', () => {
  const boundary = configWithDefaultContinuation({ maxSeconds: 2_147_483, pollIntervalSeconds: 2_147_483 })
  assertConfig(boundary)
  assert.equal(resolvedWaitOf(boundary).continuationIntervalSeconds, 2_147_483)
  assert.throws(() => assertConfig(configWithDefaultContinuation({ maxSeconds: 2_147_484, pollIntervalSeconds: 2_147_484 })), /must not exceed 2147483 seconds/u)
  assert.throws(() => assertConfig(configWithDefaultContinuation({ maxSeconds: 2_147_484, continuationIntervalSeconds: 2_147_484 })), /must not exceed 2147483 seconds/u)
})

test('旧默认 maxSeconds=10 的配置保持可加载：缺省续查间隔收敛到上界', () => {
  const config = configWithDefaultContinuation({ maxSeconds: 10, pollIntervalSeconds: 10 })
  assertConfig(config)
  const resolved = resolvedWaitOf(config)
  assert.equal(resolved.continuationIntervalSeconds, 10)
  assert.equal(resolved.continuationMaxPolls, 6)
})
