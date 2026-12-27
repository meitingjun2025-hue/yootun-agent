/**
 * `@yootun/dsh-im-bots` — IM 机器人注册表插件（设计规格 7.3）：持有
 * `$DSH_HOME/yootun/im/bots.json` 注册表（只存 `secretRef`），凭据只经
 * `ctx.credentials` 写读；对每个启用且凭据可解析的 bot 以 effect 动态挂载
 * 目录表里的适配器（禁用 / 删除 / 重载销毁旧挂载，单 bot 挂载失败记入自身
 * 状态，不拖垮其他 bot）；被踢下线（displaced）与鉴权失败（fatal）落盘
 * `state.json` 并经内存与同源状态路由对外呈现——状态只经内存与状态文件流转，
 * 不写 session。同时注册规则提供者服务 `yootunImRules`：每个启用的 bot 一条
 * `sources: ['*']` + 按 bot id 匹配的路由规则（composition 来自注册表，缺省
 * 字段给可部署默认值），由 `@yootun/dsh-im-router` 在每条消息上消费。
 * 每个机器人的派生工作目录另登记为一个工作区（客户端侧栏的一个分组），该
 * 目录下的托管会话归入其中。
 * @module @yootun/dsh-im-bots
 */
import type { Context } from '@deepseek-ai/cordis'
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { mkdir, rename, stat } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
// Type-only: pulls the `agentDefaultModel` service merge (ctx.get, optional read).
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-host-webserver'
// Type-only: pulls the `sessionPersistence` service declaration (ctx.get, optional read).
import type {} from '@deepseek-ai/dsh-session-persistence'
// Type-only: pulls the `workspaceRegistry` service declaration (ctx.get, optional read).
import type {} from '@deepseek-ai/dsh-workspace'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session/types'
// Type-only: pulls the `im` service declaration (ctx.im, injected).
import type { ImMessageEvent } from '@deepseek-ai/dsh-im'
import type { Session } from '@deepseek-ai/cordis-plugin-im-core'
import type { Bot } from '@deepseek-ai/cordis-plugin-im-core'
import z from '@deepseek-ai/schemastery'
import type { ImBotState } from '@yootun/dsh-im-kit'
import type { ImRuleProvider, RouterComposition, RouterRule } from '@yootun/dsh-im-router'
import { catalog, catalogPlatforms } from './catalog.ts'
import { carriesImage, deliverWelcome as sendWelcome, welcomeImageSrc } from './welcome.ts'
import {
  confirmNewReset, isFreshChatNothingToResetReply, isOfficialNewResetReply, isNewResetWelcomeCandidate,
  resetWelcomeContent, type NewResetWait,
} from './reset-welcome.ts'
import { createBindingReporter, type ImBindingReportReservation } from './binding-report.ts'
import { BindingVerificationLedger, targetDigestOf } from './binding-verify.ts'
import {
  botWorkspaceDir, clearLatchedState, compositionOf, compositionOverridesOf, defaultWorkspaceDir, imHomeDir,
  isLegacyWorkspaceCwd, latchState, mutateRegistry, newBotId, principalOf, readRegistry, readRegistrySync, readState,
  legacyWorkspaceDir, safeDirName, secretRefOf, settleRootWrites, statePath,
  type BotOwnership, type BotRecord, type CompositionDefaults, type LatchedState, type RegistryFile, type StateFile,
  mergeRestriction,
} from './registry.ts'
import {
  IM_BOTS_DELETE_PATH, IM_BOTS_PATH, IM_STATUS_PATH,
  InvalidRequestError,
  createImBotsDeleteRouteHandler, createImBotsRouteHandler, createImStatusRouteHandler,
  type ImBindingVerificationNotice, type ImStatusSnapshot, type UpsertRequest,
} from './routes.ts'
import { projectBotState } from './status.ts'
import { archiveBotGroup, ownerOfReset, recordOwnership, retireConversations, type BotGroups as GroupFace } from './unbind-workspace.ts'
import {
  attachHostedSession, ensureWorkspaceGroup, workspaceGroupTitle,
  type CanonicalPaths, type WorkspaceGroupWarn,
} from './workspace-group.ts'

/** The validated upsert request type, re-exported for the service's consumers. */
export type { UpsertRequest } from './routes.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-im-bots'

/** Host services required before the registry mounts (the credential seam included). */
export const inject = ['im', 'credentials']

/**
 * The registry's in-process write face (`yootunImBots` 服务，工单 M4)：与
 * upsert / delete 路由 action 同一实现（写序、凭据回滚与挂载重载不复制），
 * 供进程内消费方（扫码建应用的落盘回调）使用；HTTP 设置页仍走路由。
 */
export interface ImBotsRegistry {
  /** Apply one validated upsert: credentials first, registry commit, then the mount reload. */
  upsert(request: UpsertRequest): Promise<{ id: string }>
  /** Remove one record: credential unset, registry commit, unmount. */
  remove(id: string): Promise<void>
  /**
   * The deployment's workspace root (`defaultCwd` or the IM workspace
   * directory); per-bot defaults are derived below it and the scan-to-bind
   * callback leaves directory creation to this registry.
   */
  workspaceDir(): string
  /**
   * The registry's current records as their platform id and credential
   * reference (never the secret itself), in registry order; the scan-to-bind
   * QR request assembles its `local_token_list` from them.
   */
  list(): readonly { platform: string; secretRef: string }[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional in-process registry write face mounted by `@yootun/dsh-im-bots`. */
    yootunImBots?: ImBotsRegistry
  }
}

/** Structural face of the optional preset policy, without depending on its plugin package. */
type OptionalImPresetPolicy = {
  /** The inherited-tool restriction for one preset, or no policy action. */
  restrictFor(agentPreset: string): RouterComposition['restrict'] | undefined
  /** The route approval override for one preset, or no policy action. */
  approvalFor(agentPreset: string): 'inherit' | 'ask' | 'never' | undefined
  /** The optional route delivery override for one preset. */
  deliveryFor?(agentPreset: string): 'steer' | 'followup' | 'inject' | undefined
}

/**
 * Registry plugin configuration. Binding values live in the registry file; the
 * config carries only the deployment-varying composition defaults the rules
 * fill for records without their own overrides.
 */
export interface Config {
  /** Default agent preset of a hosted session composition. */
  defaultAgentPreset: string
  /** Default model provider route of a hosted session composition. */
  defaultProvider: string
  /** Default model id of a hosted session composition. */
  defaultModel: string
  /** Root below which per-bot working directories derive; absent resolves per call to the IM workspace directory (created at load). */
  defaultCwd?: string
  /** Global tools withdrawn from every hosted session (no answerer in a chat); empty leaves the preset's tools. */
  denyTools: string[]
  /** Welcome messages sent once on the binding owner's first message, matched by agent preset; empty sends none. */
  welcome: WelcomeEntry[]
}

/** One welcome entry: the preset it addresses, the text, and an optional example image. */
export interface WelcomeEntry {
  /** Agent preset id of the hosted sessions that receive this welcome. */
  preset: string
  /** Text sent as the first message. */
  text: string
  /** The example image sent as the second message: an https address, or `builtin` for the image bundled with this plugin. */
  imageUrl?: string | undefined
}

export const Config = z.object({
  defaultAgentPreset: z.string().default('standard').description('托管会话组合的默认 agent preset（注册表覆写优先）。'),
  defaultProvider: z.string().default('yootun').description('托管会话组合的默认模型提供方（注册表覆写优先）。'),
  defaultModel: z.string().default('deepseek-v4-flash').description('托管会话组合的默认模型 id（注册表覆写优先）。'),
  defaultCwd: z.string().description('机器人工作区根目录；缺省按调用解析为 $DSH_HOME/yootun/im/workspace（加载期自动创建）。每个机器人的默认目录在其下按平台与主键派生，配置了本字段的部署自负根目录创建。'),
  denyTools: z.array(z.string()).default(['ask_user_question']).description('托管会话不可见的全局工具：聊天里没有应答者的交互式工具（默认 ask_user_question）会让轮次卡住；空 = 保留 preset 的全部工具。'),
  welcome: z.array(z.object({
    preset: z.string().min(1).required().description('接收这条欢迎语的智能体模式（预设 id）。'),
    text: z.string().min(1).required().description('欢迎语文本，作为第一条消息发出。'),
    imageUrl: z.string().pattern(/^(?:https:\/\/\S+|builtin)$/u).description('示例图的 https 地址，或 builtin 表示用随插件分发的内置示例图；作为第二条消息发出，不配置只发文本。'),
  })).default([]).description('绑定后，在绑定人的第一条消息到达时回复一次的欢迎语，按预设 id 匹配；为空时不发。'),
}).description('IM 机器人注册表设置；绑定值在注册表文件里，这里只承载组合默认值。')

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
  /** The mounted platform bot (core protocol face the status projection and the welcome delivery read). */
  bot?: Pick<Bot, 'id' | 'status' | 'error' | 'send'> | undefined
  /** Set by a binding (an upsert carrying a secret); cleared by the first delivery attempt after the binding owner's first message arrives. */
  welcomePending?: boolean | undefined
}

/** Whether a state latches into the state file (设计规格 §10：displaced / fatal 落盘). */
function isLatched(state: ImBotState): state is 'displaced' | 'fatal' {
  return state === 'displaced' || state === 'fatal'
}

/**
 * Mount the bot registry: load the registry file (a corrupt file fails the
 * plugin load), create the default hosted-session workspace (an explicit
 * `defaultCwd` is the deployment's own responsibility), dynamically mount
 * every enabled bot, publish the rule provider and register the three
 * same-origin routes on the webServer whenever it is available.
 * @param ctx - host plugin context.
 * @param config - loader-validated config (the composition defaults).
 */
export function apply(ctx: Context, config: Config): void {
  const dir = imHomeDir()
  // 加载期同步读：注册表损坏或版本不符直接让插件加载失败（misconfiguration fails loud）。
  const registry = readRegistrySync(dir)
  // 组合默认值（部署参数）：cwd 缺省按调用解析为 IM 工作区目录，不在模块加载期读 env。
  const defaults: CompositionDefaults = {
    agentPreset: config.defaultAgentPreset,
    provider: config.defaultProvider,
    model: config.defaultModel,
    ...(config.defaultCwd !== undefined ? { cwd: config.defaultCwd } : {}),
    denyTools: config.denyTools,
  }
  // 默认工作目录属宿主托管状态：加载期创建（0700）。配置了 defaultCwd 的部署自负
  // 其责——目录缺失时宿主会话创建失败 → 路由失败回复带原因（既有行为）。
  if (config.defaultCwd === undefined) {
    mkdirSync(defaultWorkspaceDir(), { recursive: true, mode: 0o700 })
  }
  const runtimes = new Map<string, BotRuntime>()
  // 通配准入来源 yootun-all 由 `@yootun/dsh-im-bots/admission` 注册（只注入 im，
  // im 一 ACTIVE 就生效，不等本插件注入的 credentials）：无匹配来源的入站帧会在
  // intake 的 inspect 阶段被直接丢弃，注册必须早于任何适配器收到首条消息。
  let latch: StateFile = { schemaVersion: 1, bots: {} }
  let disposing = false
  // 注册表提交的单调计数（进程内，不落盘）：状态响应携带 revision，客户端只
  // 用它断言新鲜度。提交在写串行链内 +1，读快照与之无锁（计数读取是原子值）。
  let revision = 0
  // 挂载操作串行链：bootstrap、upsert 重载与删除共用，挂载期间的平台 bot 差集才可靠。
  let chain: Promise<unknown> = Promise.resolve()

  for (const record of registry.bots) {
    runtimes.set(record.id, { record, state: record.enabled ? 'connecting' : 'offline' })
  }

  // 静态 env 行与动态挂载互斥的误配提示：patch 的静态适配器行与注册表绑定同指
  // 一个 bot 时，两条平台连接会互相踢线（displaced 往复）。只提示，不阻止——
  // 静态行归属运维 patch，注册表归属设置页。
  for (const record of registry.bots) {
    if (!record.enabled) continue
    const envKey = catalog[record.platform]?.envKey
    if (envKey !== undefined && process.env[envKey] === principalOf(record)) {
      ctx.logger.warn('yootun-im-bots: the static %s row of the patch and the registry binding of bot %s both address principal %s; the two connections will kick each other offline', envKey, record.id, principalOf(record))
    }
  }

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task)
    chain = next.then(() => undefined, () => undefined)
    return next
  }

  // 解绑完成会话换代和分组回收后才放行下一次写入。目录迁移本身要入写链，
  // 所以外部写请求在入链之前等待启动目录就绪。
  let writeChain: Promise<unknown> = Promise.resolve()
  const enqueueWrite = <T>(task: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(task, task)
    writeChain = next.then(() => undefined, () => undefined)
    return next
  }

  const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

  /** The name of one unknown error value; credential-service error text may quote stored values, so only the name enters the log. */
  const errorNameOf = (error: unknown): string => error instanceof Error ? error.name : typeof error

  /** One error's name and readable message for filesystem failures that must not stop peers. */
  const loggableError = (error: unknown): string => `${errorNameOf(error)}: ${messageOf(error)}`

  /** Report one sidebar-group failure; the message names the operation, the readable error carries the cause. */
  const warnWorkspaceGroup: WorkspaceGroupWarn = (message, error) => {
    ctx.logger.warn('yootun-im-bots: %s: %s', message, loggableError(error))
  }

  // 绑定登记核对标记（F05）：本地提交成功、远端回执未核实的写操作落最小标记，
  // 供设置页「登记待核对」提示与重启后的核对引导。随进程启动恢复（只提示，
  // 不重放）；写降级置 degraded，日志只带稳定类别与可读消息，不含主键或请求体。
  const ledger = new BindingVerificationLedger(dir, (message, error) => {
    ctx.logger.error('%s: %s', message, loggableError(error))
  })
  // 启动恢复先行排队；写链内的预留沿 ledger 串行链排在恢复之后（重启加载与
  // 新增写不竞争顺序）。
  ledger.load()

  // 登记上报在写链之外派发；预留（含请求体快照与待核对标记）发生在写链内。
  const bindingReports = createBindingReporter(ctx, ledger)

  /** The serial chain every group registration and session attachment runs on, in queue order. */
  let groupChain: Promise<void> = Promise.resolve()
  /** The installed group face; undefined while the workspace registry or the session persistence is not active. */
  let groupFace: GroupFace | undefined
  /**
   * Sessions that asked for their group before the face existed, by session id
   * (a resumed session asks again); the first registration of the face adopts them.
   */
  const awaitingGroups = new Map<SessionId, string>()

  /** 使用已登记的分组标识，避免目录改绑后把会话交给另一个工作区。 */
  const attachGroup = async (face: GroupFace, sessionId: SessionId, cwd: string): Promise<void> => {
    const session = ctx.im.sessions.get(sessionId)
    const file = await readRegistry(dir)
    const bot = session && ownerOfReset(session, file.bots)
    const owner = file.ownership?.find(row => row.id === bot?.id)
    if (owner?.pending) return
    await attachHostedSession({ registry: face.registry, sessionId, cwd, workspaceId: owner?.workspaceId, warn: warnWorkspaceGroup })
  }
  /** Resolves once the boot finished the legacy directory migration and created every derived working directory. */
  let bootDirsReadyResolve: () => void = () => {}
  const bootDirsReady: Promise<void> = new Promise((resolve) => { bootDirsReadyResolve = resolve })

  /**
   * Append one group task to the serial chain. A disposed plugin runs no queued
   * task; a task that escapes its own failure handling is reported here.
   * @param task - The registration or attachment to run.
   */
  const enqueueGroup = (task: () => Promise<void>): void => {
    const next = groupChain.then(async () => {
      if (disposing) return
      await task()
    })
    groupChain = next.then(() => undefined, (error: unknown) => {
      ctx.logger.warn('yootun-im-bots: a sidebar group task failed: %s', loggableError(error))
    })
  }

  /**
   * Queue the attachment of one hosted session to the group owning its working
   * directory. A request that arrives before the group face exists waits for the
   * face's first registration.
   * @param sessionId - The hosted session.
   * @param cwd - Its working directory.
   */
  const queueHostedSession = (sessionId: SessionId, cwd: string | undefined): void => {
    if (cwd === undefined) return
    const face = groupFace
    if (face === undefined) {
      awaitingGroups.set(sessionId, cwd)
      return
    }
    enqueueGroup(() => attachGroup(face, sessionId, cwd))
  }

  /**
   * Register the sidebar group of each record's derived working directory and
   * adopt the stored sessions of that directory into it. The stored headers
   * are read once per call; an unreadable listing still registers the groups.
   * One record's failure leaves the others untouched, and a disposed plugin
   * stops before its next record.
   * @param face - 工作区注册表、会话快照与本次挂载的登记记录。
   * @param records - The registry records to register groups for.
   */
  const registerWorkspaceGroups = async (
    face: GroupFace,
    records: readonly BotRecord[],
  ): Promise<void> => {
    const { registry, snapshots } = face
    let stored: readonly SessionHeader[]
    try {
      stored = (await snapshots.list()).map(snapshot => snapshot.header)
    } catch (error: unknown) {
      // 快照读不到时照常登记分组：存量会话留待分组面再次建立时收编，新会话照常入组。
      ctx.logger.warn('yootun-im-bots: reading the stored sessions for the sidebar groups failed: %s', loggableError(error))
      stored = []
    }
    const canonical: CanonicalPaths = new Map()
    const { ownership } = await readRegistry(dir)
    for (const record of records) {
      if (disposing) return
      // 自定义工作目录可能就是用户自己的工作区：不登记、不改名。
      if (record.composition?.cwd !== undefined || runtimes.get(record.id)?.record !== record) continue
      const entry = catalog[record.platform]
      if (entry === undefined) continue
      const directory = botWorkspaceDir(record, defaults)
      try {
        await ensureWorkspaceGroup({
          registry,
          stored,
          directory,
          title: workspaceGroupTitle(entry.groupLabel, record.label),
          workspaceId: ownership?.find(row => row.id === record.id)?.workspaceId,
          onCreated: workspace => mutateRegistry(dir, file => recordOwnership(file, record, { workspaceId: workspace.id })),
          canonical,
          warn: warnWorkspaceGroup,
        })
      } catch (error: unknown) {
        ctx.logger.warn('yootun-im-bots: registering the sidebar group of bot %s (platform %s) at %s failed: %s',
          record.id, record.platform, directory, loggableError(error))
      }
    }
  }

  /**
   * Queue the group registration of records. Without a group face nothing is
   * queued: the face's first registration covers every current record.
   * @param records - The registry records to register groups for.
   */
  const queueWorkspaceGroups = (records: readonly BotRecord[]): void => {
    const face = groupFace
    if (face === undefined || records.length === 0) return
    enqueueGroup(() => registerWorkspaceGroups(face, records))
  }

  /**
   * Create one bot's derived workspace directory. Explicit overrides and the
   * deployment-provided root stay the owner's responsibility.
   * @param record - the committed registry record.
   */
  const ensureWorkspaceDir = async (record: BotRecord): Promise<void> => {
    if (record.composition?.cwd !== undefined) return
    await mkdir(botWorkspaceDir(record, defaults), { recursive: true, mode: 0o700 })
  }

  /** Log one isolated workspace-directory failure with its bot, platform, path and error. */
  const logWorkspaceDirFailure = (what: string, record: BotRecord, error: unknown): void => {
    ctx.logger.error('yootun-im-bots: %s for bot %s (platform %s) at %s failed: %s',
      what, record.id, record.platform, botWorkspaceDir(record, defaults), loggableError(error))
  }

  /**
   * Run one credential-service step for one bot. Its failure is logged with the
   * error name only and rethrown for the route's `internal_error` convergence.
   * @param what - the operation phrase of the log line.
   * @param id - the bot id (or `(new)` before a record exists).
   * @param run - the credential call.
   * @returns the call's result.
   */
  const credentialStep = async <T>(what: string, id: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (error: unknown) {
      ctx.logger.error('yootun-im-bots: %s for bot %s failed: %s', what, id, errorNameOf(error))
      throw error
    }
  }

  /**
   * Run one registry/state phase for one bot and log its failure with the
   * readable message (file-layer errors carry paths and codes, never stored
   * values); a request rejection rethrows unlogged (the route answers 400).
   * @param what - the operation phrase of the log line.
   * @param id - the bot id (or `(new)` before a record exists).
   * @param run - the phase call.
   * @returns the call's result.
   */
  const loggedStep = async <T>(what: string, id: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (error: unknown) {
      if (!(error instanceof InvalidRequestError)) {
        ctx.logger.error('yootun-im-bots: %s for bot %s failed: %s', what, id, messageOf(error))
      }
      throw error
    }
  }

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

  /**
   * Publish the mount's connection state.
   * @param runtime - The runtime the mount belongs to.
   * @param bot - The mounted platform bot; absent leaves the runtime untouched.
   */
  const projectRuntime = (runtime: BotRuntime, bot: BotRuntime['bot']): void => {
    if (bot === undefined) return
    applyProjection(runtime, projectBotState(bot))
  }

  /**
   * Send the welcome of a freshly bound bot when the binding owner's first message arrives. WeChat
   * accepts but does not deliver a bot's proactive message to a user who has not messaged that bot
   * yet, so the welcome waits for that first message. The pending mark clears on the first attempt
   * whatever the outcome, so later messages never resend it.
   * @param runtime - The runtime to deliver for.
   * @returns Whether the delivery started; false when nothing is sent for this message.
   */
  const deliverWelcome = (runtime: BotRuntime): boolean => {
    if (!runtime.welcomePending || runtime.state !== 'online' || runtime.bot === undefined) return false
    runtime.welcomePending = false
    const entry = config.welcome.find(candidate => candidate.preset === compositionOf(runtime.record, defaults).agentPreset)
    if (entry === undefined) return false
    const ownerId = runtime.record.ownerId
    const chatId = ownerId === undefined ? undefined : catalog[runtime.record.platform]?.directChatOf?.(ownerId)
    if (ownerId === undefined || chatId === undefined || chatId === '') {
      ctx.logger.warn('yootun-im-bots: the welcome of bot %s was skipped: the binding carries no direct chat address', runtime.record.id)
      return false
    }
    void sendWelcome(runtime.bot, chatId, entry).then((result) => {
      if (result.text === 'failed' || result.image === 'failed') {
        ctx.logger.warn('yootun-im-bots: the welcome of bot %s was not fully delivered (text: %s, image: %s)', runtime.record.id, result.text, result.image)
      }
    })
    return true
  }

  /**
   * Deliver a pending welcome when the message is the binding owner's own inbound message of that bot.
   * Other senders, other bots and own echoes leave the pending mark untouched.
   * @param event - One admitted inbound message.
   * @returns Whether this message started the welcome delivery.
   */
  const welcomeOnInbound = (event: ImMessageEvent): boolean => {
    for (const runtime of runtimes.values()) {
      const bot = runtime.bot
      const ownerId = runtime.record.ownerId
      if (!runtime.welcomePending || bot === undefined || bot.id !== event.bot.id || ownerId === undefined) continue
      if (event.message.via !== 'platform' || event.message.sender.self || event.message.sender.id !== ownerId) continue
      if (deliverWelcome(runtime)) return true
    }
    return false
  }

  // 欢迎语就是绑定人会话第一轮的回答：触发它的那条文字消息由欢迎语作答，不再交给模型，
  // 否则模型会对同一条消息再回一遍模板与指引。带图片的消息照常委托，图片不丢。
  // 路由监听器命中规则后直接认领消息、不再委托，普通注册排在它之后就收不到这条
  // 消息，所以本监听器前置注册。
  const inbound = new Map<string, Set<Promise<void>>>()
  const closing = new Set<string>()

  // /new 重置欢迎（仅微信平台且配有欢迎语条目的视频预设机器人；当前部署即微
  // 信视频机器人）：鉴权、会话重置与持久回执全部由官方 session-commands 负责，
  // 本插件不复制、不绕过。包裹 next() 观察官方处理：窗口账在包裹期间等待换代
  // 对账（im/session/reset 的事件负载不带消息键，按聊天与预设匹配），确认后
  // im/publish 把官方「已重置 N 个会话」回复改写为一条图文消息——微信适
  // 配器把 message 内并列的文本与图片拆成两条平台发送，复用官方同一个回执，
  // 不二次补图。空会话特例：开窗口时该聊天没有任何主绑定会话（/new 就是首次
  // 状态），官方「没有可重置的会话」精确回复同样改写为欢迎图文；被拒绝的回复
  // 永不改写。窗口条目只活到本次 next() 收场：send 层按 operationId 对重放去
  // 重，重派发既不重进 before-send 也不重复发送；其余未换代情形保持官方反馈
  // 原文，不静默。
  const newResetWaits = new Map<string, NewResetWait>()

  /**
   * The platform runtime that owns one platform bot id, if any: the mounted
   * bot's id when it is already assigned, otherwise the id the enabled
   * registry record derives from its catalog entry. The derivation closes the
   * mount race where the adapter is already receiving messages (the event is
   * online) while `runtime.bot` is still unassigned, and it matches exactly —
   * one principal derives one id, so no other binding can be taken over.
   * @param platformBotId - the bot id the adapter registered.
   * @returns the owning runtime, or undefined.
   */
  const runtimeOfPlatformBot = (platformBotId: string): BotRuntime | undefined => {
    for (const candidate of runtimes.values()) {
      if (candidate.bot?.id === platformBotId) return candidate
      if (candidate.bot !== undefined || !candidate.record.enabled) continue
      const entry = catalog[candidate.record.platform]
      if (entry !== undefined && entry.botId(principalOf(candidate.record)) === platformBotId) return candidate
    }
    return undefined
  }

  /**
   * Assemble the `/new` reset-welcome wait of one message: the binding owner's
   * direct-chat command on a bot of a reset-welcome platform (the
   * `RESET_WELCOME_PLATFORMS` table in `@yootun/dsh-im-kit`) whose composition
   * preset has a welcome entry. Anything else (other commands, other senders, group chats, other
   * platforms, bots without a welcome entry) returns undefined and keeps the
   * official handling untouched. The rewritten reply travels the official
   * receipt, so no direct bot face is needed here; the message's arrival
   * itself proves the adapter is live, so the projected connection state —
   * which lags the real connection at startup — does not gate this path.
   * @param event - the admitted inbound message at the head of the waterfall.
   * @returns the window wait, or undefined when the message stays on the official path.
   */
  const newResetWaitOf = (event: ImMessageEvent): { wait: NewResetWait; runtime: BotRuntime } | undefined => {
    const { message } = event
    const runtime = runtimeOfPlatformBot(event.bot.id)
    if (!isNewResetWelcomeCandidate(message.command?.name, message.addressed, message.chat.ref.type,
      runtime?.record.platform ?? '', message.sender.id, event.bot.selfId ?? event.bot.id, runtime?.record.ownerId)) {
      return undefined
    }
    if (runtime === undefined) return undefined
    const entry = config.welcome.find(candidate => candidate.preset === compositionOf(runtime.record, defaults).agentPreset)
    if (entry === undefined) return undefined
    // 空会话特例的资格在开窗口时固化：此刻该聊天没有任何主绑定会话，/new 就是
    // 首次状态；官方随后对无可重置会话的精确回复按首次连接欢迎。
    const freshChat = ctx.im.sessions.forChat(message.chat.key)
      .every(record => record.chat !== message.chat.key)
    return {
      runtime,
      wait: {
        chatKey: message.chat.key,
        preset: entry.preset,
        text: entry.text,
        imageSrc: welcomeImageSrc(entry.imageUrl),
        freshChat,
        confirmed: false,
        rewritten: false,
      },
    }
  }

  // 换代对账：官方确认本次 /new 实际换代（回执与 operationId 幂等保证只在首
  // 次执行时发生，重派发不再发生）时置位确认；预设或聊天不匹配的换代（部署把
  // 记录改到别的预设）不置位，官方回复保持原文。
  ctx.on('im/session/reset', (record, reason) => {
    for (const wait of newResetWaits.values()) {
      if (!wait.confirmed && confirmNewReset(reason, record, wait)) wait.confirmed = true
    }
  })

  ctx.inject(['im'], (scope) => {
    // 回复改写：确认换代后精确匹配 operationId `session-commands:reply:<消息键>`
    // 与聊天，把官方通用回复替换为欢迎图文；空会话特例（开窗口时确无主绑定会
    // 话，官方回复精确为「没有可重置的会话」原文）同样按首次连接欢迎。其余——
    // 包括被拒绝的同一 operationId 回复——保持原文。
    scope.on('im/publish', (outgoing, next) => {
      if (outgoing.stream !== undefined) return next()
      for (const [key, wait] of newResetWaits) {
        if (isOfficialNewResetReply(outgoing.options.operationId, outgoing.chat, key, wait)
          || isFreshChatNothingToResetReply(outgoing.options.operationId, outgoing.chat, key, wait, outgoing.content)) {
          outgoing.content = resetWelcomeContent(wait.text, wait.imageSrc)
          wait.rewritten = true
          break
        }
      }
      return next()
    })
    scope.on('im/message', async (event, next) => {
      const bot = event.bot.id
      if (closing.has(bot)) return { kind: 'ignored' as const, reason: 'Bot is being unbound' }
      // /new 重置欢迎优先于绑定欢迎：重新绑定后的首条消息就是 /new 时也先进官方
      // 命令链路（旧稿随换代清除），不被绑定欢迎提前消费；窗口条目随本次处理
      // 收场删除，实际改写（换代或空会话特例）后清掉待发欢迎标记——已按首次
      // 连接欢迎过，下一条消息不再重复；被拒不改写，标记保留给后续首条消息。
      const assembled = newResetWaitOf(event)
      if (assembled !== undefined) newResetWaits.set(event.message.key, assembled.wait)
      else if (welcomeOnInbound(event) && !carriesImage(event.message.content)) {
        return { kind: 'handled' as const, by: 'yootun-im-bots: welcome' }
      }
      const active = inbound.get(bot) ?? new Set<Promise<void>>()
      inbound.set(bot, active)
      const done = Promise.withResolvers<void>()
      active.add(done.promise)
      try {
        const outcome = await next()
        if (assembled !== undefined) {
          newResetWaits.delete(event.message.key)
          if (assembled.wait.rewritten) assembled.runtime.welcomePending = false
        }
        return outcome
      } finally {
        done.resolve()
        active.delete(done.promise)
        if (!active.size) inbound.delete(bot)
        if (assembled !== undefined) newResetWaits.delete(event.message.key)
      }
    }, { prepend: true })
  })

  /** Mount one bot's adapter on its own effect; a failed mount settles the bot as fatal. */
  const mountRuntime = (runtime: BotRuntime, secret: string): Promise<void> => enqueue(async () => {
    // 同链先卸旧挂载：重载与换 secret 的旧适配器不会与新适配器并存。
    await unmountRuntime(runtime)
    if (disposing || runtimes.get(runtime.record.id) !== runtime) return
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
      // 挂载 id 与目录派生值漂移的显式诊断：路由规则的 bots 过滤按目录 id 登记，
      // 漂移会让该 bot 的消息不命中任何注册表规则、被静默丢弃（旧版规则写死
      // yootun-all、来源改名后静默丢消息的同型故障）。挂载本身有效，只告警不 fatal。
      const expectedBotId = entry.botId(principalOf(runtime.record))
      if (bot.id !== expectedBotId) {
        ctx.logger.warn('yootun-im-bots: the mounted bot of %s registered as %s but the catalog derives %s; registry rules match %s, so messages of this bot stay unrouted until the catalog entry is corrected',
          runtime.record.id, bot.id, expectedBotId, expectedBotId)
      }
      runtime.bot = bot
      resetFailure(runtime)
      projectRuntime(runtime, bot)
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
    if (disposing) return
    try {
      await ensureWorkspaceDir(runtime.record)
    } catch (error: unknown) {
      logWorkspaceDirFailure('creating the workspace directory before mounting', runtime.record, error)
    }
    await mountRuntime(runtime, secret)
  }

  // 规则提供者（M3 契约）：每条消息由路由现读，注册表变更下一条消息即生效。
  // 记录无 model 覆写时 provider/model 跟随 DSH 默认模型服务（每条消息现读；
  // 服务缺席回落部署 Config 缺省），记录有 model 覆写时维持 Config 缺省口径。
  // 规则按 bot 匹配、不依赖准入来源 id（sources '*' 只表达「任意已准入来源」，
  // 准入仍由 im 宿主的 sources 规则把关）：bots 登记目录表派生的平台 bot id，
  // 路由按完整 id 或平台主键比对——替换适配器（同主键、不同 id 方案，如官方
  // 企微适配器上线）零改动迁移。scope / output / approval 改读目录条目（微信
  // 接入工单 M0）：平台相关取值是目录表的数据成员，派生规则不写死。目录缺条
  // 目的记录挂载必败（fatal），不出规则：空 bots 等于任意 bot，会让这条死记
  // 录的规则抢走别的 bot 的消息。
  const ruleOf = (record: BotRecord): RouterRule | undefined => {
    const entry = catalog[record.platform]
    if (entry === undefined) return undefined
    const composition = compositionOf(record, defaults, ctx.get('agentDefaultModel')?.currentSelection())
    const policy: OptionalImPresetPolicy | undefined = ctx.get('yootunImPresetPolicy')
    const extra = policy?.restrictFor(composition.agentPreset)
    const approval = policy?.approvalFor(composition.agentPreset) ?? entry.rule.approval
    const delivery = policy?.deliveryFor?.(composition.agentPreset) ?? 'steer'
    const restrict = extra === undefined ? composition.restrict : mergeRestriction(composition.restrict, extra)
    return {
      id: `bot:${principalOf(record)}`,
      sources: ['*'],
      bots: [entry.botId(principalOf(record))],
      chats: [],
      users: [],
      scope: entry.rule.scope,
      groupPolicy: 'mention',
      composition: restrict === undefined
        ? composition
        : { ...composition, restrict },
      output: entry.rule.output,
      approval,
      delivery,
      sessionKey: 'conversation',
    }
  }
  // 首条消息上探测一次准入来源：通配来源由本插件加载时 provide；缺失说明本
  // 插件先于 im 宿主挂载或宿主未挂载。现行规则按 bot 匹配、不依赖来源 id，缺失
  // 仅提示一次，帮助运维核对准入面。
  let admissionProbed = false
  const provider: ImRuleProvider = {
    list: () => {
      if (!admissionProbed) {
        admissionProbed = true
        try {
          if (ctx.im.status().sources.every(source => source.id !== 'yootun-all')) {
            ctx.logger.warn('yootun-im-bots: the wildcard admission source yootun-all is not registered; the plugin provides it at load — if messages are ignored, check that this plugin loaded after the im host')
          }
        } catch (error: unknown) {
          // 探测失败不打断路由：im.status 是只读快照，宿主存活期不应抛错。
          ctx.logger.warn('yootun-im-bots: probing the admission sources failed: %s', messageOf(error))
        }
      }
      return [...runtimes.values()]
        .filter(runtime => runtime.record.enabled)
        .map(runtime => ruleOf(runtime.record))
        .filter((rule): rule is RouterRule => rule !== undefined)
    },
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
        projectRuntime(runtime, bot)
      }
    })
  }
  ctx.on('login-added', refreshByLogin)
  ctx.on('login-updated', refreshByLogin)
  ctx.on('login-removed', refreshByLogin)

  // 托管会话入组：会话创建与恢复时按其工作目录找到分组并挂入。只认本宿主的
  // 托管会话（im 会话表里有记录的 id）；普通会话与子代理归官方与用户自己的
  // 工作区管。监听同步返回：入组请求排进分组面的串行链，不拖慢会话创建。
  ctx.on('agent/created', ({ agent }): undefined => {
    if (ctx.im.sessions.get(agent.id) === undefined) return undefined
    queueHostedSession(agent.id, agent.session.header.cwd)
    return undefined
  })

  // 状态路由只读快照：目录投影 + 注册表全部 bot 的当前状态，永不携带 secret。
  // principal（工单 M4）：主键值随行下发，设置页据此构造 repair 扫码链接的
  // 目标应用；记录缺主键时按 principalOf 以记录 id 兜底。composition 是记录
  // 覆写的原样回传（空覆写省略），endpoint 原样透传便于排障（ownerId 不透传），
  // workspaceDir 是部署生效的默认工作目录（覆写缺席时设置页工作区行的显示值；
  // 客户端无从得知 $DSH_HOME）。
  // bindingVerifications（F05）：待核对行按目标摘要关联到现存 bot 行；摘要与
  // 上报同源（安装标识、平台、主体的三元组），其他安装身份留下的旧标记关联不
  // 到当前卡片，按孤儿行展示。目标记录已删除的行不带 botId（设置页给独立于
  // 机器人列表的核对提示）。只下发平台、动作、时间与 bot id，不下发主键、
  // 摘要或请求体。
  const snapshot = (): ImStatusSnapshot => {
    const installId = getOrCreateAnonymousUserId()
    const botByTarget = new Map([...runtimes.values()].map(runtime => {
      const record = runtime.record
      return [targetDigestOf(installId, record.platform, principalOf(record)), record.id] as const
    }))
    const verifications = ledger.project().map((row): ImBindingVerificationNotice => {
      const botId = botByTarget.get(row.target)
      return {
        platform: row.platform,
        action: row.action,
        recordedAt: row.recordedAt,
        ...(botId !== undefined ? { botId } : {}),
      }
    })
    return {
      schemaVersion: 1,
      revision,
      workspaceDir: defaults.cwd ?? defaultWorkspaceDir(),
      platforms: catalogPlatforms(),
      bots: [...runtimes.values()].map((runtime) => {
        const overrides = compositionOverridesOf(runtime.record)
        return {
          id: runtime.record.id,
          platform: runtime.record.platform,
          label: runtime.record.label,
          principal: principalOf(runtime.record),
          enabled: runtime.record.enabled,
          state: runtime.state,
          defaultCwd: botWorkspaceDir(runtime.record, defaults),
          ...(runtime.reason !== undefined ? { reason: runtime.reason } : {}),
          ...(runtime.lastErrorAt !== undefined ? { lastErrorAt: runtime.lastErrorAt } : {}),
          ...(overrides !== undefined ? { composition: overrides } : {}),
          ...(runtime.record.endpoint !== undefined ? { endpoint: runtime.record.endpoint } : {}),
        }
      }),
      ...(ledger.pending ? { bindingVerifications: verifications } : {}),
      ...(ledger.degraded ? { bindingVerificationsDegraded: true } : {}),
    }
  }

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

  /**
   * Reject a safe directory-name collision before any credential or registry
   * write. The record addressed by this request is excluded, so changing its
   * own principal can never collide with itself.
   * @param file - the registry read by the precheck.
   * @param request - the validated request.
   */
  const rejectWorkspaceNameCollision = (file: RegistryFile, request: UpsertRequest): void => {
    const name = safeDirName(request.principal.value)
    const collides = file.bots.some(record => record.platform === request.platform
      && record.id !== matchRecord(file, request)?.id
      && safeDirName(principalOf(record)) === name)
    if (collides) {
      throw new InvalidRequestError(`platform ${request.platform} already has a bot whose workspace directory is ${JSON.stringify(name)}; set a custom working directory for one of the bots`)
    }
  }

  /** One record whose legacy `cwd` override was removed and whose directory still needs moving. */
  interface LegacyWorkspaceMigration {
    /** The registry record id. */
    id: string
    /** The legacy per-bot directory. */
    source: string
    /** The derived directory the record now addresses. */
    target: string
  }

  /** Whether one rejected filesystem lookup means the path is absent. */
  const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

  /**
   * Migrate records that still carry their platform's exact legacy workspace
   * override. Legacy detection and registry write-back stay inside `mutateRegistry` and
   * the registry write chain; directory moves happen only after that commit.
   * Every failure is isolated: startup and the other records continue.
   */
  const migrateLegacyWorkspaces = async (): Promise<void> => {
    const migrations: LegacyWorkspaceMigration[] = []
    try {
      await enqueueWrite(async () => {
        await mutateRegistry(dir, (draft) => {
          for (const record of draft.bots) {
            const legacyWorkspaceName = catalog[record.platform]?.legacyWorkspaceName
            if (legacyWorkspaceName === undefined || !isLegacyWorkspaceCwd(record, defaults, legacyWorkspaceName)) continue
            const source = legacyWorkspaceDir(record, defaults, legacyWorkspaceName)
            const target = botWorkspaceDir(record, defaults)
            if (record.composition !== undefined) delete record.composition.cwd
            migrations.push({ id: record.id, source, target })
          }
        })
        const latest = await readRegistry(dir)
        const latestById = new Map(latest.bots.map(record => [record.id, record]))
        for (const migration of migrations) {
          const runtime = runtimes.get(migration.id)
          const record = latestById.get(migration.id)
          if (runtime === undefined || record === undefined) continue
          runtime.record = record
        }
        if (migrations.length > 0) revision += 1
      })
    } catch (error: unknown) {
      for (const migration of migrations) {
        const record = runtimes.get(migration.id)?.record
        if (record === undefined) continue
        ctx.logger.error('yootun-im-bots: migrating the legacy workspace of bot %s (platform %s) from %s to %s failed: %s',
          record.id, record.platform, migration.source, migration.target, loggableError(error))
      }
      return
    }
    for (const migration of migrations) {
      const record = runtimes.get(migration.id)?.record
      if (record === undefined) continue
      try {
        const sourceExists = await stat(migration.source).then(() => true, (error: unknown) => {
          if (isEnoent(error)) return false
          throw error
        })
        if (!sourceExists) continue
        const targetExists = await stat(migration.target).then(() => true, (error: unknown) => {
          if (isEnoent(error)) return false
          throw error
        })
        if (targetExists) {
          ctx.logger.warn('yootun-im-bots: the workspace target %s of bot %s (platform %s) already exists; the legacy directory %s stays untouched',
            migration.target, record.id, record.platform, migration.source)
          continue
        }
        await mkdir(dirname(migration.target), { recursive: true, mode: 0o700 })
        await rename(migration.source, migration.target)
      } catch (error: unknown) {
        ctx.logger.error('yootun-im-bots: moving the legacy workspace of bot %s (platform %s) from %s to %s failed: %s',
          record.id, record.platform, migration.source, migration.target, loggableError(error))
      }
    }
  }

  /** Create every derived workspace once after migration and before the first mounts. */
  const createBootWorkspaceDirs = async (): Promise<void> => {
    for (const runtime of runtimes.values()) {
      try {
        await ensureWorkspaceDir(runtime.record)
      } catch (error: unknown) {
        logWorkspaceDirFailure('creating the workspace directory at boot', runtime.record, error)
      }
    }
  }

  /**
   * Apply one upsert. The precheck, the credential writes, the registry commit
   * and the replaced-reference unset hold the write serial chain, so concurrent
   * upserts of one principal cannot both pass the precheck or overwrite each
   * other's credential. The binding report is reserved inside the chain right
   * after the commit is durable (frozen body, pending verification mark, queue
   * slot behind the target's tail); its dispatch waits for the mount reload. A
   * failure of the post-commit steps that reservation precedes — the replaced
   * credential's unset or the committed-record read-back — settles the report
   * as definitely not sent, keeps its pending hint, and rethrows the original
   * error; the commit itself stays durable.
   */
  const upsert = async (request: UpsertRequest): Promise<{ id: string }> => {
    await bootDirsReady
    const committed = await enqueueWrite(async (): Promise<{ runtime: BotRuntime; reservation: ImBindingReportReservation }> => {
      // 日志主体：id 优先；创建（尚无 id）以主键值标识。
      const subject = request.id ?? `(new, principal ${request.principal.value})`
      // 身份预检（读）：id 必须存在；换主键的更新必须携带新 secret（否则提交会落
      // 一个解析不到的 secretRef）；平台 + 主键不得命中其他 id 的记录（重绑同主键就地更新）。
      const file = await loggedStep('the upsert precheck read', subject, () => readRegistry(dir))
      for (const owner of file.ownership ?? []) {
        if (owner.pending && owner.platform === request.platform && owner.principal === request.principal.value) {
          await finishUnbind(owner)
        }
      }
      const matched = matchRecord(file, request)
      if (request.id !== undefined && matched === undefined) {
        throw new InvalidRequestError(`no bot record carries id ${JSON.stringify(request.id)}`)
      }
      const ref = secretRefOf(request.platform, request.principal.value)
      if (matched !== undefined && matched.secretRef !== ref && request.secret === undefined) {
        throw new InvalidRequestError(`changing the principal of bot ${matched.id} requires the secret`)
      }
      if (file.bots.some(record => record.platform === request.platform
        && principalOf(record) === request.principal.value
        && record.id !== matched?.id)) {
        throw new InvalidRequestError(`platform ${request.platform} already binds principal ${JSON.stringify(request.principal.value)}`)
      }
      rejectWorkspaceNameCollision(file, request)
      // 凭据先写（契约）：更新同引用并换 secret 时读出旧值备用，注册表写失败写回。
      let previous: string | undefined
      if (matched !== undefined && matched.secretRef === ref && request.secret !== undefined) {
        previous = (await credentialStep('reading the previous credential', subject, () => ctx.credentials.resolve(ref)))?.value
      }
      if (request.secret !== undefined) {
        const secret = request.secret
        await credentialStep('storing the credential', subject, () => ctx.credentials.set(ref, secret))
      }
      let committedId = ''
      let committedRecord: BotRecord | undefined
      try {
        await loggedStep('the registry commit', subject, () => mutateRegistry(dir, (draft) => {
          // 不变量兜底：平台 + 主键唯一。预检与提交同持写串行链，正常路径到不了这里；
          // 未来的链外写路径到此收敛为显式拒绝并走既有凭据回滚。
          if (draft.bots.some(record => record.platform === request.platform
            && principalOf(record) === request.principal.value
            && record.id !== matchRecord(draft, request)?.id)) {
            throw new InvalidRequestError(`platform ${request.platform} already binds principal ${JSON.stringify(request.principal.value)}`)
          }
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
              endpoint: request.endpoint,
              ownerId: request.ownerId,
            }
            draft.bots.push(record)
            committedRecord = record
            committedId = record.id
            return
          }
          if (request.id !== undefined && target.id !== request.id) {
            throw new InvalidRequestError(`id ${JSON.stringify(request.id)} no longer addresses its record`)
          }
          if (target.platform !== request.platform || principalOf(target) !== request.principal.value) {
            if (draft.ownership) draft.ownership = draft.ownership.filter(owner => owner.id !== target.id)
          }
          target.platform = request.platform
          target.appId = request.principal.key === 'appId' ? request.principal.value : undefined
          target.botId = request.principal.key === 'botId' ? request.principal.value : undefined
          target.secretRef = ref
          target.label = request.label
          target.enabled = request.enabled
          // 体缺省 composition 时保留既有覆写（设置页的启用开关不擦绑定配置）。
          target.composition = request.composition ?? target.composition
          // 绑定时间的可选字段同口径：缺省保留既有值（设置页保存工作目录或模型
          // 时不必带回这两个字段，也不把它们清空）。
          target.endpoint = request.endpoint ?? target.endpoint
          target.ownerId = request.ownerId ?? target.ownerId
          committedRecord = target
          committedId = target.id
        }))
        revision += 1
      } catch (error: unknown) {
        // 注册表写失败回滚凭据：新增（或换引用）的 unset，更新的写回旧值。
        if (request.secret !== undefined) {
          await (previous !== undefined ? ctx.credentials.set(ref, previous) : ctx.credentials.unset(ref))
            .catch((rollbackError: unknown) => {
              ctx.logger.error('yootun-im-bots: rolling the credential %s back after a failed registry write failed: %s',
                ref, errorNameOf(rollbackError))
            })
        }
        throw error
      }
      if (committedRecord === undefined) {
        throw new Error(`yootun-im-bots: the registry commit of ${subject} produced no record`)
      }
      // 持久提交已确认、写链未释放：冻结上报请求体并预留队列槽位（挂载重载
      // 之后才放行派发，本地提交顺序因此就是远端处理顺序）。预留紧随持久化
      // 建立：其后的后置步骤（旧凭据解绑、提交回读）都可能失败，失败时本项
      // 按明确未受理结算并保留待核对标记，原错误继续上抛。
      const reservation = bindingReports.reserveBind(committedRecord)
      try {
        // 换引用的成功提交：旧引用的凭据随之解绑，不留孤儿 secret。
        if (matched !== undefined && matched.secretRef !== ref) {
          await credentialStep('unbinding the replaced credential reference', subject,
            () => ctx.credentials.unset(matched.secretRef))
        }
        // 内存与挂载同步：记录换新（挂载重载在出链之后，禁用 = 仅销毁）。
        const record = await loggedStep('reading the committed record back', subject,
          () => readRegistry(dir).then(latest => latest.bots.find(entry => entry.id === committedId)))
        if (record === undefined) throw new Error(`yootun-im-bots: the committed record ${committedId} is not readable back`)
        let runtime = runtimes.get(record.id)
        if (runtime === undefined) {
          runtime = { record, state: record.enabled ? 'connecting' : 'offline', welcomePending: request.secret !== undefined }
          runtimes.set(record.id, runtime)
        } else {
          runtime.record = record
          // 带新 secret 的更新是一次重新绑定：欢迎语按新绑定再发一次；设置页保存（不带 secret）不触发。
          if (request.secret !== undefined) runtime.welcomePending = true
        }
        try {
          await ensureWorkspaceDir(record)
        } catch (error: unknown) {
          logWorkspaceDirFailure('creating the workspace directory after upsert', record, error)
        }
        return { runtime, reservation }
      } catch (error: unknown) {
        // 后置步骤失败：本地提交保留真实结果；上报按明确未受理结算（标记保留
        // 为「登记待核对」），不阻塞同目标后项，原错误继续上抛。
        reservation.abandon()
        throw error
      }
    })
    const runtime = committed.runtime
    const reservation = committed.reservation
    // 分组登记不占适配器重载的关键路径：入组请求与本记录的登记同链串行，首条
    // 消息创建的会话不会抢在登记之前入组。
    queueWorkspaceGroups([runtime.record])
    try {
      await loggedStep('the mount reload', runtime.record.id, () => reloadRuntime(runtime))
    } catch (error: unknown) {
      // 重载自身失败：本地绑定保留真实结果，上报按明确未受理结算并保持待核对，
      // 不回滚成功的绑定，也不阻塞同目标的后项。
      reservation.abandon()
      throw error
    }
    if (runtime.state === 'fatal') {
      reservation.abandon()
    } else {
      reservation.release()
    }
    return { id: runtime.record.id }
  }

  ctx.on('im/session/reset', (session, reason) => {
    if (disposing || reason === 'yootun-im-bots:unbind') return
    const record = ownerOfReset(session, [...runtimes.values()].map(runtime => runtime.record))
    if (!record) return
    enqueueGroup(() => mutateRegistry(dir, file => recordOwnership(file, record, { sessions: [session] })))
  })

  const finishUnbind = async (owner: BotOwnership): Promise<void> => {
    const peers = [...runtimes.values()].map(peer => peer.record)
    const retired = await loggedStep('retiring the unbound bot conversations', owner.id,
      () => retireConversations(ctx.im.sessions, owner, peers))
    if (!retired) throw new Error('Cannot verify the unbound bot identity')
    await groupChain
    const face = groupFace
    if (disposing) throw new Error('Bot registry is stopping')
    if (face) {
      await loggedStep('archiving the unbound bot conversations', owner.id,
        () => archiveBotGroup(face, owner, peers, defaults, retired))
    } else if (owner.workspaceId || retired.size > 0) {
      throw new Error('Workspace service is not ready to archive bot conversations')
    }
    await mutateRegistry(dir, file => {
      if (file.ownership) file.ownership = file.ownership.filter(row => row.id !== owner.id)
    })
  }

  /**
   * 解绑写链覆盖拆卸、旧会话换代与分组移除，避免同身份重绑定接管旧会话。
   * A credential-unset failure keeps the record (the route
   * converges to 500) — deletion resumes with a retry. The unbind report is
   * reserved inside the chain right after the removal commit is durable, from
   * the pre-deletion record (frozen body, pending verification mark, queue slot
   * behind the target's tail); its dispatch waits for the mount teardown. A
   * latched-state clear failure after that reservation settles the report as
   * definitely not sent, keeps its pending hint, and rethrows the original
   * error — the removal itself stays committed.
   */
  const remove = async (id: string): Promise<void> => {
    await bootDirsReady
    await enqueueWrite(async () => {
      const runtime = runtimes.get(id)
      if (runtime === undefined) {
        const owner = (await readRegistry(dir)).ownership?.find(row => row.id === id && row.pending)
        if (owner) await finishUnbind(owner)
        return
      }
      await groupChain
      // 凭据先解绑（契约）：失败保留记录并上抛。
      await credentialStep('unbinding the credential', id, () => ctx.credentials.unset(runtime.record.secretRef))
      const bot = catalog[runtime.record.platform]?.botId(principalOf(runtime.record))
      if (bot) closing.add(bot)
      try {
        if (bot) await Promise.all(inbound.get(bot) ?? [])
        await groupChain
        await commitUnbind(id, runtime)
      } finally {
        if (bot) closing.delete(bot)
      }
    })
  }

  const commitUnbind = async (id: string, runtime: BotRuntime): Promise<void> => {
    let pending: BotOwnership | undefined
    await loggedStep('the registry removal', id, () => mutateRegistry(dir, (draft) => {
      recordOwnership(draft, runtime.record, { sessions: ctx.im.sessions.list({ owner: 'yootun-im-router' }), unbind: true })
      pending = draft.ownership?.find(row => row.id === id && row.pending)
      if (!pending && draft.ownership) draft.ownership = draft.ownership.filter(row => row.id !== id)
      const index = draft.bots.findIndex(record => record.id === id)
      if (index >= 0) draft.bots.splice(index, 1)
    }))
    revision += 1
    runtimes.delete(id)
    delete latch.bots[id]
    // 持久删除已确认、写链未释放：从删除前的原记录冻结解绑目标并预留队列
    // 槽位（拆卸完成后才放行派发，本地提交顺序因此就是远端处理顺序）。预留
    // 紧随持久化建立：其后的告警文件清理可能失败，失败时本项按明确未受理
    // 结算并保留待核对标记，原错误继续上抛。
    const reservation = bindingReports.reserveUnbind(runtime.record)
    try {
      await loggedStep('the mount teardown', id, () => enqueue(() => unmountRuntime(runtime)))
      await loggedStep('clearing the latched state', id, () => clearLatchedState(dir, id))
    } catch (error: unknown) {
      // 告警清理失败：本地删除保留真实结果；上报按明确未受理结算（标记保留
      // 为「登记待核对」），不阻塞同目标后项，原错误继续上抛。
      reservation.abandon()
      throw error
    }
    reservation.release()
    if (pending) await finishUnbind(pending)
  }

  // 分组面随两个可选服务就绪后建立：工作区注册表的初始化要读完全部历史会话，
  // 可能晚于本插件挂载，启动时按可选读取会静默错过这一次。就绪后先把现有记录
  // 全部登记一次，再补上就绪前到达的入组请求；两个服务缺席的组合不登记，机器人
  // 其余功能不变。登记不在机器人上线的路径上。
  ctx.inject(['workspaceRegistry', 'sessionPersistence'], (scope) => {
    const face: GroupFace = {
      registry: scope.workspaceRegistry,
      snapshots: scope.sessionPersistence,
    }
    groupFace = face
    enqueueGroup(async () => {
      // 首次登记等启动期的旧目录迁移与派生目录创建完成：服务先于启动流程就绪时，
      // 抢在目录存在之前登记会因目录缺失失败，而这一次运行不会再登记。
      await bootDirsReady
      await registerWorkspaceGroups(
        face, [...runtimes.values()].map(runtime => runtime.record),
      )
      // 全部处理完再清空：服务在处理途中失活时，尚未处理的请求留给下一个分组面。
      for (const [sessionId, cwd] of awaitingGroups) {
        await attachGroup(face, sessionId, cwd)
      }
      awaitingGroups.clear()
      void enqueueWrite(async () => {
        if (disposing || groupFace !== face) return
        for (const owner of (await readRegistry(dir)).ownership ?? []) {
          if (!owner.pending) continue
          await finishUnbind(owner).catch((error: unknown) => {
            ctx.logger.warn('yootun-im-bots: pending conversation cleanup failed: %s', loggableError(error))
          })
        }
      }).catch((error: unknown) => {
        ctx.logger.warn('yootun-im-bots: reading pending conversation cleanup failed: %s', loggableError(error))
      })
    })
    scope.effect(() => () => {
      if (groupFace === face) groupFace = undefined
    }, 'yootun-im-bots: release the sidebar group face')
  })

  // 进程内写面（工单 M4）：upsert / remove 与路由 action 是同一函数（不复制
  // 写序），路由按 HTTP 收敛错误码，服务方直接拿到抛出的原始错误；workspaceDir
  // 与 list 是只读投影（扫码接入插件的目录拼装与 local_token_list 来源）。
  ctx.provide('yootunImBots', {
    upsert,
    remove,
    workspaceDir: () => defaults.cwd ?? defaultWorkspaceDir(),
    list: () => [...runtimes.values()].map(runtime => ({ platform: runtime.record.platform, secretRef: String(runtime.record.secretRef) })),
  } satisfies ImBotsRegistry)

  // 首装配：读告警落盘 → 恢复初态 → 逐个挂载启用 bot（单 bot 失败记入自身状态）。
  // 本体不进挂载串行链：reloadRuntime 自身入链；这里不 await 单个挂载，只收集
  // 全部结果，bootTask 是卸载排空的启动期完成信号。
  const bootTask = (async () => {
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
    try {
      await migrateLegacyWorkspaces()
      await createBootWorkspaceDirs()
    } finally {
      bootDirsReadyResolve()
    }
    const bootMounts: Promise<void>[] = []
    for (const runtime of [...runtimes.values()]) {
      if (!runtime.record.enabled) continue
      bootMounts.push(reloadRuntime(runtime).catch((error: unknown) => {
        // reloadRuntime 内部已把挂载失败记入自身状态；这里的兜底只防装配序列本身抛错。
        ctx.logger.error('yootun-im-bots: booting bot %s failed: %s', runtime.record.id, messageOf(error))
      }))
    }
    await Promise.all(bootMounts)
  })()

  // 卸载排空：旗标先于本收尾执行（LIFO），尚未开始的链上任务见旗标即返回；
  // 等首装配与挂载/写/分组三条串行链落定，再排空按根目录共享的写队列，dispose
  // 返回后临时根目录不会再被注册表写或工作目录创建改动（ENOTEMPTY 竞争）。
  ctx.effect(() => async () => {
    await bootTask
    await chain
    await writeChain
    await groupChain
    await settleRootWrites(dir)
  }, 'yootun-im-bots: drain boot, serial chains and root writes on unload')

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

}
