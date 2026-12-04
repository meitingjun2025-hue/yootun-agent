/**
 * 登记调休使用弹窗（hr-comptime-ledger 实施单 §1.5 / §2.10）：官方 Modal
 * 380px + 员工选择（`employee.list`）+ 使用日期 / 时长 / 备注 + AllocationPlan
 * （`usage.register{dryRun:true}` 的逐笔扣减计划）。三态：precision（前端校验
 * 0.5 的整数倍且 (0, 1000]）、insufficient（服务端 INSUFFICIENT_BALANCE，可用
 * 时长取 `HostActionError.detail`）、ready（计划呈现、确认可点）；precision 与
 * insufficient 时确认禁用。幂等键（§2.2）：`dryRun` 不带键；正式提交由
 * {@linkcode createAttemptLedger} 持有——同一载荷失败重试复用同一个键，载荷
 * 变化、成功或关闭后丢弃。成功经 {@linkcode RegisterDialogProps.onCommitted}
 * 上抛（通知与三类数据刷新由页面编排）后关闭弹窗。
 * @module
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { FilterMenu, DataState } from '@yootun/dsh-client-ui-kit'
import { AllocationPlan } from './AllocationPlan.tsx'
import { createAttemptLedger, usageRegisterKey } from './idempotency.ts'
import { listEmployees, registerUsage, registerUsageDryRun, failureOf, type FlowFailure } from './flows.ts'
import { availableHoursFromDetail, hoursText, isUsageDate, registerHoursOf, todayText, errorText, detailText } from './format.ts'
import type { Translate } from './locales.ts'
import { readRegisterResult, type EmployeeRow, type LedgerRow, type RegisterResultData } from './schema.ts'
import type { RegisterFormState, RegisterUiState, WorkbenchUiAction } from './workbench-ui.ts'
import css from './workbench.module.css'

export interface RegisterDialogProps {
  t: Translate
  /** locale 语言标签（小时数格式化）。 */
  localeTag: string
  /** reducer 的登记弹窗落态（form / plan / error）。 */
  state: RegisterUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** 逐笔明细行（未触及额度从同员工可用行推导）。 */
  ledgerRows: readonly LedgerRow[]
  /** 登记成功（含幂等收据重放）回调：页面发通知并刷新三类数据。 */
  onCommitted: (result: RegisterResultData, hours: number) => void
}

/**
 * Render the register-usage dialog.
 * @param props.t - page translate function.
 * @param props.localeTag - display locale tag.
 * @param props.state - register slice of the page UI state.
 * @param props.dispatch - page UI reducer dispatch.
 * @param props.ledgerRows - ledger rows for untouched-credit derivation.
 * @param props.onCommitted - success callback with the result and hours.
 * @returns the dialog, or null when closed.
 */
export function RegisterDialog(props: RegisterDialogProps): ReactNode {
  const { t, localeTag, state, dispatch, ledgerRows, onCommitted } = props
  const form = state.form

  // 员工目录：弹窗挂载拉一次（条件渲染保证 open 恒真；卸载失效在途请求）。
  const [employees, setEmployees] = useState<EmployeeRow[]>([])
  const [employeesState, setEmployeesState] = useState<'loading' | 'ready' | 'error'>('loading')
  const employeesSeq = useRef(0)
  const loadEmployees = (): void => {
    const seq = ++employeesSeq.current
    setEmployeesState('loading')
    void listEmployees(null).then(rows => {
      if (employeesSeq.current !== seq) return
      setEmployees(rows)
      setEmployeesState('ready')
    }).catch(() => {
      if (employeesSeq.current !== seq) return
      setEmployeesState('error')
    })
  }
  useEffect(() => {
    loadEmployees()
    return () => { employeesSeq.current += 1 }
  }, [])

  // dryRun 编排：输入合法即预演（seq 守卫慢返回不覆盖新载荷）；服务端拒绝
  // 落 reducer error，成功清 error 落 plan——错误只属于被拒的那次载荷。
  const [dryRunBusy, setDryRunBusy] = useState(false)
  const [failure, setFailure] = useState<FlowFailure | null>(null)
  const dryRunSeq = useRef(0)
  const [confirming, setConfirming] = useState(false)

  const hoursValue = registerHoursOf(form.hours)
  const dateOk = isUsageDate(form.usageDate)
  const employeeOk = form.employeeId !== ''
  const precisionBad = form.hours.trim() !== '' && hoursValue === null

  const inputOf = (): { employeeId: string; usageDate: string; hours: number; note: string | null } | null => {
    if (!employeeOk || !dateOk || hoursValue === null) return null
    return { employeeId: form.employeeId, usageDate: form.usageDate, hours: hoursValue, note: form.note.trim() === '' ? null : form.note.trim() }
  }

  useEffect(() => {
    const input = inputOf()
    if (input === null) return
    const seq = ++dryRunSeq.current
    setDryRunBusy(true)
    void (async () => {
      try {
        const plan = await registerUsageDryRun(input)
        if (dryRunSeq.current !== seq) return
        setFailure(null)
        dispatch({ type: 'registerError', error: null })
        dispatch({ type: 'registerPlan', plan })
      } catch (error) {
        if (dryRunSeq.current !== seq) return
        const next = failureOf(error)
        setFailure(next)
        dispatch({ type: 'registerError', error: next.code })
      } finally {
        if (dryRunSeq.current === seq) setDryRunBusy(false)
      }
    })()
    // 触发以载荷原始值为依赖（form 对象引用每次 dispatch 都换，不可直接依赖）。
  }, [form.employeeId, form.usageDate, form.hours, form.note])

  // 幂等键台账：载荷未变重试复用同键；载荷变化、成功、关闭后换新 / 丢弃。
  const attemptLedger = useRef(createAttemptLedger())

  const planData = state.plan === null ? null : readRegisterResult(state.plan)

  const selected = employees.find(employee => employee.employeeId === form.employeeId) ?? null

  const untouched = useMemo(() => {
    if (planData === null) return []
    const allocated = new Set(planData.allocations.map(row => row.creditId))
    return ledgerRows.filter(row =>
      row.employee.employeeId === form.employeeId
      && row.status !== 'voided'
      && (row.hoursRemaining ?? 0) > 0
      && row.expiryDate !== null && form.usageDate !== '' && row.expiryDate >= form.usageDate
      && !allocated.has(row.creditId))
  }, [planData, ledgerRows, form.employeeId, form.usageDate])

  const close = (): void => {
    attemptLedger.current.drop()
    dryRunSeq.current += 1
    dispatch({ type: 'registerClose' })
  }

  const handleConfirm = (): void => {
    const input = inputOf()
    // 余额不足是业务拒绝（载荷必须改）；其余失败允许同一载荷重试（§2.2）。
    if (input === null || planData === null || confirming || state.error === 'INSUFFICIENT_BALANCE') return
    // 一次用户提交一个键：载荷未变的重试复用同一 attempt（§2.2）。
    const payloadKey = JSON.stringify([input.employeeId, input.usageDate, input.hours, input.note])
    const key = attemptLedger.current.keyFor(payloadKey, attempt => usageRegisterKey(input.employeeId, attempt))
    setConfirming(true)
    dispatch({ type: 'registerError', error: null })
    void (async () => {
      try {
        const result = await registerUsage(input, key)
        attemptLedger.current.drop()
        onCommitted(result, input.hours)
        dispatch({ type: 'registerClose' })
      } catch (error) {
        const next = failureOf(error)
        setFailure(next)
        dispatch({ type: 'registerError', error: next.code })
      } finally {
        setConfirming(false)
      }
    })()
  }

  // ready（确认可点）：计划在途、无精度问题，且最近一次失败不是余额不足——
  // 业务拒绝（余额不足）必须改载荷；其余失败（网络 / 幂等冲突 / 并发等）
  // 允许同一载荷重试，复用同一个幂等键（§2.2 attempt 语义）。
  const ready = planData !== null && !precisionBad && state.error !== 'INSUFFICIENT_BALANCE'

  // 错误行（词典文案为主，服务端说明为辅单独一行）：precision 前端态、
  // insufficient 取 detail 的可用时长、其余码走通用映射。
  let errorLine: ReactNode = null
  if (precisionBad) {
    errorLine = <p className={css.formError} role='alert'>{t('register.error.precision')}</p>
  } else if (state.error !== null) {
    if (state.error === 'INSUFFICIENT_BALANCE') {
      const available = availableHoursFromDetail(failure?.detail)
      errorLine = (
        <div className={css.formError} role='alert'>
          <span>{available !== null
            ? t('register.error.insufficient', { available: hoursText(available, localeTag) })
            : errorText('INSUFFICIENT_BALANCE', t)}</span>
          {available === null && detailText(failure?.detail) !== null && (
            <span className={css.errorDetail}>{detailText(failure?.detail)}</span>
          )}
        </div>
      )
    } else {
      const detail = detailText(failure?.detail)
      errorLine = (
        <div className={css.formError} role='alert'>
          <span>{errorText(state.error, t)}</span>
          {detail !== null && <span className={css.errorDetail}>{detail}</span>}
        </div>
      )
    }
  }

  const employeeItems = employees.map(employee => ({
    id: employee.employeeId ?? '',
    label: [
      employee.displayName ?? '—',
      employee.account ?? '—',
      employee.department ?? '—',
      employee.availableHours !== null ? t('register.available', { hours: hoursText(employee.availableHours, localeTag) }) : null,
    ].filter(part => part !== null).join(' · '),
  }))

  return (
    <Modal
      open
      onClose={() => { if (!confirming) close() }}
      title={t('register.title')}
      closeLabel={t('action.close')}
      footer={(
        <div className={css.dialogFooter}>
          <span className={css.dialogFootnote}>
            {ready && planData.balanceAfter !== null
              ? t('register.footer', { balance: hoursText(planData.balanceAfter, localeTag) })
              : null}
          </span>
          <div className={css.dialogActions}>
            <Button variant='ghost' size='sm' disabled={confirming} onClick={close}>{t('action.cancel')}</Button>
            <Button
              variant='primary'
              size='sm'
              disabled={!ready || confirming || dryRunBusy}
              aria-busy={confirming || dryRunBusy || undefined}
              onClick={handleConfirm}
            >
              {t('action.confirmRegister')}
            </Button>
          </div>
        </div>
      )}
    >
      <form
        className={css.formBody}
        onSubmit={event => {
          event.preventDefault()
          handleConfirm()
        }}
      >
        <div className={css.formField}>
          <span className={css.formLabel}>{t('register.employee')}</span>
          {employeesState === 'error' ? (
            <DataState state='error' onRetry={loadEmployees} />
          ) : (
            <div className={css.employeePicker}>
              <FilterMenu
                label={t('register.employee')}
                currentLabel={selected !== null
                  ? [selected.displayName ?? '—', selected.account ?? '—'].join(' · ')
                  : form.displayName !== '' ? form.displayName : t('register.employee')}
                items={employeeItems}
                selectedId={form.employeeId}
                disabled={employeesState === 'loading'}
                onSelect={id => {
                  const next = employees.find(employee => employee.employeeId === id)
                  dispatch({ type: 'registerForm', form: { ...form, employeeId: id, displayName: next?.displayName ?? form.displayName } })
                }}
              />
              {selected !== null && selected.availableHours !== null && (
                <span className={css.employeeAvailable}>
                  {t('register.available', { hours: hoursText(selected.availableHours, localeTag) })}
                </span>
              )}
            </div>
          )}
        </div>
        <div className={css.formRow}>
          <label className={css.formField}>
            <span className={css.formLabel}>{t('register.date')}</span>
            <Input
              type='date'
              value={form.usageDate}
              onChange={event => { dispatch({ type: 'registerForm', form: { ...form, usageDate: event.target.value } }) }}
            />
          </label>
          <label className={css.formField}>
            <span className={css.formLabel}>{t('register.hours')}</span>
            <Input
              type='number'
              step='0.5'
              min='0.5'
              max='1000'
              value={form.hours}
              onChange={event => { dispatch({ type: 'registerForm', form: { ...form, hours: event.target.value } }) }}
            />
          </label>
        </div>
        <label className={css.formField}>
          <span className={css.formLabel}>{t('register.note')}</span>
          <Input
            value={form.note}
            maxLength={512}
            onChange={event => { dispatch({ type: 'registerForm', form: { ...form, note: event.target.value } }) }}
          />
        </label>
        {errorLine}
        {ready && (
          <div className={css.planBlock}>
            <span className={css.formLabel}>{t('register.plan.title')}</span>
            <AllocationPlan t={t} localeTag={localeTag} allocations={planData.allocations} untouched={untouched} />
          </div>
        )}
        {dryRunBusy && <DataState state='loading' shape='rows' skeletonRows={2} />}
      </form>
    </Modal>
  )
}

/** 打开登记弹窗的表单初值（header 主操作：无预置员工，使用日期缺省当天）。 */
export function emptyRegisterForm(): RegisterFormState {
  return { employeeId: '', displayName: '', usageDate: todayText(), hours: '', note: '' }
}

/** 余额概览行进入的表单初值（预置该员工，使用日期缺省当天）。 */
export function employeeRegisterForm(employeeId: string, displayName: string): RegisterFormState {
  return { employeeId, displayName, usageDate: todayText(), hours: '', note: '' }
}
