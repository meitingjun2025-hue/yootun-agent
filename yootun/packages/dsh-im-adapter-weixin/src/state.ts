/**
 * 运行态文件（设计规格 5.5）：每个 bot 一个 `<sha256(botId) 前 16 位 hex>.json`，
 * 适配器独占读写。承载长轮询游标（`get_updates_buf`）、入站消息去重列表与每
 * 用户的回复上下文凭证（`context_token`）。文件不含 token 明文、消息正文与下
 * 载参数；损坏、版本不符或凭据摘要不一致时以（部分的）空状态启动，连接不受影
 * 响。写入经 `atomicWriteJson`（0600 原子写），批内合并：变更只标脏，调用方在
 * 批处理结束时 {@link WeixinState.flush} 一次。
 * @module @yootun/cordis-plugin-im-adapter-weixin/state
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { atomicWriteJson } from '@yootun/dsh-workbench-host-kit'

/** 运行态文件结构版本。 */
const STATE_SCHEMA_VERSION = 1

/** The adapter logger face {@link WeixinState} reports through. */
interface StateLogger {
  error: (format: string, ...values: unknown[]) => void
  warn: (format: string, ...values: unknown[]) => void
}

/** One user's reply-context credential as the file stores it. */
interface StoredContextToken {
  /** The platform `context_token` (sensitive; never logged). */
  token: string
  /** The batch `seq` the token arrived with, as the exact decimal string; `null` when absent or unparsable. */
  seq: string | null
  /** The message time (ms epoch) the token arrived with; `null` when absent. */
  messageTimeMs: number | null
}

/** The on-disk document shape (`schemaVersion` 1). */
interface StoredState {
  schemaVersion: number
  botIdDigest: string
  tokenDigest: string
  cursor: string
  seenMessageIds: string[]
  contextTokens: Record<string, StoredContextToken>
  contextOrder: string[]
}

/** The options {@link WeixinState.open} needs. */
export interface WeixinStateOptions {
  /** The platform `ilink_bot_id` (file-name digest input). */
  botId: string
  /** The current `bot_token` (digest input; the file never carries the token itself). */
  token: string
  /** State directory; absent resolves to `$DSH_HOME/yootun/im/weixin`. */
  dir?: string | undefined
  /** Deduplication list retention. */
  seenLimit: number
  /** Context-credential retention (users). */
  contextLimit: number
  /** The adapter logger. */
  logger: StateLogger
}

/** The first `length` hex characters of the SHA-256 digest of one string. */
function digestOf(value: string, length: number): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length)
}

/**
 * The exact decimal string of a numeric `seq`, or `null`. Values may exceed the
 * safe-integer range, so they are kept as strings and compared through
 * `BigInt`; anything that is not a plain decimal string does not parse.
 * @param value - whatever the message carried in `seq`.
 * @returns the decimal string, or `null`.
 */
function seqOf(value: unknown): string | null {
  const text = typeof value === 'string' ? value : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : ''
  return /^\d+$/.test(text) ? text : null
}

/** A finite non-negative millisecond timestamp, or `null`. */
function timeMsOf(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null
}

/** The admitted message ids of a stored document, sanitized. */
function readSeenIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/**
 * Whether a stored context-token entry carries the required fields. The file is
 * untrusted input: a `seq` that is not `null` or a decimal string (a number, a
 * prefixed string) would throw later at the `BigInt` comparison, and a
 * non-finite or negative message time would corrupt the monotonic guard — such
 * entries are dropped at load.
 * @param entry - whatever the document carried for one user.
 * @returns whether the entry is usable.
 */
function isValidEntry(entry: unknown): entry is StoredContextToken {
  if (typeof entry !== 'object' || entry === null) return false
  const candidate = entry as Partial<StoredContextToken>
  if (typeof candidate.token !== 'string' || candidate.token === '') return false
  if (candidate.seq !== null && (typeof candidate.seq !== 'string' || !/^\d+$/.test(candidate.seq))) return false
  if (candidate.messageTimeMs !== null
    && (typeof candidate.messageTimeMs !== 'number' || !Number.isFinite(candidate.messageTimeMs) || candidate.messageTimeMs < 0)) {
    return false
  }
  return true
}

/**
 * The runtime state of one weixin bot. Created through {@link WeixinState.open};
 * one instance per bot, owned by the adapter. Mutators mark the instance dirty;
 * {@link WeixinState.flush} persists at most once per call and no-ops when
 * nothing changed or the directory was not creatable.
 */
export class WeixinState {
  private cursorValue = ''
  private readonly seen = new Set<string>()
  private readonly tokens = new Map<string, StoredContextToken>()
  /** FIFO eviction order of {@link WeixinState.tokens}. */
  private readonly order: string[] = []
  private dirty = false

  private readonly file: string
  private readonly botIdDigest: string
  private readonly tokenDigest: string
  /** Whether the state directory is usable; a failed `mkdir` runs without persistence. */
  private readonly persistable: boolean
  private readonly limits: { seenLimit: number; contextLimit: number }
  private readonly logger: StateLogger

  private constructor(
    file: string,
    botIdDigest: string,
    tokenDigest: string,
    persistable: boolean,
    limits: { seenLimit: number; contextLimit: number },
    logger: StateLogger,
  ) {
    this.file = file
    this.botIdDigest = botIdDigest
    this.tokenDigest = tokenDigest
    this.persistable = persistable
    this.limits = limits
    this.logger = logger
  }

  /** The persisted long-poll cursor (`get_updates_buf`). */
  get cursor(): string {
    return this.cursorValue
  }

  /**
   * Load the state file of one bot, preparing its directory. A missing file
   * starts empty; a damaged file, a foreign `schemaVersion` or a mismatching
   * `botIdDigest` starts empty with an error; a rotated `tokenDigest` clears
   * the cursor and the context credentials and keeps the deduplication list.
   * Directory or read failures never throw — the adapter runs without
   * persistence (the host deduplicates admissions anyway).
   * @param options - the bot identity, the current token, limits and logger.
   * @returns the state instance.
   */
  static async open(options: WeixinStateOptions): Promise<WeixinState> {
    const dir = options.dir ?? join(resolveDshHome(), 'yootun', 'im', 'weixin')
    const botIdDigest = digestOf(options.botId, 16)
    const file = join(dir, `${botIdDigest}.json`)
    let persistable = true
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
    } catch (error: unknown) {
      options.logger.error('weixin: the state directory %s was not created; running without persistence: %s',
        dir, error instanceof Error ? error.message : String(error))
      persistable = false
    }
    const state = new WeixinState(
      file, botIdDigest, digestOf(options.token, 12), persistable,
      { seenLimit: options.seenLimit, contextLimit: options.contextLimit }, options.logger,
    )
    let stored: unknown
    try {
      stored = JSON.parse(await readFile(file, 'utf8'))
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        options.logger.error('weixin: the state file %s was not readable; starting empty: %s',
          file, error instanceof Error ? error.message : String(error))
      }
      return state
    }
    if (typeof stored !== 'object' || stored === null) {
      options.logger.error('weixin: the state file %s is not an object; starting empty', file)
      return state
    }
    const document = stored as Partial<StoredState>
    if (document.schemaVersion !== STATE_SCHEMA_VERSION || document.botIdDigest !== botIdDigest) {
      options.logger.error('weixin: the state file %s carries an unknown schemaVersion or a foreign botIdDigest; starting empty', file)
      return state
    }
    if (document.tokenDigest !== state.tokenDigest) {
      // 凭据可能已轮换：旧游标与旧上下文不可信，去重列表保留（宿主幂等兜底重复提醒）。
      options.logger.warn('weixin: the token of this bot changed since the last run; the persisted cursor and context tokens are discarded')
      for (const id of readSeenIds(document.seenMessageIds)) state.seen.add(id)
      // 写回新摘要（设计规格 5.5）：置脏后随下一次 flush 落盘。
      state.dirty = true
    } else {
      state.cursorValue = typeof document.cursor === 'string' ? document.cursor : ''
      for (const id of readSeenIds(document.seenMessageIds)) state.seen.add(id)
      const tokens = typeof document.contextTokens === 'object' && document.contextTokens !== null ? document.contextTokens : {}
      const order = Array.isArray(document.contextOrder) ? document.contextOrder.filter(entry => typeof entry === 'string') : []
      for (const userId of order) {
        const entry = tokens[userId]
        if (!isValidEntry(entry)) continue
        state.tokens.set(userId, entry)
        state.order.push(userId)
      }
    }
    state.trim()
    return state
  }

  /** Queue a new cursor; persisted at the next {@link WeixinState.flush}. */
  markCursor(cursor: string): void {
    if (cursor === this.cursorValue) return
    this.cursorValue = cursor
    this.dirty = true
  }

  /** Whether `id` was already admitted (deduplication of replayed batches). */
  hasSeen(id: string): boolean {
    return this.seen.has(id)
  }

  /** Queue message ids as admitted; persisted at the next {@link WeixinState.flush}. */
  markSeen(ids: readonly string[]): void {
    for (const id of ids) {
      if (this.seen.has(id)) continue
      this.seen.add(id)
      this.dirty = true
    }
    this.trimSeen()
  }

  /** The most recent context token of one user, or `undefined`. */
  contextTokenFor(userId: string): string | undefined {
    return this.tokens.get(userId)?.token
  }

  /**
   * Remember one user's newest context credential. Monotonicity (design spec
   * §5.5): a stored token is only replaced when the new `seq` is strictly
   * larger — exact `BigInt` comparison, values may exceed the safe-integer
   * range — or, when the new message carries no `seq`, when its message time is
   * equal or larger. A `seq` that is present but fails to parse ignores the
   * whole update; a late or duplicate batch must not replace a newer
   * conversation capability.
   * @param userId - the sender the token arrived from.
   * @param token - the platform `context_token`.
   * @param seq - the batch `seq` of the message.
   * @param messageTimeMs - the message time.
   */
  rememberContextToken(userId: string, token: string, seq: unknown, messageTimeMs: unknown): void {
    if (userId === '' || token === '') return
    const previous = this.tokens.get(userId)
    const parsed = seqOf(seq)
    if (seq !== undefined && seq !== null && parsed === null) return
    const next: StoredContextToken = { token, seq: parsed, messageTimeMs: timeMsOf(messageTimeMs) }
    if (previous !== undefined) {
      if (next.seq !== null && previous.seq !== null && BigInt(next.seq) <= BigInt(previous.seq)) return
      if ((next.seq === null || previous.seq === null) && next.messageTimeMs !== null && previous.messageTimeMs !== null
        && next.messageTimeMs < previous.messageTimeMs) return
    }
    this.tokens.set(userId, next)
    const old = this.order.indexOf(userId)
    if (old >= 0) this.order.splice(old, 1)
    this.order.push(userId)
    this.dirty = true
    this.trimTokens()
  }

  /**
   * Persist the pending changes at most once. A non-persistable state (the
   * directory never opened) drops the dirty mark and returns.
   */
  async flush(): Promise<void> {
    if (!this.dirty) return
    this.dirty = false
    if (!this.persistable) return
    const tokens: Record<string, StoredContextToken> = {}
    for (const [userId, entry] of this.tokens) tokens[userId] = entry
    const document: StoredState = {
      schemaVersion: STATE_SCHEMA_VERSION,
      botIdDigest: this.botIdDigest,
      tokenDigest: this.tokenDigest,
      cursor: this.cursorValue,
      seenMessageIds: [...this.seen],
      contextTokens: tokens,
      contextOrder: [...this.order],
    }
    try {
      await atomicWriteJson(this.file, document)
    } catch (error: unknown) {
      this.logger.error('weixin: the state file %s could not be written: %s',
        this.file, error instanceof Error ? error.message : String(error))
    }
  }

  /** Enforce both retention caps in place. */
  private trim(): void {
    this.trimSeen()
    this.trimTokens()
  }

  /** Keep the deduplication list within `seenLimit` (the oldest ids leave first). */
  private trimSeen(): void {
    if (this.seen.size <= this.limits.seenLimit) return
    // A Set iterates in insertion order; the surplus is the oldest head.
    const surplus = this.seen.size - this.limits.seenLimit
    let dropped = 0
    for (const id of this.seen) {
      if (dropped >= surplus) break
      this.seen.delete(id)
      dropped += 1
    }
  }

  /** Keep the context credentials within `contextLimit` (the FIFO head leaves first). */
  private trimTokens(): void {
    while (this.order.length > this.limits.contextLimit) {
      const evicted = this.order.shift()
      if (evicted !== undefined) this.tokens.delete(evicted)
    }
  }
}
