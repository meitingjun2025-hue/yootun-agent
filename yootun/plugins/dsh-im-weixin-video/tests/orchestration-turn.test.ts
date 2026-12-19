/**
 * 宿主编排集成回归：真实 Agent loop、真实 preset、真实策略入站钩子、结构化假
 * T 与微信网络替身共同驱动五图收集 → 判图汇总 → 真实 relay 确认 → 一次受理 →
 * 三次后台查询 → 文件交付与收尾；并用实际 `yootun-text` 渲染器断言「固定回复
 * 零额外推理、终态空正文不追加文本」。覆盖验收单 M02–M05 的可测面：current
 * 两向与正式核对单的单一发送者、前一步正文与静默读取的两向授权、当前步混排、
 * unprocessed 不提前结轮、排队 followup、清单/汇总/受理/取消/进度/明确拒绝
 * 的独占直发与零额外推理、进度回合按终态说明回执与 reply 语义固化直发、补答
 * 与收束的十项口径、发送失败与回执不明的待核对、业务拒绝收尾；以及追
 * 加上下文经 tools/post-execute 入日志与下一请求、正文与确认行 partial 不重
 * 发不授展示、post-execute 异常外层错误可见且不截断、上传挂起时用户取消的真
 * 实 aborted 投影（不误发上传失败提示）与真实轮次错误和工具错误的投影区分；
 * 文件分件携带会话归属与分件 operationId。另以落盘操作域替身覆盖受理后同一
 * 持久化根重开的启动恢复回归：原会话与换代记录都在重开宿主装配前经
 * `sessions.get` 精确可读，正例按原冻结预算续查交付、原稿草稿经启动恢复进第
 * 二宿主内存并保留在介质且不授展示、零重复副作用，换代记录与 agent 获取在途
 * 发生的换代都零自动动作；宿主会话面
 * （精确读取、错误 id 拒绝、就绪屏障、换代拒绝、清理收场）另测。启动恢复驱动
 * 的资格门槛、会话去重、单会话隔离与取回后两轮核对以替身依赖另测：终局补发按
 * 逐条统一条件区分——文件明确失败且链接从未发起改发链接、失败/取消/过期终局
 * 在说明从未发起时补发一次说明、已确认链接与已尝试未明的分件不再动作；同会话
 * 混合记录重开时已完结记录不因另一条可续记录而被再查原任务。无密钥脚本模型不承担识图判断——判图轮的模型响应由脚本给出，只验
 * 证编排与可见性，不冒称真实识图。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ImChatKey, ImMessage, ImSessionRecord } from '@deepseek-ai/dsh-im'
import {
  createToolName,
  getToolName,
  imageMessageFor,
  latestToolResultOf,
  presetId,
  runUserTurn,
  textResponse,
  toolCall,
  toolCalls,
  waitForIdle,
  type GenerationHarness,
  type ScriptedResponse,
} from './support/generation-host.ts'
import {
  additionalContextMessage,
  collectRelayImage,
  createOrchestrationFixture,
  deliverRelayText,
  mountOrchestrationHarness,
  relayUserMessage,
  renderLastTurn,
  textAndToolCalls,
  OrchestrationHost,
  PersistedOperationDomain,
} from './support/orchestration-host.ts'
import { validConfig, validMultiVersionConfig, validPolicyRoleConfig } from './support/config.ts'
import { createFailureReply } from '../src/failure-reasons.ts'
import { taskRefOf } from '../src/tools.ts'
import type { DraftSlot } from '../src/draft.ts'
import { OPERATION_SCHEMA_VERSION, sendOperationIdOf, sessionOwnershipOf } from '../src/operation-store.ts'
import type { DeliveryPart, OperationRecord } from '../src/operation-store.ts'
import { kickStartupResume } from '../src/startup.ts'
import type { StartupResumeOptions } from '../src/startup.ts'
import { readStaged } from '../src/stage.ts'
import {
  DRAFT_CANCELLED_TEXT,
  GENERATING_NOTICE_TEXT,
  SUMMARY_CONFIRM_LINE,
  SUBMISSION_UNCERTAIN_TEXT,
  UPLOAD_RETRY_TEXT,
  progressText,
  videoReceiptText,
} from '../src/replies.ts'

/** 判图脚本提交的乱序角度归类；媒体 id 与图片注入顺序一一对应。 */
const JUDGE_ITEMS = [
  { id: '1.1', angle: 'cabin' },
  { id: '2.1', angle: 'side' },
  { id: '3.1', angle: 'front' },
  { id: '4.1', angle: 'rear' },
  { id: '5.1', angle: 'scene' },
] as const

/** 判图后无第二次推理的哨兵文案；若被模型请求消费即判定为额外推理。 */
const POSTLUDE_SENTINEL = '判图后不应再有模型推理'

/** 五图编排配置：收集上限即五张，判图轮在第五张登记后立即封轮。 */
function orchestrationPolicyConfig(): ReturnType<typeof validPolicyRoleConfig> {
  const base = validPolicyRoleConfig()
  if (base.role !== 'policy') throw new Error('unreachable')
  return { ...base, collect: { ...base.collect, maxItems: 5 } }
}

/** 一秒轮询的完整编排配置；后台三次查询走真实宿主定时器。 */
function orchestrationToolsConfig(): ReturnType<typeof validConfig> {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  return config
}

/** 双模板的一秒轮询编排配置；默认模板仍是 15 秒版，10 秒版按选择生效。 */
function multiTemplateOrchestrationConfig(): ReturnType<typeof validMultiVersionConfig> {
  const config = validMultiVersionConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  return config
}

/**
 * 构造一条指定序号的文字消息；键沿用图片消息键形态，正文替换为给定文本。
 * @param dest - 会话主绑定聊天键。
 * @param seq - 会话内消息序号。
 * @param text - 独立正文。
 * @returns 策略入站钩子接受的文字消息。
 */
function textMessageFor(dest: ImChatKey, seq: number, text: string): ImMessage {
  const base = imageMessageFor(dest, seq)
  return { ...base, text, content: h('message', h.text(text)) }
}

/**
 * 收集五张真实 relay 图片并驱动判图轮到汇总展示完成。
 * @param harness - 已挂载的 orchestration 夹具。
 * @param host - orchestration 假依赖。
 * @returns nothing。
 */
async function reviewFiveImages(harness: GenerationHarness, host: OrchestrationHost): Promise<void> {
  const { ctx, agent, adapter } = harness
  const sessionId = String(agent.session.id)
  const dest = host.sessionChats.get(sessionId)
  assert.ok(dest !== undefined)
  const judged = waitForIdle(ctx, agent)
  for (let seq = 1; seq <= 5; seq += 1) {
    await collectRelayImage(harness, imageMessageFor(dest, seq), agent)
  }
  adapter.script = [
    toolCall('judge', 'im_media_stage_batch', { items: JUDGE_ITEMS, reply: 'direct' }),
    textResponse(POSTLUDE_SENTINEL),
  ]
  await judged
  assert.equal(adapter.requests.length, 1, `判图恰好一次模型请求：${adapter.requests.length}`)
  assert.equal(adapter.script.length, 1, '判图收尾无第二次推理（哨兵未被消费）')
  assert.equal(host.sent.length, 2, `宿主发出汇总正文与确认行：${host.sent.length}`)
}

/**
 * 从指定序号起收集五张真实 relay 图片并驱动判图轮到汇总展示完成；角度沿用判
 * 图脚本序，媒体 id 按起始序号生成。
 * @param harness - 已挂载的 orchestration 夹具。
 * @param host - orchestration 假依赖。
 * @param firstSeq - 第一张图片的消息序号；媒体 id 为 `<seq>.1`。
 * @returns nothing。
 */
async function collectFiveAndReview(harness: GenerationHarness, host: OrchestrationHost, firstSeq: number): Promise<void> {
  const { ctx, agent, adapter } = harness
  const dest = host.sessionChats.get(String(agent.session.id))
  assert.ok(dest !== undefined)
  const requestsBefore = adapter.requests.length
  const judged = waitForIdle(ctx, agent)
  for (let offset = 0; offset < 5; offset += 1) {
    await collectRelayImage(harness, imageMessageFor(dest, firstSeq + offset), agent)
  }
  const angleOrder = ['cabin', 'side', 'front', 'rear', 'scene'] as const
  adapter.script = [
    toolCall('judge', 'im_media_stage_batch', {
      items: angleOrder.map((angle, offset) => ({ id: `${firstSeq + offset}.1`, angle })),
      reply: 'direct',
    }),
    textResponse(POSTLUDE_SENTINEL),
  ]
  await judged
  assert.equal(adapter.requests.length - requestsBefore, 1, `判图恰好一次模型请求：${adapter.requests.length - requestsBefore}`)
  assert.equal(adapter.script.length, 1, '判图收尾无第二次推理（哨兵未被消费）')
}

/**
 * 收集五张真实 relay 图片并以 `continue` 判图：齐图核对单与回复模式无关，程序
 * 自动发送正文与确认行两件并授展示资格；纯图轮在两件送达后结束，不重
 * 复发送（续文轮不增发核对单）。
 * @param harness - 已挂载的 orchestration 夹具。
 * @param host - orchestration 假依赖。
 * @returns nothing。
 */
async function judgeFiveWithChecklist(harness: GenerationHarness, host: OrchestrationHost): Promise<void> {
  const { ctx, agent, adapter } = harness
  const sessionId = String(agent.session.id)
  const dest = host.sessionChats.get(sessionId)
  assert.ok(dest !== undefined)
  const judged = waitForIdle(ctx, agent)
  for (let seq = 1; seq <= 5; seq += 1) {
    await collectRelayImage(harness, imageMessageFor(dest, seq), agent)
  }
  adapter.script = [
    toolCall('judge', 'im_media_stage_batch', { items: JUDGE_ITEMS, reply: 'continue' }),
    textResponse('判图完成，等待用户下一步。'),
  ]
  await judged
  assert.equal(adapter.requests.length, 1, '纯图片齐图后不再请求模型收尾')
  assert.equal(adapter.script.length, 1, '标准核对单已送达，保留未消费的补答哨兵')
  assert.equal(host.sent.length, 2, 'continue 判图齐图也由程序自动发送核对单两件')
  const autoTexts = sentTextsOf(host)
  assert.match(autoTexts, /5 个角度都收齐了/u, '自动核对单正文完整')
  assert.match(autoTexts, new RegExp(SUMMARY_CONFIRM_LINE), '自动确认行单独一条')
  const ops = ctx.get('yootunWeixinVideoOps')
  assert.ok(ops !== undefined)
  assert.equal(ops.drafts.of(sessionId).shownRevision, ops.drafts.of(sessionId).revision, '两件确认后记展示资格')
}

/**
 * 收集五张真实 relay 图片并以 `continue` 判图，但判图阶段的自动核对单回执失败
 * （正文失败后合并重发仍失败）：得到一份齐图但未展示的草稿，作为回执异常场景
 * 的起点。
 * @param harness - 已挂载的 orchestration 夹具。
 * @param host - orchestration 假依赖。
 * @returns nothing。
 */
async function judgeFiveUndisplayed(harness: GenerationHarness, host: OrchestrationHost): Promise<void> {
  host.sendReceipts.push({ status: 'failed', error: 'platform refused' }, { status: 'failed', error: 'platform refused' })
  const { ctx, agent, adapter } = harness
  const sessionId = String(agent.session.id)
  const dest = host.sessionChats.get(sessionId)
  assert.ok(dest !== undefined)
  const judged = waitForIdle(ctx, agent)
  for (let seq = 1; seq <= 5; seq += 1) {
    await collectRelayImage(harness, imageMessageFor(dest, seq), agent)
  }
  adapter.script = [
    toolCall('judge', 'im_media_stage_batch', { items: JUDGE_ITEMS, reply: 'continue' }),
    textResponse('判图完成，等待用户下一步。'),
  ]
  await judged
  assert.equal(adapter.requests.length, 2, `判图与续文共两次模型请求：${adapter.requests.length}`)
  assert.equal(adapter.script.length, 0, 'continue 判图后模型轮次正常结束')
  assert.equal(host.sent.length, 2, '自动核对单正文与合并重发各一次尝试')
  const ops = ctx.get('yootunWeixinVideoOps')
  assert.ok(ops !== undefined)
  assert.equal(ops.drafts.of(sessionId).shownRevision, undefined, '自动核对单未确认送达不授展示资格')
}

/**
 * 投递一条已登记的确认文字并等待该轮结束。
 * @param harness - 已挂载的 orchestration 夹具。
 * @param host - orchestration 假依赖。
 * @param message - 确认文字消息。
 * @param script - 该轮的模型脚本；调用前设置。
 * @returns nothing。
 */
async function confirmWithMessage(harness: GenerationHarness, host: OrchestrationHost, message: ImMessage, script: ScriptedResponse[]): Promise<void> {
  const { ctx, agent, adapter } = harness
  adapter.script = script
  const idle = waitForIdle(ctx, agent)
  await deliverRelayText(harness, host, message, agent)
  await idle
}

/** 一个测试宿主发送记录的全量正文串，供特征断言。 */
function sentTextsOf(host: OrchestrationHost): string {
  return host.sent.map(entry => JSON.stringify(entry.content)).join('\n')
}

/**
 * 轮询等待一个条件成立；排队轮次与冲刷轮次的 idle 事件时序不固定，用输出条
 * 件收敛代替按 idle 事件分轮断言。
 * @param check - 条件；返回 true 时结束等待。
 * @param label - 超时时的断言说明。
 * @returns nothing。
 */
async function waitForTurnOutput(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`等待超时：${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 受理后同根重开的启动恢复回归：操作行与五份暂存落在同一介质目录，两套独立完整
// 宿主串行装配；原会话与换代记录都在重开宿主装配前经 sessions.get 精确可读。

/** 恢复回归的托管会话 id；重开宿主以同一 id 绑定新一代执行者。 */
const RESUME_SESSION_ID = 'orchestration-resume'

/** 受理后供跨宿主对照的原身份参照；成员都经序列化往返，不含旧宿主内存对象。 */
interface CarriedResumeState {
  /** 宿主会话记录；重开宿主按它核对原会话身份。 */
  readonly session: ImSessionRecord
  /** 受理的服务端任务 id。 */
  readonly taskId: string
  /** 受理的意图 id（持久化行键）。 */
  readonly operationId: string
  /** 受理时的草稿身份。 */
  readonly draftId: string
  /** 受理时的槽位引用（角度 → 槽位）。 */
  readonly slots: [string, DraftSlot][]
  /** 受理时的展示号映射（媒体 id → 展示号）。 */
  readonly ordinals: [string, number][]
}

/** 草稿行载荷的核对投影：只取介质保留断言需要的草稿身份与素材字段。 */
interface DraftRowPayload {
  /** 受理时的草稿身份。 */
  readonly draftId: string
  /** 槽位列表：角度、暂存引用与展示号。 */
  readonly slots: ReadonlyArray<{ readonly angle: string; readonly stagedId: string; readonly ordinal: number }>
  /** 展示号映射：媒体 id → 展示号。 */
  readonly ordinals: ReadonlyArray<readonly [string, number]>
}

/**
 * 读共享介质目录里一行持久化载荷：行文档是持久化信封，业务载荷在 `payload`
 * 内，解出后供介质与内存账本互证。
 * @param sharedRoot - 共享持久化根。
 * @param rowKey - 行键；行文件名即行键加 `.json` 后缀。
 * @returns 解封后的行载荷。
 */
async function readOperationRowOf<T>(sharedRoot: string, rowKey: string): Promise<T> {
  const envelope = JSON.parse(await readFile(join(sharedRoot, 'operation-table', `${rowKey}.json`), 'utf8')) as { payload: string }
  return JSON.parse(envelope.payload) as T
}

/**
 * 在共享持久化根上受理一份五图任务并干净收场：判图汇总、真实 relay 确认、一次
 * 创建与受理落盘；受理后立即收场，查询预算原封留给重开宿主。操作行落在表替身
 * 目录、五份图片落在暂存目录，均供同一根重开的宿主读回。
 * @param sharedRoot - 共享持久化根；暂存与操作表按它组织，写主凭据目录独立自建并随收场删除。
 * @returns 重开前的原身份参照（经序列化往返）。
 */
async function acceptFiveImagesAtRoot(sharedRoot: string): Promise<CarriedResumeState> {
  const toolsConfig = orchestrationToolsConfig()
  toolsConfig.staging.dir = join(sharedRoot, 'staged')
  const domain = new PersistedOperationDomain(join(sharedRoot, 'operation-table'))
  const host = new OrchestrationHost(toolsConfig.staging.dir)
  const leaseHome = await mkdtemp(join(tmpdir(), 'orchestration-lease-'))
  const harness = await mountOrchestrationHarness(toolsConfig, host, RESUME_SESSION_ID, {
    policyConfig: orchestrationPolicyConfig(),
    leaseHome,
    operationDomain: domain,
  })
  try {
    const { ctx } = harness
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const draft = ops.drafts.of(RESUME_SESSION_ID)
    const dest = host.sessionChats.get(RESUME_SESSION_ID)
    assert.ok(dest !== undefined)
    await confirmWithMessage(harness, host, textMessageFor(dest, 6, '确认生成'), [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('确认后不应再有模型推理'),
    ])
    const record = ops.store.ofSession(RESUME_SESSION_ID)[0]
    assert.ok(record !== undefined)
    assert.equal(record.phase, 'accepted')
    assert.ok(record.taskId !== undefined)
    assert.equal(host.mcpCalls.filter(call => call.name === getToolName).length, 0, '受理后零查询，预算完整留给重开宿主')
    assert.equal(record.wait.pollBudget?.pollIntervalSeconds, 1, '受理冻结一秒轮询预算')
    const carried = JSON.parse(JSON.stringify({
      session: host.sessionRecords.get(RESUME_SESSION_ID),
      taskId: record.taskId,
      operationId: record.operationId,
      draftId: draft.draftId,
      slots: [...draft.slots],
      ordinals: [...draft.ordinals],
    })) as CarriedResumeState
    assert.ok(carried.session !== undefined)
    assert.equal(carried.slots.length, 5, '受理时五槽齐备')
    for (const [, slot] of carried.slots) {
      const staged = await readStaged(toolsConfig.staging.dir, slot.stagedId, toolsConfig.staging.ttlMs)
      assert.ok(staged.bytes.length > 0, '暂存引用在重开前即可读')
    }
    return carried
  } finally {
    await harness.cleanup()
    await domain.close()
    await rm(leaseHome, { recursive: true, force: true })
  }
}

test('编排轮：五图判图汇总后，真实 relay 确认一次受理，三次后台查询完成文件交付与收尾，全程零额外模型请求', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-turn', { policyConfig: orchestrationPolicyConfig() })
  let alarm: NodeJS.Timeout | undefined
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)

    // ---- 判图与汇总：一次推理，宿主发两条，展示版本推进，渲染器零输出 ----
    await reviewFiveImages(harness, host)
    const draft = ops.drafts.of(sessionId)
    assert.ok(draft.shownRevision !== undefined)
    assert.equal(draft.shownRevision, draft.revision, '正文与确认行确认后记展示资格')
    const reviewTexts = sentTextsOf(host)
    assert.match(reviewTexts, /5 个角度都收齐了/u, '汇总正文按冻结 ReviewSpec 渲染')
    assert.match(reviewTexts, /· 图1：您发的第 5 张/u, '槽位行按 steps 顺序排列展示号')
    assert.match(reviewTexts, /· 图3：您发的第 2 张/u, '侧视图取第 2 张')
    assert.match(reviewTexts, new RegExp(SUMMARY_CONFIRM_LINE), '确认行单独一条')
    const reviewRendered = await renderLastTurn(agent, sessionRecord)
    assert.deepEqual(reviewRendered.sentCounts, [0, 0], '判图轮终态空正文，渲染器不发送')

    // ---- 真实确认：一次受理、五次上传、一次创建，生成中通知由宿主发送 ----
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    const confirmMessage = textMessageFor(dest, 6, '确认生成')
    const requestsBefore = adapter.requests.length
    await confirmWithMessage(harness, host, confirmMessage, [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('确认后不应再有模型推理'),
    ])
    const record = ops.store.ofSession(sessionId)[0]
    assert.ok(record !== undefined)
    assert.equal(record.phase, 'accepted')
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 1, '一次受理恰好一次创建')
    assert.equal(host.putSizes.length, 5, '五张图全部经假 TOS 上传')
    assert.equal(host.sent.length, 3, '受理通知为第三条宿主发送')
    const acceptTexts = sentTextsOf(host)
    assert.match(acceptTexts, new RegExp(GENERATING_NOTICE_TEXT), '受理通知复用固定首句')
    assert.match(acceptTexts, /您还可以生成 2 次。/u, '额度快照随通知另起一行')
    assert.equal(adapter.requests.length, requestsBefore + 1, '确认轮只消耗一次模型请求')
    assert.equal(adapter.script.length, 1, '受理后无收尾推理（哨兵未被消费）')
    const acceptRendered = await renderLastTurn(agent, sessionRecord)
    assert.deepEqual(acceptRendered.sentCounts, [0, 0], '确认轮终态空正文，渲染器不追加文本')
    const createCall = host.mcpCalls.find(call => call.name === 'mcp__yootun-agent__yootun_video_task_create')
    assert.ok(createCall !== undefined)
    const args = createCall.args as {
      request: { channel: string; model: string; content: Array<{ type: string; text?: string }>; duration: number; resolution: string; ratio: string; generate_audio: boolean; watermark: boolean }
      confirm: boolean
      robotId?: string
      idempotencyKey: string
    }
    assert.equal(args.robotId, 'bot-1', 'robotId 取自主绑定')
    assert.equal(args.confirm, true)
    assert.equal(args.request.channel, 'ark')
    assert.equal(args.request.model, 'doubao-seedance-2-0-mini-260615')
    assert.equal(args.request.content.filter(item => item.type === 'image_url').length, 5, '五条参考图按冻结槽位顺序')
    assert.match(args.request.content.at(-1)?.text ?? '', /PROMPT/u, '末条为模板原文')
    assert.equal(args.request.duration, 15)
    assert.equal(args.request.resolution, '720p')
    assert.match(args.idempotencyKey, /^[0-9a-f-]{36}$/u)

    // ---- 后台：三次查询、文件与收尾，轮询与交付零聊天模型请求 ----
    await Promise.race([host.completed.promise, new Promise<void>(resolve => { alarm = setTimeout(resolve, 12_000) })])
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_media_task_get').length, 3, '三次后台查询')
    assert.equal(adapter.requests.length, requestsBefore + 1, '后台查询与交付零模型请求')
    assert.equal(host.sent.length, 5, '文件与收尾补齐五条宿主发送')
    const fileEntry = host.sent[3]
    assert.ok(fileEntry !== undefined)
    const fileJson = JSON.stringify(fileEntry.content)
    assert.match(fileJson, /"file"/u, '第四条为视频文件分件')
    assert.match(fileJson, /"name":"video-[0-9a-f]{8}\.mp4"/u)
    assert.match(fileJson, /"size":8/u, '文件载荷来自假下载产物')
    // 实施单 §3.9：文件发送携带原会话归属与分件 operationId（src 修复轮已补齐）。
    assert.equal(fileEntry.options.session, sessionId, '文件发送携带原会话归属')
    assert.equal(typeof fileEntry.options.operationId, 'string', '文件发送携带分件 operationId')
    // 发送归属复核：sessions.get 与 sessions.of 同源；宿主全部发送都落在原会话
    // 可写主绑定，并携带会话归属。
    const imSessions = host.imService() as { sessions: { get(id: string): ImSessionRecord | undefined } }
    const recordViaGet = imSessions.sessions.get(sessionId)
    assert.ok(recordViaGet !== undefined, 'sessions.get 按会话 id 取到原记录')
    assert.equal(recordViaGet, host.sessionRecords.get(sessionId), 'sessions.get 与 sessions.of 同源')
    const homeBinding = recordViaGet.chat
    assert.ok(homeBinding !== undefined)
    for (const entry of host.sent) {
      assert.equal(entry.chat, homeBinding, '宿主发送落在本会话可写主绑定')
      assert.equal(entry.options.session, sessionId, '发送携带原会话归属')
    }
    const backgroundTexts = sentTextsOf(host)
    assert.match(backgroundTexts, new RegExp(videoReceiptText(undefined)), '收尾句单独发送且不承诺用时')
    const orderTexts = host.sent.map(entry => JSON.stringify(entry.content)).join('\n')
    const positions = ['5 个角度都收齐了', SUMMARY_CONFIRM_LINE, GENERATING_NOTICE_TEXT, '"file"', videoReceiptText(undefined)].map(marker => orderTexts.indexOf(marker))
    assert.ok(positions.every((position, index) => position >= 0 && (index === 0 || position > (positions[index - 1] ?? 0))), `五条发送顺序正确：${String(positions)}`)
    const beforeQuick = adapter.requests.length
    const sentBeforeQuick = host.sent.length
    for (const [offset, text] of ['查进度', '补发视频', '发我原片链接'].entries()) {
      await confirmWithMessage(harness, host, textMessageFor(homeBinding, 7 + offset, text), [textResponse('unexpected model call')])
      assert.equal(adapter.requests.length, beforeQuick, text)
    }
    const replies = host.sent.slice(sentBeforeQuick)
    assert.equal(replies.length, 3)
    assert.match(JSON.stringify(replies[0]?.content), /已生成/u)
    assert.match(JSON.stringify(replies[1]?.content), /"file"/u)
    assert.match(JSON.stringify(replies[2]?.content), /https:/u)
    assert.equal(host.mcpCalls.filter(call => call.name === createToolName).length, 1)
  } finally {
    if (alarm !== undefined) clearTimeout(alarm)
    await cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 混批与已含正文：direct 固定回复与付费动作在非独占批次降级为 continue。

test('混批降级：同批两调用时 direct 确认拒绝付费不发送不收尾，同批只读调用照常', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(validConfig(), 'orchestration-mixed-batch')
  try {
    const { adapter } = harness
    adapter.script = [
      toolCalls([
        { id: 'spec', name: 'im_workflow_spec', args: {} },
        { id: 'confirm', name: 'im_video_generate', args: { action: 'confirm', reply: 'direct' } },
      ]),
      textResponse('确认请求已暂停；请稍后单独重新确认。'),
    ]
    await runUserTurn(harness, '确认生成')
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 0, '混批确认不付费')
    assert.equal(host.sent.length, 0, '混批下宿主不发送固定回复')
    assert.equal(adapter.requests.length, 2, '批次与回答共两次请求')
    const answerRequest = harness.adapter.requests[1]
    assert.ok(answerRequest !== undefined)
    const generateResult = latestToolResultOf(answerRequest, 'im_video_generate') as { outcome?: unknown; sent?: unknown[]; note?: unknown }
    assert.equal(generateResult.outcome, 'refused')
    assert.deepEqual(generateResult.sent, [])
    assert.match(String(generateResult.note), /这次确认和其他操作同时进行/u, '混批拒绝说明准确指出并行操作')
    const specResult = latestToolResultOf(answerRequest, 'im_workflow_spec') as { version?: unknown }
    assert.ok(specResult.version !== undefined, '同批只读调用照常执行')
  } finally {
    await cleanup()
  }
})

test('已含正文降级：direct 指引在有正文批次交回模型补答，宿主不直发，渲染器发出模型正文', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(validConfig(), 'orchestration-with-text')
  try {
    const { agent, adapter } = harness
    const sessionRecord = host.sessionRecords.get(String(agent.session.id))
    assert.ok(sessionRecord !== undefined)
    adapter.script = [
      textAndToolCalls('好的，先说明一下发送方式。', [{ id: 'guide', name: 'im_video_reply', args: { action: 'guide', reply: 'direct' } }]),
      textResponse('请一次性发送 5 个角度的照片，顺序不限，可以多发。'),
    ]
    await runUserTurn(harness, '怎么发图')
    assert.equal(host.sent.length, 0, '有正文批次宿主不直发固定回复')
    assert.equal(adapter.requests.length, 2)
    const answerRequest = harness.adapter.requests[1]
    assert.ok(answerRequest !== undefined)
    const replyResult = latestToolResultOf(answerRequest, 'im_video_reply') as { outcome?: unknown; sent?: unknown[]; note?: unknown }
    assert.equal(replyResult.outcome, 'none')
    assert.deepEqual(replyResult.sent, [])
    assert.match(String(replyResult.note), /请一次性发送/u, '指引原文经 note 交回模型')
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.sentCounts[0], 1, '渲染器发出模型正文')
    assert.match(rendered.texts.join('\n'), /好的，先说明一下发送方式。/u)
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 错误、取消、歧义与追问的可测面。

test('创建工具抛错按结果不明收场：不伪报受理，不发送受理通知，提示核对', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-create-error', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    host.breakCreate = true
    await confirmWithMessage(harness, host, textMessageFor(dest, 6, '确认生成'), [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('确认后不应再有模型推理'),
    ])
    const record = ops.store.ofSession(sessionId)[0]
    assert.ok(record !== undefined)
    assert.equal(record.phase, 'uncertain', '包装错误不能证明零副作用，按结果不明收场')
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 1, '创建请求已发出一次')
    assert.equal(host.putSizes.length, 5)
    const texts = sentTextsOf(host)
    assert.match(texts, new RegExp(SUBMISSION_UNCERTAIN_TEXT), '宿主发送待核对说明')
    assert.ok(!texts.includes(GENERATING_NOTICE_TEXT), '不发送受理通知')
    assert.equal(adapter.script.length, 1, '不明收场无第二轮推理（哨兵未被消费）')
  } finally {
    await cleanup()
  }
})

test('同一会话中七张旧图随换稿退出请求，保留原始图片和新稿素材', async () => {
  const { harness, host, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'video-history-images', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const { session } = agent
    const dest = host.sessionChats.get(String(session.id))
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(dest && ops)
    const addPhoto = (seq: number) => {
      const message = imageMessageFor(dest, seq)
      const draft = ops.drafts.of(session.id)
      const arrival = ops.arrivals.register(session.id, message, undefined, { draftId: draft.draftId })
      arrival.complete()
      ops.arrivals.markCollected(session.id, message.key)
      draft.ordinals.set(String(seq) + '.1', seq)
      const original = relayUserMessage(session.id, message.key, message.text)
      return session.append('user/message', {
        ...original,
        content: [...original.content, { type: 'image', attachment: {
          attachmentId: brandString<import('@deepseek-ai/dsh-llm').ImageBlock['attachment']['attachmentId']>('sha256:' + String(seq).padStart(64, '0')),
          mediaType: 'image/png', width: 1, height: 1, bytes: 1,
        } }],
      }, { surfaceOp: 'append' })
    }
    const photos = Array.from({ length: 7 }, (_, index) => addPhoto(index + 1))
    const visible = () => adapter.requests.at(-1)?.messages.flatMap(message => message.content.filter(block => block.type === 'image' && !block.offloaded)).length
    await confirmWithMessage(harness, host, textMessageFor(dest, 8, '核对车身颜色'), [textResponse('核对完成')])
    assert.equal(visible(), 7)
    await confirmWithMessage(harness, host, textMessageFor(dest, 9, '取消这一稿'), [toolCall('reset-history', 'im_media_reset', { reply: 'direct' })])
    addPhoto(10)
    await confirmWithMessage(harness, host, textMessageFor(dest, 11, '检查新图'), [textResponse('已检查')])
    assert.equal(visible(), 1)
    for (const photo of photos) {
      const saved = session.eventAt(photo.seq)
      assert.ok(saved?.type === 'user/message')
      assert.ok(saved.data.content.some(block => block.type === 'image' && !block.offloaded))
    }
    assert.equal(host.mcpCalls.length, 0)
  } finally {
    await cleanup()
  }
})

test('关闭并重开草稿后，旧编号不使历史图片重新进入请求，原始附件可回看', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-history-reopen-'))
  const config = orchestrationToolsConfig()
  config.staging.dir = join(root, 'staged')
  const open = async (record?: ImSessionRecord) => {
    const domain = new PersistedOperationDomain(join(root, 'operation-table'))
    const host = new OrchestrationHost(config.staging.dir)
    if (record) {
      host.seededRecords.set(RESUME_SESSION_ID, record)
      host.sessionRecords.set(RESUME_SESSION_ID, record)
    }
    const harness = await mountOrchestrationHarness(config, host, RESUME_SESSION_ID, {
      policyConfig: orchestrationPolicyConfig(), leaseHome: root, operationDomain: domain,
    })
    const close = async () => {
      await harness.cleanup()
      await domain.close()
    }
    return { host, harness, close }
  }
  try {
    const first = await open()
    const record = first.host.sessionRecords.get(RESUME_SESSION_ID)
    try {
      assert.ok(record)
      const ops = first.harness.ctx.get('yootunWeixinVideoOps')
      assert.ok(ops?.draftRuntime)
      ops.drafts.assignOrdinals(RESUME_SESSION_ID, Array.from({ length: 27 }, (_, index) => String(index + 1) + '.1'))
      const prior = ops.drafts.of(RESUME_SESSION_ID)
      prior.versionId = config.defaultVersion
      for (const number of [22, 23, 26, 27]) prior.unassigned.set(number + '.1', '待核对')
      prior.candidates?.set('rear', ['24.1', '25.1'])
      assert.equal((await ops.draftRuntime.save(RESUME_SESSION_ID)).ok, true)
    } finally {
      await first.close()
    }
    const { harness, host, close } = await open(record)
    try {
      const { agent, adapter } = harness
      const { session } = agent
      const dest = host.sessionChats.get(String(session.id))
      assert.ok(dest)
      const photos = Array.from({ length: 28 }, (_, index) => {
        const seq = index + 1
        const message = imageMessageFor(dest, seq)
        const original = relayUserMessage(session.id, message.key, '<im-message seq="' + seq + '">[图片 #' + seq + '.1]</im-message>')
        return session.append('user/message', {
          ...original,
          content: [...original.content, { type: 'image', attachment: {
            attachmentId: brandString<import('@deepseek-ai/dsh-llm').ImageBlock['attachment']['attachmentId']>('sha256:' + String(seq).padStart(64, '0')),
            mediaType: 'image/png', width: 1, height: 1, bytes: 1,
          } }],
        }, { surfaceOp: 'append' })
      })
      for (const seq of [29, 30]) {
        await confirmWithMessage(harness, host, textMessageFor(dest, seq, '看看车尾的颜色'), [textResponse('已核对')])
        const images = adapter.requests.at(-1)?.messages.flatMap(message => message.content.filter(block => block.type === 'image' && !block.offloaded))
        assert.equal(images?.length, 7)
      }
      assert.equal(session.snapshotEvents().filter(event => event.type === 'image/offload').length, 1)
      for (const photo of photos) {
        const saved = session.eventAt(photo.seq)
        assert.ok(saved?.type === 'user/message' && saved.data.content.some(block => block.type === 'image' && !block.offloaded))
      }
      assert.deepEqual(harness.ctx.get('yootunWeixinVideoOps')?.drafts.of(session.id).candidates?.get('rear'), ['24.1', '25.1'])
    } finally {
      await close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('整套换图按六张新图编号，文字选第四张后只发一次核对单，不二次推理或创建任务', async () => {
  const policyConfig = orchestrationPolicyConfig()
  assert.equal(policyConfig.role, 'policy')
  policyConfig.collect.maxItems = 6
  const { harness, host, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'video-select-fourth', { policyConfig })
  try {
    const { agent, adapter, ctx } = harness
    const id = agent.session.id
    const dest = host.sessionChats.get(id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(dest && ops)
    const sendBatch = async (start: number, angles: string[]) => {
      const idle = waitForIdle(ctx, agent)
      const items = angles.map((angle, index) => ({ angle, id: String(start + index) + '.1' }))
      adapter.script = [toolCall('judge-' + start, 'im_media_stage_batch', { items, override: items, reply: 'direct' }), textResponse(POSTLUDE_SENTINEL)]
      for (let seq = start; seq < start + angles.length; seq++) await collectRelayImage(harness, imageMessageFor(dest, seq), agent)
      await idle
    }
    await sendBatch(80, ['scene', 'front', 'side', 'rear', 'cabin'])
    await sendBatch(101, ['scene', 'front', 'rear', 'rear', 'side', 'cabin'])
    const draft = ops.drafts.of(id)
    assert.deepEqual(draft.candidates?.get('rear'), ['103.1', '104.1'])
    assert.equal(draft.shownRevision, undefined)
    assert.match(JSON.stringify(host.sent.at(-1)?.content), /第 3、4 张/u)
    const before = host.sent.length
    const requests = adapter.requests.length
    const chosen = [{ id: '104.1', angle: 'rear' }]
    await confirmWithMessage(harness, host, textMessageFor(dest, 107, '用第四张'), [
      toolCall('select-fourth', 'im_media_stage_batch', { items: chosen, override: chosen, reply: 'continue' }),
      textResponse(POSTLUDE_SENTINEL),
    ])
    assert.equal(host.sent.length - before, 2)
    assert.equal(adapter.requests.length - requests, 1)
    assert.equal(draft.slots.get('rear')?.mediaId, '104.1')
    assert.equal(draft.slots.get('rear')?.ordinal, 4)
    assert.match(JSON.stringify(host.sent[before]?.content), /您发的第 4 张/u)
    assert.equal(draft.shownRevision, draft.revision)
    await sendBatch(108, ['scene', 'front', 'rear', 'rear', 'side', 'cabin'])
    const next = [{ id: '111.1', angle: 'rear' }]
    const followup = adapter.requests.length
    await confirmWithMessage(harness, host, textMessageFor(dest, 114, '用第四张，车尾怎么拍？'), [
      toolCall('select-and-ask', 'im_media_stage_batch', { items: next, override: next, reply: 'direct' }),
      textResponse('车尾建议顺光拍摄。'),
    ])
    assert.equal(adapter.requests.length - followup, 2, '独立问题需要补答')
    assert.equal(draft.slots.get('rear')?.ordinal, 4)
    assert.equal(host.mcpCalls.length, 0)
  } finally {
    await cleanup()
  }
})

test('快捷回复发送期间到达的下一条消息无需第三次唤醒', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'quick-reply-queue', { policyConfig: orchestrationPolicyConfig() })
  let started = false
  const released = Promise.withResolvers<void>()
  try {
    const { agent, adapter } = harness
    const dest = host.sessionChats.get(String(agent.session.id))
    assert.ok(dest)
    host.holdNextSend = async () => {
      started = true
      await released.promise
    }
    adapter.script = [textResponse('已收到新问题')]
    await deliverRelayText(harness, host, textMessageFor(dest, 1, '查看模板'))
    await waitForTurnOutput(() => started, '快捷回复未进入发送回调')
    await deliverRelayText(harness, host, textMessageFor(dest, 2, '第二个模板有哪些机位？'))
    released.resolve()
    await agent.whenIdle()
    assert.equal(host.sent.length, 1)
    assert.equal(agent.inbox.nextTurn.length, 0)
    assert.equal(adapter.requests.length, 1)
    assert.match(JSON.stringify(adapter.requests[0]?.messages), /第二个模板有哪些机位/u)
  } finally {
    released.resolve()
    await cleanup()
  }
})

test('独立查询和原片指令不请求模型，复合请求仍然进入模型', async () => {
  const { harness, host, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'video-quick-command', { policyConfig: orchestrationPolicyConfig() })
  try {
    const dest = host.sessionChats.get(String(harness.agent.session.id))
    assert.ok(dest)
    const commands = ['查询进度', '查看模板', '查看核对单', '发我原片链接', '补发视频']
    for (const [index, text] of commands.entries()) {
      await confirmWithMessage(harness, host, textMessageFor(dest, index + 1, text), [textResponse('unexpected model call')])
      assert.equal(harness.adapter.requests.length, 0, text)
      assert.equal(host.sent.length, index + 1, text)
    }
    assert.equal(host.mcpCalls.length, 0)
    assert.match(sentTextsOf(host), /本次对话/u)
    await confirmWithMessage(harness, host, textMessageFor(dest, 6, '查询进度，顺便帮我换图'), [textResponse('请发新图片')])
    assert.equal(harness.adapter.requests.length, 1)
    assert.equal(host.sent.length, commands.length)
    const quoted = textMessageFor(dest, 7, '补发视频')
    await confirmWithMessage(harness, host, { ...quoted, quote: { key: quoted.key, text: '别发' } }, [textResponse('请核对')])
    await confirmWithMessage(harness, host, textMessageFor(dest, 8, '确认'), [textResponse('请先核对')])
    assert.equal(harness.adapter.requests.length, 3)
    assert.equal(host.mcpCalls.length, 0)
  } finally {
    await cleanup()
  }
})

test('取消：未派发草稿的重置发出取消确认且不创建', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-cancel', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const shownRevision = ops.drafts.of(sessionId).shownRevision
    assert.ok(shownRevision !== undefined)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    await confirmWithMessage(harness, host, textMessageFor(dest, 6, '算了，取消'), [
      toolCall('reset', 'im_media_reset', { reply: 'direct' }),
      textResponse('取消后不应再有模型推理'),
    ])
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 0, '取消不创建')
    const texts = sentTextsOf(host)
    assert.match(texts, new RegExp(DRAFT_CANCELLED_TEXT), '取消确认由宿主发送')
    assert.equal(adapter.script.length, 1, '取消收尾无第二轮推理（哨兵未被消费）')
    const draft = ops.drafts.of(sessionId)
    assert.equal(draft.shownRevision, undefined, '重置撤销展示资格')
    assert.ok(draft.revision > shownRevision, '重置推进内容版本')
  } finally {
    await cleanup()
  }
})

test('取消后重新收图按会话选择的模板冻结创建参数：时长与提示词不回落默认模板', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(multiTemplateOrchestrationConfig(), 'orchestration-reset-template-sync', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    await confirmWithMessage(harness, host, textMessageFor(dest, 1, '用10秒版'), [
      toolCall('select', 'im_workflow_select', { version: 'car-ad-10s' }),
      textResponse('选择后不应再有模型推理'),
    ])
    assert.equal(ops.drafts.of(sessionId).versionId, 'car-ad-10s', '选择写入草稿模板')
    await collectFiveAndReview(harness, host, 2)
    assert.ok(ops.drafts.of(sessionId).shownRevision !== undefined, '第一轮展示授予核对资格')
    await confirmWithMessage(harness, host, textMessageFor(dest, 7, '算了，取消'), [
      toolCall('reset', 'im_media_reset', { reply: 'direct' }),
      textResponse('取消后不应再有模型推理'),
    ])
    assert.equal(ops.drafts.of(sessionId).versionId, 'car-ad-10s', '重置只清素材整理，模板选择保留在新稿上')
    await collectFiveAndReview(harness, host, 8)
    assert.ok(ops.drafts.of(sessionId).shownRevision !== undefined, '重置后的新稿重新授予核对资格')
    await confirmWithMessage(harness, host, textMessageFor(dest, 13, '确认生成'), [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('确认后不应再有模型推理'),
    ])
    const createCall = host.mcpCalls.find(call => call.name === 'mcp__yootun-agent__yootun_video_task_create')
    assert.ok(createCall !== undefined, '确认按模板2创建一次任务')
    const args = createCall.args as { request: { duration: number; content: Array<{ type: string; text?: string }> } }
    assert.equal(args.request.duration, 10, '冻结时长按模板2的 10 秒，不回落默认模板的 15 秒')
    const promptText = args.request.content.find(item => item.type === 'text')
    assert.ok(promptText?.type === 'text' && /PROMPT-10S/u.test(promptText.text ?? ''), '提示词按模板2，不回落默认模板')
    assert.equal(ops.store.ofSession(sessionId)[0]?.phase, 'accepted', '受理成立')
  } finally {
    await cleanup()
  }
})

test('另做一条新稿延续会话选择的模板：fresh 清稿不丢模板选择', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(multiTemplateOrchestrationConfig(), 'orchestration-fresh-template-sync', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    await confirmWithMessage(harness, host, textMessageFor(dest, 1, '用10秒版'), [
      toolCall('select', 'im_workflow_select', { version: 'car-ad-10s' }),
      textResponse('选择后不应再有模型推理'),
    ])
    assert.equal(ops.drafts.of(sessionId).versionId, 'car-ad-10s', '选择写入草稿模板')
    await collectFiveAndReview(harness, host, 2)
    await confirmWithMessage(harness, host, textMessageFor(dest, 7, '重新开始一份'), [
      toolCall('fresh', 'im_video_reply', { action: 'new_draft', source: 'fresh' }),
      textResponse('新稿后不应再有模型推理'),
    ])
    assert.equal(ops.drafts.of(sessionId).versionId, 'car-ad-10s', 'fresh 新稿延续会话选择的模板，不回落默认')
    assert.equal(ops.drafts.of(sessionId).slots.size, 0, 'fresh 清空素材整理')
  } finally {
    await cleanup()
  }
})

test('未登记的 relay 消息不能授权确认：拒绝付费并给出可行动说明', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-unregistered-relay', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    // 模拟映射失配的 relay 消息：直接 followup，不登记到达，投递 id 不映射任何登记。
    adapter.script = [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('不应有额外推理'),
    ]
    const idle = waitForIdle(ctx, agent)
    agent.followup(relayUserMessage(sessionId, 'bogus-unregistered-key', '确认生成'))
    await idle
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 0, '无登记授权不付费')
    const texts = sentTextsOf(host)
    assert.match(texts, /这条消息暂时无法核实来源，不能作为您的确认依据/u, '宿主发送通俗可行动拒绝说明')
    assert.ok(!texts.includes('入站登记'), '用户面文案不暴露内部登记词汇')
    assert.equal(adapter.script.length, 1, '拒绝收尾无第二轮推理（哨兵未被消费）')
    assert.equal(ops.store.ofSession(sessionId).length, 0, '不占用生成意图')
  } finally {
    await cleanup()
  }
})

test('进度追问：受理后主动查询合并一次读请求，宿主直发进度，不新增创建', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-progress', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    await confirmWithMessage(harness, host, textMessageFor(dest, 6, '确认生成'), [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('确认后不应再有模型推理'),
    ])
    const record = ops.store.ofSession(sessionId)[0]
    assert.ok(record?.phase === 'accepted')
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 1)
    adapter.script = [
      toolCall('progress', 'im_video_reply', { action: 'progress', reply: 'direct' }),
      textResponse('进度后不应再有模型推理'),
    ]
    const idle = waitForIdle(ctx, agent)
    await deliverRelayText(harness, host, textMessageFor(dest, 7, '现在怎么样了'), agent)
    await idle
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_media_task_get').length, 1, '主动查询合并为一次读请求')
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 1, '追问不新增创建')
    const texts = sentTextsOf(host)
    assert.match(texts, new RegExp(progressText('running', undefined)), '进度文案由宿主直发')
    assert.equal(adapter.script.length, 1, '进度问答零额外推理（哨兵未被消费）')
    assert.equal(host.sent.length, 4, '正文、确认行、受理通知与进度共四条')
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 进度终态固化：受理后「查进度」的真实模型回合，按查询推进的终态事实、说明与
// 文件的发送回执以及 reply 语义，决定宿主直发、交回模型补答与轮次收束。十项
// 口径与主验脚本逐项对应，校验实际查询数、补答模型调用数、新增发送数、分件事
// 实序列与落盘终态，不测文案字符串。

/** 进度固化场景的任务状态注入：查询替身按它推进终态或保持运行中。 */
type ProgressProbeState = 'confirmed' | 'partial' | 'uncertain' | 'failed' | 'running' | 'closed' | 'lost'

/** 一次进度回合的观测：查询数、补答模型调用数、新增发送数与落账记录。 */
interface ProgressProbeReading {
  /** 编排假依赖宿主；文件场景按发送序取待核对说明。 */
  readonly host: OrchestrationHost
  /** 进度回合落账后的操作记录。 */
  readonly record: OperationRecord
  /** 本回合的实际查询次数。 */
  readonly reads: number
  /** 本回合的模型请求增量，即补答调用数。 */
  readonly requests: number
  /** 本回合新增的宿主发送数。 */
  readonly attempts: number
  /** 轮次结束后未被消费的脚本条数；零说明哨兵补答已被真实消费。 */
  readonly scriptLeft: number
  /** 断言完成后由用例调用的夹具收场。 */
  readonly cleanup: () => Promise<void>
}

/**
 * 受理一份五图任务后发起「查进度」的真实模型回合：查询替身按场景推进终态或
 * 保持运行中，IM 发送回执按场景注入（文件先于说明消费），返回回合观测值。
 * 轮询间隔设为三十秒，观察窗内后台自动查询不触发，读取数只含本回合的唯一查
 * 询；查询推进终态的交付在查询结算链内完成，回合结束后计数即稳定。
 * @param reply - 模型声明的回复模式。
 * @param state - 场景注入：终态说明回执状态、运行中对照或文件场景。
 * @returns 回合观测值与夹具收场。
 */
async function runProgressProbe(reply: 'direct' | 'continue', state: ProgressProbeState): Promise<ProgressProbeReading> {
  const config = orchestrationToolsConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 30, continuationIntervalSeconds: 30 }
  const fixture = await createOrchestrationFixture(config, `orchestration-progress-${reply}-${state}`, { policyConfig: orchestrationPolicyConfig() })
  try {
    const { host, harness, cleanup } = fixture
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    await confirmWithMessage(harness, host, textMessageFor(dest, 6, '确认生成'), [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('确认后不应再有模型推理'),
    ])
    assert.ok(ops.store.ofSession(sessionId)[0]?.phase === 'accepted')
    assert.equal(host.mcpCalls.filter(call => call.name === getToolName).length, 0, '受理后零查询，进度回合发起唯一实际查询')
    const video = state === 'closed' || state === 'lost'
    host.nextTaskStatus = () => (state === 'running' ? 'running' : video ? 'succeeded' : 'failed')
    host.sendReceipts.push({ status: state === 'running' ? 'confirmed' : video ? 'uncertain' : state })
    if (state === 'lost') host.sendReceipts.push({ status: 'uncertain' })
    const requestsBefore = adapter.requests.length
    adapter.script = [
      toolCall('progress', 'im_video_reply', { action: 'progress', reply }),
      textResponse('补答'),
    ]
    const idle = waitForIdle(ctx, agent)
    await deliverRelayText(harness, host, textMessageFor(dest, 7, '我刚才提交的作品现在做好了吗？'), agent)
    await idle
    const record = ops.store.ofSession(sessionId)[0]
    assert.ok(record !== undefined)
    return {
      host,
      record,
      reads: host.mcpCalls.filter(call => call.name === getToolName).length,
      requests: adapter.requests.length - requestsBefore,
      attempts: host.sent.length - 3,
      scriptLeft: adapter.script.length,
      cleanup,
    }
  } catch (error: unknown) {
    await fixture.cleanup()
    throw error
  }
}

/**
 * 断言一次进度回合的分件事实序列与落盘终态。
 * @param record - 进度回合落账后的操作记录。
 * @param parts - 期望的分件事实序列（种类与状态对）。
 * @param terminal - 期望落盘终态；运行中对照为 undefined。
 * @returns nothing。
 */
function assertProgressRecord(
  record: OperationRecord,
  parts: ReadonlyArray<readonly [DeliveryPart['kind'], DeliveryPart['state']]>,
  terminal: 'failed' | 'succeeded' | undefined,
): void {
  assert.deepEqual(
    record.parts.map(part => [part.kind, part.state] as const),
    parts,
    '分件事实序列',
  )
  assert.equal(record.wait.terminal?.status, terminal, terminal === undefined ? '运行中对照不落终态' : '查询推进的终态落盘')
}

/**
 * 断言文件场景的分件事实：文件恰一件且保持待核对，链接兜底随复核发出恰一件，
 * 不自动重发文件。
 * @param probe - 文件场景的回合观测。
 * @returns nothing。
 */
function assertUncertainFileDelivery(probe: ProgressProbeReading): void {
  assert.equal(probe.record.parts.filter(part => part.kind === 'video_file').length, 1, '文件分件恰好一件')
  const filePart = probe.record.parts.find(part => part.kind === 'video_file')
  assert.ok(filePart !== undefined)
  assert.equal(filePart.state, 'uncertain', '文件回执不明保持待核对，不伪报已确认')
  const links = probe.record.parts.filter(part => part.kind === 'video_link')
  assert.equal(links.length, 1, '文件未确认时按复核后的有效链接兜底恰一件')
}

test('进度固化（direct、说明回执已确认）：一次查询推进失败终态，说明一件送达即收束，零补答', async () => {
  const probe = await runProgressProbe('direct', 'confirmed')
  try {
    assert.equal(probe.reads, 1, '主动进度恰好一次实际查询')
    assert.equal(probe.requests, 1, '说明已确认即收束，零补答模型请求')
    assert.equal(probe.scriptLeft, 1, '轮次收束后脚本哨兵未被消费')
    assert.equal(probe.attempts, 1, '后台终态说明一件，无进度直发')
    assertProgressRecord(probe.record, [['generating_notice', 'confirmed'], ['video_receipt', 'confirmed']], 'failed')
  } finally {
    await probe.cleanup()
  }
})

test('进度固化（continue、说明回执已确认）：一次查询推进失败终态，结果仍交回模型补答一次', async () => {
  const probe = await runProgressProbe('continue', 'confirmed')
  try {
    assert.equal(probe.reads, 1, '主动进度恰好一次实际查询')
    assert.equal(probe.requests, 2, 'continue 语义交回模型补答一次')
    assert.equal(probe.scriptLeft, 0, '补答消费脚本哨兵')
    assert.equal(probe.attempts, 1, '后台终态说明一件，continue 不直发进度')
    assertProgressRecord(probe.record, [['generating_notice', 'confirmed'], ['video_receipt', 'confirmed']], 'failed')
  } finally {
    await probe.cleanup()
  }
})

test('进度固化（direct、说明回执部分送达）：说明未确认不收束，补答一次', async () => {
  const probe = await runProgressProbe('direct', 'partial')
  try {
    assert.equal(probe.reads, 1, '主动进度恰好一次实际查询')
    assert.equal(probe.requests, 2, '说明未确认不收束，交回模型补答一次')
    assert.equal(probe.scriptLeft, 0, '补答消费脚本哨兵')
    assert.equal(probe.attempts, 1, '终态说明一件，不重发不合并')
    assertProgressRecord(probe.record, [['generating_notice', 'confirmed'], ['video_receipt', 'partial']], 'failed')
  } finally {
    await probe.cleanup()
  }
})

test('进度固化（direct、说明回执不明）：说明未确认不收束，补答一次', async () => {
  const probe = await runProgressProbe('direct', 'uncertain')
  try {
    assert.equal(probe.reads, 1, '主动进度恰好一次实际查询')
    assert.equal(probe.requests, 2, '说明未确认不收束，交回模型补答一次')
    assert.equal(probe.scriptLeft, 0, '补答消费脚本哨兵')
    assert.equal(probe.attempts, 1, '终态说明一件，不重发不合并')
    assertProgressRecord(probe.record, [['generating_notice', 'confirmed'], ['video_receipt', 'uncertain']], 'failed')
  } finally {
    await probe.cleanup()
  }
})

test('进度固化（direct、说明回执明确失败）：说明未确认不收束，补答一次', async () => {
  const probe = await runProgressProbe('direct', 'failed')
  try {
    assert.equal(probe.reads, 1, '主动进度恰好一次实际查询')
    assert.equal(probe.requests, 2, '说明未确认不收束，交回模型补答一次')
    assert.equal(probe.scriptLeft, 0, '补答消费脚本哨兵')
    assert.equal(probe.attempts, 1, '终态说明一件，不重发不合并')
    assertProgressRecord(probe.record, [['generating_notice', 'confirmed'], ['video_receipt', 'failed']], 'failed')
  } finally {
    await probe.cleanup()
  }
})

test('进度固化（continue、说明回执部分送达）：continue 不直发，补答一次', async () => {
  const probe = await runProgressProbe('continue', 'partial')
  try {
    assert.equal(probe.reads, 1, '主动进度恰好一次实际查询')
    assert.equal(probe.requests, 2, 'continue 语义交回模型补答一次')
    assert.equal(probe.scriptLeft, 0, '补答消费脚本哨兵')
    assert.equal(probe.attempts, 1, '后台终态说明一件，continue 不直发进度')
    assertProgressRecord(probe.record, [['generating_notice', 'confirmed'], ['video_receipt', 'partial']], 'failed')
  } finally {
    await probe.cleanup()
  }
})

test('进度固化（direct、任务运行中）：宿主直发进度一件并收束，零补答', async () => {
  const probe = await runProgressProbe('direct', 'running')
  try {
    assert.equal(probe.reads, 1, '主动进度恰好一次实际查询')
    assert.equal(probe.requests, 1, '进度直发后收束，零补答模型请求')
    assert.equal(probe.scriptLeft, 1, '轮次收束后脚本哨兵未被消费')
    assert.equal(probe.attempts, 1, '进度直发一件')
    assertProgressRecord(probe.record, [['generating_notice', 'confirmed']], undefined)
  } finally {
    await probe.cleanup()
  }
})

test('进度固化（continue、任务运行中）：进度文案交回模型，宿主零直发，补答一次', async () => {
  const probe = await runProgressProbe('continue', 'running')
  try {
    assert.equal(probe.reads, 1, '主动进度恰好一次实际查询')
    assert.equal(probe.requests, 2, 'continue 语义交回模型补答一次')
    assert.equal(probe.scriptLeft, 0, '补答消费脚本哨兵')
    assert.equal(probe.attempts, 0, 'continue 不直发进度，宿主零新增发送')
    assertProgressRecord(probe.record, [['generating_notice', 'confirmed']], undefined)
  } finally {
    await probe.cleanup()
  }
})

test('进度固化（direct、文件不明链接已确认）：文件保持待核对，链接兜底送达即收束，零补答', async () => {
  const probe = await runProgressProbe('direct', 'closed')
  try {
    assert.equal(probe.reads, 2, '进度查询与链接兜底的产物复核各一次实际查询')
    assert.equal(probe.requests, 1, '链接兜底已确认即收束，零补答模型请求')
    assert.equal(probe.scriptLeft, 1, '轮次收束后脚本哨兵未被消费')
    assert.equal(probe.attempts, 2, '文件与链接兜底各一件')
    assertProgressRecord(probe.record, [['generating_notice', 'confirmed'], ['video_file', 'uncertain'], ['video_link', 'confirmed']], 'succeeded')
    assertUncertainFileDelivery(probe)
  } finally {
    await probe.cleanup()
  }
})

test('进度固化（direct、文件与链接均不明）：两件保持待核对，不收束，补答一次', async () => {
  const probe = await runProgressProbe('direct', 'lost')
  try {
    assert.equal(probe.reads, 2, '进度查询与链接兜底的产物复核各一次实际查询')
    assert.equal(probe.requests, 2, '链接兜底未确认不收束，交回模型补答一次')
    assert.equal(probe.scriptLeft, 0, '补答消费脚本哨兵')
    assert.equal(probe.attempts, 2, '文件与链接兜底各一件，不自动重发')
    assertProgressRecord(probe.record, [['generating_notice', 'confirmed'], ['video_file', 'uncertain'], ['video_link', 'uncertain']], 'succeeded')
    assertUncertainFileDelivery(probe)
  } finally {
    await probe.cleanup()
  }
})

test('进度固化（direct、已终态目标带 targetRef）：按快照直发进度一件并收束，零查询零补答', async () => {
  const config = orchestrationToolsConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 30, continuationIntervalSeconds: 30 }
  const fixture = await createOrchestrationFixture(config, 'orchestration-progress-terminal-ref', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { host, harness } = fixture
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    await confirmWithMessage(harness, host, textMessageFor(dest, 6, '确认生成'), [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('确认后不应再有模型推理'),
    ])
    const record = ops.store.ofSession(sessionId)[0]
    assert.ok(record?.phase === 'accepted')
    // 目标先落终态：进度查询对它没有查询资格，快照投影必须正常回进度。
    const settled = await ops.store.mutate(record.operationId, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, status: 'terminal', terminal: { status: 'failed' } },
    }))
    assert.ok(settled.ok)
    adapter.script = [
      toolCall('progress', 'im_video_reply', { action: 'progress', reply: 'direct', targetRef: taskRefOf(record.operationId) }),
      textResponse('补答'),
    ]
    const requestsBefore = adapter.requests.length
    const idle = waitForIdle(ctx, agent)
    await deliverRelayText(harness, host, textMessageFor(dest, 7, '请查一下刚才选定的那条任务'), agent)
    await idle
    assert.equal(adapter.requests.length - requestsBefore, 1, '已终态目标正常回进度并收束，零补答')
    assert.equal(host.mcpCalls.filter(call => call.name === getToolName).length, 0, '已终态目标零查询')
    assert.equal(host.sent.length > 3, true, '宿主直发进度一件，用户收到回复')
  } finally {
    await fixture.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// M03：current 两向、前一步正文与静默读取的两向授权、当前步混排、unprocessed
// 与排队 followup 的真实循环证据。

test('确认轮前一步静默读取规格：两步各自独占，确认一次受理且零额外收尾推理', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-silent-read', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    adapter.script = [
      toolCall('read', 'im_workflow_spec', {}),
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse(POSTLUDE_SENTINEL),
    ]
    const idle = waitForIdle(ctx, agent)
    await deliverRelayText(harness, host, textMessageFor(dest, 6, '确认生成'), agent)
    await idle
    const record = ops.store.ofSession(sessionId)[0]
    assert.ok(record !== undefined)
    assert.equal(record.phase, 'accepted', '静默读取后确认批次独占，正常受理')
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 1)
    assert.equal(host.putSizes.length, 5)
    assert.equal(host.sent.length, 3, '汇总两件与受理通知，无其他固定回复')
    assert.equal(adapter.requests.length, 3, '判图、静默读取与确认各一次请求')
    assert.equal(adapter.script.length, 1, '确认收尾无第三次推理（哨兵未被消费）')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.deepEqual(rendered.sentCounts, [0, 0], '整轮无正文，渲染器零发送')
  } finally {
    await cleanup()
  }
})

test('确认轮前一步带正文：整轮正文构成独占障碍，确认降级不付费，补答经渲染器发出', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-prior-text', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    adapter.script = [
      textAndToolCalls('我先核对一下当前的核对单。', [{ id: 'read', name: 'im_workflow_spec', args: {} }]),
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('本轮已有待发送的回复，确认已暂停；请稍后单独重新确认。'),
    ]
    const idle = waitForIdle(ctx, agent)
    await deliverRelayText(harness, host, textMessageFor(dest, 6, '确认生成'), agent)
    await idle
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 0, '前一步有正文时不付费')
    assert.equal(host.putSizes.length, 0, '前一步有正文时不上传')
    assert.equal(ops.store.ofSession(sessionId).length, 0, '不占用生成意图')
    assert.equal(host.sent.length, 2, '只有判图汇总两件，无受理通知')
    assert.equal(adapter.requests.length, 4, '判图、读取、确认与补答共四次请求')
    assert.equal(adapter.script.length, 0, '降级说明交回模型补答（哨兵被消费）')
    assert.equal(ops.drafts.of(sessionId).shownRevision, ops.drafts.of(sessionId).revision, '判图轮的展示资格未被确认消费')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.sentCounts[0], 1, '整轮正文合并为一条经渲染器发送')
    assert.match(rendered.texts.join('\n'), /我先核对一下当前的核对单。/u)
    assert.match(rendered.texts.join('\n'), /请稍后单独重新确认。/u)
  } finally {
    await cleanup()
  }
})

test('确认与正文同批混排：降级不付费，正文与补答都经渲染器发出', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-mixed-text', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    adapter.script = [
      textAndToolCalls('好的，先说明一下生成费用。', [{ id: 'confirm', name: 'im_video_generate', args: { action: 'confirm', reply: 'direct' } }]),
      textResponse('本轮已有待发送的回复，确认已暂停；请稍后单独重新确认。'),
    ]
    const idle = waitForIdle(ctx, agent)
    await deliverRelayText(harness, host, textMessageFor(dest, 6, '确认生成'), agent)
    await idle
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 0, '当前步混排不付费')
    assert.equal(ops.store.ofSession(sessionId).length, 0, '不占用生成意图')
    assert.equal(host.sent.length, 2, '只有判图汇总两件')
    assert.equal(adapter.requests.length, 3, '判图、混排批次与补答共三次请求')
    assert.equal(adapter.script.length, 0, '降级说明交回模型补答')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.sentCounts[0], 1, '模型两段正文合并为一条经渲染器发送')
  } finally {
    await cleanup()
  }
})

test('齐图后单独请求正式核对单（continue）：程序发两件一次，模型只补拍摄建议，不提前收尾', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-current-continue', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await judgeFiveWithChecklist(harness, host)
    // 判图自动核对单后续文轮不再重复发送：自动核对单后无重复。
    assert.equal(host.sent.length, 2, '续文轮不重复核对单')
    adapter.script = [
      toolCall('current', 'im_video_reply', { action: 'current', reply: 'continue' }),
      textResponse('车尾建议：顺光拍摄完整车尾，把尾灯和牌照拍清楚。'),
    ]
    const idle = waitForIdle(ctx, agent)
    agent.followup(relayUserMessage(sessionId, 'ask-review-tips', '发一下核对单，再告诉我车尾怎么拍'))
    await idle
    assert.equal(adapter.requests.length, 3, '判图一次，复合核对单请求与补答各一次')
    // 用户另发新消息显式请求 current：主动重发是重显入口，不命中原回执去重。
    assert.equal(host.sent.length, 4, '用户新消息请求 current 主动重发两件')
    const texts = sentTextsOf(host)
    assert.match(texts, /5 个角度都收齐了/u, '核对单正文按冻结 ReviewSpec 渲染')
    assert.match(texts, new RegExp(SUMMARY_CONFIRM_LINE), '确认行单独一条')
    assert.equal(ops.drafts.of(sessionId).shownRevision, ops.drafts.of(sessionId).revision, '两件确认后记展示资格')
    assert.equal(adapter.script.length, 0, 'continue 不收尾：拍摄建议轮次被消费')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.sentCounts[0], 1, '渲染器只发模型补答的建议正文')
    assert.match(rendered.texts.join('\n'), /车尾建议：顺光拍摄完整车尾/u, '模型补拍摄建议')
    assert.ok(!rendered.texts.join('\n').includes('5 个角度都收齐了'), '模型正文不重复核对单内容')
  } finally {
    await cleanup()
  }
})

test('齐图后单独请求正式核对单（direct 独占）：程序发两件即收尾，渲染器零输出', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-current-direct', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await judgeFiveWithChecklist(harness, host)
    // 用户另发新消息显式请求 current（direct）：重显入口主动重发两件后收尾。
    adapter.script = [
      toolCall('current', 'im_video_reply', { action: 'current', reply: 'direct' }),
      textResponse(POSTLUDE_SENTINEL),
    ]
    const idle = waitForIdle(ctx, agent)
    agent.followup(relayUserMessage(sessionId, 'ask-review-direct', '发一下核对单'))
    await idle
    assert.equal(host.sent.length, 4, '自动核对单两件加显式重发两件，共四次程序发送')
    assert.equal(ops.drafts.of(sessionId).shownRevision, ops.drafts.of(sessionId).revision, '两件确认后记展示资格')
    assert.equal(adapter.requests.length, 2, '判图和独立核对单请求各一次')
    assert.equal(adapter.script.length, 1, 'direct 发完两件即收尾（哨兵未被消费）')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.deepEqual(rendered.sentCounts, [0, 0], '终态空正文，渲染器零发送')
  } finally {
    await cleanup()
  }
})

test('判图轮仍有 unprocessed：不发送不结轮，补齐后仅结算一次并收尾', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-unprocessed', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    const judged = waitForIdle(ctx, agent)
    for (let seq = 1; seq <= 5; seq += 1) {
      await collectRelayImage(harness, imageMessageFor(dest, seq), agent)
    }
    const partial = JUDGE_ITEMS.filter(item => item.id !== '1.1')
    adapter.script = [
      toolCall('judge1', 'im_media_stage_batch', { items: partial, reply: 'direct' }),
      toolCall('judge2', 'im_media_stage_batch', { items: JUDGE_ITEMS, reply: 'direct' }),
      textResponse(POSTLUDE_SENTINEL),
    ]
    await judged
    const firstBatch = JSON.parse(host.toolResults.find(entry => entry.name === 'im_media_stage_batch')?.text ?? '{}') as { unprocessed?: string[] }
    assert.deepEqual(firstBatch.unprocessed, ['1.1'], '遗漏项精确进入 unprocessed')
    assert.equal(host.sent.length, 2, 'unprocessed 非空不发送；补齐后仅发汇总两件')
    assert.equal(ops.drafts.of(sessionId).shownRevision, ops.drafts.of(sessionId).revision, '补齐后记展示资格')
    assert.equal(adapter.requests.length, 2, '两批判图各一次模型响应')
    assert.equal(adapter.script.length, 1, '第一批不收尾，仅补齐批次收尾（哨兵未被消费）')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.deepEqual(rendered.sentCounts, [0, 0], '终态空正文，渲染器零发送')
  } finally {
    await cleanup()
  }
})

test('判图轮进行中排队 followup：判图轮收尾后后续消息继续处理，不被吞掉', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-queued-followup', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    const judged = waitForIdle(ctx, agent)
    for (let seq = 1; seq <= 5; seq += 1) {
      await collectRelayImage(harness, imageMessageFor(dest, seq), agent)
    }
    adapter.script = [
      toolCall('judge', 'im_media_stage_batch', { items: JUDGE_ITEMS, reply: 'direct' }),
      textResponse('车尾建议：顺光拍摄完整车尾，避免逆光。'),
    ]
    agent.followup(relayUserMessage(sessionId, 'queued-question', '车尾怎么拍'))
    // 排队轮次与判图轮可能连续执行、没有 idle 事件间隔；按最终输出断言。
    await waitForTurnOutput(() => adapter.requests.length >= 2 && adapter.script.length === 0, '排队问题轮次')
    await judged
    assert.equal(adapter.requests.length, 2, '判图与排队问题各一次请求')
    assert.equal(adapter.script.length, 0, '排队轮次消费自己的模型响应')
    assert.equal(host.sent.length, 2, '判图轮发汇总两件，普通问题不触发固定回复')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.sentCounts[0], 1, '排队问题的回答经渲染器发送')
    assert.match(rendered.texts.join('\n'), /车尾建议：顺光拍摄完整车尾/u)
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// M02：清单与明确拒绝的独占直发、零额外模型请求。

test('未齐图的判图清单独占直发：单件缺口说明，无确认行不授展示并收尾', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-missing-list', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    const judged = waitForIdle(ctx, agent)
    for (let seq = 1; seq <= 5; seq += 1) {
      await collectRelayImage(harness, imageMessageFor(dest, seq), agent)
    }
    adapter.script = [
      toolCall('judge', 'im_media_stage_batch', {
        items: [
          { id: '1.1', angle: 'cabin' },
          { id: '2.1', angle: 'side' },
          { id: '3.1', angle: 'front' },
          { id: '5.1', angle: 'scene' },
        ],
        unassigned: [{ id: '4.1', looksLike: '发动机舱' }],
        reply: 'direct',
      }),
      textResponse(POSTLUDE_SENTINEL),
    ]
    await judged
    assert.equal(host.sent.length, 1, '缺口清单为单件发送')
    const listText = JSON.stringify(host.sent[0]?.content)
    assert.match(listText ?? '', /收到，目前的整理进度/u)
    assert.match(listText ?? '', /还缺「图5」：车尾，请补发一张/u, '缺少项带拍摄要点')
    assert.match(listText ?? '', /发动机舱/u, '已说明的未用图随缺口清单展示')
    assert.ok(!listText?.includes(SUMMARY_CONFIRM_LINE), '缺口清单不带确认行')
    assert.equal(ops.drafts.of(sessionId).shownRevision, undefined, '缺口不授展示资格')
    assert.equal(adapter.requests.length, 1, '判图一次请求')
    assert.equal(adapter.script.length, 1, '清单独占直发后收尾（哨兵未被消费）')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.deepEqual(rendered.sentCounts, [0, 0], '终态空正文，渲染器零发送')
  } finally {
    await cleanup()
  }
})

test('额度耗尽的业务拒绝：宿主直发可行动文案并收尾，无模型复述与受理通知', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-quota-rejected', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    host.createErrorCode = 'MEDIA_ROBOT_QUOTA_EXHAUSTED'
    await confirmWithMessage(harness, host, textMessageFor(dest, 6, '确认生成'), [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse(POSTLUDE_SENTINEL),
    ])
    const record = ops.store.ofSession(sessionId)[0]
    assert.ok(record !== undefined)
    assert.equal(record.phase, 'rejected', '零副作用拒绝按拒绝收场')
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 1, '创建请求已发出一次')
    assert.equal(host.putSizes.length, 5)
    assert.equal(host.sent.length, 3, '汇总两件与拒绝文案，无受理通知')
    const texts = sentTextsOf(host)
    assert.match(texts, new RegExp(createFailureReply('MEDIA_ROBOT_QUOTA_EXHAUSTED')), '宿主直发拒绝文案')
    assert.ok(!texts.includes(GENERATING_NOTICE_TEXT), '不发送受理通知')
    assert.equal(adapter.requests.length, 2, '判图与确认各一次请求')
    assert.equal(adapter.script.length, 1, '拒绝确认送达后无模型复述（哨兵未被消费）')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.deepEqual(rendered.sentCounts, [0, 0], '终态空正文，渲染器零发送')
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// M04：发送失败、回执不明与 showTools 两态下的待核对与补答。

test('汇总正文发送失败后合并重发仍失败：不授展示不收尾，待核对交回模型补答', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-summary-failed', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    // 判图自动核对单失败：齐图但未展示的草稿起点。
    await judgeFiveUndisplayed(harness, host)
    const sentBefore = host.sent.length
    host.sendReceipts.push({ status: 'failed', error: 'platform refused' }, { status: 'failed', error: 'platform refused' })
    adapter.script = [
      toolCall('current', 'im_video_reply', { action: 'current', reply: 'direct' }),
      textResponse('核对单的发送结果还没能确认，请稍后再试或要求我重发。'),
    ]
    const idle = waitForIdle(ctx, agent)
    agent.followup(relayUserMessage(sessionId, 'ask-review-failed', '发一下核对单'))
    await idle
    assert.equal(host.sent.length - sentBefore, 2, '正文失败后合并重发一次，共两次尝试')
    const merged = JSON.stringify(host.sent[sentBefore + 1]?.content)
    assert.match(merged ?? '', /5 个角度都收齐了/u, '合并版含完整正文')
    assert.match(merged ?? '', new RegExp(SUMMARY_CONFIRM_LINE), '合并版含确认行')
    assert.equal(ops.drafts.of(sessionId).shownRevision, undefined, '未确认送达不授展示资格')
    assert.equal(adapter.requests.length, 4, '判图两请求、核对单与补答共四次请求')
    assert.equal(adapter.script.length, 0, '失败不强行结束：补答轮次被消费')
    const answerRequest = adapter.requests[3]
    assert.ok(answerRequest !== undefined)
    const replyResult = latestToolResultOf(answerRequest, 'im_video_reply') as { outcome?: unknown; sent?: unknown[]; note?: unknown }
    assert.equal(replyResult.outcome, 'none')
    assert.deepEqual(replyResult.sent, [])
    assert.match(String(replyResult.note), /未能确认送达/u, '待核对说明交回模型')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.ok(rendered.sentCounts[0] >= 1, '补答正文经渲染器发送')
    assert.ok(rendered.sentCounts[1] >= 1, 'showTools 开启时工具卡可见')
    assert.match(rendered.texts.join('\n'), /还没能确认/u, '不吞掉用户仍需要的解释')
  } finally {
    await cleanup()
  }
})

test('汇总正文回执不明：不合并不补发，保留待核对，交回模型补答', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-summary-uncertain', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    // 判图自动核对单失败：齐图但未展示的草稿起点。
    await judgeFiveUndisplayed(harness, host)
    const sentBefore = host.sent.length
    host.sendReceipts.push({ status: 'uncertain', error: 'receipt lost' })
    adapter.script = [
      toolCall('current', 'im_video_reply', { action: 'current', reply: 'direct' }),
      textResponse('核对单的发送结果暂时无法确认，请稍后核对后再要求重发。'),
    ]
    const idle = waitForIdle(ctx, agent)
    agent.followup(relayUserMessage(sessionId, 'ask-review-uncertain', '发一下核对单'))
    await idle
    assert.equal(host.sent.length - sentBefore, 1, '回执不明不合并、不补发确认行，仅一次尝试')
    assert.equal(ops.drafts.of(sessionId).shownRevision, undefined, '未确认送达不授展示资格')
    assert.equal(adapter.requests.length, 4, '判图两请求、核对单与补答共四次请求')
    assert.equal(adapter.script.length, 0, '不明回执不强行结束：补答轮次被消费')
    const answerRequest = adapter.requests[3]
    assert.ok(answerRequest !== undefined)
    const replyResult = latestToolResultOf(answerRequest, 'im_video_reply') as { outcome?: unknown; note?: unknown }
    assert.equal(replyResult.outcome, 'none')
    assert.match(String(replyResult.note), /未能确认送达/u)
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.ok(rendered.sentCounts[0] >= 1, '补答正文经渲染器发送')
    assert.match(rendered.texts.join('\n'), /暂时无法确认/u)
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// M05：交付后的纯结束简答与收图中的复合问题。

test('交付后「好的，谢谢」：纯结束简答不查规格、不发固定回复', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-after-delivery', { policyConfig: orchestrationPolicyConfig() })
  let alarm: NodeJS.Timeout | undefined
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    await reviewFiveImages(harness, host)
    await confirmWithMessage(harness, host, textMessageFor(dest, 6, '确认生成'), [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('确认后不应再有模型推理'),
    ])
    await Promise.race([host.completed.promise, new Promise<void>(resolve => { alarm = setTimeout(resolve, 12_000) })])
    assert.equal(host.sent.length, 5, '文件与收尾补齐五条宿主发送')
    adapter.script = [textResponse('不客气，视频已发到本聊天，请查收。')]
    const idle = waitForIdle(ctx, agent)
    agent.followup(relayUserMessage(sessionId, 'polite-close', '好的，谢谢'))
    await idle
    assert.equal(adapter.requests.length, 3, '判图、确认与简答各一次请求')
    assert.equal(adapter.script.length, 0, '简答轮次正常结束')
    assert.equal(host.sent.length, 5, '纯结束不触发固定回复')
    assert.equal(host.toolInputs.filter(entry => entry.name === 'im_workflow_spec').length, 0, '简答不查工作流规格')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.sentCounts[0], 1, '简答经渲染器发送')
    assert.match(rendered.texts.join('\n'), /不客气，视频已发到本聊天，请查收。/u, '简答与已送达事实一致，不冒称仍在生成')
  } finally {
    if (alarm !== undefined) clearTimeout(alarm)
    await cleanup()
  }
})

test('收图中的复合问题：缺口事实经工具结果交回模型，模型一并回答缺口与拍摄建议', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-collect-composite', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    await collectRelayImage(harness, imageMessageFor(dest, 1), agent)
    await collectRelayImage(harness, imageMessageFor(dest, 2), agent)
    adapter.script = [
      toolCall('judge', 'im_media_stage_batch', {
        items: [
          { id: '1.1', angle: 'cabin' },
          { id: '2.1', angle: 'side' },
        ],
        reply: 'continue',
      }),
      textResponse('已先整理您发来的两张图。'),
      toolCall('current', 'im_video_reply', { action: 'current', reply: 'continue' }),
      textResponse('目前还缺场景、车头和车尾三个角度；车头建议：正对车头拍摄，把格栅和灯组拍清楚。'),
    ]
    const flushed = waitForIdle(ctx, agent)
    await deliverRelayText(harness, host, textMessageFor(dest, 3, '发一下还缺什么，再告诉我车头怎么拍'), agent)
    await flushed
    // 问题轮可能在判图轮 idle 事件之前或之后完成；等待两轮都消费完各自的脚本。
    await waitForTurnOutput(() => adapter.requests.length >= 4 && adapter.script.length === 0, '复合问题两轮')
    assert.equal(adapter.requests.length, 4, '判图轮与问题轮各两次请求')
    assert.equal(adapter.script.length, 0, '两轮各自消费自己的模型响应')
    assert.equal(host.sent.length, 0, 'continue 下缺口事实不直发，交回模型回答')
    const answerRequest = adapter.requests[3]
    assert.ok(answerRequest !== undefined)
    const replyResult = latestToolResultOf(answerRequest, 'im_video_reply') as { outcome?: unknown; note?: unknown }
    assert.equal(replyResult.outcome, 'none')
    assert.match(String(replyResult.note), /还缺「图1」：场景/u, '工具结果带准确的缺口事实')
    assert.match(String(replyResult.note), /还缺「图2」：车头/u)
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.sentCounts[0], 1, '模型的复合回答经渲染器发送')
    assert.match(rendered.texts.join('\n'), /车头建议：正对车头拍摄/u, '复合问题的后半句得到回答')
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// M03/M04 追加面：additionalContexts 的日志与下一请求投影、正文/确认行 partial
// 回执、tools/post-execute 异常、上传挂起时取消（红测）与真实轮次错误和工具错
// 误的投影区分。

/**
 * 读取会话日志最后一个 turn/end 事件的结束原因。
 * @param agent - 生产 agent。
 * @returns 结束原因；没有 turn/end 时为 undefined。
 */
function lastTurnEndReasonOf(agent: Agent): { kind: string; cause?: string } | undefined {
  const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  if (end === undefined || end.type !== 'turn/end') return undefined
  const reason = end.data.reason
  return reason.kind === 'aborted' ? { kind: reason.kind, cause: reason.reason.kind } : { kind: reason.kind }
}

test('追加上下文经 tools/post-execute 入日志与下一请求：无新增固定发送，轮次补答后正常结束', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-additional-context', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    // 与官方注入面同构：post-execute 在判图工具结算后追加一条合成用户上下文，
    // 迫使收尾让位于新输入，模型在下一步消费它并补答。
    const CONTEXT_TEXT = '合成追加需求：另请一并回答新的追问。'
    let injected = 0
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      const decision = await next()
      if (exec.callId !== 'judge') return decision
      injected += 1
      return { ...decision, additionalContexts: [...decision.additionalContexts ?? [], additionalContextMessage(CONTEXT_TEXT)] }
    })
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    const judged = waitForIdle(ctx, agent)
    for (let seq = 1; seq <= 5; seq += 1) {
      await collectRelayImage(harness, imageMessageFor(dest, seq), agent)
    }
    adapter.script = [
      toolCall('judge', 'im_media_stage_batch', { items: JUDGE_ITEMS, reply: 'direct' }),
      textResponse('追加需求已收到，一并处理。'),
    ]
    await judged
    assert.equal(injected, 1, '追加上下文在判图结算后恰好注入一次')
    assert.equal(adapter.requests.length, 2, '判图与上下文后的补答各一次请求')
    assert.equal(adapter.script.length, 0, '补答轮次正常消费：追加上下文不截断轮次')
    const followUpRequest = adapter.requests[1]
    assert.ok(followUpRequest !== undefined)
    assert.ok(JSON.stringify(followUpRequest.messages).includes(CONTEXT_TEXT), '追加上下文进入下一模型请求')
    const contextEvents = agent.session.snapshotEvents().filter(event => event.type === 'user/message' && JSON.stringify(event.data).includes(CONTEXT_TEXT))
    assert.equal(contextEvents.length, 1, '追加上下文按用户消息入会话日志恰好一次')
    assert.equal(lastTurnEndReasonOf(agent)?.kind, 'completed', '轮次以 completed 结束')
    assert.equal(host.sent.length, 2, '宿主只发汇总两件：追加上下文不新增固定发送')
    assert.equal(ops.drafts.of(sessionId).shownRevision, ops.drafts.of(sessionId).revision, 'direct 汇总确认后照常授展示')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.status, 'done', 'completed 轮投影为 done')
    assert.equal(rendered.sentCounts[0], 1, '渲染器发出补答正文')
    assert.match(rendered.texts.join('\n'), /追加需求已收到/u)
  } finally {
    await cleanup()
  }
})

test('汇总正文回执 partial：不合并不补发，保留待核对，交回模型补答', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-body-partial', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    // 判图自动核对单失败：齐图但未展示的草稿起点。
    await judgeFiveUndisplayed(harness, host)
    const sentBefore = host.sent.length
    host.sendReceipts.push({ status: 'partial', error: 'partial receipt' })
    adapter.script = [
      toolCall('current', 'im_video_reply', { action: 'current', reply: 'direct' }),
      textResponse('核对单的送达状态暂时无法确认，请稍后核对后再要求重发。'),
    ]
    const idle = waitForIdle(ctx, agent)
    agent.followup(relayUserMessage(sessionId, 'ask-review-body-partial', '发一下核对单'))
    await idle
    assert.equal(host.sent.length - sentBefore, 1, '正文 partial 只一次尝试：不合并不补发确认行')
    const only = JSON.stringify(host.sent[sentBefore]?.content)
    assert.match(only ?? '', /5 个角度都收齐了/u)
    assert.ok(!only?.includes(SUMMARY_CONFIRM_LINE), '确认行不随后发送')
    assert.equal(ops.drafts.of(sessionId).shownRevision, undefined, 'partial 不授展示资格')
    assert.equal(adapter.requests.length, 4, '判图两请求、核对单与补答共四次请求')
    assert.equal(adapter.script.length, 0, 'partial 不强行结束：补答轮次被消费')
    const answerRequest = adapter.requests[3]
    assert.ok(answerRequest !== undefined)
    const replyResult = latestToolResultOf(answerRequest, 'im_video_reply') as { outcome?: unknown; note?: unknown }
    assert.equal(replyResult.outcome, 'none')
    assert.match(String(replyResult.note), /未能确认送达/u, '待核对说明交回模型')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.status, 'done', '工具 partial 不把轮次伪造成错误')
    assert.deepEqual(rendered.toolStatuses, ['done'], '业务 partial 的工具调用本身成功，不投影为工具错误')
    assert.ok(rendered.sentCounts[0] >= 1, '补答正文经渲染器发送')
    assert.match(rendered.texts.join('\n'), /暂时无法确认/u, '不吞掉用户仍需要的解释')
  } finally {
    await cleanup()
  }
})

test('确认行回执 partial：不补发确认行，正文保持已发，交回模型补答', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-line-partial', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    // 判图自动核对单失败：齐图但未展示的草稿起点。
    await judgeFiveUndisplayed(harness, host)
    const sentBefore = host.sent.length
    host.sendReceipts.push({ status: 'confirmed' }, { status: 'partial', error: 'partial receipt' })
    adapter.script = [
      toolCall('current', 'im_video_reply', { action: 'current', reply: 'direct' }),
      textResponse('确认行的送达状态暂时无法确认，请以稍后收到的版本为准。'),
    ]
    const idle = waitForIdle(ctx, agent)
    agent.followup(relayUserMessage(sessionId, 'ask-review-line-partial', '发一下核对单'))
    await idle
    assert.equal(host.sent.length - sentBefore, 2, '正文一次、确认行一次：partial 不触发受限补发')
    const line = JSON.stringify(host.sent[sentBefore + 1]?.content)
    assert.match(line ?? '', new RegExp(SUMMARY_CONFIRM_LINE), '第二条是确认行')
    assert.equal(ops.drafts.of(sessionId).shownRevision, undefined, '确认行 partial 不授展示资格')
    assert.equal(adapter.script.length, 0, 'partial 不强行结束：补答轮次被消费')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.status, 'done', '工具 partial 不把轮次伪造成错误')
    assert.ok(rendered.sentCounts[0] >= 1)
    assert.match(rendered.texts.join('\n'), /暂时无法确认/u)
  } finally {
    await cleanup()
  }
})

test('判图 post-execute 抛错：错误经工具结果可见，轮次不截断且补答可发', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-post-execute-error', { policyConfig: orchestrationPolicyConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      const decision = await next()
      if (exec.callId !== 'judge') return decision
      throw new Error('synthetic outer tool failure')
    })
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    const judged = waitForIdle(ctx, agent)
    for (let seq = 1; seq <= 5; seq += 1) {
      await collectRelayImage(harness, imageMessageFor(dest, seq), agent)
    }
    adapter.script = [
      toolCall('judge', 'im_media_stage_batch', { items: JUDGE_ITEMS, reply: 'direct' }),
      textResponse('判图工具出了点问题，请稍后再试。'),
    ]
    await judged
    const stageResult = host.toolResults.find(entry => entry.name === 'im_media_stage_batch')
    assert.ok(stageResult !== undefined)
    assert.equal(stageResult.isError, true, 'post-execute 异常使工具结果按错误收场')
    assert.match(stageResult.text, /synthetic outer tool failure/u, '外层错误原文进入工具结果')
    assert.equal(adapter.requests.length, 2, '异常后轮次继续：判图与补答各一次请求')
    assert.equal(adapter.script.length, 0, '补答被消费：异常不截断轮次')
    assert.equal(lastTurnEndReasonOf(agent)?.kind, 'completed', '工具异常不把轮次变成 error')
    const followUpRequest = adapter.requests[1]
    assert.ok(followUpRequest !== undefined)
    assert.ok(JSON.stringify(followUpRequest.messages).includes('synthetic outer tool failure'), '错误对下一请求可见')
    assert.equal(host.sent.length, 2, '工具体先于 post-execute 发送汇总两件')
    assert.equal(ops.drafts.of(sessionId).shownRevision, ops.drafts.of(sessionId).revision, '工体内确认送达的展示资格不受后置异常影响')
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.status, 'done', '工具错误不伪造轮次 error')
    assert.deepEqual(rendered.toolStatuses, ['error'], '工具段按回执投影为 error')
    assert.ok(!rendered.texts.join('\n').includes('［处理出错］'), '渲染器不追加轮次错误行')
    assert.equal(rendered.sentCounts[0], 1, '渲染器发出补答正文')
    assert.equal(rendered.sentCounts[1], 1, 'showTools 开时正文照发')
    assert.match(rendered.texts.join('\n'), /已调用工具：im_media_stage_batch/u, 'showTools 清单含出错的工具')
    assert.match(rendered.texts.join('\n'), /判图工具出了点问题/u, '不吞掉用户仍需要的解释')
  } finally {
    await cleanup()
  }
})

test('上传挂起时用户取消：轮次真实 aborted 且零创建，不误发上传失败重试提示', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(orchestrationToolsConfig(), 'orchestration-cancel-mid-upload', { policyConfig: orchestrationPolicyConfig() })
  let alarm: NodeJS.Timeout | undefined
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    await reviewFiveImages(harness, host)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    host.holdFirstPut = true
    adapter.script = [
      toolCall('confirm', 'im_video_generate', { action: 'confirm', reply: 'direct' }),
      textResponse('取消后不应再有模型推理'),
    ]
    const idle = waitForIdle(ctx, agent)
    await deliverRelayText(harness, host, textMessageFor(dest, 6, '确认生成'), agent)
    // 稳定屏障：等首个 PUT 真正挂起再取消；超时拒绝由 finally 清理句柄。
    await Promise.race([
      host.putStarted.promise,
      new Promise<never>((_, reject) => { alarm = setTimeout(() => reject(new Error('确认轮未进入首个上传')), 12_000) }),
    ]).finally(() => { clearTimeout(alarm); alarm = undefined })
    agent.cancel({ kind: 'user' })
    host.releasePut.resolve()
    await Promise.race([idle, new Promise<void>(resolve => { alarm = setTimeout(resolve, 12_000) })])
    assert.equal(lastTurnEndReasonOf(agent)?.kind, 'aborted', '取消后轮次以 aborted 结束')
    assert.equal(lastTurnEndReasonOf(agent)?.cause, 'user', '取消原因如实记录为 user')
    assert.ok(host.putSignal?.aborted === true, '取消信号传递到挂起的上传')
    assert.ok(host.putSizes.length >= 1, '取消前至少一次上传已发出')
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_video_task_create').length, 0, '取消后零创建')
    assert.equal(ops.store.ofSession(sessionId)[0]?.phase, 'rejected', '上传中止按拒绝落账，不冒称受理')
    // 渲染投影：取消轮投影 cancelled，空正文两态都不发送。
    const sessionRecord = host.sessionRecords.get(sessionId)
    assert.ok(sessionRecord !== undefined)
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.status, 'cancelled', '取消轮投影为 cancelled，不伪造 done')
    assert.deepEqual(rendered.sentCounts, [0, 0], 'cancelled 空正文，渲染器两态零发送')
    // 用户取消不得误发「图片上传失败…回复确认重试」：中止不是上传失败。
    const texts = sentTextsOf(host)
    assert.ok(!texts.includes(UPLOAD_RETRY_TEXT), '取消不误发上传失败重试提示')
  } finally {
    if (alarm !== undefined) clearTimeout(alarm)
    await cleanup()
  }
})

test('真实轮次错误投影为 error：渲染器发脱敏错误行，与工具错误区分', async () => {
  const { host, harness, cleanup } = await createOrchestrationFixture(validConfig(), 'orchestration-turn-error')
  try {
    const { agent, adapter } = harness
    const sessionRecord = host.sessionRecords.get(String(agent.session.id))
    assert.ok(sessionRecord !== undefined)
    adapter.script = [
      () => { throw new Error('simulated provider failure') },
    ]
    const idle = waitForIdle(harness.ctx, agent)
    agent.followup(relayUserMessage(String(agent.session.id), 'turn-error-sample', '在吗'))
    await idle
    assert.equal(lastTurnEndReasonOf(agent)?.kind, 'error', '模型调用失败按真实轮次错误收场')
    const rendered = await renderLastTurn(agent, sessionRecord)
    assert.equal(rendered.status, 'error', 'turn/end error 投影为 error，不伪造 done')
    assert.match(rendered.error ?? '', /simulated provider failure/u, '活动快照保留错误文本来源')
    assert.equal(rendered.sentCounts[0], 1, 'error 轮无正文也发错误行')
    assert.match(rendered.texts.join('\n'), /［处理出错］/u, '错误行由渲染器发送')
    // 视频预设会话的错误行走脱敏固定句：原始错误文本不进聊天。
    assert.match(rendered.texts.join('\n'), /本次处理没有完成/u, '视频预设发送脱敏固定句')
    assert.ok(!rendered.texts.join('\n').includes('simulated provider failure'), '原始错误文本不出现在聊天消息里')
    assert.deepEqual(rendered.sentCounts, [1, 1], '无工具调用时两态内容一致，各发一条')
    assert.equal(rendered.texts[0], rendered.texts[1], 'showTools 不改变错误行内容')
    assert.deepEqual(rendered.toolStatuses, [], '轮次错误没有工具段，不与工具错误混淆')
  } finally {
    await cleanup()
  }
})

test('受理后同根重开：启动恢复按原冻结预算续查并交付收尾，草稿行跨宿主保留，零重复副作用', async () => {
  const sharedRoot = await mkdtemp(join(tmpdir(), 'orchestration-resume-'))
  let alarm: NodeJS.Timeout | undefined
  try {
    const carried = await acceptFiveImagesAtRoot(sharedRoot)
    const toolsConfig = orchestrationToolsConfig()
    toolsConfig.staging.dir = join(sharedRoot, 'staged')
    // 第二套独立完整宿主：同一表目录的新落盘域实例从介质重读，验证不继承旧宿
    // 主内存对象；独立写主凭据目录按受理顺序取得。原会话身份装配前种入重开宿
    // 主：以持久化记录为准，装配期恢复面读到的就是原会话本身，而不是 bindAgent
    // 重新合成的同值替代。
    const domain = new PersistedOperationDomain(join(sharedRoot, 'operation-table'))
    const host = new OrchestrationHost(toolsConfig.staging.dir)
    host.seededRecords.set(RESUME_SESSION_ID, carried.session)
    host.sessionRecords.set(RESUME_SESSION_ID, carried.session)
    const imBeforeMount = host.imService() as { sessions: { get(id: string): ImSessionRecord | undefined } }
    assert.equal(imBeforeMount.sessions.get(RESUME_SESSION_ID), carried.session, '装配前原会话经 sessions.get 精确可读')
    const leaseHome = await mkdtemp(join(tmpdir(), 'orchestration-lease-'))
    const harness = await mountOrchestrationHarness(toolsConfig, host, RESUME_SESSION_ID, {
      policyConfig: orchestrationPolicyConfig(),
      leaseHome,
      operationDomain: domain,
    })
    try {
      const { agent, adapter } = harness
      const ops = harness.ctx.get('yootunWeixinVideoOps')
      assert.ok(ops !== undefined)
      assert.equal(String(agent.session.id), RESUME_SESSION_ID, '原会话 id 重开')
      // 持久化事实读回：无新入站，重开宿主手里只有落盘记录与五份暂存。
      const reopened = ops.store.ofSession(RESUME_SESSION_ID)[0]
      assert.ok(reopened !== undefined, '已受理记录经持久化表读入重开宿主')
      assert.equal(reopened.taskId, carried.taskId, '原任务 id 保留')
      assert.equal(reopened.operationId, carried.operationId, '原意图 id 保留')
      assert.equal(reopened.phase, 'accepted', '受理阶段保留')
      assert.equal(reopened.wait.pollBudget?.pollIntervalSeconds, 1, '冻结预算跨宿主不漂移')
      for (const [, slot] of carried.slots) {
        const staged = await readStaged(toolsConfig.staging.dir, slot.stagedId, toolsConfig.staging.ttlMs)
        assert.ok(staged.bytes.length > 0, '五份暂存文件跨宿主可读')
      }
      // 恢复观察窗（与主线程复验同窗 5.5 秒）：无新入站或工具调用，启动恢复经
      // 原会话执行面按冻结预算续查三次到终态，随后文件与收尾两件补齐；completed
      // 在回执交付后放行，再经落盘域排空屏障等收尾分件的真实结算。alarm 兜底
      // 拒绝悬挂，不靠固定时延。
      host.sentCompleteAt = 2
      await Promise.race([
        (async () => {
          await host.completed.promise
          await domain.quiesce()
        })(),
        new Promise<never>((_, reject) => { alarm = setTimeout(() => reject(new Error('启动恢复未在观察窗内按冻结预算续查交付并排空')), 5_500) }),
      ]).finally(() => { clearTimeout(alarm); alarm = undefined })
      const settled = ops.store.of(carried.operationId)
      assert.ok(settled !== undefined)
      assert.equal(settled.wait.terminal?.status, 'succeeded', '按原冻结预算续查到成功终态并落盘')
      // 介质核对：确认事实以落盘为准，读共享目录行文档（信封内载荷）与内存账本互证。
      const deliveredRow = await readOperationRowOf<OperationRecord>(sharedRoot, carried.operationId)
      assert.equal(deliveredRow.wait.terminal?.status, 'succeeded', '成功终态落盘介质')
      assert.ok(deliveredRow.parts.some(part => part.kind === 'video_receipt' && part.state === 'confirmed'), '收尾分件确认落盘介质')
      // 恢复经原会话执行面：无新入站下由启动恢复经 sessions.agent 取得执行者。
      assert.ok(host.agentRequests.includes(RESUME_SESSION_ID), '启动恢复经 sessions.agent 取得原会话执行面')
      // 零重复副作用：重开不重复创建、上传，也不请求聊天模型；按原冻结预算恰
      // 好续查三次，查询全部来自启动恢复，本测试不投递消息、不调用工具。
      assert.equal(host.mcpCalls.filter(call => call.name === createToolName).length, 0, '重开不重复创建')
      assert.equal(host.putSizes.length, 0, '重开不重复上传')
      assert.equal(adapter.requests.length, 0, '恢复续查与交付零聊天模型请求')
      assert.equal(host.mcpCalls.filter(call => call.name === getToolName).length, 3, '按原冻结预算恰好续查三次')
      // 交付文件收尾：恰好两件，不重发受理通知。
      assert.equal(host.sent.length, 2, `恢复交付恰为文件与收尾两件：实为 ${host.sent.length}`)
      const fileEntry = host.sent[0]
      assert.ok(fileEntry !== undefined)
      assert.match(JSON.stringify(fileEntry.content), /"file"/u, '首件为视频文件分件')
      assert.equal(fileEntry.options.session, RESUME_SESSION_ID, '文件发送携带原会话归属')
      const texts = sentTextsOf(host)
      assert.ok(!texts.includes(GENERATING_NOTICE_TEXT), '不重发受理通知')
      assert.match(texts, new RegExp(videoReceiptText(undefined)), '收尾句照常发送')
      // 草稿跨宿主保留：受理稿的草稿行落在共享介质，行键按 `draft:<会话>:<代次>`
      // 派生。启动恢复由装配接线在挂载时直接触发，不经工具、消息或测试侧
      // restore；介质行与第二宿主内存稿都按原身份恢复。先核对介质行的草稿身份、
      // 槽位与展示号，再对照内存稿逐项一致且未授展示资格。
      const draftRow = await readOperationRowOf<DraftRowPayload>(sharedRoot, `draft:${RESUME_SESSION_ID}:${carried.session.generation}`)
      assert.equal(draftRow.draftId, carried.draftId, '草稿身份保留在介质')
      assert.equal(draftRow.slots.length, 5, `草稿槽位跨宿主保留：实为 ${draftRow.slots.length}`)
      assert.equal(draftRow.ordinals.length, 5, `展示号映射跨宿主保留：实为 ${draftRow.ordinals.length}`)
      assert.deepEqual(
        new Map(draftRow.slots.map(slot => [slot.angle, slot.stagedId])),
        new Map(carried.slots.map(([angle, slot]) => [angle, slot.stagedId])),
        '槽位引用逐项一致',
      )
      assert.deepEqual(new Map(draftRow.ordinals), new Map(carried.ordinals), '展示号映射逐项一致')
      // 内存稿对照：启动恢复把介质草稿采纳进第二宿主内存，原稿身份、五槽位与
      // 展示号和受理时逐项一致；恢复不授予展示资格。
      const restored = ops.drafts.of(RESUME_SESSION_ID)
      assert.equal(restored.draftId, carried.draftId, '启动恢复按原 draftId 采纳内存草稿')
      assert.equal(restored.slots.size, 5, `内存草稿五槽齐备：实为 ${restored.slots.size}`)
      assert.equal(restored.ordinals.size, 5, `内存展示号映射齐备：实为 ${restored.ordinals.size}`)
      assert.equal(restored.shownRevision, undefined, '重开恢复不授予展示资格')
      for (const [angle, slot] of carried.slots) {
        const restoredSlot = restored.slots.get(angle)
        assert.ok(restoredSlot !== undefined, `角度 ${angle} 的槽位恢复进内存草稿`)
        assert.equal(restoredSlot.stagedId, slot.stagedId, '内存槽位暂存引用逐项一致')
        assert.equal(restoredSlot.mediaId, slot.mediaId, '内存槽位媒体 id 逐项一致')
        assert.equal(restoredSlot.ordinal, slot.ordinal, '内存槽位展示号逐项一致')
      }
      assert.deepEqual(new Map(restored.ordinals), new Map(carried.ordinals), '内存展示号映射逐项一致')
    } finally {
      await harness.cleanup()
      await domain.close()
      await rm(leaseHome, { recursive: true, force: true })
    }
  } finally {
    if (alarm !== undefined) clearTimeout(alarm)
    await rm(sharedRoot, { recursive: true, force: true })
  }
})

test('同会话混合终态重开：已确认链接的记录不再查原任务，缺收尾的记录照常补收尾', async () => {
  const sharedRoot = await mkdtemp(join(tmpdir(), 'orchestration-mixed-resume-'))
  let alarm: NodeJS.Timeout | undefined
  try {
    const carried = await acceptFiveImagesAtRoot(sharedRoot)
    // 断点改造（§4.40 D07/R04–R08）：同一落盘行收敛为「文件明确失败且链接已确
    // 认」的已完结记录，另种入同会话一条只缺收尾的已确认文件记录。会话是否打
    // 开由缺收尾记录裁决，已完结记录不因同会话有可续记录而再查原任务、再投递。
    const seedDomain = new PersistedOperationDomain(join(sharedRoot, 'operation-table'))
    await seedDomain.reload()
    const seedTable = seedDomain.table()
    const settledEnvelope = seedTable.get(carried.operationId)
    assert.ok(settledEnvelope !== undefined, '受理行在共享介质可读')
    const settled = JSON.parse(settledEnvelope.payload) as OperationRecord
    const settledWait: OperationRecord['wait'] = { ...settled.wait, status: 'terminal', terminal: { status: 'succeeded' } }
    const completedLink: OperationRecord = {
      ...settled,
      wait: settledWait,
      parts: [
        { kind: 'video_file', attempt: 1, sendOperationId: sendOperationIdOf(settled.operationId, 'video_file', 1), payloadDigest: 'd'.repeat(64), state: 'failed', updatedAt: 2 },
        { kind: 'video_link', attempt: 1, sendOperationId: sendOperationIdOf(settled.operationId, 'video_link', 1), payloadDigest: 'e'.repeat(64), state: 'confirmed', updatedAt: 3 },
      ],
    }
    const pairId = 'mixed-pair-resume'
    const pendingReceipt: OperationRecord = {
      ...settled,
      operationId: pairId,
      draftId: randomUUID(),
      confirmationMessageKey: `${settled.confirmationMessageKey}-pair`,
      revision: settled.revision + 1,
      wait: settledWait,
      parts: [
        { kind: 'video_file', attempt: 1, sendOperationId: sendOperationIdOf(pairId, 'video_file', 1), payloadDigest: 'd'.repeat(64), state: 'confirmed', updatedAt: 2 },
      ],
    }
    await seedTable.put(carried.operationId, { ...settledEnvelope, payload: JSON.stringify(completedLink) })
    await seedTable.put(pairId, { ...settledEnvelope, payload: JSON.stringify(pendingReceipt) })
    await seedDomain.close()
    // 重开宿主：装配期启动恢复读入两条终态记录；只有缺收尾记录让会话接线。
    const toolsConfig = orchestrationToolsConfig()
    toolsConfig.staging.dir = join(sharedRoot, 'staged')
    const domain = new PersistedOperationDomain(join(sharedRoot, 'operation-table'))
    const host = new OrchestrationHost(toolsConfig.staging.dir)
    host.seededRecords.set(RESUME_SESSION_ID, carried.session)
    host.sessionRecords.set(RESUME_SESSION_ID, carried.session)
    host.sentCompleteAt = 1
    const leaseHome = await mkdtemp(join(tmpdir(), 'orchestration-lease-'))
    const harness = await mountOrchestrationHarness(toolsConfig, host, RESUME_SESSION_ID, {
      policyConfig: orchestrationPolicyConfig(),
      leaseHome,
      operationDomain: domain,
    })
    try {
      const { adapter } = harness
      const ops = harness.ctx.get('yootunWeixinVideoOps')
      assert.ok(ops !== undefined)
      assert.ok(host.agentRequests.includes(RESUME_SESSION_ID), '缺收尾的记录让原会话经启动恢复接线')
      // 恢复观察窗（与主线程复验同窗 5.5 秒）：completed 在收尾回执交付后放行，
      // 再经落盘域排空屏障等收尾分件的真实结算。alarm 兜底拒绝悬挂，不靠固定
      // 时延。
      await Promise.race([
        (async () => {
          await host.completed.promise
          await domain.quiesce()
        })(),
        new Promise<never>((_, reject) => { alarm = setTimeout(() => reject(new Error('缺收尾记录未在观察窗内补齐收尾并排空')), 5_500) }),
      ]).finally(() => { clearTimeout(alarm); alarm = undefined })
      // 已完结记录不再查原任务：整轮恢复零读请求、零创建、零上传、零模型请求。
      assert.equal(host.mcpCalls.filter(call => call.name === getToolName).length, 0, '已确认链接的记录不再查原任务')
      assert.equal(host.mcpCalls.filter(call => call.name === createToolName).length, 0, '恢复不重复创建')
      assert.equal(host.putSizes.length, 0, '恢复不重复上传')
      assert.equal(adapter.requests.length, 0, '恢复零聊天模型请求')
      // 恰好补一次缺收尾记录的收尾：已完结记录不发链接、不发终态说明、不重发文件。
      assert.equal(host.sent.length, 1, `恢复恰为缺收尾记录的收尾一件：实为 ${host.sent.length}`)
      const texts = sentTextsOf(host)
      assert.match(texts, /请查收上方的视频文件/u, '缺收尾记录照常补收尾')
      assert.ok(!texts.includes('请点击链接查看'), '已完结记录不补发链接')
      const entry = host.sent[0]
      assert.ok(entry !== undefined)
      assert.equal(entry.options.session, RESUME_SESSION_ID, '收尾携带原会话归属')
      const homeChat = carried.session.chat
      assert.ok(homeChat !== undefined)
      assert.equal(String(entry.chat), String(homeChat), '收尾发往原可写主绑定')
      // 记录落盘：已完结记录原样保留，缺收尾记录的收尾分件结算落盘。
      const done = ops.store.of(carried.operationId)
      assert.ok(done !== undefined)
      assert.ok(done.parts.some(part => part.kind === 'video_link' && part.state === 'confirmed'), '已完结记录的链接分件保持已确认')
      const pair = ops.store.of(pairId)
      assert.ok(pair !== undefined)
      assert.ok(pair.parts.some(part => part.kind === 'video_receipt' && part.state === 'confirmed'), '缺收尾记录的收尾分件落盘已确认')
      // 介质核对：两条记录读共享目录行文档（信封内载荷）与内存账本互证——收尾
      // 分件确认以落盘为准，已完结记录的失败与确认事实原样保留。
      const pairRow = await readOperationRowOf<OperationRecord>(sharedRoot, pairId)
      assert.ok(pairRow.parts.some(part => part.kind === 'video_receipt' && part.state === 'confirmed'), '收尾分件确认落盘介质')
      const doneRow = await readOperationRowOf<OperationRecord>(sharedRoot, carried.operationId)
      assert.ok(
        doneRow.parts.some(part => part.kind === 'video_file' && part.state === 'failed') &&
        doneRow.parts.some(part => part.kind === 'video_link' && part.state === 'confirmed'),
        '已完结记录的失败与确认事实原样保留在介质',
      )
    } finally {
      await harness.cleanup()
      await domain.close()
      await rm(leaseHome, { recursive: true, force: true })
    }
  } finally {
    if (alarm !== undefined) clearTimeout(alarm)
    await rm(sharedRoot, { recursive: true, force: true })
  }
})

test('换代重开：代次前进的旧任务不自动续查，零投递且记录原样保留', async () => {
  const sharedRoot = await mkdtemp(join(tmpdir(), 'orchestration-regeneration-'))
  let alarm: NodeJS.Timeout | undefined
  try {
    const carried = await acceptFiveImagesAtRoot(sharedRoot)
    const toolsConfig = orchestrationToolsConfig()
    toolsConfig.staging.dir = join(sharedRoot, 'staged')
    // 换代：宿主会话记录代次前进，其余身份一致；旧任务对新一代不是自己的任务。
    // 记录装配前种入重开宿主：装配期恢复面读到的就是换代身份，裁决依据是记录
    // 本身而不是「装配期无会话」。
    const promoted: ImSessionRecord = { ...carried.session, generation: carried.session.generation + 1 }
    const domain = new PersistedOperationDomain(join(sharedRoot, 'operation-table'))
    const host = new OrchestrationHost(toolsConfig.staging.dir)
    host.seededRecords.set(RESUME_SESSION_ID, promoted)
    host.sessionRecords.set(RESUME_SESSION_ID, promoted)
    const imBeforeMount = host.imService() as { sessions: { get(id: string): ImSessionRecord | undefined } }
    assert.equal(imBeforeMount.sessions.get(RESUME_SESSION_ID), promoted, '装配前换代记录经 sessions.get 精确可读')
    const leaseHome = await mkdtemp(join(tmpdir(), 'orchestration-lease-'))
    const harness = await mountOrchestrationHarness(toolsConfig, host, RESUME_SESSION_ID, {
      policyConfig: orchestrationPolicyConfig(),
      leaseHome,
      operationDomain: domain,
    })
    try {
      const { adapter } = harness
      const ops = harness.ctx.get('yootunWeixinVideoOps')
      assert.ok(ops !== undefined)
      assert.equal(host.sessionRecords.get(RESUME_SESSION_ID)?.generation, promoted.generation, '重开宿主按换代记录登记身份')
      // 观察窗：换代记录若被误恢复，一秒冻结预算内即见查询；两秒足以区分。
      await new Promise<void>(resolve => { alarm = setTimeout(resolve, 2_000) }).finally(() => { alarm = undefined })
      assert.equal(host.agentRequests.length, 0, '换代记录不取得原会话执行面')
      assert.equal(host.mcpCalls.length, 0, '换代记录零查询零创建')
      assert.equal(host.putSizes.length, 0, '换代记录零上传')
      assert.equal(host.sent.length, 0, '换代不向用户投递任何说明')
      assert.equal(adapter.requests.length, 0, '换代记录零模型请求')
      const kept = ops.store.ofSession(RESUME_SESSION_ID)[0]
      assert.ok(kept !== undefined)
      assert.equal(kept.phase, 'accepted', '换代记录原样保留供人工核对')
      assert.equal(kept.taskId, carried.taskId, '任务 id 不变')
      assert.equal(kept.wait.terminal, undefined, '不写终态')
      // 换代草稿不恢复：新草稿从零开始，不借旧任务素材。
      const draft = ops.drafts.of(RESUME_SESSION_ID)
      assert.equal(draft.slots.size, 0, '换代不恢复旧草稿槽位')
      assert.notEqual(draft.draftId, carried.draftId, '换代草稿是新稿')
    } finally {
      await harness.cleanup()
      await domain.close()
      await rm(leaseHome, { recursive: true, force: true })
    }
  } finally {
    if (alarm !== undefined) clearTimeout(alarm)
    await rm(sharedRoot, { recursive: true, force: true })
  }
})

test('agent 获取在途发生换代：屏障放行后不续查不交付，零自动动作', async () => {
  const sharedRoot = await mkdtemp(join(tmpdir(), 'orchestration-agent-race-'))
  let alarm: NodeJS.Timeout | undefined
  try {
    const carried = await acceptFiveImagesAtRoot(sharedRoot)
    const toolsConfig = orchestrationToolsConfig()
    toolsConfig.staging.dir = join(sharedRoot, 'staged')
    const domain = new PersistedOperationDomain(join(sharedRoot, 'operation-table'))
    const host = new OrchestrationHost(toolsConfig.staging.dir)
    // 原会话记录装配前种入；解析屏障先置位：启动恢复的 agent 获取挂起在屏障
    // 上，测试在挂起期间确定性地注入换代，不靠时序。
    host.seededRecords.set(RESUME_SESSION_ID, carried.session)
    host.sessionRecords.set(RESUME_SESSION_ID, carried.session)
    host.holdAgentResolution()
    const leaseHome = await mkdtemp(join(tmpdir(), 'orchestration-lease-'))
    const harness = await mountOrchestrationHarness(toolsConfig, host, RESUME_SESSION_ID, {
      policyConfig: orchestrationPolicyConfig(),
      leaseHome,
      operationDomain: domain,
    })
    try {
      const { adapter } = harness
      const ops = harness.ctx.get('yootunWeixinVideoOps')
      assert.ok(ops !== undefined)
      // 确定性屏障：启动恢复经 sessions.agent 获取原会话后测试拿到控制权。
      await Promise.race([
        host.agentRequested.promise,
        new Promise<never>((_, reject) => { alarm = setTimeout(() => reject(new Error('启动恢复未获取原会话执行面')), 2_000) }),
      ]).finally(() => { clearTimeout(alarm); alarm = undefined })
      assert.ok(host.agentRequests.includes(RESUME_SESSION_ID), 'agent 获取挂起在屏障上')
      // 屏障挂起期间发生换代：记录代次前进，其余身份一致。
      const promoted: ImSessionRecord = { ...carried.session, generation: carried.session.generation + 1 }
      host.sessionRecords.set(RESUME_SESSION_ID, promoted)
      host.releaseAgentResolution()
      // 观察窗：agent 获取在途发生换代后，即使解析放行也不得按旧任务续查或交付。
      await new Promise<void>(resolve => { alarm = setTimeout(resolve, 2_000) }).finally(() => { alarm = undefined })
      assert.equal(host.mcpCalls.length, 0, 'agent 获取在途换代后零查询零创建')
      assert.equal(host.putSizes.length, 0, 'agent 获取在途换代后零上传')
      assert.equal(host.sent.length, 0, 'agent 获取在途换代后零投递')
      assert.equal(adapter.requests.length, 0, 'agent 获取在途换代后零模型请求')
      const kept = ops.store.ofSession(RESUME_SESSION_ID)[0]
      assert.ok(kept !== undefined)
      assert.equal(kept.phase, 'accepted', '记录原样保留供人工核对')
      assert.equal(kept.wait.terminal, undefined, '不写终态')
    } finally {
      await harness.cleanup()
      await domain.close()
      await rm(leaseHome, { recursive: true, force: true })
    }
  } finally {
    if (alarm !== undefined) clearTimeout(alarm)
    await rm(sharedRoot, { recursive: true, force: true })
  }
})

test('宿主会话面自测：装配前精确读取、错误 id 拒绝、就绪屏障、换代拒绝与清理收场', async () => {
  const sharedRoot = await mkdtemp(join(tmpdir(), 'orchestration-host-facade-'))
  const FACADE_SESSION_ID = 'orchestration-facade'
  try {
    const toolsConfig = orchestrationToolsConfig()
    toolsConfig.staging.dir = join(sharedRoot, 'staged')
    const host = new OrchestrationHost(toolsConfig.staging.dir)
    const im = host.imService() as {
      sessions: {
        get(id: string): ImSessionRecord | undefined
        agent(id: string): Promise<Agent>
      }
    }
    // 未登记的会话：精确读取为空，agent 拒绝且不返回任何执行面。
    assert.equal(im.sessions.get(FACADE_SESSION_ID), undefined, '未登记会话精确读取为空')
    await assert.rejects(im.sessions.agent(FACADE_SESSION_ID), /No IM session/u, '未登记会话不打开执行面')
    // 装配前种入原会话记录：sessions.get 精确可读，bindAgent 不重新合成。
    const seeded: ImSessionRecord = {
      sessionId: brandString<SessionId>(FACADE_SESSION_ID),
      key: 'conversation:host-facade',
      owner: 'test',
      composition: { agentPreset: presetId, provider: 'mock', model: 'mock', cwd: sharedRoot },
      chat: brandString<ImChatKey>('weixin:bot-1|chat-host-facade'),
      generation: 0,
      createdAt: 1,
      lastActiveAt: 1,
    }
    host.sessionRecords.set(FACADE_SESSION_ID, seeded)
    assert.equal(im.sessions.get(FACADE_SESSION_ID), seeded, '装配前种入记录经 sessions.get 精确读取')
    // 就绪屏障：agent 未绑定时解析挂起，bindAgent（装配）放行同一执行者。
    const pending = im.sessions.agent(brandString<SessionId>(FACADE_SESSION_ID))
    const harness = await mountOrchestrationHarness(toolsConfig, host, FACADE_SESSION_ID)
    assert.equal(await pending, harness.agent, '就绪屏障在 bindAgent 时放行同一执行者')
    assert.equal(im.sessions.get(FACADE_SESSION_ID), seeded, '装配后记录仍是种入的持久化身份')
    // 换代在途：解析屏障挂起期间记录被换代替换，放行后按官方口径拒绝。
    host.holdAgentResolution()
    const held = im.sessions.agent(brandString<SessionId>(FACADE_SESSION_ID))
    host.sessionRecords.set(FACADE_SESSION_ID, { ...seeded, generation: seeded.generation + 1 })
    host.releaseAgentResolution()
    await assert.rejects(held, /replaced by a reset/u, 'agent 获取在途换代后拒绝执行面')
    // 清理收场：宿主清理时挂起的解析确定性拒绝，不跨清理悬挂。
    host.holdAgentResolution()
    const abandoned = im.sessions.agent(brandString<SessionId>(FACADE_SESSION_ID))
    const rejection = assert.rejects(abandoned, /disposed while an agent/u, '宿主清理让挂起的解析确定性收场')
    await harness.cleanup()
    await rejection
  } finally {
    await rm(sharedRoot, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 启动恢复驱动的资格、去重、隔离与取回后核对回归：以结构化替身直接驱动
// kickStartupResume，覆盖 R04–R08 的驱动侧可测面——逐条资格先于会话去重、不可
// 续或已完结的记录不取原 Agent、单会话挂住不阻塞他会话、告警脱敏、返回 Agent
// 身份核对与就绪等待后的再次核对。

/** 启动恢复替身返回的最小 Agent 面；真实 Agent 满足同一结构。 */
interface ResumeAgentStub {
  readonly session: { readonly id: SessionId }
}

/** 一次启动恢复替身运行的观察结果与收场句柄。 */
interface ResumeRun {
  /** `sessions.agent` 的取回次序。 */
  readonly calls: string[]
  /** `resumeSession` 的接线结果。 */
  readonly attached: { sessionId: string; agentId: string }[]
  /** 告警日志。 */
  readonly logs: string[]
  /** 立即中止该次恢复的卸载信号。 */
  readonly abort: () => void
}

/** 一个可从外部放行的空值门闩；用确定性屏障代替时序等待。 */
function latchOf(): { readonly promise: Promise<void>; readonly release: () => void } {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release: () => { release() } }
}

/** 等当前事件循环收敛一轮，让恢复流程走完无挂起的同步与微任务段。 */
async function settleOnce(): Promise<void> {
  await new Promise(resolve => { setTimeout(resolve, 0) })
}

/** 启动恢复替身的会话记录：代次 3、单可写主绑定、专用 preset。 */
function resumeSessionRecordOf(sessionId: string): ImSessionRecord {
  return {
    sessionId: brandString<SessionId>(sessionId),
    key: `conversation:${sessionId}`,
    owner: 'test',
    composition: { agentPreset: presetId, provider: 'mock', model: 'mock', cwd: '/tmp' },
    chat: brandString<ImChatKey>(`weixin:bot-1|chat-${sessionId}`),
    generation: 3,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/** 启动恢复替身的已受理记录：身份与归属材料都由同一会话记录派生，待续查。 */
function startupRecordOf(session: ImSessionRecord, overrides: Partial<OperationRecord> = {}): OperationRecord {
  const sessionId = String(session.sessionId)
  return {
    schemaVersion: OPERATION_SCHEMA_VERSION,
    operationId: `op-${sessionId}`,
    sessionId,
    generation: session.generation,
    phase: 'accepted',
    revision: 1,
    confirmationMessageKey: `weixin:bot-1|chat-${sessionId}|msg-1`,
    botId: 'bot-1',
    homeChat: `weixin:bot-1|chat-${sessionId}`,
    ownership: sessionOwnershipOf(session),
    spec: {
      versionId: 'v1',
      prompt: '',
      defaults: { duration: 5, resolution: '720p', ratio: '16:9', generateAudio: false, watermark: false },
      orderedMedia: [],
    },
    idempotencyKey: `key-${sessionId}`,
    requestDigest: 'a'.repeat(64),
    wait: {
      status: 'pending',
      acceptedAt: 1,
      fastUsed: 0,
      slowUsed: 0,
      announcedRunning: false,
      pollBudget: { pollIntervalSeconds: 1, maxPolls: 3, continuationIntervalSeconds: 5, continuationMaxPolls: 2 },
    },
    parts: [
      { kind: 'merged_summary', attempt: 1, sendOperationId: `send-${sessionId}`, payloadDigest: 'b'.repeat(64), state: 'confirmed', updatedAt: 1 },
      { kind: 'generating_notice', attempt: 1, sendOperationId: `notice-${sessionId}`, payloadDigest: 'c'.repeat(64), state: 'confirmed', updatedAt: 1 },
    ],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

/** 成功终局的等待状态替身。 */
function succeededWaitOf(): OperationRecord['wait'] {
  return {
    status: 'terminal',
    acceptedAt: 1,
    fastUsed: 1,
    slowUsed: 0,
    announcedRunning: true,
    pollBudget: { pollIntervalSeconds: 1, maxPolls: 3, continuationIntervalSeconds: 5, continuationMaxPolls: 2 },
    terminal: { status: 'succeeded' },
  }
}

/** 视频文件分件替身。 */
function filePartOf(state: DeliveryPart['state']): DeliveryPart {
  return { kind: 'video_file', attempt: 1, sendOperationId: 'send-file', payloadDigest: 'd'.repeat(64), state, updatedAt: 1 }
}

/** 成功之外的确定终局等待状态替身：失败、取消或过期。 */
function terminalFailedWaitOf(status: 'failed' | 'cancelled' | 'expired'): OperationRecord['wait'] {
  return { ...succeededWaitOf(), terminal: { status } }
}

/** 视频链接分件替身。 */
function linkPartOf(state: DeliveryPart['state']): DeliveryPart {
  return { kind: 'video_link', attempt: 1, sendOperationId: 'send-link', payloadDigest: 'e'.repeat(64), state, updatedAt: 1 }
}

/** 终态与收尾说明分件替身：成功收尾句与失败等终态说明共用同一分件种类。 */
function receiptPartOf(state: DeliveryPart['state']): DeliveryPart {
  return { kind: 'video_receipt', attempt: 1, sendOperationId: 'send-receipt', payloadDigest: 'f'.repeat(64), state, updatedAt: 1 }
}

/** 生成中通知分件替身；已确认形态对应受理期已发出的通知。 */
function noticePartOf(): DeliveryPart {
  return { kind: 'generating_notice', attempt: 1, sendOperationId: 'send-notice', payloadDigest: 'c'.repeat(64), state: 'confirmed', updatedAt: 1 }
}

/** 按原会话 id 返回同 id 执行面的默认取回钩子。 */
function sameAgentOf(): (sessionId: string) => Promise<ResumeAgentStub> {
  return async sessionId => ({ session: { id: brandString<SessionId>(sessionId) } })
}

/**
 * 以替身依赖驱动一次启动恢复并等它走完无挂起段：会话面按登记表精确读取，
 * Agent 解析与就绪屏障由测试注入；观察结果就地记录，挂起场景由调用方放行。
 * @param input - 账本记录、会话表、Agent 解析钩子与可选的就绪屏障。
 * @returns 取回、接线、告警的观察结果与中止句柄。
 */
async function driveStartupResume(input: {
  readonly records: readonly OperationRecord[]
  readonly sessionRecords: ReadonlyMap<string, ImSessionRecord>
  readonly resolveAgent: (sessionId: string) => Promise<ResumeAgentStub>
  readonly whenResumeFaceReady?: () => Promise<void>
}): Promise<ResumeRun> {
  const calls: string[] = []
  const attached: { sessionId: string; agentId: string }[] = []
  const logs: string[] = []
  const controller = new AbortController()
  kickStartupResume({
    ops: {
      store: { all: () => [...input.records] },
      backgroundSignal: controller.signal,
      whenResumeFaceReady: input.whenResumeFaceReady ?? (async () => undefined),
      resumeSession: (sessionId: string, agent: ResumeAgentStub) => {
        attached.push({ sessionId, agentId: String(agent.session.id) })
      },
    },
    im: {
      sessions: {
        get: sessionId => input.sessionRecords.get(sessionId),
        agent: async sessionId => {
          calls.push(sessionId)
          return input.resolveAgent(sessionId)
        },
      },
    },
    agentPreset: presetId,
    logger: { warn: message => { logs.push(message) } },
  } satisfies StartupResumeOptions)
  await settleOnce()
  return { calls, attached, logs, abort: () => controller.abort() }
}

test('启动恢复资格与去重：旧代次记录不遮挡同会话可用任务，每会话只取一次原 Agent', async () => {
  const session = resumeSessionRecordOf(RESUME_SESSION_ID)
  const current = startupRecordOf(session)
  const older = startupRecordOf(session, { operationId: 'prior', generation: 2 })
  const twin = startupRecordOf(session, { operationId: 'twin' })
  const resolveAgent = sameAgentOf()
  // 旧代次记录在先：逐条核对可续资格后按会话去重，可用任务不被遮挡。
  const oldFirst = await driveStartupResume({ records: [older, current], sessionRecords: new Map([[RESUME_SESSION_ID, session]]), resolveAgent })
  assert.deepEqual(oldFirst.calls, [RESUME_SESSION_ID], '旧代次在先仍恰好取一次原 Agent')
  assert.deepEqual(oldFirst.attached, [{ sessionId: RESUME_SESSION_ID, agentId: RESUME_SESSION_ID }], '按当前代次记录接线一次')
  // 次序颠倒结果一致，不因账本遍历顺序改变资格。
  const newFirst = await driveStartupResume({ records: [current, older], sessionRecords: new Map([[RESUME_SESSION_ID, session]]), resolveAgent })
  assert.deepEqual(newFirst.calls, [RESUME_SESSION_ID], '旧代次在后恰好取一次原 Agent')
  assert.equal(newFirst.attached.length, 1, '旧代次在后接线一次')
  // 同会话多条可续记录共享一次身份核对与一次 Agent 获取。
  const deduped = await driveStartupResume({ records: [current, twin], sessionRecords: new Map([[RESUME_SESSION_ID, session]]), resolveAgent })
  assert.deepEqual(deduped.calls, [RESUME_SESSION_ID], '两条可续记录只取一次原 Agent')
  assert.equal(deduped.attached.length, 1, '两条可续记录只接线一次')
})

test('启动恢复不主动打开不可续或已完结的记录：拒绝、不明、无 ID、归档、到限、已交付与已尝试不再取原 Agent', async () => {
  const session = resumeSessionRecordOf(RESUME_SESSION_ID)
  const sessionRecords = new Map([[RESUME_SESSION_ID, session]])
  const resolveAgent = sameAgentOf()
  const closed: [string, OperationRecord][] = [
    ['明确拒绝', startupRecordOf(session, { phase: 'rejected', idempotencyKey: '' })],
    ['派发不明且无任务 ID', startupRecordOf(session, { phase: 'dispatching', taskId: undefined })],
    ['结果不明', startupRecordOf(session, { phase: 'uncertain', taskId: undefined })],
    ['已归档', startupRecordOf(session, { archivedAt: 1 })],
    ['到限暂停', startupRecordOf(session, { wait: { ...startupRecordOf(session).wait, status: 'paused' } })],
    ['链接已确认', startupRecordOf(session, {
      wait: succeededWaitOf(),
      parts: [filePartOf('failed'), { kind: 'video_link', attempt: 1, sendOperationId: 'send-link', payloadDigest: 'e'.repeat(64), state: 'confirmed', updatedAt: 1 }],
    })],
    ['收尾已确认', startupRecordOf(session, {
      wait: succeededWaitOf(),
      parts: [filePartOf('confirmed'), { kind: 'video_receipt', attempt: 1, sendOperationId: 'send-receipt', payloadDigest: 'f'.repeat(64), state: 'confirmed', updatedAt: 1 }],
    })],
    ['文件送达不明', startupRecordOf(session, { wait: succeededWaitOf(), parts: [filePartOf('sending')] })],
    ['文件明确失败但链接在途', startupRecordOf(session, { wait: succeededWaitOf(), parts: [filePartOf('failed'), linkPartOf('sending')] })],
    ['文件明确失败但链接送达不明', startupRecordOf(session, { wait: succeededWaitOf(), parts: [filePartOf('failed'), linkPartOf('uncertain')] })],
    ['文件明确失败但链接部分送达', startupRecordOf(session, { wait: succeededWaitOf(), parts: [filePartOf('failed'), linkPartOf('partial')] })],
    ['文件明确失败但链接明确失败', startupRecordOf(session, { wait: succeededWaitOf(), parts: [filePartOf('failed'), linkPartOf('failed')] })],
    ['失败说明已确认', startupRecordOf(session, { wait: terminalFailedWaitOf('failed'), parts: [noticePartOf(), receiptPartOf('confirmed')] })],
    ['失败说明发送不明', startupRecordOf(session, { wait: terminalFailedWaitOf('failed'), parts: [noticePartOf(), receiptPartOf('sending')] })],
    ['失败说明明确失败', startupRecordOf(session, { wait: terminalFailedWaitOf('failed'), parts: [noticePartOf(), receiptPartOf('failed')] })],
    ['取消说明已确认', startupRecordOf(session, { wait: terminalFailedWaitOf('cancelled'), parts: [noticePartOf(), receiptPartOf('confirmed')] })],
    ['过期说明发送不明', startupRecordOf(session, { wait: terminalFailedWaitOf('expired'), parts: [noticePartOf(), receiptPartOf('sending')] })],
  ]
  for (const [label, record] of closed) {
    const run = await driveStartupResume({ records: [record], sessionRecords, resolveAgent })
    assert.deepEqual(run.calls, [], `${label}不取原 Agent`)
    assert.deepEqual(run.attached, [], `${label}不接线执行面`)
  }
  // 可续对照：成功后文件尚未发起继续交付；文件明确失败或结果不明且链接从未发起
  // 改发链接；文件已确认只补收尾；失败、取消与过期在终态说明从未发起时补发一次说明。
  const open: [string, OperationRecord][] = [
    ['成功后文件尚未发起', startupRecordOf(session, { wait: succeededWaitOf() })],
    ['文件已确认仅缺收尾', startupRecordOf(session, { wait: succeededWaitOf(), parts: [filePartOf('confirmed')] })],
    ['文件明确失败链接从未发起', startupRecordOf(session, { wait: succeededWaitOf(), parts: [noticePartOf(), filePartOf('failed')] })],
    ['文件结果不明链接从未发起', startupRecordOf(session, { wait: succeededWaitOf(), parts: [filePartOf('uncertain')] })],
    ['文件部分送达链接从未发起', startupRecordOf(session, { wait: succeededWaitOf(), parts: [filePartOf('partial')] })],
    ['失败终态说明从未发起', startupRecordOf(session, { wait: terminalFailedWaitOf('failed'), parts: [noticePartOf()] })],
    ['取消终态说明从未发起', startupRecordOf(session, { wait: terminalFailedWaitOf('cancelled'), parts: [noticePartOf()] })],
    ['过期终态说明从未发起', startupRecordOf(session, { wait: terminalFailedWaitOf('expired'), parts: [noticePartOf()] })],
  ]
  for (const [label, record] of open) {
    const run = await driveStartupResume({ records: [record], sessionRecords, resolveAgent })
    assert.deepEqual(run.calls, [RESUME_SESSION_ID], `${label}取原 Agent 继续交付`)
    assert.equal(run.attached.length, 1, `${label}接线一次`)
  }
})

test('启动恢复按会话隔离：一个会话的 Agent 获取挂住不阻塞另一可用会话，告警只含错误类名', async () => {
  const sessionA = resumeSessionRecordOf('resume-a')
  const sessionB = resumeSessionRecordOf('resume-b')
  const sameAgent = sameAgentOf()
  const held = latchOf()
  const run = await driveStartupResume({
    records: [startupRecordOf(sessionA), startupRecordOf(sessionB)],
    sessionRecords: new Map([['resume-a', sessionA], ['resume-b', sessionB]]),
    resolveAgent: async sessionId => {
      if (sessionId === 'resume-a') await held.promise
      return sameAgent(sessionId)
    },
  })
  assert.deepEqual(run.attached.map(entry => entry.sessionId), ['resume-b'], '挂住会话不阻塞可用会话接线')
  run.abort()
  held.release()
  await settleOnce()
  assert.deepEqual(run.attached.map(entry => entry.sessionId), ['resume-b'], '放行后挂住会话也不接线')
  // 故障脱敏：告警只含错误类名，不含错误消息原文与会话标识。
  const failing = await driveStartupResume({
    records: [startupRecordOf(sessionA)],
    sessionRecords: new Map([['resume-a', sessionA]]),
    resolveAgent: async () => { throw new Error('sensitive-marker') },
  })
  assert.deepEqual(failing.attached, [], '取回失败不接线')
  assert.equal(failing.logs.length, 1, '恰好一条告警')
  assert.ok(failing.logs.every(line => !line.includes('sensitive-marker')), '告警不含错误消息原文')
  assert.ok(failing.logs.every(line => !line.includes('resume-a')), '告警不含会话标识')
  assert.ok(failing.logs[0]?.includes('Error'), '告警携带错误类名')
})

test('启动恢复取回后两轮核对：返回 Agent 身份不符、就绪等待中换代与卸载中止都不接线', async () => {
  const session = resumeSessionRecordOf(RESUME_SESSION_ID)
  const current = startupRecordOf(session)
  const resolveAgent = sameAgentOf()
  // 返回的 Agent 不是原会话本身：不接线，也不取第二次。
  const foreign = await driveStartupResume({
    records: [current],
    sessionRecords: new Map([[RESUME_SESSION_ID, session]]),
    resolveAgent: async () => ({ session: { id: brandString<SessionId>('foreign-session') } }),
  })
  assert.deepEqual(foreign.calls, [RESUME_SESSION_ID], '身份不符不重试取回')
  assert.deepEqual(foreign.attached, [], '返回 Agent 的会话 id 与原实际 id 不符不接线')
  // 动态工具就绪等待期间换代：就绪放行后重新核对，不接线。
  const ready = latchOf()
  const records = new Map([[RESUME_SESSION_ID, session]])
  const toolsGap = await driveStartupResume({
    records: [current],
    sessionRecords: records,
    resolveAgent,
    whenResumeFaceReady: () => ready.promise,
  })
  records.set(RESUME_SESSION_ID, { ...session, generation: session.generation + 1 })
  ready.release()
  await settleOnce()
  assert.deepEqual(toolsGap.attached, [], '就绪等待期间换代不接线')
  // Agent 获取挂住期间卸载：放行后不接线。
  const held = latchOf()
  const aborted = await driveStartupResume({
    records: [current],
    sessionRecords: new Map([[RESUME_SESSION_ID, session]]),
    resolveAgent: async (): Promise<ResumeAgentStub> => {
      await held.promise
      return { session: { id: brandString<SessionId>(RESUME_SESSION_ID) } }
    },
  })
  aborted.abort()
  held.release()
  await settleOnce()
  assert.deepEqual(aborted.attached, [], '卸载中止后不接线')
})
