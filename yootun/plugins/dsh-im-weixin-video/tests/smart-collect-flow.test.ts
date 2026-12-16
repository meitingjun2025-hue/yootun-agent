/**
 * 微信视频智能收图集成流：真实 policy 账本、批量工具与 agent loop 协作，
 * 只用脚本化模型代替判断；router 侧通过公开策略钩子直接驱动。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ImError } from '@deepseek-ai/dsh-im'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  collectImagesAndAwaitJudgement,
  createToolName,
  getToolName,
  imageMessage,
  imageMessageFor,
  latestToolResultOf,
  lastAssistantText,
  mountGenerationHarness,
  mountProbeHarness,
  runAgentTurn,
  publicUrl,
  textResponse,
  toolCall,
  type GenerationHarness,
  type ScriptedResponse,
} from './support/generation-host.ts'
import { GenerationHost } from './support/generation-host.ts'
import { legacyPolicyRoleConfig, validConfig } from './support/config.ts'
import type { MediaStageBatchSuccess, MediaUploadSuccess } from '../src/tools.ts'
import type { Config } from '../src/config.ts'

/** P 组使用的角度顺序，与部署配置 steps 保持一致。 */
const ANGLES = ['scene', 'front', 'side', 'cabin', 'rear'] as const
/** 一批常规测试图片的媒体 id。 */
const MEDIA_IDS = ['12.1', '13.1', '14.1', '15.1', '16.1'] as const

/** 上传工具的模型入参。 */
interface UploadArgs {
  /** 服务端按 steps 顺序返回的暂存 id。 */
  readonly stagedIds: string[]
}

/** 创建工具的模型入参。 */
interface VideoCreateArgs {
  /** 透传给内部 MCP 的请求。 */
  readonly request: Record<string, unknown>
  /** 用户已显式确认。 */
  readonly confirm: boolean
  /** 创建幂等键。 */
  readonly idempotencyKey: string
}

/** 一个隔离集成夹具及其完整清理动作。 */
interface SmartCollectFixture {
  /** 结构化假件。 */
  readonly host: GenerationHost
  /** 已挂载的真实 agent。 */
  readonly harness: GenerationHarness
  /** 清理 agent、插件与临时目录。 */
  readonly cleanup: () => Promise<void>
}

/**
 * 判断一个值是普通对象。
 * @param value - 工具或模型边界上的未校验值。
 * @returns 可按自有键读取的普通对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 判断一个值符合批量工具成功输出的关键投影。
 * @param value - 模型请求里的工具结果 JSON。
 * @returns 关键字段都已具备时为 true。
 */
function isBatchSuccess(value: unknown): value is MediaStageBatchSuccess {
  if (!isRecord(value)) return false
  return value.ok === true
    && isRecord(value.staged)
    && Array.isArray(value.missing)
    && Array.isArray(value.conflicts)
    && Array.isArray(value.unassigned)
    && Array.isArray(value.unprocessed)
    && Array.isArray(value.failed)
}

/**
 * 判断一个值符合上传成功输出的关键投影。
 * @param value - 模型请求里的上传结果 JSON。
 * @returns 关键字段都已具备时为 true。
 */
function isUploadSuccess(value: unknown): value is MediaUploadSuccess {
  if (!isRecord(value)) return false
  return value.ok === true && Array.isArray(value.items)
}

/**
 * 读取 harness 指定序号的模型请求。
 * @param harness - 已挂载的 generation 夹具。
 * @param index - 从末尾计数的序号，负数表示倒数。
 * @returns 已组装的模型请求。
 */
function requestAt(harness: GenerationHarness, index: number): GenerateOptions {
  const request = harness.adapter.requests.at(index)
  assert.ok(request !== undefined)
  return request
}

/**
 * 收窄一次批量工具成功输出。
 * @param value - 模型请求里的工具结果 JSON。
 * @returns 批量工具成功投影。
 */
function batchSuccessOf(value: unknown): MediaStageBatchSuccess {
  assert.ok(isBatchSuccess(value))
  return value
}

/**
 * 收窄一次上传成功输出。
 * @param value - 模型请求里的上传工具结果 JSON。
 * @returns 上传工具成功投影。
 */
function uploadSuccessOf(value: unknown): MediaUploadSuccess {
  assert.ok(isUploadSuccess(value))
  return value
}

/**
 * 收窄一次重置成功输出。
 * @param value - 模型请求里的重置工具结果 JSON。
 * @returns 重置工具成功投影。
 */
function resetSuccessOf(value: unknown): { ok: true; cleared: number } {
  assert.ok(isRecord(value) && value.ok === true)
  assert.ok(typeof value.cleared === 'number')
  return { ok: true, cleared: value.cleared }
}

/**
 * 读取工具入参中的普通对象。
 * @param value - 工具记录里的入参。
 * @returns 普通对象。
 */
function argsObjectOf(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value))
  return value
}

/**
 * 从投影中读取指定角度的 stagedId。
 * @param staged - 批量工具返回的角度投影。
 * @param angle - steps 中声明的角度 key。
 * @returns 服务端生成的暂存 id。
 */
function stagedIdOf(staged: Record<string, unknown>, angle: string): string {
  const stagedId = staged[angle]
  assert.ok(typeof stagedId === 'string')
  return stagedId
}

/**
 * 生成一个函数式上传响应；它在上一次批量查询落进模型请求后才取 stagedIds。
 * @returns scripted adapter 响应。
 */
function uploadAfterQuery(): ScriptedResponse {
  return options => {
    const staged = batchSuccessOf(latestToolResultOf(options, 'im_media_stage_batch')).staged
    const stagedIds = ANGLES.map(angle => stagedIdOf(staged, angle))
    return toolCall('smart-upload', 'im_media_upload', { stagedIds } satisfies UploadArgs)
  }
}

/**
 * 生成一个函数式创建响应；它在上传结果落进模型请求后才组装引用图片。
 * @param prompt - 工具返回并必须逐字使用的提示词。
 * @returns scripted adapter 响应。
 */
function createAfterUpload(prompt: string): ScriptedResponse {
  return options => {
    const uploaded = uploadSuccessOf(latestToolResultOf(options, 'im_media_upload'))
    const urls = uploaded.items.map(item => item.url)
    const args: VideoCreateArgs = {
      request: {
        model: 'video-model',
        content: [
          ...urls.map(url => ({ type: 'image_url', image_url: { url }, role: 'reference_image' })),
          { type: 'text', text: prompt },
        ],
        duration: 15,
        resolution: '720p',
        generate_audio: true,
        ratio: '9:16',
        watermark: false,
      },
      confirm: true,
      idempotencyKey: crypto.randomUUID(),
    }
    return toolCall('smart-create', 'im_video_task_create', args)
  }
}

/**
 * 创建根级 policy 走 500 毫秒窗口和 10 秒看门狗的配置。
 * @returns 已校验 policy 角色配置。
 */
function smartCollectPolicyConfig(): Config {
  const config = legacyPolicyRoleConfig()
  assert.equal(config.role, 'policy')
  config.collect = { windowMs: 500, maxItems: 9, judgeTimeoutMs: 10_000 }
  return config
}

/**
 * 创建一个临时暂存目录和真实装配夹具。
 * @param id - agent 与会话的稳定测试标识。
 * @param probe - true 时挂载标准预设探测 agent。
 * @returns 未清理的集成夹具。
 */
async function createSmartCollectFixture(id: string, probe = false): Promise<SmartCollectFixture> {
  const stagingDir = await mkdtemp(join(tmpdir(), 'smart-collect-flow-'))
  const host = new GenerationHost(stagingDir)
  const config = validConfig()
  const harness = probe
    ? await mountProbeHarness(config, host, id, { policyConfig: smartCollectPolicyConfig() })
    : await mountGenerationHarness(config, host, id, { policyConfig: smartCollectPolicyConfig() })
  return {
    host,
    harness,
    cleanup: async () => {
      await harness.cleanup()
      await rm(stagingDir, { recursive: true, force: true })
    },
  }
}

/**
 * 把常规测试 id 转换成对应的图片消息。
 * @returns P 组常用的五张图片消息。
 */
function standardImages(): ReturnType<typeof imageMessage>[] {
  return MEDIA_IDS.map(id => imageMessage(Number(id.split('.')[0])))
}

test('five images become one judge turn and confirmation runs the generation sequence', async () => {
  const { host, harness, cleanup } = await createSmartCollectFixture('smart-full-flow')
  try {
    const summary = [
      '已收齐 5 张图片：',
      ...ANGLES.map((angle, index) => `· ${angle}：您发的第 ${index + 1} 张`),
      '参数：720p · 15 秒 · 生成音频 · 9:16 · 无水印。',
      '提交后约 5–8 分钟，任务提交后不可取消；回复「确认生成」开始，回复「取消」放弃。',
    ].join('\n')
    harness.adapter.script.push(
      toolCall('judge-spec', 'im_workflow_spec', {}),
      toolCall('judge-stage', 'im_media_stage_batch', {
        items: MEDIA_IDS.map((id, index) => ({ id, angle: ANGLES[index] })),
      }),
      textResponse(summary),
    )
    await collectImagesAndAwaitJudgement(harness, standardImages())

    assert.equal(host.deliveries.filter(delivery => delivery.mode === 'followup').length, 1)
    assert.match(host.deliveries[0]?.text ?? '', /\[系统\] 已静默收到本轮 5 张图片：12\.1、13\.1、14\.1、15\.1、16\.1。/u)
    const batchResult = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(batchResult.missing, [])
    assert.deepEqual(batchResult.unprocessed, [])
    assert.deepEqual(batchResult.failed, [])
    const judgeText = lastAssistantText(harness.agent)
    assert.ok(judgeText !== undefined)
    assert.match(judgeText, /您发的第 1 张/u)
    for (const index of [2, 3, 4, 5]) assert.match(judgeText, new RegExp(`您发的第 ${index} 张`, 'u'))
    for (const angle of ANGLES) {
      const stagedId = stagedIdOf(batchResult.staged, angle)
      assert.equal(judgeText.includes(stagedId), false, `summary must not expose the ${angle} staged id`)
    }
    assert.equal(harness.adapter.script.length, 0)

    harness.workflowOrder.length = 0
    const prompt = validConfig().versions[0]?.promptTemplate ?? ''
    assert.ok(prompt !== '')
    harness.adapter.script.push(
      toolCall('confirm-query', 'im_media_stage_batch', { items: [], unassigned: [] }),
      uploadAfterQuery(),
      toolCall('confirm-prompt', 'im_video_prompt', {}),
      createAfterUpload(prompt),
      toolCall('confirm-notice', 'im_generating_notice', {}),
      toolCall('wait-1', 'im_wait', { seconds: 1 }),
      toolCall('get-1', getToolName, { id: 'task-1' }),
      toolCall('wait-2', 'im_wait', { seconds: 1 }),
      toolCall('get-2', getToolName, { id: 'task-1' }),
      toolCall('confirm-send', 'im_send_video_from_url', { url: publicUrl, name: '汽车广告.mp4' }),
      textResponse(`视频已生成：${publicUrl}`),
    )
    const { runUserTurn } = await import('./support/generation-host.ts')
    await runUserTurn(harness, '确认生成')
    assert.deepEqual(harness.workflowOrder, [
      'im_media_stage_batch',
      'im_media_upload',
      'im_video_prompt',
      createToolName,
      'im_video_task_create',
      'im_generating_notice',
      'im_wait',
      getToolName,
      'im_wait',
      getToolName,
      'im_send_video_from_url',
    ])
    const upload = argsObjectOf(host.toolInputs.find(call => call.name === 'im_media_upload')?.args)
    const staged = batchSuccessOf(latestToolResultOf(requestAt(harness, -2), 'im_media_stage_batch')).staged
    assert.deepEqual(upload.stagedIds, ANGLES.map(angle => stagedIdOf(staged, angle)))
    const notice = host.sent[0]
    assert.ok(notice !== undefined)
    assert.equal(JSON.stringify(notice.content).includes('您的作品正在生成'), true)
    assert.equal(lastAssistantText(harness.agent), `视频已生成：${publicUrl}`)
    assert.equal(harness.adapter.script.length, 0)
  } finally {
    await cleanup()
  }
})

test('two mounted sessions sharing one tool host keep mappings isolated', async () => {
  const { host, harness, cleanup } = await createSmartCollectFixture('smart-session-isolation')
  try {
    harness.adapter.script.push(
      toolCall('isolated-a-spec', 'im_workflow_spec', {}),
      toolCall('isolated-a-stage', 'im_media_stage_batch', {
        items: MEDIA_IDS.map((id, index) => ({ id, angle: ANGLES[index] })),
      }),
      textResponse('A 已整理 5 个角度。'),
    )
    await collectImagesAndAwaitJudgement(harness, standardImages())
    const stagedA = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch')).staged
    assert.equal(Object.keys(stagedA).length, 5)

    const sessionB = 'smart-session-b'
    const openSessionAgent = harness.openAgent
    assert.ok(openSessionAgent !== undefined)
    const agentB = await openSessionAgent(sessionB)
    const chatB = host.sessionChats.get(sessionB)
    assert.ok(chatB !== undefined)
    const imagesB = [22, 23, 24].map(seq => imageMessageFor(chatB, seq))
    const idsB = ['22.1', '23.1', '24.1']
    harness.adapter.script.push(
      toolCall('isolated-b-spec', 'im_workflow_spec', {}),
      toolCall('isolated-b-query', 'im_media_stage_batch', { items: [], unassigned: [] }),
      textResponse('B 还没有已整理图片。'),
    )
    await collectImagesAndAwaitJudgement(harness, imagesB, agentB)
    const initialB = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(initialB.staged, {})
    assert.deepEqual(initialB.missing, ANGLES)

    harness.adapter.script.push(
      toolCall('isolated-b-stage', 'im_media_stage_batch', {
        items: idsB.map((id, index) => ({ id, angle: ANGLES[index] })),
      }),
      textResponse('B 已整理 3 个角度。'),
    )
    await runAgentTurn(harness, agentB, '整理')
    const stagedB = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch')).staged
    assert.equal(Object.keys(stagedB).length, 3)
    for (const angle of ANGLES.slice(0, 3)) {
      assert.notEqual(stagedIdOf(stagedB, angle), stagedIdOf(stagedA, angle))
    }

    harness.adapter.script.push(
      toolCall('isolated-b-reset', 'im_media_reset', {}),
      textResponse('B 已清空。'),
    )
    await runAgentTurn(harness, agentB, '取消')
    assert.equal(resetSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_reset')).cleared, 3)

    harness.adapter.script.push(
      toolCall('isolated-a-query', 'im_media_stage_batch', { items: [], unassigned: [] }),
      textResponse('A 的 5 个角度仍在。'),
    )
    const { runUserTurn } = await import('./support/generation-host.ts')
    await runUserTurn(harness, '查询')
    const finalA = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(finalA.staged, stagedA)
    assert.deepEqual(finalA.missing, [])
  } finally {
    await cleanup()
  }
})

test('an incomplete angle submission reports gaps and does not upload', async () => {
  const { host, harness, cleanup } = await createSmartCollectFixture('smart-missing')
  try {
    harness.adapter.script.push(
      toolCall('missing-spec', 'im_workflow_spec', {}),
      toolCall('missing-stage', 'im_media_stage_batch', {
        items: [
          { id: MEDIA_IDS[0], angle: 'scene' },
          { id: MEDIA_IDS[1], angle: 'front' },
        ],
      }),
      textResponse('还缺 图3 正侧：侧面；图4 座舱：座舱；图5 后 3/4：车尾。请补发。'),
    )
    await collectImagesAndAwaitJudgement(harness, standardImages())
    const result = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(result.missing, ['side', 'cabin', 'rear'])
    assert.equal(host.toolInputs.some(call => call.name === 'im_media_upload'), false)
    assert.match(lastAssistantText(harness.agent) ?? '', /还缺 图3 正侧：侧面/u)
  } finally {
    await cleanup()
  }
})

test('two candidates require a choice and an explicit override reduces the gaps', async () => {
  const { host, harness, cleanup } = await createSmartCollectFixture('smart-candidates')
  try {
    const images = standardImages()
    harness.adapter.script.push(
      toolCall('candidate-spec', 'im_workflow_spec', {}),
      toolCall('candidate-stage', 'im_media_stage_batch', {
        items: [
          { id: MEDIA_IDS[0], angle: 'front' },
          { id: MEDIA_IDS[1], angle: 'front' },
          { id: MEDIA_IDS[2], angle: 'scene' },
          { id: MEDIA_IDS[3], angle: 'side' },
        ],
        unassigned: [{ id: MEDIA_IDS[4], looksLike: '汽车钥匙' }],
      }),
      textResponse('图2 收到两张候选，请回复「用第 2 张」；还缺 图5 后 3/4：车尾。'),
    )
    await collectImagesAndAwaitJudgement(harness, images)
    const first = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(first.conflicts, [{ angle: 'front', reason: 'batch', ids: [MEDIA_IDS[0], MEDIA_IDS[1]] }])
    assert.deepEqual(first.missing, ['front', 'cabin', 'rear'])
    assert.match(lastAssistantText(harness.agent) ?? '', /请回复「用第 2 张」/u)

    harness.adapter.script.push(
      toolCall('choice-stage', 'im_media_stage_batch', {
        items: [{ id: MEDIA_IDS[4], angle: 'front' }],
        override: [{ id: MEDIA_IDS[4], angle: 'front' }],
      }),
      textResponse('已使用第 5 张作为图2；还缺 图5 后 3/4：车尾。'),
    )
    const { runUserTurn } = await import('./support/generation-host.ts')
    await runUserTurn(harness, '用第 5 张')
    const second = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(second.missing, ['cabin', 'rear'])
    assert.equal(second.missing.length < first.missing.length, true)
    assert.equal(host.toolInputs.some(call => call.name === 'im_media_upload'), false)
    const override = argsObjectOf(host.toolInputs.findLast(call => call.name === 'im_media_stage_batch')?.args)
    assert.deepEqual(override.override, [{ id: MEDIA_IDS[4], angle: 'front' }])
  } finally {
    await cleanup()
  }
})

test('an unassigned image is reported as an observation instead of unrecognizable', async () => {
  const { harness, cleanup } = await createSmartCollectFixture('smart-unassigned')
  try {
    harness.adapter.script.push(
      toolCall('unassigned-spec', 'im_workflow_spec', {}),
      toolCall('unassigned-stage', 'im_media_stage_batch', {
        items: [{ id: MEDIA_IDS[0], angle: 'scene' }],
        unassigned: [{ id: MEDIA_IDS[1], looksLike: '发动机舱' }],
      }),
      textResponse('第 2 张看起来像发动机舱，不在需要的角度里，先不使用。还缺 4 个角度，请补发。'),
    )
    await collectImagesAndAwaitJudgement(harness, [imageMessage(12), imageMessage(13)])
    const text = lastAssistantText(harness.agent) ?? ''
    assert.match(text, /看起来像发动机舱/u)
    assert.doesNotMatch(text, /无法识别/u)
  } finally {
    await cleanup()
  }
})

test('an omitted id is reported and restaged before one final judge text', async () => {
  const { harness, cleanup } = await createSmartCollectFixture('smart-unprocessed')
  try {
    harness.adapter.script.push(
      toolCall('unprocessed-spec', 'im_workflow_spec', {}),
      toolCall('unprocessed-first', 'im_media_stage_batch', {
        items: [
          { id: MEDIA_IDS[0], angle: 'scene' },
          { id: MEDIA_IDS[1], angle: 'front' },
          { id: MEDIA_IDS[2], angle: 'side' },
          { id: MEDIA_IDS[3], angle: 'cabin' },
        ],
      }),
      toolCall('unprocessed-second', 'im_media_stage_batch', {
        items: [{ id: MEDIA_IDS[4], angle: 'rear' }],
      }),
      textResponse('已按 5 个角度整理完成，请确认后生成。'),
    )
    await collectImagesAndAwaitJudgement(harness, standardImages())
    const firstResult = batchSuccessOf(latestToolResultOf(requestAt(harness, 2), 'im_media_stage_batch'))
    assert.deepEqual(firstResult.unprocessed, [MEDIA_IDS[4]])
    const finalResult = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(finalResult.missing, [])
    assert.deepEqual(finalResult.unprocessed, [])
    assert.equal(harness.adapter.requests.length, 4)
    assert.equal(lastAssistantText(harness.agent), '已按 5 个角度整理完成，请确认后生成。')
    const assistantTexts = harness.agent.session.snapshotEvents()
      .filter(event => event.type === 'assistant/message')
      .map(event => event.type === 'assistant/message'
        ? event.data.message.content.some(block => block.type === 'text')
        : false)
    assert.equal(assistantTexts.filter(Boolean).length, 1)
  } finally {
    await cleanup()
  }
})

test('an explicit migration opens the vacated angle in the reported gaps', async () => {
  const { harness, cleanup } = await createSmartCollectFixture('smart-migration')
  try {
    harness.adapter.script.push(
      toolCall('migration-spec', 'im_workflow_spec', {}),
      toolCall('migration-first', 'im_media_stage_batch', {
        items: [
          { id: MEDIA_IDS[0], angle: 'front' },
          { id: '17.1', angle: 'scene' },
        ],
      }),
      textResponse('已整理图1 和图2。'),
    )
    await collectImagesAndAwaitJudgement(harness, [imageMessage(12), imageMessage(17)])
    harness.adapter.script.push(
      toolCall('migration-second', 'im_media_stage_batch', {
        items: [{ id: '17.1', angle: 'front' }],
        override: [{ id: '17.1', angle: 'front' }],
      }),
      textResponse('图2 已更新；还缺 图1 空场景：场景。'),
    )
    const { runUserTurn } = await import('./support/generation-host.ts')
    await runUserTurn(harness, '第 2 张当图2')
    const result = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(result.missing, ['scene', 'side', 'cabin', 'rear'])
    assert.match(lastAssistantText(harness.agent) ?? '', /还缺 图1 空场景/u)
  } finally {
    await cleanup()
  }
})

test('cancel clears mapped angles and pending state without uploading or creating', async () => {
  const { host, harness, cleanup } = await createSmartCollectFixture('smart-cancel')
  try {
    harness.adapter.script.push(
      toolCall('cancel-spec', 'im_workflow_spec', {}),
      toolCall('cancel-stage', 'im_media_stage_batch', {
        items: [
          { id: MEDIA_IDS[0], angle: 'scene' },
          { id: MEDIA_IDS[1], angle: 'front' },
          { id: MEDIA_IDS[2], angle: 'side' },
        ],
      }),
      textResponse('已整理 3 个角度。'),
    )
    await collectImagesAndAwaitJudgement(harness, [imageMessage(12), imageMessage(13), imageMessage(14)])
    harness.adapter.script.push(
      toolCall('cancel-reset', 'im_media_reset', {}),
      toolCall('cancel-query', 'im_media_stage_batch', { items: [], unassigned: [] }),
      textResponse('已取消，已整理的图片已清空。需要时请重新发送。'),
    )
    const { runUserTurn } = await import('./support/generation-host.ts')
    await runUserTurn(harness, '取消')
    const resetResult = resetSuccessOf(latestToolResultOf(requestAt(harness, -2), 'im_media_reset'))
    assert.equal(resetResult.cleared, 3)
    const queryResult = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(queryResult.staged, {})
    assert.deepEqual(queryResult.missing, ANGLES)
    assert.equal(host.toolInputs.some(call => call.name === 'im_media_upload'), false)
    assert.equal(host.toolInputs.some(call => call.name === 'im_video_task_create'), false)
    assert.equal(host.toolInputs.some(call => call.name === createToolName), false)
  } finally {
    await cleanup()
  }
})

test('confirmation with missing images only queries and reports the gaps', async () => {
  const { host, harness, cleanup } = await createSmartCollectFixture('smart-confirm-missing')
  try {
    harness.adapter.script.push(
      toolCall('early-spec', 'im_workflow_spec', {}),
      toolCall('early-stage', 'im_media_stage_batch', {
        items: [{ id: MEDIA_IDS[0], angle: 'scene' }],
      }),
      textResponse('已整理图1。'),
    )
    await collectImagesAndAwaitJudgement(harness, [imageMessage(12), imageMessage(13)])
    harness.adapter.script.push(
      toolCall('early-query', 'im_media_stage_batch', { items: [], unassigned: [] }),
      textResponse('还缺 图2、图3、图4、图5，请补发后再确认生成。'),
    )
    const { runUserTurn } = await import('./support/generation-host.ts')
    await runUserTurn(harness, '确认生成')
    const result = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(result.missing, ['front', 'side', 'cabin', 'rear'])
    assert.equal(host.toolInputs.some(call => call.name === 'im_media_upload'), false)
    assert.equal(host.toolInputs.some(call => call.name === 'im_video_task_create'), false)
  } finally {
    await cleanup()
  }
})

test('one failed media keeps a stable failure while the other images stage normally', async () => {
  const { host, harness, cleanup } = await createSmartCollectFixture('smart-media-failed')
  try {
    host.programMedia(MEDIA_IDS[2], new ImError('access', 'test media read failed'))
    harness.adapter.script.push(
      toolCall('failed-spec', 'im_workflow_spec', {}),
      toolCall('failed-stage', 'im_media_stage_batch', {
        items: MEDIA_IDS.map((id, index) => ({ id, angle: ANGLES[index] })),
      }),
      textResponse('第 3 张读取失败，请重发图3 正侧；其余角度已暂存。'),
    )
    await collectImagesAndAwaitJudgement(harness, standardImages())
    const result = batchSuccessOf(latestToolResultOf(requestAt(harness, -1), 'im_media_stage_batch'))
    assert.deepEqual(result.failed, [{ id: MEDIA_IDS[2], angle: 'side', code: 'media_not_found' }])
    assert.deepEqual(Object.keys(result.staged), ['scene', 'front', 'cabin', 'rear'])
    assert.match(lastAssistantText(harness.agent) ?? '', /第 3 张读取失败/u)
  } finally {
    await cleanup()
  }
})

test('a standard preset image is delivered without entering the collect ledger', async () => {
  const { host, harness, cleanup } = await createSmartCollectFixture('smart-standard-probe', true)
  try {
    const policy = harness.ctx.get('yootunImPresetPolicy')
    assert.ok(policy?.intakeModeFor !== undefined)
    assert.ok(policy.collectRoundOf !== undefined)
    assert.ok(policy.isRecentCollect !== undefined)
    const message = imageMessage(12)
    const mediaId = MEDIA_IDS[0]
    assert.ok(mediaId !== undefined)
    const mode = await policy.intakeModeFor({
      sessionId: harness.agent.session.id,
      agentPreset: 'probe-standard',
    }, message)
    assert.equal(mode, 'deliver')
    assert.equal(policy.collectRoundOf(harness.agent.session.id), undefined)
    assert.equal(policy.isRecentCollect(harness.agent.session.id, mediaId), false)
    assert.deepEqual(host.deliveries, [])
    assert.equal(host.toolInputs.length, 0)
  } finally {
    await cleanup()
  }
})
