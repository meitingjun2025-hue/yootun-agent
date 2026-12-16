/**
 * 创作台 client 半：root `main` 中央面板 + `sidebar.panellist` 入口
 * （plugin-ui-ux §2.1：一个业务域一个面板、locale-aware 名称、order）。词典
 * zh 为键集事实源；页面组件经 ctx.effect 注册并在卸载时释放。
 * 注册寿命绑定 `ctx.yootunWorkbenchAccess.whileAllowed('creative')` 的严格判定
 * （1215 实施单 §2.6.2）：unknown / 不可用 / 兼容开放 / 无可信员工一律不注册，
 * 同角色换人先注销再注册；员工读面经 employee observable 保留给页面渲染。
 * @module
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@yootun/dsh-workbench-access'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { NS, PANEL_ID, PANEL_ORDER, WORKBENCH_ID } from '../constants.ts'
import { zh, en, type CreativeLocaleKey } from './locales.ts'
import './kit-styles.ts'
import { WorkbenchIcon } from './WorkbenchIcon.tsx'
import { WorkbenchPage, type WorkbenchLocale, type WorkbenchPageProps } from './WorkbenchPage.tsx'

export { NS, zh, en, type CreativeLocaleKey } from './locales.ts'
export { PANEL_ID, PANEL_ORDER, WORKBENCH_ID } from '../constants.ts'
export { WorkbenchIcon } from './WorkbenchIcon.tsx'
export { WorkbenchPage, type EmployeeObservable, type WorkbenchLocale, type WorkbenchPageProps } from './WorkbenchPage.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** 创作台文案。 */
    'yootun.creativeWorkbench': CreativeLocaleKey
  }
}

/** Required client services (cordis fiber inject). */
export const inject = ['slots', 'locale', 'yootunWorkbenchAccess']

/**
 * WorkbenchPage 的 locale 座位工厂：箭头包装 face 的 subscribe/getSnapshot
 * （ctx.locale 是类实例，解构后 this 丢失，箭头闭包保住接收者）。`apply` 与
 * 测试共用本工厂；不要在 apply 内内联座位对象。
 * @param face - 官方 LocaleFace（ctx.locale）。
 * @returns the page locale seat.
 */
export function createWorkbenchLocaleSeat(face: { subscribe(fn: () => void): () => void; getSnapshot(): { active: string } }): WorkbenchLocale {
  return {
    subscribe: (fn) => face.subscribe(fn),
    getSnapshot: () => face.getSnapshot(),
  }
}

/**
 * Mount the central panel and the sidebar entry.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yootun-creative-workbench: dictionaries')

  const locale = createWorkbenchLocaleSeat(ctx.locale)

  const injected = (): WorkbenchPageProps => ({
    locale,
    t: (key, values) => {
      const text = t(key)
      if (values === undefined) return text
      return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
        const value = values[token]
        return value === undefined ? match : String(value)
      })
    },
    employee: ctx.yootunWorkbenchAccess.employee,
  })

  const registerPanels = (): (() => void) => {
    const withdrawMain = ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: injected,
    }, WorkbenchPage))
    const withdrawEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: PANEL_ORDER,
      locale: NS,
      label: () => t('panel'),
    }, WorkbenchIcon))
    return () => {
      withdrawEntry()
      withdrawMain()
    }
  }
  ctx.effect(() => ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, registerPanels), 'yootun-creative-workbench: main + panellist')
}
