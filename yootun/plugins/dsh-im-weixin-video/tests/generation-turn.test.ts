/**
 * 确认后单轮 generation turn：真实 Agent loop、真实工具管线、真实审批服务与
 * 结构化假 IM/Workbench/下载依赖共同驱动 upload → create → poll → send；另含
 * 验收单 P04 的模型重试三态（可重试失败后成功、退避中取消、固定回复零额外推
 * 理）与「复合问答、识图创意能力保留」的 continue 与判图轮用例。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmError, type GenerateOptions, type ResolvedRetryPolicy, type ToolCallId } from '@deepseek-ai/dsh-llm'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { runUserTurn } from './support/generation-host.ts'
import {
  collectImagesAndAwaitJudgement,
  createGenerationFixture,
  imageMessage,
  imageMessageFor,
  lastAssistantText,
  latestToolResultOf,
  publicUrl,
  textResponse,
  toolCall,
  toolCalls,
  waitForIdle,
} from './support/generation-host.ts'
import { argsDigestOf, INNER_CREATE_TOOL, INNER_GET_TOOL } from '../src/generation.ts'
import { legacyPolicyRoleConfig, validConfig, validPolicyRoleConfig } from './support/config.ts'

test('one confirmed generation turn uploads, creates, polls and sends the file', async () => {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const { host, harness, cleanup } = await createGenerationFixture(config, 'generation', { policyConfig: legacyPolicyRoleConfig() })
  try {
    for (const mediaId of ['12.1', '12.2', '12.3', '12.4', '12.5']) {
      const staged = await executeToolFixture(harness.ctx, {
        callId: brandString<ToolCallId>(`stage-${mediaId}`),
        name: 'im_media_stage',
        arguments: { id: mediaId },
        signal: new AbortController().signal,
        agent: harness.agent,
      })
      const output: unknown = JSON.parse(staged.content.map(block => block.type === 'text' ? block.text : '').join(''))
      assert.ok(typeof output === 'object' && output !== null && 'ok' in output && output.ok === true)
      assert.ok('stagedId' in output && typeof output.stagedId === 'string')
    }

    type CreateContent = { type: 'image_url'; image_url: { url: string }; role: 'reference_image' } | { type: 'text'; text: string }
    const createContent: CreateContent[] = [
      ...host.stagedIds.map(url => ({ type: 'image_url' as const, image_url: { url }, role: 'reference_image' as const })),
      { type: 'text' as const, text: prompt },
    ]
    const createRequest = {
      model: 'video-model',
      content: createContent,
      duration: 15,
      resolution: '720p',
      generate_audio: true,
      ratio: '9:16',
      watermark: false,
    }
    const createArgs = {
      request: createRequest,
      confirm: true,
      idempotencyKey: crypto.randomUUID(),
    }
    harness.adapter.script = [
      toolCall('upload', 'im_media_upload', { stagedIds: host.stagedIds }),
      toolCall('prompt', 'im_video_prompt', {}),
      toolCall('create', 'im_video_task_create', createArgs),
      toolCall('wait-1', 'im_wait', { seconds: 1 }),
      toolCall('get-1', 'mcp__yootun-agent__yootun_media_task_get', { id: 'task-1' }),
      toolCall('wait-2', 'im_wait', { seconds: 1 }),
      toolCall('get-2', 'mcp__yootun-agent__yootun_media_task_get', { id: 'task-1' }),
      toolCall('wait-3', 'im_wait', { seconds: 1 }),
      toolCall('get-3', 'mcp__yootun-agent__yootun_media_task_get', { id: 'task-1' }),
      toolCall('send', 'im_send_video_from_url', { url: publicUrl, name: '汽车广告.mp4' }),
      textResponse(`视频已生成：${publicUrl}`),
    ]

    await runUserTurn(harness, '确认生成')
    assert.deepEqual(harness.workflowOrder, [
      'im_media_upload',
      'im_video_prompt',
      'mcp__yootun-agent__yootun_video_task_create',
      'im_video_task_create',
      'im_wait',
      'mcp__yootun-agent__yootun_media_task_get',
      'im_wait',
      'mcp__yootun-agent__yootun_media_task_get',
      'im_wait',
      'mcp__yootun-agent__yootun_media_task_get',
      'im_send_video_from_url',
    ])
    const createCall = host.mcpCalls.find(call => call.name === 'mcp__yootun-agent__yootun_video_task_create')
    assert.ok(createCall !== undefined)
    const args = createCall.args as typeof createArgs & { robotId?: string }
    assert.equal(args.robotId, 'bot-1')
    const promptText = args.request.content.find(item => item.type === 'text')
    assert.ok(promptText?.type === 'text')
    assert.equal(promptText.text, prompt)
    assert.equal(args.request.content.filter(item => item.type === 'image_url').length, 5)
    assert.deepEqual(args.request.duration, 15)
    assert.equal(args.request.resolution, '720p')
    assert.equal(args.request.generate_audio, true)
    assert.equal(args.request.ratio, '9:16')
    assert.equal(args.request.watermark, false)
    assert.match(args.idempotencyKey, /^[0-9a-f-]{36}$/u)
    assert.equal(host.mcpCalls.filter(call => call.name === 'mcp__yootun-agent__yootun_media_task_get').length, 3)
    assert.equal(host.sent.length, 1)
    assert.equal(harness.adapter.script.length, 0, 'scripted model must be exhausted')
    assert.equal(harness.adapter.requests.length, 11)
    assert.equal(lastAssistantText(harness.agent), `视频已生成：${publicUrl}`)
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 验收单 P04：模型重试三态与「固定回复零额外推理」。

/** 会话事件流里 `llm/retry` 与 `llm/retry-started` 的计数（宽松读取，不依赖类型合并）。 */
function retryCountsOf(agent: Parameters<typeof lastAssistantText>[0]): { plans: number; started: number } {
  let plans = 0
  let started = 0
  for (const event of agent.session.snapshotEvents()) {
    if (typeof event !== 'object' || event === null || !('type' in event)) continue
    const record = event as { type: unknown }
    if (record.type === 'llm/retry') plans += 1
    if (record.type === 'llm/retry-started') started += 1
  }
  return { plans, started }
}

/** 可重试策略：仅 SERVER、固定 40ms 退避（jitter 0，确定性）。 */
function serverRetryPolicy(initialDelayMs = 40): ResolvedRetryPolicy {
  return { mode: 'normal', maxRetries: 2, retryableCodes: ['SERVER'], initialDelayMs, maxDelayMs: initialDelayMs * 2, jitterRatio: 0 }
}

test('P04：模型首轮可重试失败后按计划重试成功；llm/retry 计划与 retry-started 各一次', async () => {
  const { harness, cleanup } = await createGenerationFixture(validConfig(), 'generation-retry')
  try {
    await harness.ctx.plugin(LlmRetry)
    harness.adapter.providerRetryPolicy = () => serverRetryPolicy()
    harness.adapter.script = [
      () => { throw new LlmError('simulated server failure', 'SERVER') },
      textResponse('恢复后的回答'),
    ]
    await runUserTurn(harness, '你好')
    assert.equal(harness.adapter.requests.length, 2, `首轮失败 + 重试成功共两次请求：${harness.adapter.requests.length}`)
    assert.equal(harness.adapter.script.length, 0, 'scripted model must be exhausted')
    const counts = retryCountsOf(harness.agent)
    assert.equal(counts.plans, 1, `llm/retry 计划一次：${counts.plans}`)
    assert.equal(counts.started, 1, `llm/retry-started 实际启动一次：${counts.started}`)
    assert.equal(lastAssistantText(harness.agent), '恢复后的回答')
  } finally {
    await cleanup()
  }
})

test('P04：退避计划在取消后不启动；取消样本不把计划算成已发生', async () => {
  const { harness, cleanup } = await createGenerationFixture(validConfig(), 'generation-cancel-retry')
  try {
    await harness.ctx.plugin(LlmRetry)
    harness.adapter.providerRetryPolicy = () => serverRetryPolicy(3000)
    harness.adapter.script = [
      () => { throw new LlmError('simulated server failure', 'SERVER') },
      textResponse('取消后不应到达'),
    ]
    const idle = waitForIdle(harness.ctx, harness.agent)
    harness.agent.followup(createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }))
    // 等待退避计划出现在会话事件流，再在退避窗内取消。
    for (let waited = 0; retryCountsOf(harness.agent).plans === 0 && waited < 2000; waited += 20) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.ok(retryCountsOf(harness.agent).plans >= 1, '退避计划应已登记')
    harness.agent.cancel({ kind: 'user' })
    await idle
    const counts = retryCountsOf(harness.agent)
    assert.equal(counts.started, 0, `取消后 retry-started 不应出现：${counts.started}`)
    assert.equal(harness.adapter.requests.length, 1, `取消后不发起第二次请求：${harness.adapter.requests.length}`)
  } finally {
    await cleanup()
  }
})

test('P04：direct 固定回复一轮收尾，无第二轮请求、无重试计划（额外推理陷阱不触发）', async () => {
  const { host, harness, cleanup } = await createGenerationFixture(validConfig(), 'generation-direct-guide')
  try {
    await harness.ctx.plugin(LlmRetry)
    harness.adapter.providerRetryPolicy = () => serverRetryPolicy()
    harness.adapter.script = [
      toolCall('guide', 'im_video_reply', { action: 'guide', reply: 'direct' }),
    ]
    await runUserTurn(harness, '怎么发图')
    assert.equal(harness.adapter.script.length, 0, 'scripted model must be exhausted')
    assert.equal(harness.adapter.requests.length, 1, `固定回复只消耗一次请求：${harness.adapter.requests.length}`)
    assert.equal(host.sent.length, 1, `指引由宿主发出：${host.sent.length}`)
    const counts = retryCountsOf(harness.agent)
    assert.equal(counts.plans, 0, `固定回复不产生重试计划：${counts.plans}`)
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 能力保留（验收单 P05 的离线等价物）：continue 复合问答与判图轮识图。

test('continue 复合问题得到完整回答：工具事实进入第二轮请求，模型补答其余问题', async () => {
  const { harness, cleanup } = await createGenerationFixture(validConfig(), 'generation-continue')
  try {
    harness.adapter.script = [
      toolCall('current', 'im_video_reply', { action: 'current', reply: 'continue' }),
      textResponse('还差 4 个角度的照片；车尾请正对拍摄、车牌完整。'),
    ]
    await runUserTurn(harness, '还差什么？顺便说说车尾怎么拍')
    assert.equal(harness.adapter.requests.length, 2, `工具调用与回答共两轮：${harness.adapter.requests.length}`)
    const replyResult = latestToolResultOf(harness.adapter.requests[1] as GenerateOptions, 'im_video_reply') as { ok?: unknown; outcome?: unknown; sent?: unknown[]; note?: unknown }
    assert.equal(replyResult.ok, true)
    // continue 下的查询只回传事实：缺口清单文本作为 note 交给模型，宿主不重复发送。
    assert.equal(replyResult.outcome, 'none')
    assert.deepEqual(replyResult.sent, [])
    assert.match(String(replyResult.note), /目前的整理进度/u)
    assert.equal(lastAssistantText(harness.agent), '还差 4 个角度的照片；车尾请正对拍摄、车牌完整。')
  } finally {
    await cleanup()
  }
})

test('判图轮保留识图能力：真实图片进入模型请求，缺省 reply 只回传事实不发送', async () => {
  const { host, harness, cleanup } = await createGenerationFixture(validConfig(), 'generation-judge')
  try {
    harness.adapter.script = [
      toolCalls([
        {
          id: 'judge',
          name: 'im_media_stage_batch',
          args: {
            items: [{ id: '1.1', angle: 'front' }],
            unassigned: [{ id: '2.1', looksLike: '发动机舱' }],
          },
        },
      ]),
      textResponse('已经看完这两张图，其余角度请继续补发。'),
    ]
    await collectImagesAndAwaitJudgement(harness, [imageMessage(1), imageMessage(2)])
    assert.equal(harness.adapter.requests.length, 2, `判图轮与回答共两轮请求：${harness.adapter.requests.length}`)
    const promptText = JSON.stringify(harness.adapter.requests[0]?.messages ?? [])
    assert.match(promptText, /\[图片 #1\.1\]/u, '第一张图的渲染文本应进入模型请求')
    assert.match(promptText, /\[图片 #2\.1\]/u, '第二张图的渲染文本应进入模型请求')
    assert.equal(harness.adapter.script.length, 0, 'scripted model must be exhausted')
    const stageResult = latestToolResultOf(harness.adapter.requests[1] as GenerateOptions, 'im_media_stage_batch') as { unprocessed?: unknown[]; staged?: Record<string, unknown>; missing?: unknown[] }
    assert.deepEqual(stageResult.unprocessed, [], '归类完成，无未处理图片')
    assert.ok(stageResult.staged !== undefined && 'front' in stageResult.staged, '前视图槽位已归类')
    // 缺省 reply 按 §2.2 视为 continue：宿主不发送；整理事实（staged/missing/
    // unassigned 投影）通过工具结果交回模型，由模型组织回答；识图与语言能力都保留。
    assert.deepEqual(host.sent, [], '缺省 reply 的判图轮不新增发送')
    assert.ok(Array.isArray(stageResult.missing) && stageResult.missing.length > 0, '缺口角度在工具结果中交回模型')
    assert.equal(lastAssistantText(harness.agent), '已经看完这两张图，其余角度请继续补发。')
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 阶段 2：宿主生命周期事件按原会话与原 Agent 精确身份绑定。`agent/disposed`
// 即时撤销本 Agent 会话的未用许可并摘执行面；`im/session/reset` 清旧代次的
// 许可、草稿五槽与展示资格；同 ID 新一代与其他会话都不受牵连。

test('agent/disposed 即时撤销本会话未用许可；迟到的旧 dispose 不误伤同 ID 新一代', async () => {
  const { harness, cleanup } = await createGenerationFixture(validConfig(), 'generation-dispose', { policyConfig: validPolicyRoleConfig() })
  try {
    const { ctx, agent } = harness
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    const sessionId = String(agent.session.id)
    const digest = argsDigestOf({ id: 'task-1' })
    const other = await harness.openAgent?.('generation-dispose-other')
    assert.ok(other !== undefined)
    const otherId = String(other.session.id)
    ops.permits.issue('call-other', INNER_GET_TOOL, otherId, digest)

    ops.permits.issue('call-live', INNER_CREATE_TOOL, sessionId, digest)
    assert.ok(ops.permits.hasLive('call-live', INNER_CREATE_TOOL, sessionId, digest), '前置：许可已签发且未消费')

    ctx.emit('agent/disposed', { agent })
    assert.ok(!ops.permits.hasLive('call-live', INNER_CREATE_TOOL, sessionId, digest), 'dispose 后本会话未用许可即时撤销')
    assert.ok(ops.permits.hasLive('call-other', INNER_GET_TOOL, otherId, digest), '其他会话的许可不受本会话 dispose 影响')

    // 同 ID 新一代经换代登记接替后：登记引用不一致的旧 dispose 零动作，新一代
    // 自身离开注册表时照常收场。
    const replacement = { session: { id: agent.session.id } }
    ops.trackAgent(replacement)
    ops.attachExecutor(sessionId, { execute: async () => ({ isError: false, value: {}, content: [] }) })
    ops.permits.issue('call-next', INNER_CREATE_TOOL, sessionId, digest)
    ops.agentDisposed({ session: { id: sessionId } })
    assert.ok(ops.permits.hasLive('call-next', INNER_CREATE_TOOL, sessionId, digest), '登记引用不一致的旧 dispose 不撤同 ID 新一代的许可')
    ops.agentDisposed(replacement)
    assert.ok(!ops.permits.hasLive('call-next', INNER_CREATE_TOOL, sessionId, digest), '新一代自身 dispose 照常撤销许可')
  } finally {
    await cleanup()
  }
})

test('im/session/reset 清旧代次的许可、草稿五槽与展示资格；其他会话保持不变', async () => {
  const { host, harness, cleanup } = await createGenerationFixture(validConfig(), 'generation-reset', { policyConfig: validPolicyRoleConfig() })
  try {
    const { ctx, agent, adapter } = harness
    const sessionId = String(agent.session.id)
    const ops = ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    const dest = host.sessionChats.get(sessionId)
    assert.ok(dest !== undefined)
    adapter.script = [
      toolCall('judge', 'im_media_stage_batch', {
        items: [
          { id: '1.1', angle: 'scene' },
          { id: '2.1', angle: 'front' },
          { id: '3.1', angle: 'side' },
          { id: '4.1', angle: 'cabin' },
          { id: '5.1', angle: 'rear' },
        ],
        reply: 'direct',
      }),
      textResponse('判图后不应再有模型推理'),
    ]
    await collectImagesAndAwaitJudgement(harness, [1, 2, 3, 4, 5].map(seq => imageMessageFor(dest, seq)), agent)
    const draft = ops.drafts.of(sessionId)
    assert.equal(draft.slots.size, 5, '前置：判图 direct 后五槽齐备')
    assert.ok(draft.shownRevision !== undefined, '前置：汇总两件确认后记展示资格')
    const draftIdBefore = draft.draftId
    const digest = argsDigestOf({})
    ops.permits.issue('call-reset', INNER_CREATE_TOOL, sessionId, digest)
    const other = await harness.openAgent?.('generation-reset-other')
    assert.ok(other !== undefined)
    const otherId = String(other.session.id)
    const otherRecord = host.sessionRecords.get(otherId)
    assert.ok(otherRecord !== undefined)

    // 对照：reset 其他会话的旧记录，本会话的许可与草稿保持原样。
    ctx.emit('im/session/reset', otherRecord, 'fixture')
    assert.ok(ops.permits.hasLive('call-reset', INNER_CREATE_TOOL, sessionId, digest), '其他会话 reset 不影响本会话许可')
    assert.equal(ops.drafts.of(sessionId).draftId, draftIdBefore, '其他会话 reset 不清本会话草稿')

    // 对照后给另一会话签一枚新许可：本会话 reset 不得牵连它。
    ops.permits.issue('call-reset-other', INNER_CREATE_TOOL, otherId, digest)

    // 本会话 reset：撤未用许可、清旧草稿五槽与展示资格；其他会话不受影响。
    const ownRecord = host.sessionRecords.get(sessionId)
    assert.ok(ownRecord !== undefined)
    ctx.emit('im/session/reset', ownRecord, 'fixture')
    assert.ok(!ops.permits.hasLive('call-reset', INNER_CREATE_TOOL, sessionId, digest), 'reset 撤销本会话未用许可')
    assert.ok(ops.permits.hasLive('call-reset-other', INNER_CREATE_TOOL, otherId, digest), '其他会话许可不受本会话 reset 影响')
    const cleared = ops.drafts.of(sessionId)
    assert.notEqual(cleared.draftId, draftIdBefore, 'reset 清空旧草稿，新稿另起身份')
    assert.equal(cleared.slots.size, 0, 'reset 清空五槽')
    assert.equal(cleared.shownRevision, undefined, 'reset 撤销展示资格')
  } finally {
    await cleanup()
  }
})

test('provideResumeFace 可逆注册：可注销、重复注册以最后一次为准、旧 disposer 不清后注册', async () => {
  const { harness, cleanup } = await createGenerationFixture(validConfig(), 'generation-resume-face', { policyConfig: validPolicyRoleConfig() })
  try {
    const ops = harness.ctx.get('yootunWeixinVideoOps')
    assert.ok(ops !== undefined)
    const attaches: string[] = []
    const faceOf = (tag: string) => ({
      attach: (sessionId: string) => { attaches.push(`${tag}:${sessionId}`) },
    })
    const clearFirst = ops.provideResumeFace(faceOf('first'))
    ops.resumeSession('resume-target', harness.agent)
    assert.deepEqual(attaches, ['first:resume-target'], '注册后 resumeSession 调用接线面')
    const clearSecond = ops.provideResumeFace(faceOf('second'))
    ops.resumeSession('resume-target', harness.agent)
    assert.deepEqual(attaches, ['first:resume-target', 'second:resume-target'], '重复注册以最后一次为准')
    clearFirst()
    ops.resumeSession('resume-target', harness.agent)
    assert.deepEqual(attaches, ['first:resume-target', 'second:resume-target', 'second:resume-target'], '先注册的 disposer 不清掉后注册的接线面')
    clearSecond()
    ops.resumeSession('resume-target', harness.agent)
    assert.equal(attaches.length, 3, '注销后 resumeSession 不再调用接线面')
    clearSecond()
    ops.resumeSession('resume-target', harness.agent)
    assert.equal(attaches.length, 3, '重复注销幂等')
  } finally {
    await cleanup()
  }
})

test('判图轮显式 direct：批量归类后宿主发出一件缺口清单并收尾', async () => {
  const { host, harness, cleanup } = await createGenerationFixture(validConfig(), 'generation-judge-direct')
  try {
    harness.adapter.script = [
      toolCalls([
        {
          id: 'judge',
          name: 'im_media_stage_batch',
          args: {
            items: [{ id: '1.1', angle: 'front' }],
            unassigned: [{ id: '2.1', looksLike: '发动机舱' }],
            reply: 'direct',
          },
        },
      ]),
    ]
    await collectImagesAndAwaitJudgement(harness, [imageMessage(1), imageMessage(2)])
    assert.equal(harness.adapter.requests.length, 1, `direct 判图轮一次请求即收尾：${harness.adapter.requests.length}`)
    assert.equal(harness.adapter.script.length, 0, 'scripted model must be exhausted')
    // 缺口清单由宿主（分件账本经假 IM 宿主发送面）发出，不由模型复述。
    const sentText = JSON.stringify(host.sent)
    assert.match(sentText, /目前的整理进度/u, '宿主发出缺口清单')
    assert.match(sentText, /还缺「/u, '清单列出尚缺角度')
  } finally {
    await cleanup()
  }
})
