/**
 * 展示名用例（node --test）：审批卡上的工具中文名（`toolLabelOf`）与操作人姓名
 * （`operatorNameOf`）的取法与回退——描述首句按全角 / 半角括号、冒号、句号与
 * 换行截取；无描述或首句超长回退去服务器前缀的短名；注册表缺席或抛错同样回
 * 退。操作人优先用点击事件自带的姓名，否则按聊天读名册（分页、按聊天缓存），
 * 名册不可用或查无此人返回 undefined（收场卡不显示操作人，而非平台 id）。两个缓存各命中一次即不再查。
 * 运行：`pnpm --filter @yootun/dsh-im-approval test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ChatRef, UserRef } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import { operatorNameOf, toolLabelOf } from '../src/index.ts'

/** 名册查找固定指向的聊天键。 */
const CHAT = brandString<ImChatKey>('fake:bot|chat-1')

/**
 * 挂一个工具注册表替身：按名字给描述，缺席的名字返回无描述条目，并记录每次
 * 查询供缓存断言。
 * @param descriptions - 工具名 → 描述。
 * @returns the context and the recorded lookups.
 */
function toolCtx(descriptions: Record<string, string | undefined>): { ctx: Context; lookups: string[] } {
  const ctx = new Context()
  const lookups: string[] = []
  ctx.provide('tools', {
    get: (name: string) => {
      lookups.push(name)
      const description = descriptions[name]
      return description === undefined ? undefined : { description }
    },
  })
  return { ctx, lookups }
}

/**
 * 挂一个 im 服务替身：`members` 依次返回 `pages` 的每页，游标为页序号字符串，
 * 并记录每次调用（游标与 limit）供分页与缓存断言。
 * @param pages - 名册页，按游标顺序。
 * @returns the context and the recorded calls.
 */
function rosterCtx(pages: readonly UserRef[][]): { ctx: Context; calls: { cursor: string | undefined; limit: number | undefined }[] } {
  const ctx = new Context()
  const calls: { cursor: string | undefined; limit: number | undefined }[] = []
  ctx.provide('im', {
    members: async (_chat: ChatRef, cursor?: string, limit?: number) => {
      calls.push({ cursor, limit })
      const index = cursor === undefined ? 0 : Number(cursor)
      const data = pages[index] ?? []
      const next = index + 1 < pages.length ? String(index + 1) : undefined
      return { data, ...(next === undefined ? {} : { next }) }
    },
  })
  return { ctx, calls }
}

test('toolLabelOf cuts the Chinese first sentence of the description at the first separator', () => {
  const { ctx } = toolCtx({
    'mcp__yootun-agent__yootun_douyin_account_list': '抖音账号列表（只读，含 sessionStatus / lastCollectedAt）。',
    'mcp__yootun-agent__yootun_douyin_publish_schedule_row_update': '整行保存排期行：字段缺省不表示删除，仅更新提供的字段。',
    'mcp__yootun-agent__yootun_channels_ai_report_list': '视频号 AI 报表列表（只读）：按日期区间返回报表。',
  })
  const labels = new Map<string, string>()
  assert.equal(toolLabelOf(ctx, labels, 'mcp__yootun-agent__yootun_douyin_account_list'), '抖音账号列表')
  assert.equal(toolLabelOf(ctx, labels, 'mcp__yootun-agent__yootun_douyin_publish_schedule_row_update'), '整行保存排期行')
  assert.equal(toolLabelOf(ctx, labels, 'mcp__yootun-agent__yootun_channels_ai_report_list'), '视频号 AI 报表列表')
})

test('toolLabelOf falls back to the unprefixed short name without a usable first sentence', () => {
  const { ctx } = toolCtx({
    // 无描述：回退去 `mcp__<server>__` 前缀的短名。
    plain: undefined,
    // 首句超长（无提前句号）：同样回退短名。
    english: 'Executes the scheduled publish row update against the douyin open platform and reports the outcome',
  })
  const labels = new Map<string, string>()
  assert.equal(toolLabelOf(ctx, labels, 'mcp__yootun-agent__yootun_douyin_publish_schedule_row_update'),
    'yootun_douyin_publish_schedule_row_update')
  assert.equal(toolLabelOf(ctx, labels, 'mcp__yootun-agent__yootun_douyin_video_report_list'),
    'yootun_douyin_video_report_list')
  // 无服务器前缀的原名原样保留。
  assert.equal(toolLabelOf(ctx, labels, 'shell'), 'shell')
})

test('toolLabelOf reads the registry once per tool name and serves repeats from the cache', () => {
  const { ctx, lookups } = toolCtx({ shell: '删除会话工作目录里的文件（需要批准）。' })
  const labels = new Map<string, string>()
  assert.equal(toolLabelOf(ctx, labels, 'shell'), '删除会话工作目录里的文件')
  assert.equal(toolLabelOf(ctx, labels, 'shell'), '删除会话工作目录里的文件')
  assert.equal(toolLabelOf(ctx, labels, 'shell'), '删除会话工作目录里的文件')
  assert.equal(lookups.length, 1)
})

test('toolLabelOf survives a throwing registry with the short-name fallback', () => {
  const ctx = new Context()
  ctx.provide('tools', { get: (_name: string) => { throw new Error('no root selected') } })
  assert.equal(toolLabelOf(ctx, new Map<string, string>(), 'mcp__srv__tool_name'), 'tool_name')
})

test('operatorNameOf uses the name the click event carries without touching the roster', async () => {
  const { ctx, calls } = rosterCtx([])
  const rosters = new Map<ImChatKey, { at: number; names: Map<string, string | undefined> }>()
  assert.equal(await operatorNameOf(ctx, rosters, CHAT, { id: 'ou_1', name: ' 凯文 ' }), '凯文')
  assert.equal(calls.length, 0)
})

test('operatorNameOf pages the chat roster until it names the operator', async () => {
  const { ctx, calls } = rosterCtx([
    [{ id: 'ou_a', name: '别人' }],
    [{ id: 'ou_9', name: '凯文' }],
  ])
  const rosters = new Map<ImChatKey, { at: number; names: Map<string, string | undefined> }>()
  assert.equal(await operatorNameOf(ctx, rosters, CHAT, { id: 'ou_9' }), '凯文')
  assert.equal(calls.length, 2)
  assert.equal(calls[0]?.cursor, undefined)
  assert.equal(calls[0]?.limit, 50)
  assert.equal(calls[1]?.cursor, '1')
})

test('operatorNameOf names no operator when the roster names nobody', async () => {
  const { ctx } = rosterCtx([[{ id: 'ou_a', name: '别人' }]])
  assert.equal(await operatorNameOf(ctx, new Map(), CHAT, { id: 'ou_9' }), undefined)
})

test('operatorNameOf names no operator when the roster cannot be read', async () => {
  const ctx = new Context()
  ctx.provide('im', { members: async () => { throw new Error('the bot cannot list members') } })
  assert.equal(await operatorNameOf(ctx, new Map(), CHAT, { id: 'ou_9' }), undefined)
})

test('operatorNameOf caches the roster per chat across settles', async () => {
  const { ctx, calls } = rosterCtx([[{ id: 'ou_9', name: '凯文' }]])
  const rosters = new Map<ImChatKey, { at: number; names: Map<string, string | undefined> }>()
  assert.equal(await operatorNameOf(ctx, rosters, CHAT, { id: 'ou_9' }), '凯文')
  assert.equal(await operatorNameOf(ctx, rosters, CHAT, { id: 'ou_9' }), '凯文')
  assert.equal(await operatorNameOf(ctx, rosters, brandString<ImChatKey>('fake:bot|chat-2'), { id: 'ou_9' }), '凯文')
  assert.equal(calls.length, 2, 'the second settle of the same chat reuses the roster; a new chat reads its own')
})
