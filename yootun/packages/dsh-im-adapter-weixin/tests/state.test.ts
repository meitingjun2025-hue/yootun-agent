/**
 * state 用例（设计规格 5.5）：缺文件、损坏文件、未知 `schemaVersion`、
 * `botIdDigest` 不一致时以空状态启动；`tokenDigest` 变化清游标与上下文凭证、
 * 保留去重列表；`seenLimit` / `contextLimit` 裁剪；`seq` 单调保护（精确
 * `BigInt` 比较，含超出安全整数的值；脏 `seq` 忽略整次更新；无 `seq` 按消息
 * 时间）；原子写后文件可读且不含 token 明文。运行：
 * `pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { createHash } from 'node:crypto'
import { WeixinState } from '../src/state.ts'

/** The error and warn lines the cases assert on. */
interface RecordingLogger {
  errors: string[]
  warns: string[]
  error: (format: string, ...values: unknown[]) => void
  warn: (format: string, ...values: unknown[]) => void
}

/** A logger that records instead of printing. */
function recordingLogger(): RecordingLogger {
  const errors: string[] = []
  const warns: string[] = []
  return {
    errors,
    warns,
    error: (format: string, ...values: unknown[]) => { errors.push(`${format} ${values.join(' ')}`) },
    warn: (format: string, ...values: unknown[]) => { warns.push(`${format} ${values.join(' ')}`) },
  }
}

/** The default options of one bot under a temporary state directory. */
function optionsOf(root: string, overrides: Partial<Parameters<typeof WeixinState.open>[0]> = {}): Parameters<typeof WeixinState.open>[0] {
  return {
    botId: 'ilink_bot_demo',
    token: 'token-1',
    dir: root,
    seenLimit: 1000,
    contextLimit: 100,
    logger: recordingLogger(),
    ...overrides,
  }
}

/** The state file path of one bot under `root`. */
function fileOf(root: string, botId = 'ilink_bot_demo'): string {
  return join(root, `${createHash('sha256').update(botId).digest('hex').slice(0, 16)}.json`)
}

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** One temporary state root, cleaned up after the test. */
async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'yootun-weixin-state-'))
  roots.push(root)
  return root
}

test('a missing file starts empty and a flush writes a readable document without the token', async () => {
  const root = await tempRoot()
  const state = await WeixinState.open(optionsOf(root))
  assert.equal(state.cursor, '')
  assert.equal(state.hasSeen('m1'), false)
  state.markCursor('cursor-a')
  state.markSeen(['m1', 'm2'])
  state.rememberContextToken('user_u1', 'ctx-token', '100', 1_765_000_000_000)
  await state.flush()
  const raw = await readFile(fileOf(root), 'utf8')
  const document = JSON.parse(raw) as Record<string, unknown>
  assert.equal(document.schemaVersion, 1)
  assert.equal(document.cursor, 'cursor-a')
  assert.deepEqual(document.seenMessageIds, ['m1', 'm2'])
  const tokens = document.contextTokens as Record<string, { token: string; seq: string }>
  assert.equal(tokens.user_u1?.token, 'ctx-token')
  assert.equal(tokens.user_u1?.seq, '100')
  assert.ok(!raw.includes('token-1'), 'the file never carries the bot token itself')
  assert.ok(Array.isArray(document.contextOrder) && (document.contextOrder as string[]).includes('user_u1'))
  // 幂等：无变更的 flush 不再写盘（dirty 清零）。
  await state.flush()
})

test('a damaged file, an unknown schemaVersion or a foreign botIdDigest starts empty with an error', async () => {
  for (const payload of ['{not json', JSON.stringify({ schemaVersion: 2 }), JSON.stringify({ schemaVersion: 1, botIdDigest: 'foreign' })]) {
    const root = await tempRoot()
    await writeFile(fileOf(root), payload, 'utf8')
    const logger = recordingLogger()
    const state = await WeixinState.open(optionsOf(root, { logger }))
    assert.equal(state.cursor, '', payload)
    assert.equal(state.hasSeen('anything'), false, payload)
    assert.ok(logger.errors.length > 0, `the damage is reported as an error for ${payload}`)
  }
})

test('a rotated token clears the cursor and the context tokens, keeps the seen list and writes the new digest back', async () => {
  const root = await tempRoot()
  const first = await WeixinState.open(optionsOf(root))
  first.markCursor('cursor-old')
  first.markSeen(['m1', 'm2'])
  first.rememberContextToken('user_u1', 'ctx-old', '10', 1000)
  await first.flush()
  // 同一 botId、不同 token 重启：游标与上下文清空，去重列表保留。
  const second = await WeixinState.open(optionsOf(root, { token: 'token-2' }))
  assert.equal(second.cursor, '')
  assert.equal(second.contextTokenFor('user_u1'), undefined)
  assert.equal(second.hasSeen('m1'), true)
  assert.equal(second.hasSeen('m2'), true)
  // 新摘要在下一次 flush 写回文件（设计规格 5.5）。
  await second.flush()
  const document = JSON.parse(await readFile(fileOf(root), 'utf8')) as { tokenDigest: string }
  assert.equal(document.tokenDigest, createHash('sha256').update('token-2').digest('hex').slice(0, 12))
})

test('stored context-token entries with malformed seq or time values are dropped at load, not thrown at', async () => {
  const root = await tempRoot()
  const first = await WeixinState.open(optionsOf(root))
  first.rememberContextToken('u_ok', 't_ok', '100', 1000)
  await first.flush()
  // 手工改写文件：注入不可信条目（数字 seq、非十进制字符串 seq、负时间）。
  const file = fileOf(root)
  const document = JSON.parse(await readFile(file, 'utf8')) as { contextTokens: Record<string, unknown> }
  document.contextTokens.u_num = { token: 't_num', seq: 123, messageTimeMs: 1000 }
  document.contextTokens.u_dirty = { token: 't_dirty', seq: 'abc-1', messageTimeMs: 1000 }
  document.contextTokens.u_neg = { token: 't_neg', seq: null, messageTimeMs: -5 }
  document.contextTokens.u_missing = { token: 't_missing' }
  await writeFile(file, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
  const second = await WeixinState.open(optionsOf(root))
  assert.equal(second.contextTokenFor('u_ok'), 't_ok', 'the well-formed entry survives')
  assert.equal(second.contextTokenFor('u_num'), undefined, 'a numeric seq drops the entry')
  assert.equal(second.contextTokenFor('u_dirty'), undefined, 'a non-decimal seq drops the entry')
  assert.equal(second.contextTokenFor('u_neg'), undefined, 'a negative time drops the entry')
  assert.equal(second.contextTokenFor('u_missing'), undefined, 'an entry without a time value drops')
  // 后续 BigInt 单调比较不会因脏条目抛错：更大的 seq 正常覆盖。
  second.rememberContextToken('u_ok', 't_newer', '9007199254740993', 2000)
  assert.equal(second.contextTokenFor('u_ok'), 't_newer')
})

test('the seen list and the context tokens are trimmed to their limits', async () => {
  const root = await tempRoot()
  const state = await WeixinState.open(optionsOf(root, { seenLimit: 3, contextLimit: 2 }))
  state.markSeen(['m1', 'm2', 'm3', 'm4', 'm5'])
  assert.equal(state.hasSeen('m1'), false, 'the oldest ids leave first')
  assert.equal(state.hasSeen('m2'), false)
  assert.equal(state.hasSeen('m3'), true)
  assert.equal(state.hasSeen('m5'), true)
  state.rememberContextToken('u1', 't1', '1', 1)
  state.rememberContextToken('u2', 't2', '2', 2)
  state.rememberContextToken('u3', 't3', '3', 3)
  assert.equal(state.contextTokenFor('u1'), undefined, 'the FIFO head leaves first')
  assert.equal(state.contextTokenFor('u2'), 't2')
  assert.equal(state.contextTokenFor('u3'), 't3')
})

test('the seq monotonic guard compares exactly, ignores dirty seqs and falls back to the message time', async () => {
  const root = await tempRoot()
  const state = await WeixinState.open(optionsOf(root))
  // 超出安全整数范围的精确比较。
  state.rememberContextToken('u1', 'old', '9007199254740993', 1000)
  state.rememberContextToken('u1', 'newer', '9007199254740994', 1001)
  assert.equal(state.contextTokenFor('u1'), 'newer')
  // 相同或更旧的 seq 忽略。
  state.rememberContextToken('u1', 'duplicate', '9007199254740994', 1002)
  assert.equal(state.contextTokenFor('u1'), 'newer')
  state.rememberContextToken('u1', 'older', '9007199254740992', 1003)
  assert.equal(state.contextTokenFor('u1'), 'newer')
  // 更大的 seq 覆盖。
  state.rememberContextToken('u1', 'largest', '9007199254740995', 999)
  assert.equal(state.contextTokenFor('u1'), 'largest')
  // 存在但解析失败的 seq：忽略整次更新（设计规格 5.5）。
  state.rememberContextToken('u1', 'dirty', 'not-a-number', 2000)
  assert.equal(state.contextTokenFor('u1'), 'largest')
  // 无 seq 时按消息时间：更大或相等覆盖，更旧忽略。
  state.rememberContextToken('u2', 'timed', undefined, 5000)
  state.rememberContextToken('u2', 'newer-time', undefined, 6000)
  assert.equal(state.contextTokenFor('u2'), 'newer-time')
  state.rememberContextToken('u2', 'older-time', undefined, 5999)
  assert.equal(state.contextTokenFor('u2'), 'newer-time')
  state.rememberContextToken('u2', 'equal-time', undefined, 6000)
  assert.equal(state.contextTokenFor('u2'), 'equal-time')
  // 无 seq 且无时间：覆盖（后来的消息一般是更新的）。
  state.rememberContextToken('u2', 'no-meta', undefined, undefined)
  assert.equal(state.contextTokenFor('u2'), 'no-meta')
  // 空用户或空 token 不记录。
  state.rememberContextToken('', 't', '1', 1)
  state.rememberContextToken('u3', '', '1', 1)
  assert.equal(state.contextTokenFor('u3'), undefined)
})

test('a state directory that cannot be created runs without persistence', async () => {
  const root = await tempRoot()
  // 占位文件挡住目录路径：mkdir 失败 → 无持久化运行，连接不中断（open 不抛）。
  await writeFile(join(root, 'blocked'), 'x', 'utf8')
  const logger = recordingLogger()
  const state = await WeixinState.open(optionsOf(join(root, 'blocked', 'inner'), { logger }))
  assert.ok(logger.errors.some(line => line.includes('state directory')))
  state.markCursor('c')
  state.markSeen(['m'])
  await state.flush()
  // flush 静默（不抛），状态留在内存。
  assert.equal(state.cursor, 'c')
  assert.equal(state.hasSeen('m'), true)
})

test('a persisted document survives a reload with cursor, seen list and context tokens intact', async () => {
  const root = await tempRoot()
  const first = await WeixinState.open(optionsOf(root))
  first.markCursor('cursor-x')
  first.markSeen(['m1'])
  first.rememberContextToken('user_u1', 'ctx-token', '9007199254740993', 1_765_000_000_000)
  await first.flush()
  const second = await WeixinState.open(optionsOf(root))
  assert.equal(second.cursor, 'cursor-x')
  assert.equal(second.hasSeen('m1'), true)
  assert.equal(second.contextTokenFor('user_u1'), 'ctx-token')
})
