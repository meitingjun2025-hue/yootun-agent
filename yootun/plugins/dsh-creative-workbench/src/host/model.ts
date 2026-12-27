/**
 * 本机图库持久化数据模型（实施单 §2.8 V1）：`Run`/`Slot`/`Asset`/`DeleteIntent`
 * 与索引文件的严格解析。同一 {@linkcode parseGalleryIndex} 服务于两个方向——
 * 读侧把磁盘内容解析成冻结快照，写侧在落盘前复验完整不变量；任何不变量被
 * 破坏都以 `CREATIVE_STORE_INVALID` 拒绝，调用方停写并保留原件，绝不把坏索引
 * 当空图库覆盖。时间统一为带时区 ISO 字符串；槽序号从 1 起且不可变；作品的
 * 反向键是 `(runId,index)`；远端七态与本地保存七态分开，远端终态不因本机失败
 * 回退由迁移表（store 层）与静态不变量（本模块）共同守护。
 * @module
 */
import { CreativeStoreError } from './errors.ts'
import { isAssetId, isIntentDigest, isRemoteTaskId, isRunId, type AssetId, type RemoteTaskId, type RunId } from './ids.ts'

/** 槽位的远端七态加本地受理前 `pending`（实施单 §2.8/§2.3）。 */
export const REMOTE_SLOT_STATUSES = ['pending', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'] as const
export type RemoteSlotStatus = (typeof REMOTE_SLOT_STATUSES)[number]

/** 本地保存七态：none/fetching/saved/failed/expired/deleting/deleted。 */
export const SAVE_STATUSES = ['none', 'fetching', 'saved', 'failed', 'expired', 'deleting', 'deleted'] as const
export type SaveStatus = (typeof SAVE_STATUSES)[number]

/** 本地 run 阶段：submitting → tracking → settled；确定未受理 rejected；结果不明 submissionUnknown；已知 ID 查询异常 paused。 */
export const RUN_PHASES = ['submitting', 'tracking', 'paused', 'submissionUnknown', 'rejected', 'settled'] as const
export type RunPhase = (typeof RUN_PHASES)[number]

/** 单批张数的协议约束（1–4），固定不可配置。 */
export const SLOTS_PER_RUN_MAX = 4
/** 工作台参考图上限（协议约束），固定不可配置。 */
export const REFERENCES_MAX = 10

/** 请求时的有效参数快照（不含原始参考；`openai` 的 `optimizeMode` 恒 `standard`）。 */
export interface RunSettings {
  readonly channel: 'ark' | 'openai'
  readonly model: string
  /** 本地比例选择：`null` 为自动（`request.size` 直接用档位），固定比例为 `宽:高`。 */
  readonly ratio: string | null
  readonly resolution: '1K' | '1.5K' | '2K'
  readonly outputFormat: 'png' | 'jpeg'
  readonly background: 'auto' | 'opaque' | 'transparent'
  readonly optimizeMode: 'standard' | 'fast'
}

/** 一个槽位：批内序号不变；作品键是 `(runId,index)`，绝不使用 `outputIndex` 或到达顺序。 */
export interface RunSlot {
  /** 批内序号，从 1 起且不可变；已删槽保留序号。 */
  readonly index: number
  readonly remote: RemoteSlotStatus
  readonly save: SaveStatus
  /** 已登记的作品 ID：fetching 起登记；已删槽为 null。 */
  readonly assetId: AssetId | null
  /** 本槽产物的远端有效期（带时区 ISO）；未知为 null，不以 null 推定永久有效。 */
  readonly expiresAt: string | null
  /** 本槽确定未成功或保存失败的稳定错误码；无则 null。 */
  readonly errorCode: string | null
}

/** 一次受理的本地记录（含意图摘要、远端 ID 与全部槽位）。 */
export interface GalleryRun {
  readonly version: 1
  readonly runId: RunId
  /** 登记时的规范化请求摘要（sha256 hex）：同一意图重放必须一致；不是唯一键，不同意图允许相同内容。 */
  readonly intentDigest: string
  /** 已验证受理返回的远端 ID；只能写入一次，无 ID 的未决意图不假造可查询任务。 */
  readonly remoteId: RemoteTaskId | null
  readonly kind: 'image'
  readonly createdAt: string
  readonly updatedAt: string
  readonly phase: RunPhase
  readonly requestedCount: number
  readonly prompt: string
  readonly settings: RunSettings
  readonly referenceCount: number
  readonly slots: readonly RunSlot[]
  readonly revision: number
  /** 已从最近生成移除（仅本机可见列表隐藏）：意图键凭据保留在索引内，同
   * intentId 重放仍按既有记录幂等收敛、绝不重新发出创建；缺省（旧索引或
   * 未移除）为未隐藏。hidden run 不因重放、恢复或核实自动回到可见列表。 */
  readonly hidden?: true
}

/** 一张已保存作品的元数据（原图内容独立存储，索引只存元数据）。 */
export interface GalleryAsset {
  readonly version: 1
  readonly assetId: AssetId
  /** 反向唯一键 `(runId,index)`：详情经 run 关联提示词与参数。 */
  readonly runId: RunId
  readonly index: number
  readonly kind: 'image'
  readonly createdAt: string
  readonly mime: 'image/png' | 'image/jpeg'
  readonly width: number
  readonly height: number
  readonly bytes: number
  readonly sha256: string
  /** 收藏是已保存作品的布尔属性，不另存副本、不影响保留期。 */
  readonly favorite: boolean
  readonly revision: number
}

/** 待完成删除（仅崩溃恢复用）：无原图内容、提示词与远端 URL。 */
export interface DeleteIntent {
  readonly assetId: AssetId
  readonly runId: RunId
  readonly index: number
  readonly startedAt: string
}

/** 索引文件结构（`index.json` 的完整内容）。 */
export interface GalleryIndex {
  readonly version: 1
  readonly revision: number
  readonly runs: readonly GalleryRun[]
  readonly assets: readonly GalleryAsset[]
  readonly pendingDeletes: readonly DeleteIntent[]
}

/** 带时区 ISO 8601（`Z` 或显式偏移），可被 `Date.parse` 结算。 */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u
/** 本地固定比例（自动以 null 表示，不落 'auto' 字面量）。 */
const RATIO = /^\d{1,3}:\d{1,3}$/u

function invalid(reason: string): never {
  throw new CreativeStoreError('CREATIVE_STORE_INVALID', `gallery index rejected: ${reason}`)
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(`${what} must be an object`)
  return value as Record<string, unknown>
}

function asArray(value: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(value)) invalid(`${what} must be an array`)
  return value
}

function asInt(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(`${what} must be an integer in [${min}, ${max}]`)
  }
  return value
}

function asEnum<T extends readonly string[]>(value: unknown, values: T, what: string): T[number] {
  if (typeof value !== 'string' || !values.includes(value)) invalid(`${what} is not one of the known values`)
  return value as T[number]
}

function asIsoTimestamp(value: unknown, what: string): string {
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) {
    invalid(`${what} must be a timezone-aware ISO 8601 timestamp`)
  }
  return value
}

function asId<T extends string>(value: unknown, what: string, check: (raw: string) => raw is T): T {
  if (typeof value !== 'string' || !check(value)) invalid(`${what} fails the expected id format`)
  return value as T
}

function asNullable<T>(value: unknown, what: string, parse: (raw: unknown, label: string) => T): T | null {
  if (value === null) return null
  return parse(value, what)
}

function asIsoOrNull(value: unknown, what: string): string | null {
  return asNullable(value, what, asIsoTimestamp)
}

function asErrorCode(value: unknown, what: string): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || value === '') invalid(`${what} must be a non-empty stable code or null`)
  return value
}

function parseRunSettings(value: unknown): RunSettings {
  const record = asRecord(value, 'settings')
  return {
    channel: asEnum(record.channel, ['ark', 'openai'] as const, 'settings.channel'),
    model: typeof record.model === 'string' && record.model !== '' ? record.model : invalid('settings.model must be a non-empty string'),
    ratio: record.ratio === null || (typeof record.ratio === 'string' && RATIO.test(record.ratio))
      ? record.ratio
      : invalid('settings.ratio must be null (automatic) or a lower-case 宽:高 pair'),
    resolution: asEnum(record.resolution, ['1K', '1.5K', '2K'] as const, 'settings.resolution'),
    outputFormat: asEnum(record.outputFormat, ['png', 'jpeg'] as const, 'settings.outputFormat'),
    background: asEnum(record.background, ['auto', 'opaque', 'transparent'] as const, 'settings.background'),
    optimizeMode: asEnum(record.optimizeMode, ['standard', 'fast'] as const, 'settings.optimizeMode'),
  }
}

function parseRunSlot(value: unknown): RunSlot {
  const record = asRecord(value, 'slot')
  return {
    index: asInt(record.index, 'slot.index', 1, SLOTS_PER_RUN_MAX),
    remote: asEnum(record.remote, REMOTE_SLOT_STATUSES, 'slot.remote'),
    save: asEnum(record.save, SAVE_STATUSES, 'slot.save'),
    assetId: asNullable(record.assetId, 'slot.assetId', (raw, label) => asId(raw, label, isAssetId)),
    expiresAt: asIsoOrNull(record.expiresAt, 'slot.expiresAt'),
    errorCode: asErrorCode(record.errorCode, 'slot.errorCode'),
  }
}

/** 保存状态与槽上作品登记的一致性：`expired` 两态皆可（登记后发现过期），其余按表。 */
const SAVE_WITH_ASSET: readonly SaveStatus[] = ['fetching', 'saved', 'deleting', 'failed']

function parseRun(value: unknown): GalleryRun {
  const record = asRecord(value, 'run')
  const phase = asEnum(record.phase, RUN_PHASES, 'run.phase')
  const remoteId = asNullable(record.remoteId, 'run.remoteId', (raw, label) => asId(raw, label, isRemoteTaskId))
  const runId = asId(record.runId, 'run.runId', isRunId)
  const requestedCount = asInt(record.requestedCount, 'run.requestedCount', 1, SLOTS_PER_RUN_MAX)
  const slots = asArray(record.slots, 'run.slots').map(parseRunSlot)
  if (typeof record.intentDigest !== 'string' || !isIntentDigest(record.intentDigest)) invalid('run.intentDigest must be a normalized digest')
  if (record.kind !== 'image') invalid('run.kind must be "image"')
  if (typeof record.prompt !== 'string') invalid('run.prompt must be a string')
  const createdAt = asIsoTimestamp(record.createdAt, 'run.createdAt')
  const updatedAt = asIsoTimestamp(record.updatedAt, 'run.updatedAt')
  if (Date.parse(updatedAt) < Date.parse(createdAt)) invalid('run.updatedAt must not precede run.createdAt')
  if (slots.length !== requestedCount) invalid('run.slots must cover exactly requestedCount slots')
  slots.forEach((slot, i) => { if (slot.index !== i + 1) invalid('run.slot indexes must ascend strictly from 1') })
  // 槽位离开受理前态的前提是 run 已持有远端 ID；有 ID 而槽仍 pending 是合法
  // 中间态（受理响应先写 ID，槽位七态等首次查询推进，含返回数量不符的保全路径）。
  if (remoteId === null && slots.some((slot) => slot.remote !== 'pending')) {
    invalid('slots cannot leave the pending remote state before the run holds a remote id')
  }
  // phase 与远端 ID 机械一致：tracking/paused/settled 必有 ID；未决三分支必无。
  const tracked = phase === 'tracking' || phase === 'paused' || phase === 'settled'
  if (tracked !== (remoteId !== null)) invalid('run.phase must agree with remoteId presence')
  // 无产物阶段没有任何保存动作。
  if ((phase === 'submitting' || phase === 'rejected' || phase === 'submissionUnknown') &&
    slots.some((slot) => slot.save !== 'none')) {
    invalid('runs without a remote outcome cannot carry save progress')
  }
  // 登记一致性：save 与 assetId 成对出现（expired 豁免）。
  for (const slot of slots) {
    if (slot.save === 'expired') continue
    if (SAVE_WITH_ASSET.includes(slot.save) !== (slot.assetId !== null)) {
      invalid('slot.save and slot.assetId must agree on whether an asset is registered')
    }
  }
  return {
    version: 1,
    runId,
    intentDigest: record.intentDigest,
    // 旧索引无该字段：缺省视为未隐藏（同版本的向后兼容安全读者行为）。
    ...(record.hidden === true ? { hidden: true as const } : {}),
    remoteId,
    kind: 'image',
    createdAt,
    updatedAt,
    phase,
    requestedCount,
    prompt: record.prompt,
    settings: parseRunSettings(record.settings),
    referenceCount: asInt(record.referenceCount, 'run.referenceCount', 0, REFERENCES_MAX),
    slots,
    revision: asInt(record.revision, 'run.revision', 1, Number.MAX_SAFE_INTEGER),
  }
}

function parseAsset(value: unknown): GalleryAsset {
  const record = asRecord(value, 'asset')
  return {
    version: 1,
    assetId: asId(record.assetId, 'asset.assetId', isAssetId),
    runId: asId(record.runId, 'asset.runId', isRunId),
    index: asInt(record.index, 'asset.index', 1, SLOTS_PER_RUN_MAX),
    kind: record.kind === 'image' ? 'image' : invalid('asset.kind must be "image"'),
    createdAt: asIsoTimestamp(record.createdAt, 'asset.createdAt'),
    mime: asEnum(record.mime, ['image/png', 'image/jpeg'] as const, 'asset.mime'),
    width: asInt(record.width, 'asset.width', 1, Number.MAX_SAFE_INTEGER),
    height: asInt(record.height, 'asset.height', 1, Number.MAX_SAFE_INTEGER),
    bytes: asInt(record.bytes, 'asset.bytes', 1, Number.MAX_SAFE_INTEGER),
    sha256: typeof record.sha256 === 'string' && /^[0-9a-f]{64}$/u.test(record.sha256)
      ? record.sha256
      : invalid('asset.sha256 must be a lower-case sha256 hex digest'),
    favorite: typeof record.favorite === 'boolean' ? record.favorite : invalid('asset.favorite must be a boolean'),
    revision: asInt(record.revision, 'asset.revision', 1, Number.MAX_SAFE_INTEGER),
  }
}

function parseDeleteIntent(value: unknown): DeleteIntent {
  const record = asRecord(value, 'delete intent')
  return {
    assetId: asId(record.assetId, 'delete intent assetId', isAssetId),
    runId: asId(record.runId, 'delete intent runId', isRunId),
    index: asInt(record.index, 'delete intent index', 1, SLOTS_PER_RUN_MAX),
    startedAt: asIsoTimestamp(record.startedAt, 'delete intent startedAt'),
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value)) deepFreeze(entry)
    Object.freeze(value)
  }
  return value
}

/**
 * 严格解析一个索引载荷：显式版本、判别枚举、时序与槽/作品/删除意图的交叉
 * 不变量全部机械校验；通过后返回深冻结快照。解析失败抛
 * `CREATIVE_STORE_INVALID`，调用方必须停写并保留原件。
 * @param raw - the parsed JSON payload from `index.json`（未知形状）。
 * @returns the frozen index snapshot.
 */
export function parseGalleryIndex(raw: unknown): GalleryIndex {
  const record = asRecord(raw, 'gallery index')
  if (record.version !== 1) invalid('unsupported gallery index version')
  const runs = asArray(record.runs, 'gallery index runs').map(parseRun)
  const assets = asArray(record.assets, 'gallery index assets').map(parseAsset)
  const pendingDeletes = asArray(record.pendingDeletes, 'gallery index pendingDeletes').map(parseDeleteIntent)
  const revision = asInt(record.revision, 'gallery index revision', 0, Number.MAX_SAFE_INTEGER)

  const runIds = new Set<string>()
  for (const run of runs) {
    if (runIds.has(run.runId)) invalid('run ids must be unique')
    runIds.add(run.runId)
  }
  const runByRunId = new Map(runs.map((run) => [run.runId, run]))
  const assetIds = new Set<string>()
  const assetBySlot = new Map<string, GalleryAsset>()
  for (const asset of assets) {
    if (assetIds.has(asset.assetId)) invalid('asset ids must be unique')
    assetIds.add(asset.assetId)
    const slotKey = `${asset.runId}:${asset.index}`
    if (assetBySlot.has(slotKey)) invalid('each (runId,index) slot may hold at most one asset')
    assetBySlot.set(slotKey, asset)
    const run = runByRunId.get(asset.runId)
    const slot = run?.slots[asset.index - 1]
    if (run === undefined || slot === undefined) invalid('asset must point at an existing run slot')
    if (slot.assetId !== asset.assetId) invalid('asset registration must agree with the slot pointer')
    if (slot.save !== 'saved' && slot.save !== 'deleting') {
      invalid('asset records only exist for saved or deleting slots')
    }
  }
  const deletingSlotKeys = new Set<string>()
  for (const intent of pendingDeletes) {
    const slotKey = `${intent.runId}:${intent.index}`
    if (deletingSlotKeys.has(slotKey)) invalid('each deleting slot may carry at most one delete intent')
    deletingSlotKeys.add(slotKey)
    const run = runByRunId.get(intent.runId)
    const slot = run?.slots[intent.index - 1]
    if (run === undefined || slot === undefined) invalid('delete intent must point at an existing run slot')
    if (slot.save !== 'deleting') invalid('delete intents exist only for deleting slots')
    if (slot.assetId !== intent.assetId) invalid('delete intent must agree with the slot pointer')
    if (!assetIds.has(intent.assetId)) invalid('delete intent must reference a registered asset')
  }
  // deleting 槽必须有登记的删除意图（两步写在同一次读改写中，不允许中间态）；
  // saved/deleting 槽必须有指向自己的作品记录（槽→asset 方向，与上面的 asset→槽 对合）。
  for (const run of runs) {
    for (const slot of run.slots) {
      const slotKey = `${run.runId}:${slot.index}`
      if (slot.save === 'deleting' && !deletingSlotKeys.has(slotKey)) {
        invalid('deleting slots must carry their delete intent')
      }
      if ((slot.save === 'saved' || slot.save === 'deleting') && !assetBySlot.has(slotKey)) {
        invalid('saved and deleting slots must hold a registered asset record')
      }
    }
  }
  return deepFreeze({ version: 1, revision, runs, assets, pendingDeletes })
}
