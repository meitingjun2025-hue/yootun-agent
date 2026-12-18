/**
 * 创作台内嵌画布单元 locale 词典（StudioCanvas 场景件；与页面词典
 * `./locales.ts` 及其他单元词典键集互不重叠，全部以 `canvas.` 前缀命名）：
 * zh 为键集事实源，en 全量同步（plugin-ui-ux §七）；英文 sentence case。接线
 * 方把词典按对象展开合并后注册（`{ ...pageZh, ...canvasZh }` / en 同法），
 * 传入组件的 translate 函数键集只增不减，与本单元的 {@linkcode CanvasTranslate}
 * 兼容（参数逆变）。业务状态一律有文字，不只靠颜色；失败原因与复制 / 下载
 * 失败落固定文案，绝不直出原始错误文本。
 * @module
 */

/** 画布单元 zh 词典（键集事实源）。 */
export const canvasZh = {
  'canvas.canvasLabel': '作品画布',
  'canvas.imageLoading': '正在加载原图',
  'canvas.imageLoadFailed': '原图加载失败',
  'canvas.imageRetry': '重新加载',
  'canvas.fit': '适应窗口',
  'canvas.actual': '原始大小',
  'canvas.zoomIn': '放大',
  'canvas.zoomOut': '缩小',
  'canvas.metaSlot': '结果编号',
  'canvas.slotLabel': '第 {index} 张',
  'canvas.saveLabel': '保存状态',
  'canvas.saveNone': '已生成，保存中',
  'canvas.saveFetching': '已生成，保存中',
  'canvas.saveSaved': '已保存到本机图库',
  'canvas.saveFailed': '生成成功，保存失败',
  'canvas.saveExpired': '链接已过期，未能保存',
  'canvas.saveDeleting': '删除中',
  'canvas.saveDeleted': '已删除',
  'canvas.metaCreated': '创建时间',
  'canvas.metaModel': '模型',
  'canvas.metaSize': '实际尺寸',
  'canvas.promptLabel': '提示词',
  'canvas.promptExpand': '展开全部',
  'canvas.promptCollapse': '收起',
  'canvas.actionContinue': '继续创作',
  'canvas.actionRegenerate': '再次生成',
  'canvas.actionFavorite': '收藏',
  'canvas.actionUnfavorite': '取消收藏',
  'canvas.actionCopyPrompt': '复制提示词',
  'canvas.actionCopying': '正在复制',
  'canvas.copySource': '复制第 {index} 张的提示词',
  'canvas.copySucceeded': '提示词已复制',
  'canvas.copyFailed': '复制失败，可重试或展开提示词手动复制',
  'canvas.actionDownload': '下载原件',
  'canvas.actionDownloading': '正在下载',
  'canvas.downloadFailed': '下载失败，可重试',
  'canvas.actionDelete': '删除作品',
} satisfies Record<string, string>

/** 画布单元词典键集。 */
export type CanvasLocaleKey = keyof typeof canvasZh

/** 画布单元 en 词典（与 zh 键集全量同步）。 */
export const canvasEn: Record<CanvasLocaleKey, string> = {
  'canvas.canvasLabel': 'Asset canvas',
  'canvas.imageLoading': 'Loading the original image',
  'canvas.imageLoadFailed': 'The original image failed to load',
  'canvas.imageRetry': 'Reload',
  'canvas.fit': 'Fit to window',
  'canvas.actual': 'Actual size',
  'canvas.zoomIn': 'Zoom in',
  'canvas.zoomOut': 'Zoom out',
  'canvas.metaSlot': 'Slot',
  'canvas.slotLabel': 'Image {index}',
  'canvas.saveLabel': 'Save status',
  'canvas.saveNone': 'Generated; saving',
  'canvas.saveFetching': 'Generated; saving',
  'canvas.saveSaved': 'Saved to the local gallery',
  'canvas.saveFailed': 'Generated, but saving failed',
  'canvas.saveExpired': 'The link expired before it could be saved',
  'canvas.saveDeleting': 'Deleting',
  'canvas.saveDeleted': 'Deleted',
  'canvas.metaCreated': 'Created',
  'canvas.metaModel': 'Model',
  'canvas.metaSize': 'Actual size',
  'canvas.promptLabel': 'Prompt',
  'canvas.promptExpand': 'Show all',
  'canvas.promptCollapse': 'Collapse',
  'canvas.actionContinue': 'Continue creating',
  'canvas.actionRegenerate': 'Regenerate',
  'canvas.actionFavorite': 'Favorite',
  'canvas.actionUnfavorite': 'Unfavorite',
  'canvas.actionCopyPrompt': 'Copy prompt',
  'canvas.actionCopying': 'Copying',
  'canvas.copySource': 'Copy the prompt of image {index}',
  'canvas.copySucceeded': 'Prompt copied',
  'canvas.copyFailed': 'Copy failed. Retry, or expand the prompt to copy manually.',
  'canvas.actionDownload': 'Download original',
  'canvas.actionDownloading': 'Downloading',
  'canvas.downloadFailed': 'The download failed. Try again.',
  'canvas.actionDelete': 'Delete asset',
}

/** 画布组件的翻译函数形态（slots inject 传入；带参数替换）。 */
export type CanvasTranslate = (key: CanvasLocaleKey, values?: Record<string, string | number>) => string
