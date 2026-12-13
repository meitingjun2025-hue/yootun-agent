/**
 * `@yootun/dsh-im-bots` 的机器人分组：把每个机器人的派生工作目录登记为一个
 * 工作区（客户端侧栏「工作区」下的一个分组），并把该目录下的托管会话挂进去。
 *
 * 归组规则来自官方工作区注册表：一个会话属于哪个分组，只看它的规范化工作
 * 目录是否等于某个已登记工作区的目录。本模块不改机器人的工作目录，也不改
 * 路由、准入、审批与输出。
 *
 * - 登记幂等：目录已登记时沿用现有工作区，不改标题、不移动位置；新登记的
 *   工作区追加到工作区列表末尾（官方默认插在最前，会挤到用户自己的项目）。
 * - 存量收编：会话快照里规范化工作目录等于分组目录的会话逐个入组，包括被
 *   `/new` 重置的旧代会话；单个会话入组失败只告警，其余会话继续。
 * - 托管会话入组：会话创建与恢复时按其工作目录找到分组并挂入；目录没有分
 *   组时零动作。
 *
 * 注册表、会话快照与告警回调由调用方注入，本模块不读 `ctx`。
 * @module
 */
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session/types'
import { realpathNormalize, type Workspace, type WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'

/** The workspace-registry face the group logic reads and writes. */
export type WorkspaceGroupRegistry = Pick<WorkspaceRegistry, 'resolveByPath' | 'create' | 'insertBefore'>

/** Report one group failure; the caller owns the log destination. */
export type WorkspaceGroupWarn = (message: string, error: unknown) => void

/** Canonical spellings of session working directories, shared by the groups of one registration pass. */
export type CanonicalPaths = Map<string, string | undefined>

/**
 * The title of one bot's sidebar group: the platform's display name, a middle
 * dot and the bot's label.
 * @param groupLabel - The platform's display name from the adapter catalog.
 * @param label - The bot's display label.
 * @returns the group title.
 */
export function workspaceGroupTitle(groupLabel: string, label: string): string {
  return `${groupLabel} · ${label}`
}

/**
 * Resolve one session working directory to its canonical spelling, reading
 * the memo first.
 * @param canonical - The memo one registration pass shares, keyed by the spelling read from a session header.
 * @param cwd - The working directory of a session header.
 * @returns the canonical path, or `undefined` when the spelling does not name an existing directory.
 */
async function canonicalOf(canonical: CanonicalPaths, cwd: string): Promise<string | undefined> {
  if (canonical.has(cwd)) return canonical.get(cwd)
  // 相对路径与不存在的目录都解析失败：这样的会话目录不属于任何分组。
  const resolved = await realpathNormalize(cwd).then((path) => path, () => undefined)
  canonical.set(cwd, resolved)
  return resolved
}

/**
 * Adopt into the group every stored session whose working directory is the
 * group's directory. A session the group already accounts is skipped; one
 * that fails to attach is reported and the remaining sessions still attach.
 * @param workspace - The group that owns the directory.
 * @param stored - The headers of every stored session.
 * @param canonical - The memo one registration pass shares.
 * @param warn - The caller's failure report.
 */
async function adoptStoredSessions(
  workspace: Workspace,
  stored: readonly SessionHeader[],
  canonical: CanonicalPaths,
  warn: WorkspaceGroupWarn,
): Promise<void> {
  const accounted = new Set(workspace.sessionIds)
  for (const header of stored) {
    if (header.cwd === undefined || accounted.has(header.id)) continue
    if (await canonicalOf(canonical, header.cwd) !== workspace.path) continue
    try {
      await workspace.attachSession(header.id)
    } catch (error: unknown) {
      warn(`attaching the stored session ${header.id} to the group ${workspace.path} failed`, error)
    }
  }
}

/**
 * Register one bot's sidebar group and adopt the stored sessions of its
 * directory into it. An already registered directory keeps its workspace,
 * title and position. Every failure of the registration rejects to the
 * caller.
 * @param input - The registry, the stored session headers, the bot directory, the group title, the memo and the warn callback.
 */
export async function ensureWorkspaceGroup(input: {
  registry: WorkspaceGroupRegistry
  stored: readonly SessionHeader[]
  directory: string
  title: string
  canonical: CanonicalPaths
  warn: WorkspaceGroupWarn
}): Promise<void> {
  const { registry, stored, directory, title, canonical, warn } = input
  let workspace = await registry.resolveByPath(directory)
  if (workspace === undefined) {
    workspace = await registry.create(directory, title)
    await registry.insertBefore(workspace.id)
  }
  await adoptStoredSessions(workspace, stored, canonical, warn)
}

/**
 * Attach one hosted session to the group that owns its working directory. A
 * session without a working directory, a directory without a registered
 * group, and a session the group already accounts are no-ops; a failing
 * lookup or attach is reported.
 * @param input - The registry, the session id, its working directory and the warn callback.
 */
export async function attachHostedSession(input: {
  registry: WorkspaceGroupRegistry
  sessionId: SessionId
  cwd: string | undefined
  warn: WorkspaceGroupWarn
}): Promise<void> {
  const { registry, sessionId, cwd, warn } = input
  if (cwd === undefined) return
  try {
    const workspace = await registry.resolveByPath(cwd)
    if (workspace === undefined || workspace.sessionIds.includes(sessionId)) return
    await workspace.attachSession(sessionId)
  } catch (error: unknown) {
    warn(`attaching the hosted session ${sessionId} at ${cwd} to its group failed`, error)
  }
}
