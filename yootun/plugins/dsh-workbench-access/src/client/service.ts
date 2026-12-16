/**
 * 可见性状态机（§2.2）：unknown → unrestricted / restricted / unavailable。
 * `isAllowed` 的 fail-open 口径：unknown / unrestricted / unavailable（无快照）恒 true；
 * restricted 按 allowed 集合；unavailable 沿用上次 known 的 allowed。`creative` 是唯一
 * 例外（创作台实施单 §2.6.2）：走 {@linkcode isCreativeAllowed} 严格判定并绑定员工代次，
 * 其余面板行为不变。经本仓 Host 路由的解析还携带创作台严格授权投影
 * （`AccessResolution.creative`）：`denied` / `undecidable` 无论集合与员工形状如何都
 * 拒绝注册；载荷缺投影（不经本路由）时回退到 client 侧严格口径，回退同样要求
 * reason ok 与纯契约集合，理由异常与混合坏集合不授予。
 * 解析结果为 unavailable（Host 把传输失败投影成 200 载荷，或同源路由本身抛出）时
 * 服务按退避序列自动重试，避免启动期一次网络抖动让 unavailable 状态一直停留到
 * 重启客户端；unrestricted / restricted 是确定答案，不重试，唯一例外是凭证变化触发的
 * 解析仍报未激活：Workbench 门禁随新凭证就绪可能晚于该次解析，同样按退避复核。
 * 凭证变化触发的解析在发起前同步清空员工读面（旧授权代次失效），创作台注册当场
 * 注销；迟到结果不恢复任何状态。
 */
import { NOT_ACTIVATED_REASON, WORKBENCH_IDS, type AccessEmployee, type AccessResolution, type WorkbenchAccessState, type WorkbenchId } from '../types.ts'

/** State before the first resolution settles. */
export const INITIAL_STATE: WorkbenchAccessState = Object.freeze({ status: 'unknown', allowed: null, reason: null })

/** 解析失败后的自动重试退避（毫秒）：最多重试 3 次；成功或显式 `refresh()` 后预算重置。 */
export const RETRY_DELAYS_MS: readonly number[] = Object.freeze([1_000, 3_000, 10_000])

/** 一次显式解析的来源选项。 */
export interface RefreshOptions {
  /** 本次解析由激活 key 变化触发；结果仍报未激活时按退避复核。 */
  readonly afterCredentialChange?: boolean | undefined
}

/**
 * Reduce one Host resolution into client visibility state.
 * @param current - the previous state.
 * @param next - the Host payload.
 * @returns the next state.
 */
export function reduce(current: WorkbenchAccessState, next: AccessResolution): WorkbenchAccessState {
  if (next.mode === 'restricted') {
    return { status: 'restricted', allowed: Object.freeze([...next.workbenches ?? []]), reason: next.reason }
  }
  if (next.mode === 'unrestricted') return { status: 'unrestricted', allowed: null, reason: next.reason }
  // unavailable：沿用上次 known（restricted 的集合）；否则无快照 → null（client 视为全部可见）
  return { status: 'unavailable', allowed: current.status === 'restricted' ? current.allowed : current.status === 'unavailable' ? current.allowed : null, reason: next.reason }
}

/**
 * Determine whether one workbench may register under the current fail-open policy.
 * `creative` 不走本函数：见 {@linkcode isCreativeAllowed}（1215 创作台实施单 §2.6.2）。
 * @param state - the visibility state.
 * @param id - the workbench id.
 * @returns `true` when registration is allowed.
 */
export function isAllowed(state: WorkbenchAccessState, id: WorkbenchId): boolean {
  if (state.status !== 'restricted' && !(state.status === 'unavailable' && state.allowed !== null)) return true
  return state.allowed?.includes(id) ?? true
}

/**
 * 员工 id 的严格可读性：非空且非纯空白；不自行 trim 改写或合并身份值。
 * @param value - the raw employee id.
 * @returns whether the id names a trusted employee.
 */
function isReadableEmployeeId(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.trim() !== ''
}

/**
 * 员工投影的严格形状：至少携带可读的 employeeId（account / displayName 原样保留，
 * 不参与判定）。
 * @param employee - the employee projection, or `null` when unresolved.
 * @returns whether the projection names a trusted employee.
 */
function isTrustedEmployee(employee: AccessEmployee | null): employee is AccessEmployee {
  return employee !== null && isReadableEmployeeId(employee.employeeId)
}

/** 契约工作台 id 判定：非字符串或不在冻结清单内的项都不是契约项。 */
function isContractWorkbenchId(value: unknown): value is WorkbenchId {
  return typeof value === 'string' && (WORKBENCH_IDS as readonly string[]).includes(value)
}

/**
 * creative 工作台的严格判定（不沿用 fail-open）：仅 restricted、reason `ok`、
 * 集合为纯契约 id 且显式含 `creative`、且存在员工 id 可读的可信员工时允许。
 * unknown、unrestricted（provisioning 的兼容开放）、unavailable（含沿用集合）、
 * 缺员工与员工投影畸形（缺 id、空或纯空白 id）一律拒绝；理由异常（非 ok）与
 * 混入非契约项的集合同样拒绝——缺投影载荷不经本路由，集合坏项不得先过滤再
 * 洗白为合法 creative。
 * @param state - the visibility state.
 * @param employee - the employee projection, or `null` when unresolved.
 * @returns whether the creative workbench may register.
 */
export function isCreativeAllowed(state: WorkbenchAccessState, employee: AccessEmployee | null): boolean {
  return state.status === 'restricted'
    && state.reason === 'ok'
    && state.allowed !== null
    && state.allowed.every(isContractWorkbenchId)
    && state.allowed.includes('creative')
    && isTrustedEmployee(employee)
}

/** HostObservable 形状（与官方 slots 的 HostObservable 结构兼容，不导入官方包）。 */
export interface AccessObservable { getSnapshot(): WorkbenchAccessState; subscribe(listener: () => void): () => void }

/** 当前员工的可订阅读面；未解析为 null。 */
export interface AccessEmployeeObservable { getSnapshot(): AccessEmployee | null; subscribe(listener: () => void): () => void }

export interface WorkbenchAccessService {
  readonly state: AccessObservable
  /**
   * 当前激活 key 解析出的员工；未解析为 null。与 `state` 共用通知轴，状态或员工
   * 任一变化都会通知订阅者。缺省表示该服务实现不提供员工读面（测试替身）。
   */
  readonly employee?: AccessEmployeeObservable
  /**
   * 发起一次解析；结果为 unavailable 时按退避序列自动重试。新的 `refresh()` 取消
   * 挂起的重试，多次并发时只有最新一次的结果落到状态。凭证变化触发的解析若仍报
   * 未激活，同样按退避复核。
   * @param options - 解析来源。
   */
  refresh(options?: RefreshOptions): Promise<void>
  /**
   * 旧 id 沿 fail-open 口径；`creative` 严格判定（unknown / 不可用 / 兼容开放 /
   * 无可信员工一律 `false`）。
   */
  isAllowed(id: WorkbenchId): boolean
  /**
   * 旧 id 的注册寿命绑 `isAllowed`；`creative` 绑定员工代次：员工切换注销再注册，
   * 换凭证同步注销。
   */
  whileAllowed(id: WorkbenchId, register: () => () => void): () => void
}

/** 组装结果的资源释放面：只有 provider（client 半 apply）需要，工作台消费者只依赖 {@link WorkbenchAccessService}。 */
export interface DisposableWorkbenchAccess extends WorkbenchAccessService {
  /** 释放重试定时器并丢弃在途结果；插件卸载时调用，之后 `refresh()` 不再产生副作用。 */
  dispose(): void
}

/** 组装选项。 */
export interface AccessServiceOptions {
  /** 重试退避序列（毫秒）；缺省 {@link RETRY_DELAYS_MS}。 */
  retryDelays?: readonly number[]
}

/**
 * 注册寿命绑定 `isAllowed(id)`（`whileServed` 同构）：允许且未注册 → register()；变禁止 → dispose；
 * 退订时 dispose 在途注册。首次同步执行：unknown 即注册，无闪烁。`creative` 不走本函数：
 * 见 {@linkcode whileCreativeAllowed}。
 */
export function whileAllowed(state: AccessObservable, allowedOf: (id: WorkbenchId) => boolean, id: WorkbenchId, register: () => () => void): () => void {
  let dispose: (() => void) | undefined
  const sync = (): void => {
    if (allowedOf(id)) {
      if (dispose === undefined) dispose = register()
    } else if (dispose !== undefined) {
      dispose()
      dispose = undefined
    }
  }
  const unsubscribe = state.subscribe(sync)
  sync()
  return () => { unsubscribe(); dispose?.(); dispose = undefined }
}

/**
 * creative 工作台的注册寿命：{@linkcode isCreativeAllowed} 的严格判定之外，再把
 * 员工身份绑进注册——同角色换人先注销再注册，员工清空（换凭证同步撤销、解析
 * 失联）注销，恢复可信员工且授权仍在时重新注册。state 与 employee 两个轴都订阅：
 * 服务实现共用通知轴时一次变化重跑两次同步判定，判定幂等，无重复注册。首次
 * 同步执行；退订时 dispose 在途注册。
 * @param granted - 授权轴（路由严格授权投影）：返回 `false` 时无论集合与员工如何
 *   都不注册；缺省恒真，保持直接以 observable 组装的用法。
 */
export function whileCreativeAllowed(state: AccessObservable, employee: AccessEmployeeObservable, register: () => () => void, granted: () => boolean = () => true): () => void {
  let dispose: (() => void) | undefined
  let activeEmployeeId: string | undefined
  const sync = (): void => {
    const current = employee.getSnapshot()
    const employeeId = current === null ? undefined : current.employeeId
    const allowed = isCreativeAllowed(state.getSnapshot(), current) && granted()
    if (dispose !== undefined && (!allowed || employeeId !== activeEmployeeId)) {
      dispose()
      dispose = undefined
    }
    if (allowed && dispose === undefined) {
      activeEmployeeId = employeeId
      dispose = register()
    }
  }
  const unsubscribe = state.subscribe(sync)
  const unsubscribeEmployee = employee.subscribe(sync)
  sync()
  return () => {
    unsubscribe()
    unsubscribeEmployee()
    dispose?.()
    dispose = undefined
  }
}

/** 两份员工投影是否相同；null 只与 null 相等。 */
function sameEmployee(left: AccessEmployee | null, right: AccessEmployee | null): boolean {
  if (left === null || right === null) return left === right
  return left.employeeId === right.employeeId && left.account === right.account && left.displayName === right.displayName
}

/**
 * 组装服务（client 半 apply 调用）：store + fetch + 退避重试。
 * @param fetchResolution - 拉取一次 Host 解析结果；抛出或返回 unavailable 即视为本次失败。
 * @param onUnavailable - unavailable 结果落到状态时的原因回调（抛出时为传输稳定码，载荷时为载荷 reason）。
 * @param options - 重试退避等可调项。
 * @returns the workbench access service with its resource disposal.
 */
export function createAccessService(fetchResolution: () => Promise<AccessResolution>, onUnavailable: (reason: string) => void, options: AccessServiceOptions = {}): DisposableWorkbenchAccess {
  const retryDelays = options.retryDelays ?? RETRY_DELAYS_MS
  let current: WorkbenchAccessState = INITIAL_STATE
  let currentEmployee: AccessEmployee | null = null
  /**
   * 路由严格授权投影（`creative.granted`）：`true` 明确授权；`false` 明确无权或
   * 不可判定；`undefined` 载荷不经本路由（缺投影），回退到 client 侧严格口径。
   */
  let creativeGrant: boolean | undefined = undefined
  const listeners = new Set<() => void>()
  const emit = (): void => { for (const listener of listeners) listener() }
  const state: AccessObservable = {
    getSnapshot: () => current,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const employee: AccessEmployeeObservable = {
    getSnapshot: () => currentEmployee,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const allowedOf = (id: WorkbenchId): boolean =>
    id === 'creative' ? isCreativeAllowed(current, currentEmployee) && creativeGrant !== false : isAllowed(current, id)
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  /** 已消耗的自动重试次数；成功或显式 refresh 归零。 */
  let retriesUsed = 0
  /** 每次 refresh 递增；await 返回后与之不等的结果属于旧请求，丢弃。 */
  let generation = 0
  /** 当前重试序列由凭证变化发起且尚未脱离「未激活」；复核沿用同一重试预算。 */
  let credentialRecheck = false
  let disposed = false
  const clearRetryTimer = (): void => {
    if (retryTimer === undefined) return
    clearTimeout(retryTimer)
    retryTimer = undefined
  }
  const scheduleRetry = (): void => {
    const delay = retryDelays[retriesUsed]
    if (disposed || delay === undefined) return
    retriesUsed += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void run(true)
    }, delay)
  }
  async function run(isRetry: boolean, afterCredentialChange = false): Promise<void> {
    if (disposed) return
    clearRetryTimer()
    if (!isRetry) {
      retriesUsed = 0
      credentialRecheck = afterCredentialChange
      // 凭证换代：旧员工的授权代次同步失效（创作台实施单 §3.4.7）。在发起解析
      // 之前清空员工读面并通知——creative 注册经严格判定当场注销，不会带着上一
      // 员工的注册等待新解析；旧凭证在途结果由 generation 丢弃，不恢复任何状态。
      if (afterCredentialChange && currentEmployee !== null) {
        currentEmployee = null
        emit()
      }
    }
    const own = ++generation
    let next: AccessResolution
    let failureCode: 'host_unreachable' | 'transport_error' | undefined
    try { next = await fetchResolution() } catch (error: unknown) {
      failureCode = (error as { code?: unknown }).code === 'host_unreachable' ? 'host_unreachable' : 'transport_error'
      next = { mode: 'unavailable', workbenches: null, reason: 'host_unreachable' }
    }
    if (disposed || own !== generation) return
    const reduced = reduce(current, next)
    // creative 严格授权轴与员工读面都按路由投影收口：`granted` 明确授权；
    // `denied` / `undecidable` 一律拒绝；缺投影（载荷不经本路由）回退 client 口径。
    // 员工投影畸形（缺 id、空或纯空白 id）按未解析处理，不落员工读面。
    creativeGrant = next.creative === undefined ? undefined : next.creative.kind === 'granted'
    const candidate = next.employee ?? null
    const nextEmployee = next.mode === 'unavailable' ? currentEmployee : isTrustedEmployee(candidate) ? candidate : null
    const employeeChanged = !sameEmployee(currentEmployee, nextEmployee)
    if (employeeChanged) currentEmployee = nextEmployee
    if (reduced.status !== current.status || reduced.allowed !== current.allowed || reduced.reason !== current.reason || employeeChanged) {
      current = reduced
      emit()
    }
    if (next.mode !== 'unavailable') {
      // 凭证变化后仍报未激活：门禁可能尚未随新凭证就绪，按退避复核而不是停在 unrestricted。
      if (credentialRecheck && next.reason === NOT_ACTIVATED_REASON) {
        scheduleRetry()
        return
      }
      credentialRecheck = false
      retriesUsed = 0
      return
    }
    onUnavailable(failureCode ?? next.reason)
    scheduleRetry()
  }
  return {
    state,
    employee,
    refresh: (options: RefreshOptions = {}) => run(false, options.afterCredentialChange === true),
    isAllowed: allowedOf,
    whileAllowed: (id, register) =>
      id === 'creative'
        ? whileCreativeAllowed(state, employee, register, () => creativeGrant !== false)
        : whileAllowed(state, allowedOf, id, register),
    dispose(): void {
      disposed = true
      generation += 1
      clearRetryTimer()
      listeners.clear()
    },
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 工作台可见性服务（本插件 client 半 provide）。 */
    yootunWorkbenchAccess: WorkbenchAccessService
  }
}
