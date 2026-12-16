/**
 * 创作台作品详情单元 locale 词典（AssetDetail / DeleteAssetDialog 场景件；与
 * 页面词典 `./locales.ts` 及其他单元词典键集互不重叠，全部以 `detail.` 前缀
 * 命名）：zh 为键集事实源，en 全量同步（plugin-ui-ux §七）；英文 sentence
 * case。接线方把两本词典按对象展开合并后注册（`{ ...pageZh, ...detailZh }` /
 * en 同法），传入组件的 translate 函数键集只增不减，与本单元的
 * {@linkcode DetailTranslate} 兼容（参数逆变）。业务状态一律有文字，不只靠
 * 颜色；失败原因按稳定错误码映射文案，绝不直出原始错误文本。
 * @module
 */

/** 作品详情单元 zh 词典（键集事实源）。 */
export const detailZh = {
  'detail.dialogLabel': '作品详情',
  'detail.close': '关闭详情',
  'detail.imageLabel': '放大查看原图',
  'detail.imageLoading': '正在加载原图',
  'detail.imageLoadFailed': '原图加载失败',
  'detail.imageRetry': '重新加载',
  'detail.promptLabel': '提示词',
  'detail.metaModel': '模型',
  'detail.metaRatio': '比例',
  'detail.ratioAuto': '自动',
  'detail.metaResolution': '档位',
  'detail.metaSize': '实际尺寸',
  'detail.metaFormat': '格式',
  'detail.metaCreated': '创建时间',
  'detail.metaSlot': '批内序号',
  'detail.slotValue': '第 {index} 张',
  'detail.actionFavorite': '收藏',
  'detail.actionUnfavorite': '取消收藏',
  'detail.actionDownload': '下载原件',
  'detail.actionDownloading': '正在下载',
  'detail.downloadFailed': '下载失败，请重试',
  'detail.actionReuse': '复用参数',
  'detail.actionContinue': '继续创作',
  'detail.actionDelete': '删除作品',
  'detail.loadFailed': '详情加载失败',
  'detail.assetNotFound': '作品不存在或已被删除',
  'detail.storeInvalid': '本机图库索引异常，需要修复后才能读取',
  'detail.retry': '重试',
  'detail.loading': '正在加载详情',
  'detail.deleteDialogTitle': '删除这张图片？',
  'detail.deleteDialogClose': '关闭删除确认',
  'detail.deleteScope': '将从本机图库移除「{title}」的记录、原图和缩略图。此操作无法撤销，不影响已下载的副本、其他作品和远端任务。',
  'detail.deleteConfirm': '确认删除',
  'detail.deleteCancel': '取消',
  'detail.deletePending': '正在删除',
  'detail.deleteFailed': '文件删除未完成，可重试',
} satisfies Record<string, string>

/** 作品详情单元词典键集。 */
export type DetailLocaleKey = keyof typeof detailZh

/** 作品详情单元 en 词典（与 zh 键集全量同步）。 */
export const detailEn: Record<DetailLocaleKey, string> = {
  'detail.dialogLabel': 'Asset details',
  'detail.close': 'Close details',
  'detail.imageLabel': 'Enlarge the original image',
  'detail.imageLoading': 'Loading the original image',
  'detail.imageLoadFailed': 'The original image failed to load',
  'detail.imageRetry': 'Reload',
  'detail.promptLabel': 'Prompt',
  'detail.metaModel': 'Model',
  'detail.metaRatio': 'Ratio',
  'detail.ratioAuto': 'Auto',
  'detail.metaResolution': 'Resolution',
  'detail.metaSize': 'Actual size',
  'detail.metaFormat': 'Format',
  'detail.metaCreated': 'Created',
  'detail.metaSlot': 'Slot',
  'detail.slotValue': 'Image {index} in the batch',
  'detail.actionFavorite': 'Favorite',
  'detail.actionUnfavorite': 'Unfavorite',
  'detail.actionDownload': 'Download original',
  'detail.actionDownloading': 'Downloading',
  'detail.downloadFailed': 'The download failed. Try again.',
  'detail.actionReuse': 'Reuse parameters',
  'detail.actionContinue': 'Continue creating',
  'detail.actionDelete': 'Delete asset',
  'detail.loadFailed': 'Details failed to load',
  'detail.assetNotFound': 'The asset does not exist or has been deleted',
  'detail.storeInvalid': 'The local gallery index is damaged and needs repair before it can be read',
  'detail.retry': 'Retry',
  'detail.loading': 'Loading details',
  'detail.deleteDialogTitle': 'Delete this image?',
  'detail.deleteDialogClose': 'Close the delete confirmation',
  'detail.deleteScope': 'This removes the record, the original image, and the thumbnail of “{title}” from the local gallery. This cannot be undone; downloaded copies, other assets, and remote tasks are unaffected.',
  'detail.deleteConfirm': 'Delete',
  'detail.deleteCancel': 'Cancel',
  'detail.deletePending': 'Deleting',
  'detail.deleteFailed': 'The files were not fully deleted. Try again.',
}

/** 详情组件的翻译函数形态（slots inject 传入；带参数替换）。 */
export type DetailTranslate = (key: DetailLocaleKey, values?: Record<string, string | number>) => string
