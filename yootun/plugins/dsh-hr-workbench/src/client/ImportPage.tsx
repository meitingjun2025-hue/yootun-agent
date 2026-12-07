/**
 * 加班导入页（hr-comptime-ledger 实施单 §1.5 / §2；单元 6a）：三步强顺序
 * 「上传 → 预览 → 确认」（§1.4 自创编排，reducer 承载互斥落态，本组件编排
 * 请求与呈现）+ 底部导入记录（DataState 四态 + Pager）。预览与确认失败就地
 * 呈现（词典 `error.*` 文案为主，服务端说明 `detail` 为辅单独一行）；导入
 * 成功发页面级一次性通知（Toast 由 WorkbenchPage 渲染）。header 状态行的
 * 数据事实由本页上报（首页最近周期非空批次 / 导入成功本次周期 / 手动刷新
 * 完成时刻），渲染归 WorkbenchPage。在途预览与在途批次请求各以单调序号
 * 守卫竞态并在卸载时失效；导入记录分页在组件内承载（reducer 字段 §3.4
 * 冻结不含分页），切页签重挂后重拉首屏。
 * @module
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, DataState, KpiCard, Pager } from '@yootun/dsh-client-ui-kit'
import { Dropzone, type ImportPick } from './Dropzone.tsx'
import { checkImportFile, commitImport, failureOf, listBatches, previewImport, type FlowFailure } from './flows.ts'
import {
  anomalyReasonKey, dateRangeText, detailText, encodingText, errorText, formatStamp,
  hoursText, periodText, ruleNoteLines, ruleSummaryText, skippedFootCounts,
} from './format.ts'
import type { Translate } from './locales.ts'
import { importPreviewDataOf, type BatchesPage, type ImportPreviewData } from './schema.ts'
import type { HeaderStatusPatch } from './WorkbenchPage.tsx'
import type { ImportUiState, WorkbenchUiAction } from './workbench-ui.ts'
import css from './workbench.module.css'

/** 导入记录页大小（固定 20，与工具 pageSize 缺省一致；无页大小选择）。 */
export const IMPORT_PAGE_SIZE = 20

/** 跳过行状态标签 tone：已驳回 danger、其余 outline（§1.5 状态色板）。 */
function skippedTone(statusRaw: string | null): 'danger' | 'outline' {
  return statusRaw === '已驳回' ? 'danger' : 'outline'
}

export interface ImportPageProps {
  t: Translate
  /** locale 语言标签（数字千分位格式化）。 */
  localeTag: string
  /** reducer 的导入落态（file / preview / committing / notice）。 */
  state: ImportUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** header 刷新计数（WorkbenchPage 持有；变化即手动重拉导入记录首页）。 */
  refreshSeq: number
  /** header 状态行上报（首页周期 / 导入成功周期 / 手动刷新完成时刻 / 在途）。 */
  onStatus: (patch: HeaderStatusPatch) => void
}

/** 导入记录的加载态（首屏骨架 / 错误重试 / 就绪）。 */
type BatchesLoadState = 'loading' | 'ready' | 'error'

/**
 * 数值列格（千分位整数；服务端计数恒有值，缺失兜 0 已在 schema 收敛）。
 * @param value - 计数。
 * @param localeTag - 展示 locale。
 * @returns the formatted count.
 */
function countText(value: number, localeTag: string): string {
  return value.toLocaleString(localeTag)
}

/**
 * Render the overtime import page: three-step flow plus batch history.
 * @param props.t - page translate function.
 * @param props.localeTag - display locale tag.
 * @param props.state - import slice of the page UI state.
 * @param props.dispatch - page UI reducer dispatch.
 * @param props.refreshSeq - header refresh counter; a change re-pulls page 1.
 * @param props.onStatus - header status reporter.
 * @returns the page.
 */
export function ImportPage(props: ImportPageProps): ReactNode {
  const { t, localeTag, state, dispatch, refreshSeq, onStatus } = props
  // 预览落态 → 收敛投影（落态仅由本页经 schema 写入，形状恒定；收敛仍走
  // 读取器以保持「落态 Record 只经投影消费」的单向口径）。
  const preview: ImportPreviewData | null = state.preview === null ? null : importPreviewDataOf(state.preview)

  // 上传步组件态：预览在途 / 预览与选择失败（code + 可选服务端说明）/ 已选
  // 文件字节量（reducer 草稿不含 size，选中时记下供元信息行展示）。
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState<FlowFailure | null>(null)
  const [sizeBytes, setSizeBytes] = useState<number | null>(null)
  // 确认步就地失败（committing 的复位经 reducer importCommitFail）。
  const [commitError, setCommitError] = useState<FlowFailure | null>(null)

  // 导入记录：分页与加载态在组件内（reducer §3.4 冻结字段不含分页）。
  const [batches, setBatches] = useState<BatchesPage | null>(null)
  const [batchesState, setBatchesState] = useState<BatchesLoadState>('loading')
  const [batchesBusy, setBatchesBusy] = useState(false)
  const batchesPageRef = useRef(1)
  const batchesSeq = useRef(0)
  // 在途预览守卫序号（卸载时一并失效，与 batchesSeq 对称）。
  const pickSeq = useRef(0)

  const loadBatches = (page: number, manual = false): void => {
    const seq = ++batchesSeq.current
    if (manual) onStatus({ refreshing: true })
    setBatchesBusy(true)
    void listBatches(page).then(pageData => {
      if (batchesSeq.current !== seq) return
      batchesPageRef.current = pageData.page
      setBatches(pageData)
      setBatchesState('ready')
      setBatchesBusy(false)
      reportHomeStatus(pageData, manual)
    }).catch(() => {
      if (batchesSeq.current !== seq) return
      // 列表加载失败呈 kit 通用错误态 + 重试（与 xhs 作品列表同构）；操作
      // 失败的具体码文案由预览 / 确认的就地错误行承担。手动刷新失败只解除
      // header busy，不记「更新于」（未完成不算刷新）。
      setBatchesState('error')
      setBatchesBusy(false)
      if (manual) onStatus({ refreshing: false })
    })
  }

  /**
   * 首页响应 → header 状态行事实：`period` 取「最近一个周期非空批次」
   * （committedAt 降序首个 periodLabel 非空行）；手动刷新完成另记「更新于」
   * 时刻并解除 busy。非首页响应不改「已导入至」。
   */
  const reportHomeStatus = (pageData: BatchesPage, manual: boolean): void => {
    const latest = pageData.items.find(item => item.periodLabel !== null)?.periodLabel ?? null
    if (pageData.page !== 1) {
      if (manual) onStatus({ refreshedAt: formatStamp(new Date().toISOString()), refreshing: false })
      return
    }
    onStatus(manual
      ? { period: latest, refreshedAt: formatStamp(new Date().toISOString()), refreshing: false }
      : { period: latest })
  }

  useEffect(() => {
    loadBatches(1)
    return () => {
      batchesSeq.current += 1
      pickSeq.current += 1
    }
  }, [])

  // header 手动刷新：refreshSeq 变化 → 重拉首页。已响应的 seq 记住，挂载
  // 初值（0）与切页签重挂后不重复触发。
  const lastRefreshSeq = useRef(0)
  useEffect(() => {
    if (refreshSeq === lastRefreshSeq.current) return
    lastRefreshSeq.current = refreshSeq
    loadBatches(1, true)
  }, [refreshSeq])

  // 上传步编排：发前校验（扩展名 / 体上限）→ 落草稿（清既有预览）→ 预览。
  // 序号守卫连续选择：慢返回的旧预览不得覆盖新选择。
  const handlePick = (result: ImportPick): void => {
    if (previewBusy || state.committing) return
    if (result.kind === 'unreadable') {
      setPreviewError({ code: 'IMPORT_FILE_UNSUPPORTED', detail: undefined })
      return
    }
    const check = checkImportFile(result.fileName, result.sizeBytes)
    if (check.kind === 'rejected') {
      setPreviewError({ code: check.code, detail: undefined })
      return
    }
    const seq = ++pickSeq.current
    setPreviewError(null)
    setPreviewBusy(true)
    setSizeBytes(result.sizeBytes)
    const file = { fileName: result.fileName, fileBase64: result.fileBase64, periodLabel: null }
    dispatch({ type: 'importFile', file })
    void (async () => {
      try {
        const data = await previewImport(file)
        if (pickSeq.current !== seq) return
        dispatch({ type: 'importPreview', preview: data })
      } catch (error) {
        if (pickSeq.current !== seq) return
        setPreviewError(failureOf(error))
      } finally {
        if (pickSeq.current === seq) setPreviewBusy(false)
      }
    })()
  }

  // 确认步：成功发一次性通知（Toast）、清三步草稿并刷新导入记录；失败就地
  // 呈现稳定码文案与可选服务端说明，预览保留可重试。
  const handleCommit = (): void => {
    // previewToken 缺失（无预览 / 服务端未下发）不发起确认。
    const token = preview?.previewToken ?? null
    if (state.committing || token === null) return
    dispatch({ type: 'importCommitStart' })
    setCommitError(null)
    void (async () => {
      try {
        const committed = await commitImport(token)
        const count = committed.committed.creditsCreated + committed.committed.creditsUpdated
        // header 状态行：导入成功取本次结果，「更新于」随导入成功清除
        // （状态行口径：updated 只活到下一次导入成功）。
        onStatus({ period: preview?.periodLabel ?? null, refreshedAt: null })
        dispatch({ type: 'importNotice', text: t('notice.imported', { count }), tone: 'success' })
        dispatch({ type: 'importDone' })
        setSizeBytes(null)
        loadBatches(1)
      } catch (error) {
        dispatch({ type: 'importCommitFail' })
        setCommitError(failureOf(error))
      }
    })()
  }

  const handleCancel = (): void => {
    dispatch({ type: 'importReset' })
    setCommitError(null)
    setPreviewError(null)
    setSizeBytes(null)
  }

  const retryBatches = (): void => { loadBatches(batchesPageRef.current) }

  // 就绪但无行 → empty 态（DataState 只在 'empty' 分支呈现 emptyLabel）。
  const batchesDataState = batchesState === 'ready' && (batches === null || batches.items.length === 0)
    ? 'empty'
    : batchesState

  const errorLine = (failure: FlowFailure | null, key: string): ReactNode => {
    if (failure === null) return null
    const detail = detailText(failure.detail)
    return (
      <div className={css.actionError} role='alert' data-error-key={key}>
        <span>{errorText(failure.code, t)}</span>
        {detail !== null && <span className={css.errorDetail}>{detail}</span>}
      </div>
    )
  }

  const writeCount = preview === null ? 0 : preview.counts.new + preview.counts.updated
  // 确认说明的 {rule} 值（规则摘要）；规则行两段（预览带来 expiryRules 后呈现）。
  const ruleSummary = preview === null ? '' : ruleSummaryText(preview.ruleHits, t)
  const noteLines = preview !== null && preview.expiryRules !== null ? ruleNoteLines(preview.expiryRules, t) : null

  const metaLine = preview === null ? null : t('import.drop.meta', {
    // 周期非空时缀识别注记（页面不提供手填，周期恒由服务端自文件名识别）。
    period: preview.periodLabel === null
      ? periodText(null)
      : periodText(preview.periodLabel) + t('import.drop.metaAuto'),
    range: dateRangeText(preview.overtimeDateRange),
    encoding: encodingText(preview.format.encoding),
    headerRow: preview.format.headerRow === null ? '—' : String(preview.format.headerRow),
  })

  return (
    <div className={css.importPage}>
      {noteLines !== null && (
        <div className={css.ruleNote}>
          <span>{noteLines[0]}</span>
          <span>{noteLines[1]}</span>
        </div>
      )}

      <DataCard title={t('import.step.upload')} description={t('import.step.upload.desc')}>
        <div className={css.uploadBody}>
          <div className={css.hintBlock}>
            <span className={css.hintTitle}>{t('import.hint.title')}</span>
            <ul className={css.hintList}>
              <li>{t('import.hint.approvedOnly')}</li>
              <li>{t('import.hint.precision')}</li>
              <li>{t('import.hint.accountKey')}</li>
            </ul>
          </div>
          <Dropzone
            t={t}
            busy={previewBusy}
            disabled={state.committing}
            draft={state.file}
            sizeBytes={sizeBytes}
            rowsCount={preview === null ? null : preview.counts.total}
            metaLine={preview === null ? null : metaLine}
            onPick={handlePick}
          />
          {previewBusy && <DataState state='loading' shape='rows' />}
          {preview === null && errorLine(previewError, 'preview')}
        </div>
      </DataCard>

      {preview !== null && (
        <>
          <div className={css.kpiGrid}>
            <KpiCard
              label={t('import.kpi.new')}
              value={countText(preview.counts.new, localeTag)}
              footnote={t('import.kpi.new.foot', { hours: hoursText(preview.newHoursTotal, localeTag), rule: ruleSummary })}
            />
            <KpiCard label={t('import.kpi.updated')} value={countText(preview.counts.updated, localeTag)} footnote={t('import.kpi.updated.foot')} />
            <KpiCard label={t('import.kpi.reversed')} value={countText(preview.counts.reversed, localeTag)} footnote={t('import.kpi.reversed.foot')} />
            <KpiCard
              label={t('import.kpi.skipped')}
              value={countText(preview.counts.skipped, localeTag)}
              footnote={(() => {
                const counts = skippedFootCounts(preview.skippedRows)
                return t('import.kpi.skipped.foot', { rejected: counts.rejected, pending: counts.pending, cancelled: counts.cancelled })
              })()}
            />
            <KpiCard label={t('import.kpi.duplicate')} value={countText(preview.counts.duplicate, localeTag)} footnote={t('import.kpi.duplicate.foot')} />
            <KpiCard label={t('import.kpi.anomaly')} value={countText(preview.counts.anomaly, localeTag)} footnote={t('import.kpi.anomaly.foot')} />
          </div>

          <DataCard title={t('import.step.preview')} description={t('import.step.preview.desc')}>
            <div className={css.previewBody}>
              {preview.skippedRows.length > 0 && (
                <div className={css.tableWrap} role='region' aria-label={t('import.skipped.title')} tabIndex={0}>
                  <div className={css.tableTitle}>{t('import.skipped.title')}</div>
                  <table className={css.dataTable} aria-label={t('import.skipped.title')}>
                    <thead>
                      <tr>
                        <th scope='col'>{t('column.employee')}</th>
                        <th scope='col'>{t('column.approvalNo')}</th>
                        <th scope='col'>{t('column.overtimeDate')}</th>
                        <th scope='col' className={css.numCol}>{t('column.hours')}</th>
                        <th scope='col'>{t('column.status')}</th>
                        <th scope='col'>{t('column.opinion')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.skippedRows.map(row => (
                        <tr key={row.rowNo === null ? `${row.approvalNo ?? ''}-${row.applicantAccount ?? ''}` : String(row.rowNo)}>
                          <td>
                            <span className={css.employeeName}>{row.applicantName ?? '—'}</span>
                            <span className={css.accountMono}>{row.applicantAccount ?? '—'}</span>
                          </td>
                          <td className={css.accountMono}>{row.approvalNo ?? '—'}</td>
                          <td>{row.overtimeDate ?? '—'}</td>
                          <td className={css.numCol}>{row.hoursRaw ?? '—'}</td>
                          <td>{row.statusRaw !== null && <Tag tone={skippedTone(row.statusRaw)}>{row.statusRaw}</Tag>}</td>
                          <td className={css.opinionCell}>{row.opinion ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {preview.skippedTruncated && (
                <p className={css.truncatedNote}>{t('import.skipped.truncated', { count: preview.skippedRows.length })}</p>
              )}
              {preview.roundedRows.length > 0 && (
                <div className={css.tableWrap} role='region' aria-label={t('import.rounded.title')} tabIndex={0}>
                  <div className={css.tableTitle}>{t('import.rounded.title')}</div>
                  <p className={css.truncatedNote}>{t('import.rounded.note')}</p>
                  <table className={css.dataTable} aria-label={t('import.rounded.title')}>
                    <thead>
                      <tr>
                        <th scope='col'>{t('column.employee')}</th>
                        <th scope='col'>{t('column.approvalNo')}</th>
                        <th scope='col'>{t('column.overtimeDate')}</th>
                        <th scope='col' className={css.numCol}>{t('import.rounded.hours')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.roundedRows.map(row => (
                        <tr key={row.rowNo === null ? `${row.approvalNo ?? ''}-${row.applicantAccount ?? ''}` : String(row.rowNo)}>
                          <td>
                            <span className={css.employeeName}>{row.applicantName ?? '—'}</span>
                            <span className={css.accountMono}>{row.applicantAccount ?? '—'}</span>
                          </td>
                          <td className={css.accountMono}>{row.approvalNo ?? '—'}</td>
                          <td>{row.overtimeDate ?? '—'}</td>
                          <td className={css.numCol}>
                            {/* 原时长以 mono 次级呈现，与导入值（主色 tabular）区分。 */}
                            <span className={css.roundedHoursOriginal}>{hoursText(row.hoursOriginal, localeTag)}</span>
                            {' → '}
                            {hoursText(row.hours, localeTag)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {preview.roundedTruncated && (
                <p className={css.truncatedNote}>{t('import.rounded.truncated', { count: preview.roundedRows.length })}</p>
              )}
              <div className={css.anomalyBlock}>
                <div className={css.tableTitle}>{t('import.anomaly.title')}</div>
                {preview.anomalyRows.length === 0 ? (
                  <div className={css.anomalyEmpty}>
                    <span>{t('import.anomaly.empty')}</span>
                    <span className={css.anomalyEmptyHint}>{t('import.anomaly.emptyHint')}</span>
                  </div>
                ) : (
                  <ul className={css.anomalyList}>
                    {preview.anomalyRows.map((row, index) => {
                      // 主文案用登记码的词典文案，码原文以 mono 次级并排；未
                      // 登记码回退只显示码原文；detail（英文诊断短句）不渲染。
                      const reasonKey = row.reasonCode === null ? null : anomalyReasonKey(row.reasonCode)
                      return (
                        <li key={row.rowNo === null ? `anomaly-${index}` : `anomaly-${row.rowNo}`} className={css.anomalyLine}>
                          <span className={css.anomalyMeta}>
                            {[
                              row.rowNo === null ? null : `${row.rowNo}`,
                              row.applicantAccount,
                              row.approvalNo,
                              row.hoursRaw,
                              row.statusRaw,
                            ].filter(part => part !== null).join(' · ')}
                          </span>
                          {reasonKey !== null ? (
                            <span className={css.anomalyReasonSide}>
                              <span className={css.anomalyReason}>{t(reasonKey)}</span>
                              <span className={css.anomalyCode}>{row.reasonCode}</span>
                            </span>
                          ) : (
                            <span className={css.anomalyCode}>{row.reasonCode ?? ''}</span>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
                {preview.anomalyTruncated && (
                  <p className={css.truncatedNote}>{t('import.anomaly.truncated', { count: preview.anomalyRows.length })}</p>
                )}
              </div>
            </div>
          </DataCard>

          <DataCard title={t('import.step.commit')}>
            <div className={css.commitBody}>
              <span className={css.commitNote}>
                {t('import.commit.note', {
                  count: writeCount,
                  rule: ruleSummary,
                  created: preview.employees.toCreate,
                  renamed: preview.employees.toRename,
                })}
                {preview.counts.rounded > 0 && (
                  <span>{t('import.commit.rounded', { count: preview.counts.rounded })}</span>
                )}
              </span>
              <div className={css.commitActions}>
                {errorLine(commitError, 'commit')}
                <Button variant='ghost' size='sm' disabled={state.committing} onClick={handleCancel}>{t('action.cancel')}</Button>
                <Button
                  variant='primary'
                  size='sm'
                  disabled={state.committing || writeCount === 0}
                  aria-busy={state.committing || undefined}
                  onClick={handleCommit}
                >
                  {t('action.confirmImport', { count: writeCount })}
                </Button>
              </div>
            </div>
          </DataCard>
        </>
      )}

      <DataCard title={t('import.batches.title')} description={t('import.batches.desc')}>
        <DataState
          state={batchesDataState}
          shape='rows'
          skeletonRows={4}
          emptyLabel={t('import.batches.empty')}
          onRetry={batchesState === 'error' ? retryBatches : undefined}
        >
          {batches !== null && (
            <div className={css.batchesBody}>
              <div className={css.tableWrap} role='region' aria-label={t('import.batches.title')} tabIndex={0}>
                <table className={css.dataTable} aria-busy={batchesBusy || undefined}>
                  <thead>
                    <tr>
                      <th scope='col'>{t('column.batchTime')}</th>
                      <th scope='col'>{t('column.batchFile')}</th>
                      <th scope='col'>{t('column.batchPeriod')}</th>
                      <th scope='col'>{t('column.batchRange')}</th>
                      <th scope='col' className={css.numCol}>{t('column.batchRead')}</th>
                      <th scope='col' className={css.numCol}>{t('column.batchWritten')}</th>
                      <th scope='col' className={css.numCol}>{t('column.batchSkipped')}</th>
                      <th scope='col' className={css.numCol}>{t('import.kpi.anomaly')}</th>
                      {/* 操作人（actorId）不在界面显示；import.batches.list 出参仍返回该字段。 */}
                    </tr>
                  </thead>
                  <tbody>
                    {batches.items.map(batch => (
                      <tr key={batch.batchId ?? `${batch.committedAt ?? ''}-${batch.fileName ?? ''}`}>
                        <td className={css.accountMono}>{formatStamp(batch.committedAt)}</td>
                        <td className={css.batchFileCell}>{batch.fileName ?? '—'}</td>
                        <td>{periodText(batch.periodLabel)}</td>
                        <td>{dateRangeText(batch.overtimeDateRange)}</td>
                        <td className={css.numCol}>{countText(batch.counts.total, localeTag)}</td>
                        <td className={css.numCol}>{countText(batch.counts.new + batch.counts.updated, localeTag)}</td>
                        <td className={css.numCol}>{countText(batch.counts.skipped, localeTag)}</td>
                        <td className={css.numCol}>{countText(batch.counts.anomaly, localeTag)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pager
                page={batchesPageRef.current}
                pageSize={IMPORT_PAGE_SIZE}
                total={batches.total}
                busy={batchesBusy}
                onPage={page => { loadBatches(page) }}
              />
            </div>
          )}
        </DataState>
      </DataCard>
    </div>
  )
}
