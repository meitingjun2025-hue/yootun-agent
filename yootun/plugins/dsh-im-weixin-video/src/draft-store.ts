/**
 * 微信视频草稿的持久化面：与操作账本共用 `yootun_weixin_video` 域版本 1 的
 * `sessions` 表与同一信封。草稿行键由实际 `sessionId + generation` 派生，与
 * `operationId`（UUID）键域结构互斥。行类型按业务载荷结构判别，不按键前缀
 * ——挪位行留在原键上，由各自归属面按原有语义治理。读入只装载荷合法且键
 * 与载荷身份一致的草稿行；损坏、格式未知或身份错位的行留住原行、告警隔离，
 * 同键写入与显式清除拒绝并抛错（坏行待人工处置）。写入与显式清除按会话排
 * 队，读取返回快照；介质写失败原样抛给调用方供域闩停写。本面不另建域、不
 * 安排后台调度。
 * @module
 */
import { createHash } from 'node:crypto'
import type { DraftRecord } from './draft-recovery.ts'
import { draftRecordOf, draftRecordSchema } from './draft-recovery.ts'
import type { OperationOwnership } from './operation-store.ts'

/** 存储域行的外层信封格式标识；操作记录与草稿记录共用。 */
export const OPERATION_ENVELOPE_FORMAT = 'yootun-weixin-video.operations' as const

/** 存储域行的外层信封版本；操作记录与草稿记录共用。 */
export const OPERATION_ENVELOPE_VERSION = 1 as const

/** 存储域行的外层信封；内层业务载荷序列化在 `payload` 里，逐行按版本解析。 */
export interface OperationEnvelope {
  /** 信封格式标识。 */
  readonly format: typeof OPERATION_ENVELOPE_FORMAT
  /** 信封版本。 */
  readonly version: typeof OPERATION_ENVELOPE_VERSION
  /** 序列化的业务载荷（一条操作或草稿记录 JSON）。 */
  readonly payload: string
}

/** 判断一个值是否为普通对象。 */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 坏行告警与拒绝用的行标识：行键摘要前 16 位十六进制。操作行键与草稿行键共
 * 用本摘要；行键由会话 id 或操作意图派生，告警与错误消息不得泄漏原会话、原
 * 行键或载荷内容，摘要只供人工对账比对。
 * @param key - 域行的存储键。
 * @returns 该行的稳定脱敏标识。
 */
export function rowDigestOf(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

/**
 * 比对两份草稿记录的归属证据是否全项一致：主聊天、机器人 id 与归属材料四成
 * 分。任一侧缺席即不一致——无归属证据不推定相同，不同归属的稿不得覆盖同代
 * 次的原行。
 * @param existing - 介质上既有行的归属证据。
 * @param incoming - 待写入行的归属证据。
 * @returns 全项一致时为 true。
 */
function draftOwnershipEvidenceSameOf(existing: DraftRecord, incoming: DraftRecord): boolean {
  return existing.homeChat === incoming.homeChat
    && existing.botId === incoming.botId
    && ownershipMaterialsSameOf(existing.ownership, incoming.ownership)
}

/**
 * 比对两份归属材料是否全项一致；任一侧缺席即不一致。
 * @param left - 既有归属材料。
 * @param right - 待比对归属材料。
 * @returns 全项一致时为 true。
 */
function ownershipMaterialsSameOf(left: OperationOwnership | undefined, right: OperationOwnership | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.ownerDigest === right.ownerDigest
    && left.cwdDigest === right.cwdDigest
    && left.keyDigest === right.keyDigest
    && left.agentPreset === right.agentPreset
}

/**
 * 判断一个解析后的载荷是否为草稿记录：没有可核实的 `operationId`，没有
 * `phase`、`spec`、`confirmationMessageKey` 等操作业务成分，且有非空字符串
 * `draftId`。操作 ID 损坏（缺失、空串、null、非字符串）的操作行仍带操作业务
 * 成分，归操作账本面的坏行隔离治理，不得按草稿跳过——跳过会丢掉原稿与原
 * 确认键的防重墓碑依据。判别只看载荷结构，不看行键——挪到草稿键上的操作行
 * 与挪到操作键上的草稿行都因此留在各自归属面的隔离语义内。
 * @param raw - 载荷解析结果。
 * @returns 该载荷应归草稿面治理时为 true。
 */
export function isDraftPayloadOf(raw: unknown): boolean {
  if (!isJsonObject(raw)) return false
  if (typeof raw.operationId === 'string' && raw.operationId !== '') return false
  if ('operationId' in raw || 'phase' in raw || 'spec' in raw || 'confirmationMessageKey' in raw) return false
  return typeof raw.draftId === 'string' && raw.draftId.trim() !== ''
}

/**
 * 草稿行的存储键：由实际会话 id 与代次派生，代次前进即换行；会话 id 经百
 * 分号编码保证派生为单射。`draft:` 前缀与 `operationId` 的 UUID 键域结构
 * 互斥，两个持久化面不会寻址到同一行。
 * @param sessionId - 托管会话 id。
 * @param generation - 会话代次。
 * @returns 该会话代次的草稿行键。
 */
export function draftRowKeyOf(sessionId: string, generation: number): string {
  return `draft:${encodeURIComponent(sessionId)}:${generation}`
}

/** 草稿面消费的域表成员面；与生产域 `sessions` 表的读写形态一致。 */
export interface DraftRowTable {
  /** 遍历全部行；启动读入使用。 */
  entries(): IterableIterator<[string, OperationEnvelope]>
  /** 读取一行。 */
  get(key: string): OperationEnvelope | undefined
  /** 写入一行。 */
  put(key: string, value: OperationEnvelope): Promise<void>
  /** 删除一行。 */
  delete(key: string): Promise<boolean>
}

/**
 * 草稿的持久化面；由 {@link createDraftPersister} 装配，与操作账本共用同一
 * 域、表、信封与写主凭据，调用方在卸载时 {@link DraftPersister.dispose}。
 */
export interface DraftPersister {
  /**
   * 读入全部草稿行建立内存正本；启动恢复在首次读取前调用一次，重复调用与
   * 首次共享同一结算。载荷损坏、格式未知或键与载荷身份错位的草稿行告警隔
   * 离、留住原行；操作载荷行与载荷不可解析的行跳过，归操作账本面治理。
   * @returns 载入与被隔离的草稿行数。
   */
  load(): Promise<{ loaded: number; displaced: number }>
  /**
   * 读取一个会话代次的草稿记录快照；改动返回值不影响正本与介质。
   * @param sessionId - 托管会话 id。
   * @param generation - 会话代次。
   * @returns 草稿记录快照；该会话代次没有健康草稿行时为 undefined。
   */
  of(sessionId: string, generation: number): DraftRecord | undefined
  /**
   * 枚举全部健康草稿行的记录快照：只含载荷合法且键身份一致的纯草稿行（没有
   * 操作记录），损坏、格式未知或身份错位的行在读入时已隔离、不出现在枚举里。
   * 每条都是独立快照，改动不影响正本与介质；首次读入前返回空列表。
   * @returns 全部健康草稿行快照。
   */
  all(): DraftRecord[]
  /**
   * 保存一份草稿记录（入参须为 `encodeDraftRecord` 的产物）；内容在入队时刻
   * 固定为快照，调用方此后的改动不进入介质与正本。写入与同会话的其他写入、
   * 清除按会话排队。既有行损坏、格式未知、身份错位、占据着操作载荷或归属证
   * 据与本稿不同（所有者、稳定键、工作区、预设、机器人、主聊天任一不同，含
   * 一侧缺席）时拒绝覆盖并抛错，原行保留待人工处置；介质写失败原样抛出，内
   * 存正本不变。
   * @param record - 草稿记录。
   * @returns nothing。
   * @throws 既有行待人工处置，或介质写入失败时原样抛出。
   */
  put(record: DraftRecord): Promise<void>
  /**
   * 显式清除一个会话代次的草稿行；与同会话的其他写入按会话排队。行缺席幂
   * 等成功；行损坏、错位或占据操作载荷时拒绝并抛错，原行保留待人工处置。
   * @param sessionId - 托管会话 id。
   * @param generation - 会话代次。
   * @returns nothing。
   * @throws 既有行待人工处置，或介质删除失败时原样抛出。
   */
  remove(sessionId: string, generation: number): Promise<void>
  /**
   * 立即停止接新写入与清除（之后的调用以错误拒绝），排空全部会话队列——此前
   * 已排队的写入与清除照常落地——再清内存正本；并发调用共享同一次排空。
   */
  dispose(): Promise<void>
}

/** 草稿面的装配入参。 */
export interface DraftStoreOptions {
  /** 告警日志；被隔离的草稿行经它报告。 */
  readonly logger: { warn(message: string): void }
  /** 已打开的 `sessions` 表句柄。 */
  readonly table: DraftRowTable
}

/** 会话单写队列的队尾条目；挂起中的队列不得被清理移除。 */
interface SessionQueueTail {
  /** 当前队尾；同会话的后续写入按序链接其后。 */
  readonly tail: Promise<unknown>
  /** 队尾已结算且仍是当前条目；清理只移除已结算的条目。 */
  settled: boolean
}

/** 草稿持久化面的域表实现：内存正本由显式读入建立，写入写穿介质。 */
class DraftStore implements DraftPersister {
  readonly #records = new Map<string, DraftRecord>()
  readonly #sessionQueues = new Map<string, SessionQueueTail>()
  readonly #logger: { warn(message: string): void }
  readonly #table: DraftRowTable
  /** 首次读入的共享结算；重复调用合并为同一次扫描。 */
  #loadSettled?: Promise<{ loaded: number; displaced: number }>
  /** 首次释放的共享结算；并发卸载等待同一次排空。 */
  #disposeSettled?: Promise<void>
  #disposed = false

  /**
   * @param options - 日志与表句柄。
   */
  constructor(options: DraftStoreOptions) {
    this.#logger = options.logger
    this.#table = options.table
  }

  load(): Promise<{ loaded: number; displaced: number }> {
    if (this.#disposed) return Promise.resolve(this.#loadSettled ?? { loaded: 0, displaced: 0 })
    this.#loadSettled ??= this.#scanAll()
    return this.#loadSettled
  }

  /**
   * 执行唯一一次全表读入；结果与失败都留在共享结算上。只装健康且键身份一
   * 致的草稿行；隔离只针对草稿载荷行，其余行留给操作账本面的既有治理。
   */
  async #scanAll(): Promise<{ loaded: number; displaced: number }> {
    let loaded = 0
    let displaced = 0
    for (const [key, envelope] of this.#table.entries()) {
      let raw: unknown
      try {
        raw = JSON.parse(envelope.payload)
      } catch {
        // 载荷不可解析的行无身份可判：操作账本面统一告警隔离，本面不重复告警。
        continue
      }
      if (!isDraftPayloadOf(raw)) continue
      const parsed = draftRecordSchema.safeParse(raw)
      if (!parsed.success) {
        displaced += 1
        this.#logger.warn(`yootun-im-weixin-video: draft row ${rowDigestOf(key)} failed payload validation; the row is kept unwritable`)
        continue
      }
      const expectedKey = draftRowKeyOf(parsed.data.sessionId, parsed.data.generation)
      if (expectedKey !== key) {
        displaced += 1
        this.#logger.warn(`yootun-im-weixin-video: draft row ${rowDigestOf(key)} carries a misattributed draft; the row is kept unwritable`)
        continue
      }
      this.#records.set(key, draftRecordOf(parsed.data))
      loaded += 1
    }
    return { loaded, displaced }
  }

  of(sessionId: string, generation: number): DraftRecord | undefined {
    const record = this.#records.get(draftRowKeyOf(sessionId, generation))
    return record === undefined ? undefined : structuredClone(record)
  }

  all(): DraftRecord[] {
    return [...this.#records.values()].map(record => structuredClone(record))
  }

  put(record: DraftRecord): Promise<void> {
    if (this.#disposed) return Promise.reject(new Error('the draft persister is disposed; drafts cannot be saved any more'))
    // 入队前固定深快照：入队后与写盘前调用方对输入的改动不进入介质与正本，
    // 已写入的正本也不与调用方输入共享结构。
    const snapshot = structuredClone(record)
    return this.#enqueue(record.sessionId, async () => {
      const key = draftRowKeyOf(snapshot.sessionId, snapshot.generation)
      const existing = await this.#assertWritableOf(key, snapshot.sessionId, snapshot.generation)
      // 同会话代次的既有行还须归属证据全项一致：所有者、稳定键、工作区、预
      // 设、机器人或主聊天任一不同（含一侧缺席）都不得覆盖原行，原行保留待
      // 人工处置。
      if (existing !== undefined && !draftOwnershipEvidenceSameOf(existing, snapshot)) {
        throw new Error(`the draft row ${rowDigestOf(key)} carries a draft with different ownership evidence; the row is kept unwritable until it is handled`)
      }
      const envelope: OperationEnvelope = {
        format: OPERATION_ENVELOPE_FORMAT,
        version: OPERATION_ENVELOPE_VERSION,
        payload: JSON.stringify(snapshot),
      }
      await this.#table.put(key, envelope)
      this.#records.set(key, snapshot)
    })
  }

  remove(sessionId: string, generation: number): Promise<void> {
    if (this.#disposed) return Promise.reject(new Error('the draft persister is disposed; drafts cannot be cleared any more'))
    return this.#enqueue(sessionId, async () => {
      const key = draftRowKeyOf(sessionId, generation)
      if (this.#table.get(key) === undefined) {
        this.#records.delete(key)
        return
      }
      await this.#assertWritableOf(key, sessionId, generation)
      await this.#table.delete(key)
      this.#records.delete(key)
    })
  }

  dispose(): Promise<void> {
    this.#disposed = true
    this.#disposeSettled ??= this.#drain()
    return this.#disposeSettled
  }

  /** 执行唯一一次排空；挂起写入完成后再清内存正本。 */
  async #drain(): Promise<void> {
    const tails = [...this.#sessionQueues.values()].map(entry => entry.tail)
    this.#sessionQueues.clear()
    await Promise.allSettled(tails)
    this.#records.clear()
  }

  /**
   * 写入或清除前核对既有行可被本面处置：行缺席放行；行载荷是健康的本会话
   * 代次草稿则放行（写入侧另行核对归属证据一致）；损坏、格式未知、身份错位
   * 或占据操作载荷的行拒绝并原样抛错——坏行待人工处置，不得被空状态覆盖或
   * 清掉。消息只带行键摘要，不泄漏原会话、原行键或载荷内容。
   * @param key - 草稿行键。
   * @param sessionId - 预期归属的会话 id。
   * @param generation - 预期归属的代次。
   * @returns 既有健康行的记录；行缺席时为 undefined。
   * @throws 既有行待人工处置时抛出。
   */
  async #assertWritableOf(key: string, sessionId: string, generation: number): Promise<DraftRecord | undefined> {
    const existing = this.#table.get(key)
    if (existing === undefined) return undefined
    let raw: unknown
    try {
      raw = JSON.parse(existing.payload)
    } catch {
      throw new Error(`the draft row ${rowDigestOf(key)} has an unparsable payload; the row is kept unwritable until it is handled`)
    }
    if (!isDraftPayloadOf(raw)) {
      throw new Error(`the draft row ${rowDigestOf(key)} is occupied by a non-draft payload; the row is kept unwritable until it is handled`)
    }
    const parsed = draftRecordSchema.safeParse(raw)
    if (!parsed.success) {
      throw new Error(`the draft row ${rowDigestOf(key)} failed payload validation; the row is kept unwritable until it is handled`)
    }
    if (parsed.data.sessionId !== sessionId || parsed.data.generation !== generation) {
      throw new Error(`the draft row ${rowDigestOf(key)} carries a misattributed draft; the row is kept unwritable until it is handled`)
    }
    return draftRecordOf(parsed.data)
  }

  /**
   * 把一次写入挂到会话单写队列的尾部。队尾结算后标记条目可清理，仅当它仍
   * 是当前条目时生效；越过阈值的清理只移除已结算条目——挂起中的队列保留，
   * 后继任务不被清理断开。
   */
  #enqueue<T>(sessionId: string, job: () => Promise<T>): Promise<T> {
    const previous = this.#sessionQueues.get(sessionId)?.tail ?? Promise.resolve()
    const result = previous.then(job, job)
    const entry: SessionQueueTail = { tail: result.then(() => undefined, () => undefined), settled: false }
    this.#sessionQueues.set(sessionId, entry)
    void entry.tail.then(() => {
      const current = this.#sessionQueues.get(sessionId)
      if (current === entry) entry.settled = true
    })
    if (this.#sessionQueues.size > 512) {
      for (const [key, item] of this.#sessionQueues) {
        if (item.settled) this.#sessionQueues.delete(key)
      }
    }
    return result
  }
}

/**
 * 在已打开的 `sessions` 表上装配草稿持久化面；与操作账本共用同一域、表与
 * 写主凭据，卸载顺序由持有 `openOperationPersister` 返回值的调用方统一执行
 * 「排空写入 → 关域 → 释放凭据」。
 * @param logger - 告警日志；被隔离的草稿行经它报告。
 * @param table - 已打开的 `sessions` 表句柄。
 * @returns 草稿持久化面。
 */
export function createDraftPersister(logger: { warn(message: string): void }, table: DraftRowTable): DraftPersister {
  return new DraftStore({ logger, table })
}
