/**
 * Binding-verification ledger tests (`node --test`): the restart load races an
 * addition without colliding orders, restores hint without replaying, degrades
 * on an unreadable or unwritable mirror, and clears only matching entries.
 * Run: `pnpm --filter @yootun/dsh-im-bots test`.
 * @module
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BindingVerificationLedger, parseVerifications, targetDigestOf, verificationsPath, VERIFICATION_VERSION } from '../src/binding-verify.ts'

/** Build one isolated ledger home. */
async function ledgerHome(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'yootun-im-verifications-'))
}

/** Write one verification-marks file with the given rows. */
async function seedMarks(dir: string, rows: { seq: number; platform: string; target: string; action: 'bind' | 'unbind' }[]): Promise<void> {
  const file = { schemaVersion: VERIFICATION_VERSION, entries: rows.map(row => ({ ...row, recordedAt: '2026-12-15T00:00:00.000Z' })) }
  await writeFile(verificationsPath(dir), `${JSON.stringify(file, null, 2)}\n`)
}

test('an addition racing the boot load orders behind the restored rows without colliding', async () => {
  const dir = await ledgerHome()
  const restoredTarget = targetDigestOf('install-a', 'wecom', 'aibot_restored')
  await seedMarks(dir, [{ seq: 5, platform: 'wecom', target: restoredTarget, action: 'bind' }])
  const ledger = new BindingVerificationLedger(dir, (message) => { assert.fail(`no degradation expected: ${message}`) })
  // apply 期同步排队 load；首个预留（写链内 add）在读文件落定前到达——两者同链，
  // add 排在 load 之后：seq 从恢复上限之后分配，不与恢复条目撞号。
  const loaded = ledger.load()
  const addition = ledger.add({ platform: 'lark', target: targetDigestOf('install-a', 'lark', 'cli_new'), action: 'bind' })
  await loaded
  await addition.persisted
  const rows = ledger.project()
  assert.equal(rows.length, 2)
  assert.equal(rows[0]!.target, restoredTarget, 'the restored row sorts first')
  assert.equal(rows[1]!.action, 'bind')
  assert.equal(ledger.pending, true)
  assert.equal(ledger.hasRestored(restoredTarget), true)
  const stored = JSON.parse(await readFile(verificationsPath(dir), 'utf8')) as { entries: { seq: number }[] }
  assert.deepEqual(stored.entries.map(entry => entry.seq), [5, 6], 'the fresh row draws the order above the restored maximum')
  await rm(dir, { recursive: true, force: true })
})

test('a missing file loads nothing and keeps the ledger healthy', async () => {
  const dir = await ledgerHome()
  const ledger = new BindingVerificationLedger(dir, () => { assert.fail('no degradation expected') })
  await ledger.load()
  assert.equal(ledger.pending, false)
  assert.equal(ledger.degraded, false)
  await rm(dir, { recursive: true, force: true })
})

test('an unreadable mirror degrades to an empty ledger and additions still project', async () => {
  const dir = await ledgerHome()
  await writeFile(verificationsPath(dir), 'not json')
  const log: string[] = []
  const ledger = new BindingVerificationLedger(dir, message => { log.push(message) })
  await ledger.load()
  assert.equal(ledger.degraded, true)
  assert.equal(ledger.pending, false)
  const addition = ledger.add({ platform: 'wecom', target: targetDigestOf('install-a', 'wecom', 'aibot_x'), action: 'unbind' })
  await addition.persisted
  assert.equal(ledger.project().length, 1, 'a degraded mirror does not stop the in-memory authority')
  assert.ok(log[0]!.includes('unreadable'))
  await rm(dir, { recursive: true, force: true })
})

test('a foreign schemaVersion degrades instead of guessing', async () => {
  const dir = await ledgerHome()
  // v1 文件的 target 摘要只有平台与主体（v2 起覆盖完整三元组）：旧值无法迁移，
  // 按版本不符降级为通用核对提示，不猜测对应关系。
  await writeFile(verificationsPath(dir), JSON.stringify({ schemaVersion: 1, entries: [] }))
  const ledger = new BindingVerificationLedger(dir, () => {})
  await ledger.load()
  assert.equal(ledger.degraded, true)
  assert.equal(ledger.pending, false)
  await rm(dir, { recursive: true, force: true })
})

test('a mirror write failure degrades once and never rejects the addition', async () => {
  const dir = await ledgerHome()
  // 镜像路径被同名目录占位：原子替换的 rename 必败（写故障注入）。
  await mkdir(verificationsPath(dir), { recursive: true })
  const log: string[] = []
  const ledger = new BindingVerificationLedger(dir, message => { log.push(message) })
  const addition = ledger.add({ platform: 'wecom', target: targetDigestOf('install-a', 'wecom', 'aibot_x'), action: 'bind' })
  await addition.persisted
  assert.equal(ledger.degraded, true)
  assert.equal(ledger.project().length, 1)
  await rm(dir, { recursive: true, force: true })
})

test('clear drops only the entries matching the predicate and mirrors the removal', async () => {
  const dir = await ledgerHome()
  const ledger = new BindingVerificationLedger(dir, () => { assert.fail('no degradation expected') })
  await ledger.load()
  const first = ledger.add({ platform: 'wecom', target: targetDigestOf('install-a', 'wecom', 'aibot_a'), action: 'bind' })
  const second = ledger.add({ platform: 'wecom', target: targetDigestOf('install-a', 'wecom', 'aibot_b'), action: 'unbind' })
  await first.persisted
  await second.persisted
  await ledger.clear(entry => entry.id === first.id)
  const rows = ledger.project()
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.platform, 'wecom')
  assert.equal(rows[0]!.action, 'unbind')
  const stored = parseVerifications(await readFile(verificationsPath(dir), 'utf8'))
  assert.equal(stored.length, 1)
  assert.equal(stored[0]!.action, 'unbind')
  await rm(dir, { recursive: true, force: true })
})

test('hasRestored answers only for restored rows and survives later additions of the same target', async () => {
  const dir = await ledgerHome()
  const target = targetDigestOf('install-a', 'wecom', 'aibot_restored')
  await seedMarks(dir, [{ seq: 1, platform: 'wecom', target, action: 'unbind' }])
  const ledger = new BindingVerificationLedger(dir, () => {})
  await ledger.load()
  assert.equal(ledger.hasRestored(target), true)
  assert.equal(ledger.hasRestored(targetDigestOf('install-b', 'lark', 'cli_other')), false)
  const addition = ledger.add({ platform: 'wecom', target, action: 'bind' })
  await addition.persisted
  assert.equal(ledger.hasRestored(target), true, 'a fresh row does not turn a restored unknown into a known outcome')
  await rm(dir, { recursive: true, force: true })
})

test('the target digest separates installation identities and never leaks its inputs', () => {
  const a = targetDigestOf('install-a', 'wecom', 'cli_x')
  assert.equal(a, targetDigestOf('install-a', 'wecom', 'cli_x'), 'the same triple reads one stable digest')
  assert.notEqual(a, targetDigestOf('install-b', 'wecom', 'cli_x'), 'another installation identity is another target')
  assert.notEqual(a, targetDigestOf('install-a', 'lark', 'cli_x'))
  assert.notEqual(a, targetDigestOf('install-a', 'wecom', 'cli_y'))
  assert.match(a, /^[0-9a-f]{16}$/u)
  for (const input of ['install-a', 'wecom', 'cli_x']) {
    assert.ok(!a.includes(input), 'the digest never carries an input value')
  }
})

test('parseVerifications rejects malformed documents with a stable error', () => {
  const version = String(VERIFICATION_VERSION)
  assert.throws(() => parseVerifications('['), /not valid JSON/u)
  assert.throws(() => parseVerifications('[]'), /not a JSON object/u)
  assert.throws(() => parseVerifications(`{"schemaVersion":${version}}`), /no entries array/u)
  assert.throws(() => parseVerifications(JSON.stringify({ schemaVersion: VERIFICATION_VERSION, entries: [{ seq: 1 }] })), /malformed entry/u)
  assert.throws(() => parseVerifications(JSON.stringify({ schemaVersion: VERIFICATION_VERSION, entries: [{ seq: 1, platform: 'wecom', target: 'zz', action: 'bind', recordedAt: 't' }] })), /malformed entry/u)
})

test('an unreadable mirror keeps degrading across an unrelated write and a restart without being overwritten', async () => {
  const dir = await ledgerHome()
  await writeFile(verificationsPath(dir), '{')
  try {
    const first = new BindingVerificationLedger(dir, () => {})
    await first.load()
    assert.equal(first.degraded, true, 'the unreadable mirror degrades at load')
    // 无关目标的写入与清理照常结算（内存权威不受影响），但不得触碰盘上不可读内容。
    const other = first.add({ platform: 'wecom', target: '1234567890abcdef', action: 'bind' })
    await other.persisted
    await first.clear(row => row.id === other.id)
    assert.equal(await readFile(verificationsPath(dir), 'utf8'), '{', 'the unreadable file is kept: its evidence is lost to parsing, not to overwriting')
    const second = new BindingVerificationLedger(dir, () => {})
    await second.load()
    assert.equal(second.degraded, true, 'the degradation survives a restart')
    assert.equal(second.project().length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a foreign schemaVersion keeps the file byte-identical across writes and degrades after a restart', async () => {
  const dir = await ledgerHome()
  const foreign = `${JSON.stringify({ schemaVersion: VERIFICATION_VERSION + 1, entries: [{ seq: 4 }] })}\n`
  await writeFile(verificationsPath(dir), foreign)
  try {
    const ledger = new BindingVerificationLedger(dir, () => {})
    await ledger.load()
    assert.equal(ledger.degraded, true, 'an unrecognizable newer version degrades instead of guessing')
    const addition = ledger.add({ platform: 'wecom', target: '1234567890abcdef', action: 'unbind' })
    await addition.persisted
    await ledger.clear(row => row.id === addition.id)
    assert.equal(await readFile(verificationsPath(dir), 'utf8'), foreign, 'the foreign-version file is never overwritten: its rows stay readable to that version')
    const restored = new BindingVerificationLedger(dir, () => {})
    await restored.load()
    assert.equal(restored.degraded, true, 'the foreign version keeps degrading after a restart')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
