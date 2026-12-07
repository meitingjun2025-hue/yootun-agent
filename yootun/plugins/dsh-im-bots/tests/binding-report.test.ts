/**
 * Binding-aggregation tests (`node --test`): pure request bodies, successful
 * bind/unbind reporting, failure isolation, connector absence, pending reports,
 * and disposal of an in-flight report.
 * Run: `pnpm --filter @yootun/dsh-im-bots test`.
 * @module
 */
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { WorkbenchMcpError } from '@yootun/dsh-workbench-mcp'
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { mutateRegistry, readRegistry, registryPath } from '../src/registry.ts'
import { secretRefOf } from '../src/registry.ts'
import {
  IM_BOTS_WORKBENCH_CALLER, IM_BOTS_WORKBENCH_DOMAIN, IM_BOT_BIND_TOOL, IM_BOT_UNBIND_TOOL,
  bindReportOf, unbindReportOf,
} from '../src/binding-report.ts'
import { IM_BOTS_DELETE_PATH, IM_BOTS_PATH } from '../src/routes.ts'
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
