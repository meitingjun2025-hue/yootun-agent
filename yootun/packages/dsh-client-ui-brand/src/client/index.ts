/** yootun 品牌占位：侧边栏品牌位（mark + 当前员工名）与会话首页 hero 层。 */
import { createElement, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { WorkbenchAccessService } from '@yootun/dsh-workbench-access/client'
import { YootunHeroFrame, YootunHeroMark } from './HeroFrame.tsx'
import { YootunMark, YootunName, type WorkbenchAccessStore } from './YootunMark.tsx'

/** Required service: the UI slot registry. */
export const inject = ['slots']

/**
 * 首页保留本地化品牌标语、框层和品牌头像，侧边栏显示品牌头像与已解析的员工名。
 * 声明感知注册：先声明 slot 所属包，再在各所属包就绪后注册占位组件。
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({
    name: 'conversation.hero.frame',
    id: 'yootun-hero',
  }, YootunHeroFrame))
  // 仅覆盖账号问候层；会话组件提供的本地化标语和其他标题层仍由原组件渲染。
  ctx.slots.inject('conversation.hero.headline', () => ctx.slots.register({
    name: 'conversation.hero.headline',
    id: 'account-greeting',
    priority: -1,
  }, ({ children }: { children: ReactNode }) => children))
  ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({
    name: 'conversation.hero.brand.mark',
  }, YootunHeroMark))
  // 侧边栏两 slot 采用与 hero 同型的直接注册（分册 06 第二轮真机反馈：嵌套
  // generator 形态在本桌面运行时未到达注册，直接形态已被 hero.brand.mark 证实可用）。
  ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({
    name: 'sidebar.brand.mark',
  }, YootunMark))
  // 品牌名 slot 立即占位：服务未就绪或员工未解析时组件返回 null，继续抑制官方文字 fallback。
  let access: WorkbenchAccessService | undefined
  const accessListeners = new Set<() => void>()
  const notifyAccess = (): void => { for (const listener of [...accessListeners]) listener() }
  const accessStore: WorkbenchAccessStore = {
    getSnapshot: () => access,
    subscribe: (listener) => { accessListeners.add(listener); return () => { accessListeners.delete(listener) } },
  }
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
    name: 'sidebar.brand.name',
  }, () => createElement(YootunName, { access: accessStore })))
  // yootunWorkbenchAccess 是可选依赖：就绪后注入、撤回后清空，不阻塞上面的 slot 占位。
  ctx.inject(['yootunWorkbenchAccess'], (accessCtx) => {
    accessCtx.effect(() => {
      access = accessCtx.yootunWorkbenchAccess
      notifyAccess()
      return () => {
        access = undefined
        notifyAccess()
      }
    }, 'yootun-brand: workbench access')
  })
}
