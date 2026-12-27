/**
 * 微信视频生成意图的持久化账本：一份确认产生一个不可变冻结请求，相位只能沿
 * 实施单 §3.2 的状态机前进；同一会话的写入走单写队列，重复确认返回原意图。
 * 冷启动读入按中断结论归一化：派发前作废旧尝试、无受理 ID 的派发保留为
 * `uncertain`；派发前作废与终局残留清理的结论在清扫时尽早对账回写介质，
 * uncertain 转换保持决定论不回写。原请求补交只经 `beginReplay` 的最新读数
 * 复核授权。判重按会话、代次、草稿 id 与展示版本：同稿异消息复用原意图，
 * 明确不同稿的同版新消息各自成意图；同一代次已登记的确认消息键不能给另一
 * 稿或另一版本再开意图，明确拒绝后须由新消息重新确认。被隔离坏行能核实的
 * 最小草稿身份成为墓碑——同一草稿的确认不再登记新的付费意图：能核实草稿
 * id 的坏行只隔离它自己的草稿，稿号损坏或缺席的坏行保守覆盖同会话同代次同
 * 版本的全部确认；坏行能核实的确认消息键同样成为键墓碑，同会话同代次不得
 * 把该键移给另一稿或另一版本。其他会话、其他代次与其他草稿不受影响。终局
 * 记录过保留期清除时留存不可逆的最小防重摘要：按各自作用域对会话、代次、确
 * 认消息键或受理后的原稿与版本派生稳定摘要行——已受理取得终态的同稿同版确
 * 认不再登记付费意图，明确拒绝的同稿由新消息修正，两类旧确认消息键不得换稿
 * 或换版重复用。摘要行与载荷都不含明文会话、确认键、稿号、业务载荷或凭据，
 * 没有按时间解除防重的字段，保持到该行被人工明确处置；原操作、载荷、身份材
 * 料与重放依据照常随记录删除，不进入摘要；记录保留期因此可以短于暂存与原稿
 * 的有效期。持久化面报告域级未知状态（介质状态不可核实）时账本停写整个域并
 * 回调宿主，普通可重试写失败仅按本次失败处理；清扫的介质写失败保留记录待重
 * 试并原样暴露。持久化经可注入的 persister；缺席时账本只存活于进程，跨重启
 * 不自动创建。
 * @module
 */
import { randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import z from 'zod'
import { MAX_POLL_INTERVAL_SECONDS, type WorkflowDefaults } from './config.ts'

/** 生成记录的持久化格式版本。 */
export const OPERATION_SCHEMA_VERSION = 1

/** 冻结的一条已选素材：角度、用户发送展示号与本地暂存标识。 */
export interface FrozenMedia {
  /** 工作流步骤键。 */
  readonly angle: string
  /** 用户发送顺序展示号，从 1 起。 */
  readonly ordinal: number
  /** 本地暂存标识。 */
  readonly stagedId: string
}

/** 确认时冻结的完整提交规格；创建请求只从它构造。 */
export interface FrozenSpec {
  /** 工作流版本 id。 */
  readonly versionId: string
  /** 提示词模板原文，逐字来自配置。 */
  readonly prompt: string
  /** 任务默认参数。 */
  readonly defaults: WorkflowDefaults
  /** 按 steps 顺序排列的已选素材。 */
  readonly orderedMedia: readonly FrozenMedia[]
}

/** 原会话归属材料：敏感成分只存摘要，核对时以同一派生方式重算比对。 */
export interface OperationOwnership {
  /** 会话所有者摘要。 */
  readonly ownerDigest: string
  /** 会话工作区摘要。 */
  readonly cwdDigest: string
  /** 会话稳定键摘要。 */
  readonly keyDigest: string
  /** 受理时的专用预设；非敏感，保留明文供恢复裁决。 */
  readonly agentPreset: string
}

/** 归属材料的数据源；IM 托管会话记录按结构满足。 */
export interface OwnershipSource {
  /** 会话所有者。 */
  readonly owner: string
  /** 会话稳定键。 */
  readonly key: string
  /** 会话组合。 */
  readonly composition: { readonly cwd: string; readonly agentPreset: string }
}

/** 已冻结的创建请求载荷；原键原参补交按它逐字重放。 */
export interface FrozenRequest {
  /** 生成通道；来自冻结配置。 */
  readonly channel: string
  /** 生成模型；来自冻结配置。 */
  readonly model: string
  /** 按 steps 顺序的引用图与最后一条提示词原文。 */
  readonly content: readonly (
    | { readonly type: 'image_url'; readonly image_url: { readonly url: string }; readonly role: 'reference_image' }
    | { readonly type: 'text'; readonly text: string }
  )[]
  /** 时长秒数。 */
  readonly duration: number
  /** 分辨率。 */
  readonly resolution: string
  /** 画面比例。 */
  readonly ratio: string
  /** 是否生成音频。 */
  readonly generate_audio: boolean
  /** 是否有水印。 */
  readonly watermark: boolean
}

/** 原请求的短期重放载荷；受理 id 可靠保存后立即删除。 */
export interface FrozenReplay {
  /** 派发时的完整创建请求，逐字可重放。 */
  readonly request: FrozenRequest
  /** 重放资格截止时刻；超过后停止补交并清除载荷。 */
  readonly until: number
}

/** 操作相位；只允许 `claimed → uploading → prepared → dispatching → accepted/rejected/uncertain`。 */
export type OperationPhase = 'claimed' | 'uploading' | 'prepared' | 'dispatching' | 'accepted' | 'rejected' | 'uncertain'

/** 受理时冻结的轮询预算：受理后的配置热更与重启重建都不改变这四个值。 */
export interface PollBudget {
  /** 首段查询间隔秒数。 */
  readonly pollIntervalSeconds: number
  /** 首段查询次数上限。 */
  readonly maxPolls: number
  /** 首段用尽后的续查间隔秒数。 */
  readonly continuationIntervalSeconds: number
  /** 续查次数上限。 */
  readonly continuationMaxPolls: number
}

/** 后台等待状态；查询错误不是任务终态，旧结果不覆盖终态。 */
export interface WaitState {
  /** `pending` 等待中；`paused` 到限暂停；`terminal` 已取得终态。 */
  status: 'pending' | 'paused' | 'terminal'
  /** 受理时刻。 */
  readonly acceptedAt: number
  /** 最近一次查询时刻。 */
  lastCheckedAt?: number | undefined
  /** 下次到期时刻。 */
  nextDueAt?: number | undefined
  /** 首段已消耗次数。 */
  fastUsed: number
  /** 续段已消耗次数。 */
  slowUsed: number
  /** 首段用尽说明是否已发过一次。 */
  announcedRunning: boolean
  /** 受理时冻结的轮询预算；缺席表示旧记录无冻结证据，轮询按运行中配置执行。 */
  pollBudget?: PollBudget | undefined
  /** 任务终态；一旦写入不再回退。 */
  terminal?: { readonly status: 'succeeded' | 'failed' | 'cancelled' | 'expired' | 'unknown'; readonly reason?: string | undefined } | undefined | undefined
  /** 首次可靠终态的落盘时刻；与 `terminal` 同拍写入，之后不再变化。缺席表示旧记录无终态时刻证据，用时不冻结也省略。 */
  terminalAt?: number | undefined
  /** 最近一次查询失败的稳定说明；不是任务状态。 */
  lastQueryError?: string | undefined
}

/** 出站分件种类；各自去重，后台注意通知与终态回执分开。 */
export type DeliveryPartKind =
  | 'summary_body'
  | 'summary_confirm'
  | 'merged_summary'
  | 'generating_notice'
  | 'video_file'
  | 'video_link'
  | 'video_receipt'
  | 'still_running_notice'
  | 'poll_limit_notice'
  | 'query_error_notice'

/** 一个出站分件的记录。 */
export interface DeliveryPart {
  /** 分件种类。 */
  readonly kind: DeliveryPartKind
  /** 分件尝试号；重发是新尝试号，不是重放。 */
  readonly attempt: number
  /** IM 发送去重 id；由宿主派生，不含明文用户信息。 */
  readonly sendOperationId: string
  /** 内容摘要；同件同载荷。 */
  readonly payloadDigest: string
  /** 分件状态。 */
  state: 'planned' | 'sending' | 'confirmed' | 'failed' | 'partial' | 'uncertain'
  /** 状态更新时刻。 */
  updatedAt: number
  /** 平台给出的原因；只记稳定类别。 */
  reason?: string | undefined
}

/** 一条生成意图的完整记录。 */
export interface OperationRecord {
  /** 持久化格式版本。 */
  readonly schemaVersion: typeof OPERATION_SCHEMA_VERSION
  /** 本地意图 id；不是 IM 发送 id。 */
  readonly operationId: string
  /** 托管会话 id。 */
  readonly sessionId: string
  /** 会话代次；身份核对成分。 */
  readonly generation: number
  /** 当前相位。 */
  phase: OperationPhase
  /** 确认时草稿版本。 */
  readonly revision: number
  /** 确认时的草稿 id；缺席表示旧记录无草稿依据，判重按会话代次版本保守执行。 */
  readonly draftId?: string | undefined
  /** 消费的真实入站消息键。 */
  readonly confirmationMessageKey: string
  /** 受理时主绑定机器人 id。 */
  readonly botId: string
  /** 受理时主绑定聊天键。 */
  readonly homeChat: string
  /** 受理时固化的原会话归属材料；缺席表示旧记录无归属依据，核对按既有五项执行，不扩大授权。 */
  readonly ownership?: OperationOwnership | undefined
  /** 冻结规格；到期归档后去除原文与素材引用，仅保留版本与参数。 */
  readonly spec: FrozenSpec
  /** 宿主生成的一次性幂等键；明确拒绝的授权作废、到期归档后清空。 */
  readonly idempotencyKey: string
  /** 创建请求摘要；重放一致性核对成分。 */
  readonly requestDigest: string
  /** 原请求的短期重放载荷；受理或明确拒绝后立即删除。 */
  replay?: FrozenReplay | undefined
  /** 补交授权摘要；首次进入 `dispatching` 时固化，补交前以最新读数复核。 */
  readonly replayDigest?: string | undefined
  /** 终局说明；冷启动作废旧尝试时标注，供恢复与文案区分原因。 */
  readonly stopReason?: string | undefined
  /** 到期归档时刻；归档记录停止自动动作，仅保留人工核对所需最小状态。 */
  archivedAt?: number | undefined
  /** 服务端任务 id。 */
  taskId?: string | undefined
  /** 受理时的额度快照。 */
  quotaBalance?: number | undefined
  /** 冻结的等待状态。 */
  wait: WaitState
  /** 出站分件记录。 */
  parts: DeliveryPart[]
  /** 创建时刻。 */
  readonly createdAt: number
  /** 最近写入时刻。 */
  updatedAt: number
}

/** 持久化边界 zod schema：读入与写出都校验，损坏记录不进入账本。 */
const frozenMediaSchema = z.object({
  angle: z.string().min(1),
  ordinal: z.number().int().min(1),
  stagedId: z.string().min(1),
})

const frozenSpecSchema = z.object({
  versionId: z.string().min(1),
  prompt: z.string(),
  defaults: z.object({
    duration: z.number(),
    resolution: z.union([z.literal('480p'), z.literal('720p')]),
    ratio: z.string(),
    generateAudio: z.boolean(),
    watermark: z.boolean(),
  }),
  orderedMedia: z.array(frozenMediaSchema),
})

/**
 * 冻结轮询预算的持久化 schema；有效值范围沿用 config.ts 的等待配置校验：四
 * 字段都是正整数，两段间隔换算后都不得超过定时器可表达延迟，续查间隔不得短
 * 于首段间隔，两段次数合计不超出轮询总预算。超出范围的冻结预算行过不了校验，
 * 按坏行隔离，不会以放宽的预算轮询。
 */
const pollBudgetSchema = z.object({
  pollIntervalSeconds: z.number().int().min(1).max(MAX_POLL_INTERVAL_SECONDS),
  maxPolls: z.number().int().min(1),
  continuationIntervalSeconds: z.number().int().min(1).max(MAX_POLL_INTERVAL_SECONDS),
  continuationMaxPolls: z.number().int().min(1),
}).superRefine((budget, issues) => {
  if (budget.continuationIntervalSeconds < budget.pollIntervalSeconds) {
    issues.addIssue({ code: 'custom', message: 'continuation interval must not be shorter than the first-segment interval' })
  }
  if (budget.maxPolls + budget.continuationMaxPolls > 10_000) {
    issues.addIssue({ code: 'custom', message: 'frozen budget must stay within the polling budget' })
  }
})

const waitStateSchema = z.object({
  status: z.enum(['pending', 'paused', 'terminal']),
  acceptedAt: z.number(),
  lastCheckedAt: z.number().optional(),
  nextDueAt: z.number().optional(),
  fastUsed: z.number().int().min(0),
  slowUsed: z.number().int().min(0),
  announcedRunning: z.boolean(),
  // 冻结预算缺席的旧行照常加载：轮询侧按运行中配置执行，不损坏行。
  pollBudget: pollBudgetSchema.optional(),
  terminal: z.object({ status: z.enum(['succeeded', 'failed', 'cancelled', 'expired', 'unknown']), reason: z.string().optional() }).optional(),
  // 终态时刻缺席的旧行照常加载：用时投影省略时长，不损坏行。
  terminalAt: z.number().optional(),
  lastQueryError: z.string().optional(),
})

const deliveryPartSchema = z.object({
  kind: z.enum(['summary_body', 'summary_confirm', 'merged_summary', 'generating_notice', 'video_file', 'video_link', 'video_receipt', 'still_running_notice', 'poll_limit_notice', 'query_error_notice']),
  attempt: z.number().int().min(1),
  sendOperationId: z.string().min(1),
  payloadDigest: z.string().min(1),
  state: z.enum(['planned', 'sending', 'confirmed', 'failed', 'partial', 'uncertain']),
  updatedAt: z.number(),
  reason: z.string().optional(),
})

const frozenRequestSchema = z.object({
  channel: z.string().min(1),
  model: z.string().min(1),
  content: z.array(z.union([
    z.object({ type: z.literal('image_url'), image_url: z.object({ url: z.string().min(1) }), role: z.literal('reference_image') }),
    z.object({ type: z.literal('text'), text: z.string() }),
  ])),
  duration: z.number(),
  resolution: z.string(),
  ratio: z.string(),
  generate_audio: z.boolean(),
  watermark: z.boolean(),
})

const frozenReplaySchema = z.object({
  request: frozenRequestSchema,
  until: z.number(),
})

/** 原会话归属材料的持久化 schema；摘要固定为 64 位十六进制。 */
const ownershipSchema = z.object({
  ownerDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  cwdDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  keyDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  agentPreset: z.string().min(1),
})

/** 单条操作记录的持久化 schema；域打开时逐行校验，跨字段关系在此强制。 */
export const operationRecordSchema = z.object({
  schemaVersion: z.literal(OPERATION_SCHEMA_VERSION),
  operationId: z.string().min(1),
  sessionId: z.string().min(1),
  generation: z.number().int().min(0),
  phase: z.enum(['claimed', 'uploading', 'prepared', 'dispatching', 'accepted', 'rejected', 'uncertain']),
  revision: z.number().int().min(1),
  draftId: z.string().min(1).refine(value => value.trim() !== '', { message: 'draft id must not be blank' }).optional(),
  confirmationMessageKey: z.string().min(1),
  botId: z.string().min(1),
  homeChat: z.string().min(1),
  ownership: ownershipSchema.optional(),
  spec: frozenSpecSchema,
  idempotencyKey: z.string(),
  requestDigest: z.string().min(1),
  replay: frozenReplaySchema.optional(),
  replayDigest: z.string().min(1).optional(),
  stopReason: z.string().min(1).optional(),
  archivedAt: z.number().optional(),
  taskId: z.string().min(1).optional(),
  quotaBalance: z.number().int().min(0).optional(),
  wait: waitStateSchema,
  parts: z.array(deliveryPartSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
}).superRefine((record, issues) => {
  // 受理事实必须带服务端 id；未归档记录必须保留冻结原文与幂等键——已受理
  // （键的使命已完成）与明确拒绝（授权已作废）的终局记录除外。归档记录已经
  // 去除重放材料，不再可补交。
  if (record.phase === 'accepted' && (record.taskId === undefined || record.taskId === '')) {
    issues.addIssue({ code: 'custom', message: 'accepted operation requires a server task id' })
  }
  if (record.archivedAt === undefined) {
    if (record.idempotencyKey === '' && record.phase !== 'accepted' && record.phase !== 'rejected') {
      issues.addIssue({ code: 'custom', message: 'live operation requires the idempotency key' })
    }
    if (record.spec.prompt === '') issues.addIssue({ code: 'custom', message: 'live operation requires the frozen prompt' })
  }
})

/** 清扫防重摘要的持久化格式版本。 */
export const TOMBSTONE_SCHEMA_VERSION = 1

/** 清扫防重摘要的载荷判别标识；操作行与草稿行载荷都不携带。 */
export const TOMBSTONE_KIND = 'yootun-weixin-video.tombstone'

/** 摘要的 64 位十六进制摘要字段口径。 */
const tombstoneDigestSchema = z.string().regex(/^[0-9a-f]{64}$/u)

/**
 * 消费键摘要：同会话同代次的一条确认消息键已被一条终局记录消费。受理与明确
 * 拒绝的记录都留一行——该键不得再次消费，也不得换稿或换版重复用。
 */
export interface MessageKeyTombstone {
  /** 持久化格式版本。 */
  readonly schemaVersion: typeof TOMBSTONE_SCHEMA_VERSION
  /** 载荷判别标识。 */
  readonly kind: typeof TOMBSTONE_KIND
  /** 作用域判别。 */
  readonly scope: 'message-key'
  /** 会话 id 摘要。 */
  readonly sessionDigest: string
  /** 会话代次。 */
  readonly generation: number
  /** 确认消息键摘要。 */
  readonly keyDigest: string
  /** 清扫时刻。 */
  readonly sweptAt: number
}

/**
 * 受理稿摘要：同会话同代次的同一稿同一版已受理取得终态。只有受理终局的记录
 * 留一行——该稿该版的新确认不再登记付费意图；明确拒绝不留稿摘要，由新消息
 * 修正。稿 id 缺席表示旧记录无草稿依据：摘要保守覆盖同会话同代次同版本的
 * 全部确认。
 */
export interface AcceptedDraftTombstone {
  /** 持久化格式版本。 */
  readonly schemaVersion: typeof TOMBSTONE_SCHEMA_VERSION
  /** 载荷判别标识。 */
  readonly kind: typeof TOMBSTONE_KIND
  /** 作用域判别。 */
  readonly scope: 'accepted-draft'
  /** 会话 id 摘要。 */
  readonly sessionDigest: string
  /** 会话代次。 */
  readonly generation: number
  /** 确认时草稿版本。 */
  readonly revision: number
  /** 稿 id 摘要；缺席表示旧记录无草稿依据，保守覆盖同版本全部确认。 */
  readonly draftDigest?: string | undefined
  /** 清扫时刻。 */
  readonly sweptAt: number
}

/**
 * 终局记录过保留期清除后留存的不可逆防重摘要。按各自作用域对会话、代次、确
 * 认消息键或原稿与版本派生稳定摘要，行与载荷都不含明文会话、确认键、稿号、
 * 业务载荷或凭据；没有按时间解除防重的字段——摘要持续阻止旧确认重入，直到
 * 该行被人工明确处置。
 */
export type OperationTombstone = MessageKeyTombstone | AcceptedDraftTombstone

/** 清扫防重摘要的持久化 schema；摘要行读入时逐行校验，损坏行按坏行隔离。 */
export const operationTombstoneSchema = z.discriminatedUnion('scope', [
  z.object({
    schemaVersion: z.literal(TOMBSTONE_SCHEMA_VERSION),
    kind: z.literal(TOMBSTONE_KIND),
    scope: z.literal('message-key'),
    sessionDigest: tombstoneDigestSchema,
    generation: z.number().int().min(0),
    keyDigest: tombstoneDigestSchema,
    sweptAt: z.number(),
  }),
  z.object({
    schemaVersion: z.literal(TOMBSTONE_SCHEMA_VERSION),
    kind: z.literal(TOMBSTONE_KIND),
    scope: z.literal('accepted-draft'),
    sessionDigest: tombstoneDigestSchema,
    generation: z.number().int().min(0),
    revision: z.number().int().min(1),
    draftDigest: tombstoneDigestSchema.optional(),
    sweptAt: z.number(),
  }),
])

/**
 * 判断一个解析后的载荷是否为清扫防重摘要：操作行载荷不携带摘要判别标识，
 * 摘要载荷带 `confirmationMessageKey` 键也不会被草稿面判定为草稿行。
 * @param raw - 载荷解析结果。
 * @returns 该载荷应归摘要治理时为 true。
 */
export function isTombstonePayloadOf(raw: unknown): boolean {
  return isJsonObject(raw) && raw.kind === TOMBSTONE_KIND
}

/**
 * 清扫防重摘要行的存储键：由摘要自身的作用域材料派生，与操作行的意图 id、
 * 草稿行的派生键键域互斥。同一作用域材料的摘要行键唯一，重复登记按同键覆盖；
 * 行键与载荷都不含明文会话、确认键或稿号。
 * @param tombstone - 防重摘要。
 * @returns 稳定摘要行键。
 */
export function tombstoneRowKeyOf(tombstone: OperationTombstone): string {
  const material = tombstone.scope === 'message-key'
    ? `${tombstone.sessionDigest}\u0000${tombstone.generation}\u0000${tombstone.keyDigest}`
    : `${tombstone.sessionDigest}\u0000${tombstone.generation}\u0000${tombstone.revision}\u0000${tombstone.draftDigest ?? ''}`
  return `tombstone:${tombstone.scope}:${createHash('sha256').update(material).digest('hex')}`
}

/** 摘要派生行键的键域格式；坏摘要行凭它以实际行键锚定防重材料。 */
const TOMBSTONE_ROW_KEY_PATTERN = /^tombstone:(message-key|accepted-draft):[0-9a-f]{64}$/u

/**
 * 判断一个表行键是否为摘要派生行键格式。载荷不可解析或与行键不一致的摘要行
 * 声称的身份不可采信，格式完好的落键仍由生产派生函数产出，是该键域材料的可
 * 信锚点。
 * @param key - 存储表行键。
 * @returns 该键可作摘要材料锚点时为 true。
 */
export function isTombstoneRowKeyShapeOf(key: string): boolean {
  return TOMBSTONE_ROW_KEY_PATTERN.test(key)
}

/**
 * 终局记录的防重摘要：消费键摘要必有；受理取得终态的记录追加受理稿摘要。
 * 身份只以按作用域派生的稳定摘要进入摘要，其余操作内容不进入摘要。
 * @param record - 待清除的终局记录。
 * @param now - 清扫时刻。
 * @returns 防重摘要行。
 */
function tombstonesOf(record: OperationRecord, now: number): OperationTombstone[] {
  const tombstones: OperationTombstone[] = [{
    schemaVersion: TOMBSTONE_SCHEMA_VERSION,
    kind: TOMBSTONE_KIND,
    scope: 'message-key',
    sessionDigest: payloadDigestOf(record.sessionId),
    generation: record.generation,
    keyDigest: payloadDigestOf(record.confirmationMessageKey),
    sweptAt: now,
  }]
  if (record.phase === 'accepted') {
    tombstones.push({
      schemaVersion: TOMBSTONE_SCHEMA_VERSION,
      kind: TOMBSTONE_KIND,
      scope: 'accepted-draft',
      sessionDigest: payloadDigestOf(record.sessionId),
      generation: record.generation,
      revision: record.revision,
      ...(record.draftId === undefined ? {} : { draftDigest: payloadDigestOf(record.draftId) }),
      sweptAt: now,
    })
  }
  return tombstones
}

/** 被隔离坏行能核实的最小草稿身份；账本据它阻止同一草稿重新登记付费意图。 */
export interface IsolatedDraft {
  /** 托管会话 id。 */
  readonly sessionId: string
  /** 会话代次。 */
  readonly generation: number
  /** 确认时草稿版本。 */
  readonly revision: number
  /** 能核实的草稿 id；缺席表示坏行是旧格式或草稿 id 不可核实，墓碑保守覆盖同会话同代次同版本的全部确认。 */
  readonly draftId?: string | undefined
}

/** 可注入的持久化面；生产经存储域实现，测试注入内存或故障替身。 */
export interface OperationPersister {
  /** 读入全部记录；实现负责持久化边界校验。 */
  loadAll(): Promise<OperationRecord[]>
  /**
   * 读入时被隔离坏行中能核实的最小草稿身份；只反映最近一次 {@link OperationPersister.loadAll}
   * 的隔离结果，缺席表示该面不追踪隔离身份。账本据它建立墓碑，阻止同一草稿
   * 在坏行待人工处置期间重新登记付费意图。
   */
  isolatedDrafts?(): readonly IsolatedDraft[]
  /**
   * 读入时被隔离坏行中能核实的确认消息键；只反映最近一次 {@link OperationPersister.loadAll}
   * 的隔离结果，缺席表示该面不追踪隔离键。账本据它建立键墓碑，坏行待人工处
   * 置期间同一确认键不得移给另一稿或另一版本。
   */
  isolatedMessageKeys?(): readonly IsolatedMessageKey[]
  /**
   * 读入时被隔离坏摘要行的实际派生行键；只反映最近一次 {@link OperationPersister.loadAll}
   * 的隔离结果，缺席表示该面不追踪坏摘要行。坏行载荷不可解析或与行键不一致，
   * 其声称的身份不可采信；格式完好的实际行键是键域材料的可信锚点，账本据它
   * 精确拦截同材料确认，并阻止清扫摘要覆盖坏行原文。
   */
  isolatedTombstoneKeys?(): readonly string[]
  /** 写入一条完整记录。 */
  put(record: OperationRecord): Promise<void>
  /** 删除一条记录。 */
  remove(operationId: string): Promise<void>
  /**
   * 写入或覆盖一条清扫防重摘要；同一作用域材料至多一条摘要，重复写按派生行键
   * 覆盖。摘要不因时间到期删除。缺席表示该面不承载摘要：账本只在进程内存保
   * 留摘要。
   */
  putTombstone?(tombstone: OperationTombstone): Promise<void>
  /**
   * 读入全部清扫防重摘要；只反映最近一次 {@link OperationPersister.loadAll}
   * 的介质内容，缺席表示该面不承载摘要。
   */
  loadTombstones?(): Promise<readonly OperationTombstone[]>
}

/** 账本配置。 */
export interface OperationStoreOptions {
  /** 可选持久化面；缺席时仅进程内存活。 */
  readonly persister?: OperationPersister
  /** 记录保留时长；超过后清扫终态记录。 */
  readonly recordTtlMs: number
  /** 单会话最大记录数；容量满时拒绝新写并说明。 */
  readonly maxRecordsPerSession: number
  /** 测试注入时钟。 */
  readonly now?: () => number
  /**
   * 持久化面报告域级未知状态（介质状态不可核实）时的宿主回调：整个域停写，
   * 调用方据此停止创建与自动交付。同一域只上报一次。
   */
  readonly onDomainFault?: (error: unknown) => void
}

/** 新意图的登记入参；冻结规格由调用方在占用前构造完毕。 */
export interface BeginOperationInput {
  readonly sessionId: string
  readonly generation: number
  readonly revision: number
  /** 确认时的草稿 id；缺席表示旧调用方未提供草稿身份，判重按会话代次版本保守执行。 */
  readonly draftId?: string
  readonly confirmationMessageKey: string
  readonly botId: string
  readonly homeChat: string
  /** 受理时固化的原会话归属材料；协调器从会话记录派生，缺席时记录不带归属依据。 */
  readonly ownership?: OperationOwnership
  readonly spec: FrozenSpec
}

/** 一次受控变更的返回。 */
export type MutationOutcome =
  | { readonly ok: true; readonly record: OperationRecord }
  | { readonly ok: false; readonly reason: 'unknown_operation' | 'phase_conflict' | 'persist_failed' }

/** begin 的返回：新占用或既有意图。 */
export type BeginOutcome =
  | { readonly ok: true; readonly reused: boolean; readonly record: OperationRecord }
  | { readonly ok: false; readonly reason: 'persist_failed' }

/**
 * 计算创建请求摘要；用于幂等重放一致性核对，不含机器人身份（T 的幂等摘要
 * 同样不含 robotId，换绑后不重放）。
 * @param spec - 冻结规格。
 * @returns 稳定十六进制摘要。
 */
export function requestDigestOf(spec: FrozenSpec): string {
  return createHash('sha256').update(JSON.stringify(spec)).digest('hex')
}

/**
 * 计算补交授权摘要：覆盖原请求、幂等键与绑定身份。首次进入 `dispatching`
 * 时固化到同一条持久化记录，补交授权前以最新读数重算复核；任一成分丢失或
 * 被改动即失去补交资格。
 * @param record - 持有补交载荷与授权事实的记录。
 * @returns 稳定十六进制摘要。
 */
export function replayDigestOf(record: Pick<OperationRecord, 'replay' | 'idempotencyKey' | 'botId' | 'homeChat'>): string {
  const material = {
    request: record.replay?.request,
    idempotencyKey: record.idempotencyKey,
    botId: record.botId,
    homeChat: record.homeChat,
  }
  return createHash('sha256').update(JSON.stringify(material)).digest('hex')
}

/**
 * 从分件种类、尝试号与意图派生稳定的 IM 发送去重 id；不含明文用户信息，与
 * T 的幂等键分开。
 * @param operationId - 本地意图 id。
 * @param kind - 分件种类。
 * @param attempt - 尝试号。
 * @returns 稳定发送操作 id。
 */
export function sendOperationIdOf(operationId: string, kind: DeliveryPartKind, attempt: number): string {
  return createHash('sha256').update(`${operationId}|${kind}|${attempt}`).digest('hex').slice(0, 48)
}

/** 计算载荷摘要；同件重放按摘要相等判定。 */
export function payloadDigestOf(payload: string): string {
  return createHash('sha256').update(payload).digest('hex')
}

/**
 * 从会话记录固化原会话归属材料：所有者、工作区与稳定键只存摘要，预设保留
 * 明文。受理时调用一次；此后核对以同一派生方式重算比对。
 * @param session - 托管会话记录。
 * @returns 固化的归属材料。
 */
export function sessionOwnershipOf(session: OwnershipSource): OperationOwnership {
  return {
    ownerDigest: payloadDigestOf(session.owner),
    cwdDigest: payloadDigestOf(session.composition.cwd),
    keyDigest: payloadDigestOf(session.key),
    agentPreset: session.composition.agentPreset,
  }
}

/**
 * 核对一个会话是否仍与固化的归属材料一致：所有者、工作区、稳定键与预设全项
 * 匹配。任一成分变化即不一致，宁可停止投递也不向新身份发送。
 * @param ownership - 受理时固化的归属材料。
 * @param session - 当前会话记录。
 * @returns 全项一致时为 true。
 */
export function ownershipMatchesOf(ownership: OperationOwnership, session: OwnershipSource): boolean {
  const current = sessionOwnershipOf(session)
  return current.ownerDigest === ownership.ownerDigest
    && current.cwdDigest === ownership.cwdDigest
    && current.keyDigest === ownership.keyDigest
    && current.agentPreset === ownership.agentPreset
}

/**
 * 归档时的规格去敏：去除冻结提示词原文与素材引用，保留版本与参数供人工核对。
 * @param spec - 原冻结规格。
 * @returns 去敏后的规格。
 */
function redactSpecOf(spec: FrozenSpec): FrozenSpec {
  return { ...spec, prompt: '', orderedMedia: [] }
}

/**
 * 未决记录的归档形态：停止自动动作、去除幂等键与冻结原文等重放材料，保留阻
 * 止旧确认重入及人工核对所需的最小状态。
 * @param record - 待归档的记录。
 * @param now - 归档时刻。
 * @returns 归档后的记录。
 */
function archivedOf(record: OperationRecord, now: number): OperationRecord {
  return {
    ...record,
    archivedAt: now,
    spec: redactSpecOf(record.spec),
    idempotencyKey: '',
    replay: undefined,
    replayDigest: undefined,
    wait: record.wait.status === 'terminal'
      ? record.wait
      : { ...record.wait, status: 'paused', nextDueAt: undefined },
    updatedAt: now,
  }
}

/**
 * 冷启动恢复归一化：介质行进入账本前按中断结论收敛相位与授权材料；只在读入
 * 路径执行，运行中的账本不做该转换。先持久化 `dispatching` 才允许实际调用，
 * 介质相位因此足以断定是否可能已发包，转换不回写介质，每次冷启动对同一行
 * 得到同一结论。
 * @param record - 通过持久化校验的介质行。
 * @returns 收敛后的记录。
 */
function restoreOf(record: OperationRecord): OperationRecord {
  if (record.phase === 'claimed' || record.phase === 'uploading' || record.phase === 'prepared') {
    // 确定从未派发：旧尝试作废并标注原因，冻结素材保留供重新核对，旧授权
    // 与重放材料去除；rejected 不阻塞新确认，重新核对同意后建立新意图。
    return { ...record, phase: 'rejected', stopReason: 'restart_before_dispatch', replay: undefined, replayDigest: undefined, idempotencyKey: '' }
  }
  if (record.phase === 'dispatching' && record.taskId === undefined) {
    // 不能证明是否受理：保留为 uncertain 停止自动写入，待人工核对或按
    // 完整材料的受控补交。
    return { ...record, phase: 'uncertain' }
  }
  return record
}

/**
 * 载入后的介质对账形态：受理与拒绝的终局行去除残留的幂等键、补交载荷与
 * 摘要——旧版本进程可能在终局清理落地前中断，把这些残留留在介质。可信
 * 任务 ID、冻结规格与等待事实保留，未归档记录的保留期不变；uncertain 行
 * 的补交材料是受控补交的授权依据，不在清理之列。
 * @param record - 通过持久化校验并经冷启动归一化的介质行。
 * @returns 对账后的记录；无需清理时返回原引用。
 */
function importedAlignmentOf(record: OperationRecord): OperationRecord {
  if (record.phase !== 'accepted' && record.phase !== 'rejected') return record
  if (record.replay === undefined && record.replayDigest === undefined && record.idempotencyKey === '') return record
  return { ...record, replay: undefined, replayDigest: undefined, idempotencyKey: '' }
}

/**
 * 写入前的记录归一化：出现补交载荷而摘要未固化时固化摘要，保证介质上的载荷
 * 永远带可复核的授权依据；受理或明确拒绝后立即删除原请求载荷及其摘要——受
 * 理后幂等键的使命已完成（创建只发生在受理之前），明确拒绝的授权撤销，两者
 * 的键一并作废。
 * @param record - 变更函数产出的下一记录。
 * @param now - 本次写入时刻。
 * @returns 归一化后的记录。
 */
function normalizeOf(record: OperationRecord, now: number): OperationRecord {
  const digested: OperationRecord = record.replay !== undefined && record.replayDigest === undefined
    ? { ...record, replayDigest: replayDigestOf(record) }
    : record
  const stripped: OperationRecord = digested.phase === 'accepted' || digested.phase === 'rejected'
    ? { ...digested, replay: undefined, replayDigest: undefined, idempotencyKey: '' }
    : digested
  return { ...stripped, updatedAt: now }
}

/** 判断一个值是否为普通对象。 */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 判断一个错误是否为存储域的域级未知状态：官方存储契约以 `StorageError`
 * 类名与稳定的 `unknown-state` 码判别，表示介质状态已不可核实——整个域
 * 停写，与普通可重试写失败区分。
 * @param error - 待分类的错误。
 * @returns 域级未知状态时为 true。
 */
function isDomainQuarantineError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'StorageError') return false
  return 'code' in error && error.code === 'unknown-state'
}

/**
 * 从无法通过持久化校验的载荷中提取能核实的最小草稿身份：会话、代次与草稿版
 * 本字段各自完好（非空字符串、非负整数、正整数）才采信。草稿 id 字段损坏（空
 * 串、纯空白、非字符串）时稿身份不可采信，返回不带稿 id 的保守身份，墓碑覆
 * 盖同会话同代次同版本的全部确认；草稿 id 缺席表示坏行是旧格式，墓碑同样不
 * 含稿依据。会话、代次或版本任一不可核实则无身份可建立，坏行只隔离报告。
 * @param raw - 未通过校验的载荷解析结果。
 * @returns 可核实的最小草稿身份，或 undefined。
 */
export function draftIdentityOf(raw: unknown): IsolatedDraft | undefined {
  if (!isJsonObject(raw)) return undefined
  const { sessionId, generation, revision, draftId } = raw
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0) return undefined
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) return undefined
  if (draftId === undefined) return { sessionId, generation, revision }
  if (typeof draftId !== 'string' || draftId.trim() === '') return { sessionId, generation, revision }
  return { sessionId, generation, revision, draftId }
}

/** 被隔离坏行能核实的确认消息键身份；账本据它阻止该键在同会话同代次再次消费。 */
export interface IsolatedMessageKey {
  /** 托管会话 id。 */
  readonly sessionId: string
  /** 会话代次。 */
  readonly generation: number
  /** 能核实的确认消息键。 */
  readonly confirmationMessageKey: string
}

/**
 * 从无法通过持久化校验的载荷中提取能核实的确认消息键：会话、代次与确认键字
 * 段各自完好（非空字符串、非负整数、非空白字符串）才采信。键身份不依赖草稿
 * id 与展示版本——坏行的稿依据损坏时，键墓碑仍阻止同一确认键在同会话同代次
 * 再次消费。
 * @param raw - 未通过校验的载荷解析结果。
 * @returns 可核实的确认键身份，或 undefined。
 */
export function isolatedMessageKeyOf(raw: unknown): IsolatedMessageKey | undefined {
  if (!isJsonObject(raw)) return undefined
  const { sessionId, generation, confirmationMessageKey } = raw
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0) return undefined
  if (typeof confirmationMessageKey !== 'string' || confirmationMessageKey.trim() === '') return undefined
  return { sessionId, generation, confirmationMessageKey }
}

/** 判重与墓碑共用的最小草稿身份：代次、展示版本与可选草稿 id；会话维度由调用方先行限定。 */
interface DraftIdentity {
  /** 会话代次。 */
  readonly generation: number
  /** 确认时草稿版本。 */
  readonly revision: number
  /** 确认时的草稿 id。 */
  readonly draftId?: string | undefined
}

/**
 * 判断两个草稿身份是否指向同一份草稿：代次与展示版本必须一致；草稿 id 两侧
 * 都可核实且不同时明确是不同稿。任一侧缺少草稿 id（旧记录或旧调用）时无证据
 * 证明是不同稿，保守按同一草稿处理，不放宽旧行为。
 */
function sameDraftOf(left: DraftIdentity, right: DraftIdentity): boolean {
  if (left.generation !== right.generation || left.revision !== right.revision) return false
  if (left.draftId !== undefined && right.draftId !== undefined && left.draftId !== right.draftId) return false
  return true
}

/** 允许的相位推进表：键为当前相位，值为允许的下一相位集合。 */
const PHASE_TRANSITIONS: Readonly<Record<OperationPhase, readonly OperationPhase[]>> = Object.freeze({
  claimed: ['uploading', 'rejected', 'uncertain'],
  uploading: ['prepared', 'rejected', 'uncertain'],
  prepared: ['dispatching', 'rejected', 'uncertain'],
  dispatching: ['accepted', 'rejected', 'uncertain'],
  accepted: [],
  rejected: [],
  uncertain: [],
})

/** 会话单写队列的队尾条目；挂起中的队列不得被清理移除。 */
interface SessionQueueTail {
  /** 当前队尾；同会话的后续读写按序链接其后。 */
  readonly tail: Promise<unknown>
  /** 队尾已结算且仍是当前条目；清理只移除已结算的条目。 */
  settled: boolean
}

/** 一个会话的生成意图账本；持久化写失败不落内存，保持读出与介质一致。 */
export class OperationStore {
  readonly #records = new Map<string, OperationRecord>()
  readonly #sessionQueues = new Map<string, SessionQueueTail>()
  /** 被隔离坏行能核实的最小草稿身份；同草稿确认在坏行处置前不再登记。 */
  readonly #isolatedDrafts = new Set<IsolatedDraft>()
  /** 被隔离坏行能核实的确认消息键；该键在同会话同代次的再消费在坏行处置前被拒。 */
  readonly #isolatedKeys = new Set<IsolatedMessageKey>()
  /** 终局记录清除后留存的不可逆防重摘要；键为派生行键，不随时间到期删除。 */
  readonly #tombstones = new Map<string, OperationTombstone>()
  /** 被隔离坏摘要行的实际派生行键；同材料确认被精确拦截，清扫摘要不得覆盖原行。 */
  readonly #isolatedTombstoneKeys = new Set<string>()
  /** 冷启动对账待回写的记录 id：载入归一化与终局清理结论尚未持久化到介质。 */
  readonly #staleOnDisk = new Set<string>()
  /** 持久化面已报告域级未知状态：整个域停写，直到进程重启重新打开介质。 */
  #quarantined = false
  readonly #options: OperationStoreOptions
  #disposed = false
  /** 首次介质读入的共享结算；启动期间重复调用合并为同一次读。 */
  #loadSettled?: Promise<{ loaded: number; isolated: number }>
  /** 首次释放的共享结算；并发卸载等待同一次排空。 */
  #disposeSettled?: Promise<void>

  /**
   * 创建账本并读入持久化记录；损坏记录由 persister 的持久化边界拒绝。
   * @param options - 持久化面与保留设置。
   */
  constructor(options: OperationStoreOptions) {
    this.#options = options
  }

  /**
   * 从持久化面逐行读入记录；每行先按持久化 schema 严格校验，损坏或版本未知
   * 的行不进入账本也不被改写（留住原行，标记不可写），其余行照常加载。被隔
   * 离坏行能核实的最小草稿身份（含持久化面上报的）成为墓碑：同草稿确认在建
   * 档本处置前被拒绝，不再登记新的付费意图。账本生命周期内介质只读一次：启
   * 动期间的重复调用与首次调用共享同一结算，不重复扫描介质；读入失败原样抛
   * 出，调用方停止该域的创建与自动交付，不重试。
   * @returns 载入与被隔离的行数。
   */
  load(): Promise<{ loaded: number; isolated: number }> {
    if (this.#disposed) return Promise.resolve(this.#loadSettled ?? { loaded: 0, isolated: 0 })
    this.#loadSettled ??= this.#loadAll()
    return this.#loadSettled
  }

  /**
   * 执行唯一一次介质读入；结果与失败都留在共享结算上。被隔离的坏行原样留在
   * 介质：能核实最小草稿身份的建立墓碑，防止同一确认在坏行待人工处置期间重
   * 新登记付费意图。
   */
  async #loadAll(): Promise<{ loaded: number; isolated: number }> {
    const persister = this.#options.persister
    if (persister === undefined) return { loaded: 0, isolated: 0 }
    let loaded = 0
    let isolated = 0
    for (const raw of await persister.loadAll()) {
      const parsed = operationRecordSchema.safeParse(raw)
      if (!parsed.success) {
        isolated += 1
        const draft = draftIdentityOf(raw)
        if (draft !== undefined) this.#isolatedDrafts.add(draft)
        const key = isolatedMessageKeyOf(raw)
        if (key !== undefined) this.#isolatedKeys.add(key)
        continue
      }
      const restored = restoreOf(parsed.data)
      const aligned = importedAlignmentOf(restored)
      // 对账回写只覆盖两类结论：派发前作废（restoreOf 把介质相位收敛为
      // rejected）与终局残留清理；uncertain 转换保持决定论不回写介质，每次
      // 冷启动对同一行得到同一结论，材料留给受控补交复核。失败保留标记待
      // 下轮清扫重试。
      const reconciled = restored.phase === 'rejected' && parsed.data.phase !== 'rejected'
      if (reconciled || aligned !== restored) this.#staleOnDisk.add(parsed.data.operationId)
      this.#records.set(parsed.data.operationId, aligned)
      loaded += 1
    }
    // 持久化面自行隔离的坏行不经过上面的逐行校验：隔离身份由该面显式上报。
    for (const draft of persister.isolatedDrafts?.() ?? []) this.#isolatedDrafts.add(draft)
    for (const key of persister.isolatedMessageKeys?.() ?? []) this.#isolatedKeys.add(key)
    // 清扫防重摘要读回内存：摘要不可逆、没有按时间的解除口，全部装入。
    for (const tombstone of await persister.loadTombstones?.() ?? []) {
      this.#tombstones.set(tombstoneRowKeyOf(tombstone), tombstone)
    }
    // 坏摘要行不读回载荷：以面上报的实际行键为防重锚点。
    for (const rowKey of persister.isolatedTombstoneKeys?.() ?? []) this.#isolatedTombstoneKeys.add(rowKey)
    return { loaded, isolated }
  }

  /**
   * 在单写队列里登记一个新意图并原子占用；判重按会话代次、草稿 id 与展示版
   * 本——同一草稿同一版的不同真实消息确认返回原意图，不再上传、建单或发送
   * 第二次生成通知；草稿 id 两侧都可核实且不同时明确是不同稿，各自成意图，
   * 任一侧缺少草稿 id 时保守按同一草稿判重。明确拒绝的记录不阻塞新消息的重
   * 新确认；同一代次已登记的原确认消息键（含明确拒绝与冷启动重启归一的行）
   * 不能给另一稿或另一版本再开意图。同草稿已被坏行隔离（墓碑）时拒绝登记，
   * 稿号损坏的坏行墓碑保守覆盖同版本的全部确认；坏行能核实的确认消息键同样
   * 建立键墓碑，不得移给另一稿或另一版本：坏行代表的付费意图待人工处置，不
   * 得当空状态重新登记。终局记录过保留期清除后由不可逆的防重摘要延续同一口
   * 径：已受理取得终态的同稿同版新确认不再登记，两类旧确认消息键不得换稿或
   * 换版重复用，明确拒绝的同稿由新消息修正；摘要不随时间到期解除，同版异稿、
   * 新版本、新代次与新会话照常放行。坏摘要行（载荷损坏或挪位）由持久化面按实
   * 际行键上报，确认的会话、代次、确认键与可核实稿号派生出同一行键时按坏行材
   * 料精确拒绝，不保守扩大。
   * @param input - 新意图的最小事实与冻结规格。
   * @returns 新占用或既有意图；持久化失败时账本不含该记录。
   */
  async begin(input: BeginOperationInput): Promise<BeginOutcome> {
    return this.#enqueue(input.sessionId, async () => {
      if (this.#disposed || this.#quarantined) return { ok: false as const, reason: 'persist_failed' as const }
      if (this.#blockedByIsolatedDraftOf(input)) {
        return { ok: false as const, reason: 'persist_failed' as const }
      }
      if (this.#blockedByIsolatedKeyOf(input)) {
        return { ok: false as const, reason: 'persist_failed' as const }
      }
      if (this.#blockedByIsolatedTombstoneKeyOf(input)) {
        // 坏摘要行按实际行键精确防重：坏行材料对应的旧确认键与原稿在坏行待人工
        // 处置期间不得重新登记。
        return { ok: false as const, reason: 'persist_failed' as const }
      }
      if (this.#blockedByAcceptedTombstoneOf(input)) {
        // 受理终局记录已过保留期清除：同稿同版的新确认按摘要防重，不再登记付费意图。
        return { ok: false as const, reason: 'persist_failed' as const }
      }
      const existing = this.#findOpenByDraft(input)
      if (existing !== undefined) return { ok: true as const, reused: true as const, record: existing }
      // 该确认消息键已被同代次的一条记录消费过（含已拒绝与已归档的行）：同一
      // 条消息只能消费一次，不得再给另一稿或另一版本开新意图。终局清除后键
      // 历史由摘要延续，不为已删除记录保留无界键表。
      const consumed = this.ofSession(input.sessionId).find(record =>
        record.generation === input.generation
        && record.confirmationMessageKey === input.confirmationMessageKey)
      if (consumed !== undefined) return { ok: false as const, reason: 'persist_failed' as const }
      if (this.#blockedByConsumedTombstoneKeyOf(input)) {
        // 终局记录清除后键历史由摘要延续：同会话同代次的旧确认键不得换稿或换版重复用。
        return { ok: false as const, reason: 'persist_failed' as const }
      }
      if (!this.#hasCapacity(input.sessionId)) {
        // 容量满先清可清记录，不挤掉未决项；仍满则拒绝新写。当前任务已持有
        // 会话队列，直接清扫本会话，不再次入队。清扫失败不阻断登记判断：容
        // 量随后独立复核，记录保留待下轮清扫。
        try {
          await this.#sweepSession(input.sessionId, record => record.sessionId === input.sessionId)
        } catch (_sweepUnavailable: unknown) {
          // 容量清扫的介质删除失败保留原行：登记按清扫后的实际容量独立拒绝。
        }
        if (!this.#hasCapacity(input.sessionId)) {
          return { ok: false as const, reason: 'persist_failed' as const }
        }
      }
      const now = this.#now()
      const spec = input.spec
      const record: OperationRecord = {
        schemaVersion: OPERATION_SCHEMA_VERSION,
        operationId: randomUUID(),
        sessionId: input.sessionId,
        generation: input.generation,
        phase: 'claimed',
        revision: input.revision,
        ...(input.draftId === undefined ? {} : { draftId: input.draftId }),
        confirmationMessageKey: input.confirmationMessageKey,
        botId: input.botId,
        homeChat: input.homeChat,
        ...(input.ownership === undefined ? {} : { ownership: input.ownership }),
        spec,
        idempotencyKey: randomUUID(),
        requestDigest: requestDigestOf(spec),
        wait: {
          status: 'pending',
          acceptedAt: now,
          fastUsed: 0,
          slowUsed: 0,
          announcedRunning: false,
        },
        parts: [],
        createdAt: now,
        updatedAt: now,
      }
      const persisted = await this.#persist(record)
      if (!persisted) return { ok: false as const, reason: 'persist_failed' as const }
      this.#records.set(record.operationId, record)
      return { ok: true as const, reused: false as const, record }
    })
  }

  /**
   * 在单写队列内按预期相位集合受控变更；持久化失败时内存不变，返回
   * `persist_failed`。变更函数必须是纯同步变换。
   * @param operationId - 意图 id。
   * @param expect - 允许执行变更的当前相位集合。
   * @param apply - 当前记录到下一记录的同步变换。
   * @returns 变更后的记录，或失败原因。
   */
  mutate(operationId: string, expect: readonly OperationPhase[], apply: (current: OperationRecord) => OperationRecord): Promise<MutationOutcome> {
    const current = this.#records.get(operationId)
    const sessionId = current?.sessionId
    if (current === undefined || sessionId === undefined) {
      return Promise.resolve({ ok: false as const, reason: 'unknown_operation' as const })
    }
    return this.#enqueue(sessionId, async () => {
      const latest = this.#records.get(operationId)
      if (latest === undefined || this.#disposed) return { ok: false as const, reason: 'unknown_operation' as const }
      // 域隔离后不再使用内存可用态：介质不可核实，任何变更立即拒绝。
      if (this.#quarantined) return { ok: false as const, reason: 'persist_failed' as const }
      if (!expect.includes(latest.phase)) return { ok: false as const, reason: 'phase_conflict' as const }
      const next = apply(latest)
      if (!PHASE_TRANSITIONS[latest.phase].includes(next.phase) && next.phase !== latest.phase) {
        return { ok: false as const, reason: 'phase_conflict' as const }
      }
      const stamped: OperationRecord = normalizeOf(next, this.#now())
      if (!await this.#persist(stamped)) return { ok: false as const, reason: 'persist_failed' as const }
      this.#records.set(operationId, stamped)
      return { ok: true as const, record: stamped }
    })
  }

  /**
   * 原键原参补交的唯一授权路径：结果不明（`uncertain`）且未归档的意图在单写
   * 队列内以最新读数逐项复核补交资格——仍持有原请求载荷与已固化的授权摘要、
   * 没有受理 ID、未过重放截止、载荷键与绑定身份与摘要一致——全部成立才重新
   * 进入 `dispatching`，由协调器用同一幂等键与逐字相同的原请求受控补交。
   * 已有可信 ID、载荷丢失、被改动、旧格式无摘要依据或已过期的意图一律阻断，
   * 不区分失败文案（调用方按记录现状给核对指引），不换键、不自动重试。
   * @param operationId - 意图 id。
   * @returns 变更后的记录，或失败原因。
   */
  beginReplay(operationId: string): Promise<MutationOutcome> {
    const current = this.#records.get(operationId)
    const sessionId = current?.sessionId
    if (current === undefined || sessionId === undefined) {
      return Promise.resolve({ ok: false as const, reason: 'unknown_operation' as const })
    }
    return this.#enqueue(sessionId, async () => {
      const latest = this.#records.get(operationId)
      if (latest === undefined || this.#disposed) return { ok: false as const, reason: 'unknown_operation' as const }
      if (this.#quarantined) return { ok: false as const, reason: 'persist_failed' as const }
      if (latest.phase !== 'uncertain' || latest.archivedAt !== undefined) {
        return { ok: false as const, reason: 'phase_conflict' as const }
      }
      if (latest.replay === undefined || latest.taskId !== undefined) {
        return { ok: false as const, reason: 'phase_conflict' as const }
      }
      if (latest.replay.until <= this.#now()) return { ok: false as const, reason: 'phase_conflict' as const }
      if (latest.replayDigest === undefined || replayDigestOf(latest) !== latest.replayDigest) {
        return { ok: false as const, reason: 'phase_conflict' as const }
      }
      const stamped: OperationRecord = normalizeOf({ ...latest, phase: 'dispatching' }, this.#now())
      if (!await this.#persist(stamped)) return { ok: false as const, reason: 'persist_failed' as const }
      this.#records.set(operationId, stamped)
      return { ok: true as const, record: stamped }
    })
  }

  /**
   * 同步读取一条记录的只读快照。
   * @param operationId - 意图 id。
   * @returns 记录；缺席时为 undefined。
   */
  of(operationId: string): OperationRecord | undefined {
    return this.#records.get(operationId)
  }

  /**
   * 按会话列出全部记录。
   * @param sessionId - 托管会话 id。
   * @returns 该会话的记录，按创建先后。
   */
  ofSession(sessionId: string): OperationRecord[] {
    return [...this.#records.values()]
      .filter(record => record.sessionId === sessionId)
      .sort((left, right) => left.createdAt - right.createdAt)
  }

  /**
   * 列出账本中的全部记录；恢复与清扫遍历使用。
   * @returns 全部记录，按创建先后。
   */
  all(): OperationRecord[] {
    return [...this.#records.values()].sort((left, right) => left.createdAt - right.createdAt)
  }

  /**
   * 查找一个会话当前唯一在途（占用至受理之间）的意图。
   * @param sessionId - 托管会话 id。
   * @returns 在途意图；没有时为 undefined。
   */
  openOf(sessionId: string): OperationRecord | undefined {
    return this.ofSession(sessionId).find(record => !['accepted', 'rejected', 'uncertain'].includes(record.phase))
  }

  /**
   * 清扫超过保留期的记录：终局记录（明确拒绝、已受理且取得终态）到期清除，
   * 清除前留存不可逆的最小防重摘要；未决记录到期归档——停止自动动作、去除
   * 幂等键与冻结原文等重放材料，保留阻止旧确认重入及人工核对所需的最小状
   * 态；在途且未到期的记录按重放窗口独立收场：无受理 ID 的不确定记录补交资
   * 格终止即归档，其余只清除原请求载荷。防重摘要没有按时间的解除口，不在清
   * 扫中删除。每轮清扫先把冷启动对账待回写的记录持久化到介质。清扫按会话进
   * 入单写队列执行；一个会话的介质写失败保留该行并汇总抛出，不阻断其他会话。
   * @returns 清除或归档的记录数。
   * @throws 任一会话的介质写入或删除失败时原样抛出该错误。
   */
  async sweep(): Promise<number> {
    if (this.#disposed) return 0
    const now = this.#now()
    const sessions = new Set<string>()
    for (const record of this.#records.values()) sessions.add(record.sessionId)
    let swept = 0
    let failure: unknown
    for (const sessionId of sessions) {
      try {
        swept += await this.#enqueue(sessionId, () => this.#sweepSession(sessionId, undefined, now))
      } catch (error: unknown) {
        // 该会话的失败保留其记录待重试；其他会话照常清扫，失败最后汇总暴露。
        this.#noteDomainFault(error)
        failure = error
      }
    }
    if (failure !== undefined) throw failure
    return swept
  }

  /**
   * 释放账本：先等全部会话单写队列排空（挂起写入放行完成），再清内存索引；
   * 之后新写与变更一律失败。并发调用共享同一次排空，与首次调用结算一致。
   */
  dispose(): Promise<void> {
    this.#disposed = true
    this.#disposeSettled ??= this.#drain()
    return this.#disposeSettled
  }

  /** 执行唯一一次排空；挂起写入完成后再清内存索引。 */
  async #drain(): Promise<void> {
    const tails = [...this.#sessionQueues.values()].map(entry => entry.tail)
    this.#sessionQueues.clear()
    await Promise.allSettled(tails)
    this.#records.clear()
  }

  /**
   * 判断同一草稿版本是否已有开放意图：同会话、同代次、同展示版本，且不能证
   * 明是另一稿（草稿 id 两侧都可核实且不同时明确是不同稿）；未被明确拒绝
   * （占用、已派发、受理、结果不明与已归档的记录都阻塞重复确认）。
   */
  #findOpenByDraft(input: DraftIdentity & { readonly sessionId: string }): OperationRecord | undefined {
    return this.ofSession(input.sessionId).find(record =>
      record.phase !== 'rejected' && sameDraftOf(record, input))
  }

  /**
   * 判断一次确认是否落在坏行墓碑上：同会话、代次与展示版本，且不能证明是另
   * 一稿。墓碑与确认都能核实草稿 id 且不同时，坏行只隔离它自己的草稿，不伤
   * 及另一稿；任一侧缺少草稿 id 时保守阻塞。
   */
  #blockedByIsolatedDraftOf(input: DraftIdentity & { readonly sessionId: string }): boolean {
    for (const draft of this.#isolatedDrafts) {
      if (draft.sessionId !== input.sessionId) continue
      if (!sameDraftOf(draft, input)) continue
      return true
    }
    return false
  }

  /**
   * 判断一次确认是否落在坏行键墓碑上：同会话同代次的同一确认消息键在坏行待
   * 人工处置期间不得再次消费，无论确认归属哪一稿或哪一版本。
   */
  #blockedByIsolatedKeyOf(input: { readonly sessionId: string; readonly generation: number; readonly confirmationMessageKey: string }): boolean {
    for (const key of this.#isolatedKeys) {
      if (key.sessionId === input.sessionId && key.generation === input.generation && key.confirmationMessageKey === input.confirmationMessageKey) {
        return true
      }
    }
    return false
  }

  /**
   * 判断一次确认是否落在坏摘要行键上：按确认的会话、代次、确认键与可核实的稿
   * 号派生摘要行键，与坏行实际行键精确匹配。行键由摘要作用域材料派生，派生出
   * 同一行键的确认就是坏行材料对应的确认；派生不出对应键（如无稿号确认对带稿
   * 号受理稿键）或材料不同的确认互不相干，坏行不伤及它们。
   */
  #blockedByIsolatedTombstoneKeyOf(input: BeginOperationInput): boolean {
    const rowKeys = [tombstoneRowKeyOf({
      schemaVersion: TOMBSTONE_SCHEMA_VERSION,
      kind: TOMBSTONE_KIND,
      scope: 'message-key',
      sessionDigest: payloadDigestOf(input.sessionId),
      generation: input.generation,
      keyDigest: payloadDigestOf(input.confirmationMessageKey),
      // 清扫时刻不进行键：任意占位值不影响派生行键。
      sweptAt: 0,
    })]
    if (input.draftId !== undefined) {
      rowKeys.push(tombstoneRowKeyOf({
        schemaVersion: TOMBSTONE_SCHEMA_VERSION,
        kind: TOMBSTONE_KIND,
        scope: 'accepted-draft',
        sessionDigest: payloadDigestOf(input.sessionId),
        generation: input.generation,
        revision: input.revision,
        draftDigest: payloadDigestOf(input.draftId),
        sweptAt: 0,
      }))
    }
    return rowKeys.some(rowKey => this.#isolatedTombstoneKeys.has(rowKey))
  }

  /**
   * 判断一次确认是否落在受理稿摘要上：同会话摘要、同代次与同展示版本，且不
   * 能证明是另一稿。摘要缺稿依据（旧记录）或本次确认缺稿 id（旧调用）任一
   * 成立时保守视为同一稿；摘要在则该稿该版不再登记付费意图，与其他稿号、新
   * 版本、其他代次与其他会话无关。
   */
  #blockedByAcceptedTombstoneOf(input: DraftIdentity & { readonly sessionId: string }): boolean {
    const sessionDigest = payloadDigestOf(input.sessionId)
    for (const tombstone of this.#tombstones.values()) {
      if (tombstone.scope !== 'accepted-draft') continue
      if (tombstone.sessionDigest !== sessionDigest || tombstone.generation !== input.generation) continue
      if (tombstone.revision !== input.revision) continue
      // 任一侧缺少稿依据都无法证明是另一稿：保守阻塞，不放宽旧行为。
      if (tombstone.draftDigest === undefined || input.draftId === undefined) return true
      if (tombstone.draftDigest === payloadDigestOf(input.draftId)) return true
    }
    return false
  }

  /**
   * 判断一次确认的消息键是否已被终局清除的记录消费过：同会话摘要、同代次的
   * 同确认键不得再次消费，也不得换稿或换版重复用。受理与明确拒绝的记录都留
   * 键摘要，防重不随时间解除。
   */
  #blockedByConsumedTombstoneKeyOf(input: { readonly sessionId: string; readonly generation: number; readonly confirmationMessageKey: string }): boolean {
    const sessionDigest = payloadDigestOf(input.sessionId)
    const keyDigest = payloadDigestOf(input.confirmationMessageKey)
    for (const tombstone of this.#tombstones.values()) {
      if (tombstone.scope !== 'message-key') continue
      if (tombstone.sessionDigest === sessionDigest && tombstone.generation === input.generation && tombstone.keyDigest === keyDigest) {
        return true
      }
    }
    return false
  }

  /** 判断会话容量是否允许新写；容量满先数未终局记录，仍超则拒绝。 */
  #hasCapacity(sessionId: string): boolean {
    const records = this.ofSession(sessionId)
    if (records.length < this.#options.maxRecordsPerSession) return true
    return false
  }

  /**
   * 在会话单写队列内执行清扫；调用方必须已持有该会话的队列（公开 sweep 经
   * `#enqueue` 进入，容量路径在 begin 的队列任务内直接调用）。介质写入或删除
   * 失败时保留内存记录并原样抛出——不先从内存移除，可重试；终局清除前的摘
   * 要写入失败同样保留原记录。调用方决定失败是汇总暴露（清扫）还是独立容纳
   * （容量清扫）。
   */
  async #sweepSession(sessionId: string, filter: ((record: OperationRecord) => boolean) | undefined, now = this.#now()): Promise<number> {
    if (this.#disposed) return 0
    let count = 0
    for (const record of this.ofSession(sessionId)) {
      if (filter !== undefined && !filter(record)) continue
      // 冷启动对账先行：把载入归一化与终局残留清理的结论尽早持久化到介质。
      // 写入失败原样抛出，标记保留待下轮重试。
      if (this.#staleOnDisk.has(record.operationId)) {
        await this.#persistForSweepOf(record)
        continue
      }
      // 原请求重放窗口独立到期：先于记录保留期清除补交资格与原载荷。
      if (now - record.updatedAt <= this.#options.recordTtlMs) {
        if (record.archivedAt === undefined && record.replay !== undefined && record.replay.until <= now) {
          if (record.phase === 'uncertain') {
            // 无受理 ID 的不确定记录补交资格终止：自动动作（补交）就此停止，
            // 按未决到期归档——清除幂等键与原请求载荷，保留阻止旧确认重入及
            // 人工核对所需的最小状态。
            const archived = archivedOf(record, now)
            await this.#persistForSweepOf(archived)
            this.#records.set(record.operationId, archived)
            count += 1
          } else {
            // 其余记录只清除补交材料，继续等待受理写回或保留期处置。
            const stripped: OperationRecord = { ...record, replay: undefined, replayDigest: undefined, updatedAt: now }
            await this.#persistForSweepOf(stripped)
            this.#records.set(record.operationId, stripped)
          }
        }
        continue
      }
      if (record.phase === 'rejected' || (record.phase === 'accepted' && record.wait.terminal !== undefined)) {
        // 终局记录到期清除：先留存不可逆的最小防重摘要，再删介质、收内存；
        // 摘要或删除失败时两侧都保留待重试。
        await this.#persistTombstonesForSweepOf(record, now)
        await this.#options.persister?.remove(record.operationId)
        this.#records.delete(record.operationId)
        count += 1
        continue
      }
      if (record.archivedAt !== undefined) continue
      // 未决记录到期归档：停止自动动作、去除重放材料，保留最小核对状态。
      const archived = archivedOf(record, now)
      await this.#persistForSweepOf(archived)
      this.#records.set(record.operationId, archived)
      count += 1
    }
    return count
  }

  /** 持久化一条记录；失败返回 false，调用方不得落内存。 */
  async #persist(record: OperationRecord): Promise<boolean> {
    const persister = this.#options.persister
    if (persister === undefined) return true
    try {
      await persister.put(record)
      this.#staleOnDisk.delete(record.operationId)
      return true
    } catch (error: unknown) {
      // 域级未知状态意味着介质状态不可核实：上报宿主停写整个域；普通写失败
      // 仅按本次失败处理。
      this.#noteDomainFault(error)
      return false
    }
  }

  /**
   * 清扫路径的持久化：失败原样抛出，由调用方按会话容纳；成功后介质与内存
   * 一致，冷启动对账标记随之解除。
   * @param record - 待写回的完整记录。
   * @returns nothing。
   * @throws 持久化面的错误原样传播。
   */
  async #persistForSweepOf(record: OperationRecord): Promise<void> {
    const persister = this.#options.persister
    if (persister === undefined) return
    await persister.put(record)
    this.#staleOnDisk.delete(record.operationId)
  }

  /**
   * 清扫路径的摘要持久化：逐行先写介质再落内存，任一行失败原样抛出由调用方
   * 按会话容纳（记录保留待重试；重试重写全部行，同键覆盖幂等）；无持久化面
   * 或该面不承载摘要时只落进程内存。行键命中坏摘要行键时跳过介质写——坏行
   * 原文待人工处置不得覆盖，内存摘要照常登记，防重由坏行键与内存摘要共同承担。
   * @param record - 待清除的终局记录。
   * @param now - 清扫时刻。
   * @returns nothing。
   * @throws 持久化面的错误原样传播。
   */
  async #persistTombstonesForSweepOf(record: OperationRecord, now: number): Promise<void> {
    const tombstones = tombstonesOf(record, now)
    for (const tombstone of tombstones) {
      const rowKey = tombstoneRowKeyOf(tombstone)
      if (!this.#isolatedTombstoneKeys.has(rowKey)) await this.#options.persister?.putTombstone?.(tombstone)
      this.#tombstones.set(rowKey, tombstone)
    }
  }

  /**
   * 记录一次持久化面错误中的域级未知状态：置位隔离并上报宿主（同一域只上报
   * 一次）；普通可重试写失败不上报。
   * @param error - 持久化面抛出的错误。
   * @returns nothing。
   */
  #noteDomainFault(error: unknown): void {
    if (this.#quarantined || !isDomainQuarantineError(error)) return
    this.#quarantined = true
    this.#options.onDomainFault?.(error)
  }

  /**
   * 把一次读写挂到会话单写队列的尾部。队尾结算后标记条目可清理，仅当它仍是
   * 当前条目时生效；越过阈值的清理只移除已结算条目——挂起中的队列保留，后
   * 继任务不被清理断开。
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

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }
}
