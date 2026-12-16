/**
 * 创作台页面（最小可渲染入口）：企业页面壳 + 头部 + 员工身份读面。图片生成、
 * 参考图与本地图库尚未开放，本页面不渲染任何业务操作、不调用 Host，文案如实
 * 说明开放范围；员工读面经 employee observable 订阅（与注册寿命共用同一通知轴）。
 * @module
 */
import { useSyncExternalStore, type ReactNode } from 'react'
import { DataState, KitLocaleProvider, PluginHeader, PluginPageShell, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import type { AccessEmployee } from '@yootun/dsh-workbench-access'
import type { CreativeLocaleKey } from './locales.ts'

/** locale 服务的订阅座位（官方 LocaleFace 的 subscribe/getSnapshot 投影）。 */
export interface WorkbenchLocale {
  /** 快照变化通知；返回退订函数。 */
  subscribe(fn: () => void): () => void
  /** 当前快照（两次变化之间引用稳定）。 */
  getSnapshot(): { active: string }
}

/** employee observable 的结构面（与 `ctx.yootunWorkbenchAccess.employee` 同构）。 */
export interface EmployeeObservable {
  /** 员工读面变化通知；返回退订函数。 */
  subscribe(listener: () => void): () => void
  /** 当前员工投影；未解析为 null。 */
  getSnapshot(): AccessEmployee | null
}

export interface WorkbenchPageProps {
  locale: WorkbenchLocale
  t: (key: CreativeLocaleKey, values?: Record<string, string | number>) => string
  /** 员工读面；缺省（测试替身未提供）与未解析同样按「正在确认身份」呈现。 */
  employee?: EmployeeObservable | undefined
}

/** locale 缺省时未订阅员工读面的常量退订。 */
function subscribeNone(): () => void {
  return () => undefined
}

/** 由官方快照 active id 归一语言标签（未知值落 en）。 */
function localeTagOf(active: string): 'zh' | 'en' {
  return active.startsWith('zh') ? 'zh' : 'en'
}

/**
 * Render the minimal creative-workbench entry: shell, header and the signed-in
 * employee. No business actions are rendered.
 * @param props.locale - the locale seat.
 * @param props.t - the plugin translate helper.
 * @param props.employee - the trusted employee read face, when provided.
 * @returns the page region element.
 */
export function WorkbenchPage(props: WorkbenchPageProps): ReactNode {
  const locale = useSyncExternalStore(props.locale.subscribe, props.locale.getSnapshot)
  const employee = useSyncExternalStore(
    props.employee?.subscribe ?? subscribeNone,
    props.employee?.getSnapshot ?? returnNullSnapshot,
  )
  const kitTranslate = localeTagOf(locale.active) === 'zh' ? createKitTranslate(kitZh) : createKitTranslate(kitEn)
  return (
    <KitLocaleProvider value={kitTranslate}>
      <PluginPageShell
        label={props.t('panel')}
        header={(
          <PluginHeader
            title={props.t('panel')}
            subtitle={props.t('panel.subtitle')}
          />
        )}
      >
        <section
          aria-label={props.t('identity.title')}
          style={{ margin: '16px 20px', display: 'flex', flexDirection: 'column', gap: '8px' }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0 }}>
            <span style={{ color: 'var(--dsw-text-color-secondary, inherit)', flexShrink: 0 }}>{props.t('identity.title')}</span>
            {employee === null
              ? <span role='status'>{props.t('identity.resolving')}</span>
              : (
                  <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {employee.displayName === '' ? employee.account : employee.displayName}
                    {employee.account === '' ? undefined : (
                      <span style={{ fontWeight: 400, marginInlineStart: '8px' }}>
                        {props.t('identity.account', { account: employee.account })}
                      </span>
                    )}
                  </span>
                )}
          </div>
          <DataState state='empty' emptyLabel={props.t('state.preparing')}>
            {/* `empty` 的补充说明由下方细节文案承担，emptyAction 留空（无伪操作）。 */}
          </DataState>
          <p style={{ margin: 0, color: 'var(--dsw-text-color-tertiary, inherit)' }}>{props.t('state.preparingDetail')}</p>
        </section>
      </PluginPageShell>
    </KitLocaleProvider>
  )
}

/** 未提供 employee 读面时的常量快照。 */
function returnNullSnapshot(): AccessEmployee | null {
  return null
}
