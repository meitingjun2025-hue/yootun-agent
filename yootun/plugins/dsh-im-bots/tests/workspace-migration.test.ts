/**
 * Legacy workspace migration tests (`node --test`): exact legacy-cwd matching,
 * registry write-back before the directory move, source and target failure
 * isolation, user-edited overrides, and serialization with concurrent upserts.
 * Run: `pnpm --filter @yootun/dsh-im-bots test`.
 * @module
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { botWorkspaceDir, defaultWorkspaceDir, imHomeDir, readRegistry, registryPath, secretRefOf, type BotRecord } from '../src/registry.ts'
import { IM_BOTS_PATH, IM_STATUS_PATH } from '../src/routes.ts'
import { RouteResponse, boot, routeRequest, waitFor } from './support/host.ts'

/** The principal of the legacy weixin record under test. */
const PRINCIPAL = 'ilink_legacy_bot'
/** The credential reference the legacy record resolves. */
const REF = secretRefOfValue()

/** Build the final segment of the legacy Weixin workspace directory. */
function legacyName(principal = PRINCIPAL): string {
  const digest = createHash('sha256').update(principal, 'utf8').digest('hex').slice(0, 16)
  return `weixin_${digest}`
}

/** The credential reference of the legacy principal. */
function secretRefOfValue() {
  return secretRefOf('weixin', PRINCIPAL)
}

/** The workspace root and legacy/target paths of one harness. */
function paths(root: string): { source: string; target: string } {
  const workspace = defaultWorkspaceDir({ DSH_HOME: root })
  return { source: join(workspace, legacyName()), target: join(workspace, 'weixin', PRINCIPAL) }
}

/** Seed one enabled legacy weixin record in the harness registry. */
function legacyRecord(composition: { cwd: string } | undefined): Partial<BotRecord> {
  return {
    id: 'bot-legacy',
    platform: 'weixin',
    botId: PRINCIPAL,
    secretRef: REF,
    label: 'Legacy',
    enabled: true,
    createdAt: '2026-12-07T00:00:00.000Z',
    ...(composition === undefined ? {} : { composition }),
  }
}

/** Seed a registry file directly under an explicit DSH home so migration and registry paths agree. */
async function seedRegistry(root: string, cwd?: string): Promise<void> {
  const home = imHomeDir({ DSH_HOME: root })
  await mkdir(home, { recursive: true })
  const document = { schemaVersion: 1, bots: [legacyRecord(cwd === undefined ? undefined : { cwd })] }
  await writeFile(registryPath(home), `${JSON.stringify(document, null, 2)}\n`, 'utf8')
}

/** Read one status row through the registered route. */
async function statusRow(harness: Awaited<ReturnType<typeof boot>>, id: string): Promise<{ defaultCwd?: string; composition?: unknown }> {
  const handler = harness.routes.get(IM_STATUS_PATH)
  assert.ok(handler !== undefined)
  const response = new RouteResponse()
  await handler(routeRequest({ method: 'GET' }), response)
  assert.equal(response.code, 200)
  const payload = JSON.parse(response.body) as { bots: { id: string; defaultCwd?: string; composition?: unknown }[] }
  return payload.bots.find(row => row.id === id) ?? {}
}

/** Post one upsert body and answer its HTTP status. */
async function upsert(harness: Awaited<ReturnType<typeof boot>>, body: Record<string, unknown>): Promise<number> {
  const handler = harness.routes.get(IM_BOTS_PATH)
  assert.ok(handler !== undefined)
  const response = new RouteResponse()
  await handler(routeRequest({ body }), response)
  return response.code
}

test('an exact legacy cwd is deleted from the registry and its directory moves before mounting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-migration-'))
  const home = imHomeDir({ DSH_HOME: root })
  const route = paths(root)
  try {
    await mkdir(route.source, { recursive: true, mode: 0o700 })
    await writeFile(join(route.source, 'user-file.txt'), 'kept', 'utf8')
    await seedRegistry(root, route.source)
    const harness = await boot({
      env: { DSH_HOME: root },
      secrets: { [String(REF)]: 'weixin-secret' },
    })
    try {
      await waitFor(async () => {
        const migrated = await readRegistry(home)
        return migrated.bots.find(record => record.id === 'bot-legacy')?.composition?.cwd === undefined
      })
      // 目录移动发生在注册表提交之后（两步不是同一事务）：等移动落地再核对。
      await waitFor(async () => {
        const sourceGone = await stat(route.source).then(() => false, () => true)
        const kept = await readFile(join(route.target, 'user-file.txt'), 'utf8').then(() => true, () => false)
        return sourceGone && kept
      })
      const file = await readRegistry(home)
      const row = file.bots.find(record => record.id === 'bot-legacy')
      assert.ok(row !== undefined)
      assert.deepEqual(row.composition, {})
      assert.equal(await stat(route.source).then(() => true, () => false), false, 'the legacy directory is gone')
      assert.equal(await readFile(join(route.target, 'user-file.txt'), 'utf8'), 'kept')
      assert.equal((await statusRow(harness, 'bot-legacy')).defaultCwd, route.target)
    } finally {
      await harness.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a user-edited cwd and a non-legacy record keep their overrides and files', async () => {
  const harness = await boot({
    records: [
      { id: 'bot-edited', platform: 'weixin', botId: PRINCIPAL, secretRef: REF, label: 'Edited', enabled: false, createdAt: '2026-12-07T00:00:00.000Z', composition: { cwd: '/custom/edited' } },
      { id: 'bot-wecom', platform: 'wecom', botId: 'aibot_old', secretRef: secretRefOf('wecom', 'aibot_old'), label: 'Wecom', enabled: false, createdAt: '2026-12-07T00:00:00.000Z', composition: undefined },
    ],
  })
  try {
    const home = imHomeDir({ DSH_HOME: harness.root })
    const file = await readRegistry(home)
    assert.equal(file.bots.find(record => record.id === 'bot-edited')?.composition?.cwd, '/custom/edited')
    assert.equal(file.bots.find(record => record.id === 'bot-wecom')?.composition, undefined)
    assert.equal(await stat('/custom/edited').then(() => true, () => false), false)
  } finally {
    await harness.close()
  }
})

test('an absent legacy source still loses the override and the derived target is created', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-migration-'))
  const route = paths(root)
  try {
    await seedRegistry(root, route.source)
    const harness = await boot({
      env: { DSH_HOME: root },
      secrets: { [String(REF)]: 'weixin-secret' },
    })
    try {
      await waitFor(() => harness.ctx.bots.some(bot => bot.id.startsWith('weixin:')))
      const home = imHomeDir({ DSH_HOME: root })
      const file = await readRegistry(home)
      assert.deepEqual(file.bots.find(record => record.id === 'bot-legacy')?.composition, {})
      assert.equal((await stat(route.target)).isDirectory(), true)
      assert.equal(await stat(route.source).then(() => true, () => false), false)
    } finally {
      await harness.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an existing target stays untouched and migration warns while retaining the source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-migration-'))
  const route = paths(root)
  try {
    await mkdir(route.source, { recursive: true })
    await writeFile(join(route.source, 'old.txt'), 'old', 'utf8')
    await mkdir(route.target, { recursive: true })
    await writeFile(join(route.target, 'new.txt'), 'new', 'utf8')
    await seedRegistry(root, route.source)
    const harness = await boot({
      env: { DSH_HOME: root },
      secrets: { [String(REF)]: 'weixin-secret' },
    })
    try {
      await waitFor(() => harness.warns.some(args => {
        const line = args.map(String).join(' ')
        return line.includes(route.target) && line.includes(route.source) && line.includes('already exists')
      }))
      assert.equal(await readFile(join(route.source, 'old.txt'), 'utf8'), 'old')
      assert.equal(await readFile(join(route.target, 'new.txt'), 'utf8'), 'new')
    } finally {
      await harness.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a blocked target parent preserves the source and logs the move failure without stopping boot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-migration-'))
  const route = paths(root)
  try {
    await mkdir(route.source, { recursive: true })
    await writeFile(join(route.source, 'user.txt'), 'kept', 'utf8')
    await mkdir(defaultWorkspaceDir({ DSH_HOME: root }), { recursive: true })
    await writeFile(join(defaultWorkspaceDir({ DSH_HOME: root }), 'weixin'), 'blocker', 'utf8')
    await seedRegistry(root, route.source)
    const harness = await boot({
      env: { DSH_HOME: root },
      secrets: { [String(REF)]: 'weixin-secret' },
    })
    try {
      await waitFor(() => harness.ctx.bots.some(bot => bot.id.startsWith('weixin:')))
      await waitFor(() => harness.errors.some(args => {
        const line = args.map(String).join(' ')
        return line.includes('bot-legacy') && line.includes('weixin') && line.includes(route.source) && line.includes('failed')
      }))
      assert.equal(await readFile(join(route.source, 'user.txt'), 'utf8'), 'kept')
      const home = imHomeDir({ DSH_HOME: root })
      const file = await readRegistry(home)
      assert.deepEqual(file.bots.find(record => record.id === 'bot-legacy')?.composition, {})
    } finally {
      await harness.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('migration is serialized with an upsert and preserves both committed records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-migration-'))
  const route = paths(root)
  try {
    await seedRegistry(root, route.source)
    const harness = await boot({
      env: { DSH_HOME: root },
      secrets: { [String(REF)]: 'weixin-secret', [String(secretRefOf('weixin', 'ilink_new_bot'))]: 'weixin-new' },
      slowSetMs: 25,
    })
    try {
      const created = await upsert(harness, {
        platform: 'weixin', botId: 'ilink_new_bot', secret: 'weixin-new', enabled: true,
      })
      assert.equal(created, 200)
      const home = imHomeDir({ DSH_HOME: root })
      await waitFor(async () => (await readRegistry(home)).bots.length === 2)
      await waitFor(() => harness.ctx.bots.filter(bot => bot.id.startsWith('weixin:')).length === 2)
      const file = await readRegistry(home)
      assert.deepEqual(file.bots.map(record => record.composition), [{}, undefined])
      assert.equal((await stat(route.target)).isDirectory(), true)
      assert.equal((await stat(botWorkspaceDir(file.bots[1]!, { cwd: defaultWorkspaceDir({ DSH_HOME: root }) }))).isDirectory(), true)
    } finally {
      await harness.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a second startup over a migrated registry neither moves nor rewrites it', async () => {
  const firstRoot = await mkdtemp(join(tmpdir(), 'yootun-im-migration-first-'))
  const secondRoot = await mkdtemp(join(tmpdir(), 'yootun-im-migration-second-'))
  const legacySource = join(defaultWorkspaceDir({ DSH_HOME: firstRoot }), legacyName())
  await mkdir(legacySource, { recursive: true })
  await writeFile(join(legacySource, 'user-file.txt'), 'kept', 'utf8')
  await seedRegistry(firstRoot, legacySource)
  const firstHarness = await boot({
    env: { DSH_HOME: firstRoot },
    secrets: { [String(REF)]: 'weixin-secret' },
  })
  try {
    await waitFor(() => firstHarness.ctx.bots.some(bot => bot.id.startsWith('weixin:')))
    await cp(firstRoot, secondRoot, { recursive: true })
  } finally {
    await firstHarness.close()
  }
  const secondHarness = await boot({
    env: { DSH_HOME: secondRoot },
    secrets: { [String(REF)]: 'weixin-secret' },
  })
  try {
    await waitFor(() => secondHarness.ctx.bots.some(bot => bot.id.startsWith('weixin:')))
    const home = imHomeDir({ DSH_HOME: secondRoot })
    const file = await readRegistry(home)
    assert.deepEqual(file.bots.find(record => record.id === 'bot-legacy')?.composition, {})
    const route = paths(secondRoot)
    assert.equal((await stat(route.target)).isDirectory(), true)
    assert.equal(await readFile(join(route.target, 'user-file.txt'), 'utf8'), 'kept')
    assert.equal(await stat(route.source).then(() => true, () => false), false)
  } finally {
    await secondHarness.close()
    await rm(secondRoot, { recursive: true, force: true })
  }
})
