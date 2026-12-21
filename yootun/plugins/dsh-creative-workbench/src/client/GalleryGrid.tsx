/**
 * 创作台图库作品网格（画板 C 作品卡；§1.5、§3.7）：受控渲染一张摘要列表——
 * 数据、收藏状态与选择状态全部来自 props，组件不持有业务状态、不发 Host
 * 请求。职责分界——
 *
 * - 卡片是 `li`，内部「打开作品」与「收藏」是两个并列按钮（禁止嵌套按钮；
 *   收藏归属卡片本身，详情与选择都经回调交接线方执行）。
 * - 选择模式由 `selection` 注入驱动：图片按钮变为受控切换（`aria-pressed`、
 *   `data-selected` 与「已选择」徽标表达，不只靠颜色）；接线方据此实现参考
 *   图选择（参考图草稿、确认动作归调用方，本组件不实现）。
 * - 缩略图经 {@linkcode GalleryThumb} 进入视口后才读取（IntersectionObserver；
 *   不支持时立即读取），只读 `thumb` 变体，禁止全量原图预载；对象 URL 由
 *   `useCreativeImage` 在卸载或替换时回收。缩略图可拖入提示词（1221 拖入引
 *   用实施单：内部拖放载荷携带图库作品 ID，`drop` 侧入库后 Host 归属裁决）。
 * - 收藏在途按钮禁用；触屏基线触达 ≥44px；业务状态有文字，不只靠颜色。
 * @module
 */
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { IconLoadingOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { CreativeAssetId, CreativeGalleryItem } from './schema.ts'
import { setPromptDropPayload } from './drop-source.ts'
import type { GalleryTranslate } from './gallery-locales.ts'
import { useCreativeImage } from './use-creative-image.ts'
import { FavoriteHeart } from './FavoriteHeart.tsx'
import css from './gallery.module.css'

/** 受控选择面（参考图选择等调用方持有选中集合）。 */
export interface GalleryGridSelection {
  /** 当前选中的作品 ID 集合（引用变化驱动重渲染）。 */
  readonly selected: ReadonlySet<string>
  /** 切换一件作品的选中态。 */
  onToggle(assetId: CreativeAssetId): void
}

export interface GalleryGridProps {
  /** 图库单元 translate（键集为 `gallery-locales.ts` 的事实源）。 */
  t: GalleryTranslate
  /** 显示的作品摘要列表（收藏覆盖已合并；顺序即分页顺序）。 */
  items: readonly CreativeGalleryItem[]
  /** 收藏写在途的作品（按钮禁用）。 */
  favoritePending: ReadonlySet<CreativeAssetId>
  /** 选择模式注入；`null` 为浏览模式（点卡打开详情）。 */
  selection: GalleryGridSelection | null
  /** 打开作品详情（浏览模式点卡；详情弹层归接线方）。 */
  onOpenDetail(assetId: CreativeAssetId, item: import('./schema.ts').CreativeGalleryItem): void
  /** 设置收藏目标值（目标值为当前显示值的反值）。 */
  onToggleFavorite(assetId: CreativeAssetId, favorite: boolean): void
}

/** 由 ISO 时间戳派生卡片的月/日数字（schema 已验证形状；无效值退化为 0）。 */
function cardDayOf(createdAt: string): { month: number; day: number } {
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) return { month: 0, day: 0 }
  return { month: date.getMonth() + 1, day: date.getDate() }
}

/**
 * Render the controlled gallery grid: one card per asset summary with a
 * parallel detail/select button and favorite button.
 * @param props.t - gallery translate helper.
 * @param props.items - the displayed asset summaries.
 * @param props.favoritePending - assets with an in-flight favorite write.
 * @param props.selection - controlled selection face, or null for browse mode.
 * @param props.onOpenDetail - asset-detail callback (browse mode).
 * @param props.onToggleFavorite - set-favorite callback.
 * @returns the grid element.
 */
export function GalleryGrid(props: GalleryGridProps): ReactNode {
  const { t, items, favoritePending, selection, onOpenDetail, onToggleFavorite } = props
  return (
    <ul className={css.grid} role='list' aria-label={t('gallery.gridLabel')}>
      {items.map(item => (
        <GalleryCard
          key={item.assetId}
          t={t}
          item={item}
          favoritePending={favoritePending.has(item.assetId)}
          selection={selection}
          onOpenDetail={onOpenDetail}
          onToggleFavorite={onToggleFavorite}
        />
      ))}
    </ul>
  )
}

/** 单张作品卡：图按钮（详情或选择切换）+ 元数据行 + 并列收藏按钮。 */
function GalleryCard(props: {
  t: GalleryTranslate
  item: CreativeGalleryItem
  favoritePending: boolean
  selection: GalleryGridSelection | null
  onOpenDetail(assetId: CreativeAssetId, item: import('./schema.ts').CreativeGalleryItem): void
  onToggleFavorite(assetId: CreativeAssetId, favorite: boolean): void
}): ReactNode {
  const { t, item, favoritePending, selection, onOpenDetail, onToggleFavorite } = props
  const { month, day } = cardDayOf(item.createdAt)
  const selected = selection?.selected.has(item.assetId) === true
  const imageLabel = selection === null
    ? t('gallery.openDetail', { month, day })
    : selected
      ? t('gallery.unselect')
      : t('gallery.select')
  return (
    <li
      className={css.card}
      data-asset-id={item.assetId}
      data-selected={selected ? '' : undefined}
    >
      {selected && <span className={css.selectedBadge} aria-hidden='true'>{t('gallery.selectedBadge')}</span>}
      <button
        type='button'
        className={css.cardImage}
        aria-pressed={selection === null ? undefined : selected}
        aria-label={imageLabel}
        onClick={() => {
          if (selection !== null) selection.onToggle(item.assetId)
          else onOpenDetail(item.assetId, item)
        }}
      >
        <GalleryThumb t={t} assetId={item.assetId} dragAssetId={item.assetId} />
      </button>
      <div className={css.cardCaption}>
        <span className={css.cardModel} title={item.modelLabel}>{item.modelLabel}</span>
        <strong className={css.cardTitle} title={item.title}>{item.title}</strong>
      </div>
      <p className={css.cardMeta}>
        <span className={css.cardSize}>{t('gallery.cardSize', { width: item.width, height: item.height })}</span>
        <span className={css.cardDate}>{t('gallery.cardDate', { month, day })}</span>
      </p>
      <div className={css.cardActions}>
        <button
          type='button'
          className={css.favoriteButton}
          aria-pressed={item.favorite}
          aria-label={item.favorite ? t('gallery.unfavorite') : t('gallery.favorite')}
          disabled={favoritePending}
          onClick={() => { onToggleFavorite(item.assetId, !item.favorite) }}
        >
          {favoritePending
            ? <span className={css.favoriteSpin} aria-hidden='true'><IconLoadingOutlineRegular size={14} /></span>
            : <FavoriteHeart active={item.favorite} />}
        </button>
      </div>
    </li>
  )
}

/**
 * 缩略图懒加载占位：进入视口（含 rootMargin 预读带）后才挂载读取组件；
 * `IntersectionObserver` 不可用的环境立即读取。`dragAssetId` 提供时缩略图可
 * 拖入提示词（内部拖放载荷，见 {@linkcode setPromptDropPayload}）；缺省时显
 * 式禁拖——`img` 默认可拖会向放置目标投递对象 URL 文本。
 * @param props.t - gallery translate helper.
 * @param props.assetId - the asset whose thumb variant to load.
 * @param props.dragAssetId - the asset id carried as the drag payload; omit to disable dragging.
 * @returns the placeholder or loaded thumbnail.
 */
export function GalleryThumb(props: { t: GalleryTranslate; assetId: CreativeAssetId; dragAssetId?: CreativeAssetId | undefined }): ReactNode {
  const holderRef = useRef<HTMLSpanElement | null>(null)
  const [inView, setInView] = useState(false)
  useEffect(() => {
    const node = holderRef.current
    if (node === null) return undefined
    if (typeof IntersectionObserver !== 'function') {
      setInView(true)
      return undefined
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setInView(true)
        observer.disconnect()
      }
    }, { rootMargin: '240px' })
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [])
  if (!inView) return <span ref={holderRef} className={css.thumbPending} aria-hidden='true' />
  return <LoadedThumb t={props.t} assetId={props.assetId} dragAssetId={props.dragAssetId} />
}

/** 已放行的缩略图：受控读取 `thumb` 变体（URL 生命周期归 useCreativeImage）。 */
function LoadedThumb(props: { t: GalleryTranslate; assetId: CreativeAssetId; dragAssetId?: CreativeAssetId | undefined }): ReactNode {
  const { t, assetId, dragAssetId } = props
  const state = useCreativeImage({ assetId, variant: 'thumb' })
  if (state.kind === 'ready') {
    return dragAssetId !== undefined
      ? (
          <img
            className={css.thumb}
            src={state.url}
            alt=''
            decoding='async'
            onDragStart={event => { onThumbDragStart(event, dragAssetId) }}
          />
        )
      : <img className={css.thumb} src={state.url} alt='' decoding='async' draggable={false} />
  }
  if (state.kind === 'loading') {
    return (
      <span className={css.thumbSpin} aria-hidden='true'>
        <IconLoadingOutlineRegular size={16} />
        <span className={css.visuallyHidden}>{t('gallery.thumbLoading')}</span>
      </span>
    )
  }
  if (state.kind === 'failed') return <span className={css.thumbFailed}>{t('gallery.thumbFailed')}</span>
  return null
}

/**
 * 作品缩略图拖拽源（1221 拖入引用实施单）：写入内部拖放载荷（可信图库作品
 * ID，`drop` 侧入库后 Host 归属裁决；`text/plain` 置空与载荷写入同在
 * {@linkcode setPromptDropPayload} 统一入口）。
 * @param event - the dragstart event.
 * @param assetId - the asset to carry as the payload.
 */
function onThumbDragStart(event: DragEvent<HTMLImageElement>, assetId: CreativeAssetId): void {
  if (event.dataTransfer === null) return
  setPromptDropPayload(event.dataTransfer, [{ kind: 'gallery', assetId }])
}
