/** client 半：root `main` 中央面板 + `sidebar.panellist` 入口，注册寿命绑定 `whileAllowed('sysmgmt')`。 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@yootun/dsh-workbench-access'
import { zh, en, NS, type SysmgmtLocaleKey } from './locales.ts'
import './kit-styles.ts'
import { WorkbenchIcon } from './WorkbenchIcon.tsx'
import { WorkbenchPage, type SysmgmtLocale, type WorkbenchPageProps } from './WorkbenchPage.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'yootun.sysmgmtWorkbench': SysmgmtLocaleKey }
}

export const PANEL_ID = 'sysmgmt-workbench' as MainPanelId
export const PANEL_ORDER = 54
/** 本工作台在可见性枚举中的 id（与 PANEL_ID 去掉 `-workbench` 后缀一致）。 */
export const WORKBENCH_ID = 'sysmgmt' as const
export const inject = ['slots', 'locale', 'yootunWorkbenchAccess']

export function createWorkbenchLocaleSeat(face: { subscribe(fn: () => void): () => void; getSnapshot(): { active: string } }): SysmgmtLocale {
  return { subscribe: fn => face.subscribe(fn), getSnapshot: () => face.getSnapshot() }
}

export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yootun-sysmgmt-workbench: dictionaries')
  const locale = createWorkbenchLocaleSeat(ctx.locale)
  const injected = (): WorkbenchPageProps => ({
    locale,
    access: ctx.yootunWorkbenchAccess,
    t: (key, values) => {
      const text = t(key)
      if (values === undefined) return text
      return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
        const value = values[token]
        return value === undefined ? match : String(value)
      })
    },
  })
  ctx.effect(() => ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, () => {
    const withdrawMain = ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: injected }, WorkbenchPage))
    const withdrawEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, locale: NS, label: () => t('panel') }, WorkbenchIcon))
    return () => { withdrawEntry(); withdrawMain() }
  }), 'yootun-sysmgmt-workbench: main + panellist')
}
