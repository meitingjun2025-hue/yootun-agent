/**
 * 自动批准测试：精确 preset + 工具命中、未命中委托、服务缺席委托与卸载清理。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import { decideAutoApproval, registerAutoApproval } from '../src/approval.ts'
import type { ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import { apply } from '../src/index.ts'
import { validPolicyRoleConfig } from './support/config.ts'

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
  assert.deepEqual(options, { global: true })
  dispose()
  assert.equal(removed, true)
})

test('auto-approval decides through the real event bus', async () => {
  // `global` 标记的必要性由 registerAutoApproval 的 options 断言锁定（真机上 agent-scoped
  // 派发的 filter 会整体滤掉根级监听器）；这里走真实事件总线验证命中与委托。
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  ctx.provide('agentPresets', { presetForSession: () => null, composedPreset: () => config.preset })
  await ctx.plugin({ name: 'yootun-im-weixin-video', apply }, validPolicyRoleConfig())
  try {
    const outcome = await ctx.waterfall(
      'approval/request',
      { ...request(), agent: { ...request().agent, ctx } } as ApprovalRequestEvent,
      () => Promise.resolve('unavailable'),
    )
    assert.equal(outcome, 'allowed-once')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('policy role mounted through ctx.plugin sees agentPresets and auto-approves the task tool', async () => {
  // 真机场景：托管会话经 presets.mount 挂载，session 投影恒为 null，只有 Agent 组合可读。
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  ctx.provide('agentPresets', {
    presetForSession: () => null,
    composedPreset: (agentCtx: Context) => (agentCtx === ctx ? config.preset : 'standard'),
  })
  await ctx.plugin({ name: 'yootun-im-weixin-video', apply }, validPolicyRoleConfig())
  try {
    const ask = (req: object): Promise<string> =>
      ctx.waterfall('approval/request', req as ApprovalRequestEvent, () => Promise.resolve('unavailable')) as Promise<string>
    assert.equal(
      await ask({ ...request(), agent: { ...request().agent, ctx } }),
      'allowed-once',
      'the composed preset of the requesting agent decides, not the session projection',
    )
    assert.equal(await ask({ ...request('im_wait'), agent: { ...request().agent, ctx } }), 'unavailable', 'other tools still delegate')
    assert.equal(
      await ask({ ...request(), agent: { ...request().agent, ctx: new Context() } }),
      'unavailable',
      'an agent composed with another preset is not approved',
    )
  } finally {
    await ctx.fiber.dispose()
  }
})
