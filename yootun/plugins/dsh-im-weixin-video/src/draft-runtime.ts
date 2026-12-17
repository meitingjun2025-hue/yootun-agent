/**
 * 微信视频草稿的恢复、保存与清除运行时端口：宿主工具与装配层经它把持久化
 * 草稿行接入原会话。恢复按原会话精确核对会话 id、代次、唯一可写主绑定、机器
 * 人、专用预设与完整归属材料，缺证据或漂移不读旧素材、不采纳、不覆盖；采纳
 * 经 {@link DraftBook.adoptRestored}，展示资格一律撤销，恢复结论带失效槽位
 * 与展示号供宿主单独提示。保存锁定保存时刻的会话归属，身份漂移后不得给新
 * 所有者保存旧稿；同会话保存按序排队，每次保存以排队时刻的最新内存稿为准，
 * 迟到的旧保存不覆盖新版本。清除按当前会话当前代次定位行键，旧代次与新稿
 * 不受影响。恢复按会话合并：启动批量恢复与首次工具访问共享同一结算，进程内
 * 成功恢复至多一次；重置即作废该会话的恢复资格，进行中的恢复在采纳前复核。
 * 同会话保存与清除共用一条按请求顺序的会话队列，清除不得越过先入队的保存。
 * 全链可等待；卸载排空在途恢复、保存与清除后再关闭草稿持久化面。读入失败或
 * 介质写失败按存储故障拒绝，不当成空草稿也不盲写介质。
 * @module
 */
import type { ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { DraftBook, SessionDraft } from './draft.ts'
import { encodeDraftRecord, restoreDraft, type DraftOwnershipEvidence, type DraftRecoveryPorts, type LostDraftItem } from './draft-recovery.ts'
import type { DraftPersister } from './draft-store.ts'
import { ownershipMatchesOf, sessionOwnershipOf } from './operation-store.ts'

/** 草稿运行时的装配入参。 */
export interface WeixinVideoDraftRuntimeOptions {
  /** 会话草稿账本；恢复采纳与保存读取经它进行。 */
  readonly drafts: DraftBook
  /** 草稿持久化面；运行时不创建存储，卸载时经 {@link WeixinVideoDraftRuntime.dispose} 排空。 */
  readonly persister: DraftPersister
  /** 会话记录解析面；装配层在构造后经 provideSessionFaces 注入也可。 */
  readonly sessionRecordOf?: (sessionId: string) => ImSessionRecord | undefined
  /** 专用 preset id；恢复与保存裁决用它排除非本预设的会话，缺席时不核对预设。 */
  readonly agentPreset?: string
  /** 可注入告警日志；意外失败与读入失败的脱敏诊断经它报告。 */
  readonly logger?: { warn(message: string): void }
  /** 可注入时钟；保存时刻取值。 */
  readonly now?: () => number
}

/** 一次草稿恢复的稳定结果：核对通过的草稿与失效项，或明确的拒绝原因。 */
export type DraftRestoreResult =
  | { readonly ok: true; readonly draft: SessionDraft; readonly lost: readonly LostDraftItem[]; readonly templateMissing: boolean }
  | {
    readonly ok: false
    readonly reason:
    | 'unavailable'
    | 'ports_missing'
    | 'storage'
    | 'identity'
    | 'no_evidence'
    | 'no_persisted_draft'
    | 'bad_payload'
    | 'unknown_format'
    | 'session_mismatch'
    | 'superseded'
  }

/** 一次草稿保存的稳定结果。 */
export type DraftSaveResult =
  | { readonly ok: true; readonly draftId: string; readonly revision: number }
  | { readonly ok: false; readonly reason: 'unavailable' | 'storage' | 'identity' }

/** 一次草稿行清除的稳定结果。 */
export type DraftClearResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'unavailable' | 'storage' | 'identity' }

/** 批量恢复的稳定汇总：读入失败不是空结果，按存储故障整批拒绝。 */
export type DraftRestoreAllSummary =
  | { readonly ok: true; readonly results: ReadonlyMap<string, DraftRestoreResult> }
  | { readonly ok: false; readonly reason: 'unavailable' | 'storage' }

/**
 * 从唯一可写主绑定聊天键解析机器人 id：`weixin:<botId>|<chatId>` 的 botId 段。
 * 与启动恢复裁决的解析同口径。
 * @param chat - 主绑定聊天键。
 * @returns 机器人 id；无法解析时为 undefined。
 */
function writableHomeBotIdOf(chat: string): string | undefined {
  const prefix = 'weixin:'
  const bot = chat.split('|')[0] ?? ''
  return bot.startsWith(prefix) ? bot.slice(prefix.length) : undefined
}

/**
 * 草稿恢复与保存的会话身份裁决：返回记录必须仍是请求的会话本身（不沿会话链
 * 借父身份），专用预设按配置核对，且存在唯一的可写主绑定并可从中解析机器人
 * id。任一不成立按身份漂移处置。
 * @param session - 当前宿主会话记录。
 * @param sessionId - 请求的托管会话 id。
 * @param agentPreset - 专用 preset id；缺席时跳过预设核对。
 * @returns 唯一可写主聊天与机器人 id；身份不可核实时为 undefined。
 */
function draftIdentityVerdictOf(
  session: ImSessionRecord,
  sessionId: string,
  agentPreset: string | undefined,
): { readonly homeChat: string; readonly botId: string } | undefined {
  if (String(session.sessionId) !== sessionId) return undefined
  if (agentPreset !== undefined && session.composition.agentPreset !== agentPreset) return undefined
  const homes = session.bindings.filter(binding => binding.home === true && binding.writable)
  const home = homes.length === 1 ? homes[0] : undefined
  if (home === undefined) return undefined
  const botId = writableHomeBotIdOf(home.chat)
  if (botId === undefined) return undefined
  return { homeChat: home.chat, botId }
}

/**
 * 草稿运行时端口；由根服务在接入草稿持久化面时装配并持有，index 与 tools 经
 * 根服务的端口成员调用。全部入口返回稳定结果，不向调用方抛出。
 */
export class WeixinVideoDraftRuntime {
  readonly #drafts: DraftBook
  readonly #persister: DraftPersister
  readonly #logger: { warn(message: string): void } | undefined
  readonly #agentPreset: string | undefined
  readonly #now: () => number
  /** 在途恢复、保存与清除；卸载排空等待它们收场。 */
  readonly #inFlight = new Set<Promise<unknown>>()
  /** 按会话合并的恢复结算；成功保留（进程内至多恢复一次），失败移除可重试。 */
  readonly #restores = new Map<string, Promise<DraftRestoreResult>>()
  /** 同会话保存与清除的排队链尾；两类操作在前一次之后按请求顺序执行。 */
  readonly #opTails = new Map<string, Promise<unknown>>()
  /** 已被重置作废的会话；进行中的恢复在采纳前复核。 */
  readonly #invalidated = new Set<string>()
  /** 首次读入的共享结算；失败留在结算上，端口按存储故障拒绝。 */
  #loadSettled?: Promise<{ loaded: number; displaced: number }>
  /** 读入已失败；此后恢复、保存与清除一律拒绝，不把介质当空表。 */
  #loadFailed = false
  /** 卸载的共享结算；并发卸载等待同一次排空。 */
  #disposeSettled?: Promise<void>
  #disposed = false
  /** 会话记录解析面；装配层可在构造后覆盖。 */
  #sessionRecordOf: ((sessionId: string) => ImSessionRecord | undefined) | undefined

  /**
   * @param options - 账本、持久化面与会话身份面。
   */
  constructor(options: WeixinVideoDraftRuntimeOptions) {
    this.#drafts = options.drafts
    this.#persister = options.persister
    this.#logger = options.logger
    this.#agentPreset = options.agentPreset
    this.#now = options.now ?? Date.now
    this.#sessionRecordOf = options.sessionRecordOf
  }

  /**
   * 覆盖会话记录解析面；装配层在 faces 就绪后调用，缺席成员保留旧值。
   * @param faces - 会话记录解析面。
   * @returns nothing。
   */
  provideSessionFaces(faces: { sessionRecordOf?(sessionId: string): ImSessionRecord | undefined }): void {
    if (faces.sessionRecordOf !== undefined) this.#sessionRecordOf = faces.sessionRecordOf
  }

  /**
   * 读入持久化草稿行；首次调用建立共享结算，重复调用合并为同一次扫描。读入
   * 失败向上抛出：调用方告警收场，端口此后按存储故障拒绝，不当成空表。
   * @returns 载入与被隔离的草稿行数。
   */
  load(): Promise<{ loaded: number; displaced: number }> {
    this.#loadSettled ??= this.#persister.load()
    return this.#loadSettled
  }

  /**
   * 恢复一个会话的持久化草稿：等草稿读入结算后按原会话精确核对身份与归属
   * 证据，通过则恢复草稿并收入账本（展示资格撤销），失效槽位与展示号随结论
   * 返回。按会话合并：进行中或已成功的恢复共享同一结算，进程内成功至多一次；
   * 重置作废后返回 `superseded`，失败（含存储故障）可重试。
   * @param sessionId - 托管会话 id。
   * @param ports - 暂存与模板核对端口；由工具宿主提供。
   * @returns 恢复结果。
   */
  restore(sessionId: string, ports?: DraftRecoveryPorts): Promise<DraftRestoreResult> {
    const merged = this.#restores.get(sessionId)
    if (merged !== undefined) return merged
    const promise = this.#track(() => this.#restoreOnce(sessionId, ports))
    this.#restores.set(sessionId, promise)
    // 失败的结算移出合并表：存储故障等失败允许调用方重试；成功保留，保证同
    // 会话在进程内至多恢复一次，不覆盖恢复后的本地新稿。
    void promise.then(result => {
      if (!result.ok && this.#restores.get(sessionId) === promise) this.#restores.delete(sessionId)
    })
    return promise
  }

  /**
   * 批量恢复全部健康草稿行对应的会话：逐会话走 {@link WeixinVideoDraftRuntime.restore}
   * 的身份核对与合并语义，身份漂移、缺证据或已作废的会话拒绝而不影响其余。
   * 草稿读入失败时整批按存储故障拒绝，不把介质当空表。
   * @param ports - 暂存与模板核对端口。
   * @returns 批量恢复汇总；成功时带每个出现过的会话 id 的恢复结果。
   */
  async restoreAll(ports?: DraftRecoveryPorts): Promise<DraftRestoreAllSummary> {
    if (this.#disposed) return { ok: false, reason: 'unavailable' }
    if (!await this.#loadReady()) return { ok: false, reason: 'storage' }
    const sessionIds = [...new Set(this.#persister.all().map(record => record.sessionId))]
    const results = await Promise.all(sessionIds.map(async sessionId => [sessionId, await this.restore(sessionId, ports)] as const))
    return { ok: true, results: new Map(results) }
  }

  /**
   * 保存一个会话的当前内存草稿：等草稿读入结算后锁定保存时刻的会话身份与
   * 归属材料，快照在入队时固定；身份漂移后拒绝保存，不给新所有者保存旧稿。
   * 同会话保存按序排队，每次保存以排队时刻的最新内存稿为准，迟到的旧保存
   * 不会覆盖排队更晚的新版本。介质写失败按存储故障拒绝，内存稿保留。卸载
   * 前已调用的保存随卸载排空落地；卸载后的新调用拒绝。
   * @param sessionId - 托管会话 id。
   * @returns 保存结果。
   */
  save(sessionId: string): Promise<DraftSaveResult> {
    // 卸载前已调用的保存标记为随排空落地：排队链尾的执行晚于 dispose 调用
    // 时仍照常保存，卸载排空等待该链尾。
    const liveness = this.#disposed ? 'disposed' : 'live'
    return this.#enqueue(sessionId, () => this.#track(() => this.#saveOnce(sessionId, liveness)))
  }

  /**
   * 清除一个会话当前代次的持久化草稿行：行键按当前会话记录的代次定位，旧
   * 代次的行不受影响；行缺席幂等成功，坏行由持久化面的既有治理拒绝并保留
   * 原行。会话记录缺席或返回记录不是原会话本身时不删行。同会话清除排在保
   * 存队列之后按请求顺序执行，不越过先入队的保存；卸载前已调用的清除随卸
   * 载排空执行，卸载后的新调用拒绝。
   * @param sessionId - 托管会话 id。
   * @returns 清除结果。
   */
  clear(sessionId: string): Promise<DraftClearResult> {
    // 卸载前已调用的清除标记为随排空落地：清除若越队执行，会把先入队保存
    // 刚落的行留在介质上。
    const liveness = this.#disposed ? 'disposed' : 'live'
    return this.#enqueue(sessionId, () => this.#track(() => this.#clearOnce(sessionId, liveness)))
  }

  /**
   * 清除一个已被会话重置替换的旧代次草稿行：行键按调用方给出的 `(会话 id,
   * 旧代次)` 精确定位。会话重置事件在宿主换代落盘后才发出，此刻旧会话记录
   * 已不可查（{@link WeixinVideoDraftRuntimeOptions.sessionRecordOf} 读不到
   * 旧代次），身份材料就取自事件负载的旧记录本身——id 与代次的配对由宿主
   * 权威给出，不再另行核对。行缺席幂等成功，坏行由持久化面的既有治理拒绝
   * 并保留原行；任务记录不受影响。队列与排空语义同 {@link WeixinVideoDraftRuntime.clear}。
   * @param sessionId - 被替换的旧托管会话 id。
   * @param generation - 被替换的旧代次。
   * @returns 清除结果。
   */
  clearAt(sessionId: string, generation: number): Promise<DraftClearResult> {
    const liveness = this.#disposed ? 'disposed' : 'live'
    return this.#enqueue(sessionId, () => this.#track(() => this.#clearGenerationOnce(sessionId, generation, liveness)))
  }

  /**
   * 作废一个会话的恢复资格：重置会话时调用。进行中的恢复在采纳前复核作废
   * 标记，已缓存的恢复结论一并丢弃，之后的恢复按 `superseded` 拒绝，不复活
   * 已被重置的稿。
   * @param sessionId - 托管会话 id。
   * @returns nothing。
   */
  invalidate(sessionId: string): void {
    this.#invalidated.add(sessionId)
    this.#restores.delete(sessionId)
  }

  /**
   * 卸载：停止接新调用，等待全部在途恢复、保存与清除连同卸载前已调用的会话
   * 操作链尾收场后关闭草稿持久化面（排空挂起写入）。多次调用共享同一次排空。
   * @returns 排空结算。
   */
  dispose(): Promise<void> {
    this.#disposed = true
    this.#restores.clear()
    const opTails = [...this.#opTails.values()]
    this.#opTails.clear()
    this.#disposeSettled ??= this.#drain(opTails)
    return this.#disposeSettled
  }

  /** 执行唯一一次卸载排空；在途工作与会话操作链尾收场后再关闭持久化面。 */
  async #drain(opTails: readonly Promise<unknown>[]): Promise<void> {
    const pending = [...this.#inFlight, ...opTails]
    if (pending.length > 0) await Promise.allSettled(pending)
    await this.#persister.dispose()
  }

  /**
   * 把一次恢复、保存或清除登记为在途：卸载排空等待它收场。各入口主体自行把
   * 可预期故障折算为稳定结果，本包装不再改写结算。
   * @param work - 要执行的工作。
   * @returns 工作的结算。
   */
  #track<T>(work: () => Promise<T>): Promise<T> {
    const promise = work()
    this.#inFlight.add(promise)
    return promise.finally(() => { this.#inFlight.delete(promise) })
  }

  /**
   * 把一次保存或清除挂到会话操作队列的尾部：同会话的操作按请求顺序执行，清
   * 除不得越过先入队的保存。链尾结算后自清理——仅当它仍是当前条目时移除，
   * 已完成的链尾不无界留存；后继操作入队后由后继条目自清，不同会话互不影响。
   * @param sessionId - 托管会话 id。
   * @param work - 要执行的队列主体。
   * @returns 主体的结算。
   */
  #enqueue<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#opTails.get(sessionId) ?? Promise.resolve()
    const promise = previous.then(work)
    const tail = promise.then(() => undefined, () => undefined)
    this.#opTails.set(sessionId, tail)
    void tail.then(() => {
      if (this.#opTails.get(sessionId) === tail) this.#opTails.delete(sessionId)
    })
    return promise
  }

  /** 读入是否已就绪：读入失败后为 false。卸载检查由各入口的存活裁决负责。 */
  async #loadReady(): Promise<boolean> {
    if (this.#loadFailed) return false
    try {
      await this.load()
      return true
    } catch {
      this.#loadFailed = true
      return false
    }
  }

  /** 恢复的主体：身份与证据核对、恢复裁决、作废复核与采纳。 */
  async #restoreOnce(sessionId: string, ports?: DraftRecoveryPorts): Promise<DraftRestoreResult> {
    if (this.#disposed) return { ok: false, reason: 'unavailable' }
    if (ports === undefined) return { ok: false, reason: 'ports_missing' }
    if (!await this.#loadReady()) return { ok: false, reason: 'storage' }
    const identity = this.#identityOf(sessionId)
    if (identity === undefined) return { ok: false, reason: 'identity' }
    const record = this.#persister.of(sessionId, identity.generation)
    if (record === undefined) return { ok: false, reason: 'no_persisted_draft' }
    // 缺任一归属证据成分的旧行无裁决依据：不读旧素材、不采纳、不改写介质。
    if (record.homeChat === undefined || record.botId === undefined || record.ownership === undefined) {
      return { ok: false, reason: 'no_evidence' }
    }
    if (record.homeChat !== identity.homeChat || record.botId !== identity.botId || !ownershipMatchesOf(record.ownership, identity.session)) {
      return { ok: false, reason: 'identity' }
    }
    let outcome: Awaited<ReturnType<typeof restoreDraft>>
    try {
      outcome = await restoreDraft(record, { sessionId, generation: identity.generation }, ports)
    } catch (error: unknown) {
      // 暂存核对端口的意外失败按存储故障拒绝：不把核对中断当成素材全部失效。
      this.#logger?.warn(`yootun-im-weixin-video: draft restore staging check failed (${error instanceof Error ? error.name : 'UnknownError'})`)
      return { ok: false, reason: 'storage' }
    }
    if (!outcome.ok) return { ok: false, reason: outcome.reason }
    // 暂存核对期间可能已被重置或换代：采纳前按最新读数复核，不复活已重置
    // 或已换代会话的旧稿。
    if (this.#invalidated.has(sessionId)) return { ok: false, reason: 'superseded' }
    if (this.#disposed || !this.#generationUnchangedOf(sessionId, identity.generation)) return { ok: false, reason: 'identity' }
    this.#drafts.adoptRestored(sessionId, outcome.draft)
    return { ok: true, draft: outcome.draft, lost: outcome.lost, templateMissing: outcome.templateMissing }
  }

  /** 保存的主体：身份锁定、既有行归属核对、快照固化与受控写盘。 */
  async #saveOnce(sessionId: string, liveness: 'live' | 'disposed'): Promise<DraftSaveResult> {
    if (this.#disposed && liveness !== 'live') return { ok: false, reason: 'unavailable' }
    if (!await this.#loadReady()) return { ok: false, reason: 'storage' }
    // 读入结算后到写盘入队之间不插入 await：身份、既有行归属、归属材料与草
    // 稿快照在同一同步段内固化，入队后的改动不进入介质。
    const identity = this.#identityOf(sessionId)
    if (identity === undefined) return { ok: false, reason: 'identity' }
    // 同代次既有行归属另一身份（主聊天、机器人或归属材料任一不同）时不尝试
    // 写：不给新所有者保存旧稿，原行保持待处置，持久化面的同项拒绝作保底。
    const existing = this.#persister.of(sessionId, identity.generation)
    if (existing !== undefined
      && existing.homeChat !== undefined && existing.botId !== undefined && existing.ownership !== undefined
      && (existing.homeChat !== identity.homeChat || existing.botId !== identity.botId || !ownershipMatchesOf(existing.ownership, identity.session))) {
      return { ok: false, reason: 'identity' }
    }
    const draft = this.#drafts.of(sessionId)
    const evidence: DraftOwnershipEvidence = {
      homeChat: identity.homeChat,
      botId: identity.botId,
      ownership: sessionOwnershipOf(identity.session),
    }
    try {
      await this.#persister.put(encodeDraftRecord(sessionId, identity.generation, draft, this.#now(), evidence))
    } catch (error: unknown) {
      // 写盘与载荷校验失败都按存储故障拒绝：内存稿保留，不当成空草稿。
      this.#logger?.warn(`yootun-im-weixin-video: draft save failed (${error instanceof Error ? error.name : 'UnknownError'})`)
      return { ok: false, reason: 'storage' }
    }
    return { ok: true, draftId: draft.draftId, revision: draft.revision }
  }

  /** 清除的主体：按当前代次定位行键并交持久化面按既有坏行治理删除。 */
  async #clearOnce(sessionId: string, liveness: 'live' | 'disposed'): Promise<DraftClearResult> {
    if (this.#disposed && liveness !== 'live') return { ok: false, reason: 'unavailable' }
    if (!await this.#loadReady()) return { ok: false, reason: 'storage' }
    const session = this.#sessionRecordOf?.(sessionId)
    if (session === undefined || String(session.sessionId) !== sessionId) return { ok: false, reason: 'identity' }
    return await this.#removeRow(sessionId, session.generation)
  }

  /** 重置清除的主体：旧记录已不可查，按宿主事件给出的旧代次精确定位行键。 */
  async #clearGenerationOnce(sessionId: string, generation: number, liveness: 'live' | 'disposed'): Promise<DraftClearResult> {
    if (this.#disposed && liveness !== 'live') return { ok: false, reason: 'unavailable' }
    if (!await this.#loadReady()) return { ok: false, reason: 'storage' }
    return await this.#removeRow(sessionId, generation)
  }

  /** 按既定行键交持久化面删除：行缺席幂等成功，写失败折算为存储故障并告警。 */
  async #removeRow(sessionId: string, generation: number): Promise<DraftClearResult> {
    try {
      await this.#persister.remove(sessionId, generation)
    } catch (error: unknown) {
      this.#logger?.warn(`yootun-im-weixin-video: draft clear failed (${error instanceof Error ? error.name : 'UnknownError'})`)
      return { ok: false, reason: 'storage' }
    }
    return { ok: true }
  }

  /** 会话身份的完整裁决：记录存在、id 精确一致，并经预设、唯一可写主与机器人解析。 */
  #identityOf(sessionId: string): { readonly session: ImSessionRecord; readonly generation: number; readonly homeChat: string; readonly botId: string } | undefined {
    const session = this.#sessionRecordOf?.(sessionId)
    if (session === undefined) return undefined
    const identity = draftIdentityVerdictOf(session, sessionId, this.#agentPreset)
    if (identity === undefined) return undefined
    return { session, generation: session.generation, ...identity }
  }

  /** 采纳前的代次复核：会话记录仍存在且代次未前进才采纳。 */
  #generationUnchangedOf(sessionId: string, generation: number): boolean {
    const session = this.#sessionRecordOf?.(sessionId)
    return session !== undefined && String(session.sessionId) === sessionId && session.generation === generation
  }
}
