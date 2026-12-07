/**
 * 加班导入页测试（hr-comptime-ledger 实施单 §5.1；jsdom，整页底盘同
 * workbench-page.test.tsx，hostAction 以 vi.mock 替换）：六计数 KPI、跳过明细
 * 含审批意见与状态标签、上传 .xls 的发前拒绝与 .xlsx 放行、确认 busy 与成功通知、错误
 * detail 展示（词典文案为主 / 服务端说明为辅）、导入记录空态 / 错误态与表格
 * 行、确认失败的就地呈现；三卡描述行、截断提示、行级异常原因文案与未登记
 * 码回退、文件行数与周期识别注记（第八批修订键）、取整行表与确认区取整追加
 * 句（旧版出参缺取整字段时区块不渲染）。载荷按实施单 §2.4 出参
 * 形态构造；hostAction 返回 kit 响应信封，mock 工厂把裸载荷统一包进 `data`。
 * 运行：`pnpm --filter @yootun/dsh-hr-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import type { WorkbenchPageProps } from '../../src/client/WorkbenchPage.tsx'
import { en } from '../../src/client/locales.ts'

const apiMock = vi.hoisted(() => ({ hostAction: vi.fn() }))

vi.mock('../../src/client/api.ts', () => ({
  hostAction: async (action: string, args?: Record<string, unknown>) => ({ status: 'ready', data: await apiMock.hostAction(action, args) }),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

beforeEach(() => {
  apiMock.hostAction.mockReset()
})

const t = (key: keyof typeof en, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

/** locale 座位假件：快照对象只建一次（引用稳定）；en 口径。 */
const localeSnapshot = { active: 'en' }
const locale = {
  subscribe: () => () => undefined,
  getSnapshot: () => localeSnapshot,
}

const props: WorkbenchPageProps = { t, locale }

/** 预览载荷（§2.4 出参形态的 `data` 载荷；数值取实施单 §1.2 脱敏样本口径；可按键覆盖）。 */
const previewPayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  previewToken: 'tok-1',
  format: { encoding: 'utf-8', delimiter: ',', headerRow: 1 },
  periodLabel: '2026-11-01 ~ 2026-11-30',
  overtimeDateRange: { from: '2026-10-06', to: '2026-11-29' },
  counts: { total: 13, new: 11, updated: 0, reversed: 0, skipped: 2, duplicate: 0, anomaly: 0 },
  newHoursTotal: 120.5,
  updatedHoursDelta: 0,
  employees: { toCreate: 8, toRename: 0 },
  ruleHits: { TRANSITION_2026: 11, ROLLING_3M: 0 },
  expiryRules: { transitionCutoff: '2026-11-30', transitionFixedDate: '2026-12-31', rollingMonths: 3, expiringWindowDays: 30 },
  skippedRows: [
    { rowNo: 13, approvalNo: '202611210108', applicantAccount: 'E005', applicantName: '刘洋', overtimeDate: '2026-11-15', hoursRaw: '9.0', statusRaw: '已驳回', opinion: '审批人B信息有误，请修改' },
    { rowNo: 4, approvalNo: '202611020112', applicantAccount: 'E008', applicantName: '阿辰（陈浩）', overtimeDate: '2026-11-01', hoursRaw: '21.5', statusRaw: '已驳回', opinion: '审批人B信息有误，请修改' },
  ],
  anomalyRows: [],
  skippedTruncated: false,
  anomalyTruncated: false,
  warnings: [],
  ...overrides,
})

/** commit 载荷（§2.4 import_commit 出参的 `data` 载荷）。 */
const commitPayload = (): Record<string, unknown> => ({
  batchId: 'batch-1',
  committed: { creditsCreated: 11, creditsUpdated: 0, creditsVoided: 0, employeesCreated: 8, employeesRenamed: 0 },
  conflicts: [],
  idempotentReplay: false,
})

/** 导入记录载荷（空态或单行；`data` 载荷）。 */
const batchesPayload = (items: unknown[] = []): Record<string, unknown> => ({
  items,
  total: items.length,
  page: 1,
  pageSize: 20,
})

/** 单批次行（committedAt 取上海 10:20 对应的 UTC 时刻）。 */
const batchRow = (): Record<string, unknown> => ({
  batchId: 'batch-1',
  fileName: '【审批】加班2026.11.01-2026.11.30.desensitized.csv',
  periodLabel: '2026-11-01 ~ 2026-11-30',
  overtimeDateRange: { from: '2026-10-06', to: '2026-11-29' },
  counts: { total: 13, new: 11, updated: 0, reversed: 0, skipped: 2, duplicate: 0, anomaly: 0 },
  actorId: 'unknown',
  committedAt: '2026-12-04T02:20:00Z',
})

/** mock 三条导入链；preview / commit / batches 可整体覆盖。 */
function mockImportChain(overrides: { preview?: unknown; commit?: unknown; batches?: unknown } = {}): void {
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'import.batches.list') return overrides.batches ?? batchesPayload()
    if (action === 'import.preview') return overrides.preview ?? previewPayload()
    if (action === 'import.commit') return overrides.commit ?? commitPayload()
    throw new Error(`unexpected action ${action}`)
  })
}

/** 触发 Dropzone 的文件选择（jsdom 经 fireEvent.change 赋 files）；等待落定文本。 */
async function pickFile(
  fileName = '加班2026.11.01-2026.11.30.csv',
  settle?: string,
  mimeType = 'text/csv',
): Promise<void> {
  const input = document.querySelector('input[type="file"]')
  if (input === null) throw new Error('file input 未渲染')
  const file = new File(['审批编号,申请人\n'], fileName, { type: mimeType })
  Object.defineProperty(file, 'size', { value: 6891 })
  fireEvent.change(input, { target: { files: [file] } })
  await screen.findByText(settle ?? t('import.step.preview'))
}

/** 六计数 KPI 值断言（标签 → 当页值）。 */
function kpiValue(label: string): string {
  const card = screen.getAllByText(label).find(element => element.closest('section') !== null)
  if (card === undefined) throw new Error(`KPI 卡缺失: ${label}`)
  const section = card.closest('section')
  const value = section?.querySelector('span[class*="value"]')
  return value?.textContent ?? ''
}

describe('加班导入页（单元 6a，实施单 §5.1）', () => {
  it('空态：挂载拉导入记录，无批次呈空态卡；预览前只有上传步与记录卡', async () => {
    mockImportChain({ batches: batchesPayload() })
    render(<WorkbenchPage {...props} />)
    await vi.waitFor(() => expect(apiMock.hostAction).toHaveBeenCalledWith('import.batches.list', { page: 1, pageSize: 20 }))
    expect(await screen.findByText(en['import.batches.empty'])).not.toBeNull()
    expect(screen.getByText(en['import.step.upload'])).not.toBeNull()
    expect(screen.queryByText(en['import.step.preview'])).toBeNull()
    expect(screen.queryByText(en['import.step.commit'])).toBeNull()
  })

  it('上传 .xls 被前端拒绝：词典格式文案就地呈现，且未发起 import.preview', async () => {
    mockImportChain()
    render(<WorkbenchPage {...props} />)
    await screen.findByText(en['import.batches.empty'])
    const input = document.querySelector('input[type="file"]')
    if (input === null) throw new Error('file input 未渲染')
    const file = new File(['fake'], '加班2026.11.xls', { type: 'application/vnd.ms-excel' })
    fireEvent.change(input, { target: { files: [file] } })
    expect(await screen.findByText(en['error.IMPORT_FILE_UNSUPPORTED'])).not.toBeNull()
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'import.preview').length).toBe(0)
  })

  it('上传 .xlsx 放行：import.preview 请求体 fileName 为该文件名，页面出现预览与 XLSX 徽标', async () => {
    mockImportChain()
    render(<WorkbenchPage {...props} />)
    await screen.findByText(en['import.batches.empty'])
    const fileName = '【审批】加班2026.11.01-2026.11.30.xlsx'
    await pickFile(fileName, undefined, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'import.preview').length).toBe(1)
    const previewCall = apiMock.hostAction.mock.calls.find(([action]) => action === 'import.preview')
    expect(previewCall?.[1]?.fileName).toBe(fileName)
    // 预览结果呈现（六计数之一）+ 文件行的扩展名徽标由文件名推导为 XLSX。
    expect(kpiValue(en['import.kpi.new'])).toBe('11')
    expect(screen.getByText('XLSX')).not.toBeNull()
    expect(screen.getByText(fileName)).not.toBeNull()
  })

  it('预览六计数、跳过明细含审批意见与状态标签、元信息行与规则行', async () => {
    mockImportChain()
    render(<WorkbenchPage {...props} />)
    await screen.findByText(en['import.batches.empty'])
    await pickFile()
    // 六计数（§5.1）：新增 11 / 覆盖 0 / 冲销 0 / 跳过 2 / 重复 0 / 异常 0。
    expect(kpiValue(en['import.kpi.new'])).toBe('11')
    expect(kpiValue(en['import.kpi.updated'])).toBe('0')
    expect(kpiValue(en['import.kpi.reversed'])).toBe('0')
    expect(kpiValue(en['import.kpi.skipped'])).toBe('2')
    expect(kpiValue(en['import.kpi.duplicate'])).toBe('0')
    expect(kpiValue(en['import.kpi.anomaly'])).toBe('0')
    // 跳过明细：账号 / 花名 / 审批编号 / 状态标签 / 审批意见（§5.1 含意见）。
    expect(screen.getByText('E005')).not.toBeNull()
    expect(screen.getByText('刘洋')).not.toBeNull()
    expect(screen.getByText('202611210108')).not.toBeNull()
    expect(screen.getAllByText('审批人B信息有误，请修改').length).toBe(2)
    const rejectedTag = screen.getAllByText('已驳回').find(element => element.getAttribute('data-tone') === 'danger')
    expect(rejectedTag).not.toBeNull()
    // 元信息行：提交周期（非空缀识别注记）/ 加班日期范围 / 编码 / 表头行。
    expect(screen.getByText(t('import.drop.meta', {
      period: '2026-11-01 ~ 2026-11-30 (auto-detected from the file name)',
      range: '2026-10-06 ~ 2026-11-29', encoding: 'UTF-8', headerRow: '1',
    }))).not.toBeNull()
    // 文件行数据行数（预览 counts.total）。
    expect(screen.getByText(t('import.drop.rows', { count: 13 }))).not.toBeNull()
    // 规则行：窗口天数与规则 A / B 全文取自预览 expiryRules（不在前端硬编码）；
    // 两段全文渲染在同一 span（「；」连接），按整串断言。
    expect(screen.getByText(t('rule.note', { days: 30 }))).not.toBeNull()
    const ruleLine = `${t('rule.TRANSITION_2026.short')}：${t('rule.TRANSITION_2026.full', { cutoff: '2026-11-30', fixedDate: '2026-12-31' })}；${t('rule.ROLLING_3M.short')}：${t('rule.ROLLING_3M.full', { cutoff: '2026-11-30', months: 3 })}`
    expect(screen.getByText(ruleLine)).not.toBeNull()
    // 确认说明与确认按钮的笔数 = new + updated。
    expect(screen.getByText(t('import.commit.note', { count: 11, rule: 'Rule A', created: 8, renamed: 0 }))).not.toBeNull()
    expect(screen.getByRole('button', { name: t('action.confirmImport', { count: 11 }) })).not.toBeNull()
  })

  it('确认 busy：提交在途按钮禁用；成功发通知并刷新导入记录', async () => {
    let resolveCommit: ((payload: Record<string, unknown>) => void) | undefined
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'import.batches.list') return batchesPayload([batchRow()])
      if (action === 'import.preview') return previewPayload()
      if (action === 'import.commit') return new Promise(resolve => { resolveCommit = resolve })
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage {...props} />)
    // 该用例的导入记录 mock 带一行批次（供刷新断言比对），等它渲染而非空态。
    await screen.findByText('【审批】加班2026.11.01-2026.11.30.desensitized.csv')
    await pickFile()
    const confirmName = t('action.confirmImport', { count: 11 })
    const confirmButton = screen.getByRole('button', { name: confirmName })
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'import.commit').length).toBe(0)
    fireEvent.click(confirmButton)
    // 在途：commit 只带 previewToken（confirm 与幂等键由 Host 补），按钮禁用。
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'import.commit').length).toBe(1)
    const commitCall = apiMock.hostAction.mock.calls.find(([action]) => action === 'import.commit')
    expect(JSON.stringify(commitCall?.[1])).toContain('tok-1')
    expect(screen.getByRole('button', { name: confirmName }).hasAttribute('disabled')).toBe(true)
    if (resolveCommit === undefined) throw new Error('commit promise 未创建')
    resolveCommit(commitPayload())
    // 成功通知（§5.1：已导入 11 笔）与导入记录刷新。
    expect(await screen.findByText(t('notice.imported', { count: 11 }))).not.toBeNull()
    await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'import.batches.list').length).toBeGreaterThanOrEqual(2))
    // 三步草稿清空：确认区随 importDone 卸载。
    await vi.waitFor(() => expect(screen.queryByText(en['import.step.commit'])).toBeNull())
  })

  it('预览错误 detail 展示：词典文案为主、服务端说明单独一行；确认失败就地呈现且不发通知', async () => {
    const { HostActionError } = await import('@yootun/dsh-client-ui-kit')
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'import.batches.list') return batchesPayload()
      if (action === 'import.preview') throw new HostActionError('IMPORT_HEADER_MISSING', '缺少必需列：申请人账号、加班时长')
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage {...props} />)
    await screen.findByText(en['import.batches.empty'])
    await pickFile('加班2026.11.01-2026.11.30.csv', en['error.IMPORT_HEADER_MISSING'])
    // 预览失败：词典文案为主，detail（服务端说明）单独一行可换行。
    expect(screen.getByText('缺少必需列：申请人账号、加班时长')).not.toBeNull()
    expect(screen.queryByText(en['import.step.preview'])).toBeNull()

    // 确认失败：预览成功后 commit 被拒 → 就地稳定码文案、无通知、预览保留可重试。
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'import.batches.list') return batchesPayload()
      if (action === 'import.preview') return previewPayload()
      if (action === 'import.commit') throw new HostActionError('PREVIEW_EXPIRED')
      throw new Error(`unexpected action ${action}`)
    })
    await pickFile('加班2026.11.01-2026.11.30.csv')
    fireEvent.click(screen.getByRole('button', { name: t('action.confirmImport', { count: 11 }) }))
    expect(await screen.findByText(en['error.PREVIEW_EXPIRED'])).not.toBeNull()
    expect(screen.queryByText(t('notice.imported', { count: 11 }))).toBeNull()
    expect(screen.getByText(en['import.step.commit'])).not.toBeNull()
  })

  it('导入记录表：时间 / 文件 / 提交周期 / 范围 / 读取 / 写入 / 跳过 / 异常；操作人列不显示', async () => {
    mockImportChain({ batches: batchesPayload([batchRow()]) })
    render(<WorkbenchPage {...props} />)
    expect(await screen.findByText('【审批】加班2026.11.01-2026.11.30.desensitized.csv')).not.toBeNull()
    // committedAt 2026-12-04T02:20:00Z → 上海时区 12-04 10:20。
    expect(screen.getByText('12-04 10:20')).not.toBeNull()
    expect(screen.getByText('2026-10-06 ~ 2026-11-29')).not.toBeNull()
    // 表头恰为 8 列（fixture 的 actorId 仍返回，但操作人不在界面显示）。
    const table = screen.getAllByRole('table').find(element => element.textContent.includes(en['column.batchRead']))
    expect(table).not.toBeNull()
    const headers = [...table!.querySelectorAll('thead th')].map(cell => cell.textContent ?? '')
    expect(headers).toEqual([
      en['column.batchTime'], en['column.batchFile'], en['column.batchPeriod'], en['column.batchRange'],
      en['column.batchRead'], en['column.batchWritten'], en['column.batchSkipped'], en['import.kpi.anomaly'],
    ])
    expect(headers).not.toContain('Actor')
    expect(headers).not.toContain('操作人')
    // 行内格数与表头一致（8 格）。
    expect(table!.querySelectorAll('tbody tr:first-child td')).toHaveLength(8)
    // 写入列 = new + updated = 11；读取 13；跳过 2；异常 0。
    expect(table?.textContent).toContain('13')
    expect(table?.textContent).toContain('11')
    expect(table?.textContent).toContain('2')
    expect(table?.textContent).toContain('0')
  })

  it('错误态：导入记录加载失败呈 DataState 错误态与重试，重试成功恢复', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'import.batches.list') throw new Error('transport down')
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage {...props} />)
    // kit DataState 错误态通用文案 + Retry（en 口径）。
    expect(await screen.findByText('Failed to load')).not.toBeNull()
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'import.batches.list') return batchesPayload([batchRow()])
      throw new Error(`unexpected action ${action}`)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('【审批】加班2026.11.01-2026.11.30.desensitized.csv')).not.toBeNull()
    expect(screen.queryByText(en['import.batches.empty'])).toBeNull()
  })

  it('三张卡的描述行按词典呈现：上传与导入记录常显、核对随预览', async () => {
    mockImportChain()
    render(<WorkbenchPage {...props} />)
    expect(screen.getByText(en['import.step.upload.desc'])).not.toBeNull()
    expect(screen.getByText(en['import.batches.desc'])).not.toBeNull()
    expect(screen.queryByText(en['import.step.preview.desc'])).toBeNull()
    await screen.findByText(en['import.batches.empty'])
    await pickFile()
    expect(screen.getByText(en['import.step.preview.desc'])).not.toBeNull()
  })

  it('截断提示仅在列表被截断时出现，count 取返回列表长度', async () => {
    mockImportChain()
    render(<WorkbenchPage {...props} />)
    await screen.findByText(en['import.batches.empty'])
    await pickFile()
    // 默认载荷 truncated=false：跳过 2 行、异常 0 行均无截断提示。
    expect(screen.queryByText(t('import.skipped.truncated', { count: 2 }))).toBeNull()
    expect(screen.queryByText(t('import.anomaly.truncated', { count: 0 }))).toBeNull()
    // 重选同文件走截断形态：两处提示各一次，count = 返回列表长度。settle 用
    // 截断提示本身（预览卡标题在上一次预览后已在 DOM，等它会有竞态）。
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'import.batches.list') return batchesPayload()
      if (action === 'import.preview') return previewPayload({ skippedTruncated: true, anomalyTruncated: true })
      throw new Error(`unexpected action ${action}`)
    })
    await pickFile('加班2026.11.01-2026.11.30.csv', t('import.skipped.truncated', { count: 2 }))
    expect(screen.getByText(t('import.skipped.truncated', { count: 2 }))).not.toBeNull()
    expect(screen.getByText(t('import.anomaly.truncated', { count: 0 }))).not.toBeNull()
  })

  it('异常行：登记码呈词典原因文案 + mono 原码；未登记码回退只显示原码；detail 不渲染', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'import.batches.list') return batchesPayload()
      if (action === 'import.preview') {
        return previewPayload({
          anomalyRows: [
            { rowNo: 5, reasonCode: 'HOURS_PRECISION', approvalNo: '202611150105', applicantAccount: 'E003', hoursRaw: '7.3', statusRaw: '已通过', detail: 'hours 7.3 is not a multiple of 0.5' },
            { rowNo: 9, reasonCode: 'BRAND_NEW_CODE', approvalNo: '202611190901', applicantAccount: 'E006', hoursRaw: '3.0', statusRaw: '已通过', detail: 'unregistered diagnostic' },
          ],
        })
      }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage {...props} />)
    await screen.findByText(en['import.batches.empty'])
    await pickFile()
    // 登记码：主文案 = 词典原因文案，原码以 mono 次级并排（各一次）。
    expect(screen.getByText(en['import.anomaly.reason.HOURS_PRECISION'])).not.toBeNull()
    expect(screen.getAllByText('HOURS_PRECISION').length).toBe(1)
    // 未登记码：回退只显示码原文一次，无词典文案可出。
    expect(screen.getAllByText('BRAND_NEW_CODE').length).toBe(1)
    // detail（英文诊断短句）不在页面渲染。
    expect(screen.queryByText('hours 7.3 is not a multiple of 0.5')).toBeNull()
    expect(screen.queryByText('unregistered diagnostic')).toBeNull()
  })

  it('取整行表：逐行显示员工 / 审批编号 / 加班日 / 原值 → 导入值；确认区追加取整说明', async () => {
    mockImportChain({ preview: previewPayload({
      counts: { total: 13, new: 10, updated: 1, reversed: 0, skipped: 2, duplicate: 0, anomaly: 0, rounded: 2 },
      roundedRows: [
        { rowNo: 2, approvalNo: '202611050101', applicantAccount: 'E002', applicantName: '王芳', overtimeDate: '2026-11-08', hoursOriginal: 1.6, hours: 1.5, classification: 'new' },
        { rowNo: 7, approvalNo: '202611180104', applicantAccount: 'E005', applicantName: '刘洋', overtimeDate: '2026-11-19', hoursOriginal: 0.6, hours: 0.5, classification: 'updated' },
      ],
    }) })
    render(<WorkbenchPage {...props} />)
    await screen.findByText(en['import.batches.empty'])
    await pickFile()
    // 区块标题与说明行常驻（仅当有取整行时整块渲染）。
    expect(screen.getByText(en['import.rounded.title'])).not.toBeNull()
    expect(screen.getByText(en['import.rounded.note'])).not.toBeNull()
    // 表头四列，时长列为「原时长 → 导入时长」。
    const table = screen.getAllByRole('table').find(element => element.textContent.includes(en['import.rounded.hours']))
    if (table === undefined) throw new Error('取整行表未渲染')
    const headers = [...table.querySelectorAll('thead th')].map(cell => cell.textContent ?? '')
    expect(headers).toEqual([en['column.employee'], en['column.approvalNo'], en['column.overtimeDate'], en['import.rounded.hours']])
    // 两行：员工（花名 + 账号）、审批编号、加班日、时长格整体为「原值 → 导入值」。
    const rows = table.querySelectorAll('tbody tr')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.textContent).toContain('王芳')
    expect(rows[0]?.textContent).toContain('E002')
    expect(rows[0]?.textContent).toContain('202611050101')
    expect(rows[0]?.textContent).toContain('2026-11-08')
    const cells = rows[0]?.querySelectorAll('td')
    expect(cells).toHaveLength(4)
    expect(cells?.[3]?.textContent).toBe('1.6 → 1.5')
    expect(cells?.[3]?.querySelector('span')).not.toBeNull()
    expect(rows[1]?.textContent).toContain('0.6 → 0.5')
    // 确认说明追加句单独成元素（rounded > 0 时出现）。
    expect(screen.getByText(t('import.commit.rounded', { count: 2 }))).not.toBeNull()
  })

  it('旧版出参无取整字段：不渲染取整区块、确认区无追加句（缺省 rounded = 0 兼容）', async () => {
    mockImportChain()
    render(<WorkbenchPage {...props} />)
    await screen.findByText(en['import.batches.empty'])
    await pickFile()
    expect(screen.queryByText(en['import.rounded.title'])).toBeNull()
    expect(screen.queryByText(en['import.rounded.note'])).toBeNull()
    expect(screen.queryByText(t('import.rounded.truncated', { count: 0 }))).toBeNull()
    expect(screen.queryByText(t('import.commit.rounded', { count: 0 }))).toBeNull()
    // 确认说明仍是主句单独呈现，确认按钮笔数不受取整字段缺失影响。
    expect(screen.getByText(t('import.commit.note', { count: 11, rule: 'Rule A', created: 8, renamed: 0 }))).not.toBeNull()
    expect(screen.getByRole('button', { name: t('action.confirmImport', { count: 11 }) })).not.toBeNull()
  })

  it('取整行截断提示：roundedTruncated 为 true 时显示，count 取返回列表长度', async () => {
    mockImportChain({ preview: previewPayload({
      counts: { total: 13, new: 11, updated: 0, reversed: 0, skipped: 2, duplicate: 0, anomaly: 0, rounded: 9 },
      roundedRows: [
        { rowNo: 2, approvalNo: '202611050101', applicantAccount: 'E002', applicantName: '王芳', overtimeDate: '2026-11-08', hoursOriginal: 1.6, hours: 1.5, classification: 'new' },
      ],
      roundedTruncated: true,
    }) })
    render(<WorkbenchPage {...props} />)
    await screen.findByText(en['import.batches.empty'])
    await pickFile()
    expect(screen.getByText(en['import.rounded.title'])).not.toBeNull()
    expect(screen.getByText(t('import.rounded.truncated', { count: 1 }))).not.toBeNull()
  })
})
