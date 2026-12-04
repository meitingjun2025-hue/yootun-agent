/**
 * 登记扣减计划（hr-comptime-ledger 实施单 §1.4 自创组件）：登记弹窗内展示
 * 服务端 `dryRun` 返回的逐笔扣减（最早到期优先）与本表推导的未触及额度。
 * ready 态专属；行样式对照 receipts（32px 行高、`border-l2` 描边、R12 圆角）。
 * 审批编号 mono；扣减行前缀 ✓（成功色），未触及行整行降权。离职折算预览等
 * 第二个消费者出现时上移 kit 为 `PlanList`（§1.4）。
 * @module
 */
import type { ReactNode } from 'react'
import { hoursText, dateDayText } from './format.ts'
import type { Translate } from './locales.ts'
import type { LedgerRow, RegisterAllocRow } from './schema.ts'
import css from './workbench.module.css'

export interface AllocationPlanProps {
  t: Translate
  /** 展示 locale（小时数一位小数 + 千分位）。 */
  localeTag: string
  /** dryRun 扣减行（服务端按失效日升序分配的顺序）。 */
  allocations: readonly RegisterAllocRow[]
  /** 未触及的可用额度（同口径筛选后不在扣减行中，按失效日升序）。 */
  untouched: readonly LedgerRow[]
}

/** 行 meta 段：加班日与失效日的短日期、「{date} 到期」短句（缺失段略去）。 */
function planMeta(overtimeDate: string | null, expiryDate: string | null, t: Translate): string {
  const parts = [
    overtimeDate !== null ? dateDayText(overtimeDate) : null,
    expiryDate !== null ? t('register.plan.expiry', { date: dateDayText(expiryDate) }) : null,
  ]
  return parts.filter(part => part !== null).join(' · ')
}

/**
 * Render the dry-run deduction plan.
 * @param props.t - page translate function.
 * @param props.localeTag - display locale tag.
 * @param props.allocations - deducted credit rows from the dry run.
 * @param props.untouched - available credits the plan does not touch.
 * @returns the plan list.
 */
export function AllocationPlan(props: AllocationPlanProps): ReactNode {
  const { t, localeTag, allocations, untouched } = props
  return (
    <div className={css.planList} data-testid='allocation-plan'>
      {allocations.map(row => (
        <div key={row.creditId} className={`${css.planRow} ${css.planDeducted}`}>
          <span className={css.planCheck} aria-hidden='true'>✓</span>
          <span className={css.planBody}>
            <span className={css.accountMono}>{row.approvalNo ?? '—'}</span>
            <span className={css.planMeta}>{planMeta(row.overtimeDate, row.expiryDate, t)}</span>
          </span>
          <span className={css.planDelta}>
            {t('register.plan.deduct', { hours: hoursText(row.hours, localeTag), remaining: hoursText(row.remainingAfter, localeTag) })}
          </span>
        </div>
      ))}
      {untouched.map(row => (
        <div key={row.creditId} className={`${css.planRow} ${css.planUntouched}`}>
          <span className={css.planDot} aria-hidden='true'>·</span>
          <span className={css.planBody}>
            <span className={css.accountMono}>{row.approvalNo ?? '—'}</span>
            <span className={css.planMeta}>{planMeta(row.overtimeDate, row.expiryDate, t)}</span>
          </span>
          <span className={css.planDelta}>{t('register.plan.untouched', { remaining: hoursText(row.hoursRemaining, localeTag) })}</span>
        </div>
      ))}
    </div>
  )
}
