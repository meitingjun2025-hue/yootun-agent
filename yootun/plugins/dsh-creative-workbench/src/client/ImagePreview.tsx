/**
 * 创作台预览层（画板 A/B 的独立放大查看；§1.3.5）：一张已保存作品原图的
 * 模态预览，portal 到 `document.body`（逃出祖先变换/裁剪），关闭时焦点回
 * 触发器。职责分界——
 *
 * - 缩放：适应窗口（默认）与自由缩放两种模式；自由模式以原图像素宽×缩放
 *   百分比定宽、容器滚动平移，比例恒保持。放大/缩小夹在 25%–400%。
 * - 键盘：Esc 关闭、Tab 层内循环、`0` 适应窗口、`1` 原始大小、`+/-` 缩放。
 *   触摸经工具条按钮与容器滚动，无悬停依赖；控件触达区按触屏基线放大。
 * - 字节与 URL 生命周期归 {@linkcode useCreativeImage}：迟到响应代次隔离、
 *   卸载与换图回收对象 URL；失败给「重新加载」入口，不打断已知信息。
 * - 「查看详情」只回调 {@linkcode ImagePreviewProps.onOpenDetail}，由接线方
 *   关闭本层并打开详情弹层；本组件不执行任何 Host 动作、不叠加焦点陷阱。
 * @module
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconCloseOutlineRegular, IconLoadingOutlineRegular, IconWarningTriangleOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { CreativeAssetId } from './schema.ts'
import { setPromptDropPayload } from './drop-source.ts'
import type { ResultSlotRef } from './ResultGrid.tsx'
import type { ResultTranslate } from './result-locales.ts'
import { useCreativeImage } from './use-creative-image.ts'
import css from './results.module.css'

/** 缩放百分比边界（协议固定的交互基线，非部署配置）。 */
const ZOOM_MIN_PERCENT = 25
const ZOOM_MAX_PERCENT = 400
/** 单次放大/缩小的步进（1.25 倍）。 */
const ZOOM_STEP = 1.25

export interface ImagePreviewProps {
  /** 结果单元 translate。 */
  t: ResultTranslate
  /** 预览目标槽位（必须来自 `saved` 槽：`assetId` 指向本机可读作品）。 */
  slot: ResultSlotRef
  /** run 的完整提示词（预览层 alt 取其安全截断）。 */
  prompt: string
  /** 关闭预览（Esc、遮罩与关闭按钮都回调它；焦点恢复由本组件完成）。 */
  onClose(): void
  /** 查看详情：只回调，不自行关闭——关闭与详情弹层打开由接线方编排。 */
  onOpenDetail(assetId: CreativeAssetId): void
}

/**
 * Render the modal original-image preview layer. See the module contract.
 * @param props.t - result translate helper.
 * @param props.slot - the saved slot being previewed.
 * @param props.prompt - the run prompt for the accessible image description.
 * @param props.onClose - dismiss callback owned by the opener.
 * @param props.onOpenDetail - asset-detail callback owned by the opener.
 * @returns the portal element, or `null` when the slot has no readable asset.
 */
export function ImagePreview(props: ImagePreviewProps): ReactNode {
  const { t, slot, prompt, onClose, onOpenDetail } = props
  const assetId = slot.assetId
  const [attempt, setAttempt] = useState(0)
  const image = useCreativeImage({ assetId, variant: 'original' }, attempt)
  // 缩放模式与百分比；fit 模式不消费百分比。
  const [zoomMode, setZoomMode] = useState<'fit' | 'free'>('fit')
  const [zoomPercent, setZoomPercent] = useState(100)
  // 原图像素（解码后可得；自由缩放的定宽基准）。
  const [naturalWidth, setNaturalWidth] = useState<number | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)

  // 缩放操作全部走函数式 setState（无依赖、引用稳定）；effect 闭包安全复用。
  const zoomIn = useCallback((): void => {
    setZoomMode('free')
    setZoomPercent(previous => Math.min(ZOOM_MAX_PERCENT, Math.round(previous * ZOOM_STEP)))
  }, [])
  const zoomOut = useCallback((): void => {
    setZoomMode('free')
    setZoomPercent(previous => Math.max(ZOOM_MIN_PERCENT, Math.round(previous / ZOOM_STEP)))
  }, [])
  const applyFit = useCallback((): void => { setZoomMode('fit') }, [])
  const applyActual = useCallback((): void => {
    setZoomMode('free')
    setZoomPercent(100)
  }, [])

  useEffect(() => {
    const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
        return
      }
      if (event.key === 'Tab') {
        cycleFocusWithin(dialogRef.current, event)
        return
      }
      if (event.key === '0') {
        event.preventDefault()
        applyFit()
        return
      }
      if (event.key === '1') {
        event.preventDefault()
        applyActual()
        return
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomIn()
        return
      }
      if (event.key === '-') {
        event.preventDefault()
        zoomOut()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      restore?.focus()
    }
  }, [applyActual, applyFit, onClose, zoomIn, zoomOut])

  if (assetId === null) return null
  const alt = altTextOf(prompt)
  const widthPx = zoomMode === 'free' && naturalWidth !== null ? Math.round((naturalWidth * zoomPercent) / 100) : null

  return createPortal(
    <div
      ref={dialogRef}
      className={css.previewLayer}
      role='dialog'
      aria-modal='true'
      aria-label={t('result.previewDialog')}
      data-load={image.kind === 'ready' ? 'ready' : image.kind === 'loading' ? 'loading' : 'failed'}
      data-zoom-mode={zoomMode}
      data-zoom={String(zoomPercent)}
    >
      <div className={css.previewMask} aria-hidden='true' onMouseDown={onClose} />
      <div className={css.previewStage} data-scrollable={zoomMode === 'free' || undefined}>
        {image.kind === 'ready' && (
          <img
            className={css.previewImage}
            src={image.url}
            alt={alt}
            decoding='async'
            style={widthPx !== null ? { width: `${String(widthPx)}px`, height: 'auto' } : undefined}
            onLoad={event => { setNaturalWidth(event.currentTarget.naturalWidth) }}
            onDragStart={event => {
              // 可拖入提示词：内部拖放载荷携带本作品 ID（drop-source.ts）。
              if (event.dataTransfer === null) return
              setPromptDropPayload(event.dataTransfer, [{ kind: 'gallery', assetId }])
            }}
          />
        )}
        {image.kind === 'loading' && (
          <div className={css.previewStatus} role='status'>
            <span className={css.previewStatusIcon} aria-hidden='true'><IconLoadingOutlineRegular size={16} /></span>
            <span>{t('result.previewLoading')}</span>
          </div>
        )}
        {image.kind === 'failed' && (
          <div className={css.previewStatus}>
            <span className={css.previewStatusIcon} aria-hidden='true'><IconWarningTriangleOutlineRegular size={16} /></span>
            <span>{t('result.previewLoadFailed')}</span>
            <button type='button' className={css.previewToolButton} onClick={() => { setAttempt(value => value + 1) }}>
              {t('result.previewRetry')}
            </button>
          </div>
        )}
      </div>
      <div className={css.previewToolbar}>
        <button
          ref={closeRef}
          type='button'
          className={css.previewClose}
          aria-label={t('result.previewClose')}
          onClick={onClose}
        >
          <IconCloseOutlineRegular size={16} />
        </button>
        <button
          type='button'
          className={css.previewToolButton}
          data-active={zoomMode === 'fit' || undefined}
          onClick={applyFit}
        >
          {t('result.previewFit')}
        </button>
        <button
          type='button'
          className={css.previewToolButton}
          data-active={zoomMode === 'free' && zoomPercent === 100 || undefined}
          onClick={applyActual}
        >
          {t('result.previewActual')}
        </button>
        <button type='button' className={css.previewToolButton} onClick={zoomOut}>{t('result.previewZoomOut')}</button>
        <span className={css.previewZoomLabel} aria-hidden='true'>{`${String(zoomPercent)}%`}</span>
        <button type='button' className={css.previewToolButton} onClick={zoomIn}>{t('result.previewZoomIn')}</button>
        <button type='button' className={css.previewToolButton} onClick={() => { onOpenDetail(assetId) }}>
          {t('result.actionDetail')}
        </button>
      </div>
    </div>,
    document.body,
  )
}

/**
 * 在容器内循环移动 Tab 焦点（Shift 反向）；容器缺失或无可聚焦控件时放行默认行为。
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

/** alt 文案：提示词按码点安全截断（200 码点 + 省略号），不回显超长值。 */
function altTextOf(prompt: string): string {
  const codepoints = Array.from(prompt)
  if (codepoints.length <= 200) return prompt
  return `${codepoints.slice(0, 200).join('')}…`
}
