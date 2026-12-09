/**
 * 确认后单轮 generation turn：真实 Agent loop、真实工具管线、真实审批服务与
 * 结构化假 IM/Workbench/下载依赖共同驱动 upload → create → poll → send。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { runUserTurn } from './support/generation-host.ts'
import {
  createGenerationFixture,
  lastAssistantText,
  publicUrl,
  textResponse,
  toolCall,
} from './support/generation-host.ts'
import { validConfig } from './support/config.ts'

test('one confirmed generation turn uploads, creates, polls and sends the file', async () => {
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const { host, harness, cleanup } = await createGenerationFixture(config)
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
