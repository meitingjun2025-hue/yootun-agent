/**
 * 微信视频草稿的持久化载荷与冷启动恢复核心：载荷是纯结构引用（媒体 id、
 * 展示号、暂存标识、模型画面描述、候选与提醒关联、失败角度、判图未结清记
 * 录及模板指纹），不含聊天原文、媒体二进制、入站登记、展示回执或任何凭据。
 * 可选的归属证据成分（受理时主绑定聊天、机器人 id 与原会话归属材料摘要）
 * 供恢复裁决核对原会话身份；缺席表示旧行无归属依据。读入按版本严格校验业
 * 务载荷与会话归属；恢复保留原模板、展示号域与仍有效的槽位，暂存过期、暂
 * 存归属不符或角度失效的项单独列出而不丢弃其余可用素材，未判完的判图、未
 * 决候选与失败图恢复后继续阻断齐图，展示资格一律撤销——重新展示前旧入站
 * 不可触发创建。持久化接线与暂存、模板的实际核对由宿主经
 * {@link DraftRecoveryPorts} 提供，本模块不创建存储。
 * @module
 */
import z from 'zod'
import type { DraftSlot, SessionDraft } from './draft.ts'
import type { OperationOwnership } from './operation-store.ts'
import { sessionDigest } from './stage.ts'

/** 草稿持久化格式版本。 */
export const DRAFT_SCHEMA_VERSION = 1

/** 持久化的一条槽位引用。 */
export interface DraftSlotRecord {
  /** 工作流步骤键。 */
  readonly angle: string
  /** 占据槽位的图片媒体 id。 */
  readonly mediaId: string
  /** 该图片的用户发送展示号，从 1 起。 */
  readonly ordinal: number
  /** 本地暂存标识。 */
  readonly stagedId: string
}

/**
 * 草稿的持久化记录；同一会话按 `sessionId + generation` 核对归属。不含展示
 * 版本与回执时刻——任何恢复都先撤展示资格，持久化它们只会制造复活旧确认的
 * 依据。
 */
export interface DraftRecord {
  /** 持久化格式版本。 */
  readonly schemaVersion: typeof DRAFT_SCHEMA_VERSION
  /** 草稿身份；恢复保留原值，重置后产生新值。 */
  readonly draftId: string
  /** 托管会话 id；归属核对成分。 */
  readonly sessionId: string
  /** 会话代次；归属核对成分，代次前进后旧草稿不恢复。 */
  readonly generation: number
  /** 内容版本；恢复保留原值，保证按版本判重的意图关系不乱。 */
  readonly revision: number
  /** 保存时的模板 id；模板已不在当前配置时恢复为 undefined。 */
  readonly versionId: string | undefined
  /** 下一个可分配展示号。 */
  readonly nextOrdinal: number
  /** 图片媒体 id → 展示号的持久化对。 */
  readonly ordinals: readonly (readonly [string, number])[]
  /** 已占用槽位的持久化引用。 */
  readonly slots: readonly DraftSlotRecord[]
  /** 车型/车色/徽标一致性提醒。 */
  readonly notices: readonly string[]
  /** 未使用图片的模型画面描述对。 */
  readonly unassigned: readonly (readonly [string, string])[]
  /** 读取失败图片的展示号。 */
  readonly failed: readonly number[]
  /** 同角度多候选：角度 → 候选媒体 id；候选解决后为空并从载荷省略。 */
  readonly candidates?: readonly (readonly [string, readonly string[]])[] | undefined
  /** 提醒与图片的关联：媒体 id → 关联提醒文本。 */
  readonly noticeRefs?: readonly (readonly [string, readonly string[]])[] | undefined
  /** 角度 → 该角度最近一次失败图的展示号。 */
  readonly failedByAngle?: readonly (readonly [string, number])[] | undefined
  /** 当前判图轮次内已提交待结算的媒体 id；恢复后继续阻断齐图直到判图结清。 */
  readonly processedIds?: readonly string[] | undefined
  /** 最近一次内容核对所用的模板指纹；宿主比对配置指纹决定旧汇总是否仍有效。 */
  readonly specDigest?: string | undefined
  /** 受理时主绑定聊天键；归属证据成分，缺席表示旧行无归属依据。 */
  readonly homeChat?: string | undefined
  /** 受理时主绑定机器人 id；归属证据成分。 */
  readonly botId?: string | undefined
  /** 受理时固化的原会话归属材料；摘要成分供恢复裁决核对，预设保留明文。 */
  readonly ownership?: OperationOwnership | undefined
  /** 保存时刻。 */
  readonly savedAt: number
}

/**
 * 随草稿载荷保存的归属证据；三成分齐全才构成可裁决依据，恢复时原样透传。
 * 摘要成分与操作记录的归属材料同派生口径（`sessionOwnershipOf`），预设保留
 * 明文供恢复裁决。
 */
export interface DraftOwnershipEvidence {
  /** 受理时主绑定聊天键。 */
  readonly homeChat: string
  /** 受理时主绑定机器人 id。 */
  readonly botId: string
  /** 受理时固化的原会话归属材料。 */
  readonly ownership: OperationOwnership
}

/** 单条记录的持久化 schema；跨字段一致性在此强制，损坏行不进入账本。 */
export const draftRecordSchema = z.object({
  schemaVersion: z.literal(DRAFT_SCHEMA_VERSION),
  draftId: z.string().min(1),
  sessionId: z.string().min(1),
  generation: z.number().int().min(0),
  revision: z.number().int().min(1),
  versionId: z.string().min(1).optional(),
  nextOrdinal: z.number().int().min(1),
  ordinals: z.array(z.tuple([z.string().min(1), z.number().int().min(1)])),
  slots: z.array(z.object({
    angle: z.string().min(1),
    mediaId: z.string().min(1),
    ordinal: z.number().int().min(1),
    stagedId: z.string().min(1),
  })),
  notices: z.array(z.string()),
  unassigned: z.array(z.tuple([z.string().min(1), z.string()])),
  failed: z.array(z.number().int().min(1)),
  candidates: z.array(z.tuple([z.string().min(1), z.array(z.string().min(1)).min(1)])).optional(),
  noticeRefs: z.array(z.tuple([z.string().min(1), z.array(z.string().min(1)).min(1)])).optional(),
  failedByAngle: z.array(z.tuple([z.string().min(1), z.number().int().min(1)])).optional(),
  processedIds: z.array(z.string().min(1)).optional(),
  specDigest: z.string().min(1).optional(),
  homeChat: z.string().min(1).refine(value => value.trim() !== '', { message: 'home chat must not be blank' }).optional(),
  botId: z.string().min(1).refine(value => value.trim() !== '', { message: 'bot id must not be blank' }).optional(),
  // 归属材料的摘要固定为 64 位十六进制，与操作记录的归属材料同校验口径。
  ownership: z.object({
    ownerDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    cwdDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    keyDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    agentPreset: z.string().min(1),
  }).optional(),
  savedAt: z.number(),
}).superRefine((record, issues) => {
  const mediaByOrdinal = new Map<number, string>()
  for (const [mediaId, ordinal] of record.ordinals) {
    // 同一展示号不换图片：媒体 id 与展示号必须互为单射。
    const owner = mediaByOrdinal.get(ordinal)
    if (owner !== undefined && owner !== mediaId) {
      issues.addIssue({ code: 'custom', message: `ordinal ${ordinal} maps to multiple media ids` })
    }
    mediaByOrdinal.set(ordinal, mediaId)
  }
  const mediaIds = new Set(record.ordinals.map(([mediaId]) => mediaId))
  if (mediaIds.size !== record.ordinals.length) {
    issues.addIssue({ code: 'custom', message: 'duplicate media id in ordinals' })
  }
  // 一个槽一图、一图最多占一槽、一份暂存只服务一个槽：重复引用是损坏行。
  const slotAngles = new Set<string>()
  const slotMediaIds = new Set<string>()
  const slotStagedIds = new Set<string>()
  for (const slot of record.slots) {
    if (slotAngles.has(slot.angle)) {
      issues.addIssue({ code: 'custom', message: `duplicate slot for angle ${slot.angle}` })
    }
    if (slotMediaIds.has(slot.mediaId)) {
      issues.addIssue({ code: 'custom', message: `media id ${slot.mediaId} occupies multiple slots` })
    }
    if (slotStagedIds.has(slot.stagedId)) {
      issues.addIssue({ code: 'custom', message: `staged reference ${slot.stagedId} occupies multiple slots` })
    }
    slotAngles.add(slot.angle)
    slotMediaIds.add(slot.mediaId)
    slotStagedIds.add(slot.stagedId)
  }
  for (const slot of record.slots) {
    if (mediaByOrdinal.get(slot.ordinal) !== slot.mediaId) {
      issues.addIssue({ code: 'custom', message: `slot ${slot.angle} does not match the ordinal mapping` })
    }
  }
  for (const [mediaId] of record.unassigned) {
    if (!mediaIds.has(mediaId)) {
      issues.addIssue({ code: 'custom', message: 'unassigned media id is missing from the ordinal mapping' })
    }
  }
  for (const ordinal of record.failed) {
    if (!mediaByOrdinal.has(ordinal)) {
      issues.addIssue({ code: 'custom', message: 'failed ordinal is missing from the ordinal mapping' })
    }
  }
  // 扩展引用字段只允许指向本记录已登记的图片与已登记的提醒文本。
  const ordinalValues = new Set(record.ordinals.map(([, ordinal]) => ordinal))
  const noticeTexts = new Set(record.notices)
  const candidateAngles = new Set<string>()
  for (const [angle, list] of record.candidates ?? []) {
    if (candidateAngles.has(angle)) {
      issues.addIssue({ code: 'custom', message: `duplicate candidate entry for angle ${angle}` })
    }
    candidateAngles.add(angle)
    for (const mediaId of list) {
      if (!mediaIds.has(mediaId)) {
        issues.addIssue({ code: 'custom', message: `candidate media id ${mediaId} is missing from the ordinal mapping` })
      }
    }
  }
  const noticeRefMediaIds = new Set<string>()
  for (const [mediaId, texts] of record.noticeRefs ?? []) {
    if (noticeRefMediaIds.has(mediaId)) {
      issues.addIssue({ code: 'custom', message: `duplicate notice reference for media id ${mediaId}` })
    }
    noticeRefMediaIds.add(mediaId)
    if (!mediaIds.has(mediaId)) {
      issues.addIssue({ code: 'custom', message: `notice reference media id ${mediaId} is missing from the ordinal mapping` })
    }
    for (const text of texts) {
      if (!noticeTexts.has(text)) {
        issues.addIssue({ code: 'custom', message: `notice reference text is missing from notices: ${text}` })
      }
    }
  }
  const failedByAngleEntries = new Set<string>()
  for (const [angle, ordinal] of record.failedByAngle ?? []) {
    if (failedByAngleEntries.has(angle)) {
      issues.addIssue({ code: 'custom', message: `duplicate failed-angle entry for angle ${angle}` })
    }
    failedByAngleEntries.add(angle)
    if (!ordinalValues.has(ordinal)) {
      issues.addIssue({ code: 'custom', message: `failed-angle ordinal ${ordinal} is missing from the ordinal mapping` })
    }
  }
  if (record.processedIds !== undefined && new Set(record.processedIds).size !== record.processedIds.length) {
    issues.addIssue({ code: 'custom', message: 'duplicate media id in processed ids' })
  }
  for (const mediaId of record.processedIds ?? []) {
    if (!mediaIds.has(mediaId)) {
      issues.addIssue({ code: 'custom', message: `processed media id ${mediaId} is missing from the ordinal mapping` })
    }
  }
  const maxOrdinal = record.ordinals.reduce((max, [, ordinal]) => Math.max(max, ordinal), 0)
  if (record.nextOrdinal <= maxOrdinal) {
    issues.addIssue({ code: 'custom', message: 'next ordinal must be greater than every assigned ordinal' })
  }
})

/**
 * 把 schema 解析输出规整为正本形态的记录：兼容旧格式行缺席的 `versionId`，
 * 解析输出把它标成可选属性，而 `DraftRecord` 要求该键必在；显式补出
 * `undefined` 键即可。`JSON.stringify` 省略 `undefined` 值的键，写回介质的
 * 字节与旧行一致，模板行为不变。
 * @param parsed - {@link draftRecordSchema} 的解析输出。
 * @returns 正本形态的草稿记录。
 */
export function draftRecordOf(parsed: z.output<typeof draftRecordSchema>): DraftRecord {
  return { ...parsed, versionId: parsed.versionId }
}

/** 恢复时宿主提供的核对端口；实际暂存与模板核对由持久化接线方实现。 */
export interface DraftRecoveryPorts {
  /**
   * 核对一个本地暂存引用当前是否仍可读。
   * @param stagedId - 服务端生成的暂存标识。
   * @param media - 槽位的原图片与原主聊天；实现可按它们复核暂存归属，缺席
   *   时（行无受理主聊天证据）只按暂存标识核对。参数可选，既有实现不受影响。
   * @returns 仍可读时为 true；允许异步核对。
   */
  stagedReadable(stagedId: string, media?: { readonly mediaId: string; readonly chat?: string }): boolean | Promise<boolean>
  /**
   * 解析模板版本当前的步骤键。
   * @param versionId - 模板版本 id；undefined 表示未显式选择模板，按宿主
   *   已解析的默认工作流给出步骤键，不得在恢复侧假定任何具体模板名。
   * @returns 当前的步骤键顺序；undefined 表示无法按任何工作流核对角度。
   */
  versionSteps(versionId: string | undefined): readonly string[] | undefined
}

/** 恢复时无法保留的项；由宿主单独提示，不静默丢弃。 */
export interface LostDraftItem {
  /** 失效槽位的角度；模板整体缺失时也给出原角度供提示。 */
  readonly angle: string
  /** 该图片的用户发送展示号。 */
  readonly ordinal: number
  /** 图片媒体 id。 */
  readonly mediaId: string
  /** 失效原因。 */
  readonly reason: 'staged_expired' | 'staged_foreign' | 'template_missing' | 'angle_removed'
}

/** 版本字段的整行探测；其余字段不校验，用于把未知格式与坏载荷分开。 */
const draftVersionProbeSchema = z.object({ schemaVersion: z.literal(DRAFT_SCHEMA_VERSION) }).loose()

/** stagedId 的会话摘要前缀形态；完整布局为 `${摘要 16 hex}-${UUID}`。 */
const STAGED_ID_DIGEST_PREFIX = /^[0-9a-f]{16}-/

/** 恢复结果：核对通过的草稿与失效项，或明确的拒绝原因。 */
export type DraftRestoreOutcome =
  | { readonly ok: true; readonly draft: SessionDraft; readonly lost: readonly LostDraftItem[]; readonly templateMissing: boolean; readonly ownership?: DraftOwnershipEvidence }
  | { readonly ok: false; readonly reason: 'bad_payload' | 'unknown_format' | 'session_mismatch' }

/** 恢复的预期归属；由宿主按当前会话的实际代次给出。 */
export interface DraftRecoveryTarget {
  /** 托管会话 id。 */
  readonly sessionId: string
  /** 当前会话代次。 */
  readonly generation: number
}

/**
 * 把内存草稿编码为持久化记录；编码结果先按同一 schema 自校验，写出必合法。
 * 只写入结构性引用：媒体 id、展示号、暂存标识、模型画面描述、提醒及其关联、
 * 候选、失败角度、判图未结清记录与模板指纹，不含聊天原文、媒体二进制、入站
 * 登记、展示回执或任何凭据。受理时固化的归属证据可选随载荷保存，供恢复裁决
 * 核对原会话身份。为空的扩展字段与缺席的证据从载荷省略，与旧格式行共用同一
 * 缺席语义。
 * @param sessionId - 托管会话 id；归属核对成分。
 * @param generation - 当前会话代次；归属核对成分。
 * @param draft - 要保存的内存草稿。
 * @param savedAt - 保存时刻。
 * @param evidence - 受理时固化的归属证据；缺席按旧行语义省略证据成分。
 * @returns 可直接交给持久化面的记录。
 */
export function encodeDraftRecord(sessionId: string, generation: number, draft: SessionDraft, savedAt: number, evidence?: DraftOwnershipEvidence): DraftRecord {
  const record: DraftRecord = {
    schemaVersion: DRAFT_SCHEMA_VERSION,
    draftId: draft.draftId,
    sessionId,
    generation,
    revision: draft.revision,
    versionId: draft.versionId,
    nextOrdinal: draft.nextOrdinal,
    ordinals: [...draft.ordinals.entries()],
    slots: [...draft.slots.entries()].map(([angle, slot]) => ({
      angle,
      mediaId: slot.mediaId,
      ordinal: slot.ordinal,
      stagedId: slot.stagedId,
    })),
    notices: [...draft.notices],
    unassigned: [...draft.unassigned.entries()],
    failed: [...draft.failed],
    ...(draft.candidates !== undefined && draft.candidates.size > 0 ? { candidates: [...draft.candidates] } : {}),
    ...(draft.noticeRefs !== undefined && draft.noticeRefs.size > 0 ? { noticeRefs: [...draft.noticeRefs] } : {}),
    ...(draft.failedByAngle !== undefined && draft.failedByAngle.size > 0 ? { failedByAngle: [...draft.failedByAngle] } : {}),
    ...(draft.processedIds !== undefined && draft.processedIds.size > 0 ? { processedIds: [...draft.processedIds] } : {}),
    ...(draft.specDigest === undefined ? {} : { specDigest: draft.specDigest }),
    ...(evidence === undefined ? {} : { homeChat: evidence.homeChat, botId: evidence.botId, ownership: evidence.ownership }),
    savedAt,
  }
  const parsed = draftRecordSchema.parse(record)
  return parsed as DraftRecord
}

/**
 * 从持久化记录恢复内存草稿：先按版本严格校验业务载荷，再核对会话归属，
 * 然后保留原模板、展示号域与仍有效的槽位。模板缺失、槽位角度失效、暂存
 * 归属不符或暂存不可读的项单独列入 `lost`，不丢弃其余可用素材；候选、
 * 提醒关联、失败角度、判图未结清记录与模板指纹一并保留，判图未结清或未
 * 决候选的草稿恢复后继续阻断齐图，直到宿主重新核对结清。展示资格一律撤
 * 销；入站登记不属于草稿载荷，恢复不携带、也不得由接线方补登记。
 * @param raw - 持久化面上的原始记录。
 * @param expected - 预期的会话归属。
 * @param ports - 暂存与模板核对端口。
 * @returns 恢复结果；载荷损坏、版本未知或归属不符时拒绝该行且不改动介质。
 *   三成分齐全的归属证据经 `ownership` 透传供恢复裁决，任一缺席按旧行语义
 *   不携带归属依据。
 */
export async function restoreDraft(raw: unknown, expected: DraftRecoveryTarget, ports: DraftRecoveryPorts): Promise<DraftRestoreOutcome> {
  const parsed = draftRecordSchema.safeParse(raw)
  if (!parsed.success) {
    // 版本字段本身不通过的行按未知格式处理（留住原行、标记不可写由接线方执
    // 行）；版本已知而业务载荷损坏的行按坏载荷隔离。
    const unknownVersion = !draftVersionProbeSchema.safeParse(raw).success
    return { ok: false, reason: unknownVersion ? 'unknown_format' : 'bad_payload' }
  }
  const record = parsed.data
  if (record.sessionId !== expected.sessionId || record.generation !== expected.generation) {
    return { ok: false, reason: 'session_mismatch' }
  }
  // versionId 为 undefined 表示未显式选择模板，由宿主按已解析的默认工作流核对。
  const steps = ports.versionSteps(record.versionId)
  const templateMissing = steps === undefined
  // stagedId 布局为 `${sessionDigest}-${UUID}`：摘要不符的引用不属于本会话，
  // 不得凭「文件可读」进入可确认草稿。
  const stagingDigest = sessionDigest(expected.sessionId)
  const lost: LostDraftItem[] = []
  const slots = new Map<string, DraftSlot>()
  for (const slot of record.slots) {
    if (templateMissing || steps === undefined || !steps.includes(slot.angle)) {
      lost.push({ angle: slot.angle, ordinal: slot.ordinal, mediaId: slot.mediaId, reason: templateMissing ? 'template_missing' : 'angle_removed' })
      continue
    }
    if (!STAGED_ID_DIGEST_PREFIX.test(slot.stagedId) || slot.stagedId.slice(0, 16) !== stagingDigest) {
      lost.push({ angle: slot.angle, ordinal: slot.ordinal, mediaId: slot.mediaId, reason: 'staged_foreign' })
      continue
    }
    if (!await ports.stagedReadable(slot.stagedId, { mediaId: slot.mediaId, ...(record.homeChat === undefined ? {} : { chat: record.homeChat }) })) {
      lost.push({ angle: slot.angle, ordinal: slot.ordinal, mediaId: slot.mediaId, reason: 'staged_expired' })
      continue
    }
    slots.set(slot.angle, { mediaId: slot.mediaId, ordinal: slot.ordinal, stagedId: slot.stagedId })
  }
  const draft: SessionDraft = {
    draftId: record.draftId,
    revision: record.revision,
    // 模板已不在当前配置时回落默认版本，由宿主提示用户重新选择。
    versionId: templateMissing ? undefined : record.versionId,
    shownRevision: undefined,
    slots,
    ordinals: new Map(record.ordinals),
    nextOrdinal: record.nextOrdinal,
    notices: [...record.notices],
    unassigned: new Map(record.unassigned),
    failed: new Set(record.failed),
    // 载荷缺席的扩展字段在恢复草稿上保持缺席，与旧格式行的语义一致。
    ...(record.candidates === undefined ? {} : { candidates: new Map<string, readonly string[]>(record.candidates) }),
    ...(record.noticeRefs === undefined ? {} : { noticeRefs: new Map<string, readonly string[]>(record.noticeRefs) }),
    ...(record.failedByAngle === undefined ? {} : { failedByAngle: new Map(record.failedByAngle) }),
    ...(record.processedIds === undefined ? {} : { processedIds: new Set(record.processedIds) }),
    ...(record.specDigest === undefined ? {} : { specDigest: record.specDigest }),
  }
  // 归属证据三成分齐全才构成可裁决依据并透传；任一缺席按旧行语义不携带归
  // 属依据，宿主按既有核对口径处置。
  const evidence: DraftOwnershipEvidence | undefined = record.homeChat === undefined || record.botId === undefined || record.ownership === undefined
    ? undefined
    : { homeChat: record.homeChat, botId: record.botId, ownership: record.ownership }
  return { ok: true, draft, lost, templateMissing, ...(evidence === undefined ? {} : { ownership: evidence }) }
}
