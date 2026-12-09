/**
 * 页面纯函数状态机：四 tab、列表筛选、client 分页、员工 / 角色 / 删除 / 媒体
 * 详情 / 配额调整弹窗与一次性通知。
 * 列表行内显示的 Key 全文不进入本状态（只存活在 KeyCell）；
 * 编辑弹窗的表单与 full 持有正在编辑的 Key，弹窗关闭即丢弃。弹窗打开态只
 * 属于当前 tab，切 tab 关闭可避免保存成功后的
 * access refresh dispose 当前面板时弹窗悬挂。
 * @module
 */
import type { FlowFailure } from './flows.ts'
import type { BotBindingRow, EmployeeFull, EmployeeRow, MediaTaskDetail, MediaTaskRow, MediaTaskSummaryData, RoleRow } from './schema.ts'

/** 员工表单预填源：列表行无部门路径，全文补上该可选字段。 */
type EmployeeFormSource = EmployeeRow & { departmentPath?: string | null }

/** 页面 tab 值。 */
export type TabValue = 'employees' | 'roles' | 'bots' | 'media'

/** SegmentedTabs 单项（id / panelId 稳定，便于测试与可达性）。 */
export interface TabItem {
  value: TabValue
  label: string
  id: string
  panelId: string
}

/**
 * 四页签项；`panelId` 共用同一内容区域，切换时更新 aria-labelledby。
 * @param t - 只接受 tab 键的翻译函数。
 * @returns the four tab items.
 */
export function tabItems(t: (key: 'tab.employees' | 'tab.roles' | 'tab.bots' | 'tab.media') => string): readonly [TabItem, ...TabItem[]] {
  return [
    { value: 'employees', label: t('tab.employees'), id: 'sysmgmt-tab-employees', panelId: 'sysmgmt-panel-body' },
    { value: 'roles', label: t('tab.roles'), id: 'sysmgmt-tab-roles', panelId: 'sysmgmt-panel-body' },
    { value: 'bots', label: t('tab.bots'), id: 'sysmgmt-tab-bots', panelId: 'sysmgmt-panel-body' },
    { value: 'media', label: t('tab.media'), id: 'sysmgmt-tab-media', panelId: 'sysmgmt-panel-body' },
  ]
}

/** 列表加载四态（idle 表示尚未发起首次加载）。 */
export type LoadState = 'idle' | 'loading' | 'ready' | 'error'

/** 员工弹窗表单（roleId 空串 = 未分配；showKey 仅控制密码框渲染形态）。 */
export interface DialogForm {
  displayName: string
  account: string
  realName: string
  department: string
  departmentPath: string
  roleId: string
  llmKey: string
  clearLlmKey: boolean
  showKey: boolean
}

/** 新增员工空表单。 */
export const emptyForm: DialogForm = {
  displayName: '', account: '', realName: '', department: '', departmentPath: '', roleId: '', llmKey: '', clearLlmKey: false, showKey: false,
}

/** 角色弹窗表单。 */
export interface RoleForm {
  name: string
  code: string
  workbenches: string[]
  description: string
}

/** 新增角色空表单。 */
export const emptyRoleForm: RoleForm = { name: '', code: '', workbenches: [], description: '' }

/** 员工弹窗状态（full 只承载服务端详情与乐观版本，不承载 Key 展示状态）。 */
export interface EmployeeDialogState {
  open: boolean
  mode: 'create' | 'edit'
  /** 打开编辑弹窗时固化的目标员工；全文拉取、更新与幂等键都只用它。 */
  employeeId: string | null
  form: DialogForm
  full: EmployeeFull | null
  fullState: LoadState
  saving: boolean
  error: FlowFailure | null
}

/** 角色弹窗状态。 */
export interface RoleDialogState {
  open: boolean
  mode: 'create' | 'edit'
  /** 打开编辑弹窗时固化的目标角色；列表刷新不改变它。 */
  roleId: string | null
  /** 打开编辑弹窗时固化的乐观版本；提交只能使用该版本。 */
  expectedVersion: number | null
  form: RoleForm
  saving: boolean
  error: FlowFailure | null
}

/** 删除角色弹窗状态。 */
export interface DeleteRoleDialogState {
  role: RoleRow
  saving: boolean
  error: FlowFailure | null
}

/** 配额调整方向（分段控件值）。 */
export type QuotaAdjustmentMode = 'increase' | 'decrease'

/** 配额调整表单：amount 保留输入草稿，提交前归一为正整数。 */
export interface QuotaAdjustmentForm {
  mode: QuotaAdjustmentMode
  amount: string
}

/** 空配额表单：默认增加 1 次，避免提交空数量。 */
export const emptyQuotaForm: QuotaAdjustmentForm = { mode: 'increase', amount: '1' }

/** 配额调整弹窗状态：row 打开时固化；成功后由外层刷新绑定与媒体任务列表。 */
export interface QuotaDialogState {
  row: BotBindingRow
  form: QuotaAdjustmentForm
  saving: boolean
  error: FlowFailure | null
}

/** 媒体详情弹窗状态：行 id 打开时已固化，详情请求不再做空 id 判断。 */
export interface MediaDetailDialogState {
  row: MediaTaskRow & { id: string }
  detail: MediaTaskDetail | null
  state: LoadState
  error: FlowFailure | null
  /** 同一行重试也会递增；effect 用它区分“打开行”与“行内 Retry”。 */
  attempt: number
}

/** 一次性通知状态（Toast 淡出后按 seq 清空）。 */
export type NoticeKind = 'employee.saved' | 'role.saved' | 'role.deleted' | 'quota.saved'

export interface NoticeState {
  kind: NoticeKind
  tone: 'success' | 'error'
  seq: number
}

/** 整页 reducer 状态。 */
export interface WorkbenchUiState {
  tab: TabValue
  employees: EmployeeRow[]
  employeesState: LoadState
  employeesError: FlowFailure | null
  syncedAt: string | null
  roles: RoleRow[]
  rolesState: LoadState
  rolesError: FlowFailure | null
  employeeSearch: string
  employeeRoleFilter: string
  employeePage: number
  rolesSearch: string
  bots: BotBindingRow[]
  botsState: LoadState
  botsError: FlowFailure | null
  botsSearch: string
  media: MediaTaskRow[]
  mediaState: LoadState
  mediaError: FlowFailure | null
  mediaKind: string
  mediaStatus: string
  mediaCreatedBy: string
  mediaPage: number
  mediaTotal: number
  mediaSummary: MediaTaskSummaryData | null
  mediaSummaryState: LoadState
  mediaSummaryError: FlowFailure | null
  mediaDetail: MediaDetailDialogState | null
  employeeDialog: EmployeeDialogState | null
  roleDialog: RoleDialogState | null
  deleteDialog: DeleteRoleDialogState | null
  quotaDialog: QuotaDialogState | null
  notice: NoticeState | null
}

/** 初始状态：页面挂载后由 EmployeesLoader 发起首次三列表加载。 */
export function initialWorkbenchUi(): WorkbenchUiState {
  return {
    tab: 'employees',
    employees: [],
    employeesState: 'idle',
    employeesError: null,
    syncedAt: null,
    roles: [],
    rolesState: 'idle',
    rolesError: null,
    employeeSearch: '',
    employeeRoleFilter: '',
    employeePage: 1,
    rolesSearch: '',
    bots: [],
    botsState: 'idle',
    botsError: null,
    botsSearch: '',
    media: [],
    mediaState: 'idle',
    mediaError: null,
    mediaKind: '',
    mediaStatus: '',
    mediaCreatedBy: '',
    mediaPage: 1,
    mediaTotal: 0,
    mediaSummary: null,
    mediaSummaryState: 'idle',
    mediaSummaryError: null,
    mediaDetail: null,
    employeeDialog: null,
    roleDialog: null,
    deleteDialog: null,
    quotaDialog: null,
    notice: null,
  }
}

/** 员工编辑弹窗展示字段预填（Key / 部门路径等全文字段在 reloaded 后回填）。 */
function employeeFormOf(source: EmployeeFormSource): DialogForm {
  return {
    displayName: source.displayName ?? '',
    account: source.account ?? '',
    realName: source.realName ?? '',
    department: source.department ?? '',
    departmentPath: source.departmentPath ?? '',
    roleId: source.roleId ?? '',
    llmKey: '',
    clearLlmKey: false,
    showKey: false,
  }
}

/** 角色编辑表单预填；新增表单由调用方传 emptyRoleForm。 */
function roleFormOf(row: RoleRow): RoleForm {
  return {
    name: row.name ?? '',
    code: row.code ?? '',
    workbenches: [...row.workbenches],
    description: row.description ?? '',
  }
}

/** 保存成功后的员工列表更新：按 employeeId 替换，找不到则头插。 */
function upsertEmployee(rows: EmployeeRow[], row: EmployeeRow): EmployeeRow[] {
  const index = rows.findIndex(item => item.employeeId !== null && item.employeeId === row.employeeId)
  if (index < 0) return [row, ...rows]
  return rows.map((item, itemIndex) => itemIndex === index ? row : item)
}

/** 删除成功后的角色列表更新。 */
function removeRole(rows: RoleRow[], roleId: string): RoleRow[] {
  return rows.filter(item => item.roleId !== roleId)
}

/** 所有 reducer action 的封闭联合。 */
export type WorkbenchUiAction =
  | { type: 'tab.switch'; tab: TabValue }
  | { type: 'employees.load' }
  | { type: 'employees.loaded'; rows: EmployeeRow[]; at: string }
  | { type: 'employees.failed'; failure: FlowFailure }
  | { type: 'employees.search'; value: string }
  | { type: 'employees.roleFilter'; roleId: string }
  | { type: 'employees.page'; page: number }
  | { type: 'roles.load' }
  | { type: 'roles.loaded'; rows: RoleRow[] }
  | { type: 'roles.failed'; failure: FlowFailure }
  | { type: 'roles.search'; value: string }
  | { type: 'bots.load' }
  | { type: 'bots.loaded'; rows: BotBindingRow[] }
  | { type: 'bots.failed'; failure: FlowFailure }
  | { type: 'bots.search'; value: string }
  | { type: 'media.load' }
  | { type: 'media.loaded'; rows: MediaTaskRow[]; total: number }
  | { type: 'media.failed'; failure: FlowFailure }
  | { type: 'media.filter'; patch: Partial<{ kind: string; status: string; createdBy: string }> }
  | { type: 'media.page'; page: number }
  | { type: 'media.summaryLoaded'; summary: MediaTaskSummaryData }
  | { type: 'media.summaryFailed'; failure: FlowFailure }
  | { type: 'mediaDetail.open'; row: MediaTaskRow }
  | { type: 'mediaDetail.loaded'; detail: MediaTaskDetail }
  | { type: 'mediaDetail.failed'; failure: FlowFailure }
  | { type: 'mediaDetail.close' }
  | { type: 'employeeDialog.open'; mode: 'create' | 'edit'; row?: EmployeeRow; roles: RoleRow[] }
  | { type: 'employeeDialog.fullFailed'; failure: FlowFailure }
  | { type: 'employeeDialog.fullLoading' }
  | { type: 'employeeDialog.reloaded'; full: EmployeeFull }
  | { type: 'employeeDialog.field'; key: keyof DialogForm; value: string | boolean }
  | { type: 'employeeDialog.saving' }
  | { type: 'employeeDialog.saved'; row: EmployeeRow }
  | { type: 'employeeDialog.failed'; failure: FlowFailure }
  | { type: 'employeeDialog.close' }
  | { type: 'roleDialog.open'; mode: 'create' | 'edit'; row?: RoleRow }
  | { type: 'roleDialog.field'; key: keyof RoleForm; value: string | string[] }
  | { type: 'roleDialog.saving' }
  | { type: 'roleDialog.saved'; row: RoleRow }
  | { type: 'roleDialog.failed'; failure: FlowFailure }
  | { type: 'roleDialog.close' }
  | { type: 'deleteDialog.open'; role: RoleRow }
  | { type: 'deleteDialog.saving' }
  | { type: 'deleteDialog.deleted'; roleId: string }
  | { type: 'deleteDialog.failed'; failure: FlowFailure }
  | { type: 'deleteDialog.close' }
  | { type: 'quotaDialog.open'; row: BotBindingRow }
  | { type: 'quotaDialog.field'; patch: Partial<QuotaAdjustmentForm> }
  | { type: 'quotaDialog.saving' }
  | { type: 'quotaDialog.saved' }
  | { type: 'quotaDialog.failed'; failure: FlowFailure }
  | { type: 'quotaDialog.close' }
  | { type: 'notice.clear'; seq: number }

/**
 * 页面状态归约：所有 action 都是纯替换；筛选变化回第 1 页；媒体失败保留旧
 * rows；摘要失败只影响统计；保存成功只更新
 * 对应行并置一次性成功通知。失败保留既有列表与弹窗数据。
 * @param state - current page state.
 * @param action - a reducer action.
 * @returns the next page state.
 */
export function workbenchReducer(state: WorkbenchUiState, action: WorkbenchUiAction): WorkbenchUiState {
  switch (action.type) {
    case 'tab.switch': {
      if (action.tab === state.tab) return state
      return {
        ...state,
        tab: action.tab,
        employeeDialog: null,
        roleDialog: null,
        deleteDialog: null,
        quotaDialog: null,
        mediaDetail: null,
      }
    }
    case 'employees.load':
      return { ...state, employeesState: 'loading', employeesError: null }
    case 'employees.loaded':
      return { ...state, employees: action.rows, employeesState: 'ready', employeesError: null, syncedAt: action.at }
    case 'employees.failed':
      return { ...state, employeesState: 'error', employeesError: action.failure }
    case 'employees.search':
      return { ...state, employeeSearch: action.value, employeePage: 1 }
    case 'employees.roleFilter':
      return { ...state, employeeRoleFilter: action.roleId, employeePage: 1 }
    case 'employees.page':
      return { ...state, employeePage: action.page }
    case 'roles.load':
      return { ...state, rolesState: 'loading', rolesError: null }
    case 'roles.loaded':
      return { ...state, roles: action.rows, rolesState: 'ready', rolesError: null }
    case 'roles.failed':
      return { ...state, rolesState: 'error', rolesError: action.failure }
    case 'roles.search':
      return { ...state, rolesSearch: action.value }
    case 'bots.load':
      return { ...state, botsState: 'loading', botsError: null }
    case 'bots.loaded':
      return { ...state, bots: action.rows, botsState: 'ready', botsError: null }
    case 'bots.failed':
      return { ...state, botsState: 'error', botsError: action.failure }
    case 'bots.search':
      return { ...state, botsSearch: action.value }
    case 'media.load':
      return { ...state, mediaState: 'loading', mediaError: null }
    case 'media.loaded':
      return { ...state, media: action.rows, mediaTotal: action.total, mediaState: 'ready', mediaError: null }
    case 'media.failed':
      return { ...state, mediaState: 'error', mediaError: action.failure }
    case 'media.filter':
      return {
        ...state,
        mediaKind: action.patch.kind ?? state.mediaKind,
        mediaStatus: action.patch.status ?? state.mediaStatus,
        mediaCreatedBy: action.patch.createdBy ?? state.mediaCreatedBy,
        mediaPage: 1,
        mediaState: 'idle',
        mediaSummaryState: 'idle',
        mediaSummaryError: null,
      }
    case 'media.page':
      return { ...state, mediaPage: action.page, mediaState: 'idle' }
    case 'media.summaryLoaded':
      return { ...state, mediaSummary: action.summary, mediaSummaryState: 'ready', mediaSummaryError: null }
    case 'media.summaryFailed':
      return { ...state, mediaSummaryState: 'error', mediaSummaryError: action.failure }
    case 'mediaDetail.open': {
      const { id, ...row } = action.row
      if (id === null) return state
      const attempt = state.mediaDetail !== null && state.mediaDetail.row.id === id
        ? state.mediaDetail.attempt + 1
        : 1
      return {
        ...state,
        mediaDetail: { row: { ...row, id }, detail: null, state: 'loading', error: null, attempt },
      }
    }
    case 'mediaDetail.loaded':
      return state.mediaDetail === null ? state : {
        ...state,
        mediaDetail: { ...state.mediaDetail, detail: action.detail, state: 'ready', error: null },
      }
    case 'mediaDetail.failed':
      return state.mediaDetail === null ? state : {
        ...state,
        mediaDetail: { ...state.mediaDetail, state: 'error', error: action.failure },
      }
    case 'mediaDetail.close':
      return { ...state, mediaDetail: null }
    case 'employeeDialog.open': {
      const row = action.row
      return {
        ...state,
        employeeDialog: {
          open: true,
          mode: action.mode,
          employeeId: action.mode === 'edit' ? row?.employeeId ?? null : null,
          form: action.mode === 'edit' && row !== undefined ? employeeFormOf(row) : { ...emptyForm },
          full: null,
          fullState: action.mode === 'edit' ? 'loading' : 'ready',
          saving: false,
          error: null,
        },
      }
    }
    case 'employeeDialog.fullFailed':
      return state.employeeDialog === null ? state : {
        ...state,
        employeeDialog: { ...state.employeeDialog, fullState: 'error', error: action.failure },
      }
    case 'employeeDialog.fullLoading':
      return state.employeeDialog === null ? state : {
        ...state,
        employeeDialog: { ...state.employeeDialog, fullState: 'loading', error: null },
      }
    case 'employeeDialog.reloaded': {
      if (state.employeeDialog === null) return state
      const form = employeeFormOf(action.full)
      form.llmKey = action.full.llmKey ?? ''
      return {
        ...state,
        employeeDialog: {
          ...state.employeeDialog,
          full: action.full,
          fullState: 'ready',
          form,
          error: null,
        },
      }
    }
    case 'employeeDialog.field': {
      if (state.employeeDialog === null) return state
      const form = { ...state.employeeDialog.form, [action.key]: action.value }
      if (action.key === 'clearLlmKey' && action.value === true) {
        form.llmKey = ''
        form.showKey = false
      }
      return { ...state, employeeDialog: { ...state.employeeDialog, form } }
    }
    case 'employeeDialog.saving':
      return state.employeeDialog === null ? state : { ...state, employeeDialog: { ...state.employeeDialog, saving: true, error: null } }
    case 'employeeDialog.saved':
      return {
        ...state,
        employees: upsertEmployee(state.employees, action.row),
        syncedAt: new Date().toISOString(),
        employeeDialog: null,
        notice: { kind: 'employee.saved', tone: 'success', seq: (state.notice?.seq ?? 0) + 1 },
      }
    case 'employeeDialog.failed':
      return state.employeeDialog === null ? state : { ...state, employeeDialog: { ...state.employeeDialog, saving: false, error: action.failure } }
    case 'employeeDialog.close':
      return { ...state, employeeDialog: null }
    case 'roleDialog.open': {
      const row = action.row
      return {
        ...state,
        roleDialog: {
          open: true,
          mode: action.mode,
          roleId: action.mode === 'edit' ? row?.roleId ?? null : null,
          expectedVersion: action.mode === 'edit' ? row?.version ?? null : null,
          form: action.mode === 'edit' && row !== undefined ? roleFormOf(row) : { ...emptyRoleForm },
          saving: false,
          error: null,
        },
      }
    }
    case 'roleDialog.field': {
      if (state.roleDialog === null) return state
      const form = { ...state.roleDialog.form, [action.key]: action.value }
      return { ...state, roleDialog: { ...state.roleDialog, form } }
    }
    case 'roleDialog.saving':
      return state.roleDialog === null ? state : { ...state, roleDialog: { ...state.roleDialog, saving: true, error: null } }
    case 'roleDialog.saved': {
      const index = state.roles.findIndex(item => item.roleId !== null && item.roleId === action.row.roleId)
      return {
        ...state,
        roles: index < 0 ? [...state.roles, action.row] : state.roles.map((item, itemIndex) => itemIndex === index ? action.row : item),
        roleDialog: null,
        notice: { kind: 'role.saved', tone: 'success', seq: (state.notice?.seq ?? 0) + 1 },
      }
    }
    case 'roleDialog.failed':
      return state.roleDialog === null ? state : { ...state, roleDialog: { ...state.roleDialog, saving: false, error: action.failure } }
    case 'roleDialog.close':
      return { ...state, roleDialog: null }
    case 'deleteDialog.open':
      return { ...state, deleteDialog: { role: action.role, saving: false, error: null } }
    case 'deleteDialog.saving':
      return state.deleteDialog === null ? state : { ...state, deleteDialog: { ...state.deleteDialog, saving: true, error: null } }
    case 'deleteDialog.deleted':
      return {
        ...state,
        roles: removeRole(state.roles, action.roleId),
        deleteDialog: null,
        notice: { kind: 'role.deleted', tone: 'success', seq: (state.notice?.seq ?? 0) + 1 },
      }
    case 'deleteDialog.failed':
      return state.deleteDialog === null ? state : { ...state, deleteDialog: { ...state.deleteDialog, saving: false, error: action.failure } }
    case 'deleteDialog.close':
      return { ...state, deleteDialog: null }
    case 'quotaDialog.open':
      return { ...state, quotaDialog: { row: action.row, form: { ...emptyQuotaForm }, saving: false, error: null } }
    case 'quotaDialog.field':
      return state.quotaDialog === null ? state : {
        ...state,
        quotaDialog: { ...state.quotaDialog, form: { ...state.quotaDialog.form, ...action.patch } },
      }
    case 'quotaDialog.saving':
      return state.quotaDialog === null ? state : { ...state, quotaDialog: { ...state.quotaDialog, saving: true, error: null } }
    case 'quotaDialog.saved':
      return state.quotaDialog === null ? state : {
        ...state,
        quotaDialog: null,
        notice: { kind: 'quota.saved', tone: 'success', seq: (state.notice?.seq ?? 0) + 1 },
      }
    case 'quotaDialog.failed':
      return state.quotaDialog === null ? state : { ...state, quotaDialog: { ...state.quotaDialog, saving: false, error: action.failure } }
    case 'quotaDialog.close':
      return { ...state, quotaDialog: null }
    case 'notice.clear':
      return state.notice?.seq === action.seq ? { ...state, notice: null } : state
    default:
      return state
  }
}
