/**
 * 创作台内嵌画布（画板 B 中央画布；实施单 §1.3 UX-01 / UX-02 的组件行为）：
 * 工作台选中单张作品后**直接**在有限容器中等比居中显示本机原图——无弹窗、
 * 无 portal、无需先点「查看详情」；初始完整可见，画布内滚轮缩放（指针为锚），
 * 画布外页面滚动不受影响。职责分界——
 *
 * - 受控渲染：接线方传入当前作品（{@linkcode StudioCanvasAsset}）与词典；
 *   组件经 {@linkcode useCreativeImage} 按需读取 `original` 变体（不预取全库
 *   原件），对象 URL 与代次隔离归 hook；切图后首帧守卫保证不闪上一张旧图
 *   （hook 的 loading 迁移发生在 effect 中，渲染期按已交付作品 ID 比对），
 *   切图重置缩放回适应窗口，卸载清理由 hook 与本组件各归其位。
 * - 视口交互归 {@linkcode useCanvasViewport}：适应 / 原始大小 / 统一 ×1.15
 *   缩放（25%–400%）、指针为锚的滚轮缩放（Ctrl/Meta 放行浏览器页面缩放）、
 *   按当前比例指针拖拽与方向键平移、双击回适应、容器
 *   变化重新夹取；键盘入口挂在画布面元素上（聚焦后生效），不抢页面快捷键。
 * - 加载失败行内「重新加载」可重试；保存中 / 保存失败等无本机文件的槽按
 *   保存状态占位显示，不阻塞底栏已知信息。
 * - 底栏常驻显示结果编号、保存状态、创建时间、模型、实际尺寸与提示词（长
 *   提示词两行收纳、可展开）；提供继续创作、再次生成、收藏、复制提示词、
 *   下载、删除。复制与下载是本机读操作（剪贴板 / `download` 变体单飞，代次
 *   隔离，失败可重试），组件内完成；**继续创作、再次生成、收藏、删除都是
 *   纯回调，组件不发起任何 Host 写操作或创建意图，无付费触发**。
 *
 * **接线契约（必须遵守）**：`onRegenerate`（再次生成按新意图占用额度）与
 * `onDelete`（删除不可撤销本机文件）被调用时，接线方必须先经主页面的确认
 * 弹层（覆盖确认、重新生成确认、删除确认）再执行；绝不可把这两个回调直连
 * 到任何无确认的执行路径。动作载荷携带完整 {@linkcode StudioCanvasAsset}
 * （作品 ID + 批次 + 序号），接线方按它绑定执行对象，避免闭包过期指错作品。
 * @module
 */
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type CSSProperties, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconDownloadOutlineRegular,
  IconTrashOutlineRegular,
  IconRefreshOutlineRegular,
  IconEditOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconLoadingOutlineRegular,
  IconWarningTriangleOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { FavoriteHeart } from './FavoriteHeart.tsx'
import { fetchCreativeFile, type CreativeFilePayload } from './api.ts'
import type { CreativeAssetId, CreativeModelOption, CreativeRunId, SaveStatus } from './schema.ts'
import type { CanvasLocaleKey, CanvasTranslate } from './canvas-locales.ts'
import { useCreativeImage, type CreativeImageState } from './use-creative-image.ts'
import { CANVAS_PAN_STEP, useCanvasViewport } from './use-canvas-viewport.ts'
import css from './studio-canvas.module.css'

/** 长提示词的收纳阈值（码点；超过出现「展开全部」）。 */
const PROMPT_CLAMP_CODEPOINTS = 160
/** 复制成功提示的展示时长（毫秒）。 */
const COPY_SUCCEEDED_MS = 2000
/** alt 文案的安全截断上限（码点；与 ImagePreview 同法）。 */
const ALT_MAX_CODEPOINTS = 200

/** 切图守卫的加载中替身（渲染期比对用，不进入 hook 状态）。 */
const LOADING_STATE: CreativeImageState = { kind: 'loading' }

/** 画布当前作品（受控传入；字段为投影快照，接线方随 store 更新重渲染）。 */
export interface StudioCanvasAsset {
  /** 来源批次的本机 run ID。 */
  readonly runId: CreativeRunId
  /** 批内序号（1 起且不可变；结果编号按它显示）。 */
  readonly index: number
  /** 本机作品 ID；保存中 / 保存失败等无本机文件时为 `null`（占位显示）。 */
  readonly assetId: CreativeAssetId | null
  /** 实际像素宽（协议正值）。 */
  readonly width: number
  /** 实际像素高。 */
  readonly height: number
  /** 创建时间（ISO 8601，schema 已验证形状）。 */
  readonly createdAt: string
  /** 请求时模型标识（可由 `models` 解析为显示名）。 */
  readonly model: string
  /** 完整提示词（底栏收纳显示；复制按钮复制它）。 */
  readonly prompt: string
  /** 本地保存七态（底栏状态行）。 */
  readonly save: SaveStatus
  /** 收藏显示值（主页列表为准）。 */
  readonly favorite: boolean
}

export interface StudioCanvasProps {
  onReuse(): void
  reuseLabel: string
  /** 画布单元 translate。 */
  t: CanvasTranslate
  /** 当前作品（变化由接线方受控驱动；标识变化重置视口与从属状态）。 */
  asset: StudioCanvasAsset
  /** bootstrap 的可显示模型档案（解析模型显示名；缺省或未命中显示 modelId）。 */
  models?: readonly CreativeModelOption[] | undefined
  /** 收藏写在途（主页 favoritePending；收藏按钮禁用）。 */
  favoritePending?: boolean | undefined
  /** 再次生成的阻断原因（接线方按 store 快照的同一状态源映射；缺省可发起，
   * 确认层内另有同源复核）。非空时按钮禁用并以 title 提示原因——不发起注定
   * 被守卫拒绝的确认（提前给可见原因）。 */
  regenerateBlockedReason?: string | undefined
  /** 继续创作（主页在本作品为参考的基础上回填草稿；绝不自动生成）。 */
  onContinue(asset: StudioCanvasAsset): void
  /** 再次生成（**接线方必须先经重新生成确认**：新意图、新键、按受理张数占用额度）。 */
  onRegenerate(asset: StudioCanvasAsset): void
  /** 设置收藏目标值（主页执行并同步列表；失败回滚与播报归主页）。 */
  onToggleFavorite(asset: StudioCanvasAsset, favorite: boolean): void
  /** 删除作品（**接线方必须先经删除确认**：不可撤销，主页确认弹层承担）。 */
  onDelete(asset: StudioCanvasAsset): void
}

/**
 * Render the embedded original-image canvas with its footer bar.
 * See the module contract and the wiring note on confirmations.
 * @param props.t - canvas translate helper.
 * @param props.asset - the controlled asset to display.
 * @param props.models - model options for display-name resolution.
 * @param props.favoritePending - whether the host page has a favorite write in flight.
 * @param props.regenerateBlockedReason - why "regenerate" is currently unavailable; the button stays enabled when omitted.
 * @param props.onContinue - continue-creating callback owned by the host page.
 * @param props.onRegenerate - regenerate callback; the host page must confirm first.
 * @param props.onToggleFavorite - set-favorite callback owned by the host page.
 * @param props.onDelete - delete callback; the host page must confirm first.
 * @returns the canvas region element.
 */
export function StudioCanvas(props: StudioCanvasProps): ReactNode {
  const { t, asset, models, favoritePending = false, regenerateBlockedReason, onContinue, onRegenerate, onToggleFavorite, onDelete } = props
  const hasAsset = asset.assetId !== null
  const assetKey = `${asset.runId}:${String(asset.index)}:${asset.assetId ?? 'none'}`
  const promptLabelId = useId()

  // 原图读取与失败重试（变体 original；重试经 attempt 递增重读）。
  const [attempt, setAttempt] = useState(0)
  const image = useCreativeImage({ assetId: asset.assetId, variant: 'original' }, attempt)

  // 切图首帧守卫：作品 ID 与 hook 已交付状态比对，未匹配按加载中渲染。
  const lastDeliveredRef = useRef<CreativeAssetId | null>(asset.assetId)
  const imageForRender = lastDeliveredRef.current === asset.assetId ? image : LOADING_STATE
  lastDeliveredRef.current = asset.assetId

  // 解码像素（显示宽计算以解码值为准；损坏解码回落协议记录尺寸）。
  const [decoded, setDecoded] = useState<{ width: number; height: number } | null>(null)
  const natural = decoded !== null && decoded.width > 0 && decoded.height > 0
    ? decoded
    : { width: asset.width, height: asset.height }

  const viewport = useCanvasViewport({
    assetKey,
    naturalWidth: natural.width,
    naturalHeight: natural.height,
    hasImage: imageForRender.kind === 'ready',
  })

  // 长提示词收纳与展开。
  const [promptExpanded, setPromptExpanded] = useState(false)

  // 复制提示词（本机剪贴板；失败可重试或展开手动复制）。
  const [copy, setCopy] = useState<'idle' | 'pending' | 'succeeded' | 'failed'>('idle')
  const copySeqRef = useRef(0)
  const copyPrompt = useCallback((): void => {
    if (copy === 'pending') return
    const clipboard: Clipboard | undefined = navigator.clipboard
    if (clipboard === undefined) {
      setCopy('failed')
      return
    }
    const seq = copySeqRef.current + 1
    copySeqRef.current = seq
    setCopy('pending')
    void clipboard.writeText(asset.prompt).then(
      () => { if (copySeqRef.current === seq) setCopy('succeeded') },
      () => { if (copySeqRef.current === seq) setCopy('failed') },
    )
  }, [asset.prompt, copy])

  // 复制成功短反馈到点回落（卸载与状态变化清计时器）。
  useEffect(() => {
    if (copy !== 'succeeded') return
    const timer = window.setTimeout(() => { setCopy('idle') }, COPY_SUCCEEDED_MS)
    return () => { window.clearTimeout(timer) }
  }, [copy])

  // 下载原件（download 变体单飞；对象 URL 用后即收；切作品或卸载后迟到响应
  // 不落地）。下载是读操作，组件内完成；写操作一律回调。
  const [download, setDownload] = useState<'idle' | 'pending' | 'failed'>('idle')
  const downloadSeqRef = useRef(0)
  const downloadOriginal = useCallback((): void => {
    if (download === 'pending' || asset.assetId === null) return
    const assetId = asset.assetId
    const seq = downloadSeqRef.current + 1
    downloadSeqRef.current = seq
    setDownload('pending')
    void (async () => {
      try {
        const payload = await fetchCreativeFile(assetId, 'download')
        if (downloadSeqRef.current !== seq) return
        triggerDownload(payload)
        setDownload('idle')
      } catch {
        if (downloadSeqRef.current !== seq) return
        setDownload('failed')
      }
    })()
  }, [asset.assetId, download])

  // 切换作品：重置从属交互；在途复制 / 下载响应由代次递增失效（视口重置在
  // hook 内按 assetKey 执行）。卸载时 cleanup 同样递增代次：切走整页后在途
  // 复制 / 下载响应一律不落地（迟到下载不创建对象 URL、不触发下载，与
  // AssetDetail 同法）。
  useEffect(() => {
    setAttempt(0)
    setPromptExpanded(false)
    setCopy('idle')
    setDownload('idle')
    setDecoded(null)
    copySeqRef.current += 1
    downloadSeqRef.current += 1
    return () => {
      copySeqRef.current += 1
      downloadSeqRef.current += 1
    }
  }, [assetKey])

  const ready = imageForRender.kind === 'ready'

  // 画布面键盘（聚焦后生效；不监听 window，不抢页面快捷键）。Ctrl/Meta 组合
  // 键（浏览器页面缩放与系统快捷键）一律放行，与滚轮入口同法；无本机原图
  // （占位 / 加载中 / 加载失败）不接管按键：不吞原生键、不预改视口，首次
  // 就绪、切图与重试完成都从适应窗口完整起步。
  const onStageKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return
    if (event.ctrlKey || event.metaKey) return
    if (!ready) return
    switch (event.key) {
      case '0': event.preventDefault(); viewport.applyFit(); break
      case '1': event.preventDefault(); viewport.applyActual(); break
      case '+': case '=': event.preventDefault(); viewport.zoomStep(1); break
      case '-': event.preventDefault(); viewport.zoomStep(-1); break
      case 'ArrowLeft': event.preventDefault(); viewport.panBy(-CANVAS_PAN_STEP, 0); break
      case 'ArrowRight': event.preventDefault(); viewport.panBy(CANVAS_PAN_STEP, 0); break
      case 'ArrowUp': event.preventDefault(); viewport.panBy(0, -CANVAS_PAN_STEP); break
      case 'ArrowDown': event.preventDefault(); viewport.panBy(0, CANVAS_PAN_STEP); break
      default: break // Tab / Esc / 其他键交给页面默认行为
    }
  }, [viewport, ready])

  const modelLabel = models?.find(option => option.modelId === asset.model)?.displayName ?? asset.model
  const promptClamped = Array.from(asset.prompt).length > PROMPT_CLAMP_CODEPOINTS

  // free 模式的定宽与位移样式（fit 走 CSS max 约束，无内联样式）；free 模式
  // 的 displayScale 即自由比例。
  const imageStyle: CSSProperties | undefined = viewport.mode === 'free'
    ? {
        width: `${String(natural.width * viewport.displayScale)}px`,
        transform: viewport.offset.x === 0 && viewport.offset.y === 0
          ? undefined
          : `translate(${String(viewport.offset.x)}px, ${String(viewport.offset.y)}px)`,
        transition: viewport.dragging ? 'none' : undefined,
      }
    : undefined

  return (
    <div className={css.canvas} data-testid='studio-canvas'>
      <div className={css.stageWrap}>
        <div
          ref={viewport.stageRef}
          className={css.stage}
          role='group'
          aria-label={t('canvas.canvasLabel')}
          tabIndex={0}
          data-zoom-mode={viewport.mode}
          data-scale={String(Math.round(viewport.displayScale * 100))}
          data-dragging={viewport.dragging || undefined}
          onKeyDown={onStageKeyDown}
          onPointerDown={viewport.onPointerDown}
          onPointerMove={viewport.onPointerMove}
          onPointerUp={viewport.onPointerUp}
          onPointerCancel={viewport.onPointerCancel}
          onLostPointerCapture={viewport.onPointerCancel}
          onDoubleClick={viewport.applyFit}
        >
          <div ref={viewport.innerRef} className={css.stageInner}>
            {asset.assetId === null
              ? (
                  // 无本机文件的槽（保存中 / 保存失败 / 已过期）：按保存状态占位。
                  <div className={css.stageStatus} role='status' data-save={asset.save}>
                    <span className={css.stageStatusIcon} aria-hidden='true'>
                      {busySaveOf(asset.save) ? <IconLoadingOutlineRegular size={16} /> : <IconWarningTriangleOutlineRegular size={16} />}
                    </span>
                    <span>{t(saveStatusKeyOf(asset.save))}</span>
                  </div>
                )
              : imageForRender.kind === 'ready'
                ? (
                    <img
                      key={imageForRender.url}
                      className={viewport.mode === 'free' ? css.stageImageFree : css.stageImageFit}
                      src={imageForRender.url}
                      alt={altTextOf(asset.prompt)}
                      draggable={false}
                      decoding='async'
                      data-testid='canvas-image'
                      style={imageStyle}
                      onLoad={event => {
                        setDecoded({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
                      }}
                    />
                  )
                : imageForRender.kind === 'loading'
                  ? (
                      <div className={css.stageStatus} role='status' data-load='loading'>
                        <span className={css.stageStatusIcon} aria-hidden='true'><IconLoadingOutlineRegular size={16} /></span>
                        <span>{t('canvas.imageLoading')}</span>
                      </div>
                    )
                  : (
                      <div className={css.stageStatus} data-load='failed'>
                        <span className={css.stageStatusIcon} aria-hidden='true'><IconWarningTriangleOutlineRegular size={16} /></span>
                        <span>{t('canvas.imageLoadFailed')}</span>
                        <button
                          type='button'
                          className={css.stageRetry}
                          onClick={() => { setAttempt(value => value + 1) }}
                        >
                          {t('canvas.imageRetry')}
                        </button>
                      </div>
                    )}
          </div>
          {ready && (
            <div className={css.toolbar} data-testid='canvas-toolbar'>
              <button
                type='button'
                className={css.toolButton}
                data-active={viewport.mode === 'fit' || undefined}
                onClick={viewport.applyFit}
              >
                {t('canvas.fit')}
              </button>
              <button
                type='button'
                className={css.toolButton}
                data-active={viewport.mode === 'free' && viewport.displayScale === 1 || undefined}
                onClick={viewport.applyActual}
              >
                {t('canvas.actual')}
              </button>
              <button
                type='button'
                className={css.toolButton}
                aria-label={t('canvas.zoomOut')}
                onClick={() => { viewport.zoomStep(-1) }}
              >
                {t('canvas.zoomOut')}
              </button>
              <span className={css.toolScale} aria-hidden='true'>{`${String(Math.round(viewport.displayScale * 100))}%`}</span>
              <button
                type='button'
                className={css.toolButton}
                aria-label={t('canvas.zoomIn')}
                onClick={() => { viewport.zoomStep(1) }}
              >
                {t('canvas.zoomIn')}
              </button>
            </div>
          )}
        </div>
      </div>
      <div className={css.footer}>
        <div className={css.promptBlock}>
          <div className={css.promptHead}>
            <h4 className={css.promptLabel} id={promptLabelId}>{t('canvas.promptLabel')}</h4>
            {promptClamped && (
              <button
                type='button'
                className={css.promptToggle}
                aria-expanded={promptExpanded}
                onClick={() => { setPromptExpanded(value => !value) }}
              >
                {promptExpanded ? t('canvas.promptCollapse') : t('canvas.promptExpand')}
              </button>
            )}
          </div>
          <p
            className={promptExpanded ? css.promptText : css.promptClampedText}
            aria-labelledby={promptLabelId}
            data-testid='canvas-prompt'
          >
            {asset.prompt}
          </p>
        </div>
        {(copy === 'succeeded' || copy === 'failed') && (
          <p className={copy === 'succeeded' ? css.copyAnnouncement : css.actionNote} role='status' data-testid='canvas-copy-note'>
            {copy === 'succeeded' ? t('canvas.copySucceeded') : t('canvas.copyFailed')}
          </p>
        )}
        {download === 'failed' && (
          <p className={css.actionNote} role='status' data-testid='canvas-download-note'>
            {t('canvas.downloadFailed')}
          </p>
        )}
        <dl className={css.canvasMeta} data-testid='canvas-meta'>
          <div className={css.metaItem}>
            <dt className={css.metaKey}>{t('canvas.metaModel')}</dt>
            <dd className={css.metaValue}>{modelLabel}</dd>
          </div>
          <div className={css.metaItem}>
            <dt className={css.metaKey}>{t('canvas.metaSize')}</dt>
            <dd className={css.metaValue}>{`${String(asset.width)} × ${String(asset.height)}`}</dd>
          </div>
          <div className={css.metaItem}>
            <dt className={css.metaKey}>{t('canvas.metaCreated')}</dt>
            <dd className={css.metaValue}>{formatDateTimeOf(asset.createdAt)}</dd>
          </div>
          <div className={css.metaItem}>
            <dt className={css.metaKey}>{t('canvas.metaSlot')}</dt>
            <dd className={css.metaValue}>{t('canvas.slotLabel', { index: asset.index })}</dd>
          </div>
          <div className={css.metaItem}>
            <dt className={css.metaKey}>{t('canvas.saveLabel')}</dt>
            <dd className={css.metaValue} data-save={asset.save}>{t(saveStatusKeyOf(asset.save))}</dd>
          </div>
        </dl>
        <div className={css.canvasActions} data-testid='canvas-actions'>
          <div className={css.actionGroup}>
            <Button
              variant='outline'
              size='sm'
              className={css.dangerAction}
              aria-label={t('canvas.actionDelete')}
              title={t('canvas.actionDelete')}
              icon={<IconTrashOutlineRegular size={16} />}
              disabled={!hasAsset}
              onClick={() => { onDelete(asset) }}
            >
              <span className={css.secondaryLabel}>{t('canvas.actionDelete')}</span>
            </Button>
            <button
              type='button'
              className={css.ghostAction}
              aria-pressed={asset.favorite}
              aria-label={asset.favorite ? t('canvas.actionUnfavorite') : t('canvas.actionFavorite')}
              title={asset.favorite ? t('canvas.actionUnfavorite') : t('canvas.actionFavorite')}
              aria-busy={favoritePending}
              disabled={favoritePending || !hasAsset}
              onClick={() => { onToggleFavorite(asset, !asset.favorite) }}
            >
              <FavoriteHeart active={asset.favorite} />
            </button>
            <Button
              variant='outline'
              size='sm'
              icon={copy === 'succeeded' ? <IconCheckOutlineRegular size={16} /> : <IconCopyOutlineRegular size={16} />}
              aria-busy={copy === 'pending'}
              disabled={copy === 'pending'}
              aria-label={t('canvas.copySource', { index: asset.index })}
              title={copy === 'succeeded' ? t('canvas.copySucceeded') : copy === 'pending' ? t('canvas.actionCopying') : t('canvas.actionCopyPrompt')}
              onClick={copyPrompt}
            >
              <span className={css.secondaryLabel}>{t('canvas.actionCopyPrompt')}</span>
            </Button>
            <Button
              variant='outline'
              size='sm'
              icon={<IconDownloadOutlineRegular size={16} />}
              disabled={download === 'pending' || !hasAsset}
              aria-label={download === 'pending' ? t('canvas.actionDownloading') : t('canvas.actionDownload')}
              title={download === 'pending' ? t('canvas.actionDownloading') : t('canvas.actionDownload')}
              onClick={downloadOriginal}
            >
              <span className={css.secondaryLabel}>{download === 'pending' ? t('canvas.actionDownloading') : t('canvas.actionDownload')}</span>
            </Button>
          </div>
          <div className={css.actionGroup}>
            <Button
              variant='outline'
              size='sm'
              icon={<IconRefreshOutlineRegular size={16} />}
              disabled={regenerateBlockedReason !== undefined}
              aria-label={t('canvas.actionRegenerate')}
              title={regenerateBlockedReason ?? t('canvas.actionRegenerate')}
              onClick={() => { onRegenerate(asset) }}
            >
              <span className={css.regenerateLabel}>{t('canvas.actionRegenerate')}</span>
            </Button>
            <Button
              variant='outline'
              size='sm'
              icon={<IconSlidersTwoOutlineRegular size={16} />}
              aria-label={props.reuseLabel}
              title={props.reuseLabel}
              onClick={props.onReuse}
            >
              <span className={css.reuseLabel}>{props.reuseLabel}</span>
            </Button>
            <Button
              variant='primary'
              size='sm'
              icon={<IconEditOutlineRegular size={16} />}
              aria-label={t('canvas.actionContinue')}
              title={t('canvas.actionContinue')}
              onClick={() => { onContinue(asset) }}
            >
              <span className={css.continueLabel}>{t('canvas.actionContinue')}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** 保存状态占位是否为进行中（spinner 而非警示）。 */
function busySaveOf(save: SaveStatus): boolean {
  return save === 'none' || save === 'fetching' || save === 'deleting'
}

/** 底栏保存状态的词典键（七态封闭映射）。 */
function saveStatusKeyOf(save: SaveStatus): CanvasLocaleKey {
  switch (save) {
    case 'none': return 'canvas.saveNone'
    case 'fetching': return 'canvas.saveFetching'
    case 'saved': return 'canvas.saveSaved'
    case 'failed': return 'canvas.saveFailed'
    case 'expired': return 'canvas.saveExpired'
    case 'deleting': return 'canvas.saveDeleting'
    case 'deleted': return 'canvas.saveDeleted'
  }
}

/**
 * 触发浏览器下载：对象 URL 用后即收（与 AssetDetail 同法）；`download` 名来自
 * Host 安全生成的 content-disposition（读取层已校验）。
 * @param payload - the download-variant payload.
 */
function triggerDownload(payload: CreativeFilePayload): void {
  const url = URL.createObjectURL(payload.blob)
  const anchor = document.createElement('a')
  anchor.href = url
  if (payload.downloadName !== null) anchor.download = payload.downloadName
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

/** alt 文案：提示词按码点安全截断，不回显超长值。 */
function altTextOf(prompt: string): string {
  const codepoints = Array.from(prompt)
  if (codepoints.length <= ALT_MAX_CODEPOINTS) return prompt
  return `${codepoints.slice(0, ALT_MAX_CODEPOINTS).join('')}…`
}

/** 创建时间的本地展示（YYYY/MM/DD HH:mm；无效值留空，schema 已验证形状）。 */
function formatDateTimeOf(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
