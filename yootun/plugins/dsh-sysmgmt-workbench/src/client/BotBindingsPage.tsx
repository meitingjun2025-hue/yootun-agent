/**
 * 机器人绑定页：列表、搜索与计数，以及微信机器人的视频额度调整入口。没有
 * 新增 / 编辑 / 删除 / 解绑入口——登记与解绑由 IM 机器人插件在客户端成功后
 * 调用服务端完成。宽容器呈现汇总表，窄容器以卡片列表替代表格。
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
  /** 页面内刷新与列表失败重试回调：只重拉机器人绑定列表，不触发员工 / 角色列表。 */
  onRefresh: () => void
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

/** 员工归属：只呈现 mono 次色账号，全文由 title 承载；null 仍表示未归属。 */
function OwnerCell(props: { row: BotBindingRow; t: Translate }): ReactNode {
  const { row, t } = props
  if (row.employeeAccount === null) return <span className={css.quiet}>{t('bots.employee.unassigned')}</span>
  return <MonoCell value={row.employeeAccount} title />
}

/** 视频配额：非微信居中占位；微信三值与表头子列共用一套固定网格；分配过的额度用尽标已用尽。 */
function QuotaCell(props: { row: BotBindingRow; t: Translate }): ReactNode {
  const { row, t } = props
  if (row.platform !== 'weixin') return <div className={css.quotaEmpty}><span className={css.quiet}>—</span></div>
  const exhausted = row.videoQuotaBalance === 0
  const granted = row.videoQuotaTotal > 0
  return (
    <div className={css.quotaGrid}>
      <span className={css.quotaNumber}>{row.videoQuotaTotal}</span>
      <span className={css.quotaNumber}>{row.videoQuotaUsed}</span>
      <span className={`${css.quotaNumber} ${exhausted ? css.quotaBalanceError : ''}`}>{row.videoQuotaBalance}</span>
      <span className={css.quotaFlag}>
        {granted && exhausted && <Tag tone='danger'>{t('bots.quota.exhausted')}</Tag>}
      </span>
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
        <AdjustQuotaButton disabled={!wechat} hint={wechat ? undefined : t('bots.quota.unsupported')} onClick={onAdjust}>
          {t('bots.quota.adjust')}
        </AdjustQuotaButton>
      </td>
    </tr>
  )
}

/** 卡片行可见字段标签与值；空值仍保持「—」占位。 */
function BotCardField(props: { label: string; children: ReactNode }): ReactNode {
  return (
    <div className={css.botCardField}>
      <span className={css.botCardLabel}>{props.label}</span>
      <span className={css.botCardValue}>{props.children}</span>
    </div>
  )
}

/** 卡片内的 mono 标识：窄容器下表格不显示，全文换行呈现，全文同时留在 title。 */
function CardMono(props: { value: string | null }): ReactNode {
  const { value } = props
  if (value === null) return <span className={css.quiet}>—</span>
  return <span className={`${css.monoSecondary} ${css.botCardMono}`} title={value}>{value}</span>
}

/** 表格与卡片共用的额度入口；卡片上下文传入 44px 触达类。 */
function AdjustQuotaButton(props: {
  children: ReactNode
  className?: string | undefined
  disabled: boolean
  hint?: string | undefined
  onClick: () => void
}): ReactNode {
  const { children, className, disabled, hint, onClick } = props
  return (
    <Tooltip label={hint ?? ''} disabled={hint === undefined}>
      <Button variant='ghost' size='sm' className={className} disabled={disabled} onClick={onClick}>
        {children}
      </Button>
    </Tooltip>
  )
}

/** 机器人绑定卡片行：窄容器下替代横滚表格，动作与表格行共用同一个 dispatch。 */
function BotBindingCard(props: { row: BotBindingRow; t: Translate; onAdjust: () => void }): ReactNode {
  const { row, t, onAdjust } = props
  const platform = row.platform
  const wechat = platform === 'weixin'
  const exhausted = row.videoQuotaBalance === 0
  const granted = row.videoQuotaTotal > 0
  return (
    <li className={css.botCard}>
      <div className={css.botCardTags}>
        {platform !== null && isBotPlatform(platform)
          ? <Tag tone='neutral'>{botPlatformLabel(t, platform)}</Tag>
          : <span className={css.monoSecondary}>{platform ?? '—'}</span>}
        <Tag tone={row.enabled ? 'neutral' : 'outline'}>{row.enabled ? t('bot.enabled') : t('bot.disabled')}</Tag>
      </div>
      <BotCardField label={t('col.botLabel')}>
        <span className={css.employeeName}>{row.botLabel ?? '—'}</span>
      </BotCardField>
      <BotCardField label={t('bots.col.installId')}>
        <CardMono value={row.installId} />
      </BotCardField>
      <BotCardField label={t('col.appId')}><CardMono value={row.appId} /></BotCardField>
      <BotCardField label={t('bots.col.employee')}>
        {row.employeeAccount === null
          ? <span className={css.quiet}>{t('bots.employee.unassigned')}</span>
          : <MonoCell value={row.employeeAccount} title />}
      </BotCardField>
      <BotCardField label={t('bots.col.videoQuota')}>
        {wechat ? (
          <span className={css.botCardQuota}>
            <span className={css.botCardQuotaItem}>{t('bots.quota.total')} {row.videoQuotaTotal}</span>
            <span className={css.botCardQuotaItem}>{t('bots.quota.used')} {row.videoQuotaUsed}</span>
            <span className={`${css.botCardQuotaItem} ${exhausted ? css.quotaBalanceError : ''}`}>{t('bots.quota.balance')} {row.videoQuotaBalance}</span>
            {granted && exhausted && <Tag tone='danger'>{t('bots.quota.exhausted')}</Tag>}
          </span>
        ) : <span className={css.quiet}>—</span>}
      </BotCardField>
      <BotCardField label={t('col.boundAt')}>{row.boundAt ?? '—'}</BotCardField>
      <div className={css.botCardAction}>
        <AdjustQuotaButton className={css.buttonReach44} disabled={!wechat} hint={wechat ? undefined : t('bots.quota.unsupported')} onClick={onAdjust}>
          {t('bots.quota.adjust')}
        </AdjustQuotaButton>
      </div>
    </li>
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
  const { t, ui, dispatch, onRefresh, onQuotaSaved } = props
  const filtered = ui.bots.filter(row => matchesSearch(row, ui.botsSearch))
  return (
    <div className={css.page}>
      <DataCard title={t('bots.title')} description={t('bots.desc')} state={ui.botsState === 'idle' ? 'loading' : ui.botsState} onRetry={onRefresh}>
        <FilterBar
          search={{
            value: ui.botsSearch,
            placeholder: t('bots.search'),
            onChange: value => { dispatch({ type: 'bots.search', value }) },
          }}
        >
          <span className={css.countText}>{t('bots.count', { count: filtered.length })}</span>
          <Button variant='ghost' size='sm' onClick={onRefresh}>{t('bots.refresh')}</Button>
        </FilterBar>
        <div className={`${css.tableWrap} ${css.botsTableWrap}`}>
          <table className={`${css.dataTable} ${css.botsTable}`}>
            <thead>
              <tr>
                <th scope='col'>{t('col.platform')}</th>
                <th scope='col'>{t('col.botLabel')}</th>
                <th scope='col'>{t('col.appId')}</th>
                <th scope='col' className={css.ownerCell}>{t('bots.col.employee')}</th>
                <th scope='col' className={css.quotaCol}>
                  <div className={css.quotaGrid}>
                    <span className={css.quotaGroupLabel}>{t('bots.col.videoQuota')}</span>
                    <span className={css.quotaLabel}>{t('bots.quota.total')}</span>
                    <span className={css.quotaLabel}>{t('bots.quota.used')}</span>
                    <span className={css.quotaLabel}>{t('bots.quota.balance')}</span>
                  </div>
                </th>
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
                  key={`table:${row.botLabel ?? index}:${row.installId ?? ''}:${row.platform ?? ''}:${row.appId ?? ''}`}
                  row={row}
                  t={t}
                  onAdjust={() => { dispatch({ type: 'quotaDialog.open', row }) }}
                />
              ))}
            </tbody>
          </table>
        </div>
        <ul className={css.botCards} aria-label={t('bots.title')}>
          {filtered.map((row, index) => (
            <BotBindingCard
              key={`card:${row.botLabel ?? index}:${row.installId ?? ''}:${row.platform ?? ''}:${row.appId ?? ''}`}
              row={row}
              t={t}
              onAdjust={() => { dispatch({ type: 'quotaDialog.open', row }) }}
            />
          ))}
        </ul>
        {ui.botsState === 'ready' && filtered.length === 0 && <DataState state='empty' emptyLabel={t('bots.empty')} />}
      </DataCard>
      <QuotaDialog t={t} ui={ui} dispatch={dispatch} onSaved={onQuotaSaved} />
    </div>
  )
}
