/**
 * 只读工具测试：无入参契约、输出 schema 收紧、成功输出与稳定错误码。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { ImChatKey, ImMediaFileItem, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { TosWorkbenchFace } from '../src/tos-shared.ts'
import {
  currentBotIdOf,
  runWorkflowPrompt,
  runWorkflowSelect,
  runWorkflowSpec,
  SessionAngleMaps,
  SessionWorkflowSelections,
  workflowTools,
} from '../src/tools.ts'
import {
  GENERATING_NOTICE_LAST_QUOTA_TEXT,
  GENERATING_NOTICE_TEXT,
  generatingNoticeText,
  quotaBalanceOf,
  runGeneratingNotice,
  runGuideImage,
  runSummarySend,
  runMediaStage,
  runMediaUpload,
  type MediaToolHost,
} from '../src/tools.ts'
import { carAd10sVersion, carAdVersion, validConfig, validMultiVersionConfig } from './support/config.ts'

/** 无托管 Agent 的执行上下文；只读工具与会话定位失败路径共用。 */
const noAgentExec = { signal: new AbortController().signal }

test('workflow tools register only the read-only W1 tools with empty inputs', () => {
  const tools = workflowTools(validConfig())
  assert.deepEqual(tools.map(tool => tool.name), ['im_workflow_spec', 'im_video_prompt'])
  for (const tool of tools) {
    assert.deepEqual(tool.parameters.properties, {})
    assert.equal(Object.keys(tool.output.schema).length > 0, true)
  }
})

test('workflow spec output keeps the configured order and defaults', async () => {
  const result = await runWorkflowSpec(validConfig(), undefined, noAgentExec)
  assert.ok(result.ok)
  assert.deepEqual(result.version.steps.map(step => step.key), ['scene', 'front', 'side', 'cabin', 'rear'])
  assert.deepEqual(result.version.steps.map(step => step.index), [1, 2, 3, 4, 5])
  assert.deepEqual(result.version.defaults, carAdVersion().defaults)
})

test('video prompt output returns the configured text verbatim', async () => {
  const result = await runWorkflowPrompt(validConfig(), undefined, noAgentExec)
  assert.ok(result.ok)
  assert.equal(result.prompt, carAdVersion().promptTemplate)
})

test('read-only tools reject unexpected input with a stable workflow error', async () => {
  const spec = await runWorkflowSpec(validConfig(), undefined, noAgentExec, { unexpected: true })
  const prompt = await runWorkflowPrompt(validConfig(), undefined, noAgentExec, { unexpected: true })
  assert.deepEqual(spec, { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } })
  assert.deepEqual(prompt, { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } })
})

test('workflow failures keep stable codes and static messages', async () => {
  const missing: Parameters<typeof runWorkflowSpec>[0] = { ...validConfig(), defaultVersion: 'missing' }
  const spec = await runWorkflowSpec(missing, undefined, noAgentExec)
  const prompt = await runWorkflowPrompt(missing, undefined, noAgentExec)
  assert.deepEqual(spec, { ok: false, error: { code: 'workflow_not_configured', message: 'Workflow is not configured.' } })
  assert.deepEqual(prompt, { ok: false, error: { code: 'workflow_not_configured', message: 'Workflow is not configured.' } })
})

test('workflow spec lists every configured version', async () => {
  const result = await runWorkflowSpec(validMultiVersionConfig(), undefined, noAgentExec)
  assert.ok(result.ok)
  assert.deepEqual(result.versions, [
    { id: 'car-ad', name: '汽车广告 15 秒版' },
    { id: 'car-ad-10s', name: '汽车广告 10 秒版' },
  ])
  assert.equal(result.version.id, 'car-ad')
})

test('workflow select switches the session version for spec and prompt', async () => {
  const { host } = await mediaHost({})
  const config = validMultiVersionConfig()
  const selected = await runWorkflowSelect(host, config, { version: 'car-ad-10s' }, exec)
  assert.ok(selected.ok)
  assert.equal(selected.version.id, 'car-ad-10s')
  assert.deepEqual(selected.version.steps.map(step => step.key), ['front', 'side', 'rear', 'cabin', 'scene'])
  assert.deepEqual(selected.versions, [
    { id: 'car-ad', name: '汽车广告 15 秒版' },
    { id: 'car-ad-10s', name: '汽车广告 10 秒版' },
  ])
  const spec = await runWorkflowSpec(config, host, exec)
  const prompt = await runWorkflowPrompt(config, host, exec)
  assert.ok(spec.ok && prompt.ok)
  assert.equal(spec.version.id, 'car-ad-10s')
  assert.equal(spec.version.defaults.duration, 10)
  assert.equal(prompt.prompt, carAd10sVersion().promptTemplate)
})

test('workflow select rejects an unknown version and empty input', async () => {
  const { host } = await mediaHost({})
  const config = validMultiVersionConfig()
  const unknown = await runWorkflowSelect(host, config, { version: 'missing' }, exec)
  const empty = await runWorkflowSelect(host, config, {}, exec)
  assert.deepEqual(unknown, { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } })
  assert.deepEqual(empty, unknown)
  assert.equal(host.selections.of('session-1'), undefined)
})

test('workflow select without an agent is a stable error', async () => {
  const { host } = await mediaHost({})
  const result = await runWorkflowSelect(host, validMultiVersionConfig(), { version: 'car-ad-10s' }, noAgentExec)
  assert.deepEqual(result, { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } })
  assert.equal(host.selections.of('session-1'), undefined)
})
const chat = brandString<ImChatKey>('weixin:bot-1|chat-1')

/** A fake execution context containing only identifiers and cancellation read by W2 tools. */
const exec = {
  agent: { session: { id: 'session-1' } },
  signal: new AbortController().signal,
  name: 'im_media_stage',
  callId: 'call-1',
  arguments: {},
  rootCallId: 'root-1',
  token: Symbol('execution'),
  deferContext: () => {},
  concludeTurn: () => {},
}

/**
 * Build a fake W2 host whose media read and Workbench calls are programmable.
 * @param media - current admitted item or error.
   * @param missingSession - remove the session record to test the unavailable path.
 * @returns a host with its fake Workbench.
 */
async function mediaHost(media: { value?: ImMediaFileItem; error?: unknown }, missingSession = false): Promise<{ host: MediaToolHost; workbench: TosWorkbenchFace }> {
  const workbench: TosWorkbenchFace = {
    callTool: async () => ({ structuredContent: {}, content: [] }),
  }
  const record: ImSessionRecord = {
    sessionId: brandString<Branded<'SessionId'>>('session-1'),
    key: 'conversation:weixin:bot-1|chat-1',
    owner: 'test',
    composition: { agentPreset: 'standard', cwd: '/tmp', provider: 'test', model: 'test' },
    bindings: [{ chat, writable: true, home: true }],
    generation: 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
  return {
    host: {
      im: {
        send: async () => ({ status: 'confirmed' }),
        sessions: { of: () => missingSession ? undefined : record },
        media: {
          readFile: async () => {
            if (media.error !== undefined) throw media.error
            if (media.value === undefined) {
              const error = new Error('missing')
              Object.defineProperty(error, 'code', { value: 'access' })
              throw error
            }
            return media.value
          },
        },
      },
      workbench,
      angles: new SessionAngleMaps(),
      selections: new SessionWorkflowSelections(),
      staging: { dir: await mkdtemp(join(tmpdir(), 'video-tools-')), maxBytes: 10, ttlMs: 1000, logger: { warn: message => console.error('STAGELOG', message) } },
      fs: {
        resolve: async (path, options) => ({ targetKey: FsTargetKey(path), displayPath: `${options?.cwd ?? ''}/${path}` }),
        writeBytes: async (_target, data) => ({ operation: 'create', version: FsVersion(`v-${data.byteLength}`) }),
        fileUrl: target => `file://${target.displayPath}`,
      },
      workspaceDirectory: async () => '/tmp/video-tools',
      wait: { minSeconds: 1, maxSeconds: 30 },
      send: { maxBytes: 10, timeoutMs: 1000 },
    },
    workbench,
  }
}

test('W1-W3 tools expose stage, upload, wait and send contracts', () => {
  const host = {
    im: {
      send: async () => ({ status: 'confirmed' }),
      sessions: { of: () => undefined },
      media: { readFile: async () => ({}) as ImMediaFileItem },
    },
    workbench: { callTool: async () => ({ structuredContent: {}, content: [] }) },
    fs: {
      resolve: async (path, options) => ({ targetKey: FsTargetKey(path), displayPath: `${options?.cwd ?? ''}/${path}` }),
      writeBytes: async (_target, data) => ({ operation: 'create', version: FsVersion(`v-${data.byteLength}`) }),
      fileUrl: target => `file://${target.displayPath}`,
    },
    workspaceDirectory: async () => '/tmp/video-test',
    angles: new SessionAngleMaps(),
    selections: new SessionWorkflowSelections(),
    staging: { dir: '/tmp/video-test', maxBytes: 10, ttlMs: 1000 },
    wait: { minSeconds: 1, maxSeconds: 30 },
    send: { maxBytes: 10, timeoutMs: 1000 },
  } satisfies MediaToolHost
  const tools = workflowTools(validConfig(), host)
  assert.deepEqual(tools.map(tool => tool.name), [
    'im_workflow_spec',
    'im_video_prompt',
    'im_media_stage',
    'im_media_stage_batch',
    'im_media_reset',
    'im_workflow_select',
    'im_media_upload',
    'im_generating_notice',
    'im_summary_send',
    'im_guide_image',
    'im_wait',
    'im_send_video_from_url',
  ])
  assert.equal(tools[10]?.timeoutMs, 35_000)
})

test('im_media_stage uses the home binding and reports an unavailable session as stage_failed', async () => {
  const item: ImMediaFileItem = {
    ref: { message: brandString<Branded<'ImMessageKey'>>('bot:chat-1|m'), chat, seq: 1, index: 1, kind: 'image', src: 'https://media.example.test/x.png', name: 'x.png' },
    mime: 'image/png',
    bytes: 1,
    data: new Uint8Array([1]),
  }
  const { host } = await mediaHost({ value: item })
  const result = await runMediaStage(host, { id: '12.1' }, exec)
  assert.ok(result.ok)
  assert.match(result.stagedId, /^[a-f0-9]{16}-/u)
  assert.equal(result.contentType, 'image/png')
  const unavailable = await mediaHost({ value: item }, true)
  const failure = await runMediaStage(unavailable.host, { id: '12.1' }, exec)
  assert.deepEqual(failure, { ok: false, error: { code: 'stage_failed', message: 'Media could not be staged.' } })
})

test('im_media_upload rejects an out-of-contract staged id list', async () => {
  const { host } = await mediaHost({})
  const failure = await runMediaUpload(host, { stagedIds: [] }, exec)
  assert.deepEqual(failure, { ok: false, error: { code: 'upload_failed', message: 'Media upload failed.' } })
})

test('im_generating_notice sends the fixed text once per session and never blocks on failure', async () => {
  const { host } = await mediaHost({})
  const delivered: string[] = []
  const noticeHost: MediaToolHost = {
    ...host,
    im: {
      ...host.im,
      send: async (_chat, content) => { delivered.push(JSON.stringify(content)); return { status: 'confirmed' } },
    },
    noticeSentAt: new Map(),
  }
  assert.deepEqual(await runGeneratingNotice(noticeHost, {}, exec), { ok: true, sent: true })
  assert.equal(delivered.length, 1)
  assert.match(delivered[0] ?? '', /您的作品正在生成/u)
  // 同一会话在去重窗口内重复调用不再重发。
  assert.deepEqual(await runGeneratingNotice(noticeHost, {}, exec), { ok: true, sent: false })
  assert.equal(delivered.length, 1)
  // 送达失败不抛、不进错误码：提示是辅助动作，不能中断轮询。
  const failing: MediaToolHost = {
    ...noticeHost,
    noticeSentAt: new Map(),
    im: { ...noticeHost.im, send: async () => { throw new Error('adapter down') } },
  }
  assert.deepEqual(await runGeneratingNotice(failing, {}, exec), { ok: true, sent: false })
  // 发送层在平台拒绝时不抛错而返回非确认状态：同样算未送达，且不记入去重，下一次调用照常再发。
  const refused: MediaToolHost = {
    ...noticeHost,
    noticeSentAt: new Map(),
    im: { ...noticeHost.im, send: async () => ({ status: 'failed', error: 'weixin rejected the message' }) },
  }
  assert.deepEqual(await runGeneratingNotice(refused, {}, exec), { ok: true, sent: false })
  assert.deepEqual(await runGeneratingNotice({ ...refused, im: noticeHost.im }, {}, exec), { ok: true, sent: true })
  // 入参与会话定位失败才进入稳定错误码。
  const invalid = { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } }
  assert.deepEqual(await runGeneratingNotice(noticeHost, { extra: 1 }, exec), invalid)
  const { host: unavailable } = await mediaHost({}, true)
  assert.deepEqual(await runGeneratingNotice({ ...unavailable, noticeSentAt: new Map() }, {}, exec), invalid)
})

test('im_summary_send delivers the summary once per body and never blocks on failure', async () => {
  const { host } = await mediaHost({})
  const delivered: string[] = []
  const summaryHost: MediaToolHost = {
    ...host,
    im: {
      ...host.im,
      send: async (_chat, content) => { delivered.push(JSON.stringify(content)); return { status: 'confirmed' } },
    },
    summarySent: new Map(),
  }
  const body = '图1 空场景：您发的第 1 张\n图2 前 3/4：您发的第 2 张'
  assert.deepEqual(await runSummarySend(summaryHost, { text: body }, exec), { ok: true, sent: true })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0]?.includes(JSON.stringify(body).slice(1, -1)), true)
  // 去重窗口内相同正文不重发；正文不同（如用户改了参数）照常发送。
  assert.deepEqual(await runSummarySend(summaryHost, { text: body }, exec), { ok: true, sent: false })
  assert.equal(delivered.length, 1)
  assert.deepEqual(await runSummarySend(summaryHost, { text: `${body}\n参数：720p · 10 秒` }, exec), { ok: true, sent: true })
  assert.equal(delivered.length, 2)
})

test('im_summary_send rejects an invalid body without sending', async () => {
  const { host } = await mediaHost({})
  const delivered: string[] = []
  const summaryHost: MediaToolHost = {
    ...host,
    im: {
      ...host.im,
      send: async (_chat, content) => { delivered.push(JSON.stringify(content)); return { status: 'confirmed' } },
    },
    summarySent: new Map(),
  }
  const invalid = { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } }
  for (const args of [{}, { text: '' }, { text: ' \n\t ' }, { text: 'a'.repeat(4001) }, { text: '正文', extra: 1 }]) {
    assert.deepEqual(await runSummarySend(summaryHost, args, exec), invalid)
  }
  assert.deepEqual(delivered, [])
  // 达到长度上限的正文仍可发送。
  assert.deepEqual(await runSummarySend(summaryHost, { text: 'a'.repeat(4000) }, exec), { ok: true, sent: true })
  assert.equal(delivered.length, 1)
  const { host: unavailable } = await mediaHost({}, true)
  assert.deepEqual(await runSummarySend({ ...unavailable, summarySent: new Map() }, { text: '正文' }, exec), invalid)
})

test('im_summary_send reports an undelivered summary without an error code', async () => {
  const { host } = await mediaHost({})
  const warnings: string[] = []
  const failingHost: MediaToolHost = {
    ...host,
    im: {
      ...host.im,
      send: async () => { throw new Error('weixin rejected the message') },
    },
    summarySent: new Map(),
    staging: { ...host.staging, logger: { warn: (message: string) => { warnings.push(message) } } },
  }
  assert.deepEqual(await runSummarySend(failingHost, { text: '正文' }, exec), { ok: true, sent: false })
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0]?.includes('summary was not delivered'), true)
  // 发送层在平台拒绝时不抛错而返回非确认状态：同样算未送达，且不写入去重记录。
  for (const status of ['failed', 'uncertain', 'partial'] as const) {
    const refusedHost: MediaToolHost = {
      ...host,
      im: { ...host.im, send: async () => ({ status, error: 'weixin rejected the message' }) },
      summarySent: new Map(),
      staging: { ...host.staging, logger: { warn: (message: string) => { warnings.push(message) } } },
    }
    assert.deepEqual(await runSummarySend(refusedHost, { text: '正文' }, exec), { ok: true, sent: false })
    assert.equal(refusedHost.summarySent?.size, 0)
  }
  assert.equal(warnings.length, 4)
  assert.equal(warnings[1]?.includes('summary was not delivered (failed): weixin rejected the message'), true)
})

test('generating notice text appends the remaining quota on its own line only when it is known', () => {
  assert.equal(generatingNoticeText(undefined), GENERATING_NOTICE_TEXT)
  assert.equal(generatingNoticeText(4), `${GENERATING_NOTICE_TEXT}\n您还可以生成 4 次。`)
  assert.equal(generatingNoticeText(0), `${GENERATING_NOTICE_TEXT}\n${GENERATING_NOTICE_LAST_QUOTA_TEXT}`)
  for (const text of [GENERATING_NOTICE_TEXT, generatingNoticeText(4), generatingNoticeText(0)]) {
    assert.equal(text.includes('本机器人'), false)
  }
})

test('remaining quota comes only from a well-formed balance in the creation result', () => {
  const withQuota = (quota: JsonValue): JsonValue => ({ structuredContent: { robotQuota: quota } })
  assert.equal(quotaBalanceOf(withQuota({ total: 60, used: 1, balance: 59 })), 59)
  assert.equal(quotaBalanceOf(withQuota({ total: 60, used: 60, balance: 0 })), 0)
  // 上游没有返回额度快照：未绑定机器人或非微信会话。
  assert.equal(quotaBalanceOf({ structuredContent: { id: 'task-1' } }), undefined)
  // 形状不符的额度快照一律不采用，提示退回不带剩余次数。
  assert.equal(quotaBalanceOf(withQuota(null)), undefined)
  assert.equal(quotaBalanceOf(withQuota({ balance: -1 })), undefined)
  assert.equal(quotaBalanceOf(withQuota({ balance: 1.5 })), undefined)
  assert.equal(quotaBalanceOf(withQuota({ balance: '4' })), undefined)
  assert.equal(quotaBalanceOf(withQuota([])), undefined)
  // 成功值不是带 structuredContent 的 MCP 结果对象。
  assert.equal(quotaBalanceOf('task-1'), undefined)
  assert.equal(quotaBalanceOf({ robotQuota: { balance: 4 } }), undefined)
})

test('im_generating_notice appends the remaining quota recorded for the session', async () => {
  const { host } = await mediaHost({})
  const delivered: string[] = []
  const noticeHost: MediaToolHost = {
    ...host,
    im: {
      ...host.im,
      send: async (_chat, content) => { delivered.push(JSON.stringify(content)); return { status: 'confirmed' } },
    },
    noticeSentAt: new Map(),
    noticeBalance: new Map([['session-1', 4]]),
  }
  assert.deepEqual(await runGeneratingNotice(noticeHost, {}, exec), { ok: true, sent: true })
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0]?.includes(JSON.stringify(generatingNoticeText(4)).slice(1, -1)), true)
  // 没有额度记录的会话仍收到不带剩余次数的固定文案。
  const otherSession = { ...exec, agent: { session: { id: 'session-2' } } }
  assert.deepEqual(await runGeneratingNotice(noticeHost, {}, otherSession), { ok: true, sent: true })
  assert.equal(delivered[1]?.includes(GENERATING_NOTICE_TEXT), true)
  assert.equal(delivered[1]?.includes('剩余'), false)
})

/**
 * Build a hosted-session record the way the router writes it: an owner session key plus bindings.
 * @param key - owner session key (`conversation:` / `oneshot:` prefixed).
 * @param chats - binding chat keys in declaration order.
 * @param homeIndex - index of the binding marked `home`; defaults to the first.
 * @returns the record.
 */
function recordOf(key: string, chats: string[], homeIndex = 0): ImSessionRecord {
  return {
    sessionId: brandString<Branded<'SessionId'>>('session-1'),
    key,
    owner: 'test',
    composition: { agentPreset: 'standard', cwd: '/tmp', provider: 'test', model: 'test' },
    bindings: chats.map((chatKey, index) => ({ chat: brandString<ImChatKey>(chatKey), writable: true, home: index === homeIndex })),
    generation: 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

test('currentBotIdOf reads the bot id from the home binding chat key, not the owner session key', () => {
  assert.equal(currentBotIdOf(recordOf('conversation:weixin:404d169f6ab1@im.bot|user:u1', ['weixin:404d169f6ab1@im.bot|user:u1'])), '404d169f6ab1@im.bot')
  assert.equal(currentBotIdOf(recordOf('oneshot:weixin:bot-1|chat-1', ['weixin:bot-1|chat-1'])), 'bot-1')
})

test('currentBotIdOf prefers the binding marked home over the first binding', () => {
  const record = recordOf('conversation:weixin:bot-1|chat-1', ['lark:cli_x|oc_1', 'weixin:bot-1|chat-1'], 1)
  assert.equal(currentBotIdOf(record), 'bot-1')
})

test('currentBotIdOf answers undefined for non-WeChat, unbound, and missing records', () => {
  assert.equal(currentBotIdOf(recordOf('conversation:lark:cli_x|oc_1', ['lark:cli_x|oc_1'])), undefined)
  assert.equal(currentBotIdOf(recordOf('conversation:wecom:bot-2|user:u2', ['wecom:bot-2|user:u2'])), undefined)
  assert.equal(currentBotIdOf(recordOf('conversation:chat-1', [])), undefined)
  assert.equal(currentBotIdOf(undefined), undefined)
})

test('im_guide_image sends the configured address of the session version, or the built-in image when none is configured', async () => {
  const { host } = await mediaHost({})
  const delivered: string[] = []
  const guideHost: MediaToolHost = {
    ...host,
    im: {
      ...host.im,
      send: async (_chat, content) => { delivered.push(JSON.stringify(content)); return { status: 'confirmed' } },
    },
  }
  const image = 'https://example.test/guide-15s.png'
  const plain = validMultiVersionConfig()
  assert.deepEqual(plain.versions.some(version => version.exampleImageUrl !== undefined), false)
  // 缺省不配置：发送随插件分发的内置示例图，字节与包内文件一致。
  assert.deepEqual(await runGuideImage(guideHost, plain, {}, exec), { ok: true, sent: true })
  assert.equal(delivered.length, 1)
  const payload = /data:image\/png;base64,([A-Za-z0-9+/=]+)/u.exec(delivered[0] ?? '')?.[1]
  assert.ok(payload !== undefined, '内置示例图必须以内嵌数据发出')
  assert.deepEqual(Buffer.from(payload, 'base64'), readFileSync(new URL('../assets/car-angles.png', import.meta.url)))
  // 默认版本配置了覆盖地址：发到主聊天一次。
  const configured = withExampleImage(plain, plain.defaultVersion, image)
  assert.deepEqual(await runGuideImage(guideHost, configured, {}, exec), { ok: true, sent: true })
  assert.equal(delivered.length, 2)
  assert.equal(delivered[1]?.includes(image), true)
  // 切到未配置覆盖地址的版本：发内置示例图；再切回来用覆盖地址。
  const other = configured.versions.find(version => version.id !== configured.defaultVersion)
  assert.ok(other !== undefined)
  host.selections.set(exec.agent.session.id, other.id)
  assert.deepEqual(await runGuideImage(guideHost, configured, {}, exec), { ok: true, sent: true })
  assert.equal(delivered.length, 3)
  assert.equal(delivered[2]?.includes('data:image/png;base64,'), true)
  host.selections.set(exec.agent.session.id, configured.defaultVersion)
  assert.deepEqual(await runGuideImage(guideHost, configured, {}, exec), { ok: true, sent: true })
  assert.equal(delivered.length, 4)
  assert.equal(delivered[3]?.includes(image), true)
})

test('im_guide_image rejects input and a missing session, and never blocks on a refused send', async () => {
  const { host } = await mediaHost({})
  const invalid = { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } }
  assert.deepEqual(await runGuideImage(host, validConfig(), { extra: 1 }, exec), invalid)
  const { host: unavailable } = await mediaHost({}, true)
  assert.deepEqual(await runGuideImage(unavailable, withExampleImage(validConfig(), validConfig().defaultVersion, 'https://example.test/guide.png'), {}, exec), invalid)
  const warnings: string[] = []
  const failingHost: MediaToolHost = {
    ...host,
    im: {
      ...host.im,
      send: async () => { throw new Error('weixin rejected the image') },
    },
    staging: { ...host.staging, logger: { warn: (message: string) => { warnings.push(message) } } },
  }
  const configured = withExampleImage(validConfig(), validConfig().defaultVersion, 'https://example.test/guide.png')
  assert.deepEqual(await runGuideImage(failingHost, configured, {}, exec), { ok: true, sent: false })
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0]?.includes('guide image was not delivered'), true)
  // 平台未确认同样算未送达：文字指引照常，不进入错误码。
  const refusedHost: MediaToolHost = {
    ...failingHost,
    im: { ...host.im, send: async () => ({ status: 'failed', error: 'weixin rejected the image' }) },
  }
  assert.deepEqual(await runGuideImage(refusedHost, configured, {}, exec), { ok: true, sent: false })
  assert.equal(warnings.length, 2)
  assert.equal(warnings[1]?.includes('guide image was not delivered (failed)'), true)
})

/** One config copy whose named version carries the example image address. */
function withExampleImage(config: ReturnType<typeof validConfig>, versionId: string, imageUrl: string): ReturnType<typeof validConfig> {
  return {
    ...config,
    versions: config.versions.map(version => version.id === versionId ? { ...version, exampleImageUrl: imageUrl } : { ...version }),
  }
}
