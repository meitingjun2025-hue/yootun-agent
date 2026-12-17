/**
 * 无新消息的启动恢复查询交付：进程重启后，对启动恢复裁决核准且仍待续的原会话
 * 经 `sessions.agent` 取回原 Agent 并接线执行面，让已受理任务按冻结预算续查到
 * 终局并补齐尚未发起的交付，不依赖新入站或工具调用。恢复只经由原会话本身：先
 * 逐条核对记录的可续资格再按会话去重，旧代次记录不遮挡同会话的可用任务，每
 * 个会话至多取一次 Agent；Agent 获取在途的换代在返回后按最新会话记录重新裁
 * 决，动态工具就绪后再次核对，返回 Agent 的会话 id 必须等于原实际 id，链式借
 * 用的父记录与换代后的新绑定都不采信。明确拒绝、结果不明、无任务 id、已归档、
 * 到限暂停与交付已完结（链接或收尾已确认）的记录不主动打开原会话、不再查原任
 * 务；成功后尚未发起文件、文件明确失败且链接从未发起与文件已确认仅缺收尾的记
 * 录继续补齐交付，失败、取消与过期等终局的记录在终态说明从未发起时补发一次说
 * 明。逐条是否需要自动恢复由 {@link proactivelyResumableOf} 统一裁决：启动扫
 * 描与执行面接入后的逐条补发共用同一条件，不按会话级粗粒度决定逐条动作。会话之间相
 * 互隔离：一个会话的 Agent 获取挂住或失败不阻塞其他可用会话；告警只含错误类
 * 名，不含错误消息原文、会话标识或载荷。依赖未挂载（会话 agent 面缺席、tools
 * 角色未随原会话挂载）不算任务丢失：本实例跳过该会话，记录保留，等待会话重
 * 新打开时的执行面接线恢复。
 * @module
 */
import type { ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { OperationRecord } from './operation-store.ts'
import { recoveryVerdictOf } from './recovery.ts'

/** 启动恢复核对与接线的原 Agent 面；`Agent` 满足本面。 */
export interface StartupResumeAgent {
  /** Agent 所属的会话 id；接线前必须等于原实际会话 id。 */
  readonly session: { readonly id: SessionId }
}

/** 启动恢复读取与取回的原会话面；`ImApi['sessions']` 满足本面。 */
export interface StartupResumeSessions {
  /** 按原会话 id 精确读取当前会话记录；原会话已退役时为 undefined。 */
  get(sessionId: string): ImSessionRecord | undefined
  /** 打开原会话的 Agent；原会话已换代、缺失或无法打开时拒绝。 */
  agent(sessionId: string): Promise<StartupResumeAgent>
}

/** 启动恢复消费的根服务面；`WeixinVideoOps` 满足本面。 */
export interface StartupResumeOps {
  /** 已读入持久化记录的账本；一次读取即一个恢复批次。 */
  readonly store: { all(): OperationRecord[] }
  /** 卸载中止信号；恢复动作在各 await 之后检查，不留跨越卸载的动作。 */
  readonly backgroundSignal: AbortSignal
  /** 等待 tools 角色的恢复接线面注册，或卸载中止先到为止。 */
  whenResumeFaceReady(): Promise<void>
  /** 为原会话接线启动恢复执行面；重复扫描与活跃执行面由实现拦截。 */
  resumeSession(sessionId: string, agent: StartupResumeAgent): void
}

/** 启动恢复驱动的宿主依赖。 */
export interface StartupResumeOptions {
  /** 已读入持久化记录的根服务面。 */
  readonly ops: StartupResumeOps
  /** 根级 IM 服务面；原会话经它精确读取与取回。 */
  readonly im: { readonly sessions: StartupResumeSessions }
  /** 专用 preset id；恢复裁决用它排除非本预设的会话。 */
  readonly agentPreset: string | undefined
  /** 可注入告警日志。 */
  readonly logger?: { warn(message: string): void }
}

/**
 * 发起一次无新消息的启动恢复：只读入账本快照并逐会话处理，不阻塞装配。同一
 * 账本只驱动这一次（依赖就绪后至多恢复一次），重复扫描与已有活跃执行面由
 * {@link StartupResumeOps.resumeSession} 拦截；卸载中止在各 await 之后检查，
 * 不留跨越卸载的恢复动作。
 * @param options - 根服务、IM 服务与专用 preset。
 * @returns nothing。
 */
export function kickStartupResume(options: StartupResumeOptions): void {
  void resumeUnattendedOf(options).catch((error: unknown) => {
    options.logger?.warn(`yootun-im-weixin-video: startup resume stopped unexpectedly (${error instanceof Error ? error.name : 'UnknownError'})`)
  })
}

/** 启动恢复的主体：逐条核对资格、按会话去重、取回原 Agent、两轮重新核对后接线。 */
async function resumeUnattendedOf(options: StartupResumeOptions): Promise<void> {
  const sessions = options.im.sessions
  // 会话 agent 面缺席（最小装配或会话面替身）时不恢复：动态依赖未就绪不当成
  // 任务不存在，也不宣告丢失。
  if (typeof sessions.agent !== 'function') return
  // 先逐条核对记录的可续资格（身份裁决与记录状态），再按会话去重：同一实际
  // 会话至多取一次 Agent，旧代次记录不遮挡同会话的可用任务。
  const candidates = new Map<string, OperationRecord>()
  for (const record of options.ops.store.all()) {
    if (candidates.has(record.sessionId)) continue
    if (!proactivelyResumableOf(record)) continue
    if (recoveryVerdictOf(record, sessions.get(record.sessionId), options.agentPreset) !== 'resumable') continue
    candidates.set(record.sessionId, record)
  }
  // 会话之间相互隔离：一个会话的 Agent 获取挂住或失败不阻塞其他可用会话，意
  // 外失败只告警错误类名，不重试。
  await Promise.all([...candidates].map(([sessionId, record]) => resumeOneSessionOf(options, sessionId, record)))
}

/**
 * 单个会话的恢复流程：取回原 Agent、两轮身份核对、等待动态工具就绪后接线。
 * 本函数内的失败只影响该会话：错误经告警收场（只含错误类名），不传播给其他
 * 会话，也不重试。
 * @param options - 根服务、IM 服务与专用 preset。
 * @param sessionId - 原托管会话 id。
 * @param record - 该会话的候选记录。
 * @returns nothing。
 */
async function resumeOneSessionOf(options: StartupResumeOptions, sessionId: string, record: OperationRecord): Promise<void> {
  const { logger, ops } = options
  try {
    let agent: StartupResumeAgent
    try {
      agent = await options.im.sessions.agent(sessionId)
    } catch (error: unknown) {
      // 原会话已换代、缺失或无法打开：本实例放弃该会话的自动恢复，记录保留供
      // 人工核对。告警只含错误类名，不含错误消息原文、会话标识或载荷。
      logger?.warn(`yootun-im-weixin-video: startup resume skipped a session; the original session is no longer openable (${error instanceof Error ? error.name : 'UnknownError'})`)
      return
    }
    if (ops.backgroundSignal.aborted) return
    // Agent 获取在途身份可能已变化，返回的 Agent 也必须仍是原会话本身。
    if (!resumeIdentityHoldsOf(options, sessionId, record, agent)) return
    // 动态依赖（preset 内 tools 角色）随原会话打开挂载；等它的恢复接线面注册，
    // 卸载中止先到时返回，由下一句中止检查收场。
    await ops.whenResumeFaceReady()
    if (ops.backgroundSignal.aborted) return
    // 等待就绪期间身份可能再次变化：接线前按最新会话记录与返回的 Agent 重核。
    if (!resumeIdentityHoldsOf(options, sessionId, record, agent)) return
    ops.resumeSession(sessionId, agent)
  } catch (error: unknown) {
    // 单会话隔离：恢复流程的意外失败不阻塞其他会话，告警只含错误类名。
    logger?.warn(`yootun-im-weixin-video: startup resume stopped for a session (${error instanceof Error ? error.name : 'UnknownError'})`)
  }
}

/**
 * 取回后的同一核对：最新记录仍须是原会话本身且身份裁决可续，返回 Agent 的会
 * 话 id 仍须等于原实际 id。任何一项不符都不接线，不沿借用记录或换代后的新绑
 * 定恢复。
 * @param options - 根服务、IM 服务与专用 preset。
 * @param sessionId - 原托管会话 id。
 * @param record - 该会话的候选记录。
 * @param agent - 经原会话 id 取回的 Agent。
 * @returns 核对全部成立时为 true。
 */
function resumeIdentityHoldsOf(options: StartupResumeOptions, sessionId: string, record: OperationRecord, agent: StartupResumeAgent): boolean {
  const latest = options.im.sessions.get(sessionId)
  return latest !== undefined
    && String(latest.sessionId) === sessionId
    && String(agent.session.id) === sessionId
    && recoveryVerdictOf(record, latest, options.agentPreset) === 'resumable'
}

/**
 * 一条记录是否需要自动恢复：仍待续查（已受理、未归档、未到限暂停），或终局后
 * 仍有从未发起的必要交付——成功终局的文件尚未发起、文件已确认仅缺收尾、文件
 * 明确失败或结果不明且链接从未发起，失败、取消与过期终局的终态说明从未发起。
 * 启动扫描与执行面接入后的逐条交付补发共用本条件：不因同会话存在其他可续记录
 * 而对本条已完结或已尝试未明的记录再查原任务、再投递。明确拒绝、结果不明、无
 * 任务 id、已归档与到限暂停的记录不打开；链接或收尾已确认即交付已完结；链接
 * 已尝试（在途、不明、部分或失败）的不再重复投递，文件发送在途的等待结算——
 * 这些都不再查原任务。分件从未发起的持久化形态是无分件行（`planned` 只在防御
 * 上视为未发起）。
 * @param record - 持久化记录。
 * @returns 该记录需要自动恢复时为 true。
 */
export function proactivelyResumableOf(record: OperationRecord): boolean {
  if (record.phase !== 'accepted' || record.archivedAt !== undefined) return false
  // 到限暂停不自动续查，仍允许用户单次查询；未到终局的受理任务按剩余预算续查。
  if (record.wait.status === 'paused') return false
  const terminal = record.wait.terminal
  if (terminal === undefined) return true
  // 结果不明不自动动作；失败、取消与过期在终态说明从未发起时补发一次说明。
  if (terminal.status !== 'succeeded') {
    if (terminal.status === 'unknown') return false
    const receipt = record.parts.find(part => part.kind === 'video_receipt')
    return receipt === undefined || receipt.state === 'planned'
  }
  if (record.parts.some(part => (part.kind === 'video_link' || part.kind === 'video_receipt') && part.state === 'confirmed')) return false
  const file = record.parts.find(part => part.kind === 'video_file')
  if (file === undefined || file.state === 'planned' || file.state === 'confirmed') return true
  // 文件明确失败或结果不明且链接从未发起时改发链接；链接已尝试（在途、不明、
  // 部分或失败）的不重复投递，文件发送在途的等待结算。
  if (file.state === 'failed' || file.state === 'uncertain' || file.state === 'partial') {
    const link = record.parts.find(part => part.kind === 'video_link')
    return link === undefined || link.state === 'planned'
  }
  return false
}
