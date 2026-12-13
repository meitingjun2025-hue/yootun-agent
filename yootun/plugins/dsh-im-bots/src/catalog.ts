/**
 * 适配器目录（设计规格 §2 的唯一例外）：平台 id → 适配器类 + 配置映射 + 绑定
 * 表单投影 + 托管会话规则的平台相关取值的纯表。没有分支——动态挂载、配置注
 * 入、规则投影与 UI 投影都按表键取值；切换官方企微 / 微信适配器时只改对应条
 * 目。本文件是业务插件里唯一允许出现适配器包名与平台字面量的文件
 * （platform-neutral 扫描豁免，用例另行断言其不含分支语句）。
 * @module
 */
import { createHash } from 'node:crypto'
import type { Plugin } from '@deepseek-ai/cordis'
import LarkBot from '@deepseek-ai/cordis-plugin-im-adapter-lark'
import { WecomBot } from '@yootun/cordis-plugin-im-adapter-wecom'
import { WeixinBot } from '@yootun/cordis-plugin-im-adapter-weixin'
import { wecomKeyScheme, weixinKeyScheme, type ImPlatformCatalogEntry, type ImPlatformSetup } from '@yootun/dsh-im-kit'
import { principalOf, type BotRecord } from './registry.ts'

/** The approval policy and renderer a platform's hosted-session rules carry. */
export interface CatalogRule {
  /** Chat kinds the derived rule admits. */
  scope: 'p2p' | 'both'
  /** Output renderer id of the hosted session. */
  output: string
  /** Approval policy the derived rule pins. */
  approval: 'inherit' | 'ask' | 'never'
}

/** One catalog entry: the adapter to mount, its config mapping, and the binding and rule projections. */
export interface CatalogEntry {
  /** The adapter plugin class dynamically mounted for this platform's bots. */
  impl: Plugin.Constructor
  /**
   * Adapter configuration of one registry bot with its resolved secret injected
   * (飞书 → `LarkBot` 的 `{ platform: 'feishu', appId, appSecret, cardStreaming,
   * callbacks }`；企微 → `WecomBot` 的 `{ botId, secret }`；微信 → `WeixinBot`
   * 的 `{ botId, token, baseUrl?, ownerId? }`).
   */
  config(bot: BotRecord, secret: string): Record<string, unknown>
  /**
   * The platform bot id one mounted adapter registers under (the router's `bots` filter matches it):
   * 飞书为 `` `lark:${appId}` ``（adapter-lark 构造 `id: \`lark:${config.appId}\``），企微与微信
   * 各自键方案的 `bot` 构造器同构。纯表成员，与 `impl` 同换。
   */
  botId(principal: string): string
  /** Binding-form fields of the upsert body, principal first, secret last. */
  fields: ImPlatformCatalogEntry['fields']
  /** The hosted-session rule values this platform's derived rules carry. */
  rule: CatalogRule
  /**
   * The platform's display name in a sidebar group title, joined with the bot's label;
   * every catalog entry names its platform.
   */
  groupLabel: string
  /** QR-setup capability; absent where the platform has no scan-to-bind flow. The shape is the kit's wire type. */
  setup?: ImPlatformSetup
  /** Whether the platform offers a manual binding form. */
  manual: boolean
  /**
   * The direct-chat id of the binding user, for platforms whose bot may message the user
   * before the user writes. Absent where the platform has no such address.
   */
  directChatOf?: (ownerId: string) => string
  /**
   * The env name the patch's static adapter row takes its principal from; load
   * time warns when a static row and a registry binding address the same bot
   * (the two connections kick each other offline). Absent where no static row
   * reads an env value.
   */
  envKey?: string
  /**
   * The final path segment of the platform's pre-layout workspace, used only by
   * startup migration; absent for platforms that never carried per-bot legacy
   * directories.
   */
  legacyWorkspaceName?: (principal: string) => string
}

/** 平台 id → 目录条目；表键即状态路由 `platforms[].id` 的取值域。 */
export const catalog: Record<string, CatalogEntry> = {
  lark: {
    impl: LarkBot,
    config: (bot, secret) => ({
      platform: 'feishu',
      appId: bot.appId,
      appSecret: secret,
      cardStreaming: true,
      callbacks: true,
    }),
    botId: (appId) => `lark:${appId}`,
    fields: [
      { key: 'appId', secret: false },
      { key: 'secret', secret: true },
    ],
    rule: { scope: 'both', output: 'yootun-card', approval: 'inherit' },
    groupLabel: '飞书',
    setup: { route: '/api/desktop/yootun/im/setup', modes: ['create', 'repair'], label: 'optional' },
    manual: true,
    envKey: 'DSH_FEISHU_APP_ID',
  },
  wecom: {
    impl: WecomBot,
    config: (bot, secret) => ({ botId: bot.botId, secret }),
    botId: wecomKeyScheme.bot,
    fields: [
      { key: 'botId', secret: false },
      { key: 'secret', secret: true },
    ],
    rule: { scope: 'both', output: 'yootun-card', approval: 'inherit' },
    groupLabel: '企业微信',
    manual: true,
    envKey: 'DSH_WECOM_BOT_ID',
  },
  weixin: {
    impl: WeixinBot,
    config: (bot, secret) => ({
      botId: principalOf(bot),
      token: secret,
      baseUrl: bot.endpoint,
      ownerId: bot.ownerId,
    }),
    botId: weixinKeyScheme.bot,
    fields: [{ key: 'botId', secret: false }],
    rule: { scope: 'p2p', output: 'yootun-text', approval: 'never' },
    groupLabel: '微信',
    setup: { route: '/api/desktop/yootun/im/weixin/setup', modes: ['create'], label: 'required' },
    manual: false,
    directChatOf: ownerId => `user:${ownerId}`,
    legacyWorkspaceName: (botId) => `weixin_${createHash('sha256').update(botId, 'utf8').digest('hex').slice(0, 16)}`,
  },
}

/**
 * The catalog's UI projection (`platforms` of the status response), in table order.
 * @returns every platform with its binding-form fields, setup capability and manual-form flag.
 */
export function catalogPlatforms(): ImPlatformCatalogEntry[] {
  return Object.entries(catalog).map(([id, entry]) => ({
    id,
    fields: entry.fields,
    ...(entry.setup !== undefined ? { setup: entry.setup } : {}),
    manual: entry.manual,
  }))
}
