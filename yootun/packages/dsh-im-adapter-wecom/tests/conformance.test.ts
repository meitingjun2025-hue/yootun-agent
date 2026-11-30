/**
 * conformance 用例（设计规格 5.11）：两个模式挂上 `FakeAdapter` 跑
 * `runConformance`（注册元素原生渲染、语料文本守恒、报告完整）、
 * `renderCorpus`（goldens 已由 markdown / card 用例逐案落盘，这里断言语料覆
 * 盖完整），并把 `streamingScripts()` 的每条脚本经真实 `WecomBot` 的 core 流
 * 式调度器驱动到 `finish=true` 终态。
 *
 * card 的 skip 清单是设计行为：正文按官方《模板卡片》建议截断进
 * `main_title.title`（26 字）与 `main_title.desc`（30 字），超出部分体现在
 * 降级报告（`RenderReport.dropped`，reason `truncated`）——这些语料案的文本
 * 运行被截断，文本守恒检查不适用。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori, Status, type Target } from '@deepseek-ai/cordis-plugin-im-core'
import * as Markdown from '@deepseek-ai/cordis-plugin-im-markdown'
import { mountFakeAdapter, renderCorpus, runConformance, streamingScripts } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { Config, type WecomConfig } from '../src/config.ts'
import WecomBot from '../src/index.ts'
import { createWecomMarkdownMode } from '../src/modes/markdown.ts'
import { createWecomCardMode } from '../src/modes/card.ts'
import { FakeWecomPlatform } from './support/fake-wecom-platform.ts'

/** The corpus cases whose text runs the designed main_title truncation cuts. */
const CARD_TRUNCATED_CASES = [
  'text', 'inline-marks', 'link', 'at-here', 'headings', 'list-ordered', 'blockquote', 'code-block',
  'code-block-plain', 'divider', 'table', 'table-cells', 'image-inline', 'button-inline', 'form',
  'fallback', 'title-and-quote', 'forward', 'long-cjk', 'everything',
] as const

test('the markdown mode passes conformance over the shared corpus', async () => {
  const mounted = await mountFakeAdapter({ modes: { markdown: createWecomMarkdownMode({ streamIntervalMs: 1500 }) } })
  await mounted.ctx.plugin(Markdown)
  try {
    const result = await runConformance(mounted.bot, 'markdown')
    assert.deepEqual(result.problems, [])
    assert.equal(result.ok, true)
    assert.ok(result.cases > 30, `the run covered ${result.cases} cases`)
    // 唯一的预期 skip：`<title>` 是信封标签，不经注册表树。
    assert.deepEqual(result.skipped.map(entry => entry.case), ['native:title'])
  } finally {
    await mounted.ctx.fiber.dispose()
  }
})

test('the card mode passes conformance with the documented truncation skips', async () => {
  const mounted = await mountFakeAdapter({ modes: { card: createWecomCardMode({ buttons: true }) } })
  await mounted.ctx.plugin(Markdown)
  try {
    const result = await runConformance(mounted.bot, 'card', { skip: [...CARD_TRUNCATED_CASES] })
    assert.deepEqual(result.problems, [])
    assert.equal(result.ok, true)
    assert.deepEqual(result.skipped.map(entry => entry.case.replace('corpus:', '')).sort(), [...CARD_TRUNCATED_CASES].sort())
  } finally {
    await mounted.ctx.fiber.dispose()
  }
})

test('renderCorpus covers the whole corpus for both modes', async () => {
  const mounted = await mountFakeAdapter({
    modes: {
      markdown: createWecomMarkdownMode({ streamIntervalMs: 1500 }),
      card: createWecomCardMode({ buttons: true }),
    },
  })
  await mounted.ctx.plugin(Markdown)
  try {
    const markdown = await renderCorpus(mounted.bot, 'markdown')
    const card = await renderCorpus(mounted.bot, 'card')
    assert.ok(markdown.length > 30)
    assert.ok(card.length > 30)
    for (const rendering of markdown) {
      assert.ok(rendering.payloads.length >= 1, `${rendering.name} rendered at least one payload`)
      const text = (rendering.payloads[0] as { markdown?: { content?: string } }).markdown?.content
      assert.ok(text !== undefined || rendering.payloads.some(payload => (payload as { msgtype: string }).msgtype !== 'markdown'))
    }
    for (const rendering of card) {
      assert.equal((rendering.payloads[0] as { template_card?: { card_type?: string } }).template_card?.card_type, 'button_interaction')
    }
  } finally {
    await mounted.ctx.fiber.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// streamingScripts through the real scheduler

function streamConfig(): WecomConfig {
  return {
    botId: 'aibot_demo', secret: 'secret-1', wsUrl: 'wss://openws.work.weixin.qq.com', allowInsecureWs: false,
    reply: { windowMs: 23 * 60 * 60 * 1000, timeoutMs: 2000 },
    // rotateAfterMs 取小值：core 调度器把剩余刷新摊派到窗口末，短窗口让脚本
    // 的中间状态在毫秒级节奏里真的发布（生产默认 8.5 分钟，节奏 ≈ intervalMs）。
    stream: { enabled: true, rotateAfterMs: 2_000, intervalMs: 5 },
    rate: { perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 60_000 },
    admit: { compatSources: false, feedback: false },
    cards: { buttons: true },
    ws: {
      retryTimes: 0, retryInterval: 10, retryLazy: 20, connectTimeoutMs: 1000, heartbeatMs: 10_000,
      displacedBackoffMs: 60_000, maxFrameBytes: 1024 * 1024, maxPendingEvents: 64, maxQueueBytes: 8 * 1024 * 1024,
      maxIntakeRetries: 5,
    },
  }
}

/** Mount a connected WecomBot on the fake platform; streams open passively through the scripted referrer. */
async function mountBot(): Promise<{ ctx: Context; bot: WecomBot; platform: FakeWecomPlatform }> {
  const platform = new FakeWecomPlatform()
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  ctx.on('http/websocket', () => platform)
  // 语料脚本里的媒体来源没有真实字节：任何抓取都回一小段字节，上传走假平台三步。
  ctx.on('http/fetch', async () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
  await ctx.plugin(WecomBot, Config(streamConfig()))
  const bot = ctx.bots.find((candidate): candidate is WecomBot => candidate instanceof WecomBot)
  if (bot === undefined) throw new Error('the wecom bot did not mount')
  setTimeout(() => platform.open(), 5)
  const deadline = Date.now() + 5000
  while (bot.status !== Status.ONLINE && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(bot.status, Status.ONLINE)
  return { ctx, bot, platform }
}

const streamTarget: Target = {
  chat: { id: 'group:wrChat1', type: 'group' },
  referrer: { v: 1, kind: 'message', reqId: 'req-script', chatType: 'group', chatId: 'wrChat1', userid: 'u1', msgid: 'm-script', at: Date.now() },
}

test('every streaming script runs the scheduler to a finished stream', { timeout: 30_000 }, async () => {
  const booted = await mountBot()
  try {
    for (const script of streamingScripts()) {
      const framesBefore = booted.platform.sent('aibot_respond_msg').length
      const stream = booted.bot.stream(streamTarget, { firstDelayMs: 0, intervalMs: 5 })
      assert.equal(stream.strategy, 'edit', `${script.name} opens with the edit strategy`)
      stream.update(script.states[0]!)
      await new Promise(resolve => setTimeout(resolve, 40))
      for (const state of script.states.slice(1)) {
        stream.update(state)
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      const result = await stream.close(script.states.at(-1))
      assert.equal(stream.state, 'closed', `${script.name} closed`)
      const frames = booted.platform.sent('aibot_respond_msg').slice(framesBefore)
      const streamFrames = frames
        .map(entry => (entry.body as { stream?: { id: string; finish: boolean; content: string } }).stream)
        .filter((frame): frame is { id: string; finish: boolean; content: string } => frame !== undefined)
      assert.equal(streamFrames.at(-1)?.finish, true, `${script.name} finished its stream on the platform`)
      // 短窗口下的摊派节奏里中间状态会合并；至少发布过一次中间刷新再收终态。
      assert.ok(streamFrames.length >= 2, `${script.name} published ${streamFrames.length} frames`)
      // media-appears 的终态带图片部件，调度器按多部件 resend；其余脚本一条消息。
      assert.ok(result.handle.parts.length >= 1, `${script.name} resolved a handle`)
      // 下一条脚本用新的 req_id，互不串扰。
      streamTarget.referrer = { ...(streamTarget.referrer as { reqId: string; msgid: string }), reqId: `req-${script.name}`, msgid: `m-${script.name}` }
    }
    assert.equal(booted.platform.sent('aibot_send_msg').length, 0, 'every script stayed passive')
  } finally {
    await booted.ctx.fiber.dispose()
  }
})
