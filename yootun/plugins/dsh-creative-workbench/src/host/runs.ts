/**
 * 创建链（实施单 §3.5「创建流程」）：消费上游已验证的规格与参数（catalog 的
 * `ResolvedImageSpec`、references 的 `ResolvedReferences`、已收窄张数），组装
 * 合规请求并按注入预算做实际 UTF-8 字节断言，随后先持久登记意图再发起一次
 * MCP 创建——{@linkcode CreativeGalleryStore.registerRun} 原子判别
 * `created`/`replayed`，只有新建允许调用一次创建，同意图重放返回既有记录、
 * 绝不重发；写操作网络失败不自动重试，未发出与结果不明按确定拒绝与
 * `submissionUnknown` 投影，协议破坏保全可信远端 ID。旧端数量不符（受理少于
 * 请求）把多余槽标 `failed` 与稳定数量不符码——未受理槽不是待执行任务，不
 * 补发、不误判已扣费；受理扩张不覆盖本地状态。受理编号落盘失败或票据失效时
 * 只保存在内存待补写（{@linkcode CreativeRunService.retryPersistRemoteId} 或
 * 同意图重放触发），绝不以再次受理冒充查询。授权绑定（实施单 §3.4.7）：每个
 * 敏感动作实例——提交、补写——在首次 await 之前同步获取/确认原票（员工与授
 * 权代次），开工前与每次异步等待之后 verify 并复核服务存活、原票 `isCurrent`
 * 与新旧票据代次、员工一致；复核发现换人即确定拒绝（零登记零发送），失效后
 * 拒绝迟到落盘——写盘护栏在 store 队列内自我抑制，`onAccepted` 只在票据仍
 * 有效时携带该票据通知（跟踪单元据此绑定同一授权代次）。失效通知与关闭同步
 * 取消全部在途创建——先完成的项不抹掉其余项，被取消的请求按结果未知收口、
 * 绝不重发。意图到 MCP 幂等键
 * 是稳定映射（实施单 §3.5「创建流程」）：键取客户端随机 `intentId` 本身
 * （一次意图一个随机键），同意图恒同键、不携带员工账号或提示词、不同意图相
 * 互独立。全部状态在工厂闭包内（模块顶层无可变状态）；本模块只经 store
 * 公共 API 写索引，不在根队列内嵌套排队，不持久化参考图内容。
 * @module
 */
import {
  assertCreateRequestWithinBudget,
  buildImageRequest,
  intentDigestOf,
  type CreativeRequestBudget,
  type ResolvedImageSpec,
} from './catalog.ts'
import type { CreativeMediaConnector, IdempotencyKey, ImageCreateAcceptance, ImageCreateOutcome, SlotCount } from './media.ts'
import { asIdempotencyKey, createImageTask, IMAGE_CREATE_TOOL_NAME } from './media.ts'
import type { RemoteTaskId, RunId } from './ids.ts'
import type { GalleryRun, RunSlot, RunPhase } from './model.ts'
import type { ResolvedReferences } from './references.ts'
import type { CreativeAccessService, CreativeAccessTicket } from '../identity.ts'
import type { CreativeGalleryStore } from './store.ts'

/** 旧端数量不符的槽位稳定码：未受理槽不是待执行任务，也不误判已扣费。 */
export const CREATIVE_ACCEPTANCE_COUNT_MISMATCH = 'CREATIVE_ACCEPTANCE_COUNT_MISMATCH'
/** 受理响应破坏协议时的槽位稳定码（有可信 ID 时进入跟踪澄清）。 */
export const CREATIVE_PROTOCOL_INVALID = 'CREATIVE_PROTOCOL_INVALID'
/** 创建发出前授权丢失的稳定码：确定未发出，零写入。 */
export const CREATIVE_ACCESS_LOST = 'CREATIVE_ACCESS_LOST'

/** 创建链拒绝开工的稳定码。 */
export type CreativeSubmissionErrorCode =
  /** 当前无有效创作台授权（明确无权或不可判定）。 */
  | 'CREATIVE_ACCESS_UNAVAILABLE'
  /** 服务已关闭（卸载或授权失效驱动）；迟到提交一律拒绝。 */
  | 'CREATIVE_SUBMISSION_DISPOSED'

/** One projected submission failure: a stable code, no caller-provided values. */
export class CreativeSubmissionError extends Error {
  /** Stable machine code; the route layer localizes from this. */
  readonly code: CreativeSubmissionErrorCode

  /**
   * @param code - stable projection code.
   * @param message - static diagnostic text without prompt or reference data.
   */
  constructor(code: CreativeSubmissionErrorCode, message: string) {
    super(message)
    this.name = 'CreativeSubmissionError'
    this.code = code
  }
}

/** 一次提交命令：提示词、规格、参考与张数都已由上游解析（本模块不补默认值）。 */
export interface SubmitIntentCommand {
  /** 客户端随机意图 ID（员工根内唯一键）。 */
  readonly intentId: string
  /** 已规范化的提示词（`normalizePrompt` 产物）。 */
  readonly prompt: string
  /** 已解析的不可变规格（`resolveImageSpec` 产物）。 */
  readonly spec: ResolvedImageSpec
  /** 已解析的有序参考（`resolveReferences` 产物；Base64 只进请求不落盘）。 */
  readonly references: ResolvedReferences
  /** 已收窄张数（1–4；与参考张数互不相乘）。 */
  readonly count: SlotCount
}

/**
 * 一次提交的受理投影。`accepted` 已持久化远端 ID 并进入跟踪；`replayed` 是同
 * 一意图的重复进入（不重发）；`rejected` 是确定未受理（零写入）；`accepted-
 * unpersisted` 与 `access-lost` 保全已受理编号在内存，只允许补写 ID；`protocol-
 * invalid` 携带可信远端 ID 时已写入并进入跟踪澄清，否则按结果不明处理。
 */
export type SubmitIntentOutcome =
  | { readonly kind: 'accepted'; readonly run: GalleryRun }
  | {
    readonly kind: 'accepted-unpersisted'
    readonly run: GalleryRun
    readonly remoteId: RemoteTaskId
    readonly countMismatch: boolean
  }
  | { readonly kind: 'replayed'; readonly run: GalleryRun }
  | { readonly kind: 'rejected'; readonly run: GalleryRun; readonly code: string }
  | { readonly kind: 'submission-unknown'; readonly run: GalleryRun; readonly code: string }
  | {
    readonly kind: 'protocol-invalid'
    readonly run: GalleryRun
    readonly reason: string
    readonly remoteId: RemoteTaskId | null
  }
  | { readonly kind: 'access-lost'; readonly run: GalleryRun; readonly remoteId: RemoteTaskId | null }

/** 创建服务依赖：store、连接器、授权服务、请求预算与可选注入缝。 */
export interface CreativeRunServiceDeps {
  readonly store: CreativeGalleryStore
  readonly connector: CreativeMediaConnector
  readonly access: CreativeAccessService
  /** 创建请求的字节预算（来自插件 Config；缺省注入仅用于测试）。 */
  readonly budget: CreativeRequestBudget
  /**
   * 受理编号持久化成功后的回调（组装层接跟踪单元的 trackRun）。携带受理当
   * 次验证的票据：回调内发起的跟踪必须注入同一原票，绝不跟随其后可能的换人。
   * 仅在票据仍然有效时触发。
   */
  readonly onAccepted?: (runId: RunId, ticket: CreativeAccessTicket) => void
}

/** 创建链服务：意图去重、一次创建、受理投影与编号补写。 */
export interface CreativeRunService {
  /**
   * 提交一次生成意图：预算断言 → 原子登记（`replayed` 不重发、异摘要拒绝）→
   * 授权复核 → 恰一次创建 → 受理投影。登记失败绝不调用创建。
   */
  submitIntent(command: SubmitIntentCommand): Promise<SubmitIntentOutcome>
  /**
   * 补写一个已知但未持久化的受理编号（写盘失败或票据失效后）。只重试写 ID，
   * 绝不重发创建；run 不在可补写状态或内存没有待补写编号时返回 null。
   */
  retryPersistRemoteId(runId: RunId): Promise<SubmitIntentOutcome | null>
  /** 关闭：abort 全部在途创建（先完成者不抹掉其余项）并清空待补写编号；此后一切提交与补写立即拒绝。 */
  dispose(): void
}

/**
 * 组装创建链服务。
 * @param deps - store、连接器、授权服务与预算。
 * @returns the run service; all mutable state lives in this closure.
 */
export function createCreativeRunService(deps: CreativeRunServiceDeps): CreativeRunService {
  let disposed = false
  /** 已受理但未持久化的编号（写盘失败或票据失效保全；绝不据此重发创建）。 */
  const unpersisted = new Map<RunId, ImageCreateAcceptance>()
  /** 在途创建：取消控制器绑定其提交的原票，先完成者只移除自己，绝不抹掉其余在途。 */
  const inFlightCreates = new Map<AbortController, CreativeAccessTicket>()

  /**
   * 把 run 落到确定终态（rejected/submissionUnknown）并给全槽写稳定码。写盘
   * 护栏：排队窗口内服务关闭或票据失效则保持原 run 不变（内容零变化），调用
   * 方按返回的 null 以 access-lost 收口。
   */
  async function settleRun(run: GalleryRun, ticket: CreativeAccessTicket, phase: Extract<RunPhase, 'rejected' | 'submissionUnknown'>, code: string): Promise<GalleryRun | null> {
    const updated = await deps.store.updateRun(run.runId, (current) => {
      if (!ticketStillValid(ticket)) return current
      return {
        ...current,
        phase,
        slots: current.slots.map((slot) => ({ ...slot, errorCode: code })),
      }
    })
    return updated.phase === phase ? updated : null
  }

  /** 按受理张数给槽位打标记：不足标 failed + 数量不符码；扩张只标码不覆盖状态。 */
  function slotsAfterAcceptance(current: GalleryRun, acceptance: ImageCreateAcceptance): readonly RunSlot[] {
    if (acceptance.acceptedCount < current.requestedCount) {
      return current.slots.map((slot) =>
        slot.index <= acceptance.acceptedCount
          ? slot
          : { ...slot, remote: 'failed' as const, errorCode: CREATIVE_ACCEPTANCE_COUNT_MISMATCH },
      )
    }
    if (acceptance.acceptedCount > current.requestedCount) {
      return current.slots.map((slot) => ({ ...slot, errorCode: CREATIVE_ACCEPTANCE_COUNT_MISMATCH }))
    }
    return current.slots
  }

  /**
   * 持久化一个受理编号（只写一次）；写盘失败或被关闭/失效护栏抑制时编号转入
   * 内存保全。写盘护栏在 store 队列内复核票据，排队窗口内的失效不再落盘。
   */
  async function persistAcceptance(run: GalleryRun, acceptance: ImageCreateAcceptance, ticket: CreativeAccessTicket): Promise<SubmitIntentOutcome> {
    try {
      const updated = await deps.store.updateRun(run.runId, (current) => {
        if (!ticketStillValid(ticket)) return current
        return {
          ...current,
          phase: 'tracking',
          remoteId: acceptance.remoteId,
          slots: slotsAfterAcceptance(current, acceptance),
        }
      })
      if (updated.remoteId !== acceptance.remoteId) {
        // 写盘被护栏抑制（排队窗口内关闭或票据失效，内容保持 submitting）：编号只在内存保全。
        unpersisted.set(run.runId, acceptance)
        return { kind: 'access-lost', run, remoteId: acceptance.remoteId }
      }
      unpersisted.delete(run.runId)
      // 通知前复核票据仍有效：回调携带受理票据，跟踪单元据此绑定同一原票。
      if (ticketStillValid(ticket)) deps.onAccepted?.(updated.runId, ticket)
      return { kind: 'accepted', run: updated }
    } catch (_persistFailed: unknown) {
      // 写 ID 失败（IO 或实例关闭）：编号只在内存保全，绝不重发创建。
      unpersisted.set(run.runId, acceptance)
      return {
        kind: 'accepted-unpersisted',
        run,
        remoteId: acceptance.remoteId,
        countMismatch: acceptance.countMismatch,
      }
    }
  }

  /** dispose 或票据失效后的迟到落盘拒绝：仅受理事实保存在内存待补写。 */
  function accessLost(run: GalleryRun, acceptance: ImageCreateAcceptance | null): SubmitIntentOutcome {
    if (acceptance !== null) unpersisted.set(run.runId, acceptance)
    return { kind: 'access-lost', run, remoteId: acceptance?.remoteId ?? null }
  }

  /** 票据失效或服务已关闭的统一判定：创建链此后的任何落盘都拒绝。 */
  function ticketStillValid(ticket: CreativeAccessTicket): boolean {
    return !disposed && ticket.isCurrent()
  }

  /**
   * 授权失效通知的同步响应：abort 全部票据已作废的在途创建（当时代次的每一
   * 项；先完成的项已自行移除、不相互抹除）。被取消的请求此后按结果未知收口，
   * 绝不重发；编号保全与写盘护栏不受影响。
   */
  const unsubscribeInvalidate = deps.access.onInvalidate(() => {
    for (const [controller, ticket] of inFlightCreates) {
      if (!ticket.isCurrent()) controller.abort()
    }
  })

  /** 受理结果投影：确定拒绝、结果不明、协议破坏与受理各归其位。 */
  async function settleSubmission(run: GalleryRun, ticket: CreativeAccessTicket, outcome: ImageCreateOutcome): Promise<SubmitIntentOutcome> {
    if (outcome.kind === 'accepted') {
      if (!ticketStillValid(ticket)) return accessLost(run, outcome)
      return persistAcceptance(run, {
        remoteId: outcome.remoteId,
        acceptedCount: outcome.acceptedCount,
        requestedCount: outcome.requestedCount,
        countMismatch: outcome.countMismatch,
        idempotentReplay: outcome.idempotentReplay,
        createdAt: outcome.createdAt,
      }, ticket)
    }
    if (!ticketStillValid(ticket)) return accessLost(run, null)
    if (outcome.kind === 'rejected') {
      const updated = await settleRun(run, ticket, 'rejected', outcome.envelope.code)
      if (updated === null) return accessLost(run, null)
      return { kind: 'rejected', run: updated, code: outcome.envelope.code }
    }
    if (outcome.kind === 'notAttempted') {
      // 调用前拒绝（含网关认证拒绝）：请求确定未发出，零写入。
      const updated = await settleRun(run, ticket, 'rejected', outcome.connectorCode)
      if (updated === null) return accessLost(run, null)
      return { kind: 'rejected', run: updated, code: outcome.connectorCode }
    }
    if (outcome.kind === 'outcomeUnknown') {
      // 已发或不可判定：不推断失败、不重发，保留核实信息。
      const updated = await settleRun(run, ticket, 'submissionUnknown', outcome.code)
      if (updated === null) return accessLost(run, null)
      return { kind: 'submission-unknown', run: updated, code: outcome.code }
    }
    // 协议破坏：有可信远端 ID 时写入并进入跟踪澄清（taskNotFound 即未受理）。
    if (outcome.trustedRemoteId !== null) {
      const trustedId = outcome.trustedRemoteId
      const updated = await deps.store.updateRun(run.runId, (current) => {
        if (!ticketStillValid(ticket)) return current
        return {
          ...current,
          phase: 'tracking',
          remoteId: trustedId,
          slots: current.slots.map((slot) => ({ ...slot, errorCode: CREATIVE_PROTOCOL_INVALID })),
        }
      })
      if (updated.remoteId !== trustedId) return accessLost(run, null)
      if (ticketStillValid(ticket)) deps.onAccepted?.(updated.runId, ticket)
      return { kind: 'protocol-invalid', run: updated, reason: outcome.reason, remoteId: trustedId }
    }
    const updated = await settleRun(run, ticket, 'submissionUnknown', CREATIVE_PROTOCOL_INVALID)
    if (updated === null) return accessLost(run, null)
    return { kind: 'submission-unknown', run: updated, code: CREATIVE_PROTOCOL_INVALID }
  }

  return {
    async submitIntent(command): Promise<SubmitIntentOutcome> {
      if (disposed) throw new CreativeSubmissionError('CREATIVE_SUBMISSION_DISPOSED', 'the run service is disposed')
      // 原票：首次 await 之前同步获取/确认——本次提交绑定发起时的员工与代次。
      const ticket = deps.access.current()
      if (ticket === null) {
        throw new CreativeSubmissionError('CREATIVE_ACCESS_UNAVAILABLE', 'creative access is not authorized for this submission')
      }
      const fresh = await deps.access.verify()
      // 等待后重验：复核发现换人/换代即确定拒绝，零登记零发送，绝不跟随换人。
      if (disposed) throw new CreativeSubmissionError('CREATIVE_SUBMISSION_DISPOSED', 'the run service is disposed')
      if (!ticket.isCurrent() || fresh === null || fresh.employeeId !== ticket.employeeId || fresh.generation !== ticket.generation) {
        throw new CreativeSubmissionError('CREATIVE_ACCESS_UNAVAILABLE', 'creative access is not authorized for this submission')
      }
      // 登记前的确定拒绝：请求组装与预算断言失败零写入，不登记意图。
      const requestJson = buildImageRequest(command.spec, command.prompt, command.references.image)
      // 意图到幂等键的稳定映射：键即客户端随机 intentId（同意图恒同键、不含员工或提示词）。
      const idempotencyKey: IdempotencyKey = asIdempotencyKey(command.intentId)
      assertCreateRequestWithinBudget({
        requestJson,
        count: command.count,
        idempotencyKey,
        toolName: IMAGE_CREATE_TOOL_NAME,
        budget: deps.budget,
      })
      const intentDigest = intentDigestOf({
        prompt: command.prompt,
        settings: command.spec.settings,
        referenceDigests: command.references.digests,
        count: command.count,
      })
      // 先持久登记后创建：登记失败（含同意图异摘要）绝不调用 Tools。
      const registration = await deps.store.registerRun({
        intentId: command.intentId,
        intentDigest,
        prompt: command.prompt,
        settings: command.spec.settings,
        requestedCount: command.count,
        referenceCount: command.references.count,
      })
      const run = registration.run
      if (registration.outcome === 'replayed') {
        // 同意图重放：不重发创建；只补写已知但未落盘的受理编号。
        if (run.remoteId === null && run.phase === 'submitting') {
          const pending = unpersisted.get(run.runId)
          if (pending !== undefined) {
            // 重放路径同样绑定原票：以当前票据补写，不再发起创建。
            const replayTicket = deps.access.current()
            if (replayTicket === null) return { kind: 'replayed', run }
            const replayFresh = await deps.access.verify()
            if (!replayTicket.isCurrent() || replayFresh === null || replayFresh.employeeId !== replayTicket.employeeId || replayFresh.generation !== replayTicket.generation) {
              return { kind: 'replayed', run }
            }
            return persistAcceptance(run, pending, replayFresh)
          }
        }
        return { kind: 'replayed', run }
      }
      // 登记成功后复核原票据；创建发出前的失效（含服务关闭）是确定零发送。
      const confirmed = await deps.access.verify()
      if (
        disposed
        || !ticket.isCurrent()
        || confirmed === null
        || confirmed.employeeId !== ticket.employeeId
        || confirmed.generation !== ticket.generation
      ) {
        const updated = await settleRun(run, ticket, 'rejected', CREATIVE_ACCESS_LOST)
        if (updated === null) return accessLost(run, null)
        return { kind: 'rejected', run: updated, code: CREATIVE_ACCESS_LOST }
      }
      // 恰一次创建：无论结果如何不再发起第二次 tools/call。
      const controller = new AbortController()
      inFlightCreates.set(controller, ticket)
      let outcome: ImageCreateOutcome
      try {
        outcome = await createImageTask(deps.connector, { request: requestJson, count: command.count, idempotencyKey }, controller.signal)
      } finally {
        inFlightCreates.delete(controller)
      }
      return settleSubmission(run, ticket, outcome)
    },

    async retryPersistRemoteId(runId): Promise<SubmitIntentOutcome | null> {
      if (disposed) throw new CreativeSubmissionError('CREATIVE_SUBMISSION_DISPOSED', 'the run service is disposed')
      const run = deps.store.findRun(runId)
      if (run === null || run.remoteId !== null || run.phase !== 'submitting') return null
      const pending = unpersisted.get(runId)
      if (pending === undefined) return null
      // 补写是敏感写盘动作：原票在首次 await 之前同步确认，verify 严格复核后落盘。
      const ticket = deps.access.current()
      if (ticket === null) {
        throw new CreativeSubmissionError('CREATIVE_ACCESS_UNAVAILABLE', 'creative access is not authorized for this persist')
      }
      const fresh = await deps.access.verify()
      if (disposed) throw new CreativeSubmissionError('CREATIVE_SUBMISSION_DISPOSED', 'the run service is disposed')
      if (!ticket.isCurrent() || fresh === null || fresh.employeeId !== ticket.employeeId || fresh.generation !== ticket.generation) {
        throw new CreativeSubmissionError('CREATIVE_ACCESS_UNAVAILABLE', 'creative access is not authorized for this persist')
      }
      return persistAcceptance(run, pending, fresh)
    },

    dispose(): void {
      disposed = true
      unpersisted.clear()
      for (const controller of inFlightCreates.keys()) controller.abort()
      inFlightCreates.clear()
      unsubscribeInvalidate()
    },
  }
}
