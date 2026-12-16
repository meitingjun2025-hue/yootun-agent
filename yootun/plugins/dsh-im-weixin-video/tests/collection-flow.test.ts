/**
 * 五步收图多轮会话流：真实 Agent loop 驱动收图、取消、重发、一次多图、确认
 * 前改参与确认生成；工具序列与 stagedId 顺序在假件边界收口。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  createGenerationFixture,
  createToolName,
  getToolName,
  lastAssistantText,
  publicUrl,
  textResponse,
  toolCall,
  toolCalls,
  type GenerationHarness,
} from './support/generation-host.ts'
import { legacyPolicyRoleConfig, validConfig } from './support/config.ts'

function mediaIdAt(step: number): string {
  const mediaId = mediaIds[step]
  assert.ok(mediaId !== undefined)
  return mediaId
}

/** The five catalog labels, indexed by collection step. */
const labels = ['图1 空场景', '图2 前 3/4', '图3 正侧', '图4 座舱', '图5 后 3/4']
/** Collection media ids of the happy path. */
const mediaIds = ['12.1', '12.2', '12.3', '12.4', '12.5']

/** Arguments accepted by the fake video-create tool in scripted model output. */
interface CreateArgs {
  model: string
  content: Array<
    | { type: 'image_url'; image_url: { url: string }; role: 'reference_image' }
    | { type: 'text'; text: string }
  >
  duration: number
  resolution: string
  generate_audio: boolean
  ratio: string
  watermark: boolean
  confirm: true
  idempotencyKey: string
}

/**
 * Build a next-image acknowledgement.
 * @param step - zero-based completed step.
 * @param nextStep - zero-based next step.
 * @returns exact model text.
 */
function ackText(step: number, nextStep: number): string {
  return `已收到${labels[step]}。请发送${labels[nextStep]}。`
}

/**
 * Build the complete summary shown after five images.
 * @param stagedIds - staged IDs in collection order.
 * @returns exact model text.
 */
function summaryText(stagedIds: readonly string[]): string {
  return [
    '已收齐 5 张图片：',
    ...stagedIds.map((stagedId, index) => `· ${labels[index]}：${stagedId}`),
    '参数：720p · 15 秒 · 生成音频 · 9:16 · 无水印。',
    '提示词使用固化的汽车广告 5 阶段模板，不可修改。',
    '提交后约 4–5 分钟出视频，期间请勿重复发送。',
    '生成视频可能产生模型费用。',
    '任务提交后不可取消，请确认后再提交。',
    '回复「确认生成」开始；回复「取消」放弃。',
  ].join('\n')
}

/**
 * Build the default confirmation-time create arguments.
 * @param stagedIds - uploaded IDs.
 * @param prompt - exact configured prompt.
 * @param overrides - parameter overrides requested before confirmation.
 * @returns scripted create arguments.
 */
function createArgs(stagedIds: readonly string[], prompt: string, overrides: Partial<Omit<CreateArgs, 'content' | 'confirm' | 'idempotencyKey'>> = {}): CreateArgs {
  return {
    model: 'video-model',
    content: [
      ...stagedIds.map(url => ({ type: 'image_url' as const, image_url: { url }, role: 'reference_image' as const })),
      { type: 'text' as const, text: prompt },
    ],
    duration: 15,
    resolution: '720p',
    generate_audio: true,
    ratio: '9:16',
    watermark: false,
    confirm: true,
    idempotencyKey: crypto.randomUUID(),
    ...overrides,
  }
}

/**
 * Append the first collection-round model responses: spec, stage and text.
 * @param harness - mounted harness.
 * @param mediaId - media id in the user's image label.
 * @param text - assistant text after staging.
 * @returns nothing.
 */
function appendFirstRound(harness: GenerationHarness, mediaId: string, text: string): void {
  harness.adapter.script.push(
    toolCall('spec', 'im_workflow_spec', {}),
    toolCall(`stage-${mediaId}`, 'im_media_stage', { id: mediaId }),
    textResponse(text),
  )
}

/**
 * Append one later single-image collection round.
 * @param harness - mounted harness.
 * @param mediaId - media id in the user's image label.
 * @param text - assistant text after staging.
 * @returns nothing.
 */
function appendStageRound(harness: GenerationHarness, mediaId: string, text: string | (() => string)): void {
  harness.adapter.script.push(
    toolCall(`stage-${mediaId}`, 'im_media_stage', { id: mediaId }),
    typeof text === 'function' ? () => textResponse(text()) : textResponse(text),
  )
}

/**
 * Append upload, prompt, create, polling and send responses.
 * @param harness - mounted harness.
 * @param stagedIds - confirmed IDs.
 * @param prompt - exact configured prompt.
 * @param overrides - requested video parameters.
 * @param polls - number of running reads before success.
 * @returns nothing.
 */
function appendGeneration(
  harness: GenerationHarness,
  stagedIds: readonly string[],
  prompt: string,
  overrides: Partial<Omit<CreateArgs, 'content' | 'confirm' | 'idempotencyKey'>> = {},
  polls = 3,
): void {
  const args = createArgs(stagedIds, prompt, overrides)
  const responses: StreamChunk[][] = [
    toolCall('upload', 'im_media_upload', { stagedIds }),
    toolCall('prompt', 'im_video_prompt', {}),
    toolCall('create', createToolName, args),
  ]
  for (let index = 1; index <= polls; index += 1) {
    responses.push(
      toolCall(`wait-${index}`, 'im_wait', { seconds: 1 }),
      toolCall(`get-${index}`, getToolName, { id: 'task-1' }),
    )
  }
  responses.push(
    toolCall('send', 'im_send_video_from_url', { url: publicUrl, name: '汽车广告.mp4' }),
    textResponse(`视频已生成：${publicUrl}`),
  )
  harness.adapter.script.push(...responses)
}

/**
 * Assert the post-send workflow order and final text.
 * @param harness - mounted harness.
 * @param polls - expected fake get calls.
 * @returns nothing.
 */
function assertGeneratedTurn(harness: GenerationHarness, polls: number): void {
  const expected: string[] = ['im_media_upload', 'im_video_prompt', createToolName]
  for (let index = 1; index <= polls; index += 1) expected.push('im_wait', getToolName)
  expected.push('im_send_video_from_url')
  assert.deepEqual(harness.workflowOrder, expected)
  assert.equal(harness.adapter.requests.at(-1)?.tools?.some(tool => tool.name === 'im_video_prompt'), true)
  assert.equal(lastAssistantText(harness.agent), `视频已生成：${publicUrl}`)
}

test('five single-image rounds collect, summarize and one confirmation generates', async () => {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const { host, harness, cleanup } = await createGenerationFixture(config, 'collection-happy', { policyConfig: legacyPolicyRoleConfig() })
  try {
    appendFirstRound(harness, mediaIdAt(0), ackText(0, 1))
    await runRound(harness, '[图片 #12.1]')
    assert.deepEqual(host.toolResults.map(result => result.name), ['im_workflow_spec', 'im_media_stage'])
    assert.deepEqual(harness.workflowOrder, ['im_workflow_spec'])
    assert.equal(host.stagedIds.length, 1)
    assert.match(lastAssistantText(harness.agent) ?? '', /请发送图2/u)

    for (let step = 1; step < 4; step += 1) {
      harness.workflowOrder.length = 0
      appendStageRound(harness, mediaIdAt(step), ackText(step, step + 1))
      await runRound(harness, `[图片 #${mediaIdAt(step)}]`)
      assert.equal(host.toolResults.at(-1)?.name, 'im_media_stage')
      assert.equal(host.stagedIds.length, step + 1)
    }

    harness.workflowOrder.length = 0
    appendStageRound(harness, mediaIdAt(4), () => summaryText(host.stagedIds))
    await runRound(harness, `[图片 #${mediaIdAt(4)}]`)
    assert.equal(host.toolResults.at(-1)?.name, 'im_media_stage')
    assert.equal(host.stagedIds.length, 5)
    const summary = lastAssistantText(harness.agent) ?? ''
    for (const stagedId of host.stagedIds) assert.ok(summary.includes(stagedId), `summary=${summary}; ids=${JSON.stringify(host.stagedIds)}`)
    assert.ok(summary.includes('720p · 15 秒'))
    assert.ok(summary.includes('确认生成'))

    harness.workflowOrder.length = 0
    host.getResult = polls => polls < 3 ? 'running' : `succeeded ${publicUrl}`
    appendGeneration(harness, host.stagedIds, prompt)
    await runRound(harness, '确认生成')
        assertGeneratedTurn(harness, 3)
    const upload = host.toolInputs.find(call => call.name === 'im_media_upload')
    assert.ok(upload !== undefined)
    assert.deepEqual((upload.args as { stagedIds: string[] }).stagedIds, host.stagedIds)
    assert.equal(harness.adapter.script.length, 0)
    assert.equal(harness.adapter.requests.length, 22)
  } finally {
    await cleanup()
  }
})

test('cancel after collection uploads nothing and creates no video task', async () => {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const { host, harness, cleanup } = await createGenerationFixture(config, 'collection-cancel', { policyConfig: legacyPolicyRoleConfig() })
  try {
    appendFirstRound(harness, mediaIdAt(0), ackText(0, 1))
    await runRound(harness, `[图片 #${mediaIdAt(0)}]`)
    for (let step = 1; step < 5; step += 1) {
      appendStageRound(harness, mediaIdAt(step), step === 4 ? summaryText(host.stagedIds) : ackText(step, step + 1))
      await runRound(harness, `[图片 #${mediaIdAt(step)}]`)
    }
    assert.equal(host.stagedIds.length, 5)
    harness.workflowOrder.length = 0
    harness.adapter.script.push(textResponse('已取消，请重新发送图1。'))
    await runRound(harness, '取消')
    assert.deepEqual(harness.workflowOrder, [])
    assert.equal(lastAssistantText(harness.agent), '已取消，请重新发送图1。')
    assert.equal(host.authorizeArgs.length, 0)
    assert.equal(host.mcpCalls.length, 0)
    assert.equal(host.sent.length, 0)
    assert.equal(harness.adapter.script.length, 0)
    assert.equal(harness.adapter.requests.length, 12)
  } finally {
    await cleanup()
  }
})

test('restaging image three replaces its staged id before upload', async () => {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const { host, harness, cleanup } = await createGenerationFixture(config, 'collection-replace', { policyConfig: legacyPolicyRoleConfig() })
  try {
    appendFirstRound(harness, mediaIdAt(0), ackText(0, 1))
    await runRound(harness, `[图片 #${mediaIdAt(0)}]`)
    appendStageRound(harness, mediaIdAt(1), ackText(1, 2))
    await runRound(harness, `[图片 #${mediaIdAt(1)}]`)
    appendStageRound(harness, mediaIdAt(2), ackText(2, 3))
    await runRound(harness, `[图片 #${mediaIdAt(2)}]`)
    assert.equal(host.stagedIds.length, 3)
    const oldImageThree = host.stagedIds[2]
    assert.ok(oldImageThree !== undefined)

    harness.workflowOrder.length = 0
    harness.adapter.script.push(textResponse('请重新发送图3：图3 正侧 腰线、门把手、后视镜、侧裙、轮毂'))
    await runRound(harness, '重发图3')
    assert.deepEqual(harness.workflowOrder, [])

    harness.workflowOrder.length = 0
    appendStageRound(harness, '13.1', ackText(2, 3))
    await runRound(harness, '[图片 #13.1]')
    assert.equal(host.toolResults.at(-1)?.name, 'im_media_stage')
    assert.deepEqual(harness.workflowOrder, [])
    const newImageThree = host.stagedIds.at(-1)
    assert.ok(newImageThree !== undefined)
    assert.notEqual(newImageThree, oldImageThree)

    appendStageRound(harness, mediaIdAt(3), ackText(3, 4))
    await runRound(harness, `[图片 #${mediaIdAt(3)}]`)
    appendStageRound(harness, mediaIdAt(4), summaryText([...host.stagedIds.slice(0, 2), newImageThree, ...host.stagedIds.slice(4)]))
    await runRound(harness, `[图片 #${mediaIdAt(4)}]`)
    const confirmedIds = [host.stagedIds[0], host.stagedIds[1], newImageThree, host.stagedIds[4], host.stagedIds[5]].map(id => id ?? '')
    assert.ok(!confirmedIds.includes(oldImageThree))

    harness.workflowOrder.length = 0
    host.getResult = () => `succeeded ${publicUrl}`
    appendGeneration(harness, confirmedIds, prompt, {}, 1)
    await runRound(harness, '确认生成')
    assertGeneratedTurn(harness, 1)
    const upload = host.toolInputs.find(call => call.name === 'im_media_upload')
    assert.ok(upload !== undefined)
    const uploadedIds = (upload.args as { stagedIds: string[] }).stagedIds
    assert.equal(uploadedIds[2], newImageThree)
    assert.ok(!uploadedIds.includes(oldImageThree))
    assert.equal(harness.adapter.script.length, 0)
  } finally {
    await cleanup()
  }
})

test('five images in one round stage in order and confirm into one generation turn', async () => {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const { host, harness, cleanup } = await createGenerationFixture(config, 'collection-bulk', { policyConfig: legacyPolicyRoleConfig() })
  try {
    harness.adapter.script.push(
      toolCall('spec', 'im_workflow_spec', {}),
      toolCalls(mediaIds.map(mediaId => ({
        id: `stage-${mediaId}`,
        name: 'im_media_stage',
        args: { id: mediaId },
      }))),
      textResponse(summaryText(mediaIds.map((_, index) => `bulk-${String(index + 1).padStart(2, '0')}`))),
    )
    await runRound(harness, mediaIds.map(mediaId => `[图片 #${mediaId}]`).join(' '))
    assert.deepEqual(harness.workflowOrder, ['im_workflow_spec'])
    assert.deepEqual(host.toolResults.filter(result => result.name === 'im_media_stage').map(result => result.name), Array.from({ length: 5 }, () => 'im_media_stage'))
    assert.equal(host.stagedIds.length, 5)
    harness.workflowOrder.length = 0
    host.getResult = () => `succeeded ${publicUrl}`
    appendGeneration(harness, host.stagedIds, prompt, {}, 1)
    await runRound(harness, '确认生成')
    assertGeneratedTurn(harness, 1)
    const upload = host.toolInputs.find(call => call.name === 'im_media_upload')
    assert.ok(upload !== undefined)
    assert.deepEqual((upload.args as { stagedIds: string[] }).stagedIds, host.stagedIds)
    assert.equal(harness.adapter.script.length, 0)
    assert.equal(harness.adapter.requests.length, 10)
  } finally {
    await cleanup()
  }
})

test('changed parameters before confirmation reach create and keep the prompt verbatim', async () => {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const { host, harness, cleanup } = await createGenerationFixture(config, 'collection-change', { policyConfig: legacyPolicyRoleConfig() })
  try {
    appendFirstRound(harness, mediaIdAt(0), ackText(0, 1))
    await runRound(harness, `[图片 #${mediaIdAt(0)}]`)
    for (let step = 1; step < 5; step += 1) {
      appendStageRound(harness, mediaIdAt(step), step === 4 ? summaryText(host.stagedIds) : ackText(step, step + 1))
      await runRound(harness, `[图片 #${mediaIdAt(step)}]`)
    }
    harness.workflowOrder.length = 0
    harness.adapter.script.push(textResponse('已更新参数：480p · 10 秒 · 不生成音频 · 16:9 · 无水印。回复「确认生成」开始。'))
    await runRound(harness, '10 秒 480p 不要声音 16:9')
    assert.deepEqual(harness.workflowOrder, [])
    assert.match(lastAssistantText(harness.agent) ?? '', /480p · 10 秒/u)

    harness.workflowOrder.length = 0
    host.getResult = () => `succeeded ${publicUrl}`
    appendGeneration(harness, host.stagedIds, prompt, {
      duration: 10,
      resolution: '480p',
      generate_audio: false,
      ratio: '16:9',
    }, 1)
    await runRound(harness, '确认生成')
    assertGeneratedTurn(harness, 1)
    const createCall = host.mcpCalls.find(call => call.name === createToolName)
    assert.ok(createCall !== undefined)
    const args = createCall.args as CreateArgs
    assert.deepEqual(args.duration, 10)
    assert.equal(args.resolution, '480p')
    assert.equal(args.generate_audio, false)
    assert.equal(args.ratio, '16:9')
    assert.equal(args.watermark, false)
    assert.equal(args.confirm, true)
    const promptContent = args.content.find(item => item.type === 'text')
    assert.ok(promptContent?.type === 'text')
    assert.equal(promptContent.text, prompt)
    assert.equal(harness.adapter.script.length, 0)
  } finally {
    await cleanup()
  }
})

test('cancel after completed generation is a no-op and reports the task complete', async () => {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const { host, harness, cleanup } = await createGenerationFixture(config, 'cancel-completed', { policyConfig: legacyPolicyRoleConfig() })
  try {
    appendFirstRound(harness, mediaIdAt(0), ackText(0, 1))
    await runRound(harness, `[图片 #${mediaIdAt(0)}]`)
    for (let step = 1; step < 5; step += 1) {
      appendStageRound(harness, mediaIdAt(step), step === 4 ? () => summaryText(host.stagedIds) : ackText(step, step + 1))
      await runRound(harness, `[图片 #${mediaIdAt(step)}]`)
    }
    host.getResult = () => `succeeded ${publicUrl}`
    appendGeneration(harness, host.stagedIds, prompt, {}, 1)
    await runRound(harness, '确认生成')
    const baseline = {
      authorize: host.authorizeArgs.length,
      mcp: host.mcpCalls.length,
      sent: host.sent.length,
      inputs: host.toolInputs.length,
      results: host.toolResults.length,
    }
    harness.workflowOrder.length = 0
    harness.adapter.script.push(textResponse('视频已生成并发送，任务已完成，无需取消。'))
    await runRound(harness, '取消')
    assert.equal(host.toolResults.slice(baseline.results).length, 0)
    assert.deepEqual(harness.workflowOrder, [])
    assert.equal(host.authorizeArgs.length, baseline.authorize)
    assert.equal(host.mcpCalls.length, baseline.mcp)
    assert.equal(host.sent.length, baseline.sent)
    assert.equal(host.toolInputs.length, baseline.inputs)
    assert.equal(lastAssistantText(harness.agent), '视频已生成并发送，任务已完成，无需取消。')
    assert.equal(harness.adapter.script.length, 0)
  } finally {
    await cleanup()
  }
})

test('cancel after a timed-out generation reports the task cannot be cancelled', async () => {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1, maxPolls: 2 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const { host, harness, cleanup } = await createGenerationFixture(config, 'cancel-timeout', { policyConfig: legacyPolicyRoleConfig() })
  try {
    appendFirstRound(harness, mediaIdAt(0), ackText(0, 1))
    await runRound(harness, `[图片 #${mediaIdAt(0)}]`)
    for (let step = 1; step < 5; step += 1) {
      appendStageRound(harness, mediaIdAt(step), step === 4 ? () => summaryText(host.stagedIds) : ackText(step, step + 1))
      await runRound(harness, `[图片 #${mediaIdAt(step)}]`)
    }
    host.getResult = () => 'running still processing'
    harness.adapter.script.push(
      toolCall('upload', 'im_media_upload', { stagedIds: host.stagedIds }),
      toolCall('prompt', 'im_video_prompt', {}),
      toolCall('create', createToolName, createArgs(host.stagedIds, prompt)),
      toolCall('wait-1', 'im_wait', { seconds: 1 }),
      toolCall('get-1', getToolName, { id: 'task-1' }),
      toolCall('wait-2', 'im_wait', { seconds: 1 }),
      toolCall('get-2', getToolName, { id: 'task-1' }),
      textResponse('生成超时，任务已提交且无法取消，可能仍在生成并产生费用；如需重试请回复「重新生成」'),
    )
    await runRound(harness, '确认生成')
    assert.equal(host.mcpCalls.filter(call => call.name === getToolName).length, 2)
    assert.equal(host.sent.length, 0)
    const baseline = {
      authorize: host.authorizeArgs.length,
      mcp: host.mcpCalls.length,
      sent: host.sent.length,
      inputs: host.toolInputs.length,
      results: host.toolResults.length,
    }
    harness.workflowOrder.length = 0
    harness.adapter.script.push(textResponse('任务已提交，无法取消，可能仍在生成并产生费用；如需重试请回复「重新生成」。'))
    await runRound(harness, '取消')
    assert.equal(host.toolResults.slice(baseline.results).length, 0)
    assert.deepEqual(harness.workflowOrder, [])
    assert.equal(host.authorizeArgs.length, baseline.authorize)
    assert.equal(host.mcpCalls.length, baseline.mcp)
    assert.equal(host.sent.length, baseline.sent)
    assert.equal(host.toolInputs.length, baseline.inputs)
    assert.equal(lastAssistantText(harness.agent), '任务已提交，无法取消，可能仍在生成并产生费用；如需重试请回复「重新生成」。')
    assert.equal(harness.adapter.script.length, 0)
  } finally {
    await cleanup()
  }
})

test('regeneration after failure reuses staged ids and creates a new idempotency key', async () => {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const { host, harness, cleanup } = await createGenerationFixture(config, 'regenerate-failed', { policyConfig: legacyPolicyRoleConfig() })
  try {
    appendFirstRound(harness, mediaIdAt(0), ackText(0, 1))
    await runRound(harness, `[图片 #${mediaIdAt(0)}]`)
    for (let step = 1; step < 5; step += 1) {
      appendStageRound(harness, mediaIdAt(step), step === 4 ? () => summaryText(host.stagedIds) : ackText(step, step + 1))
      await runRound(harness, `[图片 #${mediaIdAt(step)}]`)
    }
    host.getResult = () => 'failed Task failed'
    harness.adapter.script.push(
      toolCall('upload-first', 'im_media_upload', { stagedIds: host.stagedIds }),
      toolCall('prompt-first', 'im_video_prompt', {}),
      toolCall('create-first', createToolName, createArgs(host.stagedIds, prompt)),
      toolCall('wait-first', 'im_wait', { seconds: 1 }),
      toolCall('get-first', getToolName, { id: 'task-1' }),
      textResponse('生成失败：TASK_FAILED：Task failed。如需重试请回复「重新生成」'),
    )
    await runRound(harness, '确认生成')
    const firstCreate = host.mcpCalls.find(call => call.name === createToolName)
    assert.ok(firstCreate !== undefined)
    const firstArgs = firstCreate.args as CreateArgs
    assert.equal(host.sent.length, 0)
    assert.equal(host.toolInputs.filter(call => call.name === 'im_media_upload').length, 1)

    harness.workflowOrder.length = 0
    host.getResult = () => `succeeded ${publicUrl}`
    harness.adapter.script.push(
      toolCall('upload-second', 'im_media_upload', { stagedIds: host.stagedIds }),
      toolCall('prompt-second', 'im_video_prompt', {}),
      toolCall('create-second', createToolName, createArgs(host.stagedIds, prompt)),
      toolCall('wait-second', 'im_wait', { seconds: 1 }),
      toolCall('get-second', getToolName, { id: 'task-1' }),
      toolCall('send-second', 'im_send_video_from_url', { url: publicUrl, name: '汽车广告.mp4' }),
      textResponse(`视频已生成：${publicUrl}`),
    )
    await runRound(harness, '重新生成')
    const createCalls = host.mcpCalls.filter(call => call.name === createToolName)
    assert.equal(createCalls.length, 2)
    const secondArgs = createCalls[1]?.args as CreateArgs
    assert.ok(secondArgs !== undefined)
    assert.notEqual(secondArgs.idempotencyKey, firstArgs.idempotencyKey)
    assert.equal(host.toolInputs.filter(call => call.name === 'im_media_upload').length, 2)
    const promptContent = secondArgs.content.find(item => item.type === 'text')
    assert.ok(promptContent?.type === 'text')
    assert.equal(promptContent.text, prompt)
    assert.equal(host.sent.length, 1)
    assert.equal(lastAssistantText(harness.agent), `视频已生成：${publicUrl}`)
    assert.equal(harness.adapter.script.length, 0)
  } finally {
    await cleanup()
  }
})

/**
 * Append one user text and wait for the next idle boundary.
 * @param harness - mounted harness.
 * @param text - user text.
 * @returns nothing.
 */
async function runRound(harness: GenerationHarness, text: string): Promise<void> {
  const { runUserTurn } = await import('./support/generation-host.ts')
  await runUserTurn(harness, text)
}
