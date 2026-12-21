/**
 * 机器人注册表与状态文件的持久层（设计规格 7.3）：`$DSH_HOME/yootun/im/` 下的
 * `bots.json`（只存 `secretRef`，永不存 secret）与 `state.json`（displaced /
 * fatal 告警的落盘），原子写与读改写串行都经 `dsh-workbench-host-kit`。目录解析
 * 走 `@deepseek-ai/dsh-home-paths`（`DSH_HOME` 优先），测试可注入 env。
 * @module
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { credentialRef, isCredentialRefName, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { atomicWriteJson, runInRootQueue } from '@yootun/dsh-workbench-host-kit'
import type { ImBotCompositionOverrides, ImBotState } from '@yootun/dsh-im-kit'
import type { RouterComposition } from '@yootun/dsh-im-router'

/** 注册表文件结构版本。 */
export const REGISTRY_VERSION = 1

/** 状态文件结构版本。 */
export const STATE_VERSION = 1

/** Composition of the hosted session one bot's messages are routed into. */
export type BotComposition = RouterComposition

/** One registered bot. The secret never appears here — only its credential reference. */
export interface BotRecord {
  /** Stable registry id. */
  id: string
  /** Platform id of the adapter catalog. */
  platform: string
  /** Platform principal of the binding, keyed per the catalog entry's `fields` (the non-secret one). */
  appId?: string | undefined
  botId?: string | undefined
  /** Credential reference the secret is stored under. */
  secretRef: CredentialRef
  /** User-facing display label. */
  label: string
  /** Disabled bots unmount and contribute no routing rule. */
  enabled: boolean
  /** ISO 8601 creation time. */
  createdAt: string
  /** Hosted-session composition overrides; the reader fills deployable defaults for absent fields. */
  composition?: Partial<BotComposition> | undefined
  /** The endpoint the platform returned at binding time (https URL); only some platforms have one. */
  endpoint?: string | undefined
  /** The binding user's platform id (admission use); only some platforms have one. */
  ownerId?: string | undefined
}

/** 仅记录本次绑定创建的工作区和确认归属的会话代次。 */
export interface BotOwnership {
  id: string
  platform: string
  principal: string
  workspaceId?: string
  sessions: { sessionId: string; generation: number }[]
  pending: boolean
}

function parseOwnership(value: unknown): BotOwnership {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !value.id
    || !('platform' in value) || typeof value.platform !== 'string' || !value.platform
    || !('principal' in value) || typeof value.principal !== 'string' || !value.principal || value.principal.includes('|')
    || !('pending' in value) || typeof value.pending !== 'boolean'
    || !('sessions' in value) || !Array.isArray(value.sessions)
    || ('workspaceId' in value && (typeof value.workspaceId !== 'string' || !value.workspaceId))) {
    throw new Error('yootun-im-bots: invalid bot ownership in bots.json')
  }
  const sessions = value.sessions.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || !('sessionId' in entry) || typeof entry.sessionId !== 'string'
      || !/^im-[a-f0-9]{32}$/.test(entry.sessionId) || !('generation' in entry) || typeof entry.generation !== 'number'
      || !Number.isSafeInteger(entry.generation) || entry.generation < 0) {
      throw new Error('yootun-im-bots: invalid conversation generation in bots.json')
    }
    return { sessionId: entry.sessionId, generation: entry.generation }
  })
  return {
    id: value.id, platform: value.platform, principal: value.principal, pending: value.pending, sessions,
    ...('workspaceId' in value && typeof value.workspaceId === 'string' ? { workspaceId: value.workspaceId } : {}),
  }
}

/** The `bots.json` document. */
export interface RegistryFile {
  schemaVersion: typeof REGISTRY_VERSION
  bots: BotRecord[]
  ownership?: BotOwnership[]
}

/** Latched alarm state of one bot (`state.json` 只落 displaced 与 fatal）。 */
export interface LatchedState {
  state: Extract<ImBotState, 'displaced' | 'fatal'>
  reason?: string | undefined
  lastErrorAt?: string | undefined
}

/** The `state.json` document. */
export interface StateFile {
  schemaVersion: typeof STATE_VERSION
  bots: Record<string, LatchedState>
}

/** Empty registry (the file has not been written yet). */
export function emptyRegistry(): RegistryFile {
  return { schemaVersion: REGISTRY_VERSION, bots: [] }
}

/** Empty state document. */
export function emptyState(): StateFile {
  return { schemaVersion: STATE_VERSION, bots: {} }
}

/**
 * Resolve the IM state directory: `$DSH_HOME` (or its env override) + `yootun/im`.
 * @param env - environment mapping (test injection); defaults to `process.env`.
 * @returns the absolute directory.
 */
export function imHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(undefined, env), 'yootun', 'im')
}

/**
 * The registry file path under one IM state directory.
 * @param dir - the directory {@link imHomeDir} resolved.
 * @returns the absolute `bots.json` path.
 */
export function registryPath(dir: string): string {
  return join(dir, 'bots.json')
}

/**
 * The state file path under one IM state directory.
 * @param dir - the directory {@link imHomeDir} resolved.
 * @returns the absolute `state.json` path.
 */
export function statePath(dir: string): string {
  return join(dir, 'state.json')
}

/**
 * The credential reference one bot's secret is stored under: the platform and a
 * short digest of the platform principal name the reference (never the secret
 * itself, and the digest is stable across reloads).
 * @param platform - platform id of the adapter catalog.
 * @param principal - the platform principal (`appId` / `botId`).
 * @returns the credential reference.
 */
export function secretRefOf(platform: string, principal: string): CredentialRef {
  const digest = createHash('sha256').update(principal).digest('hex').slice(0, 12)
  return credentialRef(`YOOTUN_IM_SECRET_${platform.toUpperCase()}_${digest}`)
}

/**
 * The platform principal of one record, preference order matching the catalog
 * fields (`appId` before `botId`); the record id stands in for a record whose
 * principal is absent so rule ids stay non-empty.
 * @param record - the registry record.
 * @returns the principal value.
 */
export function principalOf(record: Pick<BotRecord, 'id' | 'appId' | 'botId'>): string {
  return record.appId ?? record.botId ?? record.id
}

/**
 * Merge two inherited-tool restrictions: allow lists intersect, deny lists join,
 * and absent inputs are preserved. This is the pure policy merge used by a
 * rule provider; it never mutates a persisted composition.
 * @param base - the restriction already carried by the composition.
 * @param extra - the restriction added by an optional policy service.
 * @returns the merged restriction, or undefined when neither side restricts.
 */
export function mergeRestriction(
  base: RouterComposition['restrict'] | undefined,
  extra: RouterComposition['restrict'] | undefined,
): RouterComposition['restrict'] {
  if (base === undefined && extra === undefined) return undefined
  if (base === undefined) return extra
  if (extra === undefined) return base
  const allow = base.allow === undefined
    ? extra.allow
    : extra.allow === undefined
      ? base.allow
      : base.allow.filter(name => extra.allow?.includes(name) === true)
  const deny = [...new Set([...(base.deny ?? []), ...(extra.deny ?? [])])]
  return {
    ...(allow === undefined ? {} : { allow }),
    ...(deny.length === 0 ? {} : { deny }),
  }
}

/**
 * Turn a bot principal into a deterministic directory name that is safe on
 * Linux, macOS and Windows. Reserved names are escaped after normalization and
 * truncation, and an input consisting only of separators or control characters
 * falls back to a digest so the name never becomes empty.
 * @param principal - the platform principal (`appId` / `botId`).
 * @returns the non-empty directory name.
 */
export function safeDirName(principal: string): string {
  let allReplaced = principal.length > 0
  const replaced = [...principal]
    .map((character) => {
      const code = character.codePointAt(0)
      const isControl = code === 0x7f || (code !== undefined && code <= 0x1f)
      const isSeparator = '/\\:*?"<>|'.includes(character)
      if (!isControl && !isSeparator) allReplaced = false
      return isControl || isSeparator ? '_' : character
    })
    .join('')
  let normalized = replaced
  for (;;) {
    const trimmed = normalized.replace(/^\s+/u, '').replace(/[\s.]+$/u, '')
    if (trimmed === normalized) break
    normalized = trimmed
  }
  const truncated = [...normalized].slice(0, 64).join('')
  const base = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.exec(truncated) !== null ? `_${truncated}` : truncated
  if (base !== '' && !allReplaced) return base
  return `bot-${createHash('sha256').update(principal, 'utf8').digest('hex').slice(0, 12)}`
}

/** The composition keys a record may carry (unknown keys are dropped at the wire boundary). */
const COMPOSITION_KEYS = ['agentPreset', 'provider', 'model', 'cwd'] as const

/** Length bound of a record's optional `endpoint` (the wire boundary rejects longer values). */
export const ENDPOINT_MAX_LENGTH = 2048
/** Length bound of a record's optional `ownerId` (the wire boundary rejects longer values). */
export const OWNER_ID_MAX_LENGTH = 256

/**
 * Narrow one parsed composition override to the known keys.
 * @param value - the parsed override object.
 * @returns the override restricted to the known keys.
 */
function pickComposition(value: Partial<BotComposition>): Partial<BotComposition> {
  const picked: Partial<BotComposition> = {}
  for (const key of COMPOSITION_KEYS) {
    const entry = value[key]
    if (entry !== undefined) picked[key] = entry
  }
  return picked
}

/**
 * The deployable composition defaults a record's absent fields fill from
 * (deployment-varying values, carried by the plugin `Config`). `cwd` stays
 * optional: absent it resolves to the IM workspace directory per call.
 */
export interface CompositionDefaults {
  /** Default agent preset of the hosted session. */
  agentPreset: string
  /** Default model provider route. */
  provider: string
  /** Default model id. */
  model: string
  /** Default working directory of hosted sessions; absent resolves per call to {@link defaultWorkspaceDir}. */
  cwd?: string | undefined
  /** Global tools withdrawn from every hosted session (tools that have no answerer in a chat); empty leaves the preset's tools. */
  denyTools: readonly string[]
}

/**
 * The default hosted-session working directory: the IM state directory's
 * `workspace` subdirectory (`$DSH_HOME/yootun/im/workspace`) — hosted sessions
 * never default to the DSH home root, where tool calls would reach the host's
 * own state. Resolved per call so a `$DSH_HOME` override set after module load
 * still applies.
 * @param env - environment mapping (test injection); defaults to `process.env`.
 * @returns the absolute directory.
 */
export function defaultWorkspaceDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(imHomeDir(env), 'workspace')
}

/**
 * One bot's derived default working directory: its platform directory below the
 * workspace root, named after the safe principal. This function performs no
 * filesystem I/O; callers own directory creation.
 * @param record - the registry record.
 * @param defaults - the composition defaults whose `cwd` is the workspace root.
 * @param env - environment mapping (test injection); defaults to `process.env`.
 * @returns the absolute directory.
 */
export function botWorkspaceDir(
  record: BotRecord,
  defaults: Pick<CompositionDefaults, 'cwd'>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(defaults.cwd ?? defaultWorkspaceDir(env), record.platform, safeDirName(principalOf(record)))
}

/**
 * One bot's effective working directory: its explicit override wins, otherwise
 * it uses the derived per-bot directory. This function performs no filesystem
 * I/O.
 * @param record - the registry record.
 * @param defaults - the composition defaults whose `cwd` is the workspace root.
 * @returns the absolute directory.
 */
export function effectiveCwd(record: BotRecord, defaults: Pick<CompositionDefaults, 'cwd'>): string {
  return record.composition?.cwd ?? botWorkspaceDir(record, defaults)
}

/**
 * The legacy path whose exact equality with `composition.cwd` identifies a
 * migratable record. The caller supplies the platform catalog's legacy-name
 * projection, keeping registry logic free of platform literals.
 * @param record - the registry record.
 * @param defaults - the composition defaults whose `cwd` is the workspace root.
 * @param legacyWorkspaceName - the catalog's legacy final path segment builder.
 * @returns the absolute legacy directory.
 */
export function legacyWorkspaceDir(
  record: BotRecord,
  defaults: Pick<CompositionDefaults, 'cwd'>,
  legacyWorkspaceName: (principal: string) => string,
): string {
  return join(defaults.cwd ?? defaultWorkspaceDir(), legacyWorkspaceName(principalOf(record)))
}

/**
 * Whether a record still points exactly at its platform's legacy workspace and
 * therefore may be migrated. A manually edited `cwd`, an absent override or a
 * platform without a legacy projection never migrates.
 * @param record - the registry record.
 * @param defaults - the composition defaults whose `cwd` is the workspace root.
 * @param legacyWorkspaceName - the catalog's legacy final path segment builder.
 * @returns whether the record's exact `cwd` equals the legacy path.
 */
export function isLegacyWorkspaceCwd(
  record: BotRecord,
  defaults: Pick<CompositionDefaults, 'cwd'>,
  legacyWorkspaceName: (principal: string) => string,
): boolean {
  return record.composition?.cwd === legacyWorkspaceDir(record, defaults, legacyWorkspaceName)
}

/**
 * The deployable defaults of a hosted-session composition, filled from the
 * deployment's defaults (README 记载）。
 * @param defaults - the composition defaults the deployment configured.
 * @returns the full default composition.
 */
export function defaultComposition(defaults: CompositionDefaults): BotComposition {
  return {
    agentPreset: defaults.agentPreset,
    provider: defaults.provider,
    model: defaults.model,
    cwd: defaults.cwd ?? defaultWorkspaceDir(),
    ...defaults.denyTools.length > 0 ? { restrict: { deny: [...defaults.denyTools] } } : {},
  }
}

/**
 * One record's composition with deployment defaults and the per-bot derived
 * working directory filled for absent fields. An explicit record `cwd` wins.
 * When the record carries no `model` override and `defaultModel` is given (the
 * DSH default-model selection), `model` takes that selection and `provider`
 * follows it unless the record overrides `provider` itself; a record that
 * overrides `model` keeps the deployment provider default for its absent
 * `provider` (the previous reading).
 * @param record - the registry record.
 * @param defaults - the composition defaults the deployment configured.
 * @param defaultModel - the DSH default-model selection; absent (service not
 * mounted) falls back to the deployment's `provider` / `model` config.
 * @returns the full composition.
 */
export function compositionOf(record: BotRecord, defaults: CompositionDefaults, defaultModel?: { provider: string; model: string }): BotComposition {
  const composition = { ...defaultComposition(defaults), ...record.composition, cwd: effectiveCwd(record, defaults) }
  if (record.composition?.model !== undefined || defaultModel === undefined) return composition
  return {
    ...composition,
    model: defaultModel.model,
    ...(record.composition?.provider !== undefined ? {} : { provider: defaultModel.provider }),
  }
}

/**
 * The status-route projection of one record's overrides: the four deployable
 * scalar keys verbatim (`restrict` never persists in a record), absent when
 * the record carries none.
 * @param record - the registry record.
 * @returns the override row for the status route, or `undefined` for none.
 */
export function compositionOverridesOf(record: BotRecord): ImBotCompositionOverrides | undefined {
  const overrides = record.composition
  if (overrides === undefined || Object.keys(overrides).length === 0) return undefined
  return {
    ...(overrides.agentPreset !== undefined ? { agentPreset: overrides.agentPreset } : {}),
    ...(overrides.provider !== undefined ? { provider: overrides.provider } : {}),
    ...(overrides.model !== undefined ? { model: overrides.model } : {}),
    ...(overrides.cwd !== undefined ? { cwd: overrides.cwd } : {}),
  }
}

/**
 * Validate the shape of one parsed registry/state document (wire boundary: the
 * file may have been edited by hand or written by another version).
 * @param value - the parsed JSON value.
 * @param label - the file name for error messages.
 * @param version - the expected `schemaVersion`.
 * @returns the value narrowed to a plain record.
 * @throws when the document is not an object of the expected version.
 */
function assertDocument(value: unknown, label: string, version: number): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`yootun-im-bots: ${label} is not a JSON object`)
  }
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== version) {
    throw new Error(`yootun-im-bots: ${label} carries schemaVersion ${String(record.schemaVersion)}, expected ${String(version)}`)
  }
  return record
}

/**
 * Parse one registry document (wire boundary). Unknown platforms and records
 * with no principal are kept — the route projects them and the mount skips
 * them, so a hand-edited file never fails the whole plugin. A malformed
 * optional binding-time field (`endpoint` / `ownerId`) corrupts the whole
 * file: these fields drive adapter configuration, so a silently dropped value
 * would change a live bot's behavior.
 * @param raw - the file content.
 * @returns the parsed registry.
 * @throws when the document structure or a record shape is invalid.
 */
export function parseRegistry(raw: string): RegistryFile {
  const document = assertDocument(JSON.parse(raw), 'bots.json', REGISTRY_VERSION)
  if (!Array.isArray(document.bots)) {
    throw new Error('yootun-im-bots: bots.json carries no bots array')
  }
  const bots: BotRecord[] = []
  for (const entry of document.bots) {
    if (typeof entry !== 'object' || entry === null) {
      throw new Error('yootun-im-bots: bots.json carries a non-object bot record')
    }
    const value = entry as Record<string, unknown>
    if (typeof value.id !== 'string' || value.id.length === 0) {
      throw new Error('yootun-im-bots: a bots.json record carries no id')
    }
    if (typeof value.platform !== 'string' || typeof value.secretRef !== 'string'
      || typeof value.label !== 'string' || typeof value.enabled !== 'boolean') {
      throw new Error(`yootun-im-bots: the bots.json record ${value.id} misses a required field`)
    }
    if (!isCredentialRefName(value.secretRef)) {
      throw new Error(`yootun-im-bots: the bots.json record ${value.id} carries a malformed secretRef`)
    }
    bots.push({
      id: value.id,
      platform: value.platform,
      appId: typeof value.appId === 'string' ? value.appId : undefined,
      botId: typeof value.botId === 'string' ? value.botId : undefined,
      secretRef: credentialRef(value.secretRef),
      label: value.label,
      enabled: value.enabled,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
      composition: isComposition(value.composition) ? pickComposition(value.composition) : undefined,
      endpoint: optionalField(value.endpoint, 'endpoint', ENDPOINT_MAX_LENGTH, value.id),
      ownerId: optionalField(value.ownerId, 'ownerId', OWNER_ID_MAX_LENGTH, value.id),
    })
  }
  if (document.ownership === undefined) return { schemaVersion: REGISTRY_VERSION, bots }
  if (!Array.isArray(document.ownership)) throw new Error('yootun-im-bots: invalid ownership list in bots.json')
  const ownership = document.ownership.map(parseOwnership)
  if (new Set(ownership.map(entry => entry.id)).size !== ownership.length) {
    throw new Error('yootun-im-bots: repeated ownership id in bots.json')
  }
  return { schemaVersion: REGISTRY_VERSION, bots, ownership }
}

/**
 * Whether one unknown value is a composition override (a plain object whose
 * every value is a non-empty string; unknown keys are dropped by the caller).
 * @param value - the unknown value.
 * @returns whether it can be stored as the record's composition.
 */
function isComposition(value: unknown): value is Partial<BotComposition> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value).every(entry => typeof entry === 'string' && entry.length > 0)
}

/**
 * Read one optional binding-time string field off a record (wire boundary):
 * present must be a non-empty string within the field's length bound; a
 * violation corrupts the whole file (the caller throws — misconfiguration
 * fails loud).
 * @param value - the raw field value.
 * @param field - the field name for the error message.
 * @param maxLength - the length bound.
 * @param id - the record id for the error message.
 * @returns the string value, or `undefined` when absent.
 * @throws when the present value is not a non-empty string within the bound.
 */
function optionalField(value: unknown, field: string, maxLength: number, id: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`yootun-im-bots: the bots.json record ${id} carries a malformed ${field}`)
  }
  if (value.length > maxLength) {
    throw new Error(`yootun-im-bots: the bots.json record ${id} carries a ${field} beyond ${String(maxLength)} characters`)
  }
  return value
}

/**
 * Parse one state document (wire boundary); unknown states are dropped so a
 * hand-edited file cannot inject a state the vocabulary does not carry.
 * @param raw - the file content.
 * @returns the parsed state document.
 * @throws when the document structure is invalid.
 */
export function parseState(raw: string): StateFile {
  const document = assertDocument(JSON.parse(raw), 'state.json', STATE_VERSION)
  const source = document.bots
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    throw new Error('yootun-im-bots: state.json carries no bots object')
  }
  const bots: Record<string, LatchedState> = {}
  for (const [id, entry] of Object.entries(source)) {
    if (typeof entry !== 'object' || entry === null) continue
    const value = entry as Record<string, unknown>
    if (value.state !== 'displaced' && value.state !== 'fatal') continue
    bots[id] = {
      state: value.state,
      reason: typeof value.reason === 'string' ? value.reason : undefined,
      lastErrorAt: typeof value.lastErrorAt === 'string' ? value.lastErrorAt : undefined,
    }
  }
  return { schemaVersion: STATE_VERSION, bots }
}

/**
 * Read the registry file; a missing file is an empty registry, a corrupt or
 * foreign-version file throws (misconfiguration fails loud at load).
 * @param dir - the IM state directory.
 * @returns the parsed registry.
 */
export async function readRegistry(dir: string): Promise<RegistryFile> {
  let raw: string
  try {
    raw = await readFile(registryPath(dir), 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyRegistry()
    throw error
  }
  return parseRegistry(raw)
}

/**
 * Read the registry file synchronously for the load-time read (a corrupt file
 * fails the plugin load, per the loud-misconfiguration rule).
 * @param dir - the IM state directory.
 * @returns the parsed registry.
 */
export function readRegistrySync(dir: string): RegistryFile {
  let raw: string
  try {
    raw = readFileSync(registryPath(dir), 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyRegistry()
    throw error
  }
  return parseRegistry(raw)
}

/**
 * Read-modify-write the registry under the root write queue (atomic replace).
 * The mutate step throws before anything is written, so a rejected upsert
 * leaves the file untouched.
 * @param dir - the IM state directory.
 * @param mutate - the in-place mutation; throwing aborts the write.
 */
export async function mutateRegistry(dir: string, mutate: (file: RegistryFile) => void): Promise<void> {
  await runInRootQueue(dir, async () => {
    const file = await readRegistry(dir)
    mutate(file)
    await ensureDir(dir)
    await atomicWriteJson(registryPath(dir), file)
  })
}

/**
 * Read the state file; a missing file is an empty document, a corrupt file
 * throws (the caller decides whether the alarm surface degrades).
 * @param dir - the IM state directory.
 * @returns the parsed state document.
 */
export async function readState(dir: string): Promise<StateFile> {
  let raw: string
  try {
    raw = await readFile(statePath(dir), 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
    throw error
  }
  return parseState(raw)
}

/**
 * Upsert one bot's latched alarm state under the root write queue.
 * @param dir - the IM state directory.
 * @param id - the registry id of the bot.
 * @param entry - the latched state to store.
 */
export async function latchState(dir: string, id: string, entry: LatchedState): Promise<void> {
  await runInRootQueue(dir, async () => {
    const file = await readState(dir)
    file.bots[id] = entry
    await ensureDir(dir)
    await atomicWriteJson(statePath(dir), file)
  })
}

/**
 * Resolve once every file write already queued for one IM state directory has settled.
 * Registry commits, latched alarms, and binding-verification marks share the same
 * per-root queue key, so unload waits for all of them with one empty sentinel task.
 * @param dir - the IM state directory whose previously queued writes must finish.
 */
export async function settleRootWrites(dir: string): Promise<void> {
  await runInRootQueue(dir, async () => {})
}

/**
 * Remove one bot's latched alarm state under the root write queue (absent id is a no-op).
 * @param dir - the IM state directory.
 * @param id - the registry id of the bot.
 */
export async function clearLatchedState(dir: string, id: string): Promise<void> {
  await runInRootQueue(dir, async () => {
    const file = await readState(dir)
    if (file.bots[id] === undefined) return
    delete file.bots[id]
    await ensureDir(dir)
    await atomicWriteJson(statePath(dir), file)
  })
}

/**
 * A fresh registry id for one new record.
 * @returns the id.
 */
export function newBotId(): string {
  return `bot-${randomUUID()}`
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
}
