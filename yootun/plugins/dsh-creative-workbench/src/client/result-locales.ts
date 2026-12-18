/**
 * 创作台结果单元 locale 词典（ResultGrid / ImagePreview 场景件；与页面词典
 * `./locales.ts` 键集互不重叠，全部以 `result.` 前缀命名）：zh 为键集事实源，
 * en 全量同步（plugin-ui-ux §七）；英文 sentence case。接线方把两本词典按
 * 对象展开合并后注册（`{ ...pageZh, ...resultZh }` / en 同法），传入组件的
 * translate 函数键集只增不减，与本单元的 {@linkcode ResultTranslate} 兼容
 * （参数逆变）。业务状态一律有文字，不只靠颜色；失败原因按稳定错误码映射，
 * 未知码落通用文案，绝不直出原始错误文本。
 * @module
 */

/** 结果单元 zh 词典（键集事实源）。 */
export const resultZh = {
  'result.gridLabel': '本批结果',
  'result.gridTrimmed': '已删除 {deleted} 张，现存 {kept} 张',
  'result.gridEmpty': '这一批的作品已全部删除',
  'result.slotLabel': '第 {index} 张',
  'result.slotAnchored': '当前定位',
  'result.slotGenerating': '生成中',
  'result.slotSaving': '已生成，保存中',
  'result.slotSaved': '已保存到本机图库',
  'result.slotSaveFailed': '生成成功，保存失败',
  'result.slotSaveExpired': '链接已过期，未能保存',
  'result.slotDeleting': '删除中',
  'result.slotDeleted': '已删除',
  'result.slotUnknown': '结果未确定，可能已计费，请先核实',
  'result.slotRejected': '本次生成未受理',
  'result.tileUnknown': '未确定',
  'result.tileRejected': '未受理',
  'result.slotFailed': '生成失败',
  'result.slotFailedRejected': '生成请求被拒绝',
  'result.slotFailedRateLimited': '请求过于频繁，请稍后再试',
  'result.slotFailedTimeout': '生成排队超时',
  'result.slotFailedPayloadMissing': '生成结果缺失',
  'result.slotFailedEmptyResult': '生成结果为空',
  'result.slotFailedCancelled': '生成已取消',
  'result.slotFailedExpiredTask': '生成任务已过期',
  'result.actionRetrySave': '重试保存',
  'result.actionRegenerate': '重新生成 1 张',
  'result.actionDetail': '查看详情',
  'result.openCanvas': '查看第 {index} 张',
  'result.openPreview': '放大查看第 {index} 张',
  'result.imageLoadFailed': '缩略图加载失败',
  'result.previewDialog': '图片预览',
  'result.previewClose': '关闭预览',
  'result.previewFit': '适应窗口',
  'result.previewActual': '原始大小',
  'result.previewZoomIn': '放大',
  'result.previewZoomOut': '缩小',
  'result.previewLoading': '正在加载原图',
  'result.previewLoadFailed': '原图加载失败',
  'result.previewRetry': '重新加载',
} satisfies Record<string, string>

/** 结果单元词典键集。 */
export type ResultLocaleKey = keyof typeof resultZh

/** 结果单元 en 词典（与 zh 键集全量同步）。 */
export const resultEn: Record<ResultLocaleKey, string> = {
  'result.gridLabel': 'Batch results',
  'result.gridTrimmed': '{deleted} deleted; {kept} remain',
  'result.gridEmpty': 'Every image in this batch has been deleted',
  'result.slotLabel': 'Image {index}',
  'result.slotAnchored': 'Focused',
  'result.slotGenerating': 'Generating',
  'result.slotSaving': 'Generated; saving',
  'result.slotSaved': 'Saved to the local gallery',
  'result.slotSaveFailed': 'Generated, but saving failed',
  'result.slotSaveExpired': 'The link expired before it could be saved',
  'result.slotDeleting': 'Deleting',
  'result.slotDeleted': 'Deleted',
  'result.slotUnknown': 'Outcome unknown; it may have been billed. Verify first.',
  'result.slotRejected': 'This generation was not accepted',
  'result.tileUnknown': 'Unknown',
  'result.tileRejected': 'Not accepted',
  'result.slotFailed': 'Generation failed',
  'result.slotFailedRejected': 'The generation request was rejected',
  'result.slotFailedRateLimited': 'Requests are rate limited. Try again later.',
  'result.slotFailedTimeout': 'The generation timed out in the queue',
  'result.slotFailedPayloadMissing': 'The generation result is missing',
  'result.slotFailedEmptyResult': 'The generation returned no image',
  'result.slotFailedCancelled': 'The generation was cancelled',
  'result.slotFailedExpiredTask': 'The generation task expired',
  'result.actionRetrySave': 'Retry saving',
  'result.actionRegenerate': 'Regenerate this image',
  'result.actionDetail': 'View details',
  'result.openCanvas': 'View image {index}',
  'result.openPreview': 'Enlarge image {index}',
  'result.imageLoadFailed': 'Thumbnail failed to load',
  'result.previewDialog': 'Image preview',
  'result.previewClose': 'Close preview',
  'result.previewFit': 'Fit to window',
  'result.previewActual': 'Actual size',
  'result.previewZoomIn': 'Zoom in',
  'result.previewZoomOut': 'Zoom out',
  'result.previewLoading': 'Loading the original image',
  'result.previewLoadFailed': 'The original image failed to load',
  'result.previewRetry': 'Reload',
}

/** 结果组件的翻译函数形态（slots inject 传入；带参数替换）。 */
export type ResultTranslate = (key: ResultLocaleKey, values?: Record<string, string | number>) => string

/**
 * 远端确定未成功槽的稳定错误码 → 词典键（实施单 §2.5 工具层执行终态码全集；
 * 无映射返回 `undefined`，调用方落通用失败文案）。
 * @param code - the slot's stable error code, when present.
 * @returns the dictionary key or `undefined`.
 */
export function resultFailureKeyOf(code: string | null): ResultLocaleKey | undefined {
  switch (code) {
    case 'MEDIA_REQUEST_REJECTED': return 'result.slotFailedRejected'
    case 'MEDIA_RATE_LIMITED': return 'result.slotFailedRateLimited'
    case 'MEDIA_QUEUE_TIMEOUT': return 'result.slotFailedTimeout'
    case 'MEDIA_PAYLOAD_MISSING': return 'result.slotFailedPayloadMissing'
    case 'MEDIA_EMPTY_RESULT': return 'result.slotFailedEmptyResult'
    default: return undefined
  }
}
