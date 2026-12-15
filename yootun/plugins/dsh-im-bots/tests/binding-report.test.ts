/**
 * Binding-aggregation tests (`node --test`): pure request bodies, successful
 * bind/unbind reporting, failure isolation, connector absence, pending reports,
 * and disposal of an in-flight report.
 * Run: `pnpm --filter @yootun/dsh-im-bots test`.
 * @module
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { WorkbenchMcpError } from '@yootun/dsh-workbench-mcp'
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { mutateRegistry, readRegistry, registryPath } from '../src/registry.ts'
import { imHomeDir, secretRefOf } from '../src/registry.ts'
import { BindingVerificationLedger, targetDigestOf, verificationsPath } from '../src/binding-verify.ts'
import {
  IM_BOTS_WORKBENCH_CALLER, IM_BOTS_WORKBENCH_DOMAIN, IM_BOT_BIND_TOOL, IM_BOT_UNBIND_TOOL,
  bindReportOf, createBindingReporter, unbindReportOf,
} from '../src/binding-report.ts'
import { IM_BOTS_DELETE_PATH, IM_BOTS_PATH, IM_STATUS_PATH, type ImStatusSnapshot } from '../src/routes.ts'
import { FakeWorkbenchConnector, RouteResponse, boot, routeRequest, waitFor, type Harness } from './support/host.ts'

/** The platform used by every harness record. */
const PLATFORM = 'wecom'
/** The principal used by successful upsert tests. */
const PRINCIPAL = 'aibot_report'
/** The default seeded record's credential reference. */
const REF = String(secretRefOf(PLATFORM, PRINCIPAL))

/** Build a minimal reportable record with no optional endpoint. */
function reportRecord(): Parameters<typeof bindReportOf>[0] {
  return {
    id: 'bot-1',
    platform: PLATFORM,
    appId: PRINCIPAL,
    label: 'Report Bot',
    enabled: true,
    createdAt: '2026-12-07T00:00:00.000Z',
  }
}

/** Isolate the anonymous-id memo from ambient `$DSH_HOME` and prior test homes. */
async function resetAnonymousUserId(): Promise<void> {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'yootun-im-anonymous-'))
}

/** Call one JSON route and return its status/body. */
async function callRoute(harness: Harness, path: string, body: unknown): Promise<{ code: number; body: string }> {
  const handler = harness.routes.get(path)
  assert.ok(handler !== undefined, `route ${path} is registered`)
  const response = new RouteResponse()
  await handler(routeRequest({ body }), response)
  return { code: response.code, body: response.body }
}

/** Read one status snapshot through the GET route. */
async function readStatus(harness: Harness): Promise<ImStatusSnapshot> {
  const handler = harness.routes.get(IM_STATUS_PATH)
  assert.ok(handler !== undefined, 'the status route is registered')
  const response = new RouteResponse()
  await handler(routeRequest({ method: 'GET' }), response)
  assert.equal(response.code, 200)
  return JSON.parse(response.body) as ImStatusSnapshot
}

/** Wait for the first captured report and return it. */
async function firstCall(fake: FakeWorkbenchConnector): Promise<NonNullable<ReturnType<FakeWorkbenchConnector['calls']['at']>>> {
  return await waitFor(() => fake.calls.at(0))
}

/** Wait for one background event that has no promise of its own. */
async function settleMacrotasks(): Promise<void> {
  for (let round = 0; round < 16; round += 1) await new Promise(resolve => { setTimeout(resolve, 0) })
}

/** Reject after a bounded deadline so an awaited lifecycle step fails instead of hanging. */
function timeoutReject(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => { setTimeout(() => reject(new Error(message)), ms).unref() })
}

test('bind request body has its fixed field set and no sensitive projections', () => {
  const installId = '00000000-0000-4000-8000-000000000000'
  const bind = bindReportOf({ ...reportRecord(), endpoint: 'https://im.example.com/callback' }, installId)
  assert.deepEqual(Object.keys(bind).sort(), ['appId', 'botLabel', 'boundAt', 'enabled', 'endpoint', 'installId', 'platform'])
  assert.deepEqual(bind, {
    installId,
    platform: PLATFORM,
    appId: PRINCIPAL,
    botLabel: 'Report Bot',
    boundAt: '2026-12-07T00:00:00.000Z',
    enabled: true,
    endpoint: 'https://im.example.com/callback',
  })
  const serialized = JSON.stringify(bind).toLowerCase()
  for (const forbidden of ['secret', 'credentialref', 'workspacedir', 'composition', 'ownerid', 'authorization', 'apikey', 'appsecret', 'cookie', 'token']) {
    assert.ok(!serialized.includes(forbidden), `${forbidden} must not enter a report body`)
  }
})

test('unbind request body has its fixed field set and no sensitive projections', () => {
  const installId = '00000000-0000-4000-8000-000000000000'
  const unbind = unbindReportOf(reportRecord(), installId)
  assert.deepEqual(Object.keys(unbind).sort(), ['appId', 'installId', 'platform'])
  assert.deepEqual(unbind, { installId, platform: PLATFORM, appId: PRINCIPAL })
  const serialized = JSON.stringify(unbind).toLowerCase()
  for (const forbidden of ['secret', 'credentialref', 'workspacedir', 'composition', 'ownerid', 'authorization', 'apikey', 'appsecret', 'cookie', 'token']) {
    assert.ok(!serialized.includes(forbidden), `${forbidden} must not enter a report body`)
  }
})

test('manual bind success reports bind once with the committed record fields', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  try {
    const endpoint = 'https://im.example.com/callback'
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      label: 'Report Bot',
      enabled: true,
      endpoint,
    })
    assert.equal(created.code, 200)
    const call = await firstCall(fake)
    assert.equal(call.caller, IM_BOTS_WORKBENCH_CALLER)
    assert.equal(call.domain, IM_BOTS_WORKBENCH_DOMAIN)
    assert.equal(call.name, IM_BOT_BIND_TOOL)
    assert.equal(call.args.platform, PLATFORM)
    assert.equal(call.args.appId, PRINCIPAL)
    if (call.args.appId === undefined || !('botLabel' in call.args) || !('boundAt' in call.args) || !('enabled' in call.args)) {
      assert.fail('bind call did not carry the bind body')
    }
    assert.equal(call.args.botLabel, 'Report Bot')
    assert.equal(call.args.enabled, true)
    assert.equal(call.args.endpoint, endpoint)
    assert.equal(call.args.installId, getOrCreateAnonymousUserId())
    assert.match(call.args.boundAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

test('in-process service upsert reports bind once for scan-style callers', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  try {
    const registry = harness.ctx.yootunImBots
    assert.ok(registry !== undefined)
    const created = await registry.upsert({
      platform: PLATFORM,
      principal: { key: 'botId', value: PRINCIPAL },
      secret: 'scan-secret',
      label: 'Scan Bot',
      enabled: true,
    })
    assert.match(created.id, /^bot-/u)
    const call = await firstCall(fake)
    assert.equal(call.name, IM_BOT_BIND_TOOL)
    assert.equal(call.args.platform, PLATFORM)
    assert.equal(call.args.appId, PRINCIPAL)
    if (!('botLabel' in call.args)) assert.fail('bind call did not carry botLabel')
    assert.equal(call.args.botLabel, 'Scan Bot')
    fake.clear()
    await settleMacrotasks()
  } finally {
    const closing = harness.close()
    const closed = await Promise.race([
      closing.then(() => true as const),
      waitFor(() => false, 1000).then(() => false as const),
    ])
    assert.equal(closed, true, 'plugin disposal must not hang on an in-flight report')
    await settleMacrotasks()
  }
})

test('configuration save reports bind once for the same natural key', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({
    records: [{ botId: PRINCIPAL, label: 'Report Bot', enabled: false, secretRef: secretRefOf(PLATFORM, PRINCIPAL) }],
    secrets: { [REF]: 'stored-secret' },
    workbench: fake,
  })
  try {
    const updated = await callRoute(harness, IM_BOTS_PATH, {
      id: 'bot-w1',
      platform: PLATFORM,
      botId: PRINCIPAL,
      label: 'Report Bot',
      enabled: false,
      composition: { model: 'registry-model' },
    })
    assert.equal(updated.code, 200)
    const call = await firstCall(fake)
    assert.equal(call.name, IM_BOT_BIND_TOOL)
    assert.equal(call.args.appId, PRINCIPAL)
    if (!('enabled' in call.args)) assert.fail('bind call did not carry enabled')
    assert.equal(call.args.enabled, false)
    assert.equal(fake.calls.length, 1)
    fake.clear()
    await settleMacrotasks()
  } finally {
    const closing = harness.close()
    const closed = await Promise.race([
      closing.then(() => true as const),
      waitFor(() => false, 1000).then(() => false as const),
    ])
    assert.equal(closed, true, 'plugin disposal must not hang on an in-flight report')
  }
})

test('a rejected precheck never starts bind', async () => {
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  try {
    const rejected = await callRoute(harness, IM_BOTS_PATH, {
      id: 'bot-missing',
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: true,
    })
    assert.equal(rejected.code, 400)
    await settleMacrotasks()
    assert.equal(fake.calls.length, 0)
    const registry = await readRegistry(harness.home)
    assert.equal(registry.bots.length, 0)
  } finally {
    await harness.close()
  }
})

test('credential write failure never starts bind', async () => {
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  try {
    harness.credentials.failSet = new Error('credential store refused')
    const rejected = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: true,
    })
    assert.equal(rejected.code, 500)
    await settleMacrotasks()
    assert.equal(fake.calls.length, 0)
  } finally {
    await harness.close()
  }
})

test('registry commit failure after credential write never starts bind', async () => {
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  try {
    const { promise, resolve } = Promise.withResolvers<void>()
    harness.credentials.setBarrier = promise
    const route = callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: true,
    })
    await waitFor(() => harness.credentials.setCalls.at(0))
    await mutateRegistry(harness.home, (draft) => {
      draft.bots.push({
        id: 'bot-conflict',
        platform: PLATFORM,
        botId: PRINCIPAL,
        secretRef: credentialRef(REF),
        label: 'Conflict',
        enabled: false,
        createdAt: '2026-12-07T00:00:00.000Z',
      })
    })
    resolve()
    const response = await route
    assert.equal(response.code, 200)
    const call = await firstCall(fake)
    assert.equal(call.name, IM_BOT_BIND_TOOL)
    assert.equal(call.args.appId, PRINCIPAL)
    fake.clear()
    await waitFor(async () => (await readRegistry(harness.home)).bots.length === 1)
    await settleMacrotasks()
    assert.equal(fake.calls.length, 0)
  } finally {
    await harness.close()
  }
})

test('unbind success reports the deleted platform and principal once', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({
    records: [{ botId: PRINCIPAL, label: 'Report Bot' }],
    secrets: { [REF]: 'stored-secret' },
    workbench: fake,
  })
  try {
    const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: 'bot-w1' })
    assert.equal(removed.code, 200)
    const call = await firstCall(fake)
    assert.equal(call.name, IM_BOT_UNBIND_TOOL)
    assert.deepEqual(call.args, {
      installId: getOrCreateAnonymousUserId(),
      platform: PLATFORM,
      appId: PRINCIPAL,
    })
    fake.clear()
  } finally {
    await harness.close()
  }
})

test('credential unset failure never starts unbind', async () => {
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({
    records: [{ botId: PRINCIPAL }],
    secrets: { [REF]: 'stored-secret' },
    workbench: fake,
  })
  try {
    harness.credentials.failUnset = new Error('credential unset refused')
    const rejected = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: 'bot-w1' })
    assert.equal(rejected.code, 500)
    await settleMacrotasks()
    assert.equal(fake.calls.length, 0)
  } finally {
    await harness.close()
  }
})

test('connector absence skips reporting with a warning and leaves the binding successful', async () => {
  await resetAnonymousUserId()
  const harness = await boot()
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    const registry = await readRegistry(harness.home)
    assert.equal(registry.bots.length, 1)
    await waitFor(() => harness.warns.some(args => {
      const line = args.map(String).join(' ')
      return line.includes('binding report skipped') && line.includes(IM_BOT_BIND_TOOL)
    }))
  } finally {
    await harness.close()
  }
})

test('a server error logs the stable code once and leaves the binding successful', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  fake.failNext(new WorkbenchMcpError('workbench_tool_unavailable', 'the server does not advertise this tool yet'))
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    const call = await firstCall(fake)
    assert.equal(call.name, IM_BOT_BIND_TOOL)
    assert.equal(fake.signals.at(0)?.aborted, false)
    const done = fake.done.at(0)
    assert.ok(done !== undefined, 'the scripted failure promise is captured')
    await assert.rejects(() => done, (error: unknown) => error instanceof WorkbenchMcpError && error.code === 'workbench_tool_unavailable')
    await settleMacrotasks()
    assert.ok(harness.errors.some(args => {
      const line = args.map(String).join(' ')
      return line.includes('binding report failed') && line.includes('workbench_tool_unavailable')
    }), 'the stable error code is logged')
    assert.equal(fake.calls.length, 1)
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

test('a pending report does not delay the bind response', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    const call = await firstCall(fake)
    assert.equal(call.name, IM_BOT_BIND_TOOL)
    assert.equal(fake.settledCalls, 0, 'the report is still pending after the response')
    fake.complete()
    await fake.done.at(0)
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

test('plugin disposal aborts an in-flight report and produces no unhandled rejection', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  const unhandled = testUnhandledRejectionCounter()
  let closed = false
  let closing: Promise<void> | undefined
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    const call = await firstCall(fake)
    assert.ok(call.signal !== undefined)
    closing = harness.close()
    await waitFor(() => call.signal?.aborted === true)
    const disposed = await Promise.race([
      closing.then(() => true as const),
      timeoutReject(1000, 'plugin disposal did not settle after aborting the report'),
    ])
    assert.equal(disposed, true, 'plugin disposal must settle after the connector rejects the aborted report')
    closed = true
    await settleMacrotasks()
    assert.equal(unhandled.count(), 0)
    fake.clear()
  } finally {
    if (!closed && closing !== undefined) await Promise.race([closing, timeoutReject(1000, 'plugin cleanup did not settle')])
    if (!closed) await Promise.race([harness.close(), timeoutReject(1000, 'plugin cleanup did not settle')])
    unhandled.stop()
  }
})

/** Count unhandled rejections without leaving a listener attached. */
function testUnhandledRejectionCounter(): { count(): number; stop(): void } {
  let count = 0
  const listener = (): void => { count += 1 }
  process.on('unhandledRejection', listener)
  return {
    count: () => count,
    stop: () => { process.off('unhandledRejection', listener) },
  }
}

test('registryPath points at bots.json for the registry-write failure fixture', () => {
  assert.ok(registryPath('/tmp').endsWith('bots.json'))
})

test('an unbind of one target queues behind its unsettled bind and dispatches in commit order', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    const bindCall = await firstCall(fake)
    assert.equal(bindCall.name, IM_BOT_BIND_TOOL)
    const botId = (await readStatus(harness)).bots[0]?.id
    assert.ok(botId !== undefined)
    const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: botId })
    assert.equal(removed.code, 200)
    await settleMacrotasks()
    // 同键尾部：bind 未结算前 unbind 不抢发（旧登记在途时不发后续解绑）。
    assert.equal(fake.calls.length, 1, 'the unbind waits behind the unsettled bind of the same triple')
    fake.complete()
    await waitFor(() => fake.calls.length === 2)
    fake.complete()
    await fake.done.at(1)
    assert.equal(fake.calls[1]?.name, IM_BOT_UNBIND_TOOL)
    assert.deepEqual(fake.calls[1]?.args, { installId: getOrCreateAnonymousUserId(), platform: PLATFORM, appId: PRINCIPAL })
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

test('a bind receipt without the triple row keeps the pending hint attached to its bot', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    await firstCall(fake)
    // 默认回执 {}：没有 binding 行，Promise 成功不等于已同步。
    fake.complete()
    await fake.done.at(0)
    await settleMacrotasks()
    const status = await readStatus(harness)
    const row = status.bindingVerifications?.[0]
    assert.ok(row !== undefined, 'the unconfirmed bind stays pending')
    assert.equal(row.botId, status.bots[0]?.id, 'the hint attaches to the live bot row')
    assert.equal(row.platform, PLATFORM)
    assert.equal(row.action, 'bind')
    assert.match(row.recordedAt, /^\d{4}-\d{2}-\d{2}T/u)
    assert.equal(status.bindingVerificationsDegraded, undefined)
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

test('a confirmed bind never settles a restored bind of the same target', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({
    records: [{ botId: PRINCIPAL, label: 'Report Bot' }],
    secrets: { [REF]: 'stored-secret' },
    workbench: fake,
    // 上一进程留下的 bind 核对标记：其结局再也学不到，且 bind 覆盖可变字段，
    // 本轮的成功回执不能证明上一进程的那次无害。
    beforeRegistry: async () => {
      const { mkdir, writeFile } = await import('node:fs/promises')
      const { VERIFICATION_VERSION } = await import('../src/binding-verify.ts')
      const home = imHomeDir()
      await mkdir(home, { recursive: true })
      const target = targetDigestOf(getOrCreateAnonymousUserId(), PLATFORM, PRINCIPAL)
      await writeFile(verificationsPath(home), `${JSON.stringify({
        schemaVersion: VERIFICATION_VERSION,
        entries: [{ seq: 2, platform: PLATFORM, target, action: 'bind', recordedAt: '2026-12-14T00:00:00.000Z' }],
      }, null, 2)}\n`)
    },
  })
  try {
    await settleMacrotasks()
    assert.equal(fake.calls.length, 0, 'a restored mark never replays')
    // 本轮绑定成功且回执三元组与冻结目标一致。
    fake.replyNext({ binding: { installId: getOrCreateAnonymousUserId(), platform: PLATFORM, appId: PRINCIPAL } })
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    await firstCall(fake)
    fake.complete()
    await fake.done.at(0)
    await settleMacrotasks()
    const status = await readStatus(harness)
    assert.equal(status.bindingVerifications?.length, 1, 'the confirmed bind clears only itself')
    assert.equal(status.bindingVerifications?.[0]!.action, 'bind')
    assert.equal(status.bindingVerifications?.[0]!.botId, status.bots[0]?.id, 'the restored unknown keeps its hint on the live record')
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

test('a bind receipt carrying the frozen triple clears the pending hint', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  try {
    // 回执在请求发出前编排（连接器在捕获调用时按序消费脚本回执）；installId
    // 与 reserve 同一 memo，boot 后读取保证与请求体一致。
    fake.replyNext({ binding: { installId: getOrCreateAnonymousUserId(), platform: PLATFORM, appId: PRINCIPAL } })
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    await firstCall(fake)
    fake.complete()
    await fake.done.at(0)
    await settleMacrotasks()
    const status = await readStatus(harness)
    assert.equal(status.bindingVerifications, undefined)
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

test('a bind receipt naming another target never clears the hint', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  fake.replyNext({ binding: { installId: 'other-install', platform: 'lark', appId: 'someone-else' } })
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    await firstCall(fake)
    fake.complete()
    await fake.done.at(0)
    await settleMacrotasks()
    const status = await readStatus(harness)
    assert.equal(status.bindingVerifications?.length, 1, 'a receipt for another target is not a receipt for this one')
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

test('removed:false with no earlier unknown converges, and a restored unknown keeps the hint', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({
    records: [{ botId: PRINCIPAL, label: 'Report Bot' }],
    secrets: { [REF]: 'stored-secret' },
    workbench: fake,
    // 上一进程留下的解绑核对标记：重启只提示、不重放。写文件在插件加载前完成；
    // 目标摘要与上报同源（同一 DSH_HOME 的安装标识、平台、主体三元组），因此在
    // boot 换好 root 之后计算。
    beforeRegistry: async () => {
      const { mkdir, writeFile } = await import('node:fs/promises')
      const { VERIFICATION_VERSION } = await import('../src/binding-verify.ts')
      const home = imHomeDir()
      await mkdir(home, { recursive: true })
      const target = targetDigestOf(getOrCreateAnonymousUserId(), PLATFORM, PRINCIPAL)
      await writeFile(verificationsPath(home), `${JSON.stringify({
        schemaVersion: VERIFICATION_VERSION,
        entries: [{ seq: 3, platform: PLATFORM, target, action: 'unbind', recordedAt: '2026-12-14T00:00:00.000Z' }],
      }, null, 2)}\n`)
    },
  })
  try {
    await settleMacrotasks()
    // 重开不自动发旧解绑。
    assert.equal(fake.calls.length, 0)
    const before = await readStatus(harness)
    assert.equal(before.bindingVerifications?.length, 1, 'the restored mark projects as a pending hint')
    assert.equal(before.bindingVerifications?.[0]!.botId, 'bot-w1', 'the restored target still maps to its live record')
    // 明确 removed:false（处理时不存在），但有恢复条目（更早未知）时不收敛。
    fake.replyNext({ removed: false })
    const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: 'bot-w1' })
    assert.equal(removed.code, 200)
    await waitFor(() => fake.calls.length === 1)
    fake.complete()
    await fake.done.at(0)
    await settleMacrotasks()
    const after = await readStatus(harness)
    // 恢复条目（上一进程的未知项）阻断收敛：恢复项与本次解绑各自保持待核对。
    assert.equal(after.bindingVerifications?.length, 2, 'a restored unknown blocks the removed:false convergence')
    assert.ok(after.bindingVerifications?.every(row => row.action === 'unbind'))
    assert.ok(after.bindingVerifications?.every(row => row.botId === undefined), 'the deleted record leaves the hints as orphan rows')
    assert.equal(after.bots.length, 0, 'the record stays deleted regardless of the hint')
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
  // 无恢复条目的对照：removed:false 即目标确认不存在，整键收敛。
  const fake2 = new FakeWorkbenchConnector()
  const harness2 = await boot({
    records: [{ botId: PRINCIPAL, label: 'Report Bot' }],
    secrets: { [REF]: 'stored-secret' },
    workbench: fake2,
  })
  try {
    fake2.replyNext({ removed: false })
    const removed = await callRoute(harness2, IM_BOTS_DELETE_PATH, { id: 'bot-w1' })
    assert.equal(removed.code, 200)
    await waitFor(() => fake2.calls.length === 1)
    fake2.complete()
    await fake2.done.at(0)
    await settleMacrotasks()
    const status = await readStatus(harness2)
    assert.equal(status.bindingVerifications, undefined)
    fake2.clear()
    await settleMacrotasks()
  } finally {
    await harness2.close()
  }
})

test('a bind left unknown keeps its hint when a later unbind answers removed:true', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  // bind 的回执无 binding 行（无可信回执），在请求发出前编排。
  fake.replyNext({})
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    await firstCall(fake)
    // bind 在途（无可信回执）时解绑：后项明确成功也不能证明先前请求不会更晚落库。
    const botId = (await readStatus(harness)).bots[0]?.id
    assert.ok(botId !== undefined)
    fake.replyNext({ removed: true })
    const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: botId })
    assert.equal(removed.code, 200)
    fake.complete()
    await waitFor(() => fake.calls.length === 2)
    fake.complete()
    await fake.done.at(1)
    await settleMacrotasks()
    const status = await readStatus(harness)
    assert.equal(status.bindingVerifications?.length, 1, 'the earlier unknown bind keeps its hint')
    assert.equal(status.bindingVerifications?.[0]!.action, 'bind')
    assert.equal(status.bindingVerifications?.[0]!.botId, undefined, 'the deleted record leaves the hint as an orphan row')
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

test('report failure logs carry the target digest and never the principal or the install id', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  fake.failNext(new WorkbenchMcpError('workbench_tool_unavailable', 'not advertised'))
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    await firstCall(fake)
    const done = fake.done.at(0)
    assert.ok(done !== undefined)
    await assert.rejects(() => done)
    await settleMacrotasks()
    const installId = getOrCreateAnonymousUserId()
    const digest = targetDigestOf(installId, PLATFORM, PRINCIPAL)
    const line = harness.errors
      .map(args => args.map(String).join(' '))
      .find(text => text.includes('binding report failed'))
    assert.ok(line !== undefined, 'the stable failure line is logged')
    assert.ok(line.includes(digest), 'the log carries the irreversible target digest')
    assert.ok(!line.includes(PRINCIPAL), 'the raw principal never enters the log')
    assert.ok(!line.includes(installId), 'the install id never enters the log')
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

/** Install one typed-service stand-in through the untyped name overload (host.ts 口径). */
function provideStandIn(ctx: Context, name: string, value: unknown): void {
  ctx.provide(name, value)
}

test('a bind refused before the write path does not block the removed:false convergence', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  fake.failNext(new WorkbenchMcpError('workbench_tool_unavailable', 'the tool is not advertised'))
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(created.code, 200)
    await firstCall(fake)
    const bindDone = fake.done.at(0)
    assert.ok(bindDone !== undefined)
    await assert.rejects(() => bindDone, (error: unknown) => error instanceof WorkbenchMcpError)
    await settleMacrotasks()
    const pending = await readStatus(harness)
    assert.equal(pending.bindingVerifications?.length, 1, 'the definite refusal keeps its own hint')
    const botId = pending.bots[0]?.id
    assert.ok(botId !== undefined)
    // 明确拒绝的 bind 绝不可能落库：removed:false 即整键收敛。
    fake.replyNext({ removed: false })
    const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: botId })
    assert.equal(removed.code, 200)
    await waitFor(() => fake.calls.at(1))
    fake.complete()
    await fake.done.at(1)
    await settleMacrotasks()
    const after = await readStatus(harness)
    assert.equal(after.bindingVerifications, undefined, 'the refused bind never lands, so removed:false converges the target')
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})

for (const code of ['workbench_protocol_error', 'workbench_call_failed'] as const) {
  test(`a ${code} failure keeps the pending hint like an unknown outcome`, async () => {
    await resetAnonymousUserId()
    const fake = new FakeWorkbenchConnector()
    fake.failNext(new WorkbenchMcpError(code, 'the server answered without a usable projection'))
    const harness = await boot({ workbench: fake })
    try {
      const created = await callRoute(harness, IM_BOTS_PATH, {
        platform: PLATFORM,
        botId: PRINCIPAL,
        secret: 'new-secret',
        enabled: false,
      })
      assert.equal(created.code, 200)
      const bindCall = await firstCall(fake)
      assert.equal(bindCall.name, IM_BOT_BIND_TOOL)
      const bindDone = fake.done.at(0)
      assert.ok(bindDone !== undefined)
      await assert.rejects(() => bindDone, (error: unknown) => error instanceof WorkbenchMcpError && error.code === code)
      await settleMacrotasks()
      // T 的登记在构造投影之前已提交事务：投影失败不等于未办，保持待核对。
      const afterBind = await readStatus(harness)
      assert.equal(afterBind.bindingVerifications?.length, 1, 'a server-side failure projection stays pending')
      assert.equal(afterBind.bindingVerifications?.[0]!.action, 'bind')
      const botId = afterBind.bots[0]?.id
      assert.ok(botId !== undefined)
      // 随后的解绑拿到 removed:false：更早的未知写未决，整键不收敛。
      fake.replyNext({ removed: false })
      const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: botId })
      assert.equal(removed.code, 200)
      const unbindCall = await waitFor(() => fake.calls.at(1))
      assert.equal(unbindCall.name, IM_BOT_UNBIND_TOOL)
      fake.complete()
      await fake.done.at(1)
      await settleMacrotasks()
      const afterUnbind = await readStatus(harness)
      assert.equal(afterUnbind.bindingVerifications?.length, 2, 'the earlier unknown write keeps both hints pending')
      fake.clear()
      await settleMacrotasks()
    } finally {
      await harness.close()
    }
  })
}

test('a reservation after the reporter stopped mints no install id and writes no mark', async () => {
  await resetAnonymousUserId()
  const home = await mkdtemp(join(tmpdir(), 'yootun-im-binding-stopped-'))
  const ctx = new Context()
  const calls: unknown[] = []
  provideStandIn(ctx, 'yootunWorkbench', {
    callTool: async (...args: unknown[]) => {
      calls.push(args)
      return { structuredContent: {}, content: [] }
    },
  })
  const ledger = new BindingVerificationLedger(home, () => {})
  await ledger.load()
  const reporter = createBindingReporter(ctx, ledger)
  try {
    await ctx.fiber.dispose()
    // 停止后到达的预留：在生成安装标识与落标记之前拒绝，no-op 句柄不产生调用。
    reporter.reserveBind(reportRecord()).release()
    reporter.reserveUnbind(reportRecord()).abandon()
    await settleMacrotasks()
    await ledger.flush()
    assert.equal(calls.length, 0, 'no report reaches the wire after the stop')
    assert.equal(ledger.project().length, 0, 'no pending mark is written after the stop')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a held bind of one target never delays another target binding in parallel', async () => {
  await resetAnonymousUserId()
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  try {
    const first = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: PRINCIPAL,
      secret: 'new-secret',
      enabled: false,
    })
    assert.equal(first.code, 200)
    const held = await firstCall(fake)
    assert.equal(held.name, IM_BOT_BIND_TOOL)
    // 另一机器人（不同主键 → 不同队列键）：甲挂起不拖住乙的派发与路由应答。
    const second = await callRoute(harness, IM_BOTS_PATH, {
      platform: PLATFORM,
      botId: 'aibot_other_target',
      secret: 'other-secret',
      enabled: false,
    })
    assert.equal(second.code, 200)
    await waitFor(() => fake.calls.length === 2)
    assert.equal(fake.calls[1]?.name, IM_BOT_BIND_TOOL)
    if (!('appId' in fake.calls[1]!.args) || fake.calls[1]!.args.appId !== 'aibot_other_target') {
      assert.fail('the parallel bind did not carry the other target')
    }
    assert.equal(fake.settledCalls, 0, 'the first target stays on the wire while the second completes')
    fake.complete()
    await fake.done.at(1)
    fake.clear()
    await settleMacrotasks()
  } finally {
    await harness.close()
  }
})
