/**
 * 创作台图库页组装（画板 C；§1.5、§1.6）：筛选栏（全部 / 已收藏分段 + 已
 * 加载计数 + 字面量搜索）、状态区（加载骨架 / 失败重试 / 三种空态区分）与
 * 受控作品网格、加载更多入口及异步结论播报区。数据与动作全部来自
 * {@linkcode useGallery}；详情、参考图选择与删除确认由接线方经回调与失效
 * 通知注入（详情弹层、删除弹层与参考图草稿不在本组件实现）。前置条件：
 * 挂载点处于 kit `KitLocaleProvider` 内（加载骨架使用 kit `DataState`）。
 * @module
 */
import type { ChangeEvent, KeyboardEvent, ReactNode } from 'react'
import { Button, SegmentedTabs, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { IconSearchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState } from '@yootun/dsh-client-ui-kit'
import type { EmployeeObservable } from './WorkbenchPage.tsx'
import type { CreativeAssetId } from './schema.ts'
import type { GalleryTranslate } from './gallery-locales.ts'
import { useGallery, type GalleryInvalidationSource } from './use-gallery.ts'
import { GalleryGrid, type GalleryGridSelection } from './GalleryGrid.tsx'
import css from './gallery.module.css'

export interface GalleryPageProps {
  /** 图库单元 translate（键集为 `gallery-locales.ts` 的事实源）。 */
  t: GalleryTranslate
  /** 员工读面；缺省（测试替身未提供）与未解析同样按未加载骨架呈现。 */
  employee?: EmployeeObservable | undefined
  /** 搜索输入防抖间隔（毫秒）；测试注入，生产走 hook 缺省值。 */
  debounceMs?: number | undefined
  /** 删除失效通知源（接线方删除完成后推送对应作品 ID）。 */
  invalidations?: GalleryInvalidationSource | undefined
  /** 受控选择面（参考图选择模式）；缺省为浏览模式。 */
  selection?: GalleryGridSelection | undefined
  /** 打开作品详情（浏览模式点卡；详情弹层归接线方）。 */
  onOpenDetail(assetId: CreativeAssetId, item: import('./schema.ts').CreativeGalleryItem): void
}

/** 筛选分段值。 */
type GalleryFilterTab = 'all' | 'favorites'

/**
 * Render the gallery tab: toolbar, state region (loading skeleton, failure
 * with retry, three distinct empty kinds) and the controlled grid.
 * @param props.t - gallery translate helper.
 * @param props.employee - the trusted employee read face, when provided.
 * @param props.debounceMs - search debounce override for tests.
 * @param props.invalidations - deletion invalidation source.
 * @param props.selection - controlled selection face for reference picking.
 * @param props.onOpenDetail - asset-detail callback for browse mode.
 * @returns the gallery region element.
 */
export function GalleryPage(props: GalleryPageProps): ReactNode {
  const { t, employee, debounceMs, invalidations, selection = null, onOpenDetail } = props
  const { state, actions } = useGallery({ employee, debounceMs, invalidations })
  const filterTabs: readonly [SegmentedTab<GalleryFilterTab>, SegmentedTab<GalleryFilterTab>] = [
    { value: 'all', label: t('gallery.filterAll'), id: 'creative-gallery-tab-all', panelId: 'creative-gallery-panel-all' },
    { value: 'favorites', label: t('gallery.filterFavorites'), id: 'creative-gallery-tab-favorites', panelId: 'creative-gallery-panel-favorites' },
  ]
  const onSearchChange = (event: ChangeEvent<HTMLInputElement>): void => {
    actions.setQueryInput(event.target.value)
  }
  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') actions.clearSearch()
  }
  const failureText = state.failure === null
    ? ''
    : state.failure.detail !== undefined && state.failure.detail.trim() !== ''
      ? state.failure.detail
      : state.failure.code === 'CREATIVE_STORE_INVALID'
        ? t('gallery.storeInvalid')
        : t('gallery.loadFailed')
  return (
    <section className={css.galleryRegion} aria-label={t('gallery.regionLabel')}>
      <div className={css.toolbar}>
        <SegmentedTabs
          items={filterTabs}
          value={state.filter.favoriteOnly ? 'favorites' : 'all'}
          onChange={value => { actions.setFavoriteOnly(value === 'favorites') }}
          label={t('gallery.regionLabel')}
          size='sm'
          className={css.toolbarTabs}
        />
        <span className={css.countLine}>{t('gallery.countLoaded', { count: state.viewItems.length })}</span>
        <div className={css.searchBox}>
          <span className={css.searchIcon} aria-hidden='true'><IconSearchOutlineRegular size={14} /></span>
          <input
            type='search'
            className={css.searchInput}
            value={state.queryInput}
            aria-label={t('gallery.searchLabel')}
            placeholder={t('gallery.searchPlaceholder')}
            onChange={onSearchChange}
            onKeyDown={onSearchKeyDown}
          />
          {state.queryInput !== '' && (
            <button
              type='button'
              className={css.searchClear}
              aria-label={t('gallery.searchClear')}
              onClick={() => { actions.clearSearch() }}
            >
              ×
            </button>
          )}
        </div>
      </div>
      {state.phase === 'loading'
        ? <DataState state='loading' shape='block' />
        : state.phase === 'failed'
          ? (
              <div className={css.loadError} role='alert'>
                <p className={css.loadErrorTitle}>{failureText}</p>
                <Button variant='outline' onClick={() => { actions.reload() }}>{t('gallery.retry')}</Button>
              </div>
            )
          : state.viewItems.length === 0
            ? <EmptyState t={t} filter={state.filter} />
            : (
                <>
                  <GalleryGrid
                    t={t}
                    items={state.viewItems}
                    favoritePending={state.favoritePending}
                    selection={selection}
                    onOpenDetail={onOpenDetail}
                    onToggleFavorite={actions.setFavorite}
                  />
                  {state.nextCursor !== null && (
                    <div className={css.loadMoreRow}>
                      <button
                        type='button'
                        className={css.loadMoreButton}
                        disabled={state.appending}
                        onClick={() => { actions.loadMore() }}
                      >
                        {state.appending ? t('gallery.loadingMore') : t('gallery.loadMore')}
                      </button>
                      {state.appendFailed && <p className={css.appendFailedNote} role='status'>{t('gallery.appendFailed')}</p>}
                    </div>
                  )}
                </>
              )}
      {/* 异步结论文播报区：礼貌播报、只读一次（内容变化即播报，无视觉占位）。 */}
      <p className={css.announce} role='status' aria-live='polite'>
        {state.notice === null ? '' : t(state.notice.key)}
      </p>
    </section>
  )
}

/** 空态三分支：无搜索词的空图库、无收藏、搜索无匹配，分别表达（§1.5）。 */
function EmptyState(props: { t: GalleryTranslate; filter: { favoriteOnly: boolean; query: string } }): ReactNode {
  const { t, filter } = props
  if (filter.query !== '') {
    return (
      <div className={css.noticeBlock}>
        <p className={css.noticeTitle}>{t('gallery.emptyMatch', { query: filter.query })}</p>
        <p className={css.noticeDetail}>{t('gallery.emptyMatchDetail')}</p>
      </div>
    )
  }
  if (filter.favoriteOnly) {
    return (
      <div className={css.noticeBlock}>
        <p className={css.noticeTitle}>{t('gallery.emptyFavorites')}</p>
        <p className={css.noticeDetail}>{t('gallery.emptyFavoritesDetail')}</p>
      </div>
    )
  }
  return (
    <div className={css.noticeBlock}>
      <p className={css.noticeTitle}>{t('gallery.empty')}</p>
      <p className={css.noticeDetail}>{t('gallery.emptyDetail')}</p>
    </div>
  )
}
