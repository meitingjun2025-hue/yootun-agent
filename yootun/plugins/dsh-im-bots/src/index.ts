/**
 * `@yootun/dsh-im-bots` — IM 机器人注册表插件（设计规格 7.3）：持有
 * `$DSH_HOME/yootun/im/bots.json` 注册表（只存 `secretRef`），凭据只经
 * `ctx.credentials` 写读；对每个启用且凭据可解析的 bot 以 effect 动态挂载
 * 目录表里的适配器（禁用 / 删除 / 重载销毁旧挂载，单 bot 挂载失败记入自身
 * 状态，不拖垮其他 bot）；被踢下线（displaced）与鉴权失败（fatal）落盘
 * `state.json` 并经内存与同源状态路由对外呈现——状态只经内存与状态文件流转，
 * 不写 session。同时注册规则提供者服务 `yootunImRules`：每个启用的 bot 一条
 * `yootun-all` 通配来源的路由规则（composition 来自注册表，缺省字段给可部署
 * 默认值），由 `@yootun/dsh-im-router` 在每条消息上消费。
 * @module @yootun/dsh-im-bots
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { Session } from '@deepseek-ai/cordis-plugin-im-core'
import type { Bot } from '@deepseek-ai/cordis-plugin-im-core'
import z from '@deepseek-ai/schemastery'
import type { ImBotState, ImStatusResponse } from '@yootun/dsh-im-kit'
import type { ImRuleProvider, RouterRule } from '@yootun/dsh-im-router'
import { catalog, catalogPlatforms } from './catalog.ts'
import {
  clearLatchedState, compositionOf, imHomeDir, latchState, mutateRegistry, newBotId, principalOf,
  readRegistry, readRegistrySync, readState, secretRefOf, statePath,
  type BotRecord, type LatchedState, type RegistryFile, type StateFile,
} from './registry.ts'
import {
  IM_BOTS_DELETE_PATH, IM_BOTS_PATH, IM_STATUS_PATH,
  InvalidRequestError,
  createImBotsDeleteRouteHandler, createImBotsRouteHandler, createImStatusRouteHandler,
  type UpsertRequest,
} from './routes.ts'
import { projectBotState } from './status.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-im-bots'

/** Host services required before the registry mounts (the credential seam included). */
export const inject = ['im', 'credentials']

/** Registry plugin configuration; every deployment-varying value lives in the registry file. */
export interface Config {

}

export const Config = z.object({}).description('IM 机器人注册表设置；部署值一律在注册表文件里。')

/** One live runtime entry: the registry record plus its mount and connection state. */
interface BotRuntime {
  /** The registry record this runtime serves (replaced on upsert). */
  record: BotRecord
  /** Connection state published by the status route. */
  state: ImBotState
  /** Readable failure reason of the current or last failure. */
  reason?: string | undefined
  /** ISO 8601 time the reason was recorded. */
  lastErrorAt?: string | undefined
  /** Effect disposer while the adapter is mounted; absent when not mounted. */
  dispose?: (() => void | Promise<void>) | undefined
  /** The mounted platform bot (core protocol face the status projection reads). */
  bot?: Pick<Bot, 'id' | 'status' | 'error'> | undefined
}

/** Whether a state latches into the state file (设计规格 §10：displaced / fatal 落盘). */
function isLatched(state: ImBotState): state is 'displaced' | 'fatal' {
  return state === 'displaced' || state === 'fatal'
}

/**
 * Mount the bot registry: load the registry file (a corrupt file fails the
 * plugin load), dynamically mount every enabled bot, publish the rule provider
 * and register the three same-origin routes on the webServer whenever it is
 * available.
 * @param ctx - host plugin context.
 * @param _config - loader-provided config (intentionally empty).
 */
export function apply(ctx: Context, _config: Config): void {
  const dir = imHomeDir()
  // 加载期同步读：注册表损坏或版本不符直接让插件加载失败（misconfiguration fails loud）。
  const registry = readRegistrySync(dir)
  const runtimes = new Map<string, BotRuntime>()
  let latch: StateFile = { schemaVersion: 1, bots: {} }
  let disposing = false
  // 挂载操作串行链：bootstrap、upsert 重载与删除共用，挂载期间的平台 bot 差集才可靠。
  let chain: Promise<unknown> = Promise.resolve()

  for (const record of registry.bots) {
    runtimes.set(record.id, { record, state: record.enabled ? 'connecting' : 'offline' })
  }

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task)
    chain = next.then(() => undefined, () => undefined)
    return next
  }

  const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

  /** Publish one projection into the runtime memory and mirror displaced/fatal into the state file. */
  const applyProjection = (runtime: BotRuntime, projection: { state: ImBotState; reason?: string }): void => {
    runtime.state = projection.state
    runtime.reason = projection.reason
    runtime.lastErrorAt = projection.reason === undefined ? runtime.lastErrorAt : new Date().toISOString()
    const id = runtime.record.id
    if (isLatched(projection.state)) {
      const entry: LatchedState = { state: projection.state, reason: projection.reason, lastErrorAt: runtime.lastErrorAt }
      latch.bots[id] = entry
      void latchState(dir, id, entry).catch((error: unknown) => {
        // 状态文件写失败不改变内存态：路由仍报告现状，告警只少一份落盘副本。
        ctx.logger.error('yootun-im-bots: latching the %s state of bot %s into %s failed: %s',
          projection.state, id, statePath(dir), messageOf(error))
      })
      return
    }
    if (latch.bots[id] === undefined) return
    delete latch.bots[id]
    void clearLatchedState(dir, id).catch((error: unknown) => {
      ctx.logger.error('yootun-im-bots: clearing the latched state of bot %s in %s failed: %s',
        id, statePath(dir), messageOf(error))
    })
  }

  /** Record one mount failure as the bot's fatal state (its peers keep running). */
  const failRuntime = (runtime: BotRuntime, error: unknown): void => {
    applyProjection(runtime, { state: 'fatal', reason: messageOf(error) })
  }

  /** Forget one bot's failure marks (a fresh mount starts clean). */
  const resetFailure = (runtime: BotRuntime): void => {
    runtime.reason = undefined
    runtime.lastErrorAt = undefined
  }

  /** Read the secret one mounted adapter needs, resolving the reference per mount. */
  const resolveSecret = async (runtime: BotRuntime): Promise<string> => {
    const resolved = await ctx.credentials.resolve(runtime.record.secretRef)
    if (resolved === undefined) {
      throw new Error(`yootun-im-bots: the credential ${runtime.record.secretRef} of bot ${runtime.record.id} does not resolve`)
    }
    return resolved.value
  }

  /** Mount one bot's adapter on its own effect; a failed mount settles the bot as fatal. */
  const mountRuntime = (runtime: BotRuntime, secret: string): Promise<void> => enqueue(async () => {
    // 同链先卸旧挂载：重载与换 secret 的旧适配器不会与新适配器并存。
    await unmountRuntime(runtime)
    if (disposing) return
    const entry = catalog[runtime.record.platform]
    if (entry === undefined) {
      failRuntime(runtime, new Error(`yootun-im-bots: platform ${JSON.stringify(runtime.record.platform)} is not in the adapter catalog`))
      return
    }
    const before = new Set((ctx.get('satori')?.bots ?? []).map(bot => bot.id))
    const disposer = ctx.effect(async (): Promise<() => void | Promise<void>> => {
      let fiber: { dispose(): Promise<void> }
      try {
        fiber = await ctx.plugin(entry.impl, entry.config(runtime.record, secret))
      } catch (error: unknown) {
        // 单 bot 挂载失败不拖垮其他 bot，也不让 effect 链断裂：记入自身状态收场。
        failRuntime(runtime, error)
        return () => {}
      }
      const bot = (ctx.get('satori')?.bots ?? []).find(candidate => !before.has(candidate.id))
      if (bot === undefined) {
        await fiber.dispose()
        failRuntime(runtime, new Error(`yootun-im-bots: the mounted adapter of bot ${runtime.record.id} registered no platform bot`))
        return () => {}
      }
      runtime.bot = bot
      resetFailure(runtime)
      applyProjection(runtime, projectBotState(bot))
      return async () => {
        runtime.bot = undefined
        await fiber.dispose()
      }
    }, `yootun-im-bots: bot ${runtime.record.id} (${runtime.record.platform})`)
    runtime.dispose = disposer
  })

  /** Tear one bot's mount down and drop its runtime marks. */
  const unmountRuntime = async (runtime: BotRuntime): Promise<void> => {
    const dispose = runtime.dispose
    runtime.dispose = undefined
    runtime.bot = undefined
    if (dispose !== undefined) await dispose()
  }

  /** Bring one runtime to its record's target state: unmount, then mount when enabled and resolvable. */
  const reloadRuntime = async (runtime: BotRuntime): Promise<void> => {
    if (disposing) return
    if (!runtime.record.enabled) {
      await enqueue(async () => { await unmountRuntime(runtime) })
      applyProjection(runtime, { state: 'offline' })
      return
    }
    applyProjection(runtime, { state: 'connecting' })
    let secret: string
    try {
      secret = await resolveSecret(runtime)
    } catch (error: unknown) {
      failRuntime(runtime, error)
      return
    }
    await mountRuntime(runtime, secret)
  }

  // 规则提供者（M3 契约）：每条消息由路由现读，注册表变更下一条消息即生效。
  const ruleOf = (record: BotRecord): RouterRule => ({
    id: `bot:${principalOf(record)}`,
    sources: ['yootun-all'],
    chats: [],
    users: [],
    scope: 'both',
    groupPolicy: 'mention',
    composition: compositionOf(record),
    output: 'yootun-card',
    delivery: 'steer',
    sessionKey: 'conversation',
  })
  const provider: ImRuleProvider = {
    list: () => [...runtimes.values()].filter(runtime => runtime.record.enabled).map(runtime => ruleOf(runtime.record)),
  }
  ctx.provide('yootunImRules', provider)

  // 适配器状态订阅：core 在 bot 状态变化时派发 login-* 事件，投影读取挂载
  // 实例的 status / error（事件负载不含 error，实例才携带）。事件在状态 setter
  // 里同步派发，此刻 error 的赋值尚未执行，投影推迟一个微任务再读实例。
  const refreshByLogin = (session: Session): void => {
    const satoriId = session.event.login?.id
    if (satoriId === undefined) return
    void Promise.resolve().then(() => {
      for (const runtime of runtimes.values()) {
        const bot = runtime.bot
        if (bot === undefined || bot.id !== satoriId) continue
        applyProjection(runtime, projectBotState(bot))
      }
    })
  }
  ctx.on('login-added', refreshByLogin)
  ctx.on('login-updated', refreshByLogin)
  ctx.on('login-removed', refreshByLogin)

  // 状态路由只读快照：目录投影 + 注册表全部 bot 的当前状态，永不携带 secret。
  const snapshot = (): ImStatusResponse => ({
    schemaVersion: 1,
    platforms: catalogPlatforms(),
    bots: [...runtimes.values()].map(runtime => ({
      id: runtime.record.id,
      platform: runtime.record.platform,
      label: runtime.record.label,
      enabled: runtime.record.enabled,
      state: runtime.state,
      ...(runtime.reason !== undefined ? { reason: runtime.reason } : {}),
      ...(runtime.lastErrorAt !== undefined ? { lastErrorAt: runtime.lastErrorAt } : {}),
    })),
  })

  /**
   * The record an upsert addresses: by id when given, otherwise by platform +
   * principal (the settings page re-binding the same application updates in place).
   * @param file - the registry to search.
   * @param request - the validated request.
   * @returns the matched record, or undefined for a new binding.
   */
  const matchRecord = (file: RegistryFile, request: UpsertRequest): BotRecord | undefined =>
    request.id !== undefined
      ? file.bots.find(record => record.id === request.id)
      : file.bots.find(record => record.platform === request.platform && principalOf(record) === request.principal.value)

  /** Apply one upsert: credentials first, registry commit second, mount reload last. */
  const upsert = async (request: UpsertRequest): Promise<{ id: string }> => {
    // 身份预检（读）：id 必须存在；平台 + 主键不得命中其他 id 的记录（重绑同主键就地更新）。
    const file = await readRegistry(dir)
    const matched = matchRecord(file, request)
    if (request.id !== undefined && matched === undefined) {
      throw new InvalidRequestError(`no bot record carries id ${JSON.stringify(request.id)}`)
    }
    if (file.bots.some(record => record.platform === request.platform
      && principalOf(record) === request.principal.value
      && record.id !== matched?.id)) {
      throw new InvalidRequestError(`platform ${request.platform} already binds principal ${JSON.stringify(request.principal.value)}`)
    }
    const ref = secretRefOf(request.platform, request.principal.value)
    // 凭据先写（契约）：更新同引用并换 secret 时读出旧值备用，注册表写失败写回。
    let previous: string | undefined
    if (matched !== undefined && matched.secretRef === ref && request.secret !== undefined) {
      previous = (await ctx.credentials.resolve(ref))?.value
    }
    if (request.secret !== undefined) await ctx.credentials.set(ref, request.secret)
    let committedId = ''
    try {
      await mutateRegistry(dir, (draft) => {
        const target = matchRecord(draft, request)
        if (target === undefined) {
          const record: BotRecord = {
            id: newBotId(),
            platform: request.platform,
            appId: request.principal.key === 'appId' ? request.principal.value : undefined,
            botId: request.principal.key === 'botId' ? request.principal.value : undefined,
            secretRef: ref,
            label: request.label,
            enabled: request.enabled,
            createdAt: new Date().toISOString(),
            composition: request.composition,
          }
          draft.bots.push(record)
          committedId = record.id
          return
        }
        if (request.id !== undefined && target.id !== request.id) {
          throw new InvalidRequestError(`id ${JSON.stringify(request.id)} no longer addresses its record`)
        }
        target.platform = request.platform
        target.appId = request.principal.key === 'appId' ? request.principal.value : undefined
        target.botId = request.principal.key === 'botId' ? request.principal.value : undefined
        target.secretRef = ref
        target.label = request.label
        target.enabled = request.enabled
        // 体缺省 composition 时保留既有覆写（设置页的启用开关不擦绑定配置）。
        target.composition = request.composition ?? target.composition
        committedId = target.id
      })
    } catch (error: unknown) {
      // 注册表写失败回滚凭据：新增（或换引用）的 unset，更新的写回旧值。
      if (request.secret !== undefined) {
        await (previous !== undefined ? ctx.credentials.set(ref, previous) : ctx.credentials.unset(ref))
          .catch((rollbackError: unknown) => {
            ctx.logger.error('yootun-im-bots: rolling the credential %s back after a failed registry write failed: %s',
              ref, messageOf(rollbackError))
          })
      }
      throw error
    }
    // 换引用的成功提交：旧引用的凭据随之解绑，不留孤儿 secret。
    if (matched !== undefined && matched.secretRef !== ref) {
      await ctx.credentials.unset(matched.secretRef)
    }
    // 内存与挂载同步：记录换新，重载挂载（禁用 = 仅销毁）。
    const record = await readRegistry(dir).then(latest => latest.bots.find(entry => entry.id === committedId))
    if (record === undefined) throw new Error(`yootun-im-bots: the committed record ${committedId} is not readable back`)
    let runtime = runtimes.get(record.id)
    if (runtime === undefined) {
      runtime = { record, state: record.enabled ? 'connecting' : 'offline' }
      runtimes.set(record.id, runtime)
    } else {
      runtime.record = record
    }
    await reloadRuntime(runtime)
    return { id: record.id }
  }

  /** Apply one delete: credential unset first (failure keeps the record), registry commit, then unmount. */
  const remove = async (id: string): Promise<void> => {
    const runtime = runtimes.get(id)
    if (runtime === undefined) return
    await ctx.credentials.unset(runtime.record.secretRef)
    await mutateRegistry(dir, (draft) => {
      const index = draft.bots.findIndex(record => record.id === id)
      if (index >= 0) draft.bots.splice(index, 1)
    })
    runtimes.delete(id)
    delete latch.bots[id]
    await clearLatchedState(dir, id)
    await enqueue(async () => { await unmountRuntime(runtime) })
  }

  // 卸载旗标最后注册 → 最先执行：dispose 期间到达的路由请求得到 503，挂载不再启动。
  ctx.effect(() => async () => {
    disposing = true
  }, 'yootun-im-bots: disposing flag')

  // 状态路由随 webServer 的可用性注册（managed-mcp 口径）：服务就绪后注册，
  // 服务变化时先卸载再重跑，缺席的组合不注册也不报错。
  ctx.inject(['webServer'], (scope) => {
    const statusHandler = createImStatusRouteHandler(() => scope.webServer.getOrigin(), { snapshot }, () => disposing)
    const upsertHandler = createImBotsRouteHandler(() => scope.webServer.getOrigin(), catalogPlatforms, { upsert }, () => disposing)
    const deleteHandler = createImBotsDeleteRouteHandler(() => scope.webServer.getOrigin(), { remove }, () => disposing)
    for (const [path, handler] of [[IM_STATUS_PATH, statusHandler], [IM_BOTS_PATH, upsertHandler], [IM_BOTS_DELETE_PATH, deleteHandler]] as const) {
      scope.effect(
        () => scope.webServer.register({
          kind: 'exact',
          path,
          handler: (req: IncomingMessage, res: ServerResponse): Promise<void> => handler(req, res),
        }),
        `yootun-im-bots: route ${path}`,
      )
    }
  })

  // 首装配：读告警落盘 → 恢复初态 → 逐个挂载启用 bot（单 bot 失败记入自身状态）。
  // 本体不进挂载串行链：reloadRuntime 自身入链，boot 里 await 它会与自己排队死锁。
  void (async () => {
    try {
      latch = await readState(dir)
    } catch (error: unknown) {
      // 告警文件损坏降级为空：注册表与挂载不受影响，路由少一份跨重启的告警投影。
      ctx.logger.error('yootun-im-bots: reading the state file %s failed: %s', statePath(dir), messageOf(error))
    }
    for (const runtime of runtimes.values()) {
      const latched = latch.bots[runtime.record.id]
      if (runtime.record.enabled && runtime.bot === undefined && latched !== undefined) {
        runtime.state = latched.state
        runtime.reason = latched.reason
        runtime.lastErrorAt = latched.lastErrorAt
      }
    }
    for (const runtime of [...runtimes.values()]) {
      if (!runtime.record.enabled) continue
      void reloadRuntime(runtime).catch((error: unknown) => {
        // reloadRuntime 内部已把挂载失败记入自身状态；这里的兜底只防装配序列本身抛错。
        ctx.logger.error('yootun-im-bots: booting bot %s failed: %s', runtime.record.id, messageOf(error))
      })
    }
  })()
}
