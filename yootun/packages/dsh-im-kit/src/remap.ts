/**
 * `im_sessions` 存储域的聊天键迁移：按 `from`/`to` 两个 `KeyScheme` 重写
 * `bindings[].chat`，meta 里与旧完整键相等的字符串一并替换；`im_messages`
 * 原文与 session 日志不触碰（设计规格第 6 节）。
 *
 * 域声明在本包镜像官方 `im_sessions`（`@deepseek-ai/dsh-im` 主入口未导出
 * `imSessionsDomain`，且其 `src/sessions.ts` 带参数属性、无法被运行时类型擦除
 * 加载）：name / version / 表名与字段同官方 0.3.0-rc.4，只声明迁移要写的
 * `sessions` 表。上游升版（version > 1）时本包 open 以 version-mismatch 失败，
 * 属预期的不静默漂移防护。
 *
 * 本函数直接打开存储域：同一 `DomainFacility` 上 `im_sessions` 只能 open 一次，
 * 迁移须在 IM 宿主打开该域之前调用（如在迁移入口先于 IM 插件装配）；宿主已
 * 持有该域时 open 以 already-open 失败，不静默重试。
 * @module @yootun/dsh-im-kit/src/remap
 */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import z from 'zod'
import { RemapError } from './error.ts'
import type { KeyScheme } from './keys.ts'

/** Chat keys are stored as plain strings; the brand rides on the accessor type. */
const storedChatKey = z.string().transform((value): ImChatKey => brandString<ImChatKey>(value))
/** Session ids are stored as plain strings; the brand rides on the accessor type. */
const storedSessionId = z.string().transform((value): SessionId => brandString<SessionId>(value))

/** Stored binding of the official `im_sessions.sessions` records (mirrored field set). */
const bindingSchema = z.object({
  chat: storedChatKey, writable: z.boolean(),
  home: z.exactOptional(z.boolean()), thread: z.exactOptional(z.string()),
})

/** Stored composition of the official `im_sessions.sessions` records (mirrored field set). */
const compositionSchema = z.object({
  agentPreset: z.string(), cwd: z.string(), provider: z.string(), model: z.string(),
  restrict: z.exactOptional(z.object({
    allow: z.exactOptional(z.array(z.string())), deny: z.exactOptional(z.array(z.string())),
  })),
})

/** Stored session record of the official `im_sessions.sessions` table (mirrored field set). */
const sessionSchema = z.looseObject({
  key: z.string(), owner: z.string(), sessionId: storedSessionId, generation: z.number().int().nonnegative(),
  composition: compositionSchema, chat: z.exactOptional(storedChatKey), bindings: z.exactOptional(z.array(bindingSchema)),
  output: z.exactOptional(z.string()), parent: z.exactOptional(storedSessionId),
  ephemeral: z.exactOptional(z.boolean()), meta: z.exactOptional(z.record(z.string(), z.unknown())),
  createdAt: z.number(), lastActiveAt: z.number(),
})

/** 迁移期间可能同时存在新版默认聊天和旧版绑定记录。 */
export type StoredImSession = z.output<typeof sessionSchema>

/**
 * The `im_sessions` domain as `@deepseek-ai/dsh-im` 0.2.3-alpha.3 declares it,
 * narrowed to the `sessions` table this migration writes. Exported for the
 * suites, which seed and read records through it.
 */
export const imSessionsDomain = defineDomain({
  name: 'im_sessions', version: 2, compatibleVersions: [1],
  tables: { sessions: domainTable<string, StoredImSession>(sessionSchema) },
})

/**
 * One `im` config `sources[].bot` entry an operator must rewrite by hand: the `from`-scheme bot id seen on a
 * rewritten binding, and its `to`-scheme replacement.
 */
export interface RemapManualSource {
  /** Bot id under the `from` scheme, as the stored keys and the `im` config carry it today. */
  readonly from: string
  /** Bot id under the `to` scheme that replaces it. */
  readonly to: string
}

/** What one {@link remapChatKeys} run reports. */
export interface RemapReport {
  /** Full chat keys (`bot|chat`) that were rewritten, old key → new key. */
  readonly remapped: ReadonlyMap<string, string>
  /** Session record keys whose bindings (or meta) changed. */
  readonly sessions: readonly string[]
  /** `from` → `to` bot id pairs seen on rewritten bindings; the matching `im` config `sources[].bot` entries need a manual edit. */
  readonly manualSources: readonly RemapManualSource[]
  /** Whether records were written (`false` for a dryRun). */
  readonly dryRun: boolean
}

/** Options of {@link remapChatKeys}. */
export interface RemapOptions {
  /** Scheme the stored keys follow today; must carry `parseBot` / `parseChat`. */
  from: KeyScheme
  /** Scheme the keys are rewritten to. */
  to: KeyScheme
  /** Report without writing; default `false`. */
  dryRun?: boolean
}

/**
 * Rewrite `chat` and legacy `bindings[].chat` of every stored session record from one key scheme to another, replacing meta strings
 * that equal a rewritten full key. Idempotent: keys the `from` scheme cannot parse, or that the rewrite does not
 * change, stay untouched, so a second run over migrated data reports nothing.
 *
 * @param ctx - context whose `storageDomain` service opens the `im_sessions` domain.
 * @param options - the two key schemes; `from` needs its parsers, `dryRun` reports without writing.
 * @returns what the run changed (or would change).
 * @throws {@link RemapError} (code `YOOTUN_IM_REMAP_INVALID`) when the `from` scheme carries no parsers or no
 *   `storageDomain` service is mounted.
 */
export async function remapChatKeys(ctx: Context, options: RemapOptions): Promise<RemapReport> {
  const { from, to, dryRun = false } = options
  const parseBot = from.parseBot
  const parseChat = from.parseChat
  if (parseBot === undefined || parseChat === undefined) {
    throw new RemapError('remapChatKeys: the from key scheme must carry parseBot/parseChat to claim stored keys')
  }
  const facility = ctx.get('storageDomain')
  if (facility === undefined) {
    throw new RemapError('remapChatKeys: the storageDomain service is not mounted; mount the storage domain facility first')
  }
  const domain = await facility.open(imSessionsDomain)
  try {
    const table = domain.table('sessions')
    const remapped = new Map<string, string>()
    const sessions: string[] = []
    // 键用旧 bot id：同一旧段在新方案下的改写是纯函数，键去重即值去重。
    const manualSources = new Map<string, string>()
    for (const [key, record] of table.entries()) {
      let changed = false
      const bindings = record.bindings?.map((binding) => {
        const next = remapKey(binding.chat, parseBot, parseChat, to)
        if (next === undefined) return binding
        changed = true
        remapped.set(binding.chat, next)
        manualSources.set(botSegmentOf(binding.chat), botSegmentOf(next))
        return { ...binding, chat: brandString<ImChatKey>(next) }
      })
      const legacy = record.bindings?.length === 1 ? record.bindings[0] : undefined
      const verified = record.chat === undefined && record.owner === 'yootun-im-router'
        && legacy?.home === true && legacy.thread === undefined && key === record.key
        && key === `conversation:${legacy.chat}`
      const nextChat = record.chat === undefined
        ? verified ? remapped.get(legacy.chat) : undefined
        : remapKey(record.chat, parseBot, parseChat, to)
      if (nextChat !== undefined && record.chat !== undefined) {
        remapped.set(record.chat, nextChat)
        manualSources.set(botSegmentOf(record.chat), botSegmentOf(nextChat))
        changed = true
      }
      if (!changed) continue
      sessions.push(key)
      if (dryRun) continue
      const meta = remapMeta(verified ? { ...record.meta, yootunWritable: legacy.writable } : record.meta, remapped)
      await table.put(key, {
        ...record,
        ...bindings === undefined ? {} : { bindings },
        ...nextChat === undefined ? {} : { chat: brandString<ImChatKey>(nextChat) },
        ...meta === undefined ? {} : { meta },
      })
    }
    return {
      remapped,
      sessions,
      manualSources: [...manualSources].map(([oldBot, newBot]) => ({ from: oldBot, to: newBot })),
      dryRun,
    }
  } finally {
    await domain.close()
  }
}

/** The bot segment of a full chat key (`bot|chat`); `''` when the key carries no separator. */
function botSegmentOf(key: string): string {
  const at = key.indexOf('|')
  return at < 0 ? '' : key.slice(0, at)
}

/**
 * One chat key under the `from` scheme, rewritten under the `to` scheme.
 * @param key - stored full chat key (`bot|chat`).
 * @param parseBot - `from` parser of a bot segment.
 * @param parseChat - `from` parser of a chat segment.
 * @param to - scheme the key is rebuilt under.
 * @returns the new key, or `undefined` when the key does not follow the `from` scheme (or carries no `|`).
 */
function remapKey(
  key: string,
  parseBot: (bot: string) => string | undefined,
  parseChat: (chat: string) => { kind: 'group' | 'direct'; id: string } | undefined,
  to: KeyScheme,
): string | undefined {
  const at = key.indexOf('|')
  if (at <= 0) return undefined
  const remoteBot = parseBot(key.slice(0, at))
  const parsedChat = parseChat(key.slice(at + 1))
  if (remoteBot === undefined || parsedChat === undefined) return undefined
  const next = `${to.bot(remoteBot)}|${to.chat[parsedChat.kind](parsedChat.id)}`
  return next === key ? undefined : next
}

/**
 * Replace meta strings that equal a rewritten full key, recursing through plain objects and arrays.
 * @param meta - owner data of one record, or `undefined`.
 * @param remapped - the old-key → new-key map of this run.
 * @returns the meta with rewritten key strings; `undefined` when there was none or nothing matched.
 */
function remapMeta(
  meta: Record<string, unknown> | undefined,
  remapped: ReadonlyMap<string, string>,
): Record<string, unknown> | undefined {
  if (meta === undefined || remapped.size === 0) return meta
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return remapped.get(value) ?? value
    if (Array.isArray(value)) return value.map(walk)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([entryKey, entry]) => [entryKey, walk(entry)]))
    }
    return value
  }
  return Object.fromEntries(Object.entries(meta).map(([entryKey, entry]) => [entryKey, walk(entry)]))
}
