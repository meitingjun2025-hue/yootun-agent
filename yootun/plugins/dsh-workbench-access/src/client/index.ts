/** client 半：provide `ctx.yootunWorkbenchAccess` 并启动一次解析（失败后自动退避重试）。`inject: []` 是刻意的（§8 引言）。 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { hostAction } from './api.ts'
import { createAccessService } from './service.ts'
import type { AccessResolution } from '../types.ts'

export const inject: readonly string[] = []
export const name = 'yootun-workbench-access'

/**
 * Provide the visibility service and start its first resolution; disposing the
 * plugin releases the retry timer.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const service = createAccessService(
    async () => {
      const response = await hostAction('resolve')
      const data = response.data as AccessResolution
      return data.mode === 'unavailable' ? { mode: 'unavailable', workbenches: null, reason: 'unavailable' } : data
    },
    () => undefined,  // 可选：ctx.logger 不在 inject 内，本期不记录
  )
  ctx.effect(() => {
    const unprovide = ctx.reflect.provide('yootunWorkbenchAccess', service)
    return () => {
      service.dispose()
      unprovide()
    }
  }, 'yootun-workbench-access: service')
  void service.refresh()
}
export type { AccessResolution, WorkbenchAccessState, WorkbenchId } from '../types.ts'
export type { DisposableWorkbenchAccess, WorkbenchAccessService } from './service.ts'
export { WORKBENCH_IDS } from '../types.ts'
