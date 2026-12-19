/**
 * 微信视频交付的 bundle 绑定钉子：bootComposition 的真实 IM 服务与 FakeAdapter
 * 模拟平台上，`mediaToolHostOf` 构造的宿主面必须能把文本与视频文件发到平台。
 * IM 发送按箭头函数转发保持 `this` 绑定——剥离引用会把 IM 实现的方法脱离宿主，
 * 自动交付与固定回复都到不了平台。文件发送走生产同款 `sendVideoPublishChecked`
 * 发布复核路径。交付、进度、补发与链接兜底的状态机断言由插件包的 confirmation
 * 夹具覆盖。运行：`pnpm --filter @yootun/dsh-bundle-yootun test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey, ImSessionRecord, ImSourceId } from '@deepseek-ai/dsh-im'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { FakeAdapter } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { bootComposition } from './support/boot-composition.ts'
import { defaultStagingIndex } from '@yootun/dsh-im-weixin-video/src/stage.ts'
import { mediaToolHostOf, type MediaToolHost } from '@yootun/dsh-im-weixin-video/src/tools.ts'
import { sendVideoPublishChecked, type SendVideoLimits } from '@yootun/dsh-im-weixin-video/src/send-video.ts'
import type { ToolsConfig } from '@yootun/dsh-im-weixin-video/src/config.ts'

const PLATFORM_BOT = 'fake:bot'
const VIDEO_URL = 'https://media.example.test/bundle-pin.mp4'

/** 一次绑定钉子组合：宿主面、目标聊天、会话记录与模拟平台。 */
interface DeliveryPin {
  readonly ctx: Awaited<ReturnType<typeof bootComposition>>['ctx']
  readonly host: MediaToolHost
  readonly chat: ImChatKey
  readonly sessionRecord: ImSessionRecord
  readonly adapter: FakeAdapter
  close(): Promise<void>
}

/**
 * 挂一套绑定钉子组合：bootComposition 提供真实 ImService 与 FakeAdapter，
 * `mediaToolHostOf` 在同一 ctx 上构造生产同款宿主面。
 */
async function bootPin(): Promise<DeliveryPin> {
  const composition = await bootComposition()
  const root = await mkdtemp(join(tmpdir(), 'weixin-video-pin-'))
  const ctx = composition.ctx
  ctx.provide('yootunWorkbench', {})
  const config: ToolsConfig = {
    role: 'tools',
    defaultVersion: 'pin',
    versions: [{
      id: 'pin',
      name: '钉子模板',
      steps: [{ key: 'front', label: '图1', hint: '车头' }],
      promptTemplate: '钉子提示词',
      defaults: { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false },
    }],
    staging: { dir: join(root, 'staging'), ttlMs: 3_600_000, maxBytes: 20_000_000 },
    wait: { minSeconds: 1, maxSeconds: 2, pollIntervalSeconds: 3600, maxPolls: 1, continuationIntervalSeconds: 3600, continuationMaxPolls: 1 },
    send: { maxBytes: 20_000_000, timeoutMs: 30_000 },
    generation: { channel: 'pin-channel', model: 'pin-model' },
  }
  const host = mediaToolHostOf(ctx, config, { root: join(root, 'staging'), index: defaultStagingIndex, logger: { warn: () => {} } })
  ctx.im.sources.provide({ id: 'pin', bot: PLATFORM_BOT, writable: true, chats: [], users: [] })
  const chat = brandString<ImChatKey>(`${PLATFORM_BOT}|user:pin-user`)
  const sessionRecord = await ctx.im.sessions.ensure({
    key: `conversation:${chat}`,
    owner: 'bundle-pin',
    composition: { agentPreset: 'im', cwd: root, provider: 'mock', model: 'mock' },
    chat,
  })
  // 出站聊天准入：真实 IM 服务只向已登记的聊天投递（与 reply-latency 同款）。
  await ctx.im.store.touchChat({
    key: chat,
    bot: PLATFORM_BOT,
    ref: { id: 'user:pin-user', type: 'direct' },
    source: brandString<ImSourceId>('pin'),
  })
  return {
    ctx,
    host,
    chat,
    sessionRecord,
    adapter: composition.fake,
    close: async () => {
      await composition.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('宿主面文本发送经真实 IM 服务到达模拟平台', async () => {
  const pin = await bootPin()
  try {
    const outcome = await pin.host.im.send(pin.chat, h('message', h.text('绑定钉子')), { session: pin.sessionRecord.sessionId, signal: AbortSignal.timeout(5_000) })
    assert.equal(outcome.status, 'confirmed', `文本发送必须确认送达：${JSON.stringify(outcome)}`)
    assert.ok(
      pin.adapter.calls('send').some(operation => JSON.stringify(operation.payload ?? '').includes('绑定钉子')),
      '文本必须实际到达模拟平台',
    )
  } finally {
    await pin.close()
  }
})

test('视频文件经发布复核路径到达模拟平台', async () => {
  const pin = await bootPin()
  try {
    // 产物下载不出进程：固定返回一段合法 mp4 字节（SendVideoLimits 的测试注入面）。
    const limits: SendVideoLimits = {
      ...pin.host.send,
      fetch: (async () => new Response(new Uint8Array([0x66, 0x74, 0x79, 0x70]), {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      })) as typeof fetch,
    }
    const publish = await sendVideoPublishChecked<{ readonly session: { readonly id: SessionId } }>(
      pin.host,
      { session: pin.sessionRecord, operationId: 'send-pin-1', canSend: () => true },
      VIDEO_URL,
      'bundle-pin.mp4',
      { session: { id: pin.sessionRecord.sessionId } },
      undefined,
      limits,
      undefined,
    )
    assert.equal(publish.status, 'confirmed', `文件发布必须确认送达：${JSON.stringify(publish)}`)
    assert.ok(
      pin.adapter.calls('send').some(operation => JSON.stringify(operation.payload ?? '').includes('bundle-pin.mp4')),
      '文件卡片必须实际到达模拟平台',
    )
  } finally {
    await pin.close()
  }
})

test('链接兜底文本经宿主面到达模拟平台并携带有效地址', async () => {
  const pin = await bootPin()
  try {
    const outcome = await pin.host.im.send(
      pin.chat,
      h('message', h.text(`视频已生成，未能确认文件是否送达；请点击链接查看（以生成方页面的有效期为准）：${VIDEO_URL}`)),
      { session: pin.sessionRecord.sessionId, signal: AbortSignal.timeout(5_000) },
    )
    assert.equal(outcome.status, 'confirmed')
    assert.ok(
      pin.adapter.calls('send').some(operation => JSON.stringify(operation.payload ?? '').includes(VIDEO_URL)),
      '链接兜底必须实际到达模拟平台',
    )
  } finally {
    await pin.close()
  }
})

test('当前来源撤销写权限或解析目标变化后，后台消息不能到达平台', async () => {
  const pin = await bootPin()
  try {
    const before = pin.adapter.calls('send').length
    const send = () => pin.host.im.send(pin.chat, h('message', h.text('进度')), { session: pin.sessionRecord.sessionId })
    const off = pin.ctx.on('im/resolve-chat', async (_request, next) => ({
      ...await next(), key: brandString<ImChatKey>('fake:bot|other'),
    }))
    assert.equal((await send()).status, 'failed')
    off()
    const deny = pin.ctx.on('im/resolve-chat', async () => { throw new Error('access denied') })
    assert.equal((await send()).status, 'failed')
    deny()
    const source = pin.ctx.im.sources.list().find(item => item.bot === PLATFORM_BOT || item.bot === '*')
    assert.ok(source)
    source.writable = false
    assert.equal((await send()).status, 'failed')
    assert.equal(pin.adapter.calls('send').length, before)
  } finally {
    await pin.close()
  }
})
