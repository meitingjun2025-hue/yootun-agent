/**
 * 抖音工作台页面级弹层与导出流（自 WorkbenchPage 迁入，行为逐字保持）：
 * 统一作品详情弹层（跨账号显式 accountId；序号守卫）、账号成员弹层（员工目录
 * 序号守卫拉取；保存后账号列表刷新 + 总览筛选校准 + 总览重查）、投流弹层（
 * PROMOTION_ALREADY_EXISTS 自动重拉转更新）、Excel 导出（当前账号全量作品）。
 * 五条数据流 machine 之外的页面级编排；宿主调用经 hostAction，反馈经 deps.notify。
 * @module
 */
import { useCallback, useRef, useState } from 'react'
import { workTrendRows } from '@yootun/dsh-client-ui-kit'
import { hostAction } from './api.ts'
import { attemptId, reasonText, type Translate } from './format.ts'
import { readEmployeeOptions, readWorkDetail, readWorkTrend, type AccountMembers, type AccountRow, type EmployeeOption, type HotWorkRow, type WorkDetailView, type WorkRow } from './schema.ts'
import { calibrateMemberFilters, matchesSaveIntent, type MemberDraft } from './members.ts'
import { downloadBase64, type OverviewFilters } from './OverviewPage.tsx'
import type { PromotionModalData } from './WorkDetailModal.tsx'

/** 弹层/导出流的页面依赖（文案、反馈、账号目录、筛选校准与总览重查由页面承担）。 */
export interface WorkbenchModalDeps {
  /** 页面翻译函数。 */
  t: Translate
  /** 页面 toast。 */
  notify(text: string, tone?: 'success'): void
  /** 账号列表刷新（成员保存成功后 / 冲突重载；返回刷新得到的目录行，失败为 null）。 */
  refreshAccounts(): Promise<AccountRow[] | null>
  /** 账号目录（成员弹层与投流弹层的账号名投影）。 */
  accounts: AccountRow[]
  /** 当前选中账号（导出目标；null = 未选中）。 */
  selectedAccountId: string | null
  /** 账号成员保存成功后让账号总览重查一次（页面 reducer 的 overviewInvalidate）。 */
  invalidateOverview(): void
  /** 校准总览筛选（页面 reducer 的 filtersCalibrate；update 收到保存前的筛选态）。 */
  applyOverviewFilters(update: (previous: OverviewFilters) => OverviewFilters): void
}

/** 成员保存失败（conflict = 版本冲突；unknown = 结果未决，reconciled = 已按原账号核对到当前成员；error = 写未发出的明确拒绝码）。 */
export type MemberSaveFailure = {
  kind: 'conflict'
} | {
  kind: 'unknown'
  reconciled: boolean
} | {
  kind: 'error'
  code: string
}

/**
 * 保存「写未发出」的明确拒绝码：服务端校验/确认门/幂等键与成员域校验的写前
 * 拒绝、连接激活与凭据及工具广播的前置拒绝、Host 路由层拒绝。这些响应能确证
 * 业务写入未受理，按原错误码直接报告；集合外的一切错误码（幂等未知/处理中、
 * host_unreachable、工作台超时/取消/协议/网络/服务端错误、douyin_operation_
 * request_failed、未登记码等）都按「结果未决」先核对，不逐码特判。
 */
const MEMBER_SAVE_REJECTED_CODES: ReadonlySet<string> = new Set([
  'VALIDATION_ERROR',
  'CONFIRMATION_REQUIRED',
  'INVALID_IDEMPOTENCY_KEY',
  'IDEMPOTENCY_KEY_REQUIRED',
  'IDEMPOTENCY_CONFLICT',
  'ACCOUNT_NOT_FOUND',
  'EMPLOYEE_NOT_FOUND',
  'MEMBER_DUPLICATE',
  'MEMBER_LIMIT_EXCEEDED',
  'workbench_not_activated',
  'workbench_credential_unavailable',
  'workbench_unauthorized',
  'workbench_tool_denied',
  'workbench_tool_unavailable',
  'DOUYIN_TOOL_UNAVAILABLE',
  'DOUYIN_ROUTE_UNKNOWN_ACTION',
  'DOUYIN_ROUTE_INVALID_REQUEST',
  'DOUYIN_ROUTE_PAYLOAD_TOO_LARGE',
  'forbidden',
  'unknown_action',
  'method_not_allowed',
])

/** 弹层/导出流的状态与处理器（页面组合层解构使用）。 */
export interface WorkbenchModals {
  detailTarget: { accountId: string; row: WorkRow } | null
  detail: WorkDetailView | null
  detailState: 'loading' | 'ready' | 'error'
  trendRows: { day: string; value: number | null }[]
  openDetail(accountId: string, row: WorkRow): void
  closeDetail(): void
  /** 热门作品行 → 作品行（乐观展示基准），随后打开详情。 */
  openHotWork(accountId: string, work: HotWorkRow): void
  /** 成员弹层打开数据（null = 关闭；冲突重载成功后 members 换入最新投影）。 */
  membersModal: { accountId: string; accountName: string; members: AccountMembers | null } | null
  /** 员工目录（employee.list 白名单投影；打开与重试都重新拉取，不缓存）。 */
  employees: EmployeeOption[]
  /** 目录加载态。 */
  employeesState: 'loading' | 'ready' | 'error'
  /** 打开成员弹层并拉取员工目录（序号守卫）。 */
  openMembers(accountId: string): void
  /** 目录失败重试（弹层仍打开时重新拉取，同序号守卫）。 */
  retryEmployees(): void
  /** 关闭成员弹层（保存中不关闭；在途目录请求失效）。 */
  closeMembers(): void
  /** 成员保存请求在途。 */
  membersSaving: boolean
  /** 保存账号成员；返回失败形态或 null = 成功（弹层已关、列表已刷新、总览已失效）。 */
  saveMembers(input: { draft: MemberDraft; expectedVersion: number }): Promise<MemberSaveFailure | null>
  /** 冲突后重拉账号列表并更新 membersModal.members；失败返回 false。 */
  reloadMembers(): Promise<boolean>
  openPromotion(data: PromotionModalData): void
  promotionModal: (PromotionModalData & { accountName: string; staleRecovered: boolean }) | null
  setPromotionModal(modal: (PromotionModalData & { accountName: string; staleRecovered: boolean }) | null): void
  promotionSaving: boolean
  savePromotion(input: {
    accountId: string
    workId: string
    recordId: number | null
    playCount: number
    costAmount: string
    fansCount: number
    durationHours: string
  }): Promise<string | null>
  exporting: boolean
  exportWorks(): void
}

/**
 * 弹层与导出的页面级状态与副作用。
 * @param deps - 页面依赖。
 * @returns 详情/成员/投流弹层与导出的状态与处理器。
 */
export function useWorkbenchModals(deps: WorkbenchModalDeps): WorkbenchModals {
  const { t, notify, refreshAccounts, accounts, selectedAccountId, invalidateOverview, applyOverviewFilters } = deps
  const [detailTarget, setDetailTarget] = useState<{ accountId: string; row: WorkRow } | null>(null)
  const [detail, setDetail] = useState<WorkDetailView | null>(null)
  const [detailState, setDetailState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [trendRows, setTrendRows] = useState<{ day: string; value: number | null }[]>([])
  const [membersModal, setMembersModalState] = useState<{ accountId: string; accountName: string; members: AccountMembers | null } | null>(null)
  // 弹层最新值的同步 ref：await 之后判断「弹层是否仍指向本次保存/重载的账号」，
  // 不依赖渲染提交时机（函数式 setState 内不得放副作用）。
  const membersModalRef = useRef<{ accountId: string; accountName: string; members: AccountMembers | null } | null>(null)
  const setMembersModal = useCallback((next: { accountId: string; accountName: string; members: AccountMembers | null } | null): void => {
    membersModalRef.current = next
    setMembersModalState(next)
  }, [])
  const [employees, setEmployees] = useState<EmployeeOption[]>([])
  const [employeesState, setEmployeesState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [membersSaving, setMembersSaving] = useState(false)
  const [promotionModal, setPromotionModal] = useState<(PromotionModalData & { accountName: string; staleRecovered: boolean }) | null>(null)
  const [promotionSaving, setPromotionSaving] = useState(false)
  const [exporting, setExporting] = useState(false)
  // 成员保存的在途守卫（同步 ref）：hook 层拒绝并发保存，UI 禁用按钮之外的兜底。
  const membersSavingRef = useRef(false)
  // 渲染期同步最新弹层值（latest-ref）：await 之后的判断不依赖渲染提交。
  membersModalRef.current = membersModal
  const detailSeqRef = useRef(0)
  // 员工目录请求的序号守卫：打开/关闭/重试都加一，迟到的响应一律丢弃。
  const employeesSeqRef = useRef(0)

  // ---- 统一作品详情弹层（跨账号显式 accountId；detailRequestRef 守卫） ----

  const openDetail = useCallback((accountId: string, row: WorkRow): void => {
    const seq = ++detailSeqRef.current
    setDetailTarget({ accountId, row })
    setDetail(null)
    setTrendRows([])
    setDetailState('loading')
    void hostAction('work.get', { accountId, workId: row.work_id }).then(res => {
      if (detailSeqRef.current !== seq) return
      setDetail(readWorkDetail(res))
      setDetailState('ready')
    }).catch(() => {
      if (detailSeqRef.current !== seq) return
      setDetail(null)
      setDetailState('error')
    })
    void hostAction('work.trend', { accountId, workId: row.work_id }).then(res => {
      if (detailSeqRef.current !== seq) return
      setTrendRows(workTrendRows(readWorkTrend(res)))
    }).catch(() => {
      if (detailSeqRef.current !== seq) return
      setTrendRows([])
    })
  }, [])

  const closeDetail = useCallback((): void => {
    detailSeqRef.current += 1
    setDetailTarget(null)
    setDetail(null)
    setTrendRows([])
    setDetailState('loading')
  }, [])

  /** 热门作品行 → 作品行（乐观展示基准）。 */
  const hotWorkToRow = useCallback((work: HotWorkRow): WorkRow => ({
    work_id: work.workId,
    title: work.title,
    url: null,
    cover_url: null,
    duration_s: null,
    publish_time: work.publishTime,
    latest_collected_at: null,
    play_count: work.playCount,
    collect_count: null,
    like_count: null,
    comment_count: null,
    bounce_rate_2s_pct: null,
    completion_rate_5s_pct: null,
    completion_rate_pct: null,
    fans_gain_count: work.fansGainCount,
    avg_watch_duration_s: null,
    avg_view_proportion_pct: null,
    promoted: work.promoted,
    visibility: null,
    data_gap: null,
  }), [])

  const openHotWork = useCallback((accountId: string, work: HotWorkRow): void => {
    openDetail(accountId, hotWorkToRow(work))
  }, [hotWorkToRow, openDetail])

  // ---- 账号成员弹层（目录请求序号守卫；保存后关弹层 → 刷账号列表 → 总览重查） ----

  /** 拉取员工目录（序号守卫：响应返回时序号不匹配则丢弃，不落地）。 */
  const loadEmployees = useCallback((): void => {
    const seq = ++employeesSeqRef.current
    setEmployeesState('loading')
    void hostAction('employee.list', {}).then(res => {
      if (employeesSeqRef.current !== seq) return
      setEmployees(readEmployeeOptions(res))
      setEmployeesState('ready')
    }).catch(() => {
      if (employeesSeqRef.current !== seq) return
      setEmployees([])
      setEmployeesState('error')
    })
  }, [])

  const openMembers = useCallback((accountId: string): void => {
    const row = accounts.find(item => item.accountId === accountId)
    setMembersModal({ accountId, accountName: row?.nickname ?? accountId, members: row?.members ?? null })
    setEmployees([])
    loadEmployees()
  }, [accounts, loadEmployees])

  const retryEmployees = useCallback((): void => {
    if (membersModal === null) return
    loadEmployees()
  }, [loadEmployees, membersModal])

  const closeMembers = useCallback((): void => {
    if (membersSaving) return
    employeesSeqRef.current += 1
    setMembersModal(null)
    setEmployees([])
    setEmployeesState('loading')
  }, [membersSaving])

  const saveMembers = useCallback(async (input: { draft: MemberDraft; expectedVersion: number }): Promise<MemberSaveFailure | null> => {
    if (membersModal === null) return { kind: 'error', code: 'VALIDATION_ERROR' }
    if (membersSavingRef.current) return { kind: 'error', code: 'MEMBER_SAVE_IN_PROGRESS' }
    // 保存开始时的弹层账号（await 前捕获；await 之后读 state 可能已变）。
    const savedAccountId = membersModal.accountId
    const savingDraft = input.draft
    const savingVersion = input.expectedVersion
    membersSavingRef.current = true
    setMembersSaving(true)
    try {
      await hostAction('account.member.set', {
        accountId: savedAccountId,
        expectedVersion: savingVersion,
        directors: savingDraft.directors,
        ...(savingDraft.operator !== null ? { operator: savingDraft.operator } : {}),
        ...(savingDraft.shooter !== null ? { shooter: savingDraft.shooter } : {}),
        ...(savingDraft.editor !== null ? { editor: savingDraft.editor } : {}),
        idempotencyKey: `douyin:account_member_set:${attemptId()}`,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'VALIDATION_ERROR'
      if (message === 'CONCURRENT_MODIFICATION') {
        membersSavingRef.current = false
        setMembersSaving(false)
        return { kind: 'conflict' }
      }
      if (!MEMBER_SAVE_REJECTED_CODES.has(message)) {
        // 结果未决（默认口径，1215 F14 / 总单 §3.6.3）：写已发出但无可信回执。
        // 不换键重发；保存锁保持到核对结束——核对读在途时再次保存被
        // MEMBER_SAVE_IN_PROGRESS 拦下，不发第二次写；核对读失败（null）同样
        // 走 unknown 形态保留核对入口，不盲写。先按原账号读当前成员与版本核对：
        // 匹配则展示最新事实走成功收尾，否则交由人刷新对比决定。
        const rows = await refreshAccounts()
        membersSavingRef.current = false
        setMembersSaving(false)
        const latest = rows?.find(row => row.accountId === savedAccountId)?.members ?? null
        if (matchesSaveIntent(latest, savingDraft, savingVersion)) {
          if (membersModalRef.current?.accountId === savedAccountId) setMembersModal(null)
          notify(t('member.reconciledSaved'), 'success')
          invalidateOverview()
          if (rows !== null) applyOverviewFilters(previous => calibrateMemberFilters(previous, rows))
          return null
        }
        return { kind: 'unknown', reconciled: latest !== null }
      }
      membersSavingRef.current = false
      setMembersSaving(false)
      return { kind: 'error', code: message }
    }
    membersSavingRef.current = false
    setMembersSaving(false)
    // 成功收尾（1214 实施单 §6.7 顺序）：弹层仅在该账号仍打开时关闭（迟到成功
    // 响应不关闭切账号后的新弹层）→ toast → 刷新账号列表（null 跳过校准）→
    // 总览重查 → 以刷新得到的目录行校准筛选。
    if (membersModalRef.current?.accountId === savedAccountId) setMembersModal(null)
    notify(t('member.saved'), 'success')
    const rows = await refreshAccounts()
    invalidateOverview()
    if (rows !== null) applyOverviewFilters(previous => calibrateMemberFilters(previous, rows))
    return null
  }, [applyOverviewFilters, invalidateOverview, membersModal, notify, refreshAccounts, setMembersModal, t])

  const reloadMembers = useCallback(async (): Promise<boolean> => {
    // 发起时捕获目标账号；await 后校验弹层仍指向它——重载在途切账号时旧重载
    // 作废（不提示、不关新弹层、不把前一账号成员换入新弹层）。
    const targetAccountId = membersModalRef.current?.accountId ?? null
    // 以刷新的同步返回值为准：渲染提交时机不定，读 state/ref 会拿到旧目录。
    const rows = await refreshAccounts()
    if (rows === null) return false
    if (membersModalRef.current?.accountId !== targetAccountId) return false
    const current = targetAccountId === null ? undefined : rows.find(row => row.accountId === targetAccountId)
    if (current === undefined) {
      notify(t('member.error.accountNotFound'))
      setMembersModal(null)
      return false
    }
    setMembersModal({ accountId: targetAccountId, accountName: membersModalRef.current?.accountName ?? targetAccountId, members: current.members })
    return true
  }, [notify, refreshAccounts, setMembersModal, t])

  // ---- 投流弹层（PROMOTION_ALREADY_EXISTS 自动重拉转更新） ----

  const openPromotion = useCallback((data: PromotionModalData): void => {
    const owner = accounts.find(row => row.accountId === data.accountId)
    setPromotionModal({ ...data, accountName: owner?.nickname ?? data.accountId, staleRecovered: false })
  }, [accounts])

  const savePromotion = useCallback(async (input: {
    accountId: string
    workId: string
    recordId: number | null
    playCount: number
    costAmount: string
    fansCount: number
    durationHours: string
  }): Promise<string | null> => {
    if (promotionModal === null) return 'PROMOTION_FIELD_REQUIRED'
    setPromotionSaving(true)
    try {
      await hostAction('work.promotion.save', {
        accountId: input.accountId,
        workId: input.workId,
        playCount: input.playCount,
        fansCount: input.fansCount,
        costAmount: input.costAmount,
        durationHours: input.durationHours,
        ...(input.recordId !== null ? { recordId: input.recordId } : {}),
        idempotencyKey: `douyin:work_promotion_save:${attemptId()}`,
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'douyin_operation_request_failed'
      if (reason === 'PROMOTION_ALREADY_EXISTS') {
        // stale-add 自动恢复：重拉详情换入最新记录（挂载 key 变化重挂载预填）。
        let staleDetail: WorkDetailView | undefined
        try {
          staleDetail = readWorkDetail(await hostAction('work.get', { accountId: input.accountId, workId: input.workId }))
        } catch (_staleRecoveryFailed) {
          // stale-add 恢复是可选补偿；失败时保留原冲突错误与用户输入，不伪装恢复成功。
        }
        if (staleDetail !== undefined && staleDetail.promotion !== null) {
          setPromotionModal(previous => previous !== null ? {
            ...previous,
            recordId: staleDetail.promotion?.id ?? null,
            playCount: staleDetail.promotion?.playCount ?? '',
            costAmount: staleDetail.promotion?.costAmount ?? '',
            fansCount: staleDetail.promotion?.fansCount ?? '',
            durationHours: staleDetail.promotion?.durationHours ?? '',
            staleRecovered: true,
          } : previous)
          setPromotionSaving(false)
          return null
        }
      }
      setPromotionSaving(false)
      return reason
    }
    setPromotionSaving(false)
    setPromotionModal(null)
    notify(t('promotion.saved'), 'success')
    if (detailTarget !== null) openDetail(detailTarget.accountId, detailTarget.row)
    return null
  }, [detailTarget, notify, openDetail, promotionModal, t])

  // ---- 导出（当前账号全量作品） ----

  /** 导出 Excel（当前账号全量作品）。 */
  const exportWorks = useCallback((): void => {
    if (selectedAccountId === null) return
    setExporting(true)
    void (async () => {
      try {
        const res = await hostAction('export', { accountId: selectedAccountId })
        downloadBase64(
          typeof res.file_name === 'string' ? res.file_name : 'douyin-export.xlsx',
          typeof res.content_base64 === 'string' ? res.content_base64 : '',
          typeof res.mime_type === 'string' ? res.mime_type : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )
      } catch (error) {
        notify(reasonText(error instanceof Error ? error.message : 'export_failed', t))
      } finally {
        setExporting(false)
      }
    })()
  }, [notify, selectedAccountId, t])

  return {
    detailTarget,
    detail,
    detailState,
    trendRows,
    openDetail,
    closeDetail,
    openHotWork,
    membersModal,
    employees,
    employeesState,
    openMembers,
    retryEmployees,
    closeMembers,
    membersSaving,
    saveMembers,
    reloadMembers,
    openPromotion,
    promotionModal,
    setPromotionModal,
    promotionSaving,
    savePromotion,
    exporting,
    exportWorks,
  }
}
