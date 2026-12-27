/** 解绑只处理路由明确归属的聊天代次，目录相同不构成会话归属证据。 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { ImSessionRecord, ImSessions } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { realpathNormalize, type WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { catalog } from './catalog.ts'
import {
  defaultWorkspaceDir, effectiveCwd, principalOf, safeDirName,
  type BotOwnership, type BotRecord, type CompositionDefaults, type RegistryFile,
} from './registry.ts'

/** 当前挂载的工作区和会话快照服务。 */
export interface BotGroups {
  registry: WorkspaceRegistry
  snapshots: Pick<SessionPersistence, 'list'>
}

function ownsConversation(session: ImSessionRecord, bot: string, principal: string): boolean {
  const { chat } = session
  return session.owner === 'yootun-im-router' && session.parent === undefined
    && chat !== undefined
    && chat.startsWith(`${bot}|`) && chat.length > bot.length + 1
    && session.key === `conversation:${chat}`
    && (session.meta?.ruleId === undefined || session.meta.ruleId === `bot:${principal}`)
}

/** 根据宿主的 IM 会话 ID 规则复核登记的代次。 */
function generationId(key: string, generation: number): string {
  return `im-${createHash('sha256').update(`${key}#${generation}`).digest('hex').slice(0, 32)}`
}

function exclusiveBot(platform: string, principal: string, peers: readonly BotRecord[]): string | undefined {
  const entry = catalog[platform]
  if (!entry || !principal || principal.includes('|')) return undefined
  const bot = entry.botId(principal)
  if (peers.some(peer => catalog[peer.platform]?.botId(principalOf(peer)) === bot)
    || (entry.envKey !== undefined && process.env[entry.envKey] === principal)) return undefined
  return bot
}

/** 记录本次绑定创建的分组或已核验的历史代次；解绑时只冻结这一批会话。
 * @param file - 同一次原子写入的机器人注册表。
 * @param record - 预期绑定身份。
 * @param evidence - 工作区创建回执、会话重置事件或解绑时的会话快照。
 */
export function recordOwnership(file: RegistryFile, record: BotRecord, evidence: {
  workspaceId?: string; sessions?: readonly ImSessionRecord[]; unbind?: boolean
}): void {
  const { id, platform } = record
  const principal = record.appId ?? record.botId
  if (!principal || !file.bots.some(row => row.id === id && row.platform === platform && principalOf(row) === principal)) return
  const bot = exclusiveBot(platform, principal, file.bots.filter(row => row.id !== id))
  if (!bot) return
  const entries = file.ownership ??= []
  let owner = entries.find(row => row.id === id)
  if (!owner) {
    owner = { id, platform, principal, pending: false, sessions: [] }
    entries.push(owner)
  }
  if (owner.pending || owner.platform !== platform || owner.principal !== principal) return
  if (evidence.workspaceId) owner.workspaceId = evidence.workspaceId
  for (const session of evidence.sessions ?? []) {
    if (!ownsConversation(session, bot, principal) || generationId(session.key, session.generation) !== session.sessionId) continue
    if (!owner.sessions.some(row => row.sessionId === session.sessionId)) {
      owner.sessions.push({ sessionId: session.sessionId, generation: session.generation })
    }
  }
  if (evidence.unbind) {
    owner.pending = true
    if (record.composition?.cwd !== undefined) delete owner.workspaceId
  }
}

/** 查找一次重置事件的唯一绑定。
 * @param session - 被替换的原代次。
 * @param records - 当前全部绑定。
 * @returns 完整归属匹配的记录。
 */
export function ownerOfReset(session: ImSessionRecord, records: readonly BotRecord[]): BotRecord | undefined {
  return records.find(record => {
    const principal = record.appId ?? record.botId
    const bot = principal && catalog[record.platform]?.botId(principal)
    return !!principal && !!bot && ownsConversation(session, bot, principal)
  })
}

/** 只推进解绑时冻结的代次；重试不会推进下一代。
 * @param sessions - IM 托管会话服务。
 * @param owner - 待完成的解绑记录。
 * @param peers - 当前其余绑定。
 * @returns 复核通过的会话 ID，身份冲突时不执行清理。
 */
export async function retireConversations(
  sessions: ImSessions, owner: BotOwnership, peers: readonly BotRecord[],
): Promise<Set<string> | undefined> {
  const bot = exclusiveBot(owner.platform, owner.principal, peers)
  if (!bot || !owner.pending) return undefined
  const retired = new Set<string>()
  for (const current of sessions.list({ owner: 'yootun-im-router' })) {
    if (!ownsConversation(current, bot, owner.principal)) continue
    if (generationId(current.key, current.generation) !== current.sessionId) continue
    for (const { sessionId, generation } of owner.sessions) {
      if (generation > current.generation || generationId(current.key, generation) !== sessionId) continue
      if (generation === current.generation) {
        if (sessions.get(current.key) !== current) throw new Error('IM conversation changed during unbinding')
        const replaced = await sessions.reset(current.key, 'yootun-im-bots:unbind', {
          expectedGeneration: generation, operationId: `unbind:${owner.id}:${sessionId}`,
        })
        if (replaced !== sessionId) throw new Error('IM conversation changed during unbinding')
      }
      retired.add(sessionId)
    }
  }
  return retired
}

/**
 * 仅归档可验证的托管会话，再移除独占的派生分组。保留自定义目录、共享分组与所有磁盘文件。
 * @param groups - 当前工作区服务与登记记录。
 * @param owner - 解绑时冻结的归属记录。
 * @param peers - 仍然存在的其他机器人。
 * @param defaults - 计算工作目录的部署设置。
 * @param retired - 已换代的聊天和可核验的历史代次。
 */
export async function archiveBotGroup(
  groups: BotGroups, owner: BotOwnership, peers: readonly BotRecord[], defaults: CompositionDefaults, retired: ReadonlySet<string>,
): Promise<void> {
  const { registry, snapshots } = groups
  const group = registry.list().find(workspace => workspace.id === owner.workspaceId)
  const stored = await snapshots.list()
  const candidates = new Set<SessionId>(stored.map(snapshot => snapshot.header.id))
  for (const sessionId of group?.sessionIds ?? []) candidates.add(sessionId)
  for (const sessionId of candidates) {
    // 会话凭证来自已核验的聊天代次，分组创建凭证只决定能否移除工作区。
    if (retired.has(sessionId)) await registry.archiveSession(sessionId)
  }
  if (!group) return
  const root = await realpathNormalize(defaults.cwd ?? defaultWorkspaceDir())
  const directory = registry.environments.mainDirectory(group.defaultEnvironmentId)
  if (directory !== join(root, owner.platform, safeDirName(owner.principal))) return
  for (const peer of peers) {
    const path = effectiveCwd(peer, defaults)
    if (path === directory) return
    try {
      if ((await registry.findByMainDirectory(path)).some(match => match.id === group.id)) return
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const matches = await registry.findByMainDirectory(directory)
  if (matches.length !== 1 || registry.environments.require(group.defaultEnvironmentId).resources.length !== 1) return
  const current = matches[0]
  const archived = new Set(registry.archivedSessionIds)
  if (current?.id !== group.id || current.sessionIds.some(sessionId => !archived.has(sessionId))) return
  await registry.delete(group.id)
}
