/**
 * 机器人侧栏分组测试（node --test）：分组标题、登记幂等与追加到列表末尾、
 * 存量会话收编（目录的另一种写法、已入组的会话、单个会话失败隔离）、托管会
 * 话入组；并挂官方真实工作区注册表验证启动登记、存量收编（含被 `/new` 重置
 * 的旧代会话）、新会话入组、自定义工作目录与禁用记录、单机器人失败隔离；注
 * 册表晚于插件就绪时登记与入组照常完成，注册表首次初始化按目录名自建的分组
 * 被接管改名；注册表缺席时零动作。运行：`pnpm --filter @yootun/dsh-im-bots test`。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Status } from '@deepseek-ai/cordis-plugin-im-core'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import {
  SESSION_FORMAT_VERSION, SessionId,
  type SessionHeader, type SessionId as HostedSessionId,
} from '@deepseek-ai/dsh-session/types'
import WorkspaceRegistry, {
  WorkspaceId, type EnvironmentId, type Workspace, type WorkspaceId as GroupId,
} from '@deepseek-ai/dsh-workspace'
import { archiveBotGroup } from '../src/unbind-workspace.ts'
import { imHomeDir, secretRefOf } from '../src/registry.ts'
import {
  attachHostedSession, ensureWorkspaceGroup, workspaceGroupTitle,
  type WorkspaceGroupRegistry, type WorkspaceGroupWarn,
} from '../src/workspace-group.ts'
import { boot, openLatest, waitFor } from './support/host.ts'

/** The principal → secret credential reference of the default test binding. */
const REF = String(secretRefOf('wecom', 'aibot_demo'))

/** The title of the default test binding's group: the catalog's WeCom name and the seeded label. */
const GROUP_TITLE = '企业微信 · Demo'

/** The derived working directory of a WeCom bot below an IM state directory. */
function botDirectory(home: string, principal = 'aibot_demo'): string {
  return join(home, 'workspace', 'wecom', principal)
}

/** The chat key of one bot chat, branded the way the IM host brands it. */
function chatOf(bot: string, chat: string): ImChatKey {
  return brandString<ImChatKey>(`${bot}|${chat}`)
}

/** One session header whose only relevant facts are its id and working directory. */
function header(id: string, cwd?: string): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 0,
    isSeeded: false,
    ...(cwd === undefined ? {} : { cwd }),
  }
}

/** A temporary root; the caller removes it in `finally`. */
async function tempRoot(): Promise<{ root: string; cleanup(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'im-sidebar-group-'))
  return { root, cleanup: async () => { await rm(root, { recursive: true, force: true }) } }
}

/** Create one directory below a root and return its canonical spelling. */
async function directoryUnder(root: string, ...segments: string[]): Promise<string> {
  const path = join(root, ...segments)
  await mkdir(path, { recursive: true })
  return await realpath(path)
}

/** An in-memory workspace standing in for a registered group. */
class FakeWorkspace implements Workspace {
  readonly id: GroupId
  readonly defaultEnvironmentId: EnvironmentId
  directory: string
  readonly createdAt = '1970-01-01T00:00:00.000Z'
  readonly updatedAt = '1970-01-01T00:00:00.000Z'
  /** Every title passed to `setTitle`, in call order. */
  readonly renamed: string[] = []
  title: string
  /** Every session attached through this stand-in, in call order. */
  readonly attached: HostedSessionId[] = []
  /** Session ids whose attach rejects. */
  readonly failing = new Set<string>()
  /** The error a rejected attach carries. */
  attachError: Error | undefined
  /** The accounted sessions, newest first like the real entity. */
  readonly members: HostedSessionId[]

  constructor(id: GroupId, path: string, title: string, members: readonly HostedSessionId[] = []) {
    this.id = id
    this.directory = path
    this.defaultEnvironmentId = brandString<EnvironmentId>(`env-${id}`)
    this.title = title
    this.members = [...members]
  }

  get sessionIds(): readonly HostedSessionId[] { return this.members }
  getSessionHeaders(): readonly SessionHeader[] { return [] }
  async setTitle(title: string): Promise<void> {
    this.renamed.push(title)
    this.title = title
  }
  async attachSession(sessionId: HostedSessionId): Promise<void> {
    if (this.failing.has(String(sessionId)) || this.attachError !== undefined) throw this.attachError ?? new Error('attach refused')
    this.attached.push(sessionId)
    this.members.unshift(sessionId)
  }
  async insertSessionBefore(): Promise<void> {}
  async detachSession(): Promise<void> {}
}

/** An in-memory registry standing in for the workspace registry; every call is recorded. */
class FakeRegistry implements WorkspaceGroupRegistry {
  readonly calls: string[] = []
  readonly workspaces: FakeWorkspace[] = []
  createError: Error | undefined
  resolveError: Error | undefined

  list(): Workspace[] { return [...this.workspaces] }

  readonly environments = {
    mainDirectory: (id: EnvironmentId): string => {
      const group = this.workspaces.find(item => item.defaultEnvironmentId === id)
      assert.ok(group)
      return group.directory
    },
  }

  resolveBySession(id: HostedSessionId): Workspace | undefined {
    return this.workspaces.find(item => item.sessionIds.includes(id))
  }

  async findByMainDirectory(path: string): Promise<readonly Workspace[]> {
    this.calls.push(`resolve ${path}`)
    if (this.resolveError !== undefined) throw this.resolveError
    return this.workspaces.filter(workspace => workspace.directory === path)
  }

  async create(path: string, title?: string): Promise<Workspace> {
    this.calls.push(`create ${path} ${title ?? ''}`)
    if (this.createError !== undefined) throw this.createError
    const workspace = new FakeWorkspace(WorkspaceId(`ws-${this.workspaces.length + 1}`), path, title ?? '')
    this.workspaces.push(workspace)
    return workspace
  }

  async insertBefore(id: GroupId, beforeId?: GroupId): Promise<readonly GroupId[]> {
    this.calls.push(`insert ${id} ${beforeId ?? ''}`)
    return this.workspaces.map(workspace => workspace.id)
  }
}

/** A warn callback that collects its reports. */
function collector(): { warn: WorkspaceGroupWarn; reports: [string, unknown][] } {
  const reports: [string, unknown][] = []
  return { reports, warn: (message, error) => { reports.push([message, error]) } }
}

test('workspaceGroupTitle joins the platform name and the bot label with a middle dot', () => {
  assert.equal(workspaceGroupTitle('飞书', 'kevin'), '飞书 · kevin')
})

test('an unregistered directory is registered under its title, appended, and the sessions of that directory are adopted', async () => {
  const { root, cleanup } = await tempRoot()
  try {
    const directory = await directoryUnder(root, 'lark', 'kevin')
    const other = await directoryUnder(root, 'other')
    // 同一目录的另一种写法：规范化后必须与分组目录相等。
    const alias = join(root, 'alias')
    // junction：Windows 上建目录连接不需要额外权限，其他平台上与目录符号链接等价。
    await symlink(directory, alias, 'junction')
    const stored = [
      header('s-direct', directory),
      header('s-alias', alias),
      header('s-elsewhere', other),
      header('s-no-cwd'),
      header('s-missing', join(root, 'missing')),
      header('s-relative', 'relative/path'),
    ]
    const registry = new FakeRegistry()
    const { warn, reports } = collector()
    await ensureWorkspaceGroup({ registry, stored, directory, title: '飞书 · kevin', canonical: new Map(), warn })
    assert.deepEqual(registry.calls, [`resolve ${directory}`, `create ${directory} 飞书 · kevin`, 'insert ws-1 '])
    assert.deepEqual(registry.workspaces[0]?.attached.map(String), ['s-direct', 's-alias'])
    assert.deepEqual(reports, [])
  } finally {
    await cleanup()
  }
})

test('an already registered directory keeps its title and position and skips the sessions it already accounts', async () => {
  const { root, cleanup } = await tempRoot()
  try {
    const directory = await directoryUnder(root, 'lark', 'kevin')
    const registry = new FakeRegistry()
    // 用户在工作区里改过的名字：登记不得覆盖。
    const existing = new FakeWorkspace(WorkspaceId('ws-existing'), directory, '我自己改的名字', [SessionId('s-accounted')])
    registry.workspaces.push(existing)
    const { warn, reports } = collector()
    await ensureWorkspaceGroup({
      registry, directory, title: '飞书 · kevin', canonical: new Map(), warn,
      stored: [header('s-accounted', directory), header('s-fresh', directory)],
    })
    assert.deepEqual(registry.calls, [`resolve ${directory}`])
    assert.equal(existing.title, '我自己改的名字')
    assert.deepEqual(existing.attached.map(String), ['s-fresh'])
    assert.deepEqual(reports, [])
  } finally {
    await cleanup()
  }
})

test("one stored session's attach failure is reported and the remaining sessions still attach", async () => {
  const { root, cleanup } = await tempRoot()
  try {
    const directory = await directoryUnder(root, 'weixin', 'a')
    const registry = new FakeRegistry()
    const existing = new FakeWorkspace(WorkspaceId('ws-existing'), directory, '微信 · a')
    existing.failing.add('s-second')
    registry.workspaces.push(existing)
    const { warn, reports } = collector()
    await ensureWorkspaceGroup({
      registry, directory, title: '微信 · a', canonical: new Map(), warn,
      stored: [header('s-first', directory), header('s-second', directory), header('s-third', directory)],
    })
    assert.deepEqual(existing.attached.map(String), ['s-first', 's-third'])
    assert.equal(reports.length, 1)
    assert.match(reports[0]?.[0] ?? '', /attaching the stored session s-second to the group .+ failed/u)
  } finally {
    await cleanup()
  }
})

test('a group the official registry created under the directory name takes the bot title and moves to the end', async () => {
  const { root, cleanup } = await tempRoot()
  try {
    const directory = await directoryUnder(root, 'lark', 'cli_ab86a746f978dc14')
    const registry = new FakeRegistry()
    // 官方注册表首次初始化时按目录名自建的工作区。
    const bootstrapped = new FakeWorkspace(WorkspaceId('ws-bootstrapped'), directory, 'cli_ab86a746f978dc14')
    registry.workspaces.push(bootstrapped)
    const { warn, reports } = collector()
    await ensureWorkspaceGroup({
      registry, directory, title: '飞书 · kevin', canonical: new Map(), warn,
      stored: [header('s-1', directory)],
    })
    assert.deepEqual(registry.calls, [`resolve ${directory}`, 'insert ws-bootstrapped '])
    assert.equal(bootstrapped.title, '飞书 · kevin')
    assert.deepEqual(bootstrapped.renamed, ['飞书 · kevin'])
    assert.deepEqual(bootstrapped.attached.map(String), ['s-1'])
    assert.deepEqual(reports, [])
  } finally {
    await cleanup()
  }
})

test('a failing registration rejects to the caller', async () => {
  const { root, cleanup } = await tempRoot()
  try {
    const directory = await directoryUnder(root, 'weixin', 'a')
    const registry = new FakeRegistry()
    registry.createError = new Error('disk full')
    const { warn, reports } = collector()
    await assert.rejects(
      ensureWorkspaceGroup({ registry, directory, title: '微信 · a', canonical: new Map(), warn, stored: [header('s-1', directory)] }),
      /disk full/u,
    )
    assert.deepEqual(reports, [])
  } finally {
    await cleanup()
  }
})

test('attachHostedSession attaches a hosted session once, however often it is asked', async () => {
  const { root, cleanup } = await tempRoot()
  try {
    const directory = await directoryUnder(root, 'weixin', 'a')
    const registry = new FakeRegistry()
    const existing = new FakeWorkspace(WorkspaceId('ws-existing'), directory, '微信 · a')
    registry.workspaces.push(existing)
    const { warn, reports } = collector()
    await attachHostedSession({ registry, sessionId: SessionId('h-1'), cwd: directory, warn })
    await attachHostedSession({ registry, sessionId: SessionId('h-1'), cwd: directory, warn })
    assert.deepEqual(registry.calls, [`resolve ${directory}`, `resolve ${directory}`])
    assert.deepEqual(existing.attached.map(String), ['h-1'])
    assert.deepEqual(reports, [])
  } finally {
    await cleanup()
  }
})

test('attachHostedSession is a no-op without a working directory or without a group', async () => {
  const registry = new FakeRegistry()
  const { warn, reports } = collector()
  await attachHostedSession({ registry, sessionId: SessionId('h-1'), cwd: undefined, warn })
  // 目录没有登记过分组：零动作，不告警。
  await attachHostedSession({ registry, sessionId: SessionId('h-2'), cwd: '/nowhere', warn })
  assert.deepEqual(registry.calls, ['resolve /nowhere'])
  assert.deepEqual(reports, [])
})

test('attachHostedSession reports a failing attach and a failing lookup', async () => {
  const { root, cleanup } = await tempRoot()
  try {
    const directory = await directoryUnder(root, 'weixin', 'a')
    const registry = new FakeRegistry()
    const existing = new FakeWorkspace(WorkspaceId('ws-existing'), directory, '微信 · a')
    existing.attachError = new Error('attach refused')
    registry.workspaces.push(existing)
    const { warn, reports } = collector()
    await attachHostedSession({ registry, sessionId: SessionId('h-1'), cwd: directory, warn })
    registry.resolveError = new Error('ENOENT')
    await attachHostedSession({ registry, sessionId: SessionId('h-2'), cwd: directory, warn })
    assert.equal(reports.length, 2)
    assert.match(reports[0]?.[0] ?? '', /attaching the hosted session h-1 at .+ to its group failed/u)
    const attachFailure = reports[0]?.[1]
    assert.ok(attachFailure instanceof Error)
    assert.match(attachFailure.message, /attach refused/u)
    const lookupFailure = reports[1]?.[1]
    assert.ok(lookupFailure instanceof Error)
    assert.match(lookupFailure.message, /ENOENT/u)
  } finally {
    await cleanup()
  }
})

test('boot registers the derived directory as a group appended after the existing workspaces', async () => {
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
    workspaceRegistry: true,
    async beforeRegistry(ctx) {
      await ctx.workspaceRegistry.create(tmpdir(), 'Existing')
    },
  })
  try {
    const registry = harness.ctx.workspaceRegistry
    // 登记的完成信号是最终顺序：官方 create 先前插，登记随后 insertBefore 移到末尾；
    // 只等「分组出现」会读到前插态。
    const titles = await waitFor(() => {
      const list = registry.list().map(workspace => workspace.title)
      return list.at(-1) === GROUP_TITLE && list.includes('Existing') ? list : false
    })
    assert.deepEqual(titles, ['Existing', GROUP_TITLE])
    const group = registry.list().find(workspace => workspace.title === GROUP_TITLE)
    assert.ok(group !== undefined)
    assert.equal(harness.ctx.workspaceRegistry.environments.mainDirectory(group.defaultEnvironmentId), await realpath(botDirectory(harness.home)))
    assert.deepEqual([...group.sessionIds], [])
  } finally {
    await harness.close()
  }
})

test('boot adopts the stored hosted sessions of the directory, the generation reset by /new included', async () => {
  let older: HostedSessionId | undefined
  let other: HostedSessionId | undefined
  let firstTurnEnded = false
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
    workspaceRegistry: true,
    async beforeRegistry(ctx) {
      // 插件加载前产生的托管会话：分组尚未登记，等同于上一次运行留下的存量。
      const directory = botDirectory(imHomeDir())
      await mkdir(directory, { recursive: true })
      const composition = { agentPreset: 'standard', provider: 'mock', model: 'mock', cwd: directory }
      const chat = chatOf('wecom:aibot_demo', 'chat-1')
      const reset = await ctx.im.sessions.ensure({ key: 'conv:reset', owner: 'yootun-im-router', composition, chat })
      older = (await ctx.im.sessions.agent(reset.key)).id
      // 跑完一轮对话旧会话才落盘：从未对话的空白会话在释放后不留在存储里。
      ctx.on('im/activity', (_activity, change) => { if (change === 'end') firstTurnEnded = true })
      await ctx.im.sessions.deliver(older, {
        id: 'turn-1',
        mode: 'followup',
        content: [{ type: 'text', text: '你好' }],
      })
      await waitFor(() => firstTurnEnded)
      await ctx.im.sessions.reset(reset.key, '/new')
      const second = await ctx.im.sessions.ensure({ key: 'conv:other', owner: 'yootun-im-router', composition, chat })
      other = (await ctx.im.sessions.agent(second.key)).id
      await ctx.sessionPersistence.flush()
    },
  })
  try {
    const group = await waitFor(() => harness.ctx.workspaceRegistry.list().find(workspace => workspace.title === GROUP_TITLE))
    await waitFor(() => older !== undefined && other !== undefined
      && group.sessionIds.includes(older) && group.sessionIds.includes(other))
    assert.notEqual(older, other)
    assert.ok(older && other)
    const registry = harness.ctx.workspaceRegistry
    await archiveBotGroup({ registry, snapshots: harness.ctx.sessionPersistence }, {
      id: 'bot', platform: 'wecom', principal: 'aibot_demo', pending: true, sessions: [],
    }, [], { agentPreset: 'standard', provider: 'mock', model: 'mock', denyTools: [] }, new Set([older]))
    assert.ok(registry.archivedSessionIds.includes(older))
    assert.ok(!registry.archivedSessionIds.includes(other))
    assert.ok(registry.get(group.id))
  } finally {
    await harness.close()
  }
})

test('a hosted session created after boot joins its group without a restart', async () => {
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
    workspaceRegistry: true,
  })
  try {
    const group = await waitFor(() => harness.ctx.workspaceRegistry.list().find(workspace => workspace.title === GROUP_TITLE))
    assert.deepEqual([...group.sessionIds], [])
    const record = await harness.ctx.im.sessions.ensure({
      key: 'conv:after-boot',
      owner: 'yootun-im-router',
      composition: { agentPreset: 'standard', provider: 'mock', model: 'mock', cwd: botDirectory(harness.home) },
      chat: chatOf('wecom:aibot_demo', 'chat-2'),
    })
    const agent = await harness.ctx.im.sessions.agent(record.key)
    await waitFor(() => group.sessionIds.includes(agent.id))
    assert.deepEqual([...group.sessionIds], [agent.id])
  } finally {
    await harness.close()
  }
})

test('a record with a custom working directory gets no group; a disabled record still gets one', async () => {
  const custom = await tempRoot()
  try {
    const harness = await boot({
      records: [
        { id: 'bot-custom', botId: 'aibot_custom', label: 'Custom', enabled: false, composition: { cwd: custom.root } },
        { id: 'bot-off', botId: 'aibot_off', label: 'Off', enabled: false },
      ],
      workspaceRegistry: true,
    })
    try {
      const group = await waitFor(() => harness.ctx.workspaceRegistry.list().find(workspace => workspace.title === '企业微信 · Off'))
      assert.deepEqual(harness.ctx.workspaceRegistry.list().map(workspace => workspace.title), ['企业微信 · Off'])
      assert.equal(harness.ctx.workspaceRegistry.environments.mainDirectory(group.defaultEnvironmentId), await realpath(botDirectory(harness.home, 'aibot_off')))
    } finally {
      await harness.close()
    }
  } finally {
    await custom.cleanup()
  }
})

test("one bot's group failure is reported and leaves the other bots' groups untouched", async () => {
  const harness = await boot({
    records: [
      { id: 'bot-file', botId: 'aibot_file', label: 'File', enabled: false },
      { id: 'bot-ok', botId: 'aibot_ok', label: 'Ok', enabled: false },
    ],
    workspaceRegistry: true,
    async beforeRegistry() {
      // 机器人目录的位置上是一个文件：这个机器人的分组登记必然失败。
      const directory = botDirectory(imHomeDir(), 'aibot_file')
      await mkdir(dirname(directory), { recursive: true })
      await writeFile(directory, 'not a directory')
    },
  })
  try {
    await waitFor(() => harness.ctx.workspaceRegistry.list().some(workspace => workspace.title === '企业微信 · Ok'))
    assert.deepEqual(harness.ctx.workspaceRegistry.list().map(workspace => workspace.title), ['企业微信 · Ok'])
    // 告警按「格式串 + 参数」分开记录：格式串点名登记失败，参数点名机器人。
    await waitFor(() => harness.warns.some(args => args.includes('bot-file')
      && args.some(arg => typeof arg === 'string' && arg.includes('registering the sidebar group of bot'))))
  } finally {
    await harness.close()
  }
})

test('without the workspace registry the bots still mount and no group warning is raised', async () => {
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
  })
  try {
    assert.equal(harness.ctx.get('workspaceRegistry'), undefined)
    const bot = await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'))
    openLatest(harness)
    await waitFor(() => bot.status === Status.ONLINE)
    assert.equal(harness.warns.some(args => args.some(arg => typeof arg === 'string' && arg.includes('sidebar group'))), false)
  } finally {
    await harness.close()
  }
})

test('a workspace registry that becomes active after the plugin still registers every group and the sessions created meanwhile', async () => {
  let early: HostedSessionId | undefined
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
  })
  try {
    const composition = { agentPreset: 'standard', provider: 'mock', model: 'mock', cwd: botDirectory(harness.home) }
    const bind = (chat: string) => chatOf('wecom:aibot_demo', chat)
    // 分组面尚未建立：此刻创建的托管会话先记下入组请求。
    const first = await harness.ctx.im.sessions.ensure({ key: 'conv:before-registry', owner: 'yootun-im-router', composition, chat: bind('chat-1') })
    early = (await harness.ctx.im.sessions.agent(first.key)).id
    assert.equal(harness.ctx.get('workspaceRegistry'), undefined)
    await harness.ctx.plugin(WorkspaceRegistry)
    const group = await waitFor(() => harness.ctx.workspaceRegistry.list().find(workspace => workspace.title === GROUP_TITLE))
    await waitFor(() => early !== undefined && group.sessionIds.includes(early))
    // 服务就绪之后创建的会话直接入组。
    const second = await harness.ctx.im.sessions.ensure({ key: 'conv:after-registry', owner: 'yootun-im-router', composition, chat: bind('chat-2') })
    const agent = await harness.ctx.im.sessions.agent(second.key)
    await waitFor(() => group.sessionIds.includes(agent.id))
    assert.deepEqual([...group.sessionIds].map(String).sort(), [String(early), String(agent.id)].sort())
  } finally {
    await harness.close()
  }
})

test('a group the official registry bootstrapped under the directory name is retitled and keeps its sessions', async () => {
  let storedId: HostedSessionId | undefined
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
    async beforeRegistry(ctx) {
      // 注册表首次初始化时按历史会话的工作目录自行建组，标题是目录名。
      await mkdir(botDirectory(imHomeDir()), { recursive: true })
      const directory = await realpath(botDirectory(imHomeDir()))
      const composition = { agentPreset: 'standard', provider: 'mock', model: 'mock', cwd: directory }
      const chat = chatOf('wecom:aibot_demo', 'chat-1')
      const record = await ctx.im.sessions.ensure({ key: 'conv:stored', owner: 'yootun-im-router', composition, chat })
      const agent = await ctx.im.sessions.agent(record.key)
      storedId = agent.id
      let ended = false
      ctx.on('im/activity', (_activity, change) => { if (change === 'end') ended = true })
      await ctx.im.sessions.deliver(agent.id, { id: 'turn-1', mode: 'followup', content: [{ type: 'text', text: '你好' }] })
      await waitFor(() => ended)
      await ctx.sessionPersistence.flush()
      await ctx.plugin(WorkspaceRegistry)
      // 前提：官方自建的分组以目录名出现在注册表里。
      assert.equal((await ctx.workspaceRegistry.resolveByPath(directory))?.title, 'aibot_demo')
    },
  })
  try {
    const registry = harness.ctx.workspaceRegistry
    await waitFor(() => registry.list().some(workspace => workspace.title === GROUP_TITLE))
    assert.equal(registry.list().some(workspace => workspace.title === 'aibot_demo'), false)
    const group = registry.list().find(workspace => workspace.title === GROUP_TITLE)
    await waitFor(() => storedId !== undefined && group?.sessionIds.includes(storedId) === true)
    assert.deepEqual([...(group?.sessionIds ?? [])].map(String), [String(storedId)])
  } finally {
    await harness.close()
  }
})

test('同目录多个默认环境或绑定标识不一致时，不接管分组或收编会话', async () => {
  const registry = new FakeRegistry()
  const directory = await realpath(tmpdir())
  const first = new FakeWorkspace(WorkspaceId('one'), directory, 'shared')
  const second = new FakeWorkspace(WorkspaceId('two'), directory, 'shared')
  registry.workspaces.push(first, second)
  const { warn } = collector()
  for (const workspaceId of [undefined, 'two']) {
    await ensureWorkspaceGroup({ registry, directory, workspaceId, stored: [], canonical: new Map(), title: '机器人', warn })
    await attachHostedSession({ registry, workspaceId, sessionId: SessionId('new'), cwd: directory, warn })
    assert.deepEqual(first.renamed, [])
    assert.deepEqual(first.attached, [])
    assert.deepEqual(second.attached, [])
    registry.workspaces.pop()
  }
})

test('已有归属的会话不随同名目录迁入机器人分组', async () => {
  const registry = new FakeRegistry()
  const id = SessionId('personal')
  const personal = new FakeWorkspace(WorkspaceId('one'), '/other', '个人', [id])
  const directory = await realpath(tmpdir())
  const bot = new FakeWorkspace(WorkspaceId('two'), directory, '机器人')
  registry.workspaces.push(personal, bot)
  const { warn } = collector()
  await ensureWorkspaceGroup({ registry, directory, stored: [header('personal', directory)], canonical: new Map(), title: '机器人', warn })
  await attachHostedSession({ registry, sessionId: id, cwd: directory, warn })
  assert.deepEqual(bot.attached, [])
})

test('解绑保留同主目录或含额外资源的分组，只移除已登记且独占的空分组', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo', enabled: false }], workspaceRegistry: true })
  try {
    const registry = harness.ctx.workspaceRegistry
    const group = await waitFor(() => registry.list().find(item => item.title === GROUP_TITLE))
    const directory = await realpath(botDirectory(harness.home))
    const other = await directoryUnder(harness.home, 'other')
    const peer = await registry.create(other, '个人')
    const owner = { id: 'bot', platform: 'wecom', principal: 'aibot_demo', pending: true, workspaceId: group.id, sessions: [] }
    const archive = () => archiveBotGroup({ registry, snapshots: harness.ctx.sessionPersistence }, owner, [], {
      agentPreset: 'standard', provider: 'mock', model: 'mock', denyTools: [],
    }, new Set())
    await registry.environments.setResources(peer.defaultEnvironmentId, [{ kind: 'dir', path: directory }])
    await archive()
    assert.ok(registry.get(group.id))
    await registry.environments.setResources(peer.defaultEnvironmentId, [{ kind: 'dir', path: other }])
    await registry.environments.setResources(group.defaultEnvironmentId, [{ kind: 'dir', path: directory }, { kind: 'dir', path: other }])
    await archive()
    assert.ok(registry.get(group.id))
    await registry.environments.setResources(group.defaultEnvironmentId, [{ kind: 'dir', path: directory }])
    await archive()
    assert.equal(registry.get(group.id), undefined)
    assert.ok(registry.get(peer.id))
    assert.equal(await realpath(directory), directory)
  } finally {
    await harness.close()
  }
})

test('登记移位期间主目录改变或变得不唯一，不改名、不收编原目录或个人目录的会话', async () => {
  const { root, cleanup } = await tempRoot()
  try {
    const directory = await directoryUnder(root, 'bot')
    const personal = await directoryUnder(root, 'personal')
    for (const moved of [true, false]) {
      const registry = new FakeRegistry()
      const group = new FakeWorkspace(WorkspaceId('one'), directory, 'bot')
      registry.workspaces.push(group)
      registry.insertBefore = async () => {
        if (moved) group.directory = personal
        else registry.workspaces.push(new FakeWorkspace(WorkspaceId('two'), directory, '个人'))
        return registry.workspaces.map(item => item.id)
      }
      await ensureWorkspaceGroup({ registry, directory, title: '机器人', canonical: new Map(), warn: collector().warn,
        stored: [header('personal', personal), header('bot', directory)] })
      assert.deepEqual(group.renamed, [])
      assert.deepEqual(group.attached, [])
    }
  } finally {
    await cleanup()
  }
})
