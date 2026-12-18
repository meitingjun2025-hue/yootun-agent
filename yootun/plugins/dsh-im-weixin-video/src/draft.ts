/**
 * 微信视频工作流的会话草稿账本：一份草稿、一次内容变更一个新版本。展示号按
 * 真实入站顺序在图片到达时分配；槽位、候选与展示资格由宿主持有，模型只通过
 * 工具读写。内容变更递增版本并撤销展示资格；同一展示号不换图片。同一会话
 * 重置或冷启动恢复后版本严格前进，旧版的迟到展示回执不会标到新草稿上。
 * @module
 */
import { randomUUID } from 'node:crypto'
import type { FrozenMedia, FrozenSpec } from './operation-store.ts'
import type { ResolvedWorkflow } from './workflow.ts'
import { ordinalizeMediaRefs, parameterLineOf, reviewSummaryText, SUMMARY_CONFIRM_LINE, type PictureNote } from './replies.ts'

/** 一个已占用槽位：角度、占用图片与本地暂存。 */
export interface DraftSlot {
  /** 占据槽位的图片媒体 id。 */
  mediaId: string
  /** 该图片的用户发送展示号，从 1 起。 */
  ordinal: number
  /** 本地暂存标识。 */
  stagedId: string
}

/** 一个会话的草稿状态。 */
export interface SessionDraft {
  /** 草稿身份；重置后产生新值，持久化恢复保留原值。 */
  readonly draftId: string
  /** 内容版本；内容变更递增并撤销展示资格。 */
  revision: number
  /** 当前模板 id；未显式选择时为 undefined（回落默认版本）。 */
  versionId: string | undefined
  /** 已完整展示汇总的版本；缺省回执不记展示。 */
  shownRevision: number | undefined
  /** 角度 → 槽位。 */
  slots: Map<string, DraftSlot>
  /** 图片媒体 id → 展示号。 */
  ordinals: Map<string, number>
  /** 下一个可分配展示号。 */
  nextOrdinal: number
  /** 车型/车色/徽标一致性提醒；换掉相关图后移除。 */
  notices: string[]
  /** 未使用图片的模型画面描述。 */
  unassigned: Map<string, string>
  /** 读取失败图片的展示号集合。 */
  failed: Set<number>
  /** 同角度多候选：角度 → 候选媒体 id（按提交顺序），候选解决后移除；恢复的草稿缺席。 */
  candidates?: Map<string, readonly string[]>
  /** 同一判图轮分批提交时沿用首次收图组，轮次结清后释放。 */
  collectingRound?: { roundId: string; group: { keys: string[]; guide: string } }
  /** 提醒文本 → 关联媒体 id；图被替换后按关联移除提醒，恢复的草稿缺席。 */
  noticeRefs?: Map<string, readonly string[]>
  /** 角度 → 该角度最近一次失败图的展示号；角度被新图占据后失效，恢复的草稿缺席。 */
  failedByAngle?: Map<string, number>
  /** 最近一次内容核对所用的模板指纹；配置热更后不一致时撤销展示资格。 */
  specDigest?: string
  /** 当前判图轮次内已提交过的媒体 id；轮次结清时清空，恢复的草稿缺席。 */
  processedIds?: Set<string>
}

/**
 * 会话草稿账本。进程内持有；跨重启的草稿经 {@link DraftBook.adoptRestored}
 * 收入核对后的恢复结果。每个会话记录已用过的最大版本号，重置或恢复后新草稿
 * 版本严格前进，旧版回执与按版本判重的意图都不会命中新草稿。
 */
export class DraftBook {
  readonly #drafts = new Map<string, SessionDraft>()
  readonly #floorRevisions = new Map<string, number>()

  /**
   * 取一个会话的草稿；缺席时创建新草稿，版本从本会话已用过的最大版本之后
   * 前进，只有首个会话草稿从版本 1 开始。
   * @param sessionId - 托管会话 id。
   * @returns 该会话可读写的草稿。
   */
  of(sessionId: string): SessionDraft {
    const existing = this.#drafts.get(sessionId)
    if (existing !== undefined) return existing
    const created: SessionDraft = {
      draftId: randomUUID(),
      revision: (this.#floorRevisions.get(sessionId) ?? 0) + 1,
      versionId: undefined,
      shownRevision: undefined,
      slots: new Map(),
      ordinals: new Map(),
      nextOrdinal: 1,
      notices: [],
      unassigned: new Map(),
      failed: new Set(),
      candidates: new Map(),
      noticeRefs: new Map(),
      failedByAngle: new Map(),
      processedIds: new Set(),
    }
    this.#drafts.set(sessionId, created)
    return created
  }

  /**
   * 为新到达的图片分配展示号；重投的图片不重排，不产生新号。
   * @param sessionId - 托管会话 id。
   * @param mediaIds - 按真实入站顺序排列的图片媒体 id。
   * @returns 本批新分配展示号的媒体 id。
   */
  assignOrdinals(sessionId: string, mediaIds: readonly string[]): string[] {
    const draft = this.of(sessionId)
    const assigned: string[] = []
    for (const mediaId of mediaIds) {
      if (draft.ordinals.has(mediaId)) continue
      draft.ordinals.set(mediaId, draft.nextOrdinal)
      draft.nextOrdinal += 1
      assigned.push(mediaId)
    }
    return assigned
  }

  /**
   * 记录一次内容变更：版本递增并撤销展示资格；已派发的请求仍保留原样。
   * @param sessionId - 托管会话 id。
   * @returns 变更后的版本号。
   */
  bump(sessionId: string): number {
    const draft = this.of(sessionId)
    draft.revision += 1
    draft.shownRevision = undefined
    return draft.revision
  }

  /**
   * 记录一次完整汇总展示；只有两条分件都得到确认才调用。版本号按当前草稿
   * 核对：由于重置与恢复都让版本严格前进，旧版分件的迟到回执不可能等于
   * 新草稿的版本，不会把新草稿标成已展示。
   * @param sessionId - 托管会话 id。
   * @param revision - 展示的版本。
   * @returns nothing。
   */
  markShown(sessionId: string, revision: number): void {
    const draft = this.of(sessionId)
    if (draft.revision === revision) draft.shownRevision = revision
  }

  /**
   * 换掉或腾空槽位后移除与该图片有关的提醒，保留其余提醒。
   * @param sessionId - 托管会话 id。
   * @param mediaId - 被移除的图片媒体 id；全部移除时为 undefined。
   * @returns nothing。
   */
  dropMediaReferences(sessionId: string, mediaId: string | undefined): void {
    const draft = this.of(sessionId)
    if (mediaId === undefined) return
    draft.unassigned.delete(mediaId)
    const ordinal = draft.ordinals.get(mediaId)
    if (ordinal !== undefined) draft.failed.delete(ordinal)
  }

  /**
   * 移除与一张图关联的提醒；同文本被其他图引用时保留该提醒。
   * @param sessionId - 托管会话 id。
   * @param mediaId - 被替换或已失效的图片媒体 id。
   * @returns nothing。
   */
  dropNoticeReferences(sessionId: string, mediaId: string): void {
    const draft = this.of(sessionId)
    const refs = draft.noticeRefs
    if (refs === undefined) return
    const related = refs.get(mediaId)
    if (related === undefined) return
    refs.delete(mediaId)
    draft.notices = draft.notices.filter(text => !related.includes(text))
    for (const [id, texts] of refs) {
      const remaining = texts.filter(text => !related.includes(text))
      if (remaining.length === 0) refs.delete(id)
      else refs.set(id, remaining)
    }
  }

  /**
   * 清空一个会话的草稿；显式清空或切模板后调用。已用过的版本号留作下限，
   * 之后的新草稿版本严格前进，旧版的迟到回执与按版本判重的意图都不会命中。
   * @param sessionId - 托管会话 id。
   * @returns nothing。
   */
  reset(sessionId: string): void {
    const current = this.#drafts.get(sessionId)
    if (current !== undefined) {
      const floor = this.#floorRevisions.get(sessionId) ?? 0
      this.#floorRevisions.set(sessionId, Math.max(floor, current.revision))
    }
    this.#drafts.delete(sessionId)
  }

  /**
   * 把一份通过恢复核对的持久化草稿收入账本；冷启动恢复的唯一入口。版本号
   * 留作会话的下限，后续重置与内容变更继续前进；展示资格一律撤销，重新展示
   * 前旧入站不可触发创建。
   * @param sessionId - 托管会话 id。
   * @param draft - 恢复核对产出的草稿；已核对会话归属与暂存有效性。
   * @returns nothing。
   */
  adoptRestored(sessionId: string, draft: SessionDraft): void {
    const floor = this.#floorRevisions.get(sessionId) ?? 0
    this.#floorRevisions.set(sessionId, Math.max(floor, draft.revision))
    // 任何恢复先撤展示资格：展示回执不跨进程保留，恢复后必须重新展示。
    this.#drafts.set(sessionId, { ...draft, shownRevision: undefined })
  }

  /**
   * 丢弃账本；卸载时调用。
   */
  dispose(): void {
    this.#drafts.clear()
    this.#floorRevisions.clear()
  }
}

/**
 * 判断草稿是否可以进入完整汇总核对单：所有必选槽已占用、没有失败图片、没有
 * 未决候选，且判图轮次没有未结清的已提交图片。已说明的未用图不阻断——它随
 * 核对单正文一起展示。是否已展示过由调用方核对 `shownRevision`：当前版本允许
 * 重显，未展示的版本在首次发送确认后才记展示资格。
 * @param draft - 会话草稿。
 * @param workflow - 当前解析后的工作流。
 * @returns 可以发送完整核对单时为 true。
 */
export function isReadyForSummary(draft: SessionDraft, workflow: ResolvedWorkflow): boolean {
  if (draft.failed.size > 0) return false
  if ((draft.candidates?.size ?? 0) > 0) return false
  if ((draft.processedIds?.size ?? 0) > 0) return false
  return workflow.steps.every(step => draft.slots.has(step.key))
}

/**
 * 按当前 steps 构造冻结规格；创建请求与汇总共用这一份值。
 * @param draft - 会话草稿。
 * @param workflow - 当前解析后的工作流。
 * @returns 冻结规格。
 */
export function frozenSpecOf(draft: SessionDraft, workflow: ResolvedWorkflow): FrozenSpec {
  const orderedMedia: FrozenMedia[] = workflow.steps.map(step => {
    const slot = draft.slots.get(step.key)
    if (slot === undefined) throw new Error(`draft slot ${step.key} is missing`)
    return { angle: step.key, ordinal: slot.ordinal, stagedId: slot.stagedId }
  })
  return {
    versionId: workflow.version.id,
    prompt: workflow.prompt,
    defaults: { ...workflow.defaults },
    orderedMedia,
  }
}

/**
 * 从草稿与工作流渲染汇总正文；正文与创建共用同一份值，槽位行按 steps 顺序。
 * 提醒与未用图说明里的已知媒体 id 引用替换为用户发送序号，模型回指的原始 id
 * 只保留在草稿快照里。
 * @param draft - 会话草稿。
 * @param workflow - 当前解析后的工作流。
 * @returns 汇总正文与确认行。
 */
export function renderSummaryOf(draft: SessionDraft, workflow: ResolvedWorkflow): { body: string; confirmLine: string } {
  const slots = workflow.steps.map((step, index) => {
    const slot = draft.slots.get(step.key)
    return { index: index + 1, label: step.label, ordinal: slot?.ordinal ?? 0 }
  })
  const unused: PictureNote[] = [...draft.unassigned.entries()].map(([mediaId, looksLike]) => ({
    ordinal: draft.ordinals.get(mediaId) ?? 0,
    looksLike: ordinalizeMediaRefs(looksLike, draft.ordinals),
  }))
  const failed: PictureNote[] = [...draft.failed].map(ordinal => ({ ordinal, looksLike: '读取失败' }))
  const body = reviewSummaryText({
    slots,
    parameterLine: parameterLineOf(
      workflow.defaults.duration,
      workflow.defaults.resolution,
      workflow.defaults.ratio,
      workflow.defaults.generateAudio,
      workflow.defaults.watermark,
    ),
    unused,
    failed,
    notices: draft.notices.map(text => ordinalizeMediaRefs(text, draft.ordinals)),
  })
  return { body, confirmLine: SUMMARY_CONFIRM_LINE }
}

/**
 * 判断槽位是否只缺最后一项必要素材；用于把「已具备本条内容所需的最后一项业务
 * 事实」的时点暴露给时延观测。
 * @param draft - 会话草稿。
 * @param workflow - 当前解析后的工作流。
 * @returns 缺失角度列表。
 */
export function missingAnglesOf(draft: SessionDraft, workflow: ResolvedWorkflow): string[] {
  return workflow.steps.filter(step => !draft.slots.has(step.key)).map(step => step.key)
}
