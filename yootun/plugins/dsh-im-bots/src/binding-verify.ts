/**
 * 绑定登记核对标记（实施单 F05）：本地提交成功、远端回执未核实的写操作在
 * `binding-verifications.json` 下的最小持久化标记。只存不可逆目标摘要、平台、
 * 动作、本地顺序与记录时间；请求体、installId、凭据、端点与任何可执行的解绑
 * 指令永不落盘。标记只用于设置页的「登记待核对」提示，不是重发队列——重启后
 * 恢复的条目只提示、不自动重放。内存 Map 是权威投影，落盘是它的原子镜像；
 * 全部写经同一串行链原子替换，损坏降级为空并置 `degraded`（通用核对提示）；
 * 首次读取失败后盘上文件视为不可识别（损坏、更新版本或读取故障），此后只保留
 * 原文件不覆写——里面的待核对证据只是无法解析，不能被后续写入静默丢弃——降级
 * 因此随文件持续到下一次进程重新读取。
 * @module
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteJson, runInRootQueue } from '@yootun/dsh-workbench-host-kit'

/**
 * 核对标记文件结构版本。v2 起 `target` 摘要覆盖完整三元组（安装标识、平台、
 * 主体）：更换安装身份是另一个核对目标。v1 文件（摘要只有平台与主体）按版本
 * 不符降级为通用核对提示，不猜测旧值的对应关系。
 */
export const VERIFICATION_VERSION = 2

/**
 * The verification-mark file path under one IM state directory.
 * @param dir - the directory {@link imHomeDir} resolved.
 * @returns the absolute file path.
 */
export function verificationsPath(dir: string): string {
  return join(dir, 'binding-verifications.json')
}

/**
 * The irreversible target digest of one binding: the first 16 hex characters of
 * `sha256(installId NUL platform NUL appId)`. The NUL separators keep two
 * distinct triples from colliding, and a fixed-length hex digest never carries
 * the raw principal, the install id, or any separator-joined reconstruction
 * into logs, wire payloads or the persisted file. The full triple is the
 * target: the same platform and principal under a different installation
 * identity is a different binding, and one identity's receipt must never
 * settle another identity's pending mark.
 * @param installId - the harness-home-scoped anonymous installation id.
 * @param platform - platform id of the adapter catalog.
 * @param appId - the platform principal of the binding.
 * @returns the digest.
 */
export function targetDigestOf(installId: string, platform: string, appId: string): string {
  return createHash('sha256').update(`${installId}\u0000${platform}\u0000${appId}`, 'utf8').digest('hex').slice(0, 16)
}

/** The write operation whose remote receipt is unverified. */
export type VerificationAction = 'bind' | 'unbind'

/** One pending-verification row of the status route (`bindingVerifications[]`). */
export interface ImBindingVerificationRow {
  /** Platform id (the status route's existing vocabulary). */
  platform: string
  /** Irreversible target digest; never the raw principal. */
  target: string
  /** The unverified operation. */
  action: VerificationAction
  /** ISO 8601 time the mark was written. */
  recordedAt: string
}

/** One ledger entry; the in-memory face also knows whether a restart restored it. */
export interface VerificationEntry extends ImBindingVerificationRow {
  /** Process-unique ledger id (the reporter's clear handle). */
  id: string
  /** The caller-assigned monotonic local order; persists across restarts. */
  seq: number
  /** Whether the entry came back from a previous process (never persisted). */
  restored: boolean
}

/** One persisted row (the in-memory-only fields are stripped). */
interface StoredRow extends ImBindingVerificationRow {
  seq: number
}

/** The persisted document. */
interface VerificationFile {
  schemaVersion: typeof VERIFICATION_VERSION
  entries: StoredRow[]
}

/**
 * Whether one unknown value is the fixed-shape `target` digest (16 lowercase
 * hex characters) that {@linkcode targetDigestOf} emits.
 * @param value - the unknown value.
 * @returns whether the digest shape matches.
 */
function isTargetDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{16}$/u.test(value)
}

/**
 * Parse one verification document (wire boundary: the file may have been edited
 * by hand or written by another version).
 * @param raw - the file content.
 * @returns the restored rows in stored order.
 * @throws when the document or any row is malformed.
 */
export function parseVerifications(raw: string): StoredRow[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error: unknown) {
    throw new Error(`yootun-im-bots: binding-verifications.json is not valid JSON (${String((error as Error)?.name ?? 'error')})`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('yootun-im-bots: binding-verifications.json is not a JSON object')
  }
  const document = parsed as Record<string, unknown>
  if (document.schemaVersion !== VERIFICATION_VERSION) {
    throw new Error(`yootun-im-bots: binding-verifications.json carries schemaVersion ${String(document.schemaVersion)}, expected ${String(VERIFICATION_VERSION)}`)
  }
  const source = document.entries
  if (!Array.isArray(source)) {
    throw new Error('yootun-im-bots: binding-verifications.json carries no entries array')
  }
  const rows: StoredRow[] = []
  for (const item of source) {
    if (typeof item !== 'object' || item === null) {
      throw new Error('yootun-im-bots: binding-verifications.json carries a non-object entry')
    }
    const entry = item as Record<string, unknown>
    if (typeof entry.seq !== 'number' || !Number.isSafeInteger(entry.seq) || entry.seq < 0
      || typeof entry.platform !== 'string' || entry.platform.length === 0
      || !isTargetDigest(entry.target)
      || (entry.action !== 'bind' && entry.action !== 'unbind')
      || typeof entry.recordedAt !== 'string' || entry.recordedAt.length === 0) {
      throw new Error('yootun-im-bots: binding-verifications.json carries a malformed entry')
    }
    rows.push({
      seq: entry.seq,
      platform: entry.platform,
      target: entry.target,
      action: entry.action,
      recordedAt: entry.recordedAt,
    })
  }
  return rows
}

/** One addition the reporter receives back from {@linkcode BindingVerificationLedger.add}. */
export interface VerificationAddition {
  /** The ledger id the reporter later clears by. */
  id: string
  /** Resolves once the write attempt settled; never rejects (failures degrade). */
  persisted: Promise<void>
}

/**
 * The verification ledger: in-memory authority plus its atomically replaced
 * file mirror. Every mutation — the restart load, an addition's projection
 * insert with its order assignment, and every file write — takes the same
 * serial chain, so an addition that races the boot load is ordered behind it
 * instead of drawing an order that collides with a restored row.
 */
export class BindingVerificationLedger {
  /** Whether a read or write failed badly enough that pending marks may be lost. */
  degraded = false

  readonly #entries = new Map<string, VerificationEntry>()
  readonly #dir: string
  readonly #logError: (message: string, error: unknown) => void
  #chain: Promise<unknown> = Promise.resolve()
  /** The next local order to issue; `load()` moves it past every restored row. */
  #nextSeq = 1
  /**
   * Whether the first read left the on-disk mirror unidentifiable (unreadable,
   * foreign-version, or the read itself failed). Every later write is skipped so
   * the bytes on disk stay untouched: their verification evidence is lost to
   * parsing, not to an overwrite, and the degradation outlives the process
   * because the next load hits the same file.
   */
  #unreadableMirror = false

  /**
   * @param dir - the IM state directory.
   * @param logError - the error logger; it receives a self-contained message
   *   plus the error value (never a raw principal or a request body).
   */
  constructor(dir: string, logError: (message: string, error: unknown) => void) {
    this.#dir = dir
    this.#logError = logError
  }

  /**
   * Load the persisted marks of previous processes (call once at boot). A
   * missing file loads nothing; a corrupt or foreign-version file degrades to
   * an empty ledger with the degraded flag set — the pending checks of previous
   * processes cannot be claimed back, the file is kept byte-identical (its rows
   * may be readable to whatever wrote them), and every later write is skipped so
   * the degradation outlives the process instead of being overwritten clean by
   * an unrelated target's write. Additions called before the read settles
   * queue behind it and draw orders above the restored rows.
   * @returns the promise of the load settling (never rejects).
   */
  load(): Promise<void> {
    const task = this.#chain.then(async () => {
      let raw: string
      try {
        raw = await readFile(verificationsPath(this.#dir), 'utf8')
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        this.#unreadableMirror = true
        this.#degrade('reading the binding verification marks failed; pending checks of previous processes are not restored', error)
        return
      }
      let rows: StoredRow[]
      try {
        rows = parseVerifications(raw)
      } catch (error: unknown) {
        this.#unreadableMirror = true
        this.#degrade('the binding verification marks are unreadable; pending checks of previous processes are not restored', error)
        return
      }
      for (const row of rows) {
        const id = `v-${randomUUID()}`
        this.#entries.set(id, { ...row, id, restored: true })
      }
      this.#nextSeq = rows.reduce((max, row) => Math.max(max, row.seq), 0) + 1
    })
    this.#chain = task
    return task
  }

  /**
   * Record one pending write before it is dispatched (写前标未决). The entry
   * joins the serial chain — an addition racing the boot load projects after
   * it — and the reporter's dispatch awaits the returned promise, so no report
   * goes out before its mark is in the projection and the file attempt has
   * settled. A write failure degrades (the flag stays set for the process
   * lifetime) and never rejects — the report still goes out, the restart hint
   * is what may be lost.
   * @param input - the platform, target digest and action to mark.
   * @returns the addition with the clear handle and the persisted promise.
   */
  add(input: { platform: string; target: string; action: VerificationAction }): VerificationAddition {
    const id = `v-${randomUUID()}`
    const insertion = this.#chain.then(() => {
      const entry: VerificationEntry = {
        id,
        seq: this.#nextSeq++,
        platform: input.platform,
        target: input.target,
        action: input.action,
        recordedAt: new Date().toISOString(),
        restored: false,
      }
      this.#entries.set(id, entry)
    })
    this.#chain = insertion
    return { id, persisted: this.#write() }
  }

  /**
   * Drop the entries matching the predicate (in memory at once, in the file via
   * the serial chain).
   * @param matches - the predicate over the entries.
   * @returns the promise of the file replacement, or an already-resolved one
   *   when nothing matched.
   */
  clear(matches: (entry: VerificationEntry) => boolean): Promise<void> {
    let changed = false
    for (const [id, entry] of this.#entries) {
      if (!matches(entry)) continue
      this.#entries.delete(id)
      changed = true
    }
    if (!changed) return Promise.resolve()
    return this.#write()
  }

  /**
   * The pending rows in local order (`seq` ascending; the sort is stable, so
   * entries sharing an order keep their insertion or stored-file order).
   * @returns the projection rows.
   */
  project(): ImBindingVerificationRow[] {
    return [...this.#entries.values()]
      .sort((a, b) => a.seq - b.seq)
      .map(entry => ({
        platform: entry.platform,
        target: entry.target,
        action: entry.action,
        recordedAt: entry.recordedAt,
      }))
  }

  /** Whether any pending mark exists (the status route omits the empty field). */
  get pending(): boolean {
    return this.#entries.size > 0
  }

  /**
   * Whether a previous process left a pending mark on one target. Such a mark
   * counts as an unknown outcome: what happened to that write can no longer be
   * learned.
   * @param target - the target digest to look up.
   * @returns whether a restored pending mark exists.
   */
  hasRestored(target: string): boolean {
    for (const entry of this.#entries.values()) {
      if (entry.restored && entry.target === target) return true
    }
    return false
  }

  /**
   * Whether any pending mark — restored or current — sits on one target.
   * @param target - the target digest to look up.
   * @returns whether a pending mark exists.
   */
  hasPending(target: string): boolean {
    for (const entry of this.#entries.values()) {
      if (entry.target === target) return true
    }
    return false
  }

  /**
   * Wait for every queued write attempt to settle (plugin disposal).
   * @returns the promise of the serial chain's tail.
   */
  flush(): Promise<void> {
    return this.#chain.then(() => undefined, () => undefined)
  }

  /** Turn one read or write failure into the degraded mode with its error log. */
  #degrade(message: string, error: unknown): void {
    this.degraded = true
    this.#logError(`yootun-im-bots: ${message}`, error)
  }

  /**
   * Replace the whole file under the root write queue on the serial chain. The
   * in-memory projection is already updated; a failure only loses the restart
   * hints and sets the degraded flag. After an unreadable first read the write
   * is skipped entirely (see {@linkcode BindingVerificationLedger.load}).
   * @returns the promise of the write attempt.
   */
  #write(): Promise<void> {
    const next = this.#chain.then(async () => {
      // 首读失败后盘上镜像不可识别：保留原文件不覆写（损坏或异版内容里的待核对
      // 证据不能被静默丢弃），只维持降级。根因已在 load 记录，这里不再重复记日志。
      if (this.#unreadableMirror) {
        this.degraded = true
        return
      }
      try {
        await runInRootQueue(this.#dir, async () => {
          const ordered = [...this.#entries.values()].sort((a, b) => a.seq - b.seq)
          const file: VerificationFile = {
            schemaVersion: VERIFICATION_VERSION,
            entries: ordered.map(entry => ({
              seq: entry.seq,
              platform: entry.platform,
              target: entry.target,
              action: entry.action,
              recordedAt: entry.recordedAt,
            })),
          }
          await atomicWriteJson(verificationsPath(this.#dir), file)
        })
      } catch (error: unknown) {
        this.#degrade('writing the binding verification marks failed; pending checks may not survive a restart', error)
      }
    })
    this.#chain = next
    return next
  }
}
