/**
 * 创作台图库参考选择弹层（§1.4「从图库选择」、U05 的选择路径）：在弹层内
 * 以选择模式复用 {@linkcode GalleryPage}（受控 `selection` 面），确认后由
 * 页面把选中集交给 store 的 `addGalleryReferences` 按序入列。职责分界——
 *
 * - 选中集合与容量归页面：已选数量、可加余量由 props 驱动；已满时图片按钮
 *   的切换不再加入（超限项逐张拒绝语义由 store 批量路径兜底，弹层只控制
 *   入口）；确认在选中为空时禁用。
 * - 选择模式点卡只切换选中，不打开详情；收藏仍可用（与选择不冲突）。
 * - 焦点：打开聚焦取消按钮，Esc/遮罩/关闭取消，Tab 层内循环；portal 到
 *   `document.body`。
 * @module
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { EmployeeObservable } from './WorkbenchPage.tsx'
import type { CreativeAssetId } from './schema.ts'
import type { GalleryTranslate } from './gallery-locales.ts'
import type { Translate } from './locales.ts'
import { GalleryPage } from './GalleryPage.tsx'
import css from './workbench.module.css'

export interface GalleryPickerDialogProps {
  /** 页面 translate（弹层标题、按钮与计数）。 */
  t: Translate
  /** 图库单元 translate（GalleryPage 消费；接线方传合并后的 translate）。 */
  galleryT: GalleryTranslate
  /** 员工读面（弹层内的图库列表独立分页，与页面代次轴同源）。 */
  employee?: EmployeeObservable | undefined
  /** 搜索输入防抖间隔（毫秒）；测试注入 0 即同步节奏。 */
  debounceMs?: number | undefined
  /** 当前参考草稿的剩余容量（还可添加的张数）。 */
  maxSelectable: number
  /** 当前选中集合（引用变化驱动重渲染）。 */
  selected: ReadonlySet<string>
  /** 切换一件作品的选中态（容量已满且未选中时不再加入）。 */
  onToggle(assetId: CreativeAssetId): void
  /** 确认添加（按当前列表顺序之外的选中顺序入列；页面负责关闭与回填）。 */
  onConfirm(): void
  /** 取消（按钮、Esc、遮罩、关闭；不清空页面选中集合）。 */
  onCancel(): void
}

/**
 * Render the gallery reference picker layer. See the module contract.
 * @param props - the controlled props documented on {@linkcode GalleryPickerDialogProps}.
 * @returns the portal element.
 */
export function GalleryPickerDialog(props: GalleryPickerDialogProps): ReactNode {
  const { t, galleryT, employee, debounceMs, maxSelectable, selected, onToggle, onConfirm, onCancel } = props
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)

  // 焦点进出只随挂载执行一次：打开前元素在本层关闭（含卸载）时恢复。
  useEffect(() => {
    const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelRef.current?.focus()
    return () => { restore?.focus() }
  }, [])

  // 键盘：Esc 与 Tab 由本层独占消费。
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

  const selection = {
    selected,
    onToggle: (assetId: CreativeAssetId): void => {
      if (!selected.has(assetId) && selected.size >= maxSelectable) return
      onToggle(assetId)
    },
  }

  return createPortal(
    <div
      ref={dialogRef}
      className={css.pickerLayer}
      role='dialog'
      aria-modal='true'
      aria-label={t('picker.title')}
    >
      <div className={css.pickerMask} aria-hidden='true' data-testid='picker-mask' onMouseDown={onCancel} />
      <div className={css.pickerCard}>
        <div className={css.pickerHead}>
          <h2 className={css.pickerTitle}>{t('picker.title')}</h2>
          <button
            type='button'
            className={css.pickerClose}
            aria-label={t('picker.cancel')}
            onClick={onCancel}
          >
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>
        <div className={css.pickerBody}>
          <GalleryPage
            t={galleryT}
            employee={employee}
            debounceMs={debounceMs}
            selection={selection}
            onOpenDetail={() => undefined}
          />
        </div>
        <div className={css.pickerFooter}>
          <p className={css.pickerCount} role='status'>
            {selected.size === 0
              ? t('picker.emptySelection')
              : t('picker.selectedCount', { count: selected.size, max: maxSelectable })}
          </p>
          <button
            type='button'
            className={css.pickerConfirm}
            disabled={selected.size === 0}
            onClick={onConfirm}
          >
            {t('picker.confirm')}
          </button>
          <button
            ref={cancelRef}
            type='button'
            className={css.pickerCancel}
            onClick={onCancel}
          >
            {t('picker.cancel')}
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
