/**
 * 小红书仿写任务状态机（迁移旧 client.js createTaskMachine 全行为，纯逻辑无
 * React/浏览器依赖）：意图冻结 → 创建 → 轮询 → 读结果 → 终态。
 *
 * 意图：submit 在调用创建端口前同步生成一次性键、冻结不可变输入快照并登记未决
 * 意图（pending），先更新订阅者再发出调用；同一意图的并发 submit（双击/重入）
 * 被该意图同步挡下，不生成第二个键。创建回执分类保守化：仅明确拒绝白名单（本地
 * 确定性校验 + 服务端执行前拒绝）丢弃意图；IDEMPOTENCY_IN_PROGRESS /
 * OUTCOME_UNKNOWN / CONFLICT、传输与兜底收敛码、未知码与成功包缺 ID 一律保留
 * 意图待核对（受理不明不丢键），仅用户明确选择才 retryCreate 同键同参重放（素材
 * 地址与顺序不变，不重新上传），或 abandonPending 另做一次（在途回执作废）。
 * 已获取 taskId 即移交查询，查询失败仍保留 ID，不退回创建；succeeded 但结果暂
 * 不可读只重读结果（reloadResult）。
 *
 * 观察：查询与结果读取按「查询目标 + 观察代次」归属——响应 ID 与目标不一致整包
 * 不采信；代次失效（取消/新提交/abandon/stop 介入）的在途回执只丢弃不覆盖。
 * 未决意图存续期间不观察任何任务目标（上一单的成功结果不得重读、不得清掉或
 * 遮盖新意图的提示），意图作废后恢复观察；明确拒绝后同样暂停旧目标观察（新
 * 提交解除）。查询与结果读取各合并同目标在途请求：resume、轮询与手动重读共享
 * 同一活跃读，不并发重复读；切页恢复后仍能拿到新读；旧代次读取放行被丢弃后
 * 按最新代次补读，补读再被作废（恢复期间又停启/取消/新提交）则继续按新代次
 * 重读，恢复次数不限（补读失败交手动重读，不自动热重试）。每轮 poll 结束后按
 * 当前目标与存活态统一补排程，被 stop/resume、取消或新提交打断的回调放行后不
 * 会停摆新目标。「正在取消」以实查为准：实查 cancel_requested 投影受理，实查
 * queued/running 清除乐观标记（可再次取消）。终态后停定时器；取消回执落真实
 * 终态时作废旧观察代次，迟到的旧查询放行不得把 cancelled 倒退回进行中；迟到
 * 读与取消响应经提交序号与观察代次挡回，不倒退结果。
 *
 * 结果采信：Host 的 task.result ready 回包总是投影业务状态——响应目标一致、
 * taskStatus 为 succeeded 且恰好一套版本才展示；failed/unknown 等非 succeeded
 * 回包携带的版本不采信（Host 只挡 succeeded 的异常版本数，非 succeeded 的
 * 版本透传由任务机拒绝）。
 *
 * 取消：requestCancel 同步锁住重复点击并失效旧观察者；回执校验非空 ID 与当前
 * 目标一致后才接纳，cancel_requested 展示「正在取消」并恢复查询，回执
 * `cancelled` 是服务端真实终态才落已取消；响应丢失或状态无法识别先查原 ID，
 * 不推导 cancelled；迟到失败与回执路径对称（目标切换/终态落定/代次失效时不出
 * 错误提示、不重排程）；succeeded 抢先照常读结果。dispose 拒绝新工作，同步清空
 * 快照与未决意图（键、输入、版本不再可读），在途回执放行后一律丢弃且不发通知，
 * 不取消远端任务。期望版本数以创建时 versionCount 为准（单版可编辑定案=1）。
 * @module
 */

/** 任务创建入参（旧路由 task.create 契约）。 */
export interface TaskCreateInput {
  mediaType: 'images' | 'video'
  idempotencyKey: string
  theme?: string
  direction?: string
  refNote?: string
  refAccount?: string
  imageUrls?: string[]
  videoUrl?: string
  videoUnderstanding?: boolean
}

/** 页面提交入参（键由任务机一次性生成，页面不携带）。 */
export type TaskSubmitInput = Omit<TaskCreateInput, 'idempotencyKey'>

/** 当前任务投影（machine 内部持有）。 */
export interface MachineTask {
  taskId: string
  idempotencyKey: string
  taskStatus: string
  mediaType: 'images' | 'video'
  input: TaskCreateInput
  currentStep?: string | undefined
  /** 已发出取消请求等待真实终态（展示「正在取消」，不可再次取消）。 */
  cancelRequested: boolean
}

/** 未决创建意图（冻结的键与不可变输入快照；页面编辑不改变它）。 */
export interface PendingIntent {
  idempotencyKey: string
  input: TaskCreateInput
  /** awaiting = 创建请求在途；pending = 回执不明（待核对/重试）。 */
  phase: 'awaiting' | 'pending'
}

/** 查询状态投影。 */
export interface TaskStatusSnapshot {
  /** Host 响应投影的任务 ID；与查询目标不一致时整包不采信（缺失 = 未投影）。 */
  taskId?: string | undefined
  taskStatus: string
  currentStep?: string | undefined
  nextStep?: string | undefined
  errorCode?: string | undefined
  errorMessage?: string | undefined
}

/** 结果读取投影（versions 之外携带归属与业务状态，供任务机校验）。 */
export interface TaskResultSnapshot {
  versions: TaskVersion[]
  /** Host 响应投影的任务 ID；与查询目标不一致时整包不采信。 */
  taskId?: string | undefined
  /** Host 响应投影的业务状态（succeeded 才可信版本）。 */
  taskStatus?: string | undefined
}

/** 结果版本（Host 白名单投影）。 */
export interface TaskVersion {
  version: string
  title: string
  body: string
  tags: string[]
  coverCopy: string
  leadGuide: string
  issues?: string[]
  pages?: Array<{ pageIndex: number; copy: string }>
}

/** 失败详情（受控错误码/原因短语 + 失败步骤，供界面映射引导）。 */
export interface TaskFailure {
  step: string
  errorCode: string
  errorMessage: string
}

/** machine 级错误键（UI 文案映射；非 Host 稳定码）。 */
export type TaskMachineError =
  | ''
  | 'pollFailed'
  | 'resultFailed'
  | 'createFailed'
  | 'createPending'
  | 'createInProgress'
  | 'createUnknown'
  | 'createConflict'
  | 'failed'
  | 'cancelled'
  | 'cancelFailed'

/** machine 快照。 */
export interface TaskMachineSnapshot {
  task: MachineTask | null
  versions: TaskVersion[] | null
  error: TaskMachineError
  failure: TaskFailure | null
  /** 未决创建意图；null = 无未决意图（明确未受理或已移交跟踪）。 */
  pending: PendingIntent | null
  /** 最近一次 Host 稳定码（createFailed 明确拒绝时供 reasonText；其余为空）。 */
  reason: string
}

/** machine 注入面（测试以假路由/假定时器替换）。 */
export interface TaskMachinePorts {
  createTask(input: TaskCreateInput): Promise<{ taskId: string; taskStatus?: string; idempotencyKey?: string }>
  queryStatus(taskId: string): Promise<TaskStatusSnapshot>
  queryResult(taskId: string): Promise<TaskResultSnapshot>
  cancelTask(taskId: string, idempotencyKey: string): Promise<{ taskId?: string; taskStatus?: string }>
  /** 一次性提交键工厂（缺省 crypto.randomUUID，退化时间戳+随机段）。 */
  newKey?: (() => string) | undefined
  intervalMs?: number
  schedule?: ((fn: () => void) => unknown) | undefined
  clearSchedule?: ((id: unknown) => void) | undefined
  onChange?: (() => void) | undefined
}

export interface TaskMachine {
  submit(input: TaskSubmitInput): Promise<void>
  /** 同键同参重放未决创建（仅用户明确选择；冲突形态与在途请求无效）。 */
  retryCreate(): Promise<void>
  /** 丢弃未决意图（用户明确另做一次；在途回执作废，不取消远端任务）。 */
  abandonPending(): void
  /** 生成成功但结果未读到时的手动重读：只重读结果，不重新生成；其余状态无效。 */
  reloadResult(): Promise<void>
  resume(): Promise<void>
  stop(): void
  requestCancel(): Promise<void>
  /** 插件最终卸载：拒绝新工作、停观察，同步清空快照与未决意图，丢弃在途回执；不取消远端任务。 */
  dispose(): void
  get(): TaskMachineSnapshot
}

const DEFAULT_POLL_INTERVAL_MS = 15_000

const isTerminal = (status: string): boolean => status === 'succeeded' || status === 'failed' || status === 'cancelled'

const CREATE_IN_PROGRESS_CODES: ReadonlySet<string> = new Set(['IDEMPOTENCY_IN_PROGRESS'])
const CREATE_UNKNOWN_CODES: ReadonlySet<string> = new Set(['IDEMPOTENCY_OUTCOME_UNKNOWN'])
const CREATE_CONFLICT_CODES: ReadonlySet<string> = new Set(['IDEMPOTENCY_CONFLICT'])
/**
 * 明确未受理的创建拒绝稳定码（保守白名单）：本地确定性校验（请求未出 Host 即
 * 拒，零副作用）与服务端执行前拒绝（同键同参重试必然再拒）。白名单之外——传输
 * 收敛码、服务端兜底码、未知码——一律按受理不明保留意图待核对，不丢键。
 */
const CREATE_REJECTED_CODES: ReadonlySet<string> = new Set([
  'invalid_media_type',
  'idempotency_key_required',
  'image_urls_required',
  'video_url_required',
  'XHS_ROUTE_INVALID_REQUEST',
  'XHS_ROUTE_PAYLOAD_TOO_LARGE',
  'VALIDATION_ERROR',
  'CONFIRMATION_REQUIRED',
])

/**
 * 读取端口错误的稳定码（duck 读取；纯逻辑模块不依赖 kit 的 HostActionError）。
 * @param error - createTask/cancelTask 端口抛出的错误。
 * @returns 稳定码；非 Host 错误为空串。
 */
function errorCodeOf(error: unknown): string {
  if (!(error instanceof Error)) return ''
  const code: unknown = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : ''
}

/** 创建失败分类（结果驱动）：keepIntent=false 仅限明确拒绝白名单，其余受理不明。 */
function classifyCreateFailure(reason: string): { error: TaskMachineError; keepIntent: boolean } {
  if (CREATE_IN_PROGRESS_CODES.has(reason)) return { error: 'createInProgress', keepIntent: true }
  if (CREATE_UNKNOWN_CODES.has(reason)) return { error: 'createUnknown', keepIntent: true }
  if (CREATE_CONFLICT_CODES.has(reason)) return { error: 'createConflict', keepIntent: true }
  if (CREATE_REJECTED_CODES.has(reason)) return { error: 'createFailed', keepIntent: false }
  return { error: 'createPending', keepIntent: true }
}

/**
 * 一次性提交键缺省工厂（与页面旧 newIdempotencyKey 同形）。
 * @returns the idempotency key.
 */
function defaultNewKey(): string {
  if (globalThis.crypto !== undefined && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID()
  return `xhs-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 冻结不可变输入快照：复制数组，不保留可变上传对象引用。
 * @param input - 页面提交入参。
 * @param key - 本次提交的一次性键。
 * @returns the frozen input.
 */
function freezeInput(input: TaskSubmitInput, key: string): TaskCreateInput {
  return {
    ...input,
    idempotencyKey: key,
    ...(input.imageUrls !== undefined ? { imageUrls: [...input.imageUrls] } : {}),
  }
}

/**
 * Create the rewrite-task machine.
 * @param ports - injected route adapters and timers.
 * @returns the machine.
 */
export function createTaskMachine(ports: TaskMachinePorts): TaskMachine {
  const intervalMs = ports.intervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const schedule = ports.schedule ?? ((fn: () => void) => setTimeout(fn, intervalMs))
  const clearSchedule = ports.clearSchedule ?? ((id: unknown) => clearTimeout(id as NodeJS.Timeout))
  const newKey = ports.newKey ?? defaultNewKey

  let snapshot: TaskMachineSnapshot = { task: null, versions: null, error: '', failure: null, pending: null, reason: '' }
  let pending: PendingIntent | null = null
  let timer: unknown = null
  let generation = 0
  let submission = 0
  let active = true
  let disposed = false
  let queryInFlight = false
  let cancelInFlight = false
  // 明确拒绝后暂停旧目标观察：恢复观察会重读上一单结果并清掉拒绝提示；新提交解除。
  let rejectedHold = false
  // 服务端已受理取消（可信 cancel_requested 回执或实查）：受理态防重保持到真实终态，
  // 其间实查 queued/running 不再清除「正在取消」；新任务重置。
  let cancelAccepted = false

  const update = (next: TaskMachineSnapshot): void => {
    // 插件已卸载：失效回调不发通知，快照不再变化。
    if (disposed) return
    snapshot = next
    ports.onChange?.()
  }
  const cancelScheduled = (): void => {
    generation += 1
    if (timer !== null) {
      clearSchedule(timer)
      timer = null
    }
  }
  /** 低频单次调度下一轮查询：既有排程不叠加；回调触发即视为排程已消费。 */
  const scheduleNext = (): void => {
    if (disposed || !active || timer !== null) return
    timer = schedule(() => {
      timer = null
      return poll()
    })
  }

  /** 单次结果读取结论：applied=已落快照；failed=读取或校验失败（已投影 resultFailed）；stale=观察代次已失效，未写快照；merged=并入同目标同代次在途读。 */
  type ResultReadOutcome = 'applied' | 'failed' | 'stale' | 'merged'

  async function loadResult(taskId: string, gen: number): Promise<ResultReadOutcome> {
    let versions: TaskVersion[] | null = null
    let error: TaskMachineSnapshot['error'] = ''
    try {
      const result = await ports.queryResult(taskId)
      // 单版可编辑定案：结果必须恰好 1 套（versionCount 由 Host 固定传 1）。
      // 采信三条件：响应归属与查询目标一致（不让他任务版本冒充当前结果）、业务
      // 状态为 succeeded（Host 对非 succeeded 回包仍透传版本，不得当成功展示）、
      // 版本数恰好 1。
      const foreign = result.taskId !== undefined && result.taskId !== taskId
      const succeeded = result.taskStatus === 'succeeded'
      const expected = 1
      if (!foreign && succeeded && Array.isArray(result.versions) && result.versions.length === expected) versions = result.versions
      else error = 'resultFailed'
    } catch {
      error = 'resultFailed'
    }
    // 代次已失效（取消/新提交/abandon/stop 介入）：丢弃本次结果，不覆盖当前目标。
    if (gen !== generation) return 'stale'
    update({ ...snapshot, versions, error })
    return 'applied'
  }

  /**
   * 同目标在途读合并：轮询补读、resume 恢复与手动重读共用一个活跃读。共享键含
   * 观察代次——代次已失效的在途读注定被丢弃，不共享（否则恢复后永远等不到新
   * 结果）。在途期间的后到调用立即返回（读已由首个调用者落地，快照随读完成
   * 更新），不叠加第二个读；读放行后清除引用，后续重读发起全新读。
   */
  let resultRead: { taskId: string; gen: number; promise: Promise<ResultReadOutcome> } | null = null
  function readResult(taskId: string, gen: number): Promise<ResultReadOutcome> {
    const inFlight = resultRead
    if (inFlight !== null && inFlight.taskId === taskId && inFlight.gen === gen) return Promise.resolve('merged')
    const promise = loadResult(taskId, gen).finally(() => {
      if (resultRead !== null && resultRead.promise === promise) resultRead = null
    })
    resultRead = { taskId, gen, promise }
    return promise
  }

  /**
   * 旧代次结果读取放行后的补读：切页/取消/新提交介入丢弃了在途读，而 succeeded
   * 终态没有轮询续链，放行后不补读会停在「读取中」。仅当存活、无未决意图、未
   * 被明确拒绝暂停观察且仍跟踪同一 succeeded 目标且结果未读时补读；补读本身
   * 再被代次作废（恢复期间又停启/取消/新提交）时以最新代次继续重读，恢复次数
   * 不限——每轮重读都以当时代次发起，代次不变即收敛。补读失败投影 resultFailed
   * 交手动重读接管，不自动热重试。
   */
  async function recoverResultRead(taskId: string): Promise<void> {
    for (;;) {
      if (disposed || !active || pending !== null || rejectedHold) return
      const current = snapshot.task
      if (current === null || current.taskId !== taskId || current.taskStatus !== 'succeeded' || snapshot.versions !== null) return
      const read = await readResult(taskId, generation)
      if (read !== 'stale') return
    }
  }

  async function pollOnce(): Promise<void> {
    const gen = generation
    const task = snapshot.task
    if (task === null || task.taskId === '') return
    // 已终态：succeeded 补读结果（只重读，不重新生成）；failed/cancelled 展示提示。
    if (isTerminal(task.taskStatus)) {
      if (task.taskStatus === 'succeeded') {
        if (snapshot.versions === null) {
          const read = await readResult(task.taskId, gen)
          if (read === 'stale') await recoverResultRead(task.taskId)
        }
      } else {
        update({ ...snapshot, error: task.taskStatus === 'cancelled' ? 'cancelled' : 'failed' })
      }
      return
    }
    let status: TaskStatusSnapshot
    try {
      status = await ports.queryStatus(task.taskId)
    } catch {
      // 查询失败保留原 ID（不退回创建）；代次已失效时只丢弃不覆盖。
      if (gen !== generation) return
      update({ ...snapshot, error: 'pollFailed' })
      return
    }
    // 响应归属与查询目标不一致：不采信（不让他任务终态冒充当前任务），按暂态重试。
    if (status.taskId !== undefined && status.taskId !== task.taskId) {
      if (gen !== generation) return
      update({ ...snapshot, error: 'pollFailed' })
      return
    }
    // 代次已失效（取消/新提交/abandon/stop 介入）：丢弃本次结果，不覆盖当前目标。
    if (gen !== generation) return
    // 「正在取消」以实查为准：cancel_requested 投影受理（此后实查 queued/running
    // 不再清除，受理态防重保持到真实终态）；未受理过时实查 queued/running =
    // 服务端未受理，清除乐观标记（可再次取消）；其余状态不改既有标记。
    if (status.taskStatus === 'cancel_requested') cancelAccepted = true
    const cancelRequested = status.taskStatus === 'cancel_requested'
      ? true
      : status.taskStatus === 'queued' || status.taskStatus === 'running'
        ? cancelAccepted
        : task.cancelRequested
    const next: MachineTask = {
      ...task,
      taskStatus: status.taskStatus,
      currentStep: status.currentStep ?? status.nextStep ?? '',
      cancelRequested,
    }
    update({ ...snapshot, task: next, error: '' })
    if (status.taskStatus === 'succeeded') {
      // succeeded 即使先收到取消请求也进入读结果（完成抢先）。
      const read = await readResult(task.taskId, gen)
      if (read === 'stale') await recoverResultRead(task.taskId)
      return
    }
    if (status.taskStatus === 'failed' || status.taskStatus === 'cancelled') {
      update({
        ...snapshot,
        task: next,
        error: status.taskStatus === 'cancelled' ? 'cancelled' : 'failed',
        // 失败详情（受控错误码/原因短语 + 失败步骤）供界面映射引导。
        failure: status.taskStatus === 'failed'
          ? { step: next.currentStep ?? '', errorCode: status.errorCode ?? '', errorMessage: status.errorMessage ?? '' }
          : null,
      })
    }
  }

  /**
   * resume 与轮询共享同一活跃只读请求：在途查询期间不再发起第二个。本轮结束后
   * 按当前目标与存活态统一补排程——被 stop/resume、取消或新提交打断的在途回执
   * 放行时不再依赖旧代次续链，也不会让旧回调停摆新目标。
   */
  async function poll(): Promise<void> {
    const task = snapshot.task
    // 未决意图存续期间不观察任何目标：上一单的成功结果不得重读，也不得清掉或
    // 遮盖新意图的提示（冲突/待核对）；意图作废后由 abandonPending 恢复观察。
    // 明确拒绝后同理暂停旧目标观察（rejectedHold），新提交解除。
    if (pending !== null || rejectedHold) return
    if (task === null || task.taskId === '' || queryInFlight) return
    queryInFlight = true
    try {
      await pollOnce()
      // 补排程守卫：终态（含结果读取失败，待手动重读）停止；已有排程不叠加；
      // 停查/卸载不复活。旧代次回执丢弃后按最新目标补查。
      if (disposed || !active || timer !== null) return
      const current = snapshot.task
      if (current === null || current.taskId === '' || isTerminal(current.taskStatus)) return
      scheduleNext()
    } finally {
      queryInFlight = false
    }
  }

  async function dispatchCreate(key: string, input: TaskCreateInput): Promise<void> {
    const submissionId = ++submission
    cancelScheduled()
    // 新提交统一接管状态：解除明确拒绝后的观察暂停、重置取消受理态；派发前先
    // 登记意图并更新订阅者，页面重挂载不绕过锁，切页回执照常接纳。
    rejectedHold = false
    cancelAccepted = false
    pending = { idempotencyKey: key, input, phase: 'awaiting' }
    update({ task: snapshot.task, versions: null, error: '', failure: null, pending, reason: '' })
    let created: { taskId: string; taskStatus?: string; idempotencyKey?: string }
    try {
      created = await ports.createTask(input)
    } catch (error) {
      const intent = pending
      if (disposed || submissionId !== submission || intent === null) return
      const reason = errorCodeOf(error)
      const outcome = classifyCreateFailure(reason)
      if (!outcome.keepIntent) {
        // 服务端明确未受理：意图丢弃，修正后明确重提；不说已经创建。旧目标
        // （若存）暂停自动观察：恢复观察会重读上一单结果并清掉拒绝提示。
        rejectedHold = true
        pending = null
        update({ ...snapshot, pending: null, error: outcome.error, reason })
        return
      }
      // 回执不明：保留键与快照待核对，禁止同一意图并发写。
      pending = { ...intent, phase: 'pending' }
      update({ ...snapshot, pending, error: outcome.error, reason })
      return
    }
    if (disposed || submissionId !== submission) return
    const intent = pending
    if (intent === null) return
    // 回执可信性：非空 taskId 且回执键与本次意图一致；否则按「成功包缺 ID」
    // 保留意图待核对，不能用不可信回执接管跟踪对象。
    const keyMismatch = created.idempotencyKey !== undefined && created.idempotencyKey !== key
    if (created.taskId === '' || keyMismatch) {
      pending = { ...intent, phase: 'pending' }
      update({ ...snapshot, pending, error: 'createPending', reason: '' })
      return
    }
    // 创建期间允许页面开关：始终保存最新任务，只有页面当前激活时才开始轮询。
    pending = null
    update({
      task: {
        taskId: created.taskId,
        idempotencyKey: key,
        taskStatus: created.taskStatus ?? 'queued',
        mediaType: input.mediaType,
        input,
        cancelRequested: false,
      },
      versions: null,
      error: '',
      failure: null,
      pending: null,
      reason: '',
    })
    if (!active) return
    await poll()
  }

  async function submit(input: TaskSubmitInput): Promise<void> {
    if (disposed) return
    // 同步锁：同一意图在途/待核对与跟踪中的任务都挡新提交，双击与重入在此归一；
    // 键的创建与意图替换由本操作统一拥有。
    if (pending !== null) return
    const task = snapshot.task
    if (task !== null && !isTerminal(task.taskStatus)) return
    const key = newKey()
    await dispatchCreate(key, freezeInput(input, key))
  }

  async function retryCreate(): Promise<void> {
    if (disposed) return
    const intent = pending
    // 仅回执不明的意图可同键同参重放；冲突（同键异参）重放必然再冲突，不自动写。
    if (intent === null || intent.phase !== 'pending' || snapshot.error === 'createConflict') return
    await dispatchCreate(intent.idempotencyKey, intent.input)
  }

  function abandonPending(): void {
    if (disposed) return
    if (pending === null) return
    pending = null
    // 在途回执作废：晚回执不得接管新目标。不取消远端任务（未确认已建）。
    submission += 1
    cancelScheduled()
    update({ ...snapshot, pending: null, error: '', failure: null, reason: '' })
    // 意图作废后恢复对现存目标的观察（上一单的补读或续查），另做一次的过渡态
    // 不停留在「读取中」；停查/卸载由 scheduleNext 守卫挡下。
    scheduleNext()
  }

  async function reloadResult(): Promise<void> {
    const task = snapshot.task
    // 未决意图期间不重读旧目标；结果已读或非 succeeded 无重读语义。
    if (disposed || pending !== null || task === null || task.taskStatus !== 'succeeded' || snapshot.versions !== null) return
    await readResult(task.taskId, generation)
  }

  const resume = async (): Promise<void> => {
    if (disposed) return
    active = true
    if (queryInFlight) return
    if (timer !== null) {
      clearSchedule(timer)
      timer = null
    }
    await poll()
  }
  const stop = (): void => {
    active = false
    cancelScheduled()
  }

  /** 插件最终卸载（与页面 stop 不同）：同步失效后不再有任何快照可读。 */
  function dispose(): void {
    if (disposed) return
    disposed = true
    active = false
    cancelScheduled()
    // 清空未决意图与快照（键、输入、版本、错误提示一并失效），释放活跃读引用；
    // 不走 update（不发通知）。此后放行的在途回续按 disposed 丢弃：不回填快照、
    // 不重排程、不取消远端任务；新实例不接管旧内存键。
    pending = null
    resultRead = null
    snapshot = { task: null, versions: null, error: '', failure: null, pending: null, reason: '' }
  }

  // 取消当前任务：先停轮询，再调取消接口；回执校验后按服务端投影推进。
  async function requestCancel(): Promise<void> {
    if (disposed || cancelInFlight) return
    const task = snapshot.task
    if (task === null || task.taskId === '' || isTerminal(task.taskStatus)) return
    if (task.cancelRequested) return
    cancelInFlight = true
    cancelScheduled()
    const gen = generation
    update({ ...snapshot, task: { ...task, cancelRequested: true }, error: '', failure: null })
    let receipt: { taskId?: string; taskStatus?: string }
    try {
      receipt = await ports.cancelTask(task.taskId, task.idempotencyKey)
    } catch {
      cancelInFlight = false
      if (disposed) return
      const current = snapshot.task
      // 迟到失败与回执路径对称：目标已切换、终态已落定（查询/回执抢先）或代次
      // 已失效时不遮盖已落定状态、不重排程。
      if (gen !== generation || current === null || current.taskId !== task.taskId || isTerminal(current.taskStatus)) return
      // 取消失败/响应丢失：恢复原查询，真实状态以查询为准，不推导取消结果。
      update({ ...snapshot, error: 'cancelFailed' })
      scheduleNext()
      return
    }
    cancelInFlight = false
    if (gen !== generation || disposed) return
    const current = snapshot.task
    // 迟到回执：目标已切换或终态已落定（查询抢先）时不再改写。
    if (current === null || current.taskId !== task.taskId || isTerminal(current.taskStatus)) return
    // 回执校验：非空 ID 且与当前目标一致才可信；缺失或不一致先查原 ID。
    if (typeof receipt.taskId !== 'string' || receipt.taskId === '' || receipt.taskId !== task.taskId) {
      update({ ...snapshot, error: 'cancelFailed' })
      scheduleNext()
      return
    }
    if (receipt.taskStatus === 'cancelled') {
      // 服务端投影的真实终态：先作废旧观察代次并停定时器（取消在途时触发的
      // 旧查询放行后按旧代次丢弃，不得把 cancelled 倒退回进行中），再落已取消。
      cancelScheduled()
      update({ ...snapshot, task: { ...current, taskStatus: 'cancelled', cancelRequested: true }, error: 'cancelled' })
      return
    }
    if (receipt.taskStatus === 'cancel_requested') {
      // 可信受理：落地「正在取消」并登记受理态（受理在途期间并发的权威查询
      // 可能清过乐观标记）。
      cancelAccepted = true
      update({ ...snapshot, task: { ...current, cancelRequested: true } })
    }
    // cancel_requested 与未识别状态：保持「正在取消」，恢复查询拿真实终态。
    scheduleNext()
  }

  return {
    submit,
    retryCreate,
    abandonPending,
    reloadResult,
    resume,
    stop,
    requestCancel,
    dispose,
    get: () => snapshot,
  }
}
