/** client 半：provide `ctx.yootunWorkbenchAccess` 并启动一次解析（失败后自动退避重试）。`inject: []` 是刻意的（§8 引言）。 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { ACCESS_CREDENTIAL_REF } from '@yootun/dsh-client-ui-access/src/access-constants.ts'
import { hostAction } from './api.ts'
import { createAccessService } from './service.ts'
import type { AccessResolution } from '../types.ts'

export const inject: readonly string[] = []
export const name = 'yootun-workbench-access'

/** client Remote 上本插件用到的转发事件订阅面（结构类型，不导入官方 Remote 聚合包）。 */
interface ForwardedCredentialEvents {
  $on(event: 'credentials/reference-updated', listener: (ref: string) => void): () => void
}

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
  // 激活 key 变化后重解析员工归属；门禁随新凭证就绪可能更晚，解析仍报未激活时由服务按退避复核。
  // remote 是可选依赖：就绪前不阻塞上面的同步 provide。
  ctx.inject(['remote'], (remoteCtx) => {
    const remote = remoteCtx.get('remote') as ForwardedCredentialEvents | undefined
    if (remote === undefined) return
    remoteCtx.effect(
      () => remote.$on('credentials/reference-updated', (ref) => {
        if (ref === ACCESS_CREDENTIAL_REF) void service.refresh({ afterCredentialChange: true })
      }),
      'yootun-workbench-access: credential refresh',
    )
  })
  void service.refresh()
}
export type { AccessEmployee, AccessResolution, WorkbenchAccessState, WorkbenchId } from '../types.ts'
export type { DisposableWorkbenchAccess, RefreshOptions, WorkbenchAccessService } from './service.ts'
export { WORKBENCH_IDS } from '../types.ts'
