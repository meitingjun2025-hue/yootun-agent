/**
 * 适配器目录（设计规格 §2 的唯一例外）：平台 id → 适配器类 + 配置映射 + 绑定
 * 表单投影的纯表。没有分支——动态挂载、配置注入与 UI 投影都按表键取值；切换
 * 官方企微适配器时只改 `wecom` 条目。本文件是业务插件里唯一允许出现适配器包
 * 名与平台字面量的文件（platform-neutral 扫描豁免，用例另行断言其不含分支语句）。
 * @module
 */
import type { Plugin } from '@deepseek-ai/cordis'
import LarkBot from '@deepseek-ai/cordis-plugin-im-adapter-lark'
import { WecomBot } from '@yootun/cordis-plugin-im-adapter-wecom'
import { wecomKeyScheme, type ImPlatformCatalogEntry } from '@yootun/dsh-im-kit'
import type { BotRecord } from './registry.ts'

/** One catalog entry: the adapter to mount, its config mapping and the binding-form projection. */
export interface CatalogEntry {
  /** The adapter plugin class dynamically mounted for this platform's bots. */
  impl: Plugin.Constructor
  /**
   * Adapter configuration of one registry bot with its resolved secret injected
   * (飞书 → `LarkBot` 的 `{ platform: 'feishu', appId, appSecret, cardStreaming,
   * callbacks }`；企微 → `WecomBot` 的 `{ botId, secret }`).
   */
  config(bot: BotRecord, secret: string): Record<string, unknown>
  /**
   * The platform bot id one mounted adapter registers under (the router's `bots` filter matches it):
   * 飞书为 `` `lark:${appId}` ``（adapter-lark 构造 `id: \`lark:${config.appId}\``），企微与
   * `wecomKeyScheme.bot` 同构。纯表成员，与 `impl` 同换。
   */
  botId(principal: string): string
  /** Binding-form fields of the upsert body, principal first, secret last. */
  fields: ImPlatformCatalogEntry['fields']
  /**
   * The env name the patch's static adapter row takes its principal from; load
   * time warns when a static row and a registry binding address the same bot
   * (the two connections kick each other offline). Absent where no static row
   * reads an env value.
   */
  envKey?: string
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
    envKey: 'DSH_WECOM_BOT_ID',
  },
}

/**
 * The catalog's UI projection (`platforms` of the status response), in table order.
 * @returns every platform with its binding-form fields.
 */
export function catalogPlatforms(): ImPlatformCatalogEntry[] {
  return Object.entries(catalog).map(([id, entry]) => ({ id, fields: entry.fields }))
}
