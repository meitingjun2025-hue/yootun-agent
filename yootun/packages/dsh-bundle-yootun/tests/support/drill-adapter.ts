/**
 * 切换演练占位「官方适配器」（工单 M5）：`platform: 'drill'`、bot id
 * `drill:<botId>`、聊天 id `chat:<id>` / `dm:<id>`——与 `wecomKeyScheme` 不同构，
 * 模拟官方企微适配器出现后自有 ID 约定不一致的切换场景 B。实现继承 core
 * testing 的 `FakeAdapter`（完整 `Adapter` 契约 + 内存记录 + `edit` 流式驱动），
 * 只覆写平台与 ID 方案默认值；接收帧走 core `receive`，发话记录在内存
 * `operations`。仅用于测试，不进产品包。
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import { FakeAdapter, createTextMode, type FakeAdapterConfig } from '@deepseek-ai/cordis-plugin-im-core/testing'
import type { KeyScheme } from '@yootun/dsh-im-kit'

/** Prefix all drill bot ids carry. */
const DRILL_BOT_PREFIX = 'drill:'
/** Prefix a drill group chat id carries. */
const CHAT_PREFIX = 'chat:'
/** Prefix a drill direct chat id carries. */
const DM_PREFIX = 'dm:'

/**
 * The placeholder official adapter's key scheme: `drill:<botId>|chat:<id>` / `…|dm:<id>`. Carries the same
 * parsers contract the B.2 switch manual demands of a real official scheme (reverse migration needs them).
 */
export const drillKeyScheme: KeyScheme = {
  bot: (remoteId) => `${DRILL_BOT_PREFIX}${remoteId}`,
  chat: {
    group: (id) => `${CHAT_PREFIX}${id}`,
    direct: (id) => `${DM_PREFIX}${id}`,
  },
  parseBot: (bot) => bot.startsWith(DRILL_BOT_PREFIX) ? bot.slice(DRILL_BOT_PREFIX.length) : undefined,
  parseChat: (chat) => {
    if (chat.startsWith(CHAT_PREFIX)) return { kind: 'group', id: chat.slice(CHAT_PREFIX.length) }
    if (chat.startsWith(DM_PREFIX)) return { kind: 'direct', id: chat.slice(DM_PREFIX.length) }
    return undefined
  },
}

/** Bot id the placeholder mounts under: the same remote platform id under the drill prefix. */
export const DRILL_BOT_ID = 'drill:aibot_demo'

/**
 * The placeholder「official」adapter: a `FakeAdapter` with the drill platform identity and the `edit`
 * streaming strategy, so the switch drill drives the real router / renderer pipeline against a chat-key
 * scheme unlike the wecom one. The remote platform id (`aibot_demo`) is unchanged — `remapChatKeys`
 * migrates the naming scheme around it, not the identity itself.
 */
export class DrillAdapter extends FakeAdapter {
  constructor(ctx: Context, config: Omit<FakeAdapterConfig, 'modes'> = {}) {
    super(ctx, {
      platform: 'drill',
      id: DRILL_BOT_ID,
      selfId: 'aibot_demo',
      stream: { text: 'edit' },
      ...config,
      modes: { text: createTextMode() },
    })
  }
}
