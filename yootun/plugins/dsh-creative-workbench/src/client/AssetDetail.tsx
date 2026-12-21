/**
 * 创作台作品详情弹层（画板 D；§1.5 详情展示、U09/U10/U12 与 H11/H12 的组件
 * 行为）：按 assetId 经真实读取层取详情，渲染原图、可复用参数、完整提示词与
 * 动作行。职责分界——
 *
 * - 读取：{@linkcode useAssetDetail} 代次隔离；失败按稳定码分文案（作品不存在
 *   / 索引损坏 / 通用）并给重试；加载失败不妨碍关闭。
 * - 原图：{@linkcode useCreativeImage} 只按需读 `original` 变体（单张详情，
 *   不预载列表原图）；对象 URL 生命周期归 hook；失败行内可重试。
 * - 放大：复用 {@linkcode ImagePreview}；打开时详情层键盘监听让位（焦点陷阱
 *   不叠加，§3.7），预览层关闭与「查看详情」都回详情。
 * - 下载：`download` 变体单飞，Host 安全文件名进 `a[download]`，对象 URL 用后
 *   即收；失败行内可重试；切作品或卸载后迟到响应不落地。
 * - 收藏、复用参数与继续创作都是回调：收藏显示值由主页列表驱动（失败回滚与
 *   播报归主页），复用 / 继续创作的草稿覆盖确认与回填由主页处理，本组件不写
 *   草稿、不发起创建（U10）。
 * - 删除：入口打开 {@linkcode DeleteAssetDialog}；确认执行单飞
 *   `deleteCreativeAsset`（confirm 固定 true），失败确认框保持可重试，成功
 *   回调 onDeleted（主页清理图库列表、历史与草稿引用）并关闭详情（U12）。
 * - 布局：桌面（≥880px 视口）图文分区——图区等比 contain 完整显示原图，信息
 *   区标题、元数据与完整提示词在独立滚动区内，操作行固定在信息区底部（长文本
 *   不挤出关闭与操作按钮）；窄视口顺排（图上文下），详情体整体滚动。
 * - 焦点：打开时聚焦关闭按钮，卸载恢复触发器；Tab 层内循环；Esc 关闭——预览
 *   层与删除确认打开期间由对应层独占键盘。窄容器动作换行、触屏触达 ≥44px。
 * @module
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  IconCloseOutlineRegular,
  IconLoadingOutlineRegular,
  IconWarningTriangleOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  deleteCreativeAsset,
  fetchCreativeFile,
  type CreativeFilePayload,
} from './api.ts'
import type { CreativeAssetDetail, CreativeAssetId, CreativeImageMime, CreativeModelOption } from './schema.ts'
import { setPromptDropPayload } from './drop-source.ts'
import type { DetailTranslate } from './detail-locales.ts'
import type { ResultTranslate } from './result-locales.ts'
import type { ResultSlotRef } from './ResultGrid.tsx'
import { ImagePreview } from './ImagePreview.tsx'
import { DeleteAssetDialog, clipCodepointsOf } from './DeleteAssetDialog.tsx'
import { useAssetDetail } from './use-asset-detail.ts'
import { useCreativeImage } from './use-creative-image.ts'
import css from './detail.module.css'

/** 详情标题的安全截断上限（码点；与 Host 近史标题同法：首个非空行）。 */
const DETAIL_TITLE_MAX_CODEPOINTS = 80

export interface AssetDetailProps {
  /** 详情单元 translate。 */
  t: DetailTranslate
  /** 预览层 translate（result 词典；放大层 {@linkcode ImagePreview} 消费）。 */
  previewT: ResultTranslate
  /** 详情目标作品（变化时重读并重置全部从属状态）。 */
  assetId: CreativeAssetId
  /** bootstrap 的可显示模型档案（解析模型显示名；缺省或未命中显示 modelId）。 */
  models?: readonly CreativeModelOption[] | undefined
  /** 收藏显示值（主页列表为准）；缺省用详情读取值。 */
  favorite?: boolean | undefined
  /** 收藏写在途（主页 favoritePending；按钮禁用）。 */
  favoritePending?: boolean | undefined
  /** 设置收藏目标值（主页执行并同步列表；失败回滚与播报归主页）。 */
  onToggleFavorite(assetId: CreativeAssetId, favorite: boolean): void
  /** 复用参数（主页回填草稿：提示词、模型与兼容参数，清空参考、数量 1、确认覆盖）。 */
  onReuse(detail: CreativeAssetDetail): void
  /** 继续创作（主页在复用基础上把本作品作为唯一参考；绝不自动生成）。 */
  onContinue(detail: CreativeAssetDetail): void
  /** 删除成功（主页清理图库列表、历史引用与草稿引用）。 */
  onDeleted(assetId: CreativeAssetId): void
  /** 关闭详情（Esc、关闭按钮；删除成功后本组件也回调它）。 */
  onClose(): void
}

/**
 * Render the asset-detail modal layer. See the module contract.
 * @param props.t - detail translate helper.
 * @param props.previewT - result translate helper for the preview layer.
 * @param props.assetId - the asset being inspected.
 * @param props.models - model options for display-name resolution.
 * @param props.favorite - favorite display value from the host page list.
 * @param props.favoritePending - whether the host page has a favorite write in flight.
 * @param props.onToggleFavorite - set-favorite callback owned by the host page.
 * @param props.onReuse - reuse-parameters callback owned by the host page.
 * @param props.onContinue - continue-creating callback owned by the host page.
 * @param props.onDeleted - deletion-completed notification owned by the host page.
 * @param props.onClose - dismiss callback owned by the opener.
 * @returns the portal element.
 */
export function AssetDetail(props: AssetDetailProps): ReactNode {
  const {
    t,
    previewT,
    assetId,
    models,
    favorite,
    favoritePending = false,
    onToggleFavorite,
    onReuse,
    onContinue,
    onDeleted,
    onClose,
  } = props
  const [detailRetry, setDetailRetry] = useState(0)
  const detailState = useAssetDetail(assetId, detailRetry)
  const detail = detailState.kind === 'ready' ? detailState.detail : null
  const [imageAttempt, setImageAttempt] = useState(0)
  const image = useCreativeImage({ assetId: detail?.assetId ?? null, variant: 'original' }, imageAttempt)
  // 放大层与删除确认互斥使用详情层键盘（同一时刻恰有一层监听 Esc / Tab）。
  const [zoomed, setZoomed] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deletePending, setDeletePending] = useState(false)
  const [deleteFailed, setDeleteFailed] = useState(false)
  const [download, setDownload] = useState<'idle' | 'pending' | 'failed'>('idle')
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)
  // 动作代次：切换作品或卸载使在途下载 / 删除响应失效（迟到不落地）。
  const downloadSeqRef = useRef(0)
  const deleteSeqRef = useRef(0)

  // 焦点进出只随挂载执行一次：打开前元素（列表触发器）在卸载时恢复。
  useEffect(() => {
    const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    return () => { restore?.focus() }
  }, [])

  // 详情层键盘独占：放大层或删除确认打开期间让位（它们各自监听 Esc / Tab）。
  useEffect(() => {
    if (zoomed || deleteOpen) return undefined
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
        return
      }
      if (event.key === 'Tab') cycleFocusWithin(dialogRef.current, event)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [deleteOpen, onClose, zoomed])

  // 切换作品：关闭从属交互与动作状态；在途响应由代次递增失效。卸载时 cleanup
  // 同样递增代次：关闭详情后在途下载 / 删除响应一律不落地（迟到成功不创建
  // 对象 URL、不触发下载，迟到失败不写状态；与 use-creative-image 同法）。
  useEffect(() => {
    setZoomed(false)
    setDeleteOpen(false)
    setDeletePending(false)
    setDeleteFailed(false)
    setDownload('idle')
    setImageAttempt(0)
    setDetailRetry(0)
    downloadSeqRef.current += 1
    deleteSeqRef.current += 1
    return () => {
      downloadSeqRef.current += 1
      deleteSeqRef.current += 1
    }
  }, [assetId])

  const openDelete = useCallback((): void => {
    setDeleteFailed(false)
    setDeleteOpen(true)
  }, [])

  const cancelDelete = useCallback((): void => {
    setDeleteOpen(false)
  }, [])

  // 放大层回调引用稳定：ImagePreview 的键盘 effect 以这些回调为依赖，
  // 内联箭头会在每次渲染重装监听并提前恢复焦点。
  const closeZoom = useCallback((): void => {
    setZoomed(false)
  }, [])

  const confirmDelete = useCallback((): void => {
    if (deletePending) return
    const seq = deleteSeqRef.current + 1
    deleteSeqRef.current = seq
    setDeleteFailed(false)
    setDeletePending(true)
    void (async () => {
      try {
        const result = await deleteCreativeAsset(assetId)
        if (deleteSeqRef.current !== seq) return
        setDeletePending(false)
        onDeleted(result.assetId)
        onClose()
      } catch {
        if (deleteSeqRef.current !== seq) return
        setDeletePending(false)
        setDeleteFailed(true)
      }
    })()
  }, [assetId, deletePending, onClose, onDeleted])

  // 删除失败焦点归还：确认按钮在途禁用使浏览器立即失焦（disabled 元素不承
  // 载焦点，焦点落 body），失败态确认按钮恢复可用即重试入口——把焦点归还
  // 到它，不留在 body。用户在在途窗口已把焦点移到别处时不抢。
  useEffect(() => {
    if (!deleteFailed) return
    if (document.activeElement !== document.body) return
    const confirmButton = document.querySelector<HTMLButtonElement>(`button.${css.deleteConfirm}`)
    if (confirmButton === null || confirmButton.disabled) return
    confirmButton.focus()
  }, [deleteFailed])

  const downloadOriginal = useCallback((): void => {
    if (download === 'pending') return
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
  }, [assetId, download])

  const favoriteShown = favorite ?? detail?.favorite ?? false

  let body: ReactNode
  if (detailState.kind === 'loading') {
    body = (
      <div className={css.detailPending} role='status'>
        <span className={css.detailSpin} aria-hidden='true'><IconLoadingOutlineRegular size={16} /></span>
        <span>{t('detail.loading')}</span>
      </div>
    )
  } else if (detailState.kind === 'failed') {
    const failureText = detailState.failure.code === 'CREATIVE_ASSET_NOT_FOUND'
      ? t('detail.assetNotFound')
      : detailState.failure.code === 'CREATIVE_STORE_INVALID'
        ? t('detail.storeInvalid')
        : t('detail.loadFailed')
    body = (
      <div className={css.detailLoadError}>
        <p className={css.detailLoadErrorText} role='alert'>{failureText}</p>
        <button type='button' className={css.detailToolButton} onClick={() => { setDetailRetry(value => value + 1) }}>
          {t('detail.retry')}
        </button>
      </div>
    )
  } else {
    const shown = detailState.detail
    const modelLabel = models?.find(option => option.modelId === shown.settings.model)?.displayName ?? shown.settings.model
    const ratioLabel = shown.settings.ratio === null ? t('detail.ratioAuto') : shown.settings.ratio
    body = (
      <div className={css.detailSplit}>
        <div className={css.detailFigure}>
          {imageBodyOf(t, image, detail?.assetId ?? assetId, () => { setImageAttempt(value => value + 1) }, () => { setZoomed(true) })}
        </div>
        <div className={css.detailAside}>
          <div className={css.detailAsideScroll}>
            <h3 className={css.detailHeading} data-testid='detail-title'>
              {titleOf(shown.prompt, DETAIL_TITLE_MAX_CODEPOINTS)}
            </h3>
            <dl className={css.detailMeta}>
              <MetaItem t={t} labelKey='detail.metaModel' value={modelLabel} />
              <MetaItem t={t} labelKey='detail.metaRatio' value={ratioLabel} />
              <MetaItem t={t} labelKey='detail.metaResolution' value={shown.settings.resolution} />
              <MetaItem t={t} labelKey='detail.metaFormat' value={formatLabelOf(shown.mime)} />
              <MetaItem t={t} labelKey='detail.metaSize' value={`${String(shown.width)} × ${String(shown.height)}`} />
              <MetaItem t={t} labelKey='detail.metaCreated' value={formatDateTimeOf(shown.createdAt)} />
              <MetaItem t={t} labelKey='detail.metaSlot' value={t('detail.slotValue', { index: shown.index })} />
            </dl>
            <div className={css.detailPromptBlock}>
              <h4 className={css.detailPromptLabel}>{t('detail.promptLabel')}</h4>
              <p className={css.detailPrompt}>{shown.prompt}</p>
            </div>
          </div>
          {download === 'failed' && <p className={css.detailActionNote} role='status'>{t('detail.downloadFailed')}</p>}
          <div className={css.detailActions}>
            <button type='button' className={css.detailDeleteAction} onClick={openDelete}>
              {t('detail.actionDelete')}
            </button>
            <div className={css.detailSecondaryActions}>
              <button
                type='button'
                className={css.detailFavorite}
                aria-pressed={favoriteShown}
                aria-label={favoriteShown ? t('detail.actionUnfavorite') : t('detail.actionFavorite')}
                disabled={favoritePending}
                onClick={() => { onToggleFavorite(shown.assetId, !favoriteShown) }}
              >
                {favoritePending
                  ? <span className={css.detailFavoriteSpin} aria-hidden='true'><IconLoadingOutlineRegular size={14} /></span>
                  : null}
                <span>{favoriteShown ? t('detail.actionUnfavorite') : t('detail.actionFavorite')}</span>
              </button>
              <Button
                variant='outline'
                size='sm'
                disabled={download === 'pending'}
                onClick={downloadOriginal}
              >
                {download === 'pending' ? t('detail.actionDownloading') : t('detail.actionDownload')}
              </Button>
              <Button variant='outline' size='sm' onClick={() => { onReuse(shown) }}>
                {t('detail.actionReuse')}
              </Button>
              <Button variant='primary' size='sm' onClick={() => { onContinue(shown) }}>
                {t('detail.actionContinue')}
              </Button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={dialogRef}
      className={css.detailLayer}
      role='dialog'
      aria-modal='true'
      aria-label={t('detail.dialogLabel')}
    >
      <div className={css.detailMask} aria-hidden='true' onMouseDown={props.onClose} />
      {/* data-state：ready 态桌面分栏需要卡片满高（图区 contain 的高度基准）；
          读取中 / 失败态无图区，保持内容高度。 */}
      <div className={css.detailCard} data-state={detailState.kind}>
        <div className={css.detailHead}>
          <h2 className={css.detailTitle}>{t('detail.dialogLabel')}</h2>
          <button
            ref={closeRef}
            type='button'
            className={css.detailClose}
            aria-label={t('detail.close')}
            onClick={props.onClose}
          >
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>
        <div className={css.detailBody}>{body}</div>
      </div>
      {zoomed && detail !== null && (
        <ImagePreview
          t={previewT}
          slot={slotRefOf(detail)}
          prompt={detail.prompt}
          onClose={closeZoom}
          onOpenDetail={closeZoom}
        />
      )}
      {deleteOpen && detail !== null && (
        <DeleteAssetDialog
          t={t}
          title={titleOf(detail.prompt, DETAIL_TITLE_MAX_CODEPOINTS)}
          pending={deletePending}
          failed={deleteFailed}
          onConfirm={confirmDelete}
          onCancel={cancelDelete}
        />
      )}
    </div>
  )
}

/** 元数据项（dt/dd 结构；窄容器换行）。 */
function MetaItem(props: { t: DetailTranslate; labelKey: Parameters<DetailTranslate>[0]; value: string }): ReactNode {
  return (
    <div className={css.detailMetaItem}>
      <dt className={css.detailMetaKey}>{props.t(props.labelKey)}</dt>
      <dd className={css.detailMetaValue}>{props.value}</dd>
    </div>
  )
}

/**
 * 详情大图区：ready 是可放大按钮（可拖入提示词：内部拖放载荷携带本作品 ID，
 * 见 `drop-source.ts`），loading / failed 是状态占位（失败给重试；预览加载
 * 失败不妨碍已知信息与删除操作，§1.5）。
 */
function imageBodyOf(
  t: DetailTranslate,
  image: ReturnType<typeof useCreativeImage>,
  assetId: CreativeAssetId,
  onRetry: () => void,
  onEnlarge: () => void,
): ReactNode {
  if (image.kind === 'ready') {
    return (
      <button
        type='button'
        className={css.detailImageButton}
        aria-label={t('detail.imageLabel')}
        onClick={onEnlarge}
      >
        <img
          className={css.detailImage}
          src={image.url}
          alt=''
          decoding='async'
          onDragStart={event => {
            if (event.dataTransfer === null) return
            setPromptDropPayload(event.dataTransfer, [{ kind: 'gallery', assetId }])
          }}
        />
      </button>
    )
  }
  if (image.kind === 'loading') {
    return (
      <div className={css.detailImagePending} role='status'>
        <span className={css.detailSpin} aria-hidden='true'><IconLoadingOutlineRegular size={16} /></span>
        <span>{t('detail.imageLoading')}</span>
      </div>
    )
  }
  if (image.kind === 'failed') {
    return (
      <div className={css.detailImageFailed}>
        <span className={css.detailImageFailedIcon} aria-hidden='true'>
          <IconWarningTriangleOutlineRegular size={16} />
        </span>
        <span>{t('detail.imageLoadFailed')}</span>
        <button type='button' className={css.detailToolButton} onClick={onRetry}>
          {t('detail.imageRetry')}
        </button>
      </div>
    )
  }
  return null
}

/**
 * 由详情构造预览层槽位引用：详情作品恒为本机已保存，`remote`/`save` 是封闭
 * 联合的已保存语义；{@linkcode ImagePreview} 只消费 `assetId`。
 * @param detail - the ready asset detail.
 * @returns the slot reference for the preview layer.
 */
function slotRefOf(detail: CreativeAssetDetail): ResultSlotRef {
  return {
    runId: detail.runId,
    index: detail.index,
    assetId: detail.assetId,
    remote: 'succeeded',
    save: 'saved',
    errorCode: null,
  }
}

/**
 * 触发浏览器下载：对象 URL 用后即收（同步流程，无需等待）；`download` 名来自
 * Host 安全生成的 content-disposition（读取层已校验非空与无路径段）。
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

/**
 * 标题取提示词首个非空行的安全截断（与 Host 近史标题同法，按码点）。
 * @param prompt - the full prompt text.
 * @param maxCodepoints - the inclusive codepoint limit.
 * @returns the clipped one-line title.
 */
function titleOf(prompt: string, maxCodepoints: number): string {
  const firstNonEmptyLine = prompt.split('\n').find(line => line.trim() !== '') ?? ''
  return clipCodepointsOf(firstNonEmptyLine.trim(), maxCodepoints)
}

/** MIME → 面向用户的格式名（协议全集只有 png / jpeg）。 */
function formatLabelOf(mime: CreativeImageMime): string {
  return mime === 'image/png' ? 'PNG' : 'JPEG'
}

/** 创建时间的本地展示（YYYY/MM/DD HH:mm；无效值留空，schema 已验证形状）。 */
function formatDateTimeOf(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 在容器内循环移动 Tab 焦点（Shift 反向）；容器缺失或无可聚焦控件时放行默认
 * 行为。与 ImagePreview / DeleteAssetDialog 的层内循环同法（场景件各自持有，
 * 暂不抽公共件）。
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
