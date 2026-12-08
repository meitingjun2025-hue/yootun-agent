/**
 * 状态路由的 wire 类型（设计规格 7.3 / M3 契约）：`@yootun/dsh-im-bots` 产出
 * `GET /api/desktop/yootun/im/status` 的响应体，`@yootun/dsh-client-ui-im` 的
 * client 半只作类型消费。平台名与字段键都是运行时值——本模块只定形，不含
 * 任何平台字面量。
 * @module @yootun/dsh-im-kit/src/status
 */

/** One platform identity of the adapter catalog. */
export type ImPlatform = string

/** One form field of a platform's binding form. */
export interface ImPlatformField {
  /** Field key of the upsert request body (`appId`, `botId`, `secret`). */
  key: string
  /** Whether the field carries a secret (password input; never echoed by any route). */
  secret: boolean
}

/** The QR-setup capability a platform's catalog entry may declare. */
export interface ImPlatformSetup {
  /** Setup route prefix under the desktop webServer (per-platform). */
  route: string
  /** Setup modes the platform supports. */
  modes: readonly ('create' | 'repair')[]
  /** Whether a display label must be filled before the setup starts. */
  label: 'required' | 'optional'
}

/** One platform's UI projection in the status response. */
export interface ImPlatformCatalogEntry {
  /** Platform id (`catalog.ts` 的表键). */
  id: ImPlatform
  /** Form fields the binding form renders, in order. */
  fields: ImPlatformField[]
  /** QR-setup capability; absent on a platform without one (the settings page judges by it). */
  setup?: ImPlatformSetup
  /** Whether the platform offers a manual binding form. */
  manual: boolean
}

/** Connection state of one registered bot. */
export type ImBotState = 'online' | 'connecting' | 'offline' | 'displaced' | 'fatal'

/**
 * The composition overrides one registry record carries (the four deployable
 * scalar fields; absent fields resolve to the deployment defaults, and since
 * this writing the model default follows the DSH default-model selection).
 */
export interface ImBotCompositionOverrides {
  /** Override of the hosted session's agent preset. */
  agentPreset?: string
  /** Override of the model provider route. */
  provider?: string
  /** Override of the model id. */
  model?: string
  /** Override of the hosted session's working directory. */
  cwd?: string
}

/** One registered bot's row in the status response. */
export interface ImBotStatus {
  /** Stable registry id. */
  id: string
  /** Platform id of the adapter catalog. */
  platform: ImPlatform
  /** User-facing display label. */
  label: string
  /** The platform principal of the binding (`appId` / `botId`；缺主键的记录回落记录 id)。 */
  principal: string
  /** Whether the bot is enabled; a disabled bot never mounts. */
  enabled: boolean
  /** Connection state. */
  state: ImBotState
  /**
   * The bot's derived default working directory (`<workspace root>/<platform>/<safe principal>`),
   * regardless of whether the record also carries an explicit `cwd` override.
   */
  defaultCwd?: string
  /** Readable failure reason; present when the state carries one (mount failure, displaced, fatal). */
  reason?: string
  /** ISO 8601 time of the last failure the reason describes. */
  lastErrorAt?: string
  /** The record's composition overrides verbatim; absent when the record carries none. */
  composition?: ImBotCompositionOverrides
  /** The endpoint the platform returned at binding time (https URL); absent where the platform has none. */
  endpoint?: string
}

/** The status route's response body. */
export interface ImStatusResponse {
  /** Wire format version; readers reject other values instead of guessing. */
  schemaVersion: 1
  /**
   * Monotonic in-process counter of registry commits (upsert / remove), bumped
   * once per commit; it never persists across restarts. Clients read it only to
   * assert freshness (absent in older deployments).
   */
  revision?: number
  /**
   * The deployment's effective default working directory of hosted sessions
   * (`defaultCwd` or the IM workspace directory); the settings page shows it
   * for a bot whose record carries no `cwd` override.
   */
  workspaceDir?: string
  /** The adapter catalog's UI projection. */
  platforms: ImPlatformCatalogEntry[]
  /** Every registered bot with its current state. */
  bots: ImBotStatus[]
}
