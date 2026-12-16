/**
 * 本地暂存测试：正常落盘、幂等与并发合并、TTL、限额、IM 接入错误映射、
 * 磁盘失败与服务端清理。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import { createHash, randomUUID } from 'node:crypto'
import { readStaged, sessionDigest, stageMedia, sweepStaging, StagingIndex } from '../src/stage.ts'
import type { ImMediaFileItem } from '@deepseek-ai/dsh-im'
import { MediaWorkflowError } from '../src/errors.ts'

const chat = brandString<ImChatKey>('bot:chat-1')
const session = 'session-1'

/** A structured access error shaped like the IM host's ImError. */
class AccessError extends Error {
  readonly code = 'access'
}

/**
 * Build one admitted image item.
 * @param overrides - item fields to replace.
 * @returns an IM media admission result.
 */
function imageItem(overrides: Partial<Omit<ImMediaFileItem, 'data'>> = {}): ImMediaFileItem {
  return {
    ref: {
      message: brandString<Branded<'ImMessageKey'>>('bot:chat-1|message-12'),
      chat,
      seq: 12,
      index: 1,
      kind: 'image',
      src: 'https://media.example.test/photo.png',
      name: 'photo.png',
    },
    mime: 'image/png',
    bytes: 3,
    data: new Uint8Array([1, 2, 3]),
    ...overrides,
  }
}

/** Build an admission result that reaches the handler but carries no plaintext. */
function missingDataImage(): ImMediaFileItem {
  const item = imageItem()
  delete item.data
  return item
}

/**
 * Create a fake media store backed by a mutable outcome.
 * @param outcome - the current result or error.
 * @returns the fake context and its call count.
 */
function fakeMedia(outcome: { value?: ImMediaFileItem; error?: unknown }): { context: Parameters<typeof stageMedia>[0]; calls: () => number } {
  let calls = 0
  return {
    context: {
      im: {
        media: {
          readFile: async () => {
            calls += 1
            if (outcome.error !== undefined) throw outcome.error
            if (outcome.value === undefined) throw new AccessError('missing')
            return outcome.value
          },
        },
      },
    },
    calls: () => calls,
  }
}

/**
 * Assert that a promise rejects with the named workflow code.
 * @param promise - operation under test.
 * @param code - expected stable code.
 * @returns nothing.
 */
async function rejectsWithCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
    assert.fail(`expected ${code}`)
  } catch (error: unknown) {
    assert.ok(error instanceof MediaWorkflowError)
    assert.equal(error.code, code)
  }
}

test('stageMedia writes private bytes and metadata and reads the same item back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-stage-'))
  try {
    const media = fakeMedia({ value: imageItem() })
    const staged = await stageMedia(media.context, chat, '12.1', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 1000,
      sessionId: session,
      now: () => 1000,
      index: new StagingIndex(),
    })
    assert.match(staged.stagedId, /^([a-f0-9]{16})-[0-9a-f-]{36}$/u)
    assert.equal(staged.stagedId.slice(0, 16), sessionDigest(session))
    assert.ok(!staged.stagedId.includes('12.1'))
    assert.equal(staged.size, 3)
    assert.equal(staged.contentType, 'image/png')
    assert.equal(staged.name, 'photo.png')
    const sessionDir = join(root, sessionDigest(session))
    const binary = await readFile(join(sessionDir, `${staged.stagedId}.bin`))
    const directoryMode = (await stat(sessionDir)).mode & 0o777
    const binaryMode = (await stat(join(sessionDir, `${staged.stagedId}.bin`))).mode & 0o777
    assert.deepEqual([...binary], [1, 2, 3])
    assert.equal(directoryMode, 0o700)
    assert.equal(binaryMode, 0o600)
    const read = await readStaged(root, staged.stagedId, 1000, () => 1000)
    assert.deepEqual([...read.bytes], [1, 2, 3])
    assert.equal(read.meta.sha256, createHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex'))
    assert.equal(read.meta.idempotencyKey.includes('\0'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('stageMedia reuses one TTL hit and merges concurrent reads of the same media id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-stage-idem-'))
  try {
    const media = fakeMedia({ value: imageItem() })
    const limits = {
      dir: root,
      maxBytes: 10,
      ttlMs: 1000,
      sessionId: session,
      now: () => 1000,
      index: new StagingIndex(),
    }
    const first = await stageMedia(media.context, chat, '12.1', undefined, limits)
    const second = await stageMedia(media.context, chat, '12.1', undefined, limits)
    assert.equal(second.stagedId, first.stagedId)
    assert.equal(media.calls(), 2)

    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const concurrent = {
      context: {
        im: {
          media: {
            readFile: async () => {
              await gate
              return imageItem()
            },
          },
        },
      },
    }
    const left = stageMedia(concurrent.context, chat, '12.2', undefined, limits)
    const right = stageMedia(concurrent.context, chat, '12.2', undefined, limits)
    release?.()
    const [leftResult, rightResult] = await Promise.all([left, right])
    assert.equal(leftResult.stagedId, rightResult.stagedId)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readStaged distinguishes expiry from absence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-stage-expire-'))
  try {
    const media = fakeMedia({ value: imageItem() })
    const staged = await stageMedia(media.context, chat, '12.1', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 100,
      sessionId: session,
      now: () => 100,
      index: new StagingIndex(),
    })
    await rejectsWithCode(readStaged(root, staged.stagedId, 100, () => 201), 'staged_expired')
    await rejectsWithCode(readStaged(root, `${sessionDigest(session)}-${randomUUID()}`, 100, () => 100), 'staged_not_found')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readStaged rejects bytes that drift from the metadata digest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-stage-drift-'))
  try {
    const media = fakeMedia({ value: imageItem() })
    const staged = await stageMedia(media.context, chat, '12.1', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 100,
      sessionId: session,
      now: () => 100,
      index: new StagingIndex(),
    })
    await writeFile(join(root, sessionDigest(session), `${staged.stagedId}.bin`), new Uint8Array([9, 9, 9]), { mode: 0o600 })
    await rejectsWithCode(readStaged(root, staged.stagedId, 100, () => 100), 'stage_failed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('stageMedia maps missing data, skip reasons, size and MIME to stable codes', async () => {
  const limits = (root: string) => ({
    dir: root,
    maxBytes: 2,
    ttlMs: 1000,
    sessionId: session,
    now: () => 100,
    index: new StagingIndex(),
  })
  const cases: { name: string; item: ImMediaFileItem; error?: unknown; code: string }[] = [
    { name: 'no data', item: missingDataImage(), code: 'media_not_found' },
    { name: 'too large', item: imageItem({ skipped: 'too-large' }), code: 'media_too_large' },
    { name: 'unsupported', item: imageItem({ skipped: 'unsupported' }), code: 'media_unsupported' },
    { name: 'unavailable', item: imageItem({ skipped: 'unavailable' }), code: 'media_expired' },
    { name: 'disabled', item: imageItem({ skipped: 'disabled' }), code: 'media_expired' },
    { name: 'persistence', item: imageItem({ skipped: 'persistence' }), code: 'stage_failed' },
    { name: 'platform failure', item: imageItem({ skipped: 'gateway denied' }), code: 'media_expired' },
    { name: 'oversized bytes', item: imageItem(), code: 'media_too_large' },
    { name: 'non-image', item: imageItem({ mime: 'application/pdf' }), code: 'media_unsupported' },
    { name: 'access miss', item: imageItem(), error: new AccessError('missing'), code: 'media_not_found' },
    { name: 'unavailable host', item: imageItem(), error: new Error('media host unavailable'), code: 'media_expired' },
  ]
  const root = await mkdtemp(join(tmpdir(), 'video-stage-errors-'))
  try {
    for (const failure of cases) {
      const media = fakeMedia({ value: failure.item, error: failure.error })
      await rejectsWithCode(stageMedia(media.context, chat, '12.1', undefined, limits(root)), failure.code)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('disk failures map to stage_failed and log only the error name and path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-stage-disk-'))
  const warnings: string[] = []
  try {
    const digest = sessionDigest(session)
    await writeFile(join(root, digest), 'a regular file blocks the session directory path')
    await writeFile(join(root, digest), 'file blocks the session directory')
    const media = fakeMedia({ value: imageItem() })
    await rejectsWithCode(stageMedia(media.context, chat, '12.1', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 100,
      sessionId: session,
      logger: { warn: message => { warnings.push(message) } },
      index: new StagingIndex(),
    }), 'stage_failed')
    assert.equal(warnings.length, 1)
    const warning = warnings[0]
    assert.ok(warning !== undefined)
    assert.match(warning, /staging failed \(.*Error\) at /u)
    assert.ok(!warning.includes('photo.png'))
  } finally {
    await chmod(root, 0o700).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test('sweepStaging removes only items whose metadata has passed TTL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-stage-sweep-'))
  try {
    const media = fakeMedia({ value: imageItem() })
    const old = await stageMedia(media.context, chat, '12.1', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 100,
      sessionId: session,
      now: () => 100,
      index: new StagingIndex(),
    })
    const current = await stageMedia(media.context, chat, '12.2', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 100,
      sessionId: session,
      now: () => 200,
      index: new StagingIndex(),
    })
    const removed = await sweepStaging(root, 100, () => 201)
    assert.equal(removed, 1)
    await rejectsWithCode(readStaged(root, old.stagedId, 100, () => 201), 'staged_not_found')
    const kept = await readStaged(root, current.stagedId, 100, () => 201)
    assert.equal(kept.meta.stagedId, current.stagedId)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sweepStaging with owns keeps expired items owned by another instance on the same root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-stage-owned-'))
  try {
    const media = fakeMedia({ value: imageItem() })
    const ownIndex = new StagingIndex()
    const otherIndex = new StagingIndex()
    const own = await stageMedia(media.context, chat, '12.1', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 100,
      sessionId: session,
      now: () => 100,
      index: ownIndex,
    })
    const other = await stageMedia(media.context, chat, '12.2', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 100,
      sessionId: session,
      now: () => 100,
      index: otherIndex,
    })
    const removed = await sweepStaging(root, 100, () => 300, stagedId => ownIndex.ownedIds.has(stagedId))
    assert.equal(removed, 1)
    await rejectsWithCode(readStaged(root, own.stagedId, 100, () => 300), 'staged_not_found')
    const kept = await readStaged(root, other.stagedId, 100, () => 150)
    assert.equal(kept.meta.stagedId, other.stagedId)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('drain waits for in-flight writes and registers their staged ids as owned', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-stage-drain-'))
  try {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const context = {
      im: {
        media: {
          readFile: async () => {
            await gate
            return imageItem()
          },
        },
      },
    }
    const index = new StagingIndex()
    const pending = stageMedia(context, chat, '12.1', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 1000,
      sessionId: session,
      now: () => 1000,
      index,
    })
    let drained = false
    const draining = index.drain().then(() => { drained = true })
    await turn()
    assert.equal(drained, false)
    release?.()
    const staged = await pending
    await draining
    assert.equal(drained, true)
    assert.equal(index.ownedIds.has(staged.stagedId), true)
    const read = await readStaged(root, staged.stagedId, 1000, () => 1000)
    assert.equal(read.meta.stagedId, staged.stagedId)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('drain resolves immediately when no write is in flight', async () => {
  const index = new StagingIndex()
  let drained = false
  const draining = index.drain().then(() => { drained = true })
  await turn()
  assert.equal(drained, true)
  await draining
})
