/**
 * 切换演练测试（工单 M5，`upstream-sync.md` 附录 B.2 场景 B）：占位「官方适
 * 配器」`DrillAdapter`（聊天键方案 `drill:<botId>|chat:<id>`，与
 * `wecomKeyScheme` 不同构）经同一 `bootComposition()` 以 `im-wecom` 模块映射
 * 的方式替换，业务插件（router / output-card / bots）零改动。
 *
 * 步骤：①真实企微适配器在共享存储 facility 上跑一条群聊 @，生成
 * `wecomKeyScheme` 的会话记录；②停用 IM 行后对同一 facility 跑
 * `remapChatKeys({ from: wecomKeyScheme, to: drillKeyScheme })`——同一
 * `DomainFacility` 上 `im_sessions` 只能打开一次，迁移必须先于宿主打开（维护
 * 模式），断言 `report` 的改写计数与 `manualSources` 清单；③第二次运行改写为
 * 零（幂等，同时证明持久化绑定已是占位方案）；④占位适配器推一条群 @：提供者
 * 规则零改动即命中（规则按 bot 匹配，占位适配器与注册表记录同平台主键
 * `aibot_demo`，id 方案差异不参与），会话键落到占位方案，模型收到 `<im-chat>`
 * 头，渲染器流式到终态。
 *
 * 已知边界（偏离验收人提示的「会话 id 与源 boot 相同」断言，见工单交付报告）：
 * `remapChatKeys` 的契约只重写 `bindings[].chat` 与 meta，不改写记录键；宿主
 * 按记录键解析会话并以键哈希派生 sessionId，因此迁移后的对话在新键下开启新
 * 会话——迁移保留历史记录（老记录与其绑定改写后原样留存），不延续同一
 * sessionId。断言键级迁移与记录保留，不断言 session id 相等。
 * 运行：`pnpm --filter @yootun/dsh-bundle-yootun test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImMessageKey } from '@deepseek-ai/dsh-im'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { remapChatKeys, wecomKeyScheme } from '@yootun/dsh-im-kit'
import { WecomBot } from '@yootun/cordis-plugin-im-adapter-wecom'
import { FakeWecomPlatform } from '../../dsh-im-adapter-wecom/tests/support/fake-wecom-platform.ts'
import { MemoryStorageBackend } from './support/memory-backend.ts'
import { drillKeyScheme } from './support/drill-adapter.ts'
import {
  bootComposition, waitFor, DRILL_CHAT_ID, DRILL_MSG_ID, DRILL_USER_ID,
} from './support/boot-composition.ts'

/** The registry credential reference the seeded wecom binding resolves under. */
const WECOM_CREDENTIAL = 'YOOTUN_IM_SECRET_WECOM_000000000000'

test('the switch drill migrates stored chat keys and routes the placeholder adapter with unchanged rules', { timeout: 60_000 }, async () => {
  // 共享存储 facility：三个阶段打开同一存储（facility 的 `im_sessions` 域在每
  // 阶段之间由各自的宿主 / 迁移入口关闭），记录跨 boot 存续。
  const backend = new MemoryStorageBackend()
  const storageCtx = new Context()
  await storageCtx.plugin(Storage)
  storageCtx.storage.backend.register('memory', backend)
  const facility = new DomainFacility(storageCtx, { backend: 'memory', routes: {} })
  storageCtx.provide('storageDomain', facility)

  // ① 源 boot：真实企微适配器（注册表动态挂载 + 提供者规则）在 wecom 方案下
  // 建立每聊天会话并流式收尾。
  const sourcePlatform = new FakeWecomPlatform()
  const source = await bootComposition(undefined, {
    botId: 'aibot_demo',
    platform: sourcePlatform,
    credential: WECOM_CREDENTIAL,
    secret: 'wecom-secret-1',
  }, undefined, { storage: facility })
  try {
    // 注册表动态挂载（静态 im-wecom 行停用），订阅回执后 bot 在线。
    const bot = await waitFor(() => source.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'), 15_000)
    assert.ok(bot instanceof WecomBot)
    await waitFor(() => bot.selfId === 'aibot_demo' ? true : undefined, 15_000)
    sourcePlatform.push({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'evt-drill-src' },
      body: {
        msgid: 'msg_drill_src', aibotid: 'aibot_demo', chattype: 'group', chatid: DRILL_CHAT_ID,
        from: { userid: DRILL_USER_ID }, msgtype: 'text', text: { content: '@Demo助手 你好' },
      },
    })
    const sourceRecord = await waitFor(
      () => source.ctx.im.sessions.get(`conversation:wecom:aibot_demo|group:${DRILL_CHAT_ID}`), 15_000)
    assert.equal(sourceRecord.owner, 'yootun-im-router')
    assert.equal(sourceRecord.meta?.ruleId, 'bot:aibot_demo')
    // 流式终态落定后再收尾，dispose 不打断在途回复。
    await waitFor(() => sourcePlatform.sent('aibot_respond_msg')
      .some(entry => (entry.body as { msgtype?: string }).msgtype === 'stream'
        && (entry.body as { stream?: { finish?: boolean } }).stream?.finish === true), 15_000)
  } finally {
    await source.close()
  }

  // ② 迁移（维护模式：本阶段只有存储，IM 宿主不在场，`im_sessions` 可迁移入口独占打开）。
  const remapCtx = new Context()
  await remapCtx.plugin(Storage)
  remapCtx.storage.backend.register('memory', backend)
  remapCtx.provide('storageDomain', facility)
  try {
    const report = await remapChatKeys(remapCtx, { from: wecomKeyScheme, to: drillKeyScheme })
    assert.equal(report.dryRun, false)
    assert.equal(report.remapped.size, 1, 'exactly the one stored binding was rewritten')
    assert.deepEqual(
      report.remapped.get(`wecom:aibot_demo|group:${DRILL_CHAT_ID}`),
      `drill:aibot_demo|chat:${DRILL_CHAT_ID}`,
    )
    assert.deepEqual([...report.sessions], [`conversation:wecom:aibot_demo|group:${DRILL_CHAT_ID}`])
    assert.deepEqual(report.manualSources, [{ from: 'wecom:aibot_demo', to: 'drill:aibot_demo' }],
      'the im.sources bot entry an operator must rewrite')

    // ③ 幂等：第二次运行零改写——同时证明存储里的绑定已是占位方案。
    const second = await remapChatKeys(remapCtx, { from: wecomKeyScheme, to: drillKeyScheme })
    assert.equal(second.remapped.size, 0)
    assert.deepEqual(second.sessions, [])
    assert.deepEqual(second.manualSources, [])
  } finally {
    await remapCtx.fiber.dispose()
  }

  // ④ 占位适配器 boot：同一 `bootComposition()`、同一注册表种子（提供者规则
  // 零改动）、`im-wecom` 行换成 `DrillAdapter` 模块。
  const drillPlatform = new FakeWecomPlatform()
  const drill = await bootComposition(undefined, {
    botId: 'aibot_demo',
    platform: drillPlatform,
    credential: WECOM_CREDENTIAL,
    secret: 'wecom-secret-1',
  }, undefined, { storage: facility, drill: true })
  try {
    assert.ok(drill.drill)
    const drillHeader = new RegExp(
      `<im-chat key="drill:aibot_demo\\|chat:${DRILL_CHAT_ID}" source="yootun-all" type="group" user="${DRILL_USER_ID}" \\/>`, 'u')
    const record = await waitFor(
      () => drill.ctx.im.sessions.get(`conversation:drill:aibot_demo|chat:${DRILL_CHAT_ID}`), 15_000)
    assert.equal(record.owner, 'yootun-im-router')
    assert.equal(record.meta?.ruleId, 'bot:aibot_demo', 'the provider rule routed the placeholder adapter unchanged')
    assert.equal(record.bindings[0]?.chat, `drill:aibot_demo|chat:${DRILL_CHAT_ID}`)
    assert.equal(record.bindings[0]?.writable, true, 'the wildcard bot source admits the placeholder bot')

    // 模型收到占位方案的 `<im-chat>` 头。
    await waitFor(() => drill.model.requests.some((_, index) => drillHeader.test(drill.model.promptText(index))), 15_000)
    assert.ok(drill.model.requests.some((_, index) => drillHeader.test(drill.model.promptText(index))))

    // 渲染器经占位适配器流式到终态（内存记录：open + tick + close）。
    await waitFor(() => drill.drill?.adapter.last('stream.close') !== undefined, 15_000)
    assert.ok(drill.drill.adapter.last('stream.open') !== undefined)
    assert.ok(drill.drill.adapter.calls('stream.tick').length > 0)

    // 迁移保留历史记录：旧键的记录还在，绑定已是占位方案（不延续 sessionId 的
    // 边界见文件头说明）。
    const preserved = drill.ctx.im.sessions.get(`conversation:wecom:aibot_demo|group:${DRILL_CHAT_ID}`)
    assert.ok(preserved !== undefined, 'the migrated record survives under its original key')
    assert.equal(preserved.bindings[0]?.chat, `drill:aibot_demo|chat:${DRILL_CHAT_ID}`)

    // 占位消息作为一条消息被宿主记录（幂等键 `<bot>|<msgid>`），终态已处理。
    const outcome = await waitFor(
      () => drill.ctx.im.store.state(brandString<ImMessageKey>(`drill:aibot_demo|${DRILL_MSG_ID}`))?.outcome, 15_000)
    assert.equal(outcome?.kind, 'handled')
    assert.equal(outcome?.by, 'yootun-im-router')
  } finally {
    await drill.close()
  }

  await storageCtx.fiber.dispose()
})
