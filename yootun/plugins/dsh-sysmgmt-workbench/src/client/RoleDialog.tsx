/**
 * 新增 / 编辑角色共用弹窗：代码创建后不可改；六个可见工作台复选框保持固定
 * 顺序（creative 末位），允许全不勾。包含系统管理时展示不可自恢复风险的警
 * 示。幂等键按弹窗载荷台账复用；编辑乐观版本从当前 role.list 行按不可变
 * code 取得。
 * @module
 */
import { useRef, type ReactNode } from 'react'
import { Button, Checkbox, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './workbench.module.css'
import { failureOf, roleSavePayloadOf, saveRole } from './flows.ts'
import { errorKey, roleCodeValid, workbenchLabel, WORKBENCH_IDS } from './format.ts'
import { createAttemptLedger, ROLE_CREATE_KEY_PREFIX, ROLE_TARGET_KEY_PREFIX } from './idempotency.ts'
import type { Translate } from './locales.ts'
import type { WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'

export interface RoleDialogProps {
  t: Translate
  ui: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** reducer 已更新角色行后回调：页面重拉列表并刷新可见性。 */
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
 * Render the role create/edit dialog, or null when no dialog is open.
 * @param props.t - page translate function.
 * @param props.ui - the whole page reducer state.
 * @param props.dispatch - page reducer dispatch.
 * @param props.onSaved - post-save page refresh callback.
 * @returns the dialog element.
 */
export function RoleDialog(props: RoleDialogProps): ReactNode {
  const { t, ui, dispatch, onSaved } = props
  const state = ui.roleDialog
  const ledger = useRef(createAttemptLedger())
  if (state === null || !state.open) return null

  const { form, mode } = state
  const roleId = mode === 'edit' ? state.roleId : null
  const version = mode === 'edit' ? state.expectedVersion : null
  const field = (key: keyof typeof form, value: string | string[]): void => {
    dispatch({ type: 'roleDialog.field', key, value })
  }
  const close = (): void => {
    if (state.saving) return
    ledger.current.drop()
    dispatch({ type: 'roleDialog.close' })
  }
  const valid = form.name.trim() !== '' && form.name.trim().length <= 128
    && form.description.trim().length <= 256
    && (mode === 'create' ? roleCodeValid(form.code) : roleId !== null && version !== null)

  const toggleWorkbench = (id: string, checked: boolean): void => {
    const selected = checked
      ? [...form.workbenches, id]
      : form.workbenches.filter(item => item !== id)
    const ordered = WORKBENCH_IDS.filter(candidate => selected.includes(candidate))
    field('workbenches', ordered)
  }

  const submit = (): void => {
    if (!valid || state.saving) return
    if (mode === 'edit' && (roleId === null || version === null)) {
      dispatch({ type: 'roleDialog.failed', failure: { code: 'VALIDATION_ERROR', detail: undefined } })
      return
    }
    const request = mode === 'create'
      ? { mode, form }
      : { mode, roleId: roleId ?? '', expectedVersion: version ?? 0, form }
    const payloadKey = JSON.stringify(roleSavePayloadOf(request))
    const key = ledger.current.keyFor(payloadKey, attempt => mode === 'create'
      ? `${ROLE_CREATE_KEY_PREFIX}${attempt}`
      : `${ROLE_TARGET_KEY_PREFIX}${roleId ?? ''}:${attempt}`)
    void saveRole(request, key).then(data => {
      if (data.role === null) {
        dispatch({ type: 'roleDialog.failed', failure: { code: 'INTERNAL_ERROR', detail: undefined } })
        return
      }
      ledger.current.drop()
      dispatch({ type: 'roleDialog.saved', row: data.role })
      onSaved()
    }, error => {
      dispatch({ type: 'roleDialog.failed', failure: failureOf(error) })
    })
  }

  return (
    <Modal
      open
      onClose={close}
      title={mode === 'create' ? t('dialog.role.create') : t('dialog.role.edit')}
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
        <Field label={t('field.roleName')}>
          <Input value={form.name} onChange={event => { field('name', event.target.value) }} />
        </Field>
        <Field label={t('field.roleCode')} hint={t('field.roleCode.hint')}>
          {mode === 'create'
            ? <Input value={form.code} onChange={event => { field('code', event.target.value) }} />
            : (
              <div className={css.formInputReadonly}>
                <span className={css.monoSecondary}>{form.code}</span>
              </div>
            )}
        </Field>
        <div className={css.formField}>
          <span className={css.formLabel}>{t('field.workbenches')}</span>
          <div className={css.checkboxGroup}>
            {WORKBENCH_IDS.map(id => (
              <Checkbox
                key={id}
                checked={form.workbenches.includes(id)}
                label={workbenchLabel(t, id)}
                onChange={checked => { toggleWorkbench(id, checked) }}
              />
            ))}
          </div>
          {form.workbenches.includes('sysmgmt') && (
            <div className={css.warnBlock}>{t('dialog.role.sysmgmtWarning')}</div>
          )}
        </div>
        <Field label={t('field.description')}>
          <Input value={form.description} onChange={event => { field('description', event.target.value) }} />
        </Field>
        {state.error !== null && (
          <div className={css.actionError} role='alert'>
            {t(errorKey(state.error.code) ?? 'error.INTERNAL_ERROR')}
          </div>
        )}
      </form>
    </Modal>
  )
}
