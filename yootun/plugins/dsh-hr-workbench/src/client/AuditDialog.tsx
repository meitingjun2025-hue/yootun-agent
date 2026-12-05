/**
 * 操作记录弹窗（hr-comptime-ledger 实施单 §1.5 / §2.4）：官方 Modal +
 * `audit.list`（分页 20）表格：时间 / 操作人 / 操作（登记 action 出词典文案，
 * 未登记显示原文）/ 对象（实体类型词典文案 + 标识 mono 截断）。列宽模型：
 * 时间 / 操作人 / 操作 / 展开四列表头收到各自内容宽，对象列占据剩余宽度，
 * 空间不足时标识在列内省略号截断、完整值在 title。行展开显示
 * 变更前 / 变更后（审计 JSON 键值原样，mono 次级色；before 为 null 显示「—」，
 * `credit.created` 等建档动作的常态）。分页与展开态在组件内承载（reducer
 * §3.4 冻结字段不含弹窗内分页）；挂载拉首页，切页保留展开行随数据重挂。
 * @module
 */
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, DataState, Pager } from '@yootun/dsh-client-ui-kit'
import { fetchAudit, AUDIT_PAGE_SIZE } from './flows.ts'
import { actorText, auditActionKey, auditEntityKey, auditJsonText, formatStamp } from './format.ts'
import type { Translate } from './locales.ts'
import type { AuditData } from './schema.ts'
import css from './workbench.module.css'

export interface AuditDialogProps {
  t: Translate
  onClose: () => void
}

/** 行唯一键（审计行无独立 id；索引 + 时间 + 实体标识拼合，同页内稳定）。 */
function rowKey(index: number, createdAt: string | null, entityId: string | null): string {
  return `${index}-${createdAt ?? ''}-${entityId ?? ''}`
}

/**
 * Render the audit-log dialog.
 * @param props.t - page translate function.
 * @param props.onClose - close handler (Escape / mask / cancel button).
 * @returns the dialog.
 */
export function AuditDialog(props: AuditDialogProps): ReactNode {
  const { t } = props
  const [data, setData] = useState<AuditData | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const pageRef = useRef(1)
  const seq = useRef(0)

  const load = (page: number): void => {
    const token = ++seq.current
    pageRef.current = page
    setBusy(true)
    void fetchAudit(page).then(next => {
      if (seq.current !== token) return
      setData(next)
      setLoadState('ready')
      setBusy(false)
    }).catch(() => {
      if (seq.current !== token) return
      setLoadState('error')
      setBusy(false)
    })
  }

  useEffect(() => {
    load(1)
    return () => { seq.current += 1 }
  }, [])

  const toggle = (key: string): void => {
    setExpanded(previous => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const dataState = loadState === 'ready' && (data === null || data.items.length === 0)
    ? 'empty'
    : loadState

  return (
    <Modal
      open
      onClose={props.onClose}
      title={t('audit.title')}
      closeLabel={t('action.close')}
      className={css.auditDialog as string}
      contentClassName={css.auditDialogContent as string}
    >
      <DataCard title={t('audit.title')}>
        <DataState
          state={dataState}
          shape='rows'
          skeletonRows={4}
          emptyLabel={t('audit.empty')}
          onRetry={loadState === 'error' ? () => { load(pageRef.current) } : undefined}
        >
          {data !== null && (
            <div className={css.batchesBody}>
              <div className={css.tableWrap} role='region' aria-label={t('audit.title')} tabIndex={0}>
                <table className={`${css.dataTable} ${css.auditTable}`} aria-busy={busy || undefined}>
                  <thead>
                    <tr>
                      <th scope='col'>{t('column.batchTime')}</th>
                      <th scope='col'>{t('column.actor')}</th>
                      <th scope='col'>{t('column.action')}</th>
                      <th scope='col' className={css.auditObjectCol}>{t('audit.object')}</th>
                      <th scope='col' className={css.auditExpandCol} aria-label={t('audit.before')} />
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((row, index) => {
                      const key = rowKey(index, row.createdAt, row.entityId)
                      const open = expanded.has(key)
                      const entityKey = row.entityType === null ? null : auditEntityKey(row.entityType)
                      const actionKey = row.action === null ? null : auditActionKey(row.action)
                      const before = auditJsonText(row.before)
                      const after = auditJsonText(row.after)
                      return (
                        <Fragment key={key}>
                          <tr>
                            <td className={css.accountMono}>{formatStamp(row.createdAt)}</td>
                            <td className={css.accountMono}>{actorText(row.actorId)}</td>
                            <td className={css.auditActionCell}>{actionKey !== null ? t(actionKey) : (row.action ?? '—')}</td>
                            <td className={css.auditObjectCol}>
                              <div className={css.auditObjectCell}>
                                <span className={css.auditEntityName}>{entityKey !== null ? t(entityKey) : (row.entityType ?? '—')}</span>
                                <span className={css.accountMono} title={row.entityId ?? undefined}>{row.entityId ?? '—'}</span>
                              </div>
                            </td>
                            <td className={css.auditExpandCol}>
                              <Button
                                variant='ghost'
                                size='sm'
                                aria-expanded={open}
                                aria-label={open ? t('audit.after') : t('audit.before')}
                                onClick={() => { toggle(key) }}
                              >
                                {open ? '▾' : '▸'}
                              </Button>
                            </td>
                          </tr>
                          {open && (
                            <tr className={css.auditDetailRow}>
                              <td colSpan={5}>
                                <div className={css.auditDetail}>
                                  <span className={css.auditDetailLabel}>{t('audit.before')}</span>
                                  <pre className={css.auditJson}>{before ?? '—'}</pre>
                                  <span className={css.auditDetailLabel}>{t('audit.after')}</span>
                                  <pre className={css.auditJson}>{after ?? '—'}</pre>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <Pager
                page={pageRef.current}
                pageSize={AUDIT_PAGE_SIZE}
                total={data.total}
                busy={busy}
                onPage={page => { load(page) }}
              />
            </div>
          )}
        </DataState>
      </DataCard>
    </Modal>
  )
}
