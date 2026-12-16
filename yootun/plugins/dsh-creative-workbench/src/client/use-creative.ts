/**
 * 创作台首屏状态 hook（实施单 §3.7 流程层；F 首屏范围）：bootstrap 加载/错误/
 * 重试、内存草稿、单意图提交与本机 run 短轮询。职责分界——
 *
 * - 草稿、当前提交、近史分存（§1.3.7 同一 Client 插件实例一份员工隔离草稿；
 *   本 hook 由页面挂载，页面卸载即释放，不落浏览器持久存储）。
 * - 员工代次轴：`employeeId` 变化（换人 / 失联快照清空）重置全部状态并重载
 *   bootstrap；在途响应按请求序号抑制，绝不落地到新员工视图。
 * - 单意图：pending 期间 submit 入口守卫 + 按钮禁用双保险；点击时冻结表单
 *   快照（§1.3.3），编辑不改变本批；失败后重试是新意图新键。
 * - 轮询：提交成功且 run 未终态时以 `setTimeout` 链短轮询本机 `run`（只读
 *   投影，不新建远端轮询）；终态或卸载或换人停止，终态后刷新近史。查询异常
 *   达不伪装失败：run 保持原相位，页面给「查询中断」与重新查询入口。
 * @module
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react'
import type { EmployeeObservable } from './WorkbenchPage.tsx'
import {
  fetchCreativeRun,
  resumeCreativeQuery,
  failureOf,
  loadCreativeBootstrap,
  creativeInputOf,
  runIdFromIntentId,
  submitCreativeSnapshot,
  type CreativeFailure,
  type CreativeIntentSnapshot,
} from './flows.ts'
import { fetchCreativeRecent } from './api.ts'
import {
  newCreativeIntentId,
  type CreativeBootstrap,
  type CreativeIntentId,
  type CreativeModelOption,
  type CreativeRatio,
  type CreativeRun,
  type CreativeRunId,
  type CreativeRunSummary,
  type CreativeSlotCount,
  type ImageBackground,
  type ImageOptimizeMode,
  type ImageOutputFormat,
  type ImageResolution,
} from './schema.ts'

/** 挂载后首次 run 轮询前的等待（本机投影短轮询；不设退避，Host 侧已有预算）。 */
const DEFAULT_POLL_INTERVAL_MS = 3_000

/** 内存草稿（F 默认值在 bootstrap 就绪时初始化；`advancedOpen` 是纯 UI 态）。 */
export interface CreativeDraft {
  prompt: string
  modelId: string
  /** `null` = 自动比例。 */
  ratio: CreativeRatio | null
  resolution: ImageResolution
  count: CreativeSlotCount
  format: ImageOutputFormat
  background: ImageBackground
  optimize: ImageOptimizeMode
  advancedOpen: boolean
}

/** bootstrap 读取三态。 */
export type CreativeBootstrapState =
  | { kind: 'loading' }
  | { kind: 'ready'; data: CreativeBootstrap }
  | { kind: 'failed'; failure: CreativeFailure }

/** 提交与跟踪状态：`verifying` 是创建响应丢失（传输失败或协议破坏）后的本机
 * 核查；`unverified` 是核查也未确认的结果未知态——核查失败（含此刻未见登记）
 * 不能证实原 POST 未在异步处理途中，因此保留原因、禁止新键重发，只提供再次
 * 核实；`failed` 仅承载 Host 响应已明确到达的前置拒绝（可修正后重提）。 */
export type CreativeSubmitState =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'verifying'; intentId: CreativeIntentId }
  | { kind: 'unverified'; intentId: CreativeIntentId; failure: CreativeFailure }
  | { kind: 'failed'; failure: CreativeFailure }
  | { kind: 'run'; run: CreativeRun }

interface CreativeUiState {
  readonly bootstrap: CreativeBootstrapState
  readonly recent: readonly CreativeRunSummary[]
  readonly draft: CreativeDraft | null
  readonly submit: CreativeSubmitState
}

type CreativeUiAction =
  | { type: 'reset' }
  | { type: 'bootstrap.loading' }
  | { type: 'bootstrap.ready'; data: CreativeBootstrap }
  | { type: 'bootstrap.failed'; failure: CreativeFailure }
  | { type: 'recent.loaded'; runs: readonly CreativeRunSummary[] }
  | { type: 'draft.patch'; patch: Partial<CreativeDraft> }
  | { type: 'draft.reset' }
  | { type: 'submit.pending' }
  | { type: 'submit.verifying'; intentId: CreativeIntentId }
  | { type: 'submit.unverified'; intentId: CreativeIntentId; failure: CreativeFailure }
  | { type: 'submit.run'; run: CreativeRun }
  | { type: 'submit.failed'; failure: CreativeFailure }

/** 初始状态（bootstrap 未加载、草稿未初始化、无提交）。 */
function initialCreativeUi(): CreativeUiState {
  return { bootstrap: { kind: 'loading' }, recent: [], draft: null, submit: { kind: 'idle' } }
}

/** reducer：bootstrap 就绪同时初始化草稿与近史；reset 回初始态。 */
function creativeUiReducer(state: CreativeUiState, action: CreativeUiAction): CreativeUiState {
  switch (action.type) {
    case 'reset':
      return initialCreativeUi()
    case 'bootstrap.loading':
      return { ...state, bootstrap: { kind: 'loading' } }
    case 'bootstrap.ready':
      return {
        bootstrap: { kind: 'ready', data: action.data },
        recent: action.data.recent,
        draft: creativeDraftOf(action.data),
        submit: { kind: 'idle' },
      }
    case 'bootstrap.failed':
      return { ...state, bootstrap: { kind: 'failed', failure: action.failure } }
    case 'recent.loaded':
      return { ...state, recent: action.runs }
    case 'draft.patch':
      return state.draft === null ? state : { ...state, draft: { ...state.draft, ...action.patch } }
    case 'draft.reset':
      return state.bootstrap.kind === 'ready'
        ? { ...state, draft: creativeDraftOf(state.bootstrap.data), submit: { kind: 'idle' } }
        : state
    case 'submit.pending':
      return { ...state, submit: { kind: 'pending' } }
    case 'submit.verifying':
      return { ...state, submit: { kind: 'verifying', intentId: action.intentId } }
    case 'submit.unverified':
      return { ...state, submit: { kind: 'unverified', intentId: action.intentId, failure: action.failure } }
    case 'submit.run':
      return { ...state, submit: { kind: 'run', run: action.run } }
    case 'submit.failed':
      return { ...state, submit: { kind: 'failed', failure: action.failure } }
  }
}

/** 由 bootstrap 默认值构造 F 首屏草稿（数量恒 1；比例自动）。 */
function creativeDraftOf(data: CreativeBootstrap): CreativeDraft {
  const model = modelOptionOf(data, data.defaults.modelId)
  return {
    prompt: '',
    modelId: data.defaults.modelId,
    ratio: data.defaults.ratio,
    resolution: data.defaults.resolution,
    count: data.defaults.count,
    format: model?.defaultOutputFormat ?? 'png',
    background: model?.defaultBackground ?? 'auto',
    optimize: model?.defaultOptimizeMode ?? 'standard',
    advancedOpen: false,
  }
}

/** 按模型 ID 读取档案；缺失（bootstrap 后目录变化）返回 `undefined`。 */
function modelOptionOf(data: CreativeBootstrap, modelId: string): CreativeModelOption | undefined {
  return data.models.find(model => model.modelId === modelId)
}

/** 本机跟踪是否完成：远端活动（submitting/tracking）未完成；`settled` 只是
 * 远端结束——仍有成功槽保存未落定（none/fetching）时继续读取本机快照至保存
 * 结束；`paused` 同理（本机保存独立于远端查询推进）；确定未受理与结果不明
 * 无保存可等，即完成。 */
function isTrackingComplete(run: CreativeRun): boolean {
  if (run.phase === 'submitting' || run.phase === 'tracking') return false
  if (run.phase === 'rejected' || run.phase === 'submissionUnknown') return true
  return !run.slots.some(slot => slot.remote === 'succeeded' && (slot.save === 'none' || slot.save === 'fetching'))
}

/** hook 消费面：状态 + 动作（组件保持纯展示）。 */
export interface CreativeController {
  readonly state: CreativeUiState
  readonly actions: {
    /** 更新提示词原文（不 trim；提交时去空白）。 */
    setPrompt(text: string): void
    /** 切换模型：兼容值保留，不兼容的档位与高级值重置为该模型默认。 */
    setModel(modelId: string): void
    setRatio(ratio: CreativeRatio | null): void
    setResolution(resolution: ImageResolution): void
    /** 设置数量；超出协议域的值不生效（表单按 `maxCount` 约束）。 */
    setCount(count: number): void
    setFormat(format: ImageOutputFormat): void
    /** 设置背景；透明与 JPEG 不组合（§1.4），必要时回退输出格式。 */
    setBackground(background: ImageBackground): void
    setOptimize(optimize: ImageOptimizeMode): void
    toggleAdvanced(): void
    /** 新建创作：清空表单与提交显示，恢复 F 默认值（不删历史）。 */
    resetDraft(): void
    /** 重新加载 bootstrap（错误重试入口）。 */
    reloadBootstrap(): void
    /** 恢复查询中断的 run（同一 runId 只读恢复；不补发 create）。 */
    resumeQuery(): void
    /** 对结果未确认（unverified）的意图再次核查本机登记；不补发 create。 */
    verify(): void
    /** 以当前草稿发起一次生成意图（单意图守卫在入口）。 */
    submit(): void
  }
}

/** hook 注入面（测试注入轮询间隔；生产缺省 3 秒）。 */
export interface UseCreativeOptions {
  /** 员工读面；null / undefined（未解析）时不加载业务数据。 */
  employee: EmployeeObservable | null | undefined
  /** run 短轮询间隔（毫秒）。 */
  pollIntervalMs?: number | undefined
}

/**
 * 首屏状态控制器：见模块文档。挂载即按员工加载 bootstrap；所有在途异步在
 * 换人 / 卸载时经请求序号与 timer 清理失效。
 * @param options - employee seat and poll interval.
 * @returns the state controller.
 */
export function useCreative(options: UseCreativeOptions): CreativeController {
  const { employee, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS } = options
  const employeeKey = useSyncExternalStore(
    employee?.subscribe ?? subscribeNone,
    employee?.getSnapshot ?? returnNullSnapshot,
    returnNullSnapshot,
  )
  // 员工代次键：换人或快照清空都改变该键并触发全量重置。
  const employeeId = employeeKey?.employeeId ?? null

  const [state, dispatch] = useReducer(creativeUiReducer, undefined, initialCreativeUi)
  // 请求序号：reset（换人）递增使全部在途响应失效；每个异步闭包携带发起时的
  // 序号，落地前核对。
  const seqRef = useRef(0)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearPollTimer = useCallback((): void => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  const loadRecent = useCallback((seq: number): void => {
    void (async () => {
      try {
        const page = await fetchCreativeRecent({})
        if (seqRef.current !== seq) return
        dispatch({ type: 'recent.loaded', runs: page.runs })
      } catch {
        // 近史刷新失败保留当前列表（发起时的 bootstrap 快照）；不打断主流程。
      }
    })()
  }, [])

  const pollRun = useCallback((runId: CreativeRunId, seq: number): void => {
    void (async () => {
      try {
        const run = await fetchCreativeRun(runId)
        if (seqRef.current !== seq) return
        dispatch({ type: 'submit.run', run })
        if (isTrackingComplete(run)) {
          loadRecent(seq)
          return
        }
      } catch {
        // 单次查询失败不断言远端结果：保留原相位，按预算继续短轮询（Host 侧
        // 有查询预算并会进入 paused；页面在 paused 给重新查询入口）。
        if (seqRef.current !== seq) return
      }
      if (seqRef.current !== seq) return
      pollTimerRef.current = setTimeout(() => { pollRun(runId, seq) }, pollIntervalMs)
    })()
  }, [loadRecent, pollIntervalMs])

  /** 创建响应丢失（传输失败或协议破坏）后的本机核查：用意图派生的 runId 读
   * Host 登记（只读投影，绝不以再次创建冒充查询）。查到即恢复跟踪；核查失败
   * 一律进入 `unverified`——此刻未见登记（`CREATIVE_STORE_RUN_NOT_FOUND`）不能
   * 证实原 POST 未在登记前的异步处理阶段，因此保留原因、禁新键重发，只提供
   * 再次核实。 */
  const verifyOutcome = useCallback((intentId: CreativeIntentId, seq: number): void => {
    dispatch({ type: 'submit.verifying', intentId })
    const runId = runIdFromIntentId(intentId)
    void fetchCreativeRun(runId).then(
      run => {
        if (seqRef.current !== seq) return
        dispatch({ type: 'submit.run', run })
        if (!isTrackingComplete(run)) {
          pollTimerRef.current = setTimeout(() => { pollRun(runId, seq) }, pollIntervalMs)
        } else {
          loadRecent(seq)
        }
      },
      error => {
        if (seqRef.current !== seq) return
        dispatch({ type: 'submit.unverified', intentId, failure: failureOf(error) })
      },
    )
  }, [loadRecent, pollIntervalMs, pollRun])

  // 员工代次轴：换人 / 未解析 → 取消在途轮询、递增序号、重置状态；可信员工
  // 存在时加载 bootstrap。
  useEffect(() => {
    clearPollTimer()
    seqRef.current += 1
    dispatch({ type: 'reset' })
    if (employeeId === null) return undefined
    const seq = seqRef.current
    dispatch({ type: 'bootstrap.loading' })
    void loadCreativeBootstrap().then(
      data => { if (seqRef.current === seq) dispatch({ type: 'bootstrap.ready', data }) },
      error => { if (seqRef.current === seq) dispatch({ type: 'bootstrap.failed', failure: failureOf(error) }) },
    )
    return clearPollTimer
  }, [clearPollTimer, employeeId])

  // 卸载清理：递增请求序号使全部在途闭包（create 回包、核查、单次轮询、近史
  // 刷新）失效——迟到响应既不落地也不得重新排程轮询；同时清除已排程 timer。
  // 仅清 timer 不能阻止在途响应在卸载后重新排程（主验阻断 1）。
  useEffect(() => () => {
    seqRef.current += 1
    clearPollTimer()
  }, [clearPollTimer])

  const reloadBootstrap = useCallback((): void => {
    if (employeeId === null) return
    clearPollTimer()
    const seq = seqRef.current + 1
    seqRef.current = seq
    dispatch({ type: 'bootstrap.loading' })
    void loadCreativeBootstrap().then(
      data => { if (seqRef.current === seq) dispatch({ type: 'bootstrap.ready', data }) },
      error => { if (seqRef.current === seq) dispatch({ type: 'bootstrap.failed', failure: failureOf(error) }) },
    )
  }, [clearPollTimer, employeeId])

  const patchDraft = useCallback((patch: Partial<CreativeDraft>): void => {
    dispatch({ type: 'draft.patch', patch })
  }, [])

  const setModel = useCallback((modelId: string): void => {
    if (state.bootstrap.kind !== 'ready' || state.draft === null) return
    const model = modelOptionOf(state.bootstrap.data, modelId)
    if (model === undefined) return
    const draft = state.draft
    patchDraft({
      modelId,
      // 兼容值保留；不兼容值重置为该模型默认（§1.4）。
      resolution: model.sizeTiers.includes(draft.resolution)
        ? draft.resolution
        : (model.sizeTiers.includes(state.bootstrap.data.defaults.resolution)
          ? state.bootstrap.data.defaults.resolution
          : model.sizeTiers[0] ?? state.bootstrap.data.defaults.resolution),
      format: model.outputFormats.includes(draft.format) ? draft.format : model.defaultOutputFormat,
      background: model.backgrounds.includes(draft.background) ? draft.background : model.defaultBackground,
      optimize: model.optimizeModes.includes(draft.optimize) ? draft.optimize : model.defaultOptimizeMode,
    })
  }, [patchDraft, state.bootstrap, state.draft])

  const setCount = useCallback((count: number): void => {
    // 协议域 1–4 之外不生效（批量关闭时表单只渲染 1）。
    if (count !== 1 && count !== 2 && count !== 3 && count !== 4) return
    patchDraft({ count })
  }, [patchDraft])

  const setBackground = useCallback((background: ImageBackground): void => {
    if (state.bootstrap.kind !== 'ready' || state.draft === null) return
    const model = modelOptionOf(state.bootstrap.data, state.draft.modelId)
    // 透明与 JPEG 不组合：切到透明时把 JPEG 回退为该模型的 PNG 默认（§1.4）。
    if (background === 'transparent' && state.draft.format === 'jpeg' && model?.outputFormats.includes('png') === true) {
      patchDraft({ background, format: 'png' })
      return
    }
    patchDraft({ background })
  }, [patchDraft, state.bootstrap, state.draft])

  const resetDraft = useCallback((): void => {
    clearPollTimer()
    dispatch({ type: 'draft.reset' })
  }, [clearPollTimer])

  const submit = useCallback((): void => {
    if (state.bootstrap.kind !== 'ready' || state.draft === null) return
    // 单意图守卫：在途（pending/verifying）、结果未确认（unverified，先核实）
    // 与未完成的 run 都不接受重复生成（§1.3.3）。
    if (state.submit.kind === 'pending' || state.submit.kind === 'verifying' || state.submit.kind === 'unverified') return
    if (state.submit.kind === 'run' && !isTrackingComplete(state.submit.run)) return
    const prompt = state.draft.prompt.trim()
    if (prompt === '' || [...prompt].length > state.bootstrap.data.limits.promptMaxCodepoints) return
    const model = modelOptionOf(state.bootstrap.data, state.draft.modelId)
    if (model === undefined || !state.bootstrap.data.limits.creationEnabled) return
    const snapshot: CreativeIntentSnapshot = {
      prompt,
      modelId: state.draft.modelId,
      ratio: state.draft.ratio,
      resolution: state.draft.resolution,
      count: state.draft.count,
      format: state.draft.format,
      background: state.draft.background,
      optimize: state.draft.optimize,
    }
    const intentId = newCreativeIntentId()
    const input = creativeInputOf(intentId, snapshot, model)
    const seq = seqRef.current + 1
    seqRef.current = seq
    dispatch({ type: 'submit.pending' })
    void submitCreativeSnapshot(input).then(
      outcome => {
        if (seqRef.current !== seq) return
        dispatch({ type: 'submit.run', run: outcome.run })
        if (!isTrackingComplete(outcome.run)) {
          pollTimerRef.current = setTimeout(() => { pollRun(outcome.run.runId, seq) }, pollIntervalMs)
        } else {
          loadRecent(seq)
        }
      },
      error => {
        if (seqRef.current !== seq) return
        const failure = failureOf(error)
        // 传输失败（超时/断网/非 JSON）与成功载荷协议破坏都不判负：请求已发出
        // 而受理状态不明，按同一意图核查本机登记；其余稳定失败码是 Host 响应
        // 已明确到达的前置拒绝（零写入），可修正后按新意图重提。
        if (failure.code === 'host_unreachable' || failure.code === 'creative_protocol_invalid') {
          verifyOutcome(intentId, seq)
          return
        }
        dispatch({ type: 'submit.failed', failure })
      },
    )
  }, [loadRecent, pollIntervalMs, pollRun, state.bootstrap, state.draft, state.submit, verifyOutcome])

  const verify = useCallback((): void => {
    if (state.submit.kind !== 'unverified') return
    const seq = seqRef.current + 1
    seqRef.current = seq
    verifyOutcome(state.submit.intentId, seq)
  }, [state.submit, verifyOutcome])

  const resumeQuery = useCallback((): void => {
    if (state.submit.kind !== 'run') return
    if (state.submit.run.phase !== 'paused') return
    const runId = state.submit.run.runId
    const seq = seqRef.current + 1
    seqRef.current = seq
    void resumeCreativeQuery(runId).then(
      run => {
        if (seqRef.current !== seq) return
        dispatch({ type: 'submit.run', run })
        if (!isTrackingComplete(run)) {
          pollTimerRef.current = setTimeout(() => { pollRun(runId, seq) }, pollIntervalMs)
        } else {
          loadRecent(seq)
        }
      },
      // 恢复失败保留 paused 相位与入口，不打断页面。
      () => undefined,
    )
  }, [loadRecent, pollIntervalMs, pollRun, state.submit])

  const actions = useMemo<CreativeController['actions']>(() => ({
    setPrompt: text => { patchDraft({ prompt: text }) },
    setModel,
    setRatio: ratio => { patchDraft({ ratio }) },
    setResolution: resolution => { patchDraft({ resolution }) },
    setCount,
    setFormat: format => { patchDraft({ format }) },
    setBackground,
    setOptimize: optimize => { patchDraft({ optimize }) },
    toggleAdvanced: () => {
      if (state.draft !== null) patchDraft({ advancedOpen: !state.draft.advancedOpen })
    },
    resetDraft,
    reloadBootstrap,
    resumeQuery,
    verify,
    submit,
  }), [patchDraft, reloadBootstrap, resetDraft, resumeQuery, setBackground, setCount, setModel, state.draft, submit, verify])

  return useMemo(() => ({ state, actions }), [actions, state])
}

/** 未提供员工读面时的常量退订。 */
function subscribeNone(): () => void {
  return () => undefined
}

/** 未提供员工读面时的常量快照。 */
function returnNullSnapshot(): { employeeId: string } | null {
  return null
}
