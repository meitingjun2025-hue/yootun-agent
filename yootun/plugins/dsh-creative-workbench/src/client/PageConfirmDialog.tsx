/**
 * 创作台页面级确认弹层（草稿覆盖确认 §1.3.6、明确失败项重新生成确认 U04 的
 * 共用壳）：受控纯 UI——标题、说明与确认/取消文案全部来自 props，动作只回
 * 调，不持有业务状态、不执行 Host 请求。职责分界——
 *
 * - 取消、Esc、点遮罩一律只取消，不产生任何副作用（取消原样保留，§1.3.6）。
 * - 焦点：打开时聚焦取消按钮（安全默认），关闭时焦点回打开前元素；Tab 层内
 *   循环。portal 到 `document.body`（逃出祖先变换/裁剪）。
 * - 确认按钮可按 props 禁用（当前状态不允许执行该动作时，如重新生成的阻断
 *   原因）：禁用原因以 `confirmHint` 就近可见呈现，按钮经 aria-describedby
 *   关联，Tab 循环跳过禁用按钮。
 * @module
 */
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Translate } from './locales.ts'
import css from './workbench.module.css'

export interface PageConfirmDialogProps {
  /** 页面 translate（关闭按钮的可访问名称）。 */
  t: Translate
  /** 确认标题（覆盖草稿 / 重新生成一张）。 */
  title: string
  /** 说明正文（说明将发生的动作与额度影响）。 */
  body: string
  /** 确认按钮文案。 */
  confirmLabel: string
  /** 确认按钮禁用（当前状态不允许执行该动作）；缺省可用。 */
  confirmDisabled?: boolean | undefined
  /** 确认禁用时的就近可见原因（与 `confirmDisabled` 成对传入；可聚焦按钮
   * 的读屏描述，不禁用时不渲染）。 */
  confirmHint?: string | undefined
  /** 确认（执行归页面；本组件不消重）。 */
  onConfirm(): void
  /** 取消（按钮、Esc、遮罩、关闭；原样保留现场）。 */
  onCancel(): void
}

/**
 * Render the controlled page-level confirm layer. See the module contract.
 * @param props.t - page translate helper.
 * @param props.title - the confirm title.
 * @param props.body - the explanatory body text.
 * @param props.confirmLabel - the confirm button label.
 * @param props.confirmDisabled - disables the confirm button when the current state forbids the action.
 * @param props.confirmHint - the visible reason rendered next to the disabled confirm button.
 * @param props.onConfirm - confirm callback owned by the page.
 * @param props.onCancel - dismiss callback owned by the page.
 * @returns the portal element.
 */
export function PageConfirmDialog(props: PageConfirmDialogProps): ReactNode {
  const { t, title, body, confirmLabel, confirmDisabled = false, confirmHint, onConfirm, onCancel } = props
  const hintId = useId()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)

  // 焦点进出只随挂载执行一次：打开前元素在本层关闭（含卸载）时恢复。
  useEffect(() => {
    const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelRef.current?.focus()
    return () => { restore?.focus() }
  }, [])

  // 键盘：Esc 与 Tab 由本层独占消费（页面不叠加焦点陷阱）。
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        onCancel()
        return
      }
      if (event.key === 'Tab') cycleFocusWithin(dialogRef.current, event)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [onCancel])

  return createPortal(
    <div
      ref={dialogRef}
      className={css.confirmLayer}
      role='dialog'
      aria-modal='true'
      aria-label={title}
    >
      <div className={css.confirmMask} aria-hidden='true' data-testid='confirm-mask' onMouseDown={onCancel} />
      <div className={css.confirmCard}>
        <div className={css.confirmHead}>
          <h2 className={css.confirmTitle}>{title}</h2>
          <button
            type='button'
            className={css.confirmClose}
            aria-label={t('confirm.close')}
            onClick={onCancel}
          >
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>
        <p className={css.confirmBody}>{body}</p>
        {confirmHint !== undefined && (
          <p id={hintId} className={css.confirmHint} role='status'>{confirmHint}</p>
        )}
        <div className={css.confirmFooter}>
          <button
            type='button'
            className={css.confirmPrimary}
            disabled={confirmDisabled}
            aria-describedby={confirmHint !== undefined ? hintId : undefined}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
          <button
            ref={cancelRef}
            type='button'
            className={css.confirmSecondary}
            onClick={onCancel}
          >
            {t('confirm.cancel')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/**
 * 在容器内循环移动 Tab 焦点（Shift 反向）；容器缺失或无可聚焦控件时放行默认
 * 行为。与各场景件的层内循环同法（场景件各自持有，暂不抽公共件）。
 * @param container - the dialog container element.
 * @param event - the Tab keydown to consume when cycling.
 */
function cycleFocusWithin(container: HTMLElement | null, event: globalThis.KeyboardEvent): void {
  const focusable = container === null
    ? []
    : Array.from(container.querySelectorAll<HTMLElement>('button:not([disabled])'))
  if (focusable.length === 0) return
  const current = document.activeElement instanceof HTMLElement ? focusable.indexOf(document.activeElement) : -1
  event.preventDefault()
  if (event.shiftKey) {
    const previous = current <= 0 ? focusable.length - 1 : current - 1
    focusable[previous]?.focus()
    return
  }
  const next = current === focusable.length - 1 || current < 0 ? 0 : current + 1
  focusable[next]?.focus()
}
