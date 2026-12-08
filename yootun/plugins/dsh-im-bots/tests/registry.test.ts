/**
 * 注册表持久层与状态投影测试（node --test）：secretRef 派生、注册表文件的读
 * 校验与原子读改写、状态文件的 latch / 清除、core Bot 到五态的投影映射。
 * 运行：`pnpm --filter @yootun/dsh-im-bots test`。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PlatformError, Status } from '@deepseek-ai/cordis-plugin-im-core'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { IM_DISPLACED_ERROR_CODE } from '@yootun/dsh-im-kit'
import { compositionOf, defaultComposition, secretRefOf } from '../src/registry.ts'
import {
  clearLatchedState, imHomeDir, latchState, mergeRestriction, mutateRegistry, parseRegistry, parseState, principalOf,
  readRegistry, readState, registryPath, statePath,
} from '../src/registry.ts'
import { projectBotState } from '../src/status.ts'

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

test('the credential reference derives from the platform and a digest of the principal', () => {
  const ref = secretRefOf('wecom', 'aibot_demo')
  assert.match(String(ref), /^YOOTUN_IM_SECRET_WECOM_[0-9a-f]{12}$/u)
  assert.match(String(ref), REF_PATTERN)
  // 同一 (platform, principal) 稳定；不同主键不同引用。
  assert.equal(String(secretRefOf('wecom', 'aibot_demo')), String(ref))
  assert.notEqual(String(secretRefOf('wecom', 'other')), String(ref))
  assert.notEqual(String(secretRefOf('lark', 'aibot_demo')), String(ref))
})

test('the registry file reads as empty when missing and rejects a corrupt document', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-bots-registry-'))
  try {
    assert.deepEqual(await readRegistry(root), { schemaVersion: 1, bots: [] })
    await mkdir(root, { recursive: true })
    // 解析边界：非对象文档、错误版本、缺字段记录。
    assert.throws(() => parseRegistry('[]'), /not a JSON object/u)
    assert.throws(() => parseRegistry('{"schemaVersion":2,"bots":[]}'), /schemaVersion/u)
    assert.throws(() => parseRegistry('{"schemaVersion":1,"bots":[{}]}'), /carries no id/u)
    assert.throws(() => parseRegistry('{"schemaVersion":1,"bots":[{"id":"x"}]}'), /misses a required field/u)
    await writeFile(registryPath(root), 'not json')
    await assert.rejects(() => readRegistry(root))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the registry read-modify-write roundtrip is atomic and rejections leave the file untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-bots-registry-'))
  try {
    await mutateRegistry(root, (file) => {
      file.bots.push({
        id: 'b1', platform: 'wecom', botId: 'p1', secretRef: credentialRef('YOOTUN_IM_SECRET_WECOM_000000000000'),
        label: 'L', enabled: true, createdAt: '2026-11-30T00:00:00.000Z', composition: undefined,
      })
    })
    const raw = await readFile(registryPath(root), 'utf8')
    assert.deepEqual(parseRegistry(raw).bots.map(record => record.id), ['b1'])
    // 拒绝式写：mutate 抛出 → 文件保持上一版。
    await assert.rejects(() => mutateRegistry(root, (file) => {
      file.bots.push({ ...file.bots[0]!, id: 'b2' })
      throw new Error('rejected mid-mutation')
    }), /rejected mid-mutation/u)
    assert.deepEqual(parseRegistry(await readFile(registryPath(root), 'utf8')).bots.map(record => record.id), ['b1'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the state file latches displaced and fatal rows and clears them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-bots-state-'))
  try {
    await latchState(root, 'b1', { state: 'displaced', reason: 'taken over', lastErrorAt: '2026-11-30T00:00:00.000Z' })
    await latchState(root, 'b2', { state: 'fatal', reason: 'bad secret' })
    let file = await readState(root)
    assert.equal(file.bots.b1?.state, 'displaced')
    assert.equal(file.bots.b2?.state, 'fatal')
    await clearLatchedState(root, 'b1')
    file = await readState(root)
    assert.equal(file.bots.b1, undefined)
    assert.equal(file.bots.b2?.state, 'fatal')
    // 解析边界：未知 state 与非对象行被丢弃。
    const parsed = parseState(JSON.stringify({
      schemaVersion: 1,
      bots: { b3: { state: 'online' }, b4: 'junk', b5: { state: 'fatal', reason: 'kept' } },
    }))
    assert.deepEqual(Object.keys(parsed.bots), ['b5'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the state directory resolves under DSH_HOME with the yootun/im layout', () => {
  assert.equal(imHomeDir({ DSH_HOME: '/tmp/h' }), join('/tmp/h', 'yootun', 'im'))
  assert.equal(statePath('/tmp/h/yootun/im'), join('/tmp/h/yootun/im', 'state.json'))
})

test('the principal preference is appId before botId before the record id', () => {
  assert.equal(principalOf({ id: 'b', appId: 'a', botId: 'bot' }), 'a')
  assert.equal(principalOf({ id: 'b', botId: 'bot' }), 'bot')
  assert.equal(principalOf({ id: 'b' }), 'b')
})

test('the status projection maps the core bot status and error onto the five states', () => {
  assert.equal(projectBotState({ status: Status.ONLINE, error: undefined }).state, 'online')
  assert.equal(projectBotState({ status: Status.CONNECT, error: undefined }).state, 'connecting')
  assert.equal(projectBotState({ status: Status.RECONNECT, error: new Error('transport') }).state, 'connecting')
  assert.equal(projectBotState({ status: Status.OFFLINE, error: undefined }).state, 'offline')
  const offline = projectBotState({ status: Status.OFFLINE, error: undefined })
  assert.equal(offline.reason, undefined)
  // displaced：适配器以 IM_DISPLACED_ERROR_CODE 标记的接管错误（结构化契约）。
  const displaced = projectBotState({
    status: Status.OFFLINE,
    error: new PlatformError('fatal', 'wecom: the long connection was taken over by another deployment (disconnected_event)', { code: IM_DISPLACED_ERROR_CODE }),
  })
  assert.equal(displaced.state, 'displaced')
  assert.match(displaced.reason ?? '', /taken over by another deployment/u)
  // 钉死结构化契约：同一条消息但没有 code 的 fatal PlatformError 读作 fatal，
  // 防止识别退回消息子串匹配。
  const unmarked = projectBotState({
    status: Status.OFFLINE,
    error: new PlatformError('fatal', 'wecom: the long connection was taken over by another deployment (disconnected_event)'),
  })
  assert.equal(unmarked.state, 'fatal')
  const fatal = projectBotState({
    status: Status.OFFLINE,
    error: new PlatformError('fatal', 'wecom aibot_subscribe answered 40014: invalid secret', { code: 40014 }),
  })
  assert.equal(fatal.state, 'fatal')
  // 非 fatal 平台错误与普通错误都读作 offline（带原因）。
  assert.equal(projectBotState({ status: Status.OFFLINE, error: new PlatformError('retryable', 'boom') }).state, 'offline')
  const plain = projectBotState({ status: Status.DISCONNECT, error: new Error('socket closed') })
  assert.equal(plain.state, 'offline')
  assert.equal(plain.reason, 'socket closed')
})

test('defaultComposition withdraws the denied tools and carries no restrict when nothing is denied', () => {
  const base = { agentPreset: 'standard', provider: 'yootun', model: 'm', cwd: '/w' }
  assert.deepEqual(defaultComposition({ ...base, denyTools: ['ask_user_question'] }), { ...base, restrict: { deny: ['ask_user_question'] } })
  assert.deepEqual(defaultComposition({ ...base, denyTools: [] }), base)
})

test('mergeRestriction intersects allow, joins deny and preserves absent inputs', () => {
  const base = { allow: ['tool-a', 'tool-b'], deny: ['tool-c'] }
  const extra = { allow: ['tool-b', 'tool-d'], deny: ['tool-e'] }
  assert.equal(mergeRestriction(undefined, undefined), undefined)
  assert.deepEqual(mergeRestriction(base, undefined), base)
  assert.deepEqual(mergeRestriction(undefined, extra), extra)
  assert.deepEqual(mergeRestriction(base, extra), { allow: ['tool-b'], deny: ['tool-c', 'tool-e'] })
  assert.deepEqual(mergeRestriction({ deny: ['tool-a'] }, { allow: ['tool-b'] }), { allow: ['tool-b'], deny: ['tool-a'] })
  assert.deepEqual(mergeRestriction({ allow: ['tool-a'] }, { allow: ['tool-b'] }), { allow: [] })
})

test('compositionOf follows the DSH default model only for records without a model override', () => {
  const defaults = { agentPreset: 'standard', provider: 'config-provider', model: 'config-model', cwd: '/w', denyTools: [] }
  const record = (composition?: { provider?: string; model?: string }): Parameters<typeof compositionOf>[0] => ({
    id: 'bot-1', platform: 'p', secretRef: credentialRef('YOOTUN_IM_SECRET_X'), label: 'B', enabled: true, createdAt: '', composition,
  })
  const dsh = { provider: 'dsh-provider', model: 'dsh-model' }
  // 无 model 覆写：provider/model 都跟随；其余默认字段照常。
  assert.deepEqual(compositionOf(record(), defaults, dsh), { agentPreset: 'standard', provider: 'dsh-provider', model: 'dsh-model', cwd: '/w/p/bot-1' })
  // 仅 provider 覆写：provider 保留覆写，model 跟随。
  assert.deepEqual(compositionOf(record({ provider: 'own' }), defaults, dsh).model, 'dsh-model')
  assert.equal(compositionOf(record({ provider: 'own' }), defaults, dsh).provider, 'own')
  // 有 model 覆写：维持现状（provider 缺省用部署 Config，model 用覆写）。
  assert.deepEqual(compositionOf(record({ model: 'own-model' }), defaults, dsh), { agentPreset: 'standard', provider: 'config-provider', model: 'own-model', cwd: '/w/p/bot-1' })
  // 服务缺席（defaultModel undefined）：全部回落部署 Config。
  assert.deepEqual(compositionOf(record(), defaults), { agentPreset: 'standard', provider: 'config-provider', model: 'config-model', cwd: '/w/p/bot-1' })
})

test('the optional endpoint and ownerId fields parse with bounds and a violation corrupts the file', () => {
  const base = {
    id: 'b1', platform: 'weixin', botId: 'p1', secretRef: 'YOOTUN_IM_SECRET_WEIXIN_000000000000',
    label: 'L', enabled: true, createdAt: '2026-12-05T00:00:00.000Z',
  }
  const parseOne = (record: Record<string, unknown>): unknown => parseRegistry(JSON.stringify({ schemaVersion: 1, bots: [record] })).bots[0]
  // 旧文件兼容：两个字段缺席时保持 undefined（REGISTRY_VERSION 保持 1）。
  const legacy = parseOne(base) as { endpoint?: string; ownerId?: string }
  assert.equal(legacy.endpoint, undefined)
  assert.equal(legacy.ownerId, undefined)
  // 合法值原样读回。
  const full = parseOne({ ...base, endpoint: 'https://ilinkai.weixin.qq.com/', ownerId: 'user_u1' }) as { endpoint: string; ownerId: string }
  assert.equal(full.endpoint, 'https://ilinkai.weixin.qq.com/')
  assert.equal(full.ownerId, 'user_u1')
  // 违约（空串、非字符串、超长）→ 整个文件按损坏处理（加载失败，fails loud）。
  assert.throws(() => parseOne({ ...base, endpoint: '' }), /malformed endpoint/u)
  assert.throws(() => parseOne({ ...base, ownerId: 42 }), /malformed ownerId/u)
  assert.throws(() => parseOne({ ...base, endpoint: 'x'.repeat(2049) }), /endpoint beyond 2048/u)
  assert.throws(() => parseOne({ ...base, ownerId: 'x'.repeat(257) }), /ownerId beyond 256/u)
})
