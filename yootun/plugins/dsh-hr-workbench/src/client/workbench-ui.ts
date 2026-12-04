/**
 * HR 工作台页面 UI 态（hr-comptime-ledger 实施单 §3.4 的 reducer 字段冻结）：
 * 页签、导入三步草稿、页级搜索、台账排序与卡内筛选、使用记录翻页、登记与
 * 撤销弹窗。Host 调用与响应读取在 flows.ts / schema.ts；本模块是纯函数
 * reducer 与查询投影，无 React/DOM 依赖。
 *
 * 查询口径：`search` 同时进入 summary / ledger / usage 请求（summaryQuery /
 * ledgerQuery / usageQuery）；状态与到期区间 chip 只进入 ledger 请求；筛选
 * 变化重置对应分页；切页签保留全部筛选与导入草稿；导入三步互斥（file /
 * preview / committing 单值承载，任一动作只激活其中一步）。
 * @module
 */

/** 页面值固定 2 个（加班导入 / 调休台账）。 */
export type TabValue = 'import' | 'ledger'

/** SegmentedTabs 条目（id/panelId 供 aria 关联）。 */
export interface TabItem { value: TabValue; label: string; id: string; panelId: string }

/**
 * 两个页签条目（顺序冻结：加班导入 / 调休台账）。
 * @param t - 页面翻译函数。
 * @returns the tab items in fixed order.
 */
export function tabItems(t: (key: 'tab.import' | 'tab.ledger') => string): readonly [TabItem, ...TabItem[]] {
  return [
    { value: 'import', label: t('tab.import'), id: 'hr-tab-import', panelId: 'hr-panel-body' },
    { value: 'ledger', label: t('tab.ledger'), id: 'hr-tab-ledger', panelId: 'hr-panel-body' },
  ]
}

/** 台账余额概览排序键（服务端 sortBy 枚举，§2.3）。 */
export type SummarySortBy = 'balance' | 'nearest_expiry'
/** 排序方向（服务端 sortOrder 枚举）。 */
export type SummarySortOrder = 'asc' | 'desc'

/** summary.list 的排序态（缺省与工具缺省一致：balance / desc）。 */
export interface SummarySortState { sortBy: SummarySortBy; sortOrder: SummarySortOrder }

/** 逐笔明细卡内筛选（状态与到期区间 chip；只作用于 ledger 请求）。 */
export interface DetailFilters {
  /** 额度状态 chip；null = 全部。 */
  status: 'active' | 'expiring' | 'expired' | 'used_up' | 'voided' | null
  /** 到期区间下界（YYYY-MM-DD 或 null）。 */
  expiryFrom: string | null
  /** 到期区间上界（YYYY-MM-DD 或 null）。 */
  expiryTo: string | null
  /** 明细分页（筛选变化时重置为 1）。 */
  page: number
}

/** 使用记录卡分页（随 search 变化重置）。 */
export interface UsageFilters { page: number }

/** 导入文件草稿（base64 随 preview 成功失去用途，由 importDone / importReset 清空）。 */
export interface ImportFileInput {
  /** 文件名（供展示与 periodLabel 推导）。 */
  fileName: string
  /** 文件内容 base64（import.preview 的载荷）。 */
  fileBase64: string
  /** 手填提交周期（未手填为 null，由文件名解析）。 */
  periodLabel: string | null
}

/** 预览结果落态（原始 Record；投影读取器在 schema.ts）。 */
export type ImportPreviewView = Readonly<Record<string, unknown>>

/** 页面级轻通知（导入成功等一次性通知；null = 无在途通知）。 */
export interface NoticeState { text: string; tone: 'success' | undefined; seq: number }

/** 导入三步草稿（file → preview → committing 互斥：单值字段天然只激活一步）。 */
export interface ImportUiState {
  /** 已选文件草稿；null = 上传步空置。 */
  file: ImportFileInput | null
  /** 预览结果（previewToken + 计数）；commit 后清空。 */
  preview: ImportPreviewView | null
  /** 确认导入在途（确认按钮 busy）。 */
  committing: boolean
  /** 导入成功通知（seq 防重复渲染）。 */
  notice: NoticeState | null
}

/** 登记弹窗表单（员工由余额概览行带入；hours 以字符串承载输入，提交前校验）。 */
export interface RegisterFormState {
  employeeId: string
  displayName: string
  usageDate: string
  hours: string
  note: string
}

/** 登记弹窗 UI 态（plan = dryRun 返回的逐笔扣减计划落态）。 */
export interface RegisterUiState {
  open: boolean
  form: RegisterFormState
  plan: ImportPreviewView | null
  error: string | null
}

/** 撤销弹窗 UI 态（busy 覆盖「确认撤销」提交中）。 */
export interface RevokeUiState {
  open: boolean
  usageId: string | null
  reason: string
  busy: boolean
  error: string | null
}

/** 页面 UI 态（§3.4 字段冻结）。 */
export interface WorkbenchUiState {
  tab: TabValue
  import: ImportUiState
  search: string
  summarySort: SummarySortState
  detailFilters: DetailFilters
  usageFilters: UsageFilters
  register: RegisterUiState
  revoke: RevokeUiState
}

/** 页面 UI 态动作。 */
export type WorkbenchUiAction =
  | { type: 'selectTab'; value: TabValue }
  | { type: 'importFile'; file: ImportFileInput }
  | { type: 'importPreview'; preview: ImportPreviewView }
  | { type: 'importCommitStart' }
  | { type: 'importCommitFail' }
  | { type: 'importDone' }
  | { type: 'importReset' }
  | { type: 'importNotice'; text: string; tone: 'success' | undefined }
  | { type: 'importNoticeDone' }
  | { type: 'search'; value: string }
  | { type: 'summarySort'; sort: SummarySortState }
  | { type: 'detailFilter'; patch: Partial<Pick<DetailFilters, 'status' | 'expiryFrom' | 'expiryTo'>> }
  | { type: 'detailPage'; page: number }
  | { type: 'usagePage'; page: number }
  | { type: 'registerOpen'; form: RegisterFormState }
  | { type: 'registerForm'; form: RegisterFormState }
  | { type: 'registerPlan'; plan: ImportPreviewView | null }
  | { type: 'registerError'; error: string | null }
  | { type: 'registerClose' }
  | { type: 'revokeOpen'; usageId: string }
  | { type: 'revokeReason'; reason: string }
  | { type: 'revokeBusy'; busy: boolean }
  | { type: 'revokeError'; error: string | null }
  | { type: 'revokeClose' }

/** 页面 UI 态初值（默认落在加班导入页；台账筛选与排序取工具缺省）。 */
export function initialWorkbenchUi(): WorkbenchUiState {
  return {
    tab: 'import',
    import: { file: null, preview: null, committing: false, notice: null },
    search: '',
    summarySort: { sortBy: 'balance', sortOrder: 'desc' },
    detailFilters: { status: null, expiryFrom: null, expiryTo: null, page: 1 },
    usageFilters: { page: 1 },
    register: { open: false, form: { employeeId: '', displayName: '', usageDate: '', hours: '', note: '' }, plan: null, error: null },
    revoke: { open: false, usageId: null, reason: '', busy: false, error: null },
  }
}

/**
 * 页面 UI 态归约。切页签只改 tab（筛选与导入草稿保留）；筛选变化重置对应
 * 分页；导入三步互斥；越界翻页不静默钳制（组件层以 Pager 的合法页发起）。
 * @param state - 前一次状态。
 * @param action - 动作。
 * @returns the next state.
 */
export function workbenchReducer(state: WorkbenchUiState, action: WorkbenchUiAction): WorkbenchUiState {
  switch (action.type) {
    case 'selectTab':
      // 切页签保留筛选与导入草稿：只改 tab。
      return { ...state, tab: action.value }
    case 'importFile':
      // 重新选文件：丢弃既有预览，回到上传步（互斥）。
      return { ...state, import: { file: action.file, preview: null, committing: false, notice: state.import.notice } }
    case 'importPreview':
      // 预览成功：文件草稿保留（供重选），进入预览步。
      return { ...state, import: { ...state.import, preview: action.preview, committing: false } }
    case 'importCommitStart':
      return { ...state, import: { ...state.import, committing: true } }
    case 'importCommitFail':
      // 确认被拒（稳定码 + 服务端说明就地呈现）：解除 busy，预览保留可重试。
      return { ...state, import: { ...state.import, committing: false } }
    case 'importDone':
      // 确认成功：三步草稿全部清空（notice 由 importNotice 单独承载）。
      return { ...state, import: { file: null, preview: null, committing: false, notice: state.import.notice } }
    case 'importReset':
      // 取消导入：回到上传步。
      return { ...state, import: { file: null, preview: null, committing: false, notice: state.import.notice } }
    case 'importNotice': {
      const seq = state.import.notice === null ? 1 : state.import.notice.seq + 1
      return { ...state, import: { ...state.import, notice: { text: action.text, tone: action.tone, seq } } }
    }
    case 'importNoticeDone':
      // Toast 淡出完成后的卸载动作：清空通知落态（下一次通知 seq 从头计）。
      return { ...state, import: { ...state.import, notice: null } }
    case 'search':
      // 页级搜索：同时作用于 summary / ledger / usage，重置两处分页。
      return {
        ...state,
        search: action.value,
        detailFilters: { ...state.detailFilters, page: 1 },
        usageFilters: { ...state.usageFilters, page: 1 },
      }
    case 'summarySort':
      return { ...state, summarySort: action.sort }
    case 'detailFilter':
      // 状态 / 到期 chip 只作用于明细卡：更新筛选并重置明细分页。
      return { ...state, detailFilters: { ...state.detailFilters, ...action.patch, page: 1 } }
    case 'detailPage':
      return { ...state, detailFilters: { ...state.detailFilters, page: action.page } }
    case 'usagePage':
      return { ...state, usageFilters: { page: action.page } }
    case 'registerOpen':
      return { ...state, register: { open: true, form: action.form, plan: null, error: null } }
    case 'registerForm':
      // 新载荷新判定：表单变化使既有 dryRun 计划与旧错误一并失效。
      return { ...state, register: { ...state.register, form: action.form, plan: null, error: null } }
    case 'registerPlan':
      return { ...state, register: { ...state.register, plan: action.plan } }
    case 'registerError':
      return { ...state, register: { ...state.register, error: action.error } }
    case 'registerClose':
      return { ...state, register: { open: false, form: { employeeId: '', displayName: '', usageDate: '', hours: '', note: '' }, plan: null, error: null } }
    case 'revokeOpen':
      return { ...state, revoke: { open: true, usageId: action.usageId, reason: '', busy: false, error: null } }
    case 'revokeReason':
      return { ...state, revoke: { ...state.revoke, reason: action.reason } }
    case 'revokeBusy':
      return { ...state, revoke: { ...state.revoke, busy: action.busy } }
    case 'revokeError':
      return { ...state, revoke: { ...state.revoke, error: action.error } }
    case 'revokeClose':
      return { ...state, revoke: { open: false, usageId: null, reason: '', busy: false, error: null } }
    default: {
      const exhaustive: never = action
      void exhaustive
      return state
    }
  }
}

/** summary.list 请求参数投影：search + 排序（无分页；状态 / 到期不进入）。 */
export function summaryQuery(state: WorkbenchUiState): { search?: string; sortBy: SummarySortBy; sortOrder: SummarySortOrder } {
  const search = state.search.trim()
  return { ...(search !== '' ? { search } : {}), sortBy: state.summarySort.sortBy, sortOrder: state.summarySort.sortOrder }
}

/** ledger.list 请求参数投影：search + 卡内筛选 + 分页（页级搜索一并进入）。 */
export function ledgerQuery(state: WorkbenchUiState): {
  search?: string
  status?: 'active' | 'expiring' | 'expired' | 'used_up' | 'voided'
  expiryFrom?: string
  expiryTo?: string
  page: number
} {
  const search = state.search.trim()
  const filters = state.detailFilters
  return {
    ...(search !== '' ? { search } : {}),
    ...(filters.status !== null ? { status: filters.status } : {}),
    ...(filters.expiryFrom !== null ? { expiryFrom: filters.expiryFrom } : {}),
    ...(filters.expiryTo !== null ? { expiryTo: filters.expiryTo } : {}),
    page: filters.page,
  }
}

/** usage.list 请求参数投影：search + 分页（状态 / 到期不进入）。 */
export function usageQuery(state: WorkbenchUiState): { search?: string; page: number } {
  const search = state.search.trim()
  return { ...(search !== '' ? { search } : {}), page: state.usageFilters.page }
}
