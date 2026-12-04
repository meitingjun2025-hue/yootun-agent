/**
 * 导入页上传拖放区（hr-comptime-ledger 实施单 §1.4 自创组件）：一次一个
 * xlsx / CSV 的点击 / 拖放选择 + 已选文件元信息行。交互与呈现归本组件，选择
 * 结果的校验与发送归 ImportPage / flows（{@linkcode ImportPick} 上抛）；hover / dragover /
 * disabled / busy / error 状态经 data 属性呈现（dashed 描边，主题 token）。
 * 扩展名徽标由文件名数据推导，不落字面量；文件读取走 FileReader base64，
 * 读取失败收敛为 `unreadable` 结果（引导重选，与服务端格式拒绝同一词典文案）。
 * @module
 */
import { useState, type ChangeEvent, type DragEvent, type ReactNode } from 'react'
import { formatBytes } from './format.ts'
import type { Translate } from './locales.ts'
import type { ImportFileInput } from './workbench-ui.ts'
import css from './workbench.module.css'

/** 一次选择的结果：读取成功（base64 + 字节数）或文件不可读。 */
export type ImportPick =
  | { kind: 'picked'; fileName: string; fileBase64: string; sizeBytes: number }
  | { kind: 'unreadable' }

export interface DropzoneProps {
  t: Translate
  /** 预览请求在途：选择器与拖放禁用、区域呈忙碌降权。 */
  busy: boolean
  /** 确认写入在途等上层锁定：同 busy 一样禁用输入。 */
  disabled: boolean
  /** 已选文件草稿（reducer import 落态；null = 空置）。 */
  draft: ImportFileInput | null
  /** 已选文件的字节量（预览成功后仍展示；null = 未知）。 */
  sizeBytes: number | null
  /** 已选文件的数据行数（预览 counts.total；null = 预览未就绪不展示）。 */
  rowsCount: number | null
  /** 已选文件第二行元信息（提交周期 / 加班日期范围 / 格式 / 表头行，预览成功后由页面组装）。 */
  metaLine: ReactNode | null
  onPick: (result: ImportPick) => void
}

/** data URL 的 base64 前缀（`data:` 类型段 + `;base64,`，正则一并吃掉）。 */
const DATA_URL_PREFIX = /^data:[^,]*,/u

/** 文件选择器接受的格式（发前校验在 flows 的 checkImportFile，accept 只是引导）。 */
const ACCEPT = '.csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/**
 * Render the drop zone for one xlsx or CSV file.
 * @param props.t - page translate function.
 * @param props.busy - preview request in flight.
 * @param props.disabled - upper-layer lock.
 * @param props.draft - selected file draft.
 * @param props.sizeBytes - selected file size.
 * @param props.rowsCount - parsed data-row count from the preview.
 * @param props.metaLine - meta line for the selected file.
 * @param props.onPick - selection outcome handler.
 * @returns the drop zone.
 */
export function Dropzone(props: DropzoneProps): ReactNode {
  const { t } = props
  const [dragging, setDragging] = useState(false)
  const locked = props.busy || props.disabled
  const extension = props.draft === null ? null : (props.draft.fileName.split('.').pop() ?? null)

  const readFile = (file: File): void => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result.replace(DATA_URL_PREFIX, '') : ''
      if (result === '') {
        props.onPick({ kind: 'unreadable' })
        return
      }
      props.onPick({ kind: 'picked', fileName: file.name, fileBase64: result, sizeBytes: file.size })
    }
    reader.onerror = () => { props.onPick({ kind: 'unreadable' }) }
    reader.readAsDataURL(file)
  }

  const handleChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    // 同名文件重选也要触发：值清空让下一次 change 重新生效。
    event.target.value = ''
    if (file !== undefined) readFile(file)
  }

  const handleDragOver = (event: DragEvent<HTMLLabelElement>): void => {
    if (locked) return
    event.preventDefault()
    setDragging(true)
  }

  const handleDrop = (event: DragEvent<HTMLLabelElement>): void => {
    event.preventDefault()
    setDragging(false)
    if (locked) return
    const file = event.dataTransfer.files?.[0]
    if (file !== undefined) readFile(file)
  }

  return (
    <label
      className={css.dropzone}
      data-dragover={dragging || undefined}
      data-locked={locked || undefined}
      aria-busy={props.busy || undefined}
      onDragOver={handleDragOver}
      onDragLeave={() => { setDragging(false) }}
      onDrop={handleDrop}
    >
      <input
        className={css.dropInput}
        type='file'
        accept={ACCEPT}
        disabled={locked}
        onChange={handleChange}
        aria-label={t('import.drop.empty')}
      />
      {props.draft === null ? (
        <span className={css.dropEmpty}>{t('import.drop.empty')}</span>
      ) : (
        <>
          <span className={css.dropFileRow}>
            {extension !== null && extension !== '' && <span className={css.dropFileBadge}>{extension.toUpperCase()}</span>}
            <span className={css.dropFileName}>{props.draft.fileName}</span>
            {props.rowsCount !== null && <span className={css.dropFileSize}>{t('import.drop.rows', { count: props.rowsCount })}</span>}
            {props.sizeBytes !== null && <span className={css.dropFileSize}>{formatBytes(props.sizeBytes)}</span>}
          </span>
          {props.metaLine !== null && (
            <span className={css.dropMeta}>
              {props.metaLine}
              <span className={css.dropRechoose}>{t('import.drop.rechoose')}</span>
            </span>
          )}
        </>
      )}
    </label>
  )
}
