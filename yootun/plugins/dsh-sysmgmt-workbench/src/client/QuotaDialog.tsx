/**
 * 微信机器人视频额度调整弹窗：打开时固化绑定行与当前配额；同一载荷失败重试
 * 复用幂等键，载荷变化、成功或关闭后丢弃。成功后由外层同时刷新绑定与媒体任务。
 * @module
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { Button, Input, Modal, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './workbench.module.css'
import { adjustBotQuota, botQuotaPayloadOf, failureOf } from './flows.ts'
import { botQuotaGrantKey, botQuotaRevokeKey, createAttemptLedger } from './idempotency.ts'
import { botPlatformLabel, errorKey, isBotPlatform } from './format.ts'
import type { Translate } from './locales.ts'
import type { WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'

/** 单次调整上限（与 Host schema 和实施单契约一致）。 */
export const QUOTA_AMOUNT_MAX = 1_000_000

export interface QuotaDialogProps {
  t: Translate
  ui: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** reducer 已关闭弹窗后回调：同时刷新绑定列表与媒体任务页。 */
  onSaved: () => void
}

/** 只读配额三项的展示单元。 */
function QuotaSummary(props: { label: string; value: number; tone?: 'error' | undefined }): ReactNode {
  return (
    <div className={css.quotaSummaryItem}>
      <span className={css.formLabel}>{props.label}</span>
      <span className={props.tone === 'error' ? `${css.quotaNumber} ${css.quotaBalanceError}` : css.quotaNumber}>{props.value}</span>
    </div>
  )
}

/**
 * Render the video quota adjustment modal, or null when none is open.
 * @param props.t - page translate function.
 * @param props.ui - the whole page reducer state.
 * @param props.dispatch - page reducer dispatch.
 * @param props.onSaved - post-save bindings and media refresh callback.
 * @returns the dialog element.
 */
export function QuotaDialog(props: QuotaDialogProps): ReactNode {
  const { t, ui, dispatch, onSaved } = props
  const state = ui.quotaDialog
  const ledger = useRef(createAttemptLedger())
  const row = state?.row

  useEffect(() => {
    if (row === undefined || state?.saving === true) return
    document.getElementById(`quota-adjustment-${state?.form.mode}`)?.focus()
  }, [row, state?.form.mode, state?.saving])

  if (state === null || row === undefined) return null
  const { form } = state
  const platform = row.platform
  const platformLabel = platform !== null && isBotPlatform(platform) ? botPlatformLabel(t, platform) : platform ?? '—'
  const amountText = form.amount.trim()
  const amount = /^[0-9]+$/u.test(amountText) ? Number(amountText) : null
  const amountValid = amount !== null && amount >= 1 && amount <= QUOTA_AMOUNT_MAX
  const amountValue = amountValid && amount !== null ? amount : 0
  const targetValid = row.installId !== null && row.platform !== null && row.appId !== null
  const nextTotal = form.mode === 'increase'
    ? row.videoQuotaTotal + amountValue
    : row.videoQuotaTotal - amountValue
  const belowUsed = form.mode === 'decrease' && amountValid && nextTotal < row.videoQuotaUsed
  const valid = amountValid && targetValid && !belowUsed
  const hintText = belowUsed
    ? t('bots.quota.belowUsed', { used: row.videoQuotaUsed })
    : !amountValid
      ? t('bots.quota.amountInvalid')
      : form.mode === 'increase'
        ? t('bots.quota.increasePreview', { total: row.videoQuotaTotal, amount: amountValue, result: nextTotal })
        : t('bots.quota.minimumUsed', { used: row.videoQuotaUsed })
  const failureText = state.error === null
    ? null
    : state.error.code === 'IM_BOT_QUOTA_BELOW_USED'
      ? t('bots.quota.belowUsed', { used: row.videoQuotaUsed })
      : t(errorKey(state.error.code) ?? 'error.INTERNAL_ERROR')

  const close = (): void => {
    if (state.saving) return
    ledger.current.drop()
    dispatch({ type: 'quotaDialog.close' })
  }
  const submit = (): void => {
    if (!valid || state.saving || row.installId === null || row.platform === null || row.appId === null) return
    const input = {
      installId: row.installId, platform: row.platform, appId: row.appId,
      amount: amount ?? 0, mode: form.mode,
    } as const
    const payloadKey = JSON.stringify(botQuotaPayloadOf(input))
    const key = ledger.current.keyFor(payloadKey, attempt => form.mode === 'increase'
      ? botQuotaGrantKey(input, attempt)
      : botQuotaRevokeKey(input, attempt))
    void adjustBotQuota(input, key).then(data => {
      if (data.bindingId === null || data.videoQuota === null) {
        dispatch({ type: 'quotaDialog.failed', failure: { code: 'INTERNAL_ERROR', detail: undefined } })
        return
      }
      ledger.current.drop()
      dispatch({ type: 'quotaDialog.saved' })
      onSaved()
    }, error => {
      dispatch({ type: 'quotaDialog.failed', failure: failureOf(error) })
    })
  }

  return (
    <Modal
      open
      onClose={close}
      title={t('bots.quota.title')}
      description={[
        `${row.botLabel ?? '—'}（${platformLabel}）`,
        row.appId ?? '—',
        row.employeeAccount ?? t('bots.employee.unassigned'),
      ].join(' · ')}
      closeLabel={t('action.close')}
      className={css.quotaDialog as string}
      footer={(
        <div className={css.dialogFooter}>
          <Button variant='outline' size='sm' disabled={state.saving} onClick={close}>{t('action.cancel')}</Button>
          <Button
            variant='primary'
            size='sm'
            disabled={!valid || state.saving}
            aria-busy={state.saving}
            onClick={submit}
          >
            {t('bots.quota.confirm')}
          </Button>
        </div>
      )}
    >
      <div className={css.formBody}>
        <section aria-labelledby='quota-summary-current' className={css.detailSection}>
          <h3 id='quota-summary-current'>{t('bots.quota.current')}</h3>
          <div className={css.quotaSummary}>
            <QuotaSummary label={t('bots.quota.total')} value={row.videoQuotaTotal} />
            <QuotaSummary label={t('bots.quota.used')} value={row.videoQuotaUsed} />
            <QuotaSummary
              label={t('bots.quota.balance')}
              value={row.videoQuotaBalance}
              tone={row.videoQuotaBalance === 0 ? 'error' : undefined}
            />
          </div>
        </section>

        <div className={css.formField}>
          <span className={css.formLabel} id='quota-mode-label'>{t('bots.quota.mode')}</span>
          <SegmentedControl
            id='quota-adjustment'
            label={t('bots.quota.mode')}
            value={form.mode}
            options={[
              { value: 'increase', label: t('bots.quota.increase') },
              { value: 'decrease', label: t('bots.quota.decrease') },
            ]}
            onChange={mode => { dispatch({ type: 'quotaDialog.field', patch: { mode } }) }}
            disabled={state.saving}
          />
        </div>

        <label className={css.fieldLabelBox}>
          <span className={css.formLabel}>{t('bots.quota.amount')}</span>
          <Input
            aria-label={t('bots.quota.amount')}
            inputMode='numeric'
            min={1}
            max={QUOTA_AMOUNT_MAX}
            step={1}
            value={form.amount}
            disabled={state.saving}
            aria-invalid={amountValid ? undefined : true}
            onChange={event => {
              const value = event.target.value.replace(/[^\d]/gu, '')
              dispatch({ type: 'quotaDialog.field', patch: { amount: value } })
            }}
          />
        </label>

        <section aria-labelledby='quota-summary-after' className={css.detailSection}>
          <h3 id='quota-summary-after'>{t('bots.quota.after')}</h3>
          <div className={css.quotaSummary}>
            <QuotaSummary label={t('bots.quota.total')} value={Math.max(0, nextTotal)} />
            <QuotaSummary label={t('bots.quota.used')} value={row.videoQuotaUsed} />
            <QuotaSummary
              label={t('bots.quota.balance')}
              value={Math.max(0, nextTotal - row.videoQuotaUsed)}
              tone={belowUsed ? 'error' : undefined}
            />
          </div>
        </section>

        <p className={belowUsed ? css.cellError : css.hintText}>
          {hintText}
        </p>
        {failureText !== null && <p className={css.actionError} role='alert'>{failureText}</p>}
      </div>
    </Modal>
  )
}
