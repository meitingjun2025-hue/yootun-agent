/**
 * 媒体任务只读详情弹窗：打开时拉取完整投影，产物只提供用户主动打开的链接，
 * 不自动加载任何图像或视频。
 * @module
 */
import { useEffect, type ReactNode } from 'react'
import { Button, JsonTree, Modal, Tag, useClipboardCopy } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { failureOf, fetchMediaTaskDetail } from './flows.ts'
import { jsonTreeLabels, mediaKindLabel, mediaOutputExpired, mediaStatusGroup, mediaStatusLabel, mediaStatusTone, mediaTimeText } from './format.ts'
import type { Translate } from './locales.ts'
import type { MediaOutputRow } from './schema.ts'
import type { MediaDetailDialogState, WorkbenchUiAction } from './workbench-ui.ts'

/** 进程内请求序号：闭包比对防止旧行响应覆盖新弹窗状态。 */
let mediaDetailRequestSeq = 0

/** 官方 JsonTree 可承载的 JSON 容器类型。 */
type JsonContainer = Record<string, unknown> | unknown[]

/** JSON 自由形态的安全容器判定；对象与数组都可交给 JsonTree。 */
function isJsonContainer(value: unknown): value is JsonContainer {
  return value !== null && typeof value === 'object'
}

export interface MediaTaskDetailDialogProps {
  t: Translate
  detail: MediaDetailDialogState
  dispatch: (action: WorkbenchUiAction) => void
}

/** JSON 自由形态的安全对象判定；数组与 null 之外的普通对象返回 true。 */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 详情字段网格中的一项。 */
function DetailItem(props: { label: string; children: ReactNode }): ReactNode {
  return (
    <div>
      <dt className={css.detailLabel}>{props.label}</dt>
      <dd className={css.detailValue}>{props.children}</dd>
    </div>
  )
}

/** 已知请求键的结构化摘要；未知键不猜语义，留在下方请求原文。 */
function structuredSummaryOf(request: unknown, t: Translate): Array<{ label: string; value: string }> {
  if (!isJsonObject(request)) return []
  const entries: Array<{ label: string; value: string }> = []
  const readText = (key: string, label: string): void => {
    const value = request[key]
    if (value === null || value === undefined || value === '') return
    entries.push({ label, value: String(value) })
  }
  readText('size', t('media.detail.field.size'))
  readText('watermark', t('media.detail.field.watermark'))
  readText('ratio', t('media.detail.field.ratio'))
  readText('duration', t('media.detail.field.duration'))
  readText('resolution', t('media.detail.field.resolution'))
  const generateAudio = typeof request.generate_audio === 'boolean'
    ? request.generate_audio
    : request.generateAudio
  if (typeof generateAudio === 'boolean') {
    entries.push({ label: t('media.detail.field.generateAudio'), value: String(generateAudio) })
  }
  return entries
}

/** 产物卡片：有效期用文本时间，过期只追加警示 Tag。 */
function OutputCard(props: { output: MediaOutputRow; t: Translate }): ReactNode {
  const { output, t } = props
  const expired = mediaOutputExpired(output.expiresAt)
  const dimensions = output.width === null && output.height === null
    ? '—'
    : `${output.width ?? '—'}×${output.height ?? '—'}`
  return (
    <div className={css.outputCard}>
      <span className={css.detailLabel}>{t('media.detail.output.type')}: {output.type ?? '—'}</span>
      <span className={css.outputMeta}>
        {t('media.detail.output.format')}: {output.format ?? '—'}
        {' · '}
        {t('media.detail.output.size')}: {output.size ?? '—'}
        {' · '}
        {t('media.detail.output.dimensions')}: {dimensions}
      </span>
      <span className={css.outputMeta}>{t('media.detail.output.expires', { time: mediaTimeText(output.expiresAt) })}</span>
      {expired && <Tag tone='warning'>{t('media.detail.output.expired')}</Tag>}
      {output.url !== null && (
        <a className={css.outputLink} href={output.url} target='_blank' rel='noreferrer'>{t('media.detail.output.open')}</a>
      )}
    </div>
  )
}

/**
 * Render the media task detail modal.
 * @param props.t - page translate function.
 * @param props.detail - fixed source row and detail load state.
 * @param props.dispatch - page reducer dispatch.
 * @returns the modal element, or null while closed.
 */
export function MediaTaskDetailDialog(props: MediaTaskDetailDialogProps): ReactNode {
  const { t, detail, dispatch } = props
  const row = detail.row
  const { copied, onCopy } = useClipboardCopy(row.id)
  const labels = jsonTreeLabels(t)

  useEffect(() => {
    mediaDetailRequestSeq += 1
    const requestSeq = mediaDetailRequestSeq
    const controller = new AbortController()
    void fetchMediaTaskDetail(row.id).then(
      loaded => {
        if (requestSeq === mediaDetailRequestSeq && !controller.signal.aborted) dispatch({ type: 'mediaDetail.loaded', detail: loaded })
      },
      error => {
        if (requestSeq === mediaDetailRequestSeq && !controller.signal.aborted) dispatch({ type: 'mediaDetail.failed', failure: failureOf(error) })
      },
    )
    return () => { controller.abort() }
  }, [detail.attempt, dispatch, row.id])

  const request = detail.detail?.request
  const prompt = detail.detail?.prompt ?? null
  const hasRequest = isJsonObject(request) && Object.keys(request).length > 0
  const summary = structuredSummaryOf(request, t)
  const result = detail.detail?.result
  const createdBy = detail.detail?.createdBy ?? row.createdBy

  return (
    <Modal
      open
      onClose={() => { dispatch({ type: 'mediaDetail.close' }) }}
      title={t('media.detail.title')}
      description={t('media.detail.desc')}
      closeLabel={t('action.close')}
      className={css.detailDialog as string}
      footer={(
        <div className={css.dialogFooter}>
          <Button variant='outline' size='sm' onClick={onCopy}>
            {copied ? t('media.detail.copied') : t('media.detail.copyId')}
          </Button>
          <Button variant='primary' size='md' onClick={() => { dispatch({ type: 'mediaDetail.close' }) }}>
            {t('action.close')}
          </Button>
        </div>
      )}
    >
      <div className={css.detailScroll}>
        <DataState
          state={detail.state === 'idle' ? 'loading' : detail.state}
          shape='rows'
          onRetry={() => { dispatch({ type: 'mediaDetail.open', row }) }}
        >
          {detail.detail === null ? null : (
            <>
              <section className={css.detailSection}>
                <h3>{t('media.detail.basic')}</h3>
                <dl className={css.detailGrid}>
                  <DetailItem label={t('media.col.id')}><span className={css.monoSecondary}>{detail.detail.id ?? '—'}</span></DetailItem>
                  <DetailItem label={t('media.col.kind')}>{mediaKindLabel(t, detail.detail.kind)}</DetailItem>
                  <DetailItem label={t('media.col.model')}>{row.model ?? '—'}</DetailItem>
                  <DetailItem label={t('media.col.status')}>
                    <span className={css.statusCell}>
                      <Tag tone={mediaStatusTone(detail.detail.status)}>{mediaStatusLabel(t, detail.detail.status)}</Tag>
                      <span className={css.statusGroup}>{mediaStatusGroup(t, detail.detail.status)}</span>
                    </span>
                  </DetailItem>
                  <DetailItem label={t('media.detail.channelStatus')}>{detail.detail.channelStatus ?? '—'}</DetailItem>
                  <DetailItem label={t('media.col.createdBy')}>
                    {createdBy === null || createdBy === 'unknown'
                      ? <span className={css.quiet}>{t('media.creator.unknown')}</span>
                      : <span className={css.creatorAccount}>{createdBy}</span>}
                  </DetailItem>
                  <DetailItem label={t('media.col.robotId')}>
                    <span className={css.monoSecondary}>{detail.detail.robotId ?? row.robotId ?? '—'}</span>
                  </DetailItem>
                  <DetailItem label={t('media.col.createdAt')}>{mediaTimeText(detail.detail.createdAt)}</DetailItem>
                  <DetailItem label={t('media.detail.updatedAt')}>{mediaTimeText(detail.detail.updatedAt)}</DetailItem>
                  <DetailItem label={t('media.detail.referenceCount')}>{row.referenceCount}</DetailItem>
                </dl>
              </section>

              <section className={css.detailSection}>
                <h3>{t('media.detail.request')}</h3>
                {hasRequest || prompt !== null ? (
                  <>
                    {prompt !== null && (
                      <div>
                        <div className={css.detailLabel}>{t('media.detail.prompt')}</div>
                        <pre className={css.promptBlock}>{prompt}</pre>
                      </div>
                    )}
                    {summary.length > 0 && (
                      <dl className={css.detailGrid}>
                        {summary.map(item => (
                          <DetailItem key={item.label} label={item.label}>{item.value}</DetailItem>
                        ))}
                      </dl>
                    )}
                    {isJsonObject(request) && (
                      <div>
                        <div className={css.detailLabel}>{t('media.detail.requestRaw')}</div>
                        <div className={css.jsonBlock}>
                          <JsonTree data={request} label={t('media.detail.requestRaw')} labels={labels} />
                        </div>
                      </div>
                    )}
                  </>
                ) : <p className={css.detailValue}>{t('media.detail.noRequest')}</p>}
              </section>

              <section className={css.detailSection}>
                <h3>{t('media.detail.response')}</h3>
                {isJsonContainer(result) ? (
                  <div>
                    <div className={css.detailLabel}>{t('media.detail.responseRaw')}</div>
                    <div className={css.jsonBlock}>
                      <JsonTree data={result} label={t('media.detail.responseRaw')} labels={labels} />
                    </div>
                  </div>
                ) : <p className={css.detailValue}>{t('media.detail.noResponse')}</p>}
                <div>
                  <div className={css.detailLabel}>{t('media.detail.outputs')}</div>
                  {detail.detail.outputs.length === 0
                    ? <p className={css.detailValue}>{t('media.detail.noOutputs')}</p>
                    : detail.detail.outputs.map((output, index) => (
                      <OutputCard key={`${output.url ?? 'output'}:${index}`} output={output} t={t} />
                    ))}
                </div>
              </section>

              {detail.detail.error !== null && (
                <section className={css.detailSection}>
                  <h3>{t('media.detail.error')}</h3>
                  <dl className={css.detailGrid}>
                    <DetailItem label={t('media.col.errorCode')}>
                      <span className={css.monoSecondary}>{detail.detail.error.code ?? '—'}</span>
                    </DetailItem>
                    <DetailItem label={t('media.detail.channelCode')}>
                      <span className={css.monoSecondary}>{detail.detail.error.channelCode ?? '—'}</span>
                    </DetailItem>
                    <DetailItem label={detail.detail.error.retryable ? t('media.detail.retryable') : t('media.detail.notRetryable')}>
                      <Tag tone={detail.detail.error.retryable ? 'info' : 'neutral'}>
                        {detail.detail.error.retryable ? t('media.detail.retryable') : t('media.detail.notRetryable')}
                      </Tag>
                    </DetailItem>
                    {detail.detail.error.message !== null && (
                      <DetailItem label={t('media.detail.error')}>{detail.detail.error.message}</DetailItem>
                    )}
                  </dl>
                </section>
              )}
            </>
          )}
        </DataState>
      </div>
    </Modal>
  )
}
