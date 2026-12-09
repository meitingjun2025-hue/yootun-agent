/**
 * 视频下载与文件发送测试：预算、类型、重定向、展示名清洗与发送回执映射。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { ImChatKey, ImSendOptions, ImSendResult } from '@deepseek-ai/dsh-im'
import type { Fragment } from '@deepseek-ai/cordis-plugin-im-core'
import { safeDisplayName, sendVideoFromUrl, type SandboxExecutionPolicy, type SendVideoContext } from '../src/send-video.ts'
import { MediaWorkflowError } from '../src/errors.ts'

/** Fake workspace Agent containing only the identity consumed by this plugin. */
const chat = brandString<ImChatKey>('bot:chat|c')
const agent = { session: { id: 'session-1' } }

/** One recorded local write. */
interface FakeWrite {
  displayPath: string
  bytes: Uint8Array
  /** 传给 `fs.writeBytes` 的会话级沙箱策略；沙箱后端靠它放行工作区写入。 */
  sandboxPolicy: unknown
}

/** Recorded IM send input. */
interface FakeSend {
  content: unknown
  options: unknown
}

/** Programmable fake host. */
class FakeVideoHost {
  readonly writes: FakeWrite[] = []
  readonly sends: FakeSend[] = []
  readonly resolvedPaths: string[] = []
  sendOutcome: { status: 'confirmed' } | { status: 'failed'; error: string } = { status: 'confirmed' }
  sendImplementation?: (chat: ImChatKey, content: Fragment, options?: ImSendOptions) => Promise<ImSendResult>

  /**
   * Build the structural context consumed by `sendVideoFromUrl`.
   * @returns the fake context.
   */
  context(): SendVideoContext<typeof agent> {
    const host = this
    return {
      im: {
        send: async (_chat, content, options) => {
          if (host.sendImplementation !== undefined) return host.sendImplementation(_chat, content, options)
          host.sends.push({ content, options })
          return host.sendOutcome
        },
      },
      fs: {
        resolve: async (path, options) => {
          host.resolvedPaths.push(`${options?.cwd ?? ''}/${path}`)
          return { targetKey: FsTargetKey(path), displayPath: `${options?.cwd ?? ''}/${path}` }
        },
        writeBytes: async (target, data, _expected, _signal, policy) => {
          host.writes.push({ displayPath: target.displayPath, bytes: data, sandboxPolicy: policy })
          return { operation: 'create', version: FsVersion('v1') }
        },
        fileUrl: target => `file://${target.displayPath}`,
      },
      workspaceDirectory: async () => '/workspace/session-1',
    }
  }
}

/**
 * Assert rejection with a workflow code.
 * @param promise - operation under test.
 * @param code - expected code.
 * @returns nothing.
 */
async function rejectsSendCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
    assert.fail(`expected ${code}`)
  } catch (error: unknown) {
    assert.ok(error instanceof MediaWorkflowError)
    assert.equal(error.code, code)
  }
}

test('sendVideoFromUrl accepts an 8 MB mp4 and writes a generated local path', async () => {
  const host = new FakeVideoHost()
  const body = new Uint8Array(8 * 1024 * 1024).fill(1)
  const transport = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    assert.equal(init?.redirect, 'error')
    return new Response(body, { status: 200, headers: { 'content-type': 'Video/MP4; charset=binary' } })
  }
  const result = await sendVideoFromUrl(host.context(), chat, 'https://videos.example.test/file', '../../etc/passwd', agent, undefined, {
    maxBytes: 8 * 1024 * 1024,
    timeoutMs: 1000,
    fetch: transport,
  })
  assert.deepEqual(result, { status: 'confirmed' })
  assert.equal(host.writes.length, 1)
  const write = host.writes[0]
  assert.ok(write !== undefined)
  assert.match(write.displayPath, /^\/workspace\/session-1\/\.dsh\/im\/[0-9a-f-]{36}\.mp4$/u)
  assert.ok(!write.displayPath.includes('etc'))
  assert.equal(write.bytes.byteLength, body.byteLength)
  assert.equal(host.sends.length, 1)
})

test('sendVideoFromUrl passes the session sandbox policy through to the workspace write', async () => {
  const host = new FakeVideoHost()
  const body = new Uint8Array(16).fill(1)
  const policy: SandboxExecutionPolicy = { mode: 'workspace-write', workspaceRoot: '/workspace/session-1' }
  const transport = async (): Promise<Response> =>
    new Response(body, { status: 200, headers: { 'content-type': 'video/mp4' } })
  const result = await sendVideoFromUrl(host.context(), chat, 'https://videos.example.test/file', undefined, agent, undefined, {
    maxBytes: 1024,
    timeoutMs: 1000,
    fetch: transport,
  }, policy)
  assert.deepEqual(result, { status: 'confirmed' })
  assert.equal(host.writes[0]?.sandboxPolicy, policy, 'the sandboxing backend fences the write by this policy; omitting it yields FS_SANDBOX_DENIED')
})

test('sendVideoFromUrl refuses content over the plugin limit before writing or sending', async () => {
  const host = new FakeVideoHost()
  const body = new Uint8Array(15 * 1024 * 1024)
  const transport = async (): Promise<Response> => new Response(body, { headers: { 'content-type': 'video/mp4' } })
  await rejectsSendCode(
    sendVideoFromUrl(host.context(), chat, 'https://videos.example.test/file', undefined, agent, undefined, {
      maxBytes: 10 * 1024 * 1024,
      timeoutMs: 1000,
      fetch: transport,
    }),
    'video_too_large',
  )
  assert.equal(host.writes.length, 0)
  assert.equal(host.sends.length, 0)
})

test('sendVideoFromUrl maps an adapter upload cap to upload_failed', async () => {
  const host = new FakeVideoHost()
  host.sendOutcome = { status: 'failed', error: 'weixin: the video is 25 MB, over the 20 MiB upload cap' }
  const transport = async (): Promise<Response> => new Response(new Uint8Array(1024), { headers: { 'content-type': 'video/mp4' } })
  await rejectsSendCode(
    sendVideoFromUrl(host.context(), chat, 'https://videos.example.test/file', undefined, agent, undefined, {
      maxBytes: 10 * 1024 * 1024,
      timeoutMs: 1000,
      fetch: transport,
    }),
    'upload_failed',
  )
})

test('sendVideoFromUrl maps network, non-video MIME and non-confirmed sends to stable codes', async () => {
  const limits = { maxBytes: 1024, timeoutMs: 1000 }
  const host = new FakeVideoHost()
  const network = new FakeVideoHost()
  const mime = new FakeVideoHost()
  const refused = new FakeVideoHost()
  refused.sendOutcome = { status: 'failed', error: 'The chat platform refused the publication.' }
  await rejectsSendCode(
    sendVideoFromUrl(network.context(), chat, 'https://videos.example.test/file', undefined, agent, undefined, {
      ...limits,
      fetch: async (): Promise<Response> => { throw new Error('network reset') },
    }),
    'download_failed',
  )
  await rejectsSendCode(
    sendVideoFromUrl(mime.context(), chat, 'https://videos.example.test/file', undefined, agent, undefined, {
      ...limits,
      fetch: async (): Promise<Response> => new Response(new Uint8Array(8), { headers: { 'content-type': 'application/pdf' } }),
    }),
    'download_failed',
  )
  await rejectsSendCode(
    sendVideoFromUrl(refused.context(), chat, 'https://videos.example.test/file', undefined, agent, undefined, {
      ...limits,
      fetch: async (): Promise<Response> => new Response(new Uint8Array(8), { headers: { 'content-type': 'video/mp4' } }),
    }),
    'send_refused',
  )
  assert.equal(host.sends.length, 0)
})

test('download and send share the configured total timeout budget', async () => {
  const host = new FakeVideoHost()
  const transport = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { reject(new Error('download timed out')) }, { once: true })
  })
  await rejectsSendCode(
    sendVideoFromUrl(host.context(), chat, 'https://videos.example.test/file', undefined, agent, undefined, {
      maxBytes: 1024,
      timeoutMs: 20,
      fetch: transport,
    }),
    'download_failed',
  )
  assert.equal(host.writes.length, 0)
  const sendHost = new FakeVideoHost()
  let sendSignal: AbortSignal | undefined
  sendHost.sendImplementation = async (_chat, _content, options) => new Promise((_resolve, reject) => {
    sendSignal = options?.signal
    options?.signal?.addEventListener('abort', () => { reject(new Error('send timed out')) }, { once: true })
  })
  await rejectsSendCode(
    sendVideoFromUrl(sendHost.context(), chat, 'https://videos.example.test/file', undefined, agent, undefined, {
      maxBytes: 1024,
      timeoutMs: 20,
      fetch: async (): Promise<Response> => new Response(new Uint8Array(8), { headers: { 'content-type': 'video/mp4' } }),
    }),
    'send_refused',
  )
  assert.ok(sendSignal !== undefined)
  assert.equal(sendSignal.aborted, true)
})

test('safeDisplayName preserves Unicode names, video extensions and bounded basenames', () => {
  assert.equal(safeDisplayName('汽车广告.mp4'), '汽车广告.mp4')
  assert.equal(safeDisplayName('视频 微信.mp4'), '视频 微信.mp4')
  assert.equal(safeDisplayName('../../etc/passwd'), 'passwd.mp4')
  assert.equal(safeDisplayName('generated.final.webm'), 'generated.final.webm')
  assert.equal(safeDisplayName('../..'), undefined)
  const long = `${'a'.repeat(100)}.mp4`
  const cleaned = safeDisplayName(long)
  assert.ok(cleaned !== undefined)
  assert.equal(cleaned.length, 64)
  assert.ok(cleaned.endsWith('.mp4'))
})
