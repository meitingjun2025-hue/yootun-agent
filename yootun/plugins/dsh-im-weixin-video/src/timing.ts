/**
 * 回复时延的分段观测：同一动作绑定匿名关联号，按单调毫秒时钟记录业务就绪、
 * 发起发送、进入发送门、获得发送资格、适配器发起与回执等时点；观测不改行为，
 * 不携带聊天原文、媒体或身份。统计口径与实施单 §3.11、验收单 P 组一致：P95
 * 取升序第 `ceil(0.95 × n)` 个样本；`api_start` 等适配器时点由测试经适配器
 * 观测缝采集，按回执携带的匿名 client 引用与分段合并。
 * @module
 */

/** P 组基准的固定回复场景名；与验收单 P01 的十类一一对应。 */
export const LatencyScenes = Object.freeze({
  /** 缺口清单。 */
  missingList: 'missing',
  /** 候选清单。 */
  candidateList: 'candidates',
  /** 汇总正文。 */
  summaryBody: 'summary_body',
  /** 确认行。 */
  summaryConfirm: 'summary_confirm',
  /** 生成中通知。 */
  generatingNotice: 'generating_notice',
  /** 明确拒绝。 */
  rejection: 'rejection',
  /** 取消。 */
  cancel: 'cancel',
  /** 进度。 */
  progress: 'progress',
  /** 终态文字。 */
  terminalText: 'terminal_text',
  /** 文件收尾。 */
  fileReceipt: 'file_receipt',
})

/** 全部固定回复场景名；观测汇聚按场景分别统计，不合并。 */
export type LatencyScene = (typeof LatencyScenes)[keyof typeof LatencyScenes]

/** 一条分段观测记录。 */
export interface LatencySample {
  /** 匿名关联号；同一动作的各段共用。 */
  readonly correlationId: string
  /** 场景名，例如 `summary`、`generating_notice`、`progress`。 */
  readonly scene: string
  /** 业务就绪时刻（单调毫秒）。 */
  readonly readyAt: number
  /** 调用 `im.send` 的时刻；未发生时为 undefined。 */
  readonly imSendAt?: number
  /** 平台回执落地时刻；未发生时为 undefined。 */
  readonly receiptAt?: number
  /** 回执状态类别；未发生时为 undefined。 */
  readonly receiptStatus?: string
  /**
   * 回执关联的适配器 client id（发送即随机生成，不含用户信息）；适配器内的
   * 门控与发起时点按它与分段合并。回执不带句柄（明确未发、不明）时为 undefined。
   */
  readonly clientRef?: string
}

/** 观测汇聚面；生产接本地日志，测试读断言。 */
export interface LatencySink {
  /**
   * 记录一条完整分段样本。
   * @param sample - 分段样本；不含用户文本与身份。
   * @returns nothing。
   */
  record(sample: LatencySample): void
}

/** 单调毫秒时钟；生产用 `performance.now`，测试注入可控值。 */
export type MonotonicClock = () => number

/**
 * 分段观测器：动作开始时创建分段，发送与回执时补齐时点，收场写入 sink。
 * 观测失败不产生副作用；每个分段只结算一次。
 */
export class LatencyObserver {
  readonly #sink: LatencySink
  readonly #clock: MonotonicClock

  /**
   * 创建观测器。
   * @param sink - 汇聚面。
   * @param clock - 单调时钟；缺省为进程单调钟。
   */
  constructor(sink: LatencySink, clock: MonotonicClock = () => performance.now()) {
    this.#sink = sink
    this.#clock = clock
  }

  /**
   * 读取当前单调毫秒读数；业务事实确定的时刻调用它预取，之后作为 `begin` 的
   * `readyAt` 传入，使其后的业务落盘等待计入分段。
   * @returns 当前单调毫秒读数。
   */
  now(): number {
    return this.#clock()
  }

  /**
   * 开始一个分段；`readyAt` 是业务事实已可确定的时刻。
   * @param correlationId - 匿名关联号。
   * @param scene - 场景名。
   * @param readyAt - 业务就绪时刻的单调毫秒读数；调用方在业务事实确定的时刻预
   *   取。缺省为本次 begin 的时钟读数。业务落盘（受理落盘等）发生在预取与
   *   begin 之间时，用预取值使分段覆盖落盘等待。
   * @returns 可补齐时点并收场的分段。
   */
  begin(correlationId: string, scene: string, readyAt?: number): LatencySegment {
    return new LatencySegment(this.#sink, this.#clock, { correlationId, scene, readyAt: readyAt ?? this.#clock() })
  }
}

/** 一个进行中的分段；发送与回执时点补齐后结算一次，汇聚失败只丢弃样本、不向调用方传播。 */
export class LatencySegment {
  readonly #sink: LatencySink
  readonly #clock: MonotonicClock
  readonly #sample: { correlationId: string; scene: string; readyAt: number; imSendAt?: number; receiptAt?: number; receiptStatus?: string; clientRef?: string }
  #settled = false

  /** @internal 由 {@link LatencyObserver.begin} 构造。 */
  constructor(
    sink: LatencySink,
    clock: MonotonicClock,
    sample: { correlationId: string; scene: string; readyAt: number },
  ) {
    this.#sink = sink
    this.#clock = clock
    this.#sample = sample
  }

  /**
   * 记录一次 `im.send` 调用。
   * @returns nothing。
   */
  markSend(): void {
    if (this.#settled || this.#sample.imSendAt !== undefined) return
    this.#sample.imSendAt = this.#clock()
  }

  /**
   * 记录平台回执并结算分段；重复结算无副作用。
   * @param status - 回执状态类别。
   * @param clientRef - 回执关联的适配器 client id；缺省不记录。
   * @returns nothing。
   */
  settleReceipt(status: string, clientRef?: string): void {
    if (this.#settled) return
    this.#settled = true
    const sample: LatencySample = {
      correlationId: this.#sample.correlationId,
      scene: this.#sample.scene,
      readyAt: this.#sample.readyAt,
      ...(this.#sample.imSendAt === undefined ? {} : { imSendAt: this.#sample.imSendAt }),
      receiptAt: this.#clock(),
      receiptStatus: status,
      ...(clientRef === undefined ? {} : { clientRef }),
    }
    try {
      this.#sink.record(sample)
    } catch (recordFailed) {
      // 观测汇聚失败只丢弃本条样本：回执事实由账本持有，无调用方可补救，样本
      // 缺失经 stderr 可见。诊断只带错误类别，不带样本内容与错误原文。
      console.warn(`latency sample dropped: sink.record failed (${recordFailed instanceof Error ? recordFailed.name : typeof recordFailed})`)
    }
  }
}

/**
 * 计算一组时延的 P95：升序第 `ceil(0.95 × n)` 个样本（从 1 起算）。
 * @param samplesMs - 毫秒时延样本。
 * @returns P95 毫秒；空样本为 undefined。
 */
export function p95Of(samplesMs: readonly number[]): number | undefined {
  if (samplesMs.length === 0) return undefined
  const sorted = [...samplesMs].sort((left, right) => left - right)
  const rank = Math.ceil(0.95 * sorted.length)
  return sorted[rank - 1]
}

/** 一个场景的累计样本；按场景分别报告，不合并阻塞来源。 */
export class LatencyStats {
  readonly #samples = new Map<string, number[]>()

  /**
   * 记录一个样本。
   * @param scene - 场景名。
   * @param latencyMs - 毫秒时延。
   * @returns nothing。
   */
  add(scene: string, latencyMs: number): void {
    const list = this.#samples.get(scene) ?? []
    list.push(latencyMs)
    this.#samples.set(scene, list)
  }

  /**
   * 读取一个场景的样本数。
   * @param scene - 场景名。
   * @returns 样本数。
   */
  countOf(scene: string): number {
    return this.#samples.get(scene)?.length ?? 0
  }

  /**
   * 读取一个场景的 P95。
   * @param scene - 场景名。
   * @returns P95 毫秒；无样本时为 undefined。
   */
  p95Of(scene: string): number | undefined {
    return p95Of(this.#samples.get(scene) ?? [])
  }
}

/** 适配器内一次发送的时点事件；由测试经适配器观测缝采集。 */
export interface SendTracePoint {
  /** 本次发送的 client id；与回执携带的 `clientRef` 合并。 */
  readonly clientId: string
  /** 平台用户键（`user:<id>`）。 */
  readonly userId: string
  /** 时点类别：进入发送门、获得发送资格、适配器调用开始。 */
  readonly kind: 'gate_enter' | 'gate_admit' | 'api_start'
  /** 单调毫秒时刻。 */
  readonly atMs: number
}

/** 一组时延样本的分布；P50/P95 均按验收单升序位次口径。 */
export interface LatencyDistribution {
  /** 样本数。 */
  readonly n: number
  /** 升序中位样本。 */
  readonly p50: number
  /** 升序第 `ceil(0.95 × n)` 个样本。 */
  readonly p95: number
  /** 最大样本。 */
  readonly max: number
}

/** 由原始样本计算分布；空组为 undefined。 */
export function distributionOf(samplesMs: readonly number[]): LatencyDistribution | undefined {
  if (samplesMs.length === 0) return undefined
  const sorted = [...samplesMs].sort((left, right) => left - right)
  const at = (ratio: number): number => {
    const rank = Math.ceil(ratio * sorted.length)
    return sorted[Math.min(rank, sorted.length) - 1] as number
  }
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1] as number }
}

/** 一个场景的分段基准结论：双指标分布、门控与回执等待、漏点与回执构成。 */
export interface SceneBenchmark {
  /** 已结算的分段样本数。 */
  readonly samples: number
  /** 应用调度 `im_send - ready`；未发起的样本不进入。 */
  readonly scheduled: LatencyDistribution | undefined
  /** API 发起 `api_start - ready`；漏点样本不进入。 */
  readonly apiInitiation: LatencyDistribution | undefined
  /** 门控等待 `gate_admit - gate_enter`。 */
  readonly gateWait: LatencyDistribution | undefined
  /** 平台回执 `receipt - api_start`。 */
  readonly receipt: LatencyDistribution | undefined
  /** 有分段但 `im.send` 未发起的样本数（无可写主聊天、账本拒绝）。 */
  readonly uninitiated: number
  /** 已发起但适配器内缺 `api_start` 时点的样本数；正常应为 0。 */
  readonly missingApiStart: number
  /** 回执状态计数。 */
  readonly receiptStatuses: ReadonlyMap<string, number>
}

/**
 * 分段与适配器时点的合并统计：分段样本按回执携带的 client id 与观测缝时点
 * 合并，按场景分别输出双 P95、门控等待、漏点与回执构成。合并是纯读取，不
 * 改行为；未合并到的时点不计入样本。
 */
export class LatencyAggregator {
  readonly #samples = new Map<string, LatencySample[]>()
  readonly #traces = new Map<string, SendTracePoint[]>()

  /**
   * 记录一条分段样本。
   * @param sample - 已结算的分段。
   * @returns nothing。
   */
  addSample(sample: LatencySample): void {
    const list = this.#samples.get(sample.scene) ?? []
    list.push(sample)
    this.#samples.set(sample.scene, list)
  }

  /**
   * 记录一条适配器时点。
   * @param point - 观测缝采集的时点。
   * @returns nothing。
   */
  addTrace(point: SendTracePoint): void {
    const list = this.#traces.get(point.clientId) ?? []
    list.push(point)
    this.#traces.set(point.clientId, list)
  }

  /**
   * 汇总一个场景的基准结论。
   * @param scene - 场景名。
   * @returns 该场景的分布与漏点；无样本时各分布为 undefined。
   */
  benchmarkOf(scene: string): SceneBenchmark {
    const samples = this.#samples.get(scene) ?? []
    const scheduled: number[] = []
    const apiInitiation: number[] = []
    const gateWait: number[] = []
    const receipt: number[] = []
    let uninitiated = 0
    let missingApiStart = 0
    const receiptStatuses = new Map<string, number>()
    for (const sample of samples) {
      if (sample.receiptStatus !== undefined) {
        receiptStatuses.set(sample.receiptStatus, (receiptStatuses.get(sample.receiptStatus) ?? 0) + 1)
      }
      if (sample.imSendAt === undefined) {
        uninitiated += 1
        continue
      }
      scheduled.push(sample.imSendAt - sample.readyAt)
      const traces = sample.clientRef === undefined ? undefined : this.#traces.get(sample.clientRef)
      const apiStart = traces?.find(point => point.kind === 'api_start')
      if (apiStart === undefined) {
        missingApiStart += 1
        continue
      }
      apiInitiation.push(apiStart.atMs - sample.readyAt)
      const gateEnter = traces?.find(point => point.kind === 'gate_enter')
      const gateAdmit = traces?.find(point => point.kind === 'gate_admit')
      if (gateEnter !== undefined && gateAdmit !== undefined) gateWait.push(gateAdmit.atMs - gateEnter.atMs)
      if (sample.receiptAt !== undefined) receipt.push(sample.receiptAt - apiStart.atMs)
    }
    return {
      samples: samples.length,
      scheduled: distributionOf(scheduled),
      apiInitiation: distributionOf(apiInitiation),
      gateWait: distributionOf(gateWait),
      receipt: distributionOf(receipt),
      uninitiated,
      missingApiStart,
      receiptStatuses,
    }
  }
}
