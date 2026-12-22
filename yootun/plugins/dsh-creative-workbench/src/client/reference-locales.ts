/**
 * 创作台参考条单元 locale 词典（ReferenceStrip / 参考草稿场景件；与页面词典
 * `./locales.ts` 键集互不重叠，全部以 `ref.` 前缀命名）：zh 为键集事实源，
 * en 全量同步（plugin-ui-ux §七）；英文 sentence case。接线方把两本词典按
 * 对象展开合并后注册（`{ ...pageZh, ...refZh }` / en 同法），传入组件的
 * translate 函数键集只增不减，与本单元的 {@linkcode RefTranslate} 兼容
 * （参数逆变）。拒绝原因按稳定码映射文案，按原因聚合计数播报，绝不直出
 * 原始错误文本；发送说明按实施单 §1.4 表述发送目的与本机保存范围。
 * @module
 */

/** 参考条单元 zh 词典（键集事实源）。 */
export const refZh = {
  'ref.label': '参考图',
  'ref.count': '{count} / {max}',
  'ref.galleryPick': '从图库选择',
  'ref.add': '添加参考图',
  'ref.addMore': '添加参考图',
  'ref.empty': '支持 JPG、PNG，也可粘贴图片',
  'ref.upload': '点击或拖拽图片到此处',
  'ref.clear': '清空',
  'ref.itemFile': '第 {index} 张，本机文件 {name}',
  'ref.itemGallery': '第 {index} 张，图库作品',
  'ref.galleryName': '图库作品',
  'ref.removeItem': '移除第 {index} 张',
  'ref.moveBackward': '前移第 {index} 张',
  'ref.moveForward': '后移第 {index} 张',
  'ref.reading': '读取中',
  'ref.thumbLoading': '正在加载缩略图',
  'ref.thumbFailed': '缩略图加载失败',
  'ref.galleryMissing': '该参考图对应的图库作品已被删除，请移除',
  'ref.sendNotice': '参考图会随本次生成请求一起发送，生成的作品保存到本机图库',
  'ref.blockReading': '参考图读取中，完成前无法生成',
  'ref.blockFailed': '{count} 张参考图读取失败，请先移除它们',
  'ref.noticeOverLimit': '{count} 张超出参考图上限',
  'ref.noticeDuplicate': '{count} 张与已有参考图重复',
  'ref.noticeFormat': '{count} 张不是支持的 PNG/JPEG 图片',
  'ref.noticeEmpty': '{count} 张是空文件',
  'ref.noticeTooLarge': '{count} 张超过单张大小限制',
  'ref.noticeTooManyPixels': '{count} 张超过像素上限',
  'ref.noticeMultiFrame': '{count} 张是动图或多帧图片',
  'ref.noticeStillTooLarge': '{count} 张压缩后仍超过单张大小限制，请换用更小的图片',
  'ref.noticeUndecodable': '{count} 张无法作为图片读取',
  'ref.tagLabel': '图片{index}',
  'ref.promptTagLabel': '[图片{index}]',
  'ref.tagStale': '已失效',
  'ref.tagStaleAria': '引用的参考图已被移除或失效，删除此引用或重新插入',
  'ref.pickLabel': '插入参考图引用',
} satisfies Record<string, string>

/** 参考条单元词典键集。 */
export type RefLocaleKey = keyof typeof refZh

/** 参考条单元 en 词典（与 zh 键集全量同步）。 */
export const refEn: Record<RefLocaleKey, string> = {
  'ref.label': 'References',
  'ref.count': '{count} / {max}',
  'ref.galleryPick': 'Choose from gallery',
  'ref.add': 'Add reference images',
  'ref.addMore': 'Add reference images',
  'ref.empty': 'JPG or PNG. You can also paste images.',
  'ref.upload': 'Click or drag images here',
  'ref.clear': 'Clear',
  'ref.itemFile': 'Image {index}, local file {name}',
  'ref.itemGallery': 'Image {index}, gallery asset',
  'ref.galleryName': 'Gallery asset',
  'ref.removeItem': 'Remove image {index}',
  'ref.moveBackward': 'Move image {index} earlier',
  'ref.moveForward': 'Move image {index} later',
  'ref.reading': 'Reading',
  'ref.thumbLoading': 'Loading thumbnail',
  'ref.thumbFailed': 'Thumbnail failed to load',
  'ref.galleryMissing': 'The gallery asset behind this reference was deleted. Remove it.',
  'ref.sendNotice': 'References are sent with this generation request; the result is saved to the local gallery.',
  'ref.blockReading': 'References are still being read; generation stays disabled until they finish',
  'ref.blockFailed': '{count} reference images failed to load. Remove them first.',
  'ref.noticeOverLimit': '{count} images exceed the reference limit',
  'ref.noticeDuplicate': '{count} images duplicate existing references',
  'ref.noticeFormat': '{count} images are not supported PNG/JPEG files',
  'ref.noticeEmpty': '{count} images are empty files',
  'ref.noticeTooLarge': '{count} images exceed the per-image size limit',
  'ref.noticeTooManyPixels': '{count} images exceed the pixel limit',
  'ref.noticeMultiFrame': '{count} images are animations or multi-frame files',
  'ref.noticeStillTooLarge': '{count} images still exceed the per-image size limit after compression; use smaller images',
  'ref.noticeUndecodable': '{count} images could not be read as images',
  'ref.tagLabel': 'Image {index}',
  'ref.promptTagLabel': '[Image {index}]',
  'ref.tagStale': 'Removed',
  'ref.tagStaleAria': 'The referenced image was removed or is no longer valid. Delete this reference or insert it again.',
  'ref.pickLabel': 'Insert a reference image',
}

/** 参考条单元翻译函数形态（slots inject 传入；带参数替换）。 */
export type RefTranslate = (key: RefLocaleKey, values?: Record<string, string | number>) => string
