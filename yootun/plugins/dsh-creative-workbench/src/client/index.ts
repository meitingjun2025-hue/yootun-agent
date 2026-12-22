/**
 * 创作台 client 半：root `main` 中央面板 + `sidebar.panellist` 入口
 * （plugin-ui-ux §2.1：一个业务域一个面板、locale-aware 名称、order）。词典
 * 为页面词典与参考条 / 结果 / 图库 / 详情 / 画布五个单元词典的合并集（zh / en
 * 各自对象展开，键集互不重叠）；页面组件经 ctx.effect 注册并在卸载时释放。
 * 注册寿命绑定 `ctx.yootunWorkbenchAccess.whileAllowed('creative')` 的严格判定
 * （1215 实施单 §2.6.2）：unknown / 不可用 / 兼容开放 / 无可信员工一律不注册，
 * 同角色换人先注销再注册——注册回调内创建的 {@linkcode CreativeWorkbenchStore}
 * 随之重建，即「切员工清空草稿」（§1.3.7：草稿跨面板重挂载存活一个注册周期）；
 * 员工读面经 employee observable 保留给页面渲染。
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
import { zh, en } from './locales.ts'
import { refZh, refEn } from './reference-locales.ts'
import { resultZh, resultEn } from './result-locales.ts'
import { galleryZh, galleryEn } from './gallery-locales.ts'
import { detailZh, detailEn } from './detail-locales.ts'
import { canvasZh, canvasEn } from './canvas-locales.ts'
import { CreativeWorkbenchStore } from './creative-store.ts'
import './kit-styles.ts'
import { WorkbenchIcon } from './WorkbenchIcon.tsx'
import { WorkbenchPage, type MergedLocaleKey, type WorkbenchLocale, type WorkbenchPageProps, type WorkbenchTranslate } from './WorkbenchPage.tsx'

export { NS, zh, en, type CreativeLocaleKey } from './locales.ts'
export { refZh, refEn, type RefLocaleKey } from './reference-locales.ts'
export { resultZh, resultEn, type ResultLocaleKey } from './result-locales.ts'
export { galleryZh, galleryEn, type GalleryLocaleKey } from './gallery-locales.ts'
export { detailZh, detailEn, type DetailLocaleKey } from './detail-locales.ts'
export { canvasZh, canvasEn, type CanvasLocaleKey } from './canvas-locales.ts'
export { CreativeWorkbenchStore, type CreativePromptSegment, type CreativePromptDropSource, type CreativePromptDropResult, type CreativeWorkbenchState, type CreativeWorkbenchActions } from './creative-store.ts'
export { PROMPT_REF_DROP_MIME, parsePromptDropPayload, setPromptDropPayload, type PromptDropPayload, type PromptDropRef } from './drop-source.ts'
export { PromptEditor, type PromptEditorProps } from './PromptEditor.tsx'
export { PANEL_ID, PANEL_ORDER, WORKBENCH_ID } from '../constants.ts'
export { WorkbenchIcon } from './WorkbenchIcon.tsx'
export {
  WorkbenchPage,
  type EmployeeObservable,
  type MergedLocaleKey,
  type WorkbenchLocale,
  type WorkbenchPageProps,
  type WorkbenchTranslate,
} from './WorkbenchPage.tsx'

/** 合并后的注册词典（键集 = 页面 + 五单元；zh / en 全量同步）。 */
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** 创作台文案（页面与五单元合并键集）。 */
    'yootun.creativeWorkbench': MergedLocaleKey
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
 * 参考标签拍平文案工厂：读词典键 `ref.promptTagLabel`，标签文本带方括号；
 * 编辑器内标签的显示文案是另一个词典键 `ref.tagLabel`，不含方括号。`apply` 与
 * 测试共用本工厂；不要在 apply 内内联。
 * @param t - 插件命名空间的 translate（`ctx.locale.bind(NS)`）。
 * @returns the label function for the store's `promptRefLabel`.
 */
export function createPromptRefLabel(t: WorkbenchTranslate): (index: number) => string {
  return index => t('ref.promptTagLabel', { index })
}

/** 注册词典（zh / en 合并对象；键集 = 页面 + 五单元，互不重叠）。 */
const mergedDictionaries = {
  zh: { ...zh, ...refZh, ...resultZh, ...galleryZh, ...detailZh, ...canvasZh } satisfies Record<MergedLocaleKey, string>,
  en: { ...en, ...refEn, ...resultEn, ...galleryEn, ...detailEn, ...canvasEn } satisfies Record<MergedLocaleKey, string>,
}

/**
 * Mount the central panel and the sidebar entry.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, mergedDictionaries), 'yootun-creative-workbench: dictionaries')

  const locale = createWorkbenchLocaleSeat(ctx.locale)

  const injected = (store: CreativeWorkbenchStore): WorkbenchPageProps => ({
    locale,
    t: ((key: MergedLocaleKey, values?: Record<string, string | number>): string => {
      const text = t(key)
      if (values === undefined) return text
      return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
        const value = values[token]
        return value === undefined ? match : String(value)
      })
    }) satisfies WorkbenchTranslate,
    employee: ctx.yootunWorkbenchAccess.employee,
    store,
  })

  const registerPanels = (): (() => void) => {
    // 注册周期 store：面板卸载重挂载共享同一实例；本注册被撤销（撤权 / 换人
    // / 插件卸载）时释放——清计时器、退订员工读面并回收全部对象 URL。参考
    // 标签拍平文案按当前 locale 动态解析（`t` 调用时取值）。
    const store = new CreativeWorkbenchStore({
      employee: ctx.yootunWorkbenchAccess.employee,
      promptRefLabel: createPromptRefLabel(t),
    })
    const withdrawMain = ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: () => injected(store),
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
      store.dispose()
    }
  }
  ctx.effect(() => ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, registerPanels), 'yootun-creative-workbench: main + panellist')
}
