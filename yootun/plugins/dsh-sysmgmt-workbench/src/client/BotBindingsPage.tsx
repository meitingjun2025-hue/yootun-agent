/**
 * 机器人绑定页：只读列表、搜索与计数。没有新增 / 编辑 / 删除 / 解绑入口——
 * 登记与解绑由 IM 机器人插件在客户端成功后调用服务端完成，本页只呈现汇总表。
 * @module
 */
import type { ReactNode } from 'react'
import { Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, DataState, FilterBar } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { botPlatformLabel, isBotPlatform } from './format.ts'
import type { Translate } from './locales.ts'
import type { BotBindingRow } from './schema.ts'
import type { WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'

export interface BotBindingsPageProps {
  t: Translate
  ui: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** 列表加载失败后的重试回调（页面组件保留三列表同一次加载编排）。 */
  onReload: () => void
}

/** 可空文本单元格：null → quiet 占位；有值 → 等宽次要文本；`title` 为全文时单行省略，全文只在 title。 */
function MonoCell(props: { value: string | null; title?: boolean }): ReactNode {
  const { value, title } = props
  if (value === null) return <span className={css.quiet}>—</span>
  const className = title ? `${css.monoSecondary} ${css.ellipsisCell}` : css.monoSecondary
  return <span className={className} {...(title ? { title: value } : {})}>{value}</span>
}

/** 机器人绑定表格行。 */
function BotBindingTableRow(props: { row: BotBindingRow; t: Translate }): ReactNode {
  const { row, t } = props
  const platform = row.platform
  return (
    <tr>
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
      <td><MonoCell value={row.endpoint} title /></td>
      <td className={css.nowrapCell}>{row.boundAt ?? '—'}</td>
      <td className={css.nowrapCell}>{row.lastReportedAt ?? '—'}</td>
      <td className={css.nowrapCell}>
        <Tag tone={row.enabled ? 'neutral' : 'outline'}>{row.enabled ? t('bot.enabled') : t('bot.disabled')}</Tag>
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
  const { t, ui, dispatch, onReload } = props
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
                <th scope='col'>{t('col.endpoint')}</th>
                <th scope='col'>{t('col.boundAt')}</th>
                <th scope='col'>{t('col.lastReportedAt')}</th>
                <th scope='col'>{t('col.enabled')}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((row, index) => (
                <BotBindingTableRow key={`${row.installId ?? index}:${row.platform ?? ''}:${row.appId ?? ''}`} row={row} t={t} />
              ))}
            </tbody>
          </table>
        </div>
        {ui.botsState === 'ready' && filtered.length === 0 && <DataState state='empty' emptyLabel={t('bots.empty')} />}
      </DataCard>
    </div>
  )
}
