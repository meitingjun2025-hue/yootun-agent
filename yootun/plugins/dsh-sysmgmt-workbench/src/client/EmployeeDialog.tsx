/**
 * 新增 / 编辑员工共用弹窗：编辑打开后拉全文回填 Key；账号只读；可勾选清除
 * Key。幂等键由弹窗台账持有，同一载荷失败重试复用；载荷变化、成功或关闭后
 * 丢弃。乐观版本只取打开后 `employee.get` 返回的 version。
 * @module
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { Button, Checkbox, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { FilterMenu } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { EyeIcon, EyeOffIcon } from './WorkbenchIcon.tsx'
import { employeeSavePayloadOf, failureOf, fetchEmployeeFull, saveEmployee } from './flows.ts'
import { createAttemptLedger, EMPLOYEE_CREATE_KEY_PREFIX, EMPLOYEE_UPDATE_KEY_PREFIX } from './idempotency.ts'
import { errorKey } from './format.ts'
import type { Translate } from './locales.ts'
import type { WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'

export interface EmployeeDialogProps {
  t: Translate
  ui: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** reducer 已并入新行后回调：页面重拉列表并刷新可见性。 */
  onSaved: () => void
}

/** 表单字段壳（label + 控件 + 可选提示）。 */
function Field(props: { label: string; hint?: string | undefined; children: ReactNode }): ReactNode {
  return (
    <div className={css.formField}>
      <label className={css.fieldLabelBox}>
        <span className={css.formLabel}>{props.label}</span>
        {props.children}
      </label>
      {props.hint !== undefined && <span className={css.formLabel}>{props.hint}</span>}
    </div>
  )
}

/**
 * Render the employee create/edit dialog, or null when no dialog is open.
 * @param props.t - page translate function.
 * @param props.ui - the whole page reducer state.
 * @param props.dispatch - page reducer dispatch.
 * @param props.onSaved - post-save page refresh callback.
 * @returns the dialog element.
 */
export function EmployeeDialog(props: EmployeeDialogProps): ReactNode {
  const { t, ui, dispatch, onSaved } = props
  const state = ui.employeeDialog
  const employeeId = state?.employeeId ?? null
  const dialogMode = state?.mode
  const fullState = state?.fullState
  const ledger = useRef(createAttemptLedger())

  useEffect(() => {
    if (dialogMode !== 'edit' || fullState !== 'loading' || employeeId === null) return
    let active = true
    void fetchEmployeeFull(employeeId).then(data => {
      if (!active) return
      if (data.employee === null) {
        dispatch({ type: 'employeeDialog.fullFailed', failure: { code: 'EMPLOYEE_NOT_FOUND', detail: undefined } })
        return
      }
      dispatch({ type: 'employeeDialog.reloaded', full: data.employee })
    }).catch(error => {
      if (active) dispatch({ type: 'employeeDialog.fullFailed', failure: failureOf(error) })
    })
    return () => { active = false }
  }, [dialogMode, dispatch, employeeId, fullState])

  if (state === null || !state.open) return null
  const { form, mode } = state
  const field = (key: keyof typeof form, value: string | boolean): void => {
    dispatch({ type: 'employeeDialog.field', key, value })
  }
  const close = (): void => {
    if (state.saving) return
    ledger.current.drop()
    dispatch({ type: 'employeeDialog.close' })
  }
  const displayName = form.displayName.trim()
  const account = form.account.trim()
  const llmKey = form.llmKey.trim()
  const roleIdExists = form.roleId === '' || ui.roles.some(role => role.roleId === form.roleId)
  const valid = displayName !== '' && displayName.length <= 128
    && (mode === 'edit' || (account !== '' && account.length <= 128))
    && form.realName.trim().length <= 128
    && form.department.trim().length <= 128
    && form.departmentPath.trim().length <= 256
    && roleIdExists
    && llmKey.length <= 512
    && !(llmKey !== '' && form.clearLlmKey)
    && (mode === 'create' || state.full?.version !== null && state.full?.version !== undefined)

  const reloadFull = (): void => {
    if (employeeId === null) return
    dispatch({ type: 'employeeDialog.fullLoading' })
  }

  const submit = (): void => {
    if (!valid || state.saving) return
    const version = state.full?.version
    if (mode === 'edit' && (version === null || version === undefined)) {
      dispatch({ type: 'employeeDialog.failed', failure: { code: 'VALIDATION_ERROR', detail: undefined } })
      return
    }
    const targetEmployeeId = employeeId ?? ''
    const request = mode === 'create'
      ? { mode, form }
      : { mode, employeeId: targetEmployeeId, expectedVersion: version ?? 0, form }
    const payloadKey = JSON.stringify(employeeSavePayloadOf(request))
    const key = ledger.current.keyFor(payloadKey, attempt => mode === 'create'
      ? `${EMPLOYEE_CREATE_KEY_PREFIX}${attempt}`
      : `${EMPLOYEE_UPDATE_KEY_PREFIX}${targetEmployeeId}:${attempt}`)
    void saveEmployee(request, key).then(data => {
      if (data.employee === null) {
        dispatch({ type: 'employeeDialog.failed', failure: { code: 'INTERNAL_ERROR', detail: undefined } })
        return
      }
      ledger.current.drop()
      dispatch({ type: 'employeeDialog.saved', row: data.employee })
      onSaved()
    }, saveError => {
      dispatch({ type: 'employeeDialog.failed', failure: failureOf(saveError) })
    })
  }

  const roleLabel = form.roleId === ''
    ? t('role.unassigned')
    : ui.roles.find(role => role.roleId === form.roleId)?.name ?? t('role.unassigned')

  return (
    <Modal
      open
      onClose={close}
      title={mode === 'create' ? t('dialog.employee.create') : t('dialog.employee.edit')}
      closeLabel={t('action.close')}
      className={css.dialogWide as string}
      footer={(
        <div className={css.dialogFooter}>
          <Button variant='ghost' size='sm' disabled={state.saving} onClick={close}>{t('action.cancel')}</Button>
          <Button variant='primary' size='sm' disabled={state.saving || !valid} onClick={submit}>
            {t('action.save')}
          </Button>
        </div>
      )}
    >
      <form
        className={css.formBody}
        onSubmit={event => {
          event.preventDefault()
          submit()
        }}
      >
        <Field label={t('field.displayName')}>
          <Input value={form.displayName} onChange={event => { field('displayName', event.target.value) }} />
        </Field>
        <Field label={t('field.account')} hint={t('field.account.hint')}>
          {mode === 'create'
            ? <Input value={form.account} onChange={event => { field('account', event.target.value) }} />
            : (
              <div className={css.formInputReadonly}>
                <span className={css.monoSecondary}>{form.account}</span>
              </div>
            )}
        </Field>
        <Field label={t('field.realName')}>
          <Input value={form.realName} onChange={event => { field('realName', event.target.value) }} />
        </Field>
        <Field label={t('field.department')}>
          <Input value={form.department} onChange={event => { field('department', event.target.value) }} />
        </Field>
        <Field label={t('field.departmentPath')}>
          <Input value={form.departmentPath} onChange={event => { field('departmentPath', event.target.value) }} />
        </Field>
        <Field label={t('field.role')}>
          <FilterMenu
            label={t('field.role')}
            currentLabel={roleLabel}
            items={[
              { id: '', label: t('role.unassigned') },
              ...ui.roles.filter(role => role.roleId !== null).map(role => ({ id: role.roleId ?? '', label: role.name ?? role.code ?? role.roleId ?? '' })),
            ]}
            selectedId={form.roleId}
            triggerClassName={css.selectTrigger}
            onSelect={roleId => { field('roleId', roleId) }}
          />
        </Field>
        <div className={css.formField}>
          <label className={css.fieldLabelBox}>
            <span className={css.formLabel}>{t('field.llmKey')}</span>
            <div className={css.keyInput}>
              <Input
                className={css.keyInputField ?? ''}
                type={form.showKey ? 'text' : 'password'}
                value={form.llmKey}
                placeholder={t('field.llmKey.placeholder')}
                disabled={form.clearLlmKey}
                onChange={event => { field('llmKey', event.target.value) }}
              />
              <Button
                variant='ghost'
                size='sm'
                aria-label={form.showKey ? t('action.hide') : t('action.show')}
                title={form.showKey ? t('action.hide') : t('action.show')}
                onClick={() => { field('showKey', !form.showKey) }}
              >
                {form.showKey ? <EyeOffIcon /> : <EyeIcon />}
              </Button>
            </div>
          </label>
          {mode === 'edit' && state.fullState === 'loading' && <span className={css.formLabel}>{t('header.status.loading')}</span>}
          {mode === 'edit' && (
            <Checkbox
              checked={form.clearLlmKey}
              label={t('field.llmKey.clear')}
              onChange={value => { field('clearLlmKey', value) }}
            />
          )}
        </div>
        <div className={css.hintBlock}><div className={css.hintText}>{t('dialog.employee.hint')}</div></div>
        {state.error !== null && (
          <div className={css.actionError} role='alert'>
            <span>{t(errorKey(state.error.code) ?? 'error.INTERNAL_ERROR')}</span>
            {(state.fullState === 'error' || (state.error.code === 'CONCURRENT_MODIFICATION' && state.full !== null)) && (
              <Button variant='ghost' size='sm' onClick={reloadFull}>{t('action.reload')}</Button>
            )}
          </div>
        )}
      </form>
    </Modal>
  )
}
