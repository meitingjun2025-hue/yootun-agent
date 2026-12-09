/**
 * 机器人绑定页：只读列表、搜索与计数。没有新增 / 编辑 / 删除 / 解绑入口——
 * 登记与解绑由 IM 机器人插件在客户端成功后调用服务端完成，本页只呈现汇总表。
 * @module
 */
import type { ReactNode } from 'react'
import { Button, Tag, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, DataState, FilterBar } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { botPlatformLabel, isBotPlatform } from './format.ts'
import type { Translate } from './locales.ts'
import type { BotBindingRow } from './schema.ts'
import type { WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'
import { QuotaDialog } from './QuotaDialog.tsx'

export interface BotBindingsPageProps {
  t: Translate
  ui: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** 列表加载失败后的重试回调（页面组件保留三列表同一次加载编排）。 */
  onReload: () => void
  /** 配额调整成功后的回调：同时刷新绑定列表与媒体任务页。 */
  onQuotaSaved: () => void
}

/** 可空文本单元格：null → quiet 占位；有值 → 等宽次要文本；`title` 为全文时单行省略，全文只在 title。 */
function MonoCell(props: { value: string | null; title?: boolean }): ReactNode {
  const { value, title } = props
  if (value === null) return <span className={css.quiet}>—</span>
  const className = title ? `${css.monoSecondary} ${css.ellipsisCell}` : css.monoSecondary
  return <span className={className} {...(title ? { title: value } : {})}>{value}</span>
}

/** 员工归属：账号为主行 mono，姓名为次行；两者都缺失时只显示未归属。 */
function OwnerCell(props: { row: BotBindingRow; t: Translate }): ReactNode {
  const { row, t } = props
  if (row.employeeAccount === null) return <span className={css.quiet}>{t('bots.employee.unassigned')}</span>
  return (
    <div>
      <span className={css.ownerAccount}>{row.employeeAccount}</span>
      {row.employeeDisplayName !== null && <span className={css.ownerDisplayName}>{row.employeeDisplayName}</span>}
    </div>
  )
}

/** 视频配额：非微信无配额；0/0 未分配；其他展示三值，余额为零追加已用尽。 */
function QuotaCell(props: { row: BotBindingRow; t: Translate }): ReactNode {
  const { row, t } = props
  if (row.platform !== 'weixin') return <span className={css.quiet}>—</span>
  const unassigned = row.videoQuotaTotal === 0 && row.videoQuotaUsed === 0
  const exhausted = row.videoQuotaBalance === 0
  return (
    <div className={css.quotaCell}>
      <span className={css.quotaValue}>
        <span className={css.quotaLabel}>{t('bots.quota.total')}</span>
        <span className={css.quotaNumber}>{row.videoQuotaTotal}</span>
      </span>
      <span className={css.quotaValue}>
        <span className={css.quotaLabel}>{t('bots.quota.used')}</span>
        <span className={css.quotaNumber}>{row.videoQuotaUsed}</span>
      </span>
      <span className={css.quotaValue}>
        <span className={css.quotaLabel}>{t('bots.quota.balance')}</span>
        <span className={`${css.quotaNumber} ${exhausted ? css.quotaBalanceError : ''}`}>{row.videoQuotaBalance}</span>
      </span>
      {unassigned && <Tag tone='outline'>{t('bots.quota.unassigned')}</Tag>}
      {exhausted && !unassigned && <Tag tone='danger'>{t('bots.quota.exhausted')}</Tag>}
    </div>
  )
}

/** 机器人绑定表格行。 */
function BotBindingTableRow(props: { row: BotBindingRow; t: Translate; onAdjust: () => void }): ReactNode {
  const { row, t, onAdjust } = props
  const platform = row.platform
  const wechat = platform === 'weixin'
  const titleParts = [row.bindingId, row.appId, row.endpoint].filter((value): value is string => value !== null)
  return (
    <tr {...(titleParts.length === 0 ? {} : { title: titleParts.join(' · ') })}>
      <td className={css.nowrapCell}>
        {platform !== null && isBotPlatform(platform)
          ? <Tag tone='neutral'>{botPlatformLabel(t, platform)}</Tag>
          : <MonoCell value={platform} />}
      </td>
      <td>
        <div>
          <span className={css.employeeName}>{row.botLabel ?? '—'}</span>
          <MonoCell value={row.installId} title />
        </div>
      </td>
      <td><MonoCell value={row.appId} /></td>
      <td className={css.ownerCell}><OwnerCell row={row} t={t} /></td>
      <td className={css.quotaCol}><QuotaCell row={row} t={t} /></td>
      <td className={css.endpointCol}><MonoCell value={row.endpoint} title /></td>
      <td className={css.nowrapCell}>{row.boundAt ?? '—'}</td>
      <td className={css.nowrapCell}>{row.lastReportedAt ?? '—'}</td>
      <td className={css.nowrapCell}>
        <Tag tone={row.enabled ? 'neutral' : 'outline'}>{row.enabled ? t('bot.enabled') : t('bot.disabled')}</Tag>
      </td>
      <td className={css.rowActionCol}>
        <Tooltip label={t('bots.quota.unsupported')} disabled={wechat}>
          <Button variant='ghost' size='sm' disabled={!wechat} onClick={onAdjust}>
            {t('bots.quota.adjust')}
          </Button>
        </Tooltip>
      </td>
    </tr>
  )
}

/** 大小写不敏感的 client 侧搜索：名称 / App ID / 安装 ID / 平台原码。 */
function matchesSearch(row: BotBindingRow, search: string): boolean {
  if (search === '') return true
  const needle = search.toLowerCase()
  return [row.botLabel, row.appId, row.installId, row.platform].some(value => value !== null && value.toLowerCase().includes(needle))
}

/**
 * Render the bot bindings tab body.
 * @param props.t - page translate function.
 * @param props.ui - the whole page reducer state.
 * @param props.dispatch - page reducer dispatch.
 * @param props.onReload - retry the page lists after a bindings load failure.
 * @returns the bot bindings page element.
 */
export function BotBindingsPage(props: BotBindingsPageProps): ReactNode {
  const { t, ui, dispatch, onReload, onQuotaSaved } = props
  const filtered = ui.bots.filter(row => matchesSearch(row, ui.botsSearch))
  return (
    <div className={css.page}>
      <DataCard title={t('bots.title')} description={t('bots.desc')} state={ui.botsState === 'idle' ? 'loading' : ui.botsState} onRetry={onReload}>
        <FilterBar
          search={{
            value: ui.botsSearch,
            placeholder: t('bots.search'),
            onChange: value => { dispatch({ type: 'bots.search', value }) },
          }}
        >
          <span className={css.countText}>{t('bots.count', { count: filtered.length })}</span>
        </FilterBar>
        <div className={css.tableWrap}>
          <table className={css.dataTable}>
            <thead>
              <tr>
                <th scope='col'>{t('col.platform')}</th>
                <th scope='col'>{t('col.botLabel')}</th>
                <th scope='col'>{t('col.appId')}</th>
                <th scope='col' className={css.ownerCell}>{t('bots.col.employee')}</th>
                <th scope='col' className={css.quotaCol}>{t('bots.col.videoQuota')}</th>
                <th scope='col' className={css.endpointCol}>{t('col.endpoint')}</th>
                <th scope='col'>{t('col.boundAt')}</th>
                <th scope='col'>{t('col.lastReportedAt')}</th>
                <th scope='col'>{t('col.enabled')}</th>
                <th scope='col' className={css.rowActionCol}>{t('bots.quota.adjust')}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((row, index) => (
                <BotBindingTableRow
                  key={`${row.installId ?? index}:${row.platform ?? ''}:${row.appId ?? ''}`}
                  row={row}
                  t={t}
                  onAdjust={() => { dispatch({ type: 'quotaDialog.open', row }) }}
                />
              ))}
            </tbody>
          </table>
        </div>
        {ui.botsState === 'ready' && filtered.length === 0 && <DataState state='empty' emptyLabel={t('bots.empty')} />}
      </DataCard>
      <QuotaDialog t={t} ui={ui} dispatch={dispatch} onSaved={onQuotaSaved} />
    </div>
  )
}
