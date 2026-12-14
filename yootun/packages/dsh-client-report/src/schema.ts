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

/** report.list → 行数组 + nextCursor。 */
export function readReportList(payload: Record<string, unknown>): { items: ReportListItem[]; nextCursor: string | null } {
  const data = recordOf(payload.data) ?? {}
  const items = arrayOf(data.items).map(entry => {
    const record = recordOf(entry)
    if (record === undefined) return null
    const reportId = textOf(record.reportId)
    if (reportId === null) return null
    const coverage = recordOf(record.coverageSummary)
    return {
      reportId,
      reportType: textOf(record.reportType) ?? 'daily',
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
