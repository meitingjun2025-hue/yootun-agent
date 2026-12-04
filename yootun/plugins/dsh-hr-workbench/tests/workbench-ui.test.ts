/**
 * 页面 UI 态归约测试（纯函数，hr-comptime-ledger 实施单 §5.1）：页签保留筛选
 * 与导入草稿、导入三步互斥、搜索同时进入 summary / ledger / usage 请求、状态
 * 与到期 chip 只进入 ledger 请求、筛选变化重置对应分页、登记与撤销弹窗状态机。
 * 运行：`node --test tests/workbench-ui.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  initialWorkbenchUi, ledgerQuery, summaryQuery, tabItems, usageQuery, workbenchReducer,
  type ImportFileInput, type RegisterFormState, type WorkbenchUiState,
} from '../src/client/workbench-ui.ts'

/** 固定文件草稿。 */
const FILE: ImportFileInput = { fileName: '加班2026.11.01-2026.11.30.csv', fileBase64: 'aGVsbG8=', periodLabel: null }

/** 固定登记表单。 */
const FORM: RegisterFormState = { employeeId: 'e4', displayName: '周明', usageDate: '2026-12-10', hours: '4', note: '' }

/** 深拷贝初值（各用例独立起点）。 */
function fresh(): WorkbenchUiState {
  return initialWorkbenchUi()
}

// --- 页签 ---

test('tabItems：两页签顺序冻结（加班导入 / 调休台账），id/panelId 供 aria 关联', () => {
  const tabs = tabItems(key => ({ 'tab.import': '加班导入', 'tab.ledger': '调休台账' })[key])
  assert.deepEqual(tabs.map(tab => tab.value), ['import', 'ledger'])
  assert.deepEqual(tabs.map(tab => tab.label), ['加班导入', '调休台账'])
  assert.equal(tabs[0]?.id, 'hr-tab-import')
  assert.equal(tabs[1]?.panelId, 'hr-panel-body')
})

test('初始态：默认落在加班导入页，台账筛选与排序取工具缺省，导入草稿为空', () => {
  const state = fresh()
  assert.equal(state.tab, 'import')
  assert.equal(state.search, '')
  assert.deepEqual(state.summarySort, { sortBy: 'balance', sortOrder: 'desc' })
  assert.deepEqual(state.detailFilters, { status: null, expiryFrom: null, expiryTo: null, page: 1 })
  assert.deepEqual(state.usageFilters, { page: 1 })
  assert.deepEqual(state.import, { file: null, preview: null, committing: false, notice: null })
  assert.equal(state.register.open, false)
  assert.equal(state.revoke.open, false)
})

test('切页签保留筛选、排序与导入草稿（reducer 只改 tab）', () => {
  const state = workbenchReducer(fresh(), { type: 'search', value: '周明' })
  const withDraft = workbenchReducer(workbenchReducer(state, { type: 'importFile', file: FILE }), { type: 'importPreview', preview: { previewToken: 't1' } })
  const filtered = workbenchReducer(withDraft, { type: 'detailFilter', patch: { status: 'expiring' } })
  const switched = workbenchReducer(filtered, { type: 'selectTab', value: 'ledger' })
  assert.equal(switched.tab, 'ledger')
  assert.equal(switched.search, '周明')
  assert.deepEqual(switched.detailFilters, { status: 'expiring', expiryFrom: null, expiryTo: null, page: 1 })
  assert.deepEqual(switched.summarySort, filtered.summarySort)
  assert.ok(switched.import.file !== null, '导入草稿保留')
  assert.ok(switched.import.preview !== null, '预览结果保留')
  const back = workbenchReducer(switched, { type: 'selectTab', value: 'import' })
  assert.equal(back.tab, 'import')
  assert.equal(back.search, '周明', '切回后筛选仍在')
})

// --- 导入三步（互斥） ---

test('导入三步互斥：选文件清预览回上传步；预览落定文件保留；确认在途置 committing', () => {
  let state = workbenchReducer(fresh(), { type: 'importFile', file: FILE })
  assert.ok(state.import.file !== null)
  state = workbenchReducer(state, { type: 'importPreview', preview: { previewToken: 't1', counts: { new: 11 } } })
  assert.ok(state.import.preview !== null, '预览落定')
  assert.ok(state.import.file !== null, '文件草稿保留（供重选）')
  assert.equal(state.import.committing, false)
  // 重新选文件：预览丢弃、committing 复位（同一时刻只激活一步）。
  state = workbenchReducer(state, { type: 'importCommitStart' })
  assert.equal(state.import.committing, true)
  const rechoose = workbenchReducer(state, { type: 'importFile', file: { ...FILE, fileName: '重新选择.csv' } })
  assert.equal(rechoose.import.committing, false)
  assert.equal(rechoose.import.preview, null, '重选丢弃预览')
  assert.equal(rechoose.import.file?.fileName, '重新选择.csv')
})

test('导入完成 / 取消：三步草稿清空回上传步，通知保留', () => {
  let state = workbenchReducer(fresh(), { type: 'importFile', file: FILE })
  state = workbenchReducer(state, { type: 'importPreview', preview: { previewToken: 't1' } })
  state = workbenchReducer(state, { type: 'importCommitStart' })
  state = workbenchReducer(state, { type: 'importNotice', text: '已导入 11 笔', tone: 'success' })
  assert.ok(state.import.notice !== null)
  const done = workbenchReducer(state, { type: 'importDone' })
  assert.deepEqual(done.import, { file: null, preview: null, committing: false, notice: state.import.notice }, '完成清草稿、保留通知')
  // 取消路径同样清空。
  let cancelled = workbenchReducer(fresh(), { type: 'importFile', file: FILE })
  cancelled = workbenchReducer(cancelled, { type: 'importReset' })
  assert.deepEqual(cancelled.import, { file: null, preview: null, committing: false, notice: null })
})

test('导入通知 seq 单调递增', () => {
  let state = workbenchReducer(fresh(), { type: 'importNotice', text: '一', tone: 'success' })
  const first = state.import.notice
  state = workbenchReducer(state, { type: 'importNotice', text: '二', tone: undefined })
  assert.equal(first?.seq, 1)
  assert.deepEqual(state.import.notice, { text: '二', tone: undefined, seq: 2 })
})

test('importNoticeDone：Toast 淡出后清通知落态（seq 回到 1 起计）；importCommitFail：解除确认 busy 且预览保留', () => {
  let state = workbenchReducer(fresh(), { type: 'importNotice', text: '已导入 11 笔', tone: 'success' })
  state = workbenchReducer(state, { type: 'importNoticeDone' })
  assert.equal(state.import.notice, null)
  const reNotice = workbenchReducer(state, { type: 'importNotice', text: '二', tone: 'success' })
  assert.equal(reNotice.import.notice?.seq, 1)
  // 确认失败路径：committing 复位、file 与 preview 草稿原样保留（可重试）。
  let failing = workbenchReducer(fresh(), { type: 'importFile', file: FILE })
  failing = workbenchReducer(failing, { type: 'importPreview', preview: { previewToken: 't1' } })
  failing = workbenchReducer(failing, { type: 'importCommitStart' })
  failing = workbenchReducer(failing, { type: 'importCommitFail' })
  assert.equal(failing.import.committing, false)
  assert.ok(failing.import.file !== null)
  assert.ok(failing.import.preview !== null)
})

// --- 搜索与筛选 ---

test('search 更新：同时进入 summary / ledger / usage 查询，并重置两处分页', () => {
  let state = workbenchReducer(fresh(), { type: 'detailPage', page: 3 })
  state = workbenchReducer(state, { type: 'usagePage', page: 4 })
  state = workbenchReducer(state, { type: 'search', value: '周明' })
  assert.equal(state.search, '周明')
  assert.ok('search' in summaryQuery(state), 'search 进入 summary 请求')
  assert.ok('search' in ledgerQuery(state), 'search 进入 ledger 请求')
  assert.ok('search' in usageQuery(state), 'search 进入 usage 请求')
  assert.equal(ledgerQuery(state).page, 1, '明细分页重置')
  assert.equal(usageQuery(state).page, 1, '使用记录分页重置')
})

test('summaryQuery：只含 search + 排序，状态与到期 chip 不进入', () => {
  let state = workbenchReducer(fresh(), { type: 'summarySort', sort: { sortBy: 'nearest_expiry', sortOrder: 'asc' } })
  state = workbenchReducer(state, { type: 'detailFilter', patch: { status: 'expired', expiryFrom: '2026-12-01', expiryTo: '2026-12-31' } })
  const query = summaryQuery(state)
  assert.deepEqual(query, { sortBy: 'nearest_expiry', sortOrder: 'asc' })
  assert.equal('status' in query, false)
  assert.equal('expiryFrom' in query, false)
  assert.equal('expiryTo' in query, false)
  assert.equal('page' in query, false, 'summary 无分页')
})

test('detailFilter：状态与到期 chip 更新并重置明细分页；ledgerQuery 独占承载它们', () => {
  let state = workbenchReducer(fresh(), { type: 'search', value: '周' })
  state = workbenchReducer(state, { type: 'detailPage', page: 5 })
  state = workbenchReducer(state, { type: 'detailFilter', patch: { status: 'voided', expiryTo: '2026-12-31' } })
  assert.deepEqual(state.detailFilters, { status: 'voided', expiryFrom: null, expiryTo: '2026-12-31', page: 1 })
  const ledger = ledgerQuery(state)
  assert.deepEqual(ledger, { search: '周', status: 'voided', expiryTo: '2026-12-31', page: 1 })
  const usage = usageQuery(state)
  assert.equal('status' in usage, false, '状态 chip 不进入 usage 请求')
  assert.equal('expiryFrom' in usage, false)
  assert.equal('expiryTo' in usage, false)
  const summary = summaryQuery(state)
  assert.equal('status' in summary, false, '状态 chip 不进入 summary 请求')
  assert.equal('expiryFrom' in summary, false)
  assert.equal('expiryTo' in summary, false)
  // 清除 chip：回到 null 后 query 不落 status 键。
  const cleared = workbenchReducer(state, { type: 'detailFilter', patch: { status: null } })
  assert.equal('status' in ledgerQuery(cleared), false)
})

test('detailPage / usagePage：显式翻页不动筛选与另一处分页', () => {
  let state = workbenchReducer(fresh(), { type: 'detailFilter', patch: { status: 'expiring' } })
  state = workbenchReducer(state, { type: 'detailPage', page: 7 })
  assert.equal(state.detailFilters.page, 7)
  assert.equal(state.detailFilters.status, 'expiring', '翻页不清筛选')
  assert.equal(state.usageFilters.page, 1, '明细分页不影响使用记录')
  state = workbenchReducer(state, { type: 'usagePage', page: 9 })
  assert.equal(state.usageFilters.page, 9)
  assert.equal(state.detailFilters.page, 7, '使用记录翻页不重置明细')
})

test('search 空串：查询投影不落 search 键（缺省不落字段口径）', () => {
  const state = workbenchReducer(fresh(), { type: 'search', value: '   ' })
  assert.equal('search' in summaryQuery(state), false)
  assert.equal('search' in ledgerQuery(state), false)
  assert.equal('search' in usageQuery(state), false)
})

// --- 登记弹窗 ---

test('登记弹窗：打开带入表单、表单变化使 plan 失效、关闭清空', () => {
  let state = workbenchReducer(fresh(), { type: 'registerOpen', form: FORM })
  assert.equal(state.register.open, true)
  assert.deepEqual(state.register.form, FORM)
  state = workbenchReducer(state, { type: 'registerPlan', plan: { allocations: [] } })
  assert.ok(state.register.plan !== null)
  state = workbenchReducer(state, { type: 'registerForm', form: { ...FORM, hours: '8' } })
  assert.equal(state.register.plan, null, '表单变化清 plan')
  assert.equal(state.register.form.hours, '8')
  state = workbenchReducer(state, { type: 'registerError', error: 'INSUFFICIENT_BALANCE' })
  assert.equal(state.register.error, 'INSUFFICIENT_BALANCE')
  state = workbenchReducer(state, { type: 'registerForm', form: { ...FORM, hours: '4' } })
  assert.equal(state.register.error, null, '表单变化清旧错误（新载荷新判定）')
  const closed = workbenchReducer(state, { type: 'registerClose' })
  assert.deepEqual(closed.register, { open: false, form: { employeeId: '', displayName: '', usageDate: '', hours: '', note: '' }, plan: null, error: null })
})

// --- 撤销弹窗 ---

test('撤销弹窗：打开带 usageId 且 reason/busy/error 复位、busy 覆盖提交中、关闭清空', () => {
  let state = workbenchReducer(fresh(), { type: 'revokeOpen', usageId: 'u-9' })
  assert.deepEqual(state.revoke, { open: true, usageId: 'u-9', reason: '', busy: false, error: null })
  state = workbenchReducer(state, { type: 'revokeReason', reason: '误登记' })
  state = workbenchReducer(state, { type: 'revokeBusy', busy: true })
  assert.equal(state.revoke.busy, true)
  assert.equal(state.revoke.reason, '误登记')
  state = workbenchReducer(state, { type: 'revokeBusy', busy: false })
  state = workbenchReducer(state, { type: 'revokeError', error: 'USAGE_ALREADY_REVOKED' })
  assert.equal(state.revoke.error, 'USAGE_ALREADY_REVOKED')
  const closed = workbenchReducer(state, { type: 'revokeClose' })
  assert.deepEqual(closed.revoke, { open: false, usageId: null, reason: '', busy: false, error: null })
})
