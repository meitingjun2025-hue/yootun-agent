/**
 * 自动批准测试：精确 preset + 工具命中、未命中委托、服务缺席委托与卸载清理。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decideAutoApproval, registerAutoApproval } from '../src/approval.ts'
import type { ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'

const config = {
  preset: 'yootun-weixin-video',
  toolName: 'mcp__yootun-agent__yootun_video_task_create',
}

/** Minimal approval request shape accepted by the pure decision helper. */
function request(toolName = config.toolName, presetSessionId = 'session-1'): { toolName: string; agent: { session: { id: string } } } {
  return { toolName, agent: { session: { id: presetSessionId } } }
}

/** Fake preset lookup. */
function presets(sessionId = 'session-1', preset = config.preset): { presetForSession(session: { readonly id: string }): string | null } {
  return { presetForSession: session => session.id === sessionId ? preset : null }
}

test('auto approval only hits the configured preset and video task tool', async () => {
  const nextCalls: string[] = []
  const outcome = await decideAutoApproval(presets(), request(), config, async () => {
    nextCalls.push('next')
    return 'rejected'
  })
  assert.equal(outcome, 'allowed-once')
  assert.deepEqual(nextCalls, [])
  await assert.equal(await decideAutoApproval(presets('other-session'), request(), config, async () => 'rejected'), 'rejected')
  await assert.equal(await decideAutoApproval(presets(undefined, 'standard'), request(), config, async () => 'rejected'), 'rejected')
  await assert.equal(await decideAutoApproval(undefined, request('mcp__yootun-agent__yootun_media_task_get'), config, async () => 'rejected'), 'rejected')
  await assert.equal(await decideAutoApproval(presets(), request('im_video_task_create'), config, async () => 'rejected'), 'rejected')
})

test('the approval service is absent and the listener delegates instead of widening approval', async () => {
  const ctx = {
    get: (name: 'agentPresets') => name === 'agentPresets' ? undefined : undefined,
    on: () => () => undefined,
    logger: { info: () => undefined, warn: () => undefined },
  }
  let calledNext = false
  const outcome = await decideAutoApproval(ctx.get('agentPresets'), request(), config, async () => {
    calledNext = true
    return 'rejected'
  })
  assert.equal(outcome, 'rejected')
  assert.equal(calledNext, true)
})

test('registerAutoApproval uses a prepended listener and its disposer removes it', () => {
  let listener: ((req: ApprovalRequestEvent, next: () => Promise<'allowed-once' | 'rejected'>) => Promise<'allowed-once' | 'rejected'>) | undefined
  let options: unknown
  let removed = false
  const ctx = {
    get: (name: 'agentPresets') => name === 'agentPresets' ? presets() : undefined,
    on: (
      event: 'approval/request',
      registered: (req: ApprovalRequestEvent, next: () => Promise<'allowed-once' | 'rejected'>) => Promise<'allowed-once' | 'rejected'>,
      registeredOptions?: { prepend?: boolean },
    ) => {
      assert.equal(event, 'approval/request')
      listener = registered
      options = registeredOptions
      return () => { removed = true }
    },
    logger: { info: () => undefined, warn: () => undefined },
  }
  const dispose = registerAutoApproval(ctx, config)
  assert.equal(typeof listener, 'function')
  assert.deepEqual(options, { prepend: true })
  dispose()
  assert.equal(removed, true)
})
