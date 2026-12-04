/**
 * 撤销登记弹窗（hr-comptime-ledger 实施单 §1.5 / §2.10）：官方 Modal +
 * 目标记录说明（{employee, date, hours}）+ 原因 Input（必填 1–512 字，为空
 * 禁用「确认撤销」）。幂等键（§2.2）：usageId + reason 合为载荷稳定性键，
 * 失败重试复用同一个键，载荷变化、成功或关闭后丢弃。不做日期限制（决策 4）；撤销后
 * 额度若已过期余额如实回到过期口径。成功经 {@linkcode RevokeDialogProps.onCommitted}
 * 上抛（通知与三类数据刷新由页面编排）后关闭弹窗。
 * @module
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createAttemptLedger, usageRevokeKey } from './idempotency.ts'
import { failureOf, revokeUsage, type FlowFailure } from './flows.ts'
import { detailText, errorText, hoursText } from './format.ts'
import type { Translate } from './locales.ts'
import type { UsageRow } from './schema.ts'
import type { RevokeUiState, WorkbenchUiAction } from './workbench-ui.ts'
import css from './workbench.module.css'

export interface RevokeDialogProps {
  t: Translate
  /** locale 语言标签（小时数格式化）。 */
  localeTag: string
  /** reducer 的撤销弹窗落态（usageId / reason / busy / error）。 */
  state: RevokeUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** 目标使用记录（revokeOpen 的 usageId 在使用记录当页数据中的行）。 */
  usage: UsageRow | null
  /** 撤销成功（含幂等收据重放）回调：页面发通知并刷新三类数据。 */
  onCommitted: (hours: number, balanceAfter: number | null) => void
}

/**
 * Render the revoke-usage dialog.
 * @param props.t - page translate function.
 * @param props.localeTag - display locale tag.
 * @param props.state - revoke slice of the page UI state.
 * @param props.dispatch - page UI reducer dispatch.
 * @param props.usage - the usage row being revoked.
 * @param props.onCommitted - success callback with hours and balance after.
 * @returns the dialog, or null when closed.
 */
export function RevokeDialog(props: RevokeDialogProps): ReactNode {
  const { t, localeTag, state, dispatch, usage, onCommitted } = props

  const [failure, setFailure] = useState<FlowFailure | null>(null)
  // 幂等键台账：usageId + reason 合为载荷稳定性键——同目标同原因失败重试
  // 复用，改原因、换记录、成功、关闭后换新 / 丢弃。
  const attemptLedger = useRef(createAttemptLedger())
  const attemptUsageId = useRef<string | null>(null)

  useEffect(() => {
    if (state.usageId !== attemptUsageId.current) {
      attemptUsageId.current = state.usageId
      attemptLedger.current.drop()
    }
  }, [state.usageId])

  const reason = state.reason.trim()
  const reasonOk = reason !== '' && reason.length <= 512
  const hours = usage?.hours ?? null

  const close = (): void => {
    attemptLedger.current.drop()
    attemptUsageId.current = null
    dispatch({ type: 'revokeClose' })
  }

  const handleConfirm = (): void => {
    const usageId = state.usageId
    if (usageId === null || !reasonOk || state.busy) return
    // 载荷稳定性键 = usageId + reason（§2.2 载荷变化换新键：改原因重试不复用旧键）。
    const key = attemptLedger.current.keyFor(JSON.stringify([usageId, reason]), attempt => usageRevokeKey(usageId, attempt))
    dispatch({ type: 'revokeBusy', busy: true })
    dispatch({ type: 'revokeError', error: null })
    setFailure(null)
    void (async () => {
      try {
        const result = await revokeUsage(usageId, reason, key)
        attemptLedger.current.drop()
        attemptUsageId.current = null
        onCommitted(hours ?? 0, result.balanceAfter)
        dispatch({ type: 'revokeClose' })
      } catch (error) {
        const next = failureOf(error)
        setFailure(next)
        dispatch({ type: 'revokeBusy', busy: false })
        dispatch({ type: 'revokeError', error: next.code })
      }
    })()
  }

  const detail = detailText(failure?.detail)
  const employeeLabel = usage === null ? '—' : [usage.employee.displayName ?? '—', usage.employee.account ?? '—'].join(' ')

  return (
    <Modal
      open
      onClose={() => { if (!state.busy) close() }}
      title={t('revoke.title')}
      closeLabel={t('action.close')}
      footer={(
        <div className={css.dialogActions}>
          <Button variant='ghost' size='sm' disabled={state.busy} onClick={close}>{t('action.cancel')}</Button>
          <Button
            variant='primary'
            size='sm'
            disabled={!reasonOk || state.busy}
            aria-busy={state.busy || undefined}
            onClick={handleConfirm}
          >
            {t('revoke.confirm')}
          </Button>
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
        <p className={css.revokeDesc}>
          {t('revoke.desc', {
            employee: employeeLabel,
            date: usage?.usageDate ?? '—',
            hours: hours === null ? '—' : hoursText(hours, localeTag),
          })}
        </p>
        <label className={css.formField}>
          <span className={css.formLabel}>{t('revoke.reason')}</span>
          <Input
            value={state.reason}
            maxLength={512}
            data-modal-autofocus=''
            disabled={state.busy}
            onChange={event => {
              dispatch({ type: 'revokeReason', reason: event.target.value })
              if (state.error !== null) dispatch({ type: 'revokeError', error: null })
            }}
          />
        </label>
        {state.error !== null && (
          <div className={css.formError} role='alert'>
            <span>{errorText(state.error, t)}</span>
            {detail !== null && <span className={css.errorDetail}>{detail}</span>}
          </div>
        )}
      </form>
    </Modal>
  )
}
