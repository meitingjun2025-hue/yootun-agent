/**
 * 创作台参考条（画板 A/F/H/I 的参考图区；实施单 §1.4 输入处理、§1.6 场景件）：
 * 受控纯展示组件——条目、序号、状态与计数全部来自 props，操作只回调
 * `onAddFiles` / `onGalleryPick` / `onRemove` / `onMove`，不持有业务状态。
 * 覆盖四个同序入口：文件选择（隐藏 `input`）、拖放、粘贴与图库选择回调；
 * 空态即画板 F 基准（虚线框 + 添加按钮 + 说明文字）。已添加项的缩略图可拖
 * 入提示词复用（1221 拖入引用实施单：内部拖放载荷携带草稿稳定 key），本区
 * 域自身的拖放只入库、不插标签。解析中、图库删除失败、满员与提交阻断都有
 * 文字状态；拒绝原因经礼貌播报区（`role="status"`）只读一次，成功添加不播
 * 报（数量由计数行表达当前列表，REF-01）；有参考时常驻发送说明（§1.4：说
 * 明发送目的与本机保存范围，不声称图片不离开本机）。
 * 样式全部官方语义 token，明暗跟随宿主；悬停增强仅精确指针。
 * @module
 */
import { useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type ReactNode } from 'react'
import { referenceRejectionNoticeOf, type ReferenceAddResult, type ReferenceItem } from './references.ts'
import { setPromptDropPayload } from './drop-source.ts'
import { IconUploadOutlineRegular, IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RefTranslate } from './reference-locales.ts'
import css from './references.module.css'

export interface ReferenceStripProps {
  /** 单元翻译函数（`reference-locales` 键集）。 */
  t: RefTranslate
  /** 有序参考草稿投影（顺序即显示与提交顺序）。 */
  items: readonly ReferenceItem[]
  /** 参考上限（bootstrap `limits.maxReferences`，协议固定 10）。 */
  maxReferences: number
  onClear?(): void
  /** 最近一次批量添加结果；`null` 无播报。 */
  result: ReferenceAddResult | null
  /** 提交阻断原因（表单同步禁用；本组件给可见文字）。 */
  blockReason: 'reading' | 'failed' | null
  /** 追加本机图片文件（选择、拖放、粘贴共用；顺序即入列顺序）。 */
  onAddFiles(files: readonly File[]): void
  /** 打开图库选择（选择结果由页面经 hook `addGalleryRefs` 回填）。 */
  onGalleryPick(): void
  /** 移除一项（解析中移除即取消）。 */
  onRemove(key: string): void
  /** 前移（`-1`）或后移（`1`）一项。 */
  onMove(key: string, direction: -1 | 1): void
}

/**
 * Render the reference strip (controlled).
 * @param props - the controlled props documented on {@linkcode ReferenceStripProps}.
 * @returns the strip region element.
 */
export function ReferenceStrip(props: ReferenceStripProps): ReactNode {
  const { t, items, maxReferences, result, blockReason } = props
  const [dragging, setDragging] = useState(false)
  const dragDepthRef = useRef(0)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const full = items.length >= maxReferences
  const failedCount = items.filter(item => item.phase === 'failed').length
  // 播报区只承载拒绝原因（读取中与失败由 blockLine 独立反馈）；全部成功无
  // 播报——数量由头部计数行表达，不残留最近增量的「已添加」文案（REF-01）。
  const notice = result === null ? '' : referenceRejectionNoticeOf(result, t)

  const openFilePicker = (): void => {
    fileInputRef.current?.click()
  }

  const onPaste = (event: ClipboardEvent<HTMLDivElement>): void => {
    const files = Array.from(event.clipboardData?.files ?? [])
    if (files.length === 0) return
    // 图片粘贴由参考条接管；普通文本粘贴不拦截，仍进入提示词。
    event.preventDefault()
    props.onAddFiles(files)
  }

  const onDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    dragDepthRef.current += 1
    event.preventDefault()
    setDragging(true)
  }

  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    // dragover 持续 preventDefault 才允许 drop；只有拖入文件时提示复制。
    event.preventDefault()
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
    setDragging(true)
  }

  const onDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragging(false)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    dragDepthRef.current = 0
    setDragging(false)
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length > 0) props.onAddFiles(files)
  }

  const onFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const files = event.target.files
    if (files !== null && files.length > 0) props.onAddFiles(Array.from(files))
    // 清空选择值：允许再次选择同一文件（change 事件依赖值变化）。
    event.target.value = ''
  }

  return (
    <div className={css.strip}>
      <div className={css.head}>
        <span className={css.label}>{t('ref.label')}</span>
        <span className={css.count}>{t('ref.count', { count: items.length, max: maxReferences })}</span>
        <button
          type='button'
          className={css.galleryPick}
          disabled={full}
          onClick={() => { props.onGalleryPick() }}
        >
          {t('ref.galleryPick')}
        </button>
        {items.length > 0 && props.onClear && <button type='button' className={css.galleryPick} onClick={props.onClear}>{t('ref.clear')}</button>}
      </div>
      <div
        data-dropzone
        data-dragging={dragging ? 'true' : 'false'}
        className={css.zone}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onPaste={onPaste}
      >
        {items.length === 0
          ? (
              <button type='button' className={css.addBtn} aria-label={t('ref.add')} onClick={openFilePicker}>
                <IconUploadOutlineRegular size={24} />
                <strong>{t('ref.upload')}</strong>
                <span className={css.emptyText}>{t('ref.empty')}</span>
              </button>
            )
          : (
              <ul className={css.row}>
                {items.map((item, index) => (
                  <ReferenceChip
                    key={item.key}
                    t={t}
                    item={item}
                    index={index + 1}
                    total={items.length}
                    onRemove={props.onRemove}
                    onMove={props.onMove}
                  />
                ))}
                {!full && <li className={css.addSlot}>
                  <button
                    type='button'
                    className={css.addMore}
                    aria-label={t('ref.addMore')}
                    onClick={openFilePicker}
                  >
                    <IconUploadOutlineRegular size={18} />
                    <span>{t('ref.addMore')}</span>
                  </button>
                </li>}
              </ul>
            )}
      </div>
      {items.length > 0 && <p className={css.sendNotice}>{t('ref.sendNotice')}</p>}
      {notice !== '' && <p className={css.notice} role='status'>{notice}</p>}
      {blockReason === 'reading' && <p className={css.blockLine} role='alert'>{t('ref.blockReading')}</p>}
      {blockReason === 'failed' && (
        <p className={css.blockLine} role='alert'>{t('ref.blockFailed', { count: failedCount })}</p>
      )}
      <input
        ref={fileInputRef}
        type='file'
        accept='image/png,image/jpeg'
        multiple
        hidden
        onChange={onFileInputChange}
      />
    </div>
  )
}

/** 单个参考行（序号徽标、缩略图、名称与状态、行内 44px 操作；REF-01：四角
 * 悬浮按钮的 44×44 命中区在 56px 网格上几何性互叠，操作统一行内排列后命中
 * 区互不重叠，且与删除失败行的行式呈现一致）。 */
function ReferenceChip(props: {
  t: RefTranslate
  item: ReferenceItem
  /** 展示序号（1 起，随位置变化）。 */
  index: number
  total: number
  onRemove(key: string): void
  onMove(key: string, direction: -1 | 1): void
}): ReactNode {
  const { t, item, index, total } = props
  const accessibleName = item.kind === 'file'
    ? t('ref.itemFile', { index, name: item.name })
    : t('ref.itemGallery', { index })
  return (
    <li className={css.chip} data-failed={item.phase === 'failed' ? 'true' : undefined}>
      <span className={css.thumbWrap}>
        {item.previewUrl !== null
          ? (
              // 已添加参考可拖入提示词复用（1221 拖入引用实施单）：载荷携带草
              // 稿稳定 key（`drop` 侧核对在册后原样引用）。
              <img
                className={css.thumb}
                src={item.previewUrl}
                alt={accessibleName}
                onDragStart={event => {
                  if (event.dataTransfer === null) return
                  setPromptDropPayload(event.dataTransfer, [{ kind: 'draft', key: item.key }])
                }}
              />
            )
          : (
              <span className={css.placeholder} data-thumb={item.thumbState}>
                <span className={css.placeholderGlyph} aria-hidden='true'>▨</span>
                {item.thumbState === 'loading' && <span className={css.placeholderText}>{t('ref.thumbLoading')}</span>}
                {item.thumbState === 'failed' && <span className={css.placeholderText}>{t('ref.thumbFailed')}</span>}
              </span>
            )}
        <span className={css.orderBadge} aria-hidden='true'>{String(index)}</span>
      </span>
      <span className={css.chipBody}>
        <span className={css.chipName}>
          {item.kind === 'file' ? item.name : t('ref.galleryName')}
        </span>
        {item.phase === 'reading' && <span className={css.readingFlag}>{t('ref.reading')}</span>}
        {item.phase === 'failed' && <span className={css.failedFlag}>{t('ref.galleryMissing')}</span>}
      </span>
      <span className={css.chipActions}>
        {index > 1 && (
          <button
            type='button'
            className={css.chipAction}
            aria-label={t('ref.moveBackward', { index })}
            onClick={() => { props.onMove(item.key, -1) }}
          >
            <span aria-hidden='true'>‹</span>
          </button>
        )}
        {index < total && (
          <button
            type='button'
            className={css.chipAction}
            aria-label={t('ref.moveForward', { index })}
            onClick={() => { props.onMove(item.key, 1) }}
          >
            <span aria-hidden='true'>›</span>
          </button>
        )}
        <button
          type='button'
          className={`${css.chipAction} ${css.remove}`}
          aria-label={t('ref.removeItem', { index })}
          onClick={() => { props.onRemove(item.key) }}
        >
          <IconCloseOutlineRegular size={14} />
        </button>
      </span>
    </li>
  )
}
