/**
 * yootun 企业接入层 host 半。职责三项：
 * 1. 暴露 `yootun-access` 设置 namespace 的 Config schema（settings 服务按活跃
 *    entry id 收集 namespace，client 半经 configForms 读写，见分册 03 A/C 部分）；
 * 2. 注册同源激活 API 路由（validate/models）：本地 client 页面同源调用，
 *    host 以 Bearer Key 探测 TokenHub 目录端点（api.yootun.top/v1/models），
 *    浏览器侧无跨域暴露（旧桌面壳 dofe-access-route 的 0.2.2 形态迁移）；
 * 3. 应用初始装配完成后把用户层模型路由的非模型字段对齐到 bundle（见
 *    provider-route-sync.ts 的动机）：激活与模型设置页保存把 `llm-pi-ai`
 *    行整行快照进用户 profile patch，用户 patch 同 id 行整行替换 bundle 层
 *    配置，升级后 bundle 对该路由的修改到不了升级前激活过的安装，启动时
 *    对账一次（docs/1206/features/provider-route-sync.md）。
 */
import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import z from '@deepseek-ai/schemastery'
import { handleDofeModelsRequest, handleDofeValidateRequest } from './route.ts'
import { isRecord, planProviderRouteSync } from './provider-route-sync.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-ui-access'

/** Host services required before the routes register. `configEditor` is optional (see {@link apply}). */
export const inject = ['webServer']

/** `yootun-access` 设置 section 的字段：授权事实与激活写入面（client 半 CAS 提交）。 */
export interface Config {
  /** 本机已完成一次成功激活（门禁解锁的必要条件之一）。 */
  setupComplete: boolean
  /** 写入时的激活契约版本；门禁要求与构建期注入的版本一致。 */
  validationVersion: number
  /** managed MCP 挂载的门禁输入；激活流程固定写空数组（分册 03 A 部分）。 */
  enabledPlugins: string[]
  /** 激活时选择的默认模型 id。 */
  modelId: string
}

export const Config = z.object({
  setupComplete: z.boolean().default(false).volatile(),
  validationVersion: z.number().default(0).volatile(),
  enabledPlugins: z.array(z.string()).default([]).volatile(),
  modelId: z.string().default('').volatile(),
})

/** 企业模型路由所在的行 id（bundle patch 收口的 `llm-pi-ai` 行）。 */
const PROVIDER_ROUTE_ENTRY_ID = 'llm-pi-ai'

/**
 * 对账一次 `llm-pi-ai` 行的 `providers`：读 bundle 层组合值与用户层 override，
 * 有差异才经 `editRow` 写回（行未激活也能写；内部带文件锁、Loader 对账与
 * 失败回滚）。无差异时零写入、零 Loader 重载。写入失败向上抛给调用方的
 * catch 统一收容。
 * @param ctx - 注入 configEditor 的上下文。
 */
async function reconcileProviderRoute(ctx: Context): Promise<void> {
  const row = ctx.configEditor.configuration().find(({ entry }) => entry.options.id === PROVIDER_ROUTE_ENTRY_ID)
  if (row === undefined) return
  const patch = planProviderRouteSync(row.override, row.inherited)
  if (patch === undefined) return
  await ctx.configEditor.editRow(row.entry, (current) => ({
    ...current,
    providers: { ...(isRecord(current.providers) ? current.providers : {}), ...patch },
  }))
}

/**
 * Register the same-origin activation routes and schedule the startup route
 * reconciliation. The expected origin reads at request time: the webServer
 * binds its port during service init, so the value is stable before any
 * request can reach a handler. The reconciliation waits for the Loader tree
 * to settle (the initial assembly included) before reading and writing, so it
 * neither blocks nor slows startup; it rides an optional `configEditor`
 * injection, so a bare profile that mounts no base bundle still starts the
 * plugin. Any failure is one logged error: `installFailLoud` treats
 * unhandled rejections as fatal.
 * @param ctx - host plugin context.
 */
export function apply(ctx: Context): void {
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact', path: '/api/desktop/dofe/validate',
      handler: (req: IncomingMessage, res: ServerResponse): Promise<void> =>
        handleDofeValidateRequest(req, res, ctx.webServer.getOrigin()),
    }),
    'yootun-ui-access: validate route',
  )
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact', path: '/api/desktop/dofe/models',
      handler: (req: IncomingMessage, res: ServerResponse): Promise<void> =>
        handleDofeModelsRequest(req, res, ctx.webServer.getOrigin()),
    }),
    'yootun-ui-access: models route',
  )
  ctx.inject(['configEditor', 'loader'], (child) => {
    // 装配完成后一次性对账：loader 稳定即整树（含初始装配）就绪；异常只落
    // 一条日志，不向事件循环抛。
    void child.loader.await().then(() => reconcileProviderRoute(child))
      .catch((error: unknown) => { ctx.logger.error('启动对账用户层模型路由失败，保留用户层现状', error) })
  })
}
