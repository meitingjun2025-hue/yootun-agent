/**
 * Workspace layout tests (`node --test`): principal-safe directory names, the
 * root/platform/bot derivation, effective `cwd` precedence, creation timing,
 * isolated creation failures, upsert precheck collisions, and the status
 * route's per-bot default path.
 * Run: `pnpm --filter @yootun/dsh-im-bots test`.
 * @module
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  botWorkspaceDir, compositionOf, effectiveCwd, imHomeDir, safeDirName,
  secretRefOf,
  type BotRecord,
} from '../src/registry.ts'
import { IM_BOTS_PATH, IM_STATUS_PATH } from '../src/routes.ts'
import { RouteResponse, boot, routeRequest, waitFor } from './support/host.ts'

/** Build a minimal registry record for a pure derivation. */
function record(input: Partial<BotRecord> = {}): BotRecord {
  return {
    id: 'bot-1',
    platform: 'platform',
    secretRef: credentialRef('YOOTUN_IM_SECRET_X'),
    label: 'Bot',
    enabled: true,
    createdAt: '2026-12-07T00:00:00.000Z',
    ...input,
  }
}

/** The composition defaults used by the pure derivation tests. */
const DEFAULTS = { agentPreset: 'standard', provider: 'provider', model: 'model', cwd: '/workspace-root', denyTools: [] }

test('safeDirName implements the cross-platform directory-name table', () => {
  const controlName = ['a', '\u0000', 'b', '\u007f', 'c'].join('')
  const cases: readonly [input: string, expected: string][] = [
    ['cli_a1b2c3d4e5f6g7h8', 'cli_a1b2c3d4e5f6g7h8'],
    ['a:b/c\\d*e?f"g<h>i|j', 'a_b_c_d_e_f_g_h_i_j'],
    ['name.', 'name'],
    ['name .', 'name'],
    ['  spaced  ', 'spaced'],
    ['a'.repeat(65), 'a'.repeat(64)],
    ['CON', '_CON'],
    ['con.txt', '_con.txt'],
    ['LPT1', '_LPT1'],
    [controlName, 'a_b_c'],
  ]
  for (const [input, expected] of cases) assert.equal(safeDirName(input), expected)
})

test('safeDirName truncates by code points and falls back to a digest for an empty name', () => {
  const surrogateBoundary = `${'a'.repeat(63)}😀😀`
  assert.equal(safeDirName(surrogateBoundary), `${'a'.repeat(63)}😀`)
  const empty = '///'
  const digest = createHash('sha256').update(empty, 'utf8').digest('hex').slice(0, 12)
  assert.equal(safeDirName(empty), `bot-${digest}`)
})

test('workspace derivation uses the configured root, platform and safe principal without I/O', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-bots-workspace-'))
  const missing = join(root, 'not-created')
  try {
    const bot = record({ appId: 'a:b' })
    assert.equal(botWorkspaceDir(bot, DEFAULTS), join('/workspace-root', 'platform', 'a_b'))
    assert.equal(effectiveCwd(bot, DEFAULTS), join('/workspace-root', 'platform', 'a_b'))
    assert.equal(botWorkspaceDir(bot, {}, { DSH_HOME: root }), join(imHomeDir({ DSH_HOME: root }), 'workspace', 'platform', 'a_b'))
    assert.equal(botWorkspaceDir(record({ id: 'fallback-id' }), DEFAULTS), join('/workspace-root', 'platform', 'fallback-id'))
    assert.equal(effectiveCwd(record({ composition: { cwd: '/explicit' } }), DEFAULTS), '/explicit')
    assert.equal(await stat(missing).then(() => true, () => false), false, 'derivation performs no filesystem I/O')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('compositionOf fills the derived directory only when the record has no cwd override', () => {
  const derived = compositionOf(record({ appId: 'a:b' }), DEFAULTS)
  assert.equal(derived.cwd, join('/workspace-root', 'platform', 'a_b'))
  const overridden = compositionOf(record({ composition: { cwd: '/explicit' } }), DEFAULTS)
  assert.equal(overridden.cwd, '/explicit')
})

test('boot creates every derived workspace directory and preserves the private mode', async (t) => {
  if (process.platform === 'win32') t.skip('directory mode bits are POSIX-only; Windows has no 0700 permission bits')
  const harness = await boot({
    records: [
      { id: 'bot-off-1', platform: 'wecom', botId: 'a:b', enabled: false, composition: undefined },
      { id: 'bot-off-2', platform: 'wecom', botId: 'a/b', enabled: false, composition: undefined },
    ],
  })
  try {
    const root = join(harness.root, 'yootun', 'im', 'workspace')
    const derived = join(root, 'wecom', 'a_b')
    await waitFor(async () => (await stat(derived).then(() => true, () => false)))
    const first = await stat(derived)
    const second = await stat(derived)
    assert.ok(first.isDirectory())
    assert.ok(second.isDirectory())
    assert.equal(first.mode & 0o777, 0o700, 'derived directories are private')
    assert.equal(second.mode & 0o777, 0o700, 'derived directories are private')
  } finally {
    await harness.close()
  }
})

test('upsert creates the committed record directory; explicit overrides stay untouched', async () => {
  const harness = await boot()
  try {
    const explicit = join(harness.root, 'explicit-workspace')
    const handler = harness.routes.get(IM_BOTS_PATH)
    assert.ok(handler !== undefined)
    const response = new RouteResponse()
    await handler(routeRequest({
      body: { platform: 'wecom', botId: 'a:b', secret: 'secret-1', composition: { cwd: explicit } },
    }), response)
    assert.equal(response.code, 200)
    assert.equal(await stat(explicit).then(() => true, () => false), false, 'the registry does not create an explicit override')
    const derived = await upsert(harness, { platform: 'wecom', botId: 'c/d', secret: 'secret-2', enabled: false })
    assert.equal(derived, 200)
    await waitFor(async () => (await stat(join(harness.root, 'yootun', 'im', 'workspace', 'wecom', 'c_d')).then(() => true, () => false)))
  } finally {
    await harness.close()
  }
})

test('mount recreates a derived directory and a blocked directory does not stop the mount or a peer', async () => {
  const harness = await boot({
    records: [
      { botId: 'aibot_demo' },
      { id: 'bot-w2', platform: 'wecom', botId: 'aibot_peer', secretRef: secretPeerRef(), label: 'Peer', enabled: false, composition: undefined },
    ],
    secrets: { [String(secretRef())]: 'secret-1', [String(secretPeerRef())]: 'secret-2' },
  })
  try {
    const target = join(harness.root, 'yootun', 'im', 'workspace', 'wecom', 'aibot_demo')
    await waitFor(() => harness.ctx.bots.some(bot => bot.id === 'wecom:aibot_demo'))
    await waitFor(async () => (await stat(target).then(() => true, () => false)))

    assert.equal(await upsert(harness, { id: 'bot-w1', platform: 'wecom', botId: 'aibot_demo', enabled: false }), 200)
    await rm(target, { recursive: true, force: true })
    await writeFile(target, 'blocked', 'utf8')
    assert.equal(await upsert(harness, { id: 'bot-w1', platform: 'wecom', botId: 'aibot_demo', secret: 'secret-1', enabled: true }), 200)
    await waitFor(() => harness.ctx.bots.some(bot => bot.id === 'wecom:aibot_demo'))
    assert.equal((await stat(target)).isFile(), true, 'mount continues after directory creation fails')

    const peer = join(harness.root, 'yootun', 'im', 'workspace', 'wecom', 'aibot_peer')
    assert.equal(await upsert(harness, { id: 'bot-w2', platform: 'wecom', botId: 'aibot_peer', secret: 'secret-2', enabled: false }), 200)
    assert.ok((await stat(peer)).isDirectory(), 'the peer directory is still created')
  } finally {
    await harness.close()
  }
})

test('upsert rejects a same-platform safe-name collision but allows itself and another platform', async () => {
  const harness = await boot()
  try {
    const handler = harness.routes.get(IM_BOTS_PATH)
    assert.ok(handler !== undefined)
    const created = new RouteResponse()
    await handler(routeRequest({ body: { platform: 'wecom', botId: 'a:b', secret: 'secret-1', enabled: false } }), created)
    assert.equal(created.code, 200)
    const id = (JSON.parse(created.body) as { bot: { id: string } }).bot.id
    assert.equal(await upsert(harness, { platform: 'wecom', botId: 'a/b', secret: 'secret-2', enabled: false }), 400)
    assert.equal(await upsert(harness, {
      id, platform: 'wecom', botId: 'a/b', secret: 'secret-new', enabled: false,
    }), 200)
    assert.equal(await upsert(harness, { platform: 'lark', appId: 'a:b', secret: 'secret-3', enabled: false }), 200)
  } finally {
    await harness.close()
  }
})

test('status rows carry the derived default even for an unknown platform and omit credentials', async () => {
  const harness = await boot({
    records: [
      { botId: 'aibot_demo' },
      { id: 'bot-unknown', platform: 'unknown', appId: 'a:b', enabled: false, composition: { cwd: '/explicit' } },
    ],
    secrets: { [String(secretRef())]: 'secret-1' },
  })
  try {
    const handler = harness.routes.get(IM_STATUS_PATH)
    assert.ok(handler !== undefined)
    const response = new RouteResponse()
    await handler(routeRequest({ method: 'GET' }), response)
    assert.equal(response.code, 200)
    const payload = JSON.parse(response.body) as { bots: { id: string; defaultCwd?: string; composition?: unknown }[] }
    const root = join(harness.root, 'yootun', 'im', 'workspace')
    assert.equal(payload.bots.find(row => row.id === 'bot-w1')?.defaultCwd, join(root, 'wecom', 'aibot_demo'))
    assert.equal(payload.bots.find(row => row.id === 'bot-unknown')?.defaultCwd, join(root, 'unknown', 'a_b'))
    assert.ok(!response.body.includes('secret-1'))
  } finally {
    await harness.close()
  }
})

/** The default record's credential reference. */
function secretRef(): ReturnType<typeof secretRefOf> {
  return secretRefOf('wecom', 'aibot_demo')
}

/** The peer record's credential reference. */
function secretPeerRef(): ReturnType<typeof secretRefOf> {
  return secretRefOf('wecom', 'aibot_peer')
}

/** Post one upsert body and answer its HTTP status. */
async function upsert(harness: Awaited<ReturnType<typeof boot>>, body: Record<string, unknown>): Promise<number> {
  const handler = harness.routes.get(IM_BOTS_PATH)
  assert.ok(handler !== undefined)
  const response = new RouteResponse()
  await handler(routeRequest({ body }), response)
  return response.code
}
