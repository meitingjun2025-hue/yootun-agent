/**
 * 删除角色确认弹窗：仍有员工持有角色时禁用确认并要求先改派。服务端并发
 * `ROLE_IN_USE` 不透传码文案，而是落到同一业务提示；乐观版本取打开弹窗时的
 * role.list 行。删除成功后页面重拉双列表并刷新可见性。
 * @module
 */
import { useRef, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './workbench.module.css'
import { deleteRole, failureOf } from './flows.ts'
import { createAttemptLedger, ROLE_TARGET_KEY_PREFIX } from './idempotency.ts'
import { errorKey } from './format.ts'
import type { Translate } from './locales.ts'
import type { WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'

export interface DeleteRoleDialogProps {
  t: Translate
  ui: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** reducer 已移除角色后回调：页面重拉列表并刷新可见性。 */
  onDeleted: () => void
}

/**
 * Render the role delete confirmation dialog, or null when none is open.
 * @param props.t - page translate function.
 * @param props.ui - the whole page reducer state.
 * @param props.dispatch - page reducer dispatch.
 * @param props.onDeleted - post-delete page refresh callback.
 * @returns the dialog element.
 */
export function DeleteRoleDialog(props: DeleteRoleDialogProps): ReactNode {
  const { t, ui, dispatch, onDeleted } = props
  const state = ui.deleteDialog
  const ledger = useRef(createAttemptLedger())
  if (state === null) return null

  const role = state.role
  const localInUse = ui.employees.filter(employee => employee.roleId === role.roleId).length
  const inUse = role.employeeCount > 0 || localInUse > 0
  const version = role.version
  const close = (): void => {
    if (state.saving) return
    ledger.current.drop()
    dispatch({ type: 'deleteDialog.close' })
  }
  const submit = (): void => {
    if (inUse || state.saving || version === null) return
    const payloadKey = JSON.stringify([role.roleId, version])
    const key = ledger.current.keyFor(payloadKey, attempt => `${ROLE_TARGET_KEY_PREFIX}${role.roleId ?? ''}:${attempt}`)
    void deleteRole(role.roleId ?? '', version, key).then(data => {
      if (!data.deleted) {
        dispatch({ type: 'deleteDialog.failed', failure: { code: 'INTERNAL_ERROR', detail: undefined } })
        return
      }
      ledger.current.drop()
      dispatch({ type: 'deleteDialog.deleted', roleId: role.roleId ?? '' })
      onDeleted()
    }, error => {
      dispatch({ type: 'deleteDialog.failed', failure: failureOf(error) })
    })
  }
  const bodyText = inUse
    ? t('dialog.delete.inUse', { count: Math.max(role.employeeCount, localInUse) })
    : t('dialog.delete.desc', { name: role.name ?? role.code ?? role.roleId ?? '' })
  const failureInUseCount = Math.max(role.employeeCount, localInUse, 1)

  return (
    <Modal
      open
      onClose={close}
      title={t('dialog.delete.title')}
      closeLabel={t('action.close')}
      footer={(
        <div className={css.dialogFooter}>
          <Button variant='ghost' size='sm' disabled={state.saving} onClick={close}>{t('action.cancel')}</Button>
          <Button variant='primary' size='sm' disabled={inUse || state.saving || version === null} onClick={submit}>
            {t('action.confirmDelete')}
          </Button>
        </div>
      )}
    >
      <div className={css.formBody}>
        <p className={css.hintText}>{bodyText}</p>
        {state.error !== null && (
          state.error.code === 'ROLE_IN_USE'
            ? <p className={css.hintText} role='alert'>{t('dialog.delete.inUse', { count: failureInUseCount })}</p>
            : <p className={css.actionError} role='alert'>{t(errorKey(state.error.code) ?? 'error.INTERNAL_ERROR')}</p>
        )}
      </div>
    </Modal>
  )
}
