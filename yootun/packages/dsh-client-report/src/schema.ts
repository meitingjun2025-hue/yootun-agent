/**
 * 报表 Host action 载荷 → 页面视图模型的投影层（上移自抖音工作台
 * `schema.ts` 的 `report.*` 段，投影行为不变）：`report.list` 挂 envelope
 * `data` 键、`report.get` 的正文在 `report.resultJson`。缺失与非数值一律
 * null 不补 0；作品与账号指标按服务端给出的键动态投影，非数值键原样保留给作品扩展区。
 * @module
 */

/** record 读取：对象返回原值，否则 undefined。 */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 数值读取：有限数字原样返回，其余 null（缺失不补 0）。 */
function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** 文本读取：非字符串或 trim 后空串为 null。 */
function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

/** 布尔读取：仅字面 true 为 true，其余 false。 */
function booleanOf(value: unknown): boolean {
  return value === true
}

/** 数组读取：非数组为空数组。 */
function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** 报表列表行。 */
export interface ReportListItem {
  reportId: string
  /** 报告类型；行缺类型键时为 `''`（不得当 `daily` 参与同类型判定，主列表展示仍按日报渲染）。 */
  reportType: string
  periodStart: string | null
  periodEnd: string | null
  status: string
  version: number | null
  coreAvailable: boolean | null
  coveredAccounts: number | null
  totalAccounts: number | null
  finishedAt: string | null
  createdAt: string | null
  summary: string | null
  errorCode: string | null
  isCurrent: boolean
}

/** KPI 指标卡（available=false → —）。 */
export interface ReportMetric {
  key: string
  label: string | null
  value: number | null
  available: boolean
  changePct: number | null
  prevValue: number | null
  note: string | null
}

/** 作品行顶层保留键；其余顶层键原样进 `extra`（读取器用）。 */
const RESERVED_WORK_KEYS: ReadonlySet<string> = new Set(['workId', 'title', 'nickname', 'accountId', 'isHot', 'metrics'])

/**
 * 报表作品卡：`metrics` 是数值指标（读取器遍历服务端给出的键，值为有限数字
 * 则保留、否则记为 null；不要求两个平台的键一致）；`extra` 是 metrics 内非数值
 * 的键与作品行顶层的非保留键（保留键：workId / title / nickname / accountId /
 * isHot / metrics），原样保留给扩展区，由注入方自己校验。
 */
export interface ReportWork {
  workId: string
  title: string | null
  nickname: string | null
  accountId: string | null
  isHot: boolean
  metrics: Readonly<Record<string, number | null>>
  extra: Readonly<Record<string, unknown>>
}

/**
 * 报表账号行的成员快照（生成时刻的展示投影，只存花名文本，不含员工 ID 与
 * 版本号）；`directors` 里的 `null` 是快照时花名取不到的占位。旧版本报表的
 * 账号行只有 `ownerName` 键，投影为 `null`。
 */
export interface ReportMembers {
  directors: (string | null)[]
  operator: string | null
  shooter: string | null
  editor: string | null
}

/** 报表账号行（指标键由服务端给出，各平台键集不同）。 */
export interface ReportAccountRow {
  accountId: string
  nickname: string | null
  /** 成员快照；旧版本报表没有该键，投影为 `null`（页面不渲染成员列，也不渲染历史负责人列）。 */
  members: ReportMembers | null
  sessionStatus: string | null
  fanCount: number | null
  eachAvailable: boolean
  marks: string[]
  /** 账号行指标：读取器遍历服务端给出的键，规则同 {@linkcode ReportWork.metrics}（不要求各平台键集一致）。 */
  metrics: Readonly<Record<string, number | null>>
}

/** 报表详情投影。 */
export interface ReportDetail {
  reportId: string
  reportType: string
  periodStart: string | null
  periodEnd: string | null
  status: string
  outputSchemaVersion: string
  errorCode: string | null
  finishedAt: string | null
  data: {
    generatedAt: string | null
    coverage: {
      totalAccounts: number | null
      coveredAccounts: number | null
      lastCollectedAt: string | null
      missingAccounts: { nickname: string | null; accountId: string; reason: string | null }[]
      signals: Record<string, number | null>
      insufficientReason: string | null
    } | null
    coreMetrics: ReportMetric[]
    trendSeries: { days: string[]; bars: (number | null)[]; line: (number | null)[] }
    accounts: ReportAccountRow[]
    works: ReportWork[]
    worksOmittedCount: number | null
    anomalies: { type: string; message: string | null }[]
  } | null
  ai: {
    summary: string | null
    facts: { title: string | null; detail: string | null; evidence: string | null }[]
    inferences: { title: string | null; detail: string | null; evidence: string | null; confidence: string | null }[]
    recommendations: { title: string | null; detail: string | null; evidence: string | null; priority: string | null }[]
    limitations: string[]
  } | null
}

/** 服务端详情状态五态（轮询判定与身份读取共用）。 */
export const REPORT_STATUSES = ['pending', 'running', 'succeeded', 'failed', 'insufficient'] as const

/** 服务端详情状态五态之一的字符串字面量类型。 */
export type ReportStatus = (typeof REPORT_STATUSES)[number]

/** 详情载荷的严格身份：只有可信时页面才允许写入、导出或按状态轮询。 */
export interface ReportIdentity {
  /** 非空 reportId；缺失或空串为 null（坏包不得当成真实进度）。 */
  reportId: string | null
  /** 五态之一（pending/running/succeeded/failed/insufficient）；未知值或缺失为 null。 */
  status: ReportStatus | null
}

/**
 * 类型守卫：字符串是否为服务端详情状态五态之一（轮询判定与身份读取共用）。
 */
export function isReportStatus(value: string): value is ReportStatus {
  return REPORT_STATUSES.some(status => status === value)
}

/**
 * 详情载荷的严格身份读取（与 {@linkcode readReportDetail} 的宽松投影并行使用）：
 * `readReportDetail` 为渲染补缺省值（reportId 空串、status 补 pending），轮询与
 * 写入判定不能用补出来的值——身份不符或状态缺失时这里返回 null 字段，调用方
 * 把该次读取记为不可信结果（既不当成功也不当 pending 继续轮询）。
 */
export function readReportIdentity(payload: Record<string, unknown>): ReportIdentity {
  const data = recordOf(payload.data) ?? {}
  const report = recordOf(data.report) ?? data
  const reportId = textOf(report.reportId)
  const status = textOf(report.status)
  return {
    reportId,
    status: status !== null && isReportStatus(status) ? status : null,
  }
}

/** report.regenerate 的受理投影（§2：res.data 的既有映射字段）。 */
export interface RegenerateAck {
  /** 受理目标 ID；缺失、空串或与响应身份不一致时为 null（拿不到 ID 不认定未创建）。 */
  reportId: string | null
  /** 服务端给出的版本号；缺失为 null（不由前端加一）。 */
  version: number | null
  /** 受理时状态；缺失为 null（reused 不表示成功）。 */
  status: string | null
  /** 是否复用同周期在途任务。 */
  reused: boolean
  /** 服务端轮询建议（秒转毫秒）；缺失、非正数或非有限数为 null。 */
  pollIntervalMs: number | null
}

/**
 * 运行时 setTimeout 可设置的最大延迟毫秒（2^31 - 1）。超过该值的 delay 会被
 * Node 与浏览器压成 1ms：轮询间隔超过它时必须回退缺省策略，避免热循环。
 */
const MAX_SETTABLE_TIMEOUT_MS = 2147483647

/** 列表载荷坏页：`items` 键存在但不是数组；strict 读取下缺 `items`、损坏行与非字符串游标同样算坏页。与请求失败、无结果分开提示。 */
export class ReportListBadPageError extends Error {
  constructor() {
    super('report_list_bad_page')
    this.name = 'ReportListBadPageError'
  }
}

/** report.list 的读取选项。 */
export interface ReportListReadOptions {
  /**
   * 严格页读取（候选/版本核对分页）：`items` 键缺失、行缺身份（非对象或无
   * reportId）与游标键非字符串都算坏页——核对场景丢弃不可信信息不得伪装成
   * 「无结果」或更短的清单。缺省宽松：主列表沿用既有容错（缺 `items` 视为无
   * 结果、损坏行剔除）。
   */
  strict?: boolean
}

/**
 * report.regenerate 受理解析：区分「有可信目标」（reportId 非空）与「没有可信
 * 目标」（格式损坏、缺失——不得虚构 pending）。可选展示字段缺失不丢已知 ID；
 * 明确业务拒绝在请求层以异常传播，不进本读取器。轮询间隔秒转毫秒后不足 1ms
 * （零间隔自旋）、换算溢出非有限、或超过运行时 setTimeout 可表达的延迟上限
 * （超上限会被压成 1ms，形成热循环）的，均视为服务端未给有效建议，返回 null
 * 由页面沿用既有轮询策略。
 */
export function readRegenerateAck(payload: Record<string, unknown>): RegenerateAck {
  const data = recordOf(payload.data) ?? {}
  const seconds = numberOf(data.pollIntervalSeconds)
  const ms = seconds === null ? null : Math.round(seconds * 1000)
  return {
    reportId: textOf(data.reportId),
    version: numberOf(data.version),
    status: textOf(data.status),
    reused: booleanOf(data.reused),
    pollIntervalMs: ms !== null && Number.isFinite(ms) && ms >= 1 && ms <= MAX_SETTABLE_TIMEOUT_MS ? ms : null,
  }
}

/**
 * report.list → 行数组 + nextCursor。缺省宽松投影（主列表容错）：`items` 键
 * 存在但不是数组时抛坏页错误，键缺失视为无结果，损坏行剔除。`strict: true`
 * 用于候选/版本核对分页：缺 `items`、损坏行与非字符串游标都是坏页，见
 * {@linkcode ReportListReadOptions.strict}。
 */
export function readReportList(payload: Record<string, unknown>, options?: ReportListReadOptions): { items: ReportListItem[]; nextCursor: string | null } {
  const strict = options?.strict === true
  const data = recordOf(payload.data) ?? {}
  // 坏页与无结果分开：键存在但类型不对（如字符串）是载荷损坏，抛给调用方按
  // 读取失败处理；键缺失时主列表沿用既有宽松投影（缺失视为无结果），strict 下
  // 同样是损坏——「没有可信清单」不得伪装成空列表。
  if (data.items === undefined ? strict : !Array.isArray(data.items)) throw new ReportListBadPageError()
  // strict 下游标键存在但不是字符串（如数字/对象）同样是坏页：落给宽松投影会
  // 被当成「无下一页」。
  if (strict && data.nextCursor !== undefined && data.nextCursor !== null && typeof data.nextCursor !== 'string') throw new ReportListBadPageError()
  const items = arrayOf(data.items).map(entry => {
    const record = recordOf(entry)
    const reportId = record === undefined ? null : textOf(record.reportId)
    if (record === undefined || reportId === null) {
      // strict 下行损坏（非对象或缺身份）整页算坏页：静默剔除会把清单伪装成
      // 更短的可信清单。
      if (strict) throw new ReportListBadPageError()
      return null
    }
    const coverage = recordOf(record.coverageSummary)
    return {
      reportId,
      // 缺类型键投影为空串：同类型判定（候选/版本清单复核）不能把补出来的
      // 缺省值当服务端事实；主列表展示按非 weekly 渲染日报，行为不变。
      reportType: textOf(record.reportType) ?? '',
      periodStart: textOf(record.periodStart),
      periodEnd: textOf(record.periodEnd),
      status: textOf(record.status) ?? 'pending',
      version: numberOf(record.version),
      coreAvailable: record.coreAvailable === undefined || record.coreAvailable === null ? null : booleanOf(record.coreAvailable),
      coveredAccounts: coverage === undefined ? null : numberOf(coverage.coveredAccounts),
      totalAccounts: coverage === undefined ? null : numberOf(coverage.totalAccounts),
      finishedAt: textOf(record.finishedAt),
      createdAt: textOf(record.createdAt),
      summary: textOf(record.summary),
      errorCode: textOf(record.errorCode),
      isCurrent: booleanOf(record.isCurrent),
    } satisfies ReportListItem
  }).filter((row): row is ReportListItem => row !== null)
  return { items, nextCursor: textOf(data.nextCursor) }
}

/**
 * 成员快照读取：`directors` 是数组且每项为字符串或 `null`；`operator` /
 * `shooter` / `editor` 三个单值为字符串或 `null`（缺键按不符处理）；任一不符
 * 整体返回 `null`（旧版本报表没有该键，同样落到 `null`）。旧版本账号行仍带
 * `ownerName` 键，本读取器不读它，界面不显示。
 */
export function readReportMembers(value: unknown): ReportMembers | null {
  const record = recordOf(value)
  if (record === undefined || !Array.isArray(record.directors)) return null
  const directors: (string | null)[] = []
  for (const item of record.directors) {
    if (item === null) directors.push(null)
    else if (typeof item === 'string') directors.push(item)
    else return null
  }
  const name = (entry: unknown): string | null | undefined =>
    entry === null || typeof entry === 'string' ? entry : undefined
  const operator = name(record.operator)
  const shooter = name(record.shooter)
  const editor = name(record.editor)
  if (operator === undefined || shooter === undefined || editor === undefined) return null
  return { directors, operator, shooter, editor }
}

/** report.get → 详情投影。 */
export function readReportDetail(payload: Record<string, unknown>): ReportDetail {
  const data = recordOf(payload.data) ?? {}
  const report = recordOf(data.report) ?? data
  const resultJson = recordOf(report.resultJson)
  const resultData = recordOf(resultJson?.data)
  const coverage = recordOf(resultData?.coverage)
  const series = recordOf(resultData?.trendSeries)
  const ai = recordOf(resultJson?.ai)
  const metric = (entry: unknown): ReportMetric | null => {
    const record = recordOf(entry)
    if (record === undefined) return null
    return {
      key: textOf(record.key) ?? '',
      label: textOf(record.label),
      value: numberOf(record.value),
      available: record.available !== false,
      changePct: numberOf(record.changePct),
      prevValue: numberOf(record.prevValue),
      note: textOf(record.note),
    }
  }
  return {
    reportId: textOf(report.reportId) ?? '',
    reportType: textOf(report.reportType) ?? 'daily',
    periodStart: textOf(report.periodStart),
    periodEnd: textOf(report.periodEnd),
    status: textOf(report.status) ?? 'pending',
    outputSchemaVersion: textOf(report.outputSchemaVersion) ?? '',
    errorCode: textOf(report.errorCode),
    finishedAt: textOf(report.finishedAt),
    data: resultData === undefined ? null : {
      generatedAt: textOf(resultData.generatedAt),
      coverage: coverage === undefined ? null : {
        totalAccounts: numberOf(coverage.totalAccounts),
        coveredAccounts: numberOf(coverage.coveredAccounts),
        lastCollectedAt: textOf(coverage.lastCollectedAt),
        missingAccounts: arrayOf(coverage.missingAccounts).map(entry => {
          const record = recordOf(entry)
          if (record === undefined) return null
          const accountId = textOf(record.accountId) ?? ''
          return { nickname: textOf(record.nickname), accountId, reason: textOf(record.reason) }
        }).filter((row): row is { nickname: string | null; accountId: string; reason: string | null } => row !== null),
        signals: {
          dailyRows: numberOf(recordOf(coverage.signals)?.dailyRows),
          workSnapshotRows: numberOf(recordOf(coverage.signals)?.workSnapshotRows),
          fansProfileRows: numberOf(recordOf(coverage.signals)?.fansProfileRows),
          periodWorks: numberOf(recordOf(coverage.signals)?.periodWorks),
        },
        insufficientReason: textOf(coverage.insufficientReason),
      },
      coreMetrics: arrayOf(resultData.coreMetrics).map(metric).filter((row): row is ReportMetric => row !== null),
      trendSeries: {
        days: arrayOf(series?.days).map(day => typeof day === 'string' ? day : '').filter(day => day !== ''),
        bars: arrayOf(series?.bars).map(bar => numberOf(bar)),
        line: arrayOf(series?.line).map(point => numberOf(point)),
      },
      accounts: arrayOf(resultData.accounts).map(entry => {
        const record = recordOf(entry)
        if (record === undefined) return null
        const metricsRecord = recordOf(record.metrics)
        const metrics: Record<string, number | null> = {}
        if (metricsRecord !== undefined) {
          // 指标键只认 null/数值：字符串数字不解析，按缺失处理（与 works 侧指标口径对称）。
          for (const [key, value] of Object.entries(metricsRecord)) {
            if (value === null || typeof value === 'number') metrics[key] = numberOf(value)
          }
        }
        return {
          accountId: textOf(record.accountId) ?? '',
          nickname: textOf(record.nickname),
          members: readReportMembers(record.members),
          sessionStatus: textOf(record.sessionStatus),
          fanCount: numberOf(record.fanCount),
          eachAvailable: record.eachAvailable !== false,
          marks: arrayOf(record.marks).map(mark => typeof mark === 'string' ? mark : '').filter(mark => mark !== ''),
          metrics,
        }
      }).filter((row): row is ReportAccountRow => row !== null),
      works: arrayOf(resultData.works).map(entry => {
        const record = recordOf(entry)
        if (record === undefined) return null
        const metricsRecord = recordOf(record.metrics)
        const metrics: Record<string, number | null> = {}
        const extra: Record<string, unknown> = {}
        if (metricsRecord !== undefined) {
          for (const [key, value] of Object.entries(metricsRecord)) {
            if (value === null || typeof value === 'number') {
              metrics[key] = numberOf(value)
            } else {
              extra[key] = value
            }
          }
        }
        for (const [key, value] of Object.entries(record)) {
          if (!RESERVED_WORK_KEYS.has(key)) extra[key] = value
        }
        return {
          workId: textOf(record.workId) ?? '',
          title: textOf(record.title),
          nickname: textOf(record.nickname),
          accountId: textOf(record.accountId),
          isHot: booleanOf(record.isHot),
          metrics,
          extra,
        }
      }).filter((row): row is ReportWork => row !== null),
      worksOmittedCount: numberOf(resultData.worksOmittedCount),
      anomalies: arrayOf(resultData.anomalies).map(entry => {
        const record = recordOf(entry)
        if (record === undefined) return null
        return { type: textOf(record.type) ?? 'business', message: textOf(record.message) }
      }).filter((row): row is { type: string; message: string | null } => row !== null),
    },
    ai: ai === undefined ? null : {
      summary: textOf(ai.summary),
      facts: insightItems(ai.facts, record => ({ title: textOf(record.title), detail: textOf(record.detail), evidence: textOf(record.evidence) })),
      inferences: insightItems(ai.inferences, record => ({ title: textOf(record.title), detail: textOf(record.detail), evidence: textOf(record.evidence), confidence: textOf(record.confidence) })),
      recommendations: insightItems(ai.recommendations, record => ({ title: textOf(record.title), detail: textOf(record.detail), evidence: textOf(record.evidence), priority: textOf(record.priority) })),
      limitations: arrayOf(ai.limitations).map(limit => typeof limit === 'string' ? limit : '').filter(limit => limit !== ''),
    },
  }
}

/** AI 洞察条目投影（detail/evidence 折叠区数据；调用方映射徽章字段）。 */
function insightItems<T>(value: unknown, map: (record: Record<string, unknown>) => T): T[] {
  return arrayOf(value).map(entry => {
    const record = recordOf(entry)
    return record === undefined ? null : map(record)
  }).filter((row): row is T => row !== null)
}
