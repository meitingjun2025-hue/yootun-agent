/**
 * 创作台删除确认弹层（画板 E；§1.5 删除顺序的确认步骤）：受控纯 UI——确认与
 * 取消只回调，删除动作、在途与失败状态归 AssetDetail 持有。职责分界——
 *
 * - 取消、Esc、点遮罩一律只取消，不删除（§1.5）；删除在途时三者与关闭按钮
 *   全部禁用，确认按钮转在途文案且禁重复提交（H11：文件删除未完成不能显示
 *   成功，也不能让用户以为已取消）。
 * - 上次确认失败时保持打开并显示可重试提示；确认按钮恢复可用即重试入口。
 * - 焦点：打开时聚焦取消按钮（安全默认，回车不直接删除），关闭时焦点回打开
 *   前元素；Tab 层内循环；打开期间详情层键盘监听由父层让位，本层独占 Esc 与
 *   Tab（焦点陷阱不叠加，§3.7）。
 * @module
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/src/client/icons/index.tsx'
import type { DetailTranslate } from './detail-locales.ts'
import css from './detail.module.css'

/** 确认文案中标题的安全截断上限（码点；短文案空间）。 */
export const DELETE_TITLE_MAX_CODEPOINTS = 40

export interface DeleteAssetDialogProps {
  /** 详情单元 translate。 */
  t: DetailTranslate
  /** 作品标题（提示词首行截断，由父层派生），进入删除范围文案。 */
  title: string
  /** 删除请求在途（确认转在途；取消 / Esc / 遮罩 / 关闭全部禁用）。 */
  pending: boolean
  /** 上次确认失败（显示可重试提示）。 */
  failed: boolean
  /** 确认删除（执行、单飞与失败保持归父层；本组件不消重）。 */
  onConfirm(): void
  /** 取消（按钮、Esc、遮罩、关闭；在途时组件自身忽略触发）。 */
  onCancel(): void
}

/**
 * Render the controlled delete-confirmation layer. See the module contract.
 * @param props.t - detail translate helper.
 * @param props.title - the asset title shown inside the scope sentence.
 * @param props.pending - whether a delete request is in flight.
 * @param props.failed - whether the last confirm attempt failed.
 * @param props.onConfirm - confirm callback owned by the opener.
 * @param props.onCancel - dismiss callback owned by the opener.
 * @returns the portal element.
 */
export function DeleteAssetDialog(props: DeleteAssetDialogProps): ReactNode {
  const { t, title, pending, failed, onConfirm, onCancel } = props
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)

  // 焦点进出只随挂载执行一次：打开前元素在本层关闭（含卸载）时恢复。
  useEffect(() => {
    const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelRef.current?.focus()
    return () => { restore?.focus() }
  }, [])

  // 键盘独占随 pending 重装（闭包取最新在途值）；Esc 与 Tab 由本层消费。
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        if (!pending) onCancel()
        return
      }
      if (event.key === 'Tab') cycleFocusWithin(dialogRef.current, event)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [onCancel, pending])

  return createPortal(
    <div
      ref={dialogRef}
      className={css.deleteLayer}
      role='dialog'
      aria-modal='true'
      aria-label={t('detail.deleteDialogTitle')}
    >
      <div
        className={css.deleteMask}
        aria-hidden='true'
        data-testid='delete-mask'
        onMouseDown={() => { if (!pending) onCancel() }}
      />
      <div className={css.deleteCard}>
        <div className={css.deleteHead}>
          <h2 className={css.deleteTitle}>{t('detail.deleteDialogTitle')}</h2>
          <button
            type='button'
            className={css.deleteClose}
            aria-label={t('detail.deleteDialogClose')}
            disabled={pending}
            onClick={onCancel}
          >
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>
        <p className={css.deleteScope}>{t('detail.deleteScope', { title: clipCodepointsOf(title, DELETE_TITLE_MAX_CODEPOINTS) })}</p>
        {failed && <p className={css.deleteFailedNote} role='status'>{t('detail.deleteFailed')}</p>}
        <div className={css.deleteFooter}>
          <button
            type='button'
            className={css.deleteConfirm}
            disabled={pending}
            onClick={onConfirm}
          >
            {pending ? t('detail.deletePending') : t('detail.deleteConfirm')}
          </button>
          <button
            ref={cancelRef}
            type='button'
            className={css.deleteCancel}
            disabled={pending}
            onClick={onCancel}
          >
            {t('detail.deleteCancel')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/**
 * 按码点安全截断并附省略号（不改内部换行之外的文本；与 Host 标题截断同法）。
 * @param text - the text to clip.
 * @param maxCodepoints - the inclusive codepoint limit.
 * @returns the clipped text, ellipsis-terminated when clipped.
 */
export function clipCodepointsOf(text: string, maxCodepoints: number): string {
  const codePoints = Array.from(text)
  if (codePoints.length <= maxCodepoints) return text
  return `${codePoints.slice(0, maxCodepoints).join('')}…`
}

/**
 * 在容器内循环移动 Tab 焦点（Shift 反向）；容器缺失或无可聚焦控件时放行默认
 * 行为。与 ImagePreview 的层内循环同法（场景件各自持有，暂不抽公共件）。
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
