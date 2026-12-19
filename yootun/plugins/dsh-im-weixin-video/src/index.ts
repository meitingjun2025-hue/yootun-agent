/**
 * `@yootun/dsh-im-weixin-video` — 微信多图生视频工作流。根级 policy 角色提供
 * 专用 preset 策略、自动批准、入站到达登记、生成意图账本、受监管轮询、分件
 * 交付与内部调用许可；专用 preset 内 tools 角色装配版本化工作流、图片暂存、
 * 上传与视频文件发送，并把确认、进度与交付编排交给根服务。
 * @module @yootun/dsh-im-weixin-video
 */
import { publishToSession } from './session-chat.ts'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-agent'
import type { ImApi, ImChatKey } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@yootun/dsh-workbench-mcp'
import type {} from '@deepseek-ai/cordis-plugin-im-core'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { join, resolve } from 'node:path'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { CollectLedger, type CollectClock } from './collect.ts'
import { assertConfig, resolvedWaitOf, type Config, type ToolsConfig } from './config.ts'
import { mountWeixinVideoOps, PERMITTED_INNER_TOOLS, argsDigestOf, type DeliveryHost, type WeixinVideoOps } from './generation.ts'
import { sessionIdentityOf } from './intake.ts'
import { offloadRetiredImages } from './history-images.ts'
import { yootunImPresetPolicy, type ImPresetPolicy, type OrchestrationIntake } from './policy.ts'
import { attachInnerExecutor, ensureDraftReady, ensureOpsFacesForAgent, mediaToolHostOf, registerWorkflowTools, tryQuickReply } from './tools.ts'
import { kickStartupResume } from './startup.ts'
import { registerAutoApproval } from './approval.ts'
import { ManagedStaging, type StagingIndex } from './stage.ts'
import { openOperationPersister, verdictsOf, type OpenedOperationDomain } from './recovery.ts'

// Plugin loaders discover configuration at the entry module's `Config` export.
export { Config } from './config.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-im-weixin-video'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional preset-tool policy mounted by `@yootun/dsh-im-weixin-video`. */
    yootunImPresetPolicy?: ImPresetPolicy
    /** 宿主编排根服务；宿主编排启用时由根级 policy 角色提供。 */
    yootunWeixinVideoOps?: WeixinVideoOps
  }
}

/** 恢复记录保留的装配默认；与 Config schema 的缺省保持同一组值。 */
const RECOVERY_DEFAULTS = {
  recordTtlMs: 86_400_000,
  requestTtlMs: 7_200_000,
  sweepIntervalMs: 60_000,
  maxRecordsPerSession: 32,
} as const

/** 已解析的 tools 角色暂存装配参数。 */
interface ResolvedStaging {
  /** 绝对暂存根目录。 */
  root: string
  /** 工具共享的幂等索引。 */
  index: StagingIndex
  /** 收敛后的告警日志。 */
  logger: { warn(message: string): void }
}

/**
 * 解析插件私有暂存根目录；配置空串回落 `$DSH_HOME/yootun/im/staging`。
 * @param configured - 部署配置的目录。
 * @returns 绝对暂存根目录。
 */
function stagingRoot(configured: string): string {
  return configured === '' ? join(resolveDshHome(), 'yootun', 'im', 'staging') : resolve(configured)
}

/**
 * 创建绑定宿主定时器的生产时钟；Node 句柄显式解除进程退出引用。
 * @returns 收集账本使用的时钟与定时器面。
 */
function productionCollectClock(): CollectClock {
  return {
    setTimer(callback, ms) {
      const handle = setTimeout(callback, ms)
      handle.unref()
      return handle
    },
    clearTimer(handle) {
      clearTimeout(handle)
    },
  }
}

/**
 * 读取 policy 角色依赖的根级 IM 服务；加载时缺席属于装配错误。
 * @param ctx - host plugin context.
 * @returns IM 宿主 API。
 */
function imServiceOf(ctx: Context): ImApi {
  const im = ctx.get('im')
  if (im === undefined) {
    throw new Error('yootun-im-weixin-video: policy collect requires the root im service to be mounted')
  }
  return im
}

/**
 * 装配根级 policy 角色：提供策略服务与自动批准；创建只存内存的收集账本及其
 * 定时器，不触碰暂存，并在卸载时释放收集状态。宿主编排启用时挂载根服务：
 * 存储域持久化、入站到达登记、内部调用许可与启动恢复。
 * @param ctx - host plugin context.
 * @param config - 已校验 policy 配置。
 */
async function applyPolicy(ctx: Context, config: Extract<Config, { role: 'policy' }>): Promise<void> {
  const ledger = new CollectLedger({
    windowMs: config.collect.windowMs,
    maxItems: config.collect.maxItems,
    judgeTimeoutMs: config.collect.judgeTimeoutMs,
    clock: productionCollectClock(),
    deliver: async (sessionId, round, signalText, trigger, retry) => {
      const im = imServiceOf(ctx)
      await im.sessions.deliver(sessionId, {
        id: retry ? `collect:${round.roundId}:retry` : `collect:${round.roundId}`,
        mode: 'followup',
        content: [{ type: 'text', text: signalText }],
        ...(trigger === undefined ? {} : { trigger }),
      })
    },
    send: async (chat: ImChatKey, text: string, session: SessionId) => {
      await publishToSession(imServiceOf(ctx), chat, text, { session })
    },
    logger: { warn: (message: string) => { ctx.logger.warn(message) } },
  })
  const orchestration = config.orchestration !== false
  let ops: WeixinVideoOps | undefined
  // 策略服务在编排分支创建；到达登记闭包延迟读取它组装的收图窗口事实。
  let policyFace: ImPresetPolicy | undefined
  const intakeFace: OrchestrationIntake = {
    arrivalOf: (sessionId, message) => {
      if (ops === undefined || !ops.ready) return undefined
      const draft = ops.drafts.of(sessionId)
      const facts = policyFace?.collectWindowOf?.(sessionId)
      const unsettled = facts !== undefined && !facts.quiet
      // 精确托管会话记录才提供身份事实：`sessions.of` 沿委派链回溯父记录时
      // `record.sessionId` 不等于目标会话，父记录的身份不进入到达登记；双主
      // 并存或归属不全的轴由 `sessionIdentityOf` 记为缺席，登记不携带展示授权。
      const record = ctx.get('im')?.sessions.of(sessionId)
      const exact = record !== undefined && record.sessionId === sessionId ? record : undefined
      const identity = sessionIdentityOf(exact)
      return ops.arrivals.register(sessionId, message, unsettled ? undefined : draft.shownRevision, {
        draftId: draft.draftId,
        generation: identity.generation,
        homeChat: identity.chat,
        botId: identity.botId,
        ownership: identity.ownership,
        collectUnsettled: unsettled,
      })
    },
    collection: {
      settle: (sessionId, messageKey) => { ops?.arrivals.markCollected(sessionId, messageKey) },
      uncollectedIdsOf: sessionId => ops?.arrivals.uncollectedIdsOf(sessionId) ?? [],
    },
    hasInnerPermit: (callId, toolName, sessionId) =>
      ops !== undefined && ops.ready && ops.permits.hasLive(callId, toolName, sessionId),
  }
  if (orchestration) {
    // 已打开域的持久化面与统一收场尾段；打开失败时两者同时缺席。
    let openedFaces: {
      persister: OpenedOperationDomain['persister']
      draftPersister: OpenedOperationDomain['draftPersister']
      settle: () => Promise<void>
    } | undefined
    try {
      const opened = await openOperationPersister(ctx)
      // 域句柄与写主凭据由根服务的统一排空收场：全部在途工作与挂起写入收场后
      // 才关域、再释放凭据。Cordis 同级清理并行执行，顺序不能依赖 effect 注册
      // 先后；关域作为根服务收场尾段执行，不会早于最后一次存储写。
      openedFaces = {
        persister: opened.persister,
        draftPersister: opened.draftPersister,
        settle: async () => {
          await opened.domain.close()
          await opened.lease.release()
        },
      }
    } catch (error: unknown) {
      // 服务缺席、写主凭据被另一实例持有或域打不开都视为存储不可用：付费事实
      // 无法可靠持久化，停止创建与自动交付，不回退无持久化的内存付费。
      const cause = error instanceof Error ? error.name : 'UnknownError'
      if (ctx.get('storageDomain') === undefined) {
        ctx.logger.warn('yootun-im-weixin-video: the storageDomain service is not mounted; creation and auto delivery stopped (%s)', cause)
      } else {
        ctx.logger.warn('yootun-im-weixin-video: operation storage unavailable; creation and auto delivery stopped (%s)', cause)
      }
    }
    // 发送面在发送时刻才解析 IM；最小装配（无 im）只损失交付，不损失挂载。
    const deliveryHost: DeliveryHost = {
      im: {
        send: ((chat, content, options) => publishToSession(imServiceOf(ctx), chat, content, options)) as ImApi['send'],
        sessions: { of: (sessionId: string) => ctx.get('im')?.sessions.of(brandString<SessionId>(sessionId)) },
      },
    }
    ops = mountWeixinVideoOps(ctx, deliveryHost, {
      ...(openedFaces === undefined
        ? { disabled: true }
        : { persister: openedFaces.persister, draftPersister: openedFaces.draftPersister, settle: openedFaces.settle }),
      // 会话重置的收集窗口收场（resetSession 统一调用）：释放静默窗口与看门狗
      // 定时器并丢弃窗口内未判定图片。
      collectClear: (sessionId) => { ledger.clear(brandString<SessionId>(sessionId)) },
      recordTtlMs: config.recovery?.recordTtlMs ?? RECOVERY_DEFAULTS.recordTtlMs,
      requestTtlMs: config.recovery?.requestTtlMs ?? RECOVERY_DEFAULTS.requestTtlMs,
      maxRecordsPerSession: config.recovery?.maxRecordsPerSession ?? RECOVERY_DEFAULTS.maxRecordsPerSession,
      agentPreset: config.approval.preset,
      logger: { warn: (message: string) => { ctx.logger.warn(message) } },
    })
    // 会话身份面先于 tools 角色注入：attachExecutor 的恢复裁决用它核对原会话。
    ops.provideFaces({
      sessionRecordOf: (sessionId: string) => ctx.get('im')?.sessions.of(brandString<SessionId>(sessionId)),
    })
    ctx.provide('yootunWeixinVideoOps', ops)
    // 宿主生命周期事件按原会话与原 Agent 精确身份收场：Agent 离开注册表时按
    // 登记引用摘本会话执行面并撤未用许可（同 ID 新一代与其他会话不误伤）；
    // 会话重置按被替换的旧记录清旧代次的许可、草稿与到达登记，并停止旧查询；
    // 持久化记录保留，正常重开不受影响。回调持常量引用，不受外层 let 重赋值
    // 影响。
    const mounted = ops
    ctx.on('agent/created', ({ agent }) => { mounted.trackAgent(agent) })
    ctx.on('agent/disposed', ({ agent }) => { mounted.agentDisposed(agent) })
    // 事件负载是被替换的旧记录：id 与代次成对交给收场，草稿持久行按旧代次
    // 精确清除（此刻旧记录已不可查），任务记录保留。
    ctx.on('im/session/reset', (record) => { mounted.resetSession(String(record.sessionId), record.generation) })
    policyFace = yootunImPresetPolicy(config.approval, () => ctx.get('agentPresets'), {
      ledger,
      logger: { warn: (message: string) => { ctx.logger.warn(message) } },
    }, intakeFace)
    ctx.provide('yootunImPresetPolicy', policyFace)
    // 启动恢复：读入记录并逐条核对身份；退役记录停止自动动作，等待会话重开。
    // IM 缺席的最小装配跳过身份核对，等会话打开时按代次过滤。读入失败已被根
    // 服务按停用收场，这里补一条脱敏告警，不让启动期介质故障静默消失。
    const im = ctx.get('im')
    await ops.load().catch((error: unknown) => {
      ctx.logger.warn('yootun-im-weixin-video: operation record load failed; creation and auto delivery stopped (%s)', error instanceof Error ? error.name : 'UnknownError')
    })
    if (im !== undefined) {
      verdictsOf({ im, records: ops.store.all(), agentPreset: config.approval.preset, logger: { warn: m => ctx.logger.warn(m) } })
      // 无新消息启动恢复：对核准可续跑的原会话取回原 Agent 并接线执行面，续查
      // 与交付不依赖新入站；驱动异步进行，不阻塞装配，也不阻塞同级清理。
      kickStartupResume({
        ops,
        im,
        agentPreset: config.approval.preset,
        logger: { warn: (message: string) => { ctx.logger.warn(message) } },
      })
    }
    // 清扫失败可见且脱敏：只输出错误类名，不输出消息原文（可能携带路径或用户
    // 文本）；失败会话的记录保留，下一轮清扫重试。
    const sweepTimer = setInterval(() => {
      void ops?.store.sweep().catch((error: unknown) => {
        ctx.logger.warn('yootun-im-weixin-video: operation sweep failed; failed records kept for retry (%s)', error instanceof Error ? error.name : 'UnknownError')
      })
    }, config.recovery?.sweepIntervalMs ?? RECOVERY_DEFAULTS.sweepIntervalMs)
    sweepTimer.unref()
    ctx.effect(() => () => { clearInterval(sweepTimer) }, 'yootun-im-weixin-video: stop recovery sweeps on unload')
    // 内层工具的执行前守卫：只约束专用 preset 组合——普通会话（standard 或其他
    // preset 组合）的同名工具交还原策略裁决；专用组合内审批放行后复核并一次性
    // 消费许可，无许可的内层调用在实际工具体前拒绝，不发审批卡也不执行。最小
    // 装配没有 tools 服务时零动作。
    ctx.get('tools')?.guard((exec: ToolExecution) => {
      if (exec.name === undefined || !PERMITTED_INNER_TOOLS.includes(exec.name)) return undefined
      const agentCtx = exec.agent?.ctx
      // 与生产 preset 解析同口径：组合判定读执行方 scope 的 agentPresets。
      const composed = agentCtx?.get('agentPresets')?.composedPreset(agentCtx)
      if (agentCtx === undefined || composed !== config.approval.preset) return undefined
      const sessionId = exec.agent?.session.id
      if (sessionId === undefined || ops === undefined || !ops.ready) {
        return { reason: '内部视频调用没有有效的宿主许可，已拒绝执行。' }
      }
      const digest = argsDigestOf(asArgsRecord(exec.arguments))
      if (!ops.permits.verify(String(exec.callId), exec.name, sessionId, digest)) {
        return { reason: '内部视频调用没有有效的宿主许可，已拒绝执行。' }
      }
      return undefined
    })
  } else {
    ctx.provide('yootunImPresetPolicy', yootunImPresetPolicy(config.approval, () => ctx.get('agentPresets'), {
      ledger,
      logger: { warn: (message: string) => { ctx.logger.warn(message) } },
    }))
  }
  // 收集账本收场返回 Promise：卸载等待在途投递结算完成，再结束本 effect。
  ctx.effect(() => async () => { await ledger.dispose() }, 'yootun-im-weixin-video: dispose collect timers on unload')
  registerAutoApproval(ctx, config.approval, orchestration ? intakeFace : undefined)
}

/**
 * 把工具执行入参收敛为摘要计算的记录形态；非对象入参按空记录摘要，守卫端与
 * 签发端使用同一序列化。
 * @param args - 工具执行的已解析入参。
 * @returns 可稳定序列化的记录。
 */
function asArgsRecord(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

/**
 * 装配专用 preset 内 tools 角色：动态注入宿主服务，注册工作流与包装工具并管理
 * 暂存生命周期。受控卸载拒绝新写入、排空在途清扫与写入后，只回收已过期且无
 * 活动占用的自有项；未过期的自有项保留给重启后的新一代按原 stagedId 读取，
 * 共享根目录下其他实例的文件不触碰，根目录本身不递归删除。
 * @param ctx - preset scope context.
 * @param config - 已校验 tools 配置。
 */
function applyTools(ctx: Context, config: ToolsConfig): void {
  if (scopeOf(ctx) === undefined) {
    throw new Error('yootun-im-weixin-video: role tools requires an agent-preset scope')
  }
  const managed = new ManagedStaging({
    root: stagingRoot(config.staging.dir),
    ttlMs: config.staging.ttlMs,
    logger: { warn: (message: string) => { ctx.logger.warn(message) } },
  })
  managed.start()
  ctx.effect(() => async () => { await managed.shutdown() }, 'yootun-im-weixin-video: drain staging and recycle expired owned files on unload')
  const staging: ResolvedStaging = {
    root: managed.root,
    index: managed.index,
    logger: { warn: (message: string) => { ctx.logger.warn(message) } },
  }

  ctx.inject(['im', 'tools', 'yootunWorkbench', 'fs', 'workingDirectory'], (scope) => {
    // 宿主编排下把 tools 角色的等待配置注入根服务；缺席（policy 角色未启用编排）
    // 时工具保持旧编排集，轮询不排程。
    const ops = scope.get('yootunWeixinVideoOps')
    ops?.configureRuntime(resolvedWaitOf(config))
    const host = mediaToolHostOf(scope, config, staging)
    // 无新消息启动恢复的接线面：根装配经原会话 id 取回原 Agent 并核对身份后由
    // 这里接线宿主面与内部执行器，续查与交付按既有调度与分件账本收场。注册可
    // 逆：scope 卸载时注销，resume face 不留指向已卸载 scope 服务的失效引用。
    const clearResumeFace = ops?.provideResumeFace({
      attach: (_sessionId, agent) => {
        ensureOpsFacesForAgent(host, config, agent)
        attachInnerExecutor(host, agent)
      },
    })
    if (ops !== undefined) {
      const checkedDrafts = new WeakMap<object, string>()
      const quickTurns = new WeakSet<object>()
      scope.on('agent/status', ({ agent, status }) => {
        if (status !== 'idle' || !quickTurns.delete(agent) || !ops.ready) return
        const queued = agent.inbox.nextTurn.at(-1)
        if (queued && agent.inbox.remove(queued.id)) agent.followup(queued)
      })
      scope.on('agent/pre-step', async ({ agent, step, messages, signal }, next) => {
        const decision = await next()
        if (decision.kind !== 'enter' || signal.aborted || !ops.ready) return decision
        const session = agent.session
        if (scope.get('sessions')?.messageProjections.some(projection => projection.type === 'image/offload')) {
          await ensureDraftReady(host, config, session.id)
          if (signal.aborted || !ops.ready) return decision
          const draft = ops.drafts.of(session.id)
          const window = host.collect?.collectWindowOf?.(session.id)
          const round = host.collect?.collectRoundOf?.(session.id)
          const key = draft.draftId + ':' + draft.revision + ':' + (round?.roundId ?? '')
          if (checkedDrafts.get(session) !== key) {
            const active = new Set([
              ...[...draft.slots.values()].map(slot => slot.mediaId), ...[...draft.candidates?.values() ?? []].flat(),
              ...draft.unassigned.keys(), ...draft.noticeRefs?.keys() ?? [], ...draft.processedIds ?? [],
              ...(round?.ids ?? []), ...(window?.pendingIds ?? []), ...(window?.inFlightIds ?? []),
            ])
            for (const [id, ordinal] of draft.ordinals) if (draft.failed.has(ordinal)) active.add(id)
            // 没有任何归类依据时仍需允许用户继续看图。
            if (!active.size) for (const id of draft.ordinals.keys()) active.add(id)
            const retired = ops.arrivals.retiredImageMessages(session.id, draft.draftId, active)
            const count = offloadRetiredImages(session, retired, draft.ordinals.size ? active : undefined)
            if (!window || window.quiet || round) checkedDrafts.set(session, key)
            if (count) scope.logger.debug('video history: %d inactive images offloaded', count)
          }
        }
        if (step !== 1 || messages.length !== 1) return decision
        const message = messages[0]
        if (message?.source.kind !== 'im' || message.source.form !== 'relay'
          || decision.messages.filter(entry => String(entry.source.kind) !== 'runtime-context').length !== 1
          || !decision.messages.includes(message)) return decision
        const started = performance.now()
        const handled = await tryQuickReply(host, config, agent, message.id, signal)
        if (!handled) return decision
        if (!signal.aborted) quickTurns.add(agent)
        scope.logger.debug('video quick reply completed in %d ms', Math.round(performance.now() - started))
        return { kind: 'enter' as const, messages: [] }
      })
    }
    registerWorkflowTools(scope, config, host)
    return clearResumeFace
  })
}

/**
 * 按 Config 角色装配插件：策略留在根级，工作流宿主工具只在专用 preset scope 注册。
 * 配置非法时插件加载失败。
 * @param ctx - host plugin context.
 * @param config - loader-validated config.
 */
export function apply(ctx: Context, config: Config): void | Promise<void> {
  assertConfig(config)
  switch (config.role) {
    case 'policy': {
      return applyPolicy(ctx, config)
    }
    case 'tools': {
      applyTools(ctx, config)
      return
    }
    default: assertNever(config)
  }
}
