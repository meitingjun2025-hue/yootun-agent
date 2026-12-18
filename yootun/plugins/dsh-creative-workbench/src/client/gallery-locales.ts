/**
 * 创作台图库单元 locale 词典（GalleryPage / GalleryGrid 场景件；与页面词典
 * `./locales.ts` 键集互不重叠，全部以 `gallery.` 前缀命名，且不占用页面词典
 * 已有的 `gallery.unreleased` / `gallery.unreleasedDetail` 占位键——接线时
 * 由接线方删除占位键后合并）：zh 为键集事实源，en 全量同步（plugin-ui-ux
 * §七）；英文 sentence case。接线方把两本词典按对象展开合并后注册
 * （`{ ...pageZh, ...galleryZh }` / en 同法），传入组件的 translate 函数键集
 * 只增不减，与本单元的 {@linkcode GalleryTranslate} 兼容（参数逆变）。
 * 业务状态一律有文字，不只靠颜色；失败原因按稳定错误码映射，未知码落通用
 * 文案，绝不直出原始错误文本。
 * @module
 */

/** 图库单元 zh 词典（键集事实源）。 */
export const galleryZh = {
  'gallery.regionLabel': '图库',
  'gallery.filterAll': '全部',
  'gallery.filterFavorites': '已收藏',
  'gallery.countLoaded': '已加载 {count} 张',
  'gallery.searchLabel': '搜索提示词',
  'gallery.searchPlaceholder': '搜索提示词',
  'gallery.searchClear': '清除搜索',
  'gallery.gridLabel': '作品列表',
  'gallery.openDetail': '在工作台预览，创建于 {month} 月 {day} 日',
  'gallery.cardDate': '{month} 月 {day} 日',
  'gallery.cardSize': '{width} × {height}',
  'gallery.favorite': '收藏',
  'gallery.unfavorite': '取消收藏',
  'gallery.favoriteFailed': '收藏操作失败，请重试',
  'gallery.select': '选择该作品',
  'gallery.unselect': '取消选择该作品',
  'gallery.selectedBadge': '已选择',
  'gallery.thumbLoading': '正在加载缩略图',
  'gallery.thumbFailed': '缩略图加载失败',
  'gallery.empty': '还没有保存的作品',
  'gallery.emptyDetail': '生成成功并保存后的作品会出现在这里',
  'gallery.emptyFavorites': '还没有收藏的作品',
  'gallery.emptyFavoritesDetail': '在作品上收藏后，会集中显示在这里',
  'gallery.emptyMatch': '没有匹配「{query}」的作品',
  'gallery.emptyMatchDetail': '试试其他关键词，或清除搜索',
  'gallery.loadFailed': '图库加载失败',
  'gallery.storeInvalid': '本机图库索引异常，需要修复后才能读取',
  'gallery.retry': '重试',
  'gallery.loadMore': '加载更多',
  'gallery.loadingMore': '正在加载',
  'gallery.appendFailed': '加载更多失败，请重试',
} satisfies Record<string, string>

/** 图库单元词典键集。 */
export type GalleryLocaleKey = keyof typeof galleryZh

/** 图库单元 en 词典（与 zh 键集全量同步）。 */
export const galleryEn: Record<GalleryLocaleKey, string> = {
  'gallery.regionLabel': 'Gallery',
  'gallery.filterAll': 'All',
  'gallery.filterFavorites': 'Favorites',
  'gallery.countLoaded': '{count} loaded',
  'gallery.searchLabel': 'Search prompts',
  'gallery.searchPlaceholder': 'Search prompts',
  'gallery.searchClear': 'Clear search',
  'gallery.gridLabel': 'Asset list',
  'gallery.openDetail': 'Preview in workspace, created on {month}/{day}',
  'gallery.cardDate': '{month}/{day}',
  'gallery.cardSize': '{width} × {height}',
  'gallery.favorite': 'Favorite',
  'gallery.unfavorite': 'Unfavorite',
  'gallery.favoriteFailed': 'Updating the favorite failed. Try again.',
  'gallery.select': 'Select this asset',
  'gallery.unselect': 'Deselect this asset',
  'gallery.selectedBadge': 'Selected',
  'gallery.thumbLoading': 'Loading thumbnail',
  'gallery.thumbFailed': 'Thumbnail failed to load',
  'gallery.empty': 'No saved assets yet',
  'gallery.emptyDetail': 'Images that generate and save successfully appear here.',
  'gallery.emptyFavorites': 'No favorites yet',
  'gallery.emptyFavoritesDetail': 'Favorites you mark on assets are collected here.',
  'gallery.emptyMatch': 'Nothing matches “{query}”',
  'gallery.emptyMatchDetail': 'Try different keywords, or clear the search.',
  'gallery.loadFailed': 'The gallery failed to load',
  'gallery.storeInvalid': 'The local gallery index is damaged and needs repair before it can be read',
  'gallery.retry': 'Retry',
  'gallery.loadMore': 'Load more',
  'gallery.loadingMore': 'Loading',
  'gallery.appendFailed': 'Loading more failed. Try again.',
}

/** 图库组件的翻译函数形态（slots inject 传入；带参数替换）。 */
export type GalleryTranslate = (key: GalleryLocaleKey, values?: Record<string, string | number>) => string
