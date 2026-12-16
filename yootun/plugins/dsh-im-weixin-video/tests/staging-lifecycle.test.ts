/**
 * 受管暂存生命周期测试：受控关闭拒绝新写入并排空在途写入，卸载只回收已过期且
 * 无活动占用的自有项（未过期自有项留给重启恢复，R01），共享根目录下其他实例的
 * 文件不触碰（L01/L02），被回收项的索引同步失效，占用计数对称释放（L03）。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import type { ImChatKey, ImMediaFileItem } from '@deepseek-ai/dsh-im'
import { ManagedStaging, readStaged, sessionDigest, StagingIndex, stageMedia, sweepStaging } from '../src/stage.ts'
import { MediaWorkflowError } from '../src/errors.ts'

const chat = brandString<ImChatKey>('bot:chat-1')
const session = 'session-1'

/** 构造一个已接纳的图片项。 */
function imageItem(): ImMediaFileItem {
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
  }
}

/**
 * 构造按当前设定返回图片项的媒体读取替身。
 * @param gate - 可选的放行门闩；挂起时读取等待放行。
 * @returns 替身上下文与读取次数。
 */
function mediaContext(gate?: Promise<void>): { context: Parameters<typeof stageMedia>[0]; calls: () => number } {
  let calls = 0
  return {
    context: {
      im: {
        media: {
          readFile: async () => {
            calls += 1
            if (gate !== undefined) await gate
            return imageItem()
          },
        },
      },
    },
    calls: () => calls,
  }
}

/**
 * 判断一个路径是否存在。
 * @param path - 待检查路径。
 * @returns 存在时为 true。
 */
async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false)
}

/**
 * 断言一个 Promise 以指定稳定码拒绝。
 * @param promise - 被测操作。
 * @param code - 期望的稳定错误码。
 * @returns nothing。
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

/**
 * 用受管暂存的索引暂存一张图。
 * @param managed - 受管暂存。
 * @param mediaId - 媒体 id。
 * @param stagedAtMs - 注入的落盘时刻（相对当前真实时钟的偏移毫秒）。
 * @returns 模型可见的暂存结果。
 */
async function stageWith(managed: ManagedStaging, mediaId: string, stagedAtMs: number) {
  const media = mediaContext()
  return stageMedia(media.context, chat, mediaId, undefined, {
    dir: managed.root,
    maxBytes: 10,
    ttlMs: 1000,
    sessionId: session,
    now: () => Date.now() + stagedAtMs,
    index: managed.index,
  })
}

test('shutdown 只回收已过期且无占用的自有项，未过期、占用与他方文件保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-staging-life-'))
  try {
    const managed = new ManagedStaging({ root, ttlMs: 1000, throttleMs: 60_000 })
    managed.start()
    // 已过期、已过期但占用中、未过期的自有项，以及共享根目录下另一实例的过期项。
    const expired = await stageWith(managed, '12.1', -10_000)
    const occupied = await stageWith(managed, '12.2', -10_000)
    const fresh = await stageWith(managed, '12.3', 0)
    const foreign = await stageMedia(mediaContext().context, chat, '12.4', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 1000,
      sessionId: session,
      now: () => Date.now() - 10_000,
      index: new StagingIndex(),
    })
    managed.index.occupy(occupied.stagedId)
    // 双重占用对称释放：一次 vacate 后仍在占用。
    managed.index.occupy(occupied.stagedId)
    managed.index.vacate(occupied.stagedId)
    assert.equal(managed.index.occupied(occupied.stagedId), true)

    await managed.shutdown()
    await rejectsWithCode(readStaged(root, expired.stagedId, 60_000), 'staged_not_found')
    // 索引同步失效：被回收项不再登记为自有。
    assert.equal(managed.index.ownedIds.has(expired.stagedId), false)
    // 未过期自有项留给重启恢复；占用中的过期项与他方实例的文件不触碰。
    const freshRead = await readStaged(root, fresh.stagedId, 60_000)
    assert.equal(freshRead.meta.stagedId, fresh.stagedId)
    const occupiedRead = await readStaged(root, occupied.stagedId, 60_000)
    assert.equal(occupiedRead.meta.stagedId, occupied.stagedId)
    const foreignRead = await readStaged(root, foreign.stagedId, 60_000)
    assert.equal(foreignRead.meta.stagedId, foreign.stagedId)

    // 占用释放后的下一次清扫回收该项。
    managed.index.vacate(occupied.stagedId)
    await managed.sweep()
    await rejectsWithCode(readStaged(root, occupied.stagedId, 60_000), 'staged_not_found')
    assert.equal(managed.index.ownedIds.has(occupied.stagedId), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('shutdown 拒绝新写入并排空在途写入，排空的写入保留为自有项', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-staging-drain-'))
  try {
    const managed = new ManagedStaging({ root, ttlMs: 1000, throttleMs: 60_000 })
    managed.start()
    await managed.sweep()
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const media = mediaContext(gate)
    const pending = stageMedia(media.context, chat, '12.1', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 60_000,
      sessionId: session,
      index: managed.index,
    })
    const stopping = managed.shutdown()
    let stopped = false
    void stopping.then(() => { stopped = true })
    await turn()
    // 在途写入结算前卸载不返回。
    assert.equal(stopped, false)
    release?.()
    const staged = await pending
    await stopping
    assert.equal(stopped, true)
    assert.equal(managed.index.ownedIds.has(staged.stagedId), true)
    const read = await readStaged(root, staged.stagedId, 60_000)
    assert.equal(read.meta.stagedId, staged.stagedId)
    // 关闭后的新写入立即拒绝，媒体不再被读取。
    const after = mediaContext()
    await rejectsWithCode(stageMedia(after.context, chat, '12.2', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 60_000,
      sessionId: session,
      index: managed.index,
    }), 'stage_failed')
    assert.equal(after.calls(), 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('shutdown 排空最后一次写入后不再留下节流清扫定时器', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-staging-put-'))
  // 节流定时器时长超过 50 秒，据此把它与测试框架自身的定时器区分开。
  const realSetTimeout = globalThis.setTimeout
  const largeTimers = new Set<ReturnType<typeof setTimeout>>()
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(callback, ms, ...args)
    if ((ms ?? 0) > 50_000) largeTimers.add(handle)
    return handle
  }) as typeof globalThis.setTimeout
  try {
    const managed = new ManagedStaging({ root, ttlMs: 1000, throttleMs: 60_000 })
    managed.start()
    await managed.sweep()
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const media = mediaContext(gate)
    const pending = stageMedia(media.context, chat, '12.1', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 1000,
      sessionId: session,
      index: managed.index,
    })
    const stopping = managed.shutdown()
    release?.()
    await pending
    await stopping
    // 卸载返回后不得残留任何节流清扫定时器。
    assert.equal(largeTimers.size, 0)
  } finally {
    globalThis.setTimeout = realSetTimeout
    for (const handle of largeTimers) clearTimeout(handle)
    await rm(root, { recursive: true, force: true })
  }
})

test('shutdown 清扫按完整目录归属回收，他目录同名文件不误删', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-staging-folder-'))
  try {
    const managed = new ManagedStaging({ root, ttlMs: 1000, throttleMs: 60_000 })
    managed.start()
    const staged = await stageWith(managed, '12.6', -10_000)
    // 共享根目录下另一实例目录中的同名文件拷贝：目录名与标识前缀不符。
    const foreignDir = join(root, '0000000000000000')
    await mkdir(foreignDir)
    const ownDir = join(root, staged.stagedId.slice(0, 16))
    for (const suffix of ['.bin', '.json']) {
      await copyFile(join(ownDir, `${staged.stagedId}${suffix}`), join(foreignDir, `${staged.stagedId}${suffix}`))
    }
    await managed.shutdown()
    // 本实例的过期项被回收；他目录的同名文件保留，索引同步失效。
    assert.equal(await exists(join(ownDir, `${staged.stagedId}.bin`)), false)
    assert.equal(await exists(join(foreignDir, `${staged.stagedId}.bin`)), true)
    assert.equal(managed.index.ownedIds.has(staged.stagedId), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('shutdown 清扫遇到元数据标识与文件名不符的项保留不动', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-staging-meta-'))
  try {
    const managed = new ManagedStaging({ root, ttlMs: 1000, throttleMs: 60_000 })
    managed.start()
    const staged = await stageWith(managed, '12.7', -10_000)
    const metaPath = join(root, staged.stagedId.slice(0, 16), `${staged.stagedId}.json`)
    // 落盘元数据的 stagedId 字段来自 writeStaged 的字面量首位，直接按文本替换改写。
    const raw = await readFile(metaPath, 'utf8')
    await writeFile(metaPath, raw.replace(`"stagedId":"${staged.stagedId}"`, '"stagedId":"unrelated"'))
    await managed.shutdown()
    // 归属不可核实的项保留不动，索引登记同步保留，等待归属方可核实后处理。
    assert.equal(await exists(join(root, staged.stagedId.slice(0, 16), `${staged.stagedId}.bin`)), true)
    assert.equal(await exists(metaPath), true)
    assert.equal(managed.index.ownedIds.has(staged.stagedId), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('单条删除失败记录告警且不连累其他条目，恢复后可再次回收', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-staging-fail-'))
  try {
    const warnings: string[] = []
    const managed = new ManagedStaging({ root, ttlMs: 1000, throttleMs: 60_000, logger: { warn: message => { warnings.push(message) } } })
    managed.start()
    const blocked = await stageWith(managed, '12.8', -10_000)
    const sibling = await stageMedia(mediaContext().context, chat, '12.9', undefined, {
      dir: root,
      maxBytes: 10,
      ttlMs: 1000,
      sessionId: 'session-2',
      now: () => Date.now() - 10_000,
      index: managed.index,
    })
    const blockedDir = join(root, blocked.stagedId.slice(0, 16))
    await chmod(blockedDir, 0o500)
    try {
      await managed.sweep()
      // 删除失败按条目记录告警；另一会话目录的过期项照常回收。
      assert.ok(warnings.some(message => message.includes(blocked.stagedId)))
      assert.equal(await exists(join(blockedDir, `${blocked.stagedId}.bin`)), true)
      assert.equal(await exists(join(root, sibling.stagedId.slice(0, 16), `${sibling.stagedId}.bin`)), false)
    } finally {
      await chmod(blockedDir, 0o700).catch(() => undefined)
    }
    // 恢复权限后的下一次清扫回收失败项。
    await managed.sweep()
    assert.equal(await exists(join(blockedDir, `${blocked.stagedId}.bin`)), false)
    assert.equal(managed.index.ownedIds.has(blocked.stagedId), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sweepStaging 只回收目录名与标识前缀一致的项，他目录同名文件保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-sweep-folder-'))
  try {
    const digest = sessionDigest(session)
    const stagedId = `${digest}-3f0d9a1e-5c4b-4a2f-8e1d-2b3c4d5e6f70`
    const meta = { stagedId, contentType: 'image/png', sha256: 'ab'.repeat(32), size: 3, createdAt: 100, idempotencyKey: 'key' }
    const sessionDir = join(root, digest)
    const foreignDir = join(root, '0000000000000000')
    await mkdir(sessionDir, { recursive: true })
    await mkdir(foreignDir)
    for (const dir of [sessionDir, foreignDir]) {
      await writeFile(join(dir, `${stagedId}.bin`), new Uint8Array([1, 2, 3]))
      await writeFile(join(dir, `${stagedId}.json`), `${JSON.stringify(meta)}\n`)
    }
    const removed = await sweepStaging(root, 100, () => 201, id => id === stagedId)
    assert.equal(removed, 1)
    assert.equal(await exists(join(sessionDir, `${stagedId}.bin`)), false)
    assert.equal(await exists(join(foreignDir, `${stagedId}.bin`)), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sweepStaging 遇到元数据标识与文件名不符的项保留不动', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-sweep-meta-'))
  try {
    const digest = sessionDigest(session)
    const stagedId = `${digest}-3f0d9a1e-5c4b-4a2f-8e1d-2b3c4d5e6f70`
    const sessionDir = join(root, digest)
    await mkdir(sessionDir, { recursive: true })
    const meta = { stagedId: 'unrelated', contentType: 'image/png', sha256: 'ab'.repeat(32), size: 3, createdAt: 100, idempotencyKey: 'key' }
    await writeFile(join(sessionDir, `${stagedId}.bin`), new Uint8Array([1, 2, 3]))
    await writeFile(join(sessionDir, `${stagedId}.json`), `${JSON.stringify(meta)}\n`)
    const removed = await sweepStaging(root, 100, () => 201, () => true)
    assert.equal(removed, 0)
    assert.equal(await exists(join(sessionDir, `${stagedId}.bin`)), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
