/**
 * `@yootun/dsh-im-bots` 的机器人分组：把每个机器人的派生工作目录登记为一个
 * 工作区（客户端侧栏「工作区」下的一个分组），并把该目录下的托管会话挂进去。
 *
 * 仅在默认环境的主目录唯一匹配时归组，不改变会话已有的工作区归属。
 * 本模块不改机器人的工作目录，也不改路由、准入、审批与输出。
 *
 * - 登记幂等：目录已登记时沿用现有工作区，不改标题、不移动位置；新登记的
 *   工作区追加到工作区列表末尾（官方默认插在最前，会挤到用户自己的项目）。
 *   例外：官方注册表首次初始化时按会话目录自行建组，标题是目录名、位置按会
 *  话时间——这样的分组接管为本机器人的标题并移到末尾；用户改过名的保持原样。
 * - 存量收编：会话快照里规范化工作目录等于分组目录的会话逐个入组，包括被
 *   `/new` 重置的旧代会话；单个会话入组失败只告警，其余会话继续。
 * - 托管会话入组：会话创建与恢复时按其工作目录找到分组并挂入；目录没有分
 *   组时零动作。
 *
 * 注册表、会话快照与告警回调由调用方注入，本模块不读 `ctx`。
 * @module
 */
import { randomUUID } from 'node:crypto'
import { basename, parse } from 'node:path'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session/types'
import { realpathNormalize, type Workspace, type WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'

/** The workspace-registry face the group logic reads and writes. */
export type WorkspaceGroupRegistry = Pick<WorkspaceRegistry, 'findByMainDirectory' | 'list' | 'resolveBySession' | 'create' | 'insertBefore'> & {
  environments: Pick<WorkspaceRegistry['environments'], 'mainDirectory'>
}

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
 * @returns the canonical path, or `undefined` when the spelling does not resolve.
 */
async function canonicalOf(canonical: CanonicalPaths, cwd: string): Promise<string | undefined> {
  if (canonical.has(cwd)) return canonical.get(cwd)
  // 相对路径与不存在的目录都解析失败：这样的会话目录不属于任何分组。
  const resolved = await realpathNormalize(cwd).then((path) => path, () => undefined)
  canonical.set(cwd, resolved)
  return resolved
}

/** 异步操作后重新按最初的规范目录核对，不能把移动后的新目录当作机器人目录。 */
function stillExclusive(registry: WorkspaceGroupRegistry, workspace: Workspace, directory: string): boolean {
  const current = registry.list().filter(group => registry.environments.mainDirectory(group.defaultEnvironmentId) === directory)
  return current.length === 1 && current[0]?.id === workspace.id
}

/**
 * Adopt into the group every stored session whose working directory is the
 * group's directory. A session the group already accounts is skipped; one
 * that fails to attach is reported and the remaining sessions still attach.
 * @param registry - 工作区与默认环境的注册表。
 * @param workspace - The group that owns the directory.
 * @param directory - 登记时确认的机器人规范目录。
 * @param stored - The headers of every stored session.
 * @param canonical - The memo one registration pass shares.
 * @param warn - The caller's failure report.
 */
async function adoptStoredSessions(
  registry: WorkspaceGroupRegistry,
  workspace: Workspace,
  directory: string,
  stored: readonly SessionHeader[],
  canonical: CanonicalPaths,
  warn: WorkspaceGroupWarn,
): Promise<void> {
  for (const header of stored) {
    if (header.cwd === undefined || registry.resolveBySession(header.id) !== undefined) continue
    if (await canonicalOf(canonical, header.cwd) !== directory) continue
    if (!stillExclusive(registry, workspace, directory)) return
    try {
      await workspace.attachSession(header.id)
    } catch (error: unknown) {
      warn(`attaching the stored session ${header.id} to the group ${directory} failed`, error)
    }
  }
}

/**
 * The title the official registry gives a workspace it creates on its own:
 * the directory's final segment under the host platform's path rules.
 * @param path - A canonical workspace path.
 * @returns the default title of that path.
 */
function defaultTitleOf(path: string): string {
  return basename(path) || parse(path).root
}

/**
 * Register one bot's sidebar group and adopt the stored sessions of its
 * directory into it. An already registered directory keeps its workspace,
 * title and position unless it still carries the official default title, in
 * which case it takes this bot's title and moves to the end of the list. A
 * failing registration, rename or move rejects to the caller; a failing
 * session adoption is reported.
 * @param input - The registry, the stored session headers, the bot directory, the group title, the memo and the warn callback.
 */
export async function ensureWorkspaceGroup(input: {
  registry: WorkspaceGroupRegistry
  stored: readonly SessionHeader[]
  directory: string
  title: string
  canonical: CanonicalPaths
  warn: WorkspaceGroupWarn
  workspaceId?: string | undefined
  onCreated?: (workspace: Workspace) => Promise<void>
}): Promise<void> {
  const { registry, stored, title, canonical, warn } = input
  const directory = await realpathNormalize(input.directory)
  const matches = await registry.findByMainDirectory(directory)
  if (matches.length > 1) return
  const existing = matches[0]
  if (input.workspaceId !== undefined && existing?.id !== input.workspaceId) return
  const marker = input.onCreated ? `${title} · ${randomUUID()}` : title
  const group = existing ?? await registry.create(directory, marker)
  if (!stillExclusive(registry, group, directory)) return
  if (!existing && group.title === marker) {
    if (input.onCreated) {
      await group.setTitle(title)
      if (!stillExclusive(registry, group, directory)) return
      await input.onCreated(group)
      if (!stillExclusive(registry, group, directory)) return
    }
    await registry.insertBefore(group.id)
  } else if (existing && existing.title === defaultTitleOf(directory)) {
    await registry.insertBefore(existing.id)
    if (!stillExclusive(registry, existing, directory) || existing.title !== defaultTitleOf(directory)) return
    await existing.setTitle(title)
  }
  await adoptStoredSessions(registry, group, directory, stored, canonical, warn)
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
  workspaceId?: string | undefined
  cwd: string | undefined
  warn: WorkspaceGroupWarn
}): Promise<void> {
  const { registry, sessionId, cwd, warn } = input
  if (cwd === undefined) return
  try {
    const matches = await registry.findByMainDirectory(cwd)
    const workspace = matches[0]
    if (!workspace || matches.length !== 1 || registry.resolveBySession(sessionId) !== undefined) return
    if (input.workspaceId !== undefined && workspace.id !== input.workspaceId) return
    await workspace.attachSession(sessionId)
  } catch (error: unknown) {
    warn(`attaching the hosted session ${sessionId} at ${cwd} to its group failed`, error)
  }
}
