/**
 * 激活流程逻辑层（旧 dsh-yootun-ui client.js 的 0.2.2 形态迁移）：写入顺序在
 * 旧版基础上插入托管 provider 目录合并（失败不阻断），门禁判定区分「未知」
 * 态供三态渲染；settings CAS 与恢复由官方 ConfigFormController 内置，网络
 * 访问走 host 同源路由。
 */
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import { ACCESS_CREDENTIAL_REF, ACCESS_NAMESPACE, ACCESS_VALIDATE_PATH, ACCESS_MODELS_PATH, REQUEST_TIMEOUT_MS, VALIDATION_VERSION } from '../access-constants.ts'
import type { GatewayModel } from '../route.ts'
import type { AccessLocaleKey } from './locales.ts'

/** `yootun-access` section 的值面（host 半 Config schema 的序列化形态）。 */
export interface AccessSettings {
  setupComplete: boolean
  validationVersion: number
  enabledPlugins: string[]
  modelId: string
}

/** `llm-pi-ai` 设置分区的读取面（目录写入只用到 provider `yootun` 的 models 路径）。 */
export interface ProviderModelsSection {
  providers: Record<string, { models: Array<{ id: string }> }>
}

/** 激活写入涉及的设置 namespace 的表单面；`models` 为托管 provider 分区，注册面不可用时为 undefined。 */
export interface AccessForms {
  access: ConfigForm<AccessSettings>
  defaultModel: ConfigForm<{ provider: string; model: string }>
  models: ConfigForm<ProviderModelsSection> | undefined
}

/** 激活流程用到的 credentials 远程面（describe/set/unset，Result 包装形态）。 */
export interface CredentialsFace {
  describe(refs: string[]): Promise<{ ok: boolean; value?: Record<string, { configured: boolean }> }>
  set(ref: string, value: string): Promise<{ ok: boolean }>
  unset(ref: string): Promise<{ ok: boolean }>
}

/** Same-origin POST with the shared bounded timeout; same-origin and no redirect by contract. */
export async function jsonPost(path: string, body: object): Promise<{ ok: boolean; value: unknown }> {
  const response = await fetch(path, {
    method: 'POST', credentials: 'same-origin', redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  })
  return { ok: response.ok, value: await response.json() }
}

/**
 * Validate one key through the same-origin route and load its model catalog.
 * @param key - the entered model_api_key.
 * @returns the catalog, or why validation failed; `models` is empty on failure.
 */
export async function validateAndLoadModels(key: string): Promise<{ models: GatewayModel[]; reason?: string }> {
  const verdict = await jsonPost(ACCESS_VALIDATE_PATH, { key })
  const record = typeof verdict.value === 'object' && verdict.value !== null ? verdict.value as Record<string, unknown> : {}
  if (!verdict.ok || record.valid !== true) {
    const reason = typeof record.reason === 'string' ? record.reason : undefined
    return { models: [], ...(reason !== undefined ? { reason } : {}) }
  }
  const listing = await jsonPost(ACCESS_MODELS_PATH, { key })
  const payload = typeof listing.value === 'object' && listing.value !== null ? listing.value as Record<string, unknown> : {}
  const models = Array.isArray(payload.models) ? payload.models as GatewayModel[] : []
  if (models.length > 0) return { models }
  const listingReason = typeof payload.reason === 'string' ? payload.reason : undefined
  return listingReason !== undefined ? { models: [], reason: listingReason } : { models: [], reason: 'invalid_key' }
}

/**
 * The managed provider's current model list（patch 静态目录 + 既往激活写入），
 * read from the client mirror; empty while the section is unserved or its
 * snapshot is not ready.
 * @param forms - the activation forms; `models` carries the managed provider section.
 * @returns the provider's model entries in stored order.
 */
export function existingProviderModels(forms: AccessForms): Array<{ id: string }> {
  const models = forms.models?.getSnapshot().value?.providers.yootun?.models
  return Array.isArray(models) ? models : []
}

/**
 * Whether the managed provider's stored list is readable right now. The
 * unreadable case（分区缺省、快照未就绪或分区不再提供时残留的旧值）skips the
 * catalog-sync block instead of refusing activation on unverifiable data —
 * only a read list can prove a model undeclared.
 * @param forms - the activation forms.
 * @returns whether {@link existingProviderModels} reflects a served section.
 */
export function providerCatalogReadable(forms: AccessForms): boolean {
  const snapshot = forms.models?.getSnapshot()
  return snapshot?.status === 'ready' && snapshot.value !== undefined
}

/** 快照就绪时的分区值；分区不再提供（`unavailable`）时残留的旧 value 不参与「已完成」判定。 */
function readySectionValue<T>(form: ConfigForm<T>): T | undefined {
  const snapshot = form.getSnapshot()
  return snapshot.status === 'ready' ? snapshot.value : undefined
}

/**
 * 按模型 id 去重取并集：分区现有条目在前（原对象引用，保留全部已存字段——
 * `llm-pi-ai` 的 `name`、`contextWindow` 等属有效配置，不得改写丢弃），实时
 * 目录追加在后（仅 `{ id }`，远端其余属性不入写），同 id 以分区现有条目为准。
 */
function mergeModelLists(existing: ReadonlyArray<{ id: string }>, catalog: readonly GatewayModel[]): Array<{ id: string }> {
  const merged: Array<{ id: string }> = []
  const seen = new Set<string>()
  for (const model of existing) {
    if (model.id.length === 0 || seen.has(model.id)) continue
    seen.add(model.id)
    merged.push(model)
  }
  for (const model of catalog) {
    if (model.id.length === 0 || seen.has(model.id)) continue
    seen.add(model.id)
    merged.push({ id: model.id })
  }
  return merged
}

/**
 * Whether the managed provider's stored list declares a model. Catalog sync is
 * additive: a live-catalog model absent from this list can only be activated
 * when the sync write succeeded.
 * @param modelId - the model chosen for activation.
 * @param providerModels - {@link existingProviderModels} result.
 * @returns whether the provider already declares the model.
 */
export function providerDeclaresModel(modelId: string, providerModels: ReadonlyArray<{ id: string }>): boolean {
  return providerModels.some(model => model.id === modelId)
}

/**
 * Whether the stored list already declares every usable model of the live
 * catalog — the read-back verdict that the catalog-sync step has nothing left
 * to add（只增不删：存量覆盖增量即无需再写）. Blank ids never enter the
 * stored list and do not count.
 * @param catalog - the live gateway catalog for this key.
 * @param providerModels - {@link existingProviderModels} result.
 * @returns whether the stored list covers the catalog.
 */
function catalogCoveredBy(catalog: readonly GatewayModel[], providerModels: ReadonlyArray<{ id: string }>): boolean {
  return catalog.every(model => model.id.length === 0 || providerDeclaresModel(model.id, providerModels))
}

/** 目录同步步的结果：目录目标是否核实达成，与本次实际使用的并集列表。 */
export interface CatalogSyncResult {
  /** 目录目标已核实达成：本次写入提交，或写失败后当前读回确认列表已覆盖实时目录。 */
  committed: boolean
  /** 本次并集列表：写前最新就绪列表在前、实时目录追加在后；分区不可读时为实时目录本身。 */
  merged: Array<{ id: string }>
}

/**
 * Write the live catalog's union into the managed provider's models list. The
 * union is computed from the section's LATEST ready snapshot immediately
 * before the write（凭据写入等待期间其他会话提交的新增项因此得以保留），and the
 * write is fenced with that snapshot's revision——快照随后再变时 Host 拒绝本次
 * 写入，读取时的旧列表绝不覆盖新目录；快照未携带修订号的环境（测试替身）
 * 退回官方的队列时修订号。An unserved or unreadable section skips the write
 * (provider 仍有 patch 的静态目录兜底). After a refused write or a lost
 * response the verdict is a read-back of the CURRENT ready list: 只有它已覆盖
 * 实时目录才报告已同步（可核实的配置）；否则如实报告未同步，且不以旧列表
 * 重写覆盖并发提交的新目录。
 * @param forms - the activation forms.
 * @param catalog - the live gateway catalog for this key.
 * @returns the sync verdict and the union actually used.
 */
async function syncProviderCatalog(forms: AccessForms, catalog: readonly GatewayModel[]): Promise<CatalogSyncResult> {
  if (forms.models === undefined) return { committed: false, merged: mergeModelLists([], catalog) }
  const snapshot = forms.models.getSnapshot()
  const readable = snapshot.status === 'ready' && snapshot.value !== undefined
  const merged = mergeModelLists(readable ? existingProviderModels(forms) : [], catalog)
  if (!readable) return { committed: false, merged }
  const ops = [
    { op: 'set', path: ['providers', 'yootun', 'models'], value: merged },
  ] satisfies SettingsPathOpView[]
  try {
    if (await forms.models.mutate(ops, snapshot.revision)) return { committed: true, merged }
  } catch (_error) {
    // 响应丢失形态：写入可能已提交，落读回裁决；不重写（重写会把读取时的
    // 旧列表覆盖在并发提交的新目录上）。
  }
  return {
    committed: providerCatalogReadable(forms) && catalogCoveredBy(catalog, existingProviderModels(forms)),
    merged,
  }
}

/** 凭据写入的核实结果（{@link saveActivation} 凭据步的裁决依据）。 */
export type CredentialWriteState =
  /** 本次调用确认写入成功（set 返回 ok）。 */
  | 'written'
  /** 写入调用异常且读回不能证明未写入：凭据仍存在（存在不证明是哪一把 Key），或读回本身失败（写入可能已提交）。 */
  | 'unverified'
  /** 返回失败，或异常后读回确认凭据不存在（按未写入报告，保留重试路径）。 */
  | 'absent'

/** {@link saveActivation} / {@link resumeActivation} 的结果：激活是否完成、各阶段是否已确认写入、本次的目标列表。 */
export interface ActivationOutcome {
  /** 授权是否已提交（门禁解锁的全部写入完成）。 */
  ok: boolean
  /** 凭据写入核实结果：仅 `written` 允许继续后续阶段（部分成功恢复时跳过重写也以此为准）。 */
  credential: CredentialWriteState
  /** 目录目标是否核实达成：写入提交，或写失败后当前读回确认列表已覆盖实时目录；false 时 provider 仍有 patch 的静态目录兜底。 */
  catalogSynced: boolean
  /** 默认模型是否已确认写入（丢响应以写前基线归因的读回裁决）；false 时授权不得提交。 */
  defaultModelWritten: boolean
  /** 本次目录步实际使用的并集列表：写前最新就绪列表在前、实时目录追加在后；分区不可读时为实时目录本身。 */
  catalog: Array<{ id: string }>
}

/**
 * Write the managed key and classify the commit state. A refused write
 * （`ok: false`）reads as absent; a rejection may be a lost response, so the
 * probe reads existence back — 存在也只标记 unverified（凭据存在不证明是哪
 * 一把 Key），以阻止在内容未核实的凭据上提交授权。
 * @param credentials - the credential seam.
 * @param key - the verified key.
 * @returns the credential write state.
 */
async function writeCredential(credentials: CredentialsFace, key: string): Promise<CredentialWriteState> {
  try {
    if ((await credentials.set(ACCESS_CREDENTIAL_REF, key)).ok === true) return 'written'
    return 'absent'
  } catch {
    // 响应丢失形态：写入可能已提交。读回裁决——读回失败（拒绝或异常）不能
    // 证明未写入，读回确认已配置也只是 unverified（存在不证明是哪一把 Key）；
    // 响应缺目标记录同样不能证明凭据不存在。只有读回明确报告未配置
    // （configured === false）才认定 absent（按未写入报告，保留重试路径）。
    try {
      const probe = await credentials.describe([ACCESS_CREDENTIAL_REF])
      if (probe.ok !== true) return 'unverified'
      return probe.value?.[ACCESS_CREDENTIAL_REF]?.configured === false ? 'absent' : 'unverified'
    } catch {
      // 读回也失败：无法核实写入是否已提交，按未核实报告。
      return 'unverified'
    }
  }
}

/**
 * 默认模型写入。Host 明确拒绝（false）按未写入报告，与丢响应分开；丢响应
 * （rejection）后按可证明的当前读回裁决——写前快照并非目标而当前读回已是
 * 目标，才确认本次写入提交；写前已是目标（旧值）时读回匹配无法归因于本次
 * 写入，按未写入报告（后续恢复步的读回跳过会确认配置现状）。
 */
async function writeDefaultModel(forms: AccessForms, modelId: string): Promise<boolean> {
  const matchedBefore = defaultModelMatches(forms, modelId)
  try {
    if (await forms.defaultModel.mutate([
      { op: 'set', path: ['provider'], value: 'yootun' },
      { op: 'set', path: ['model'], value: modelId },
    ] satisfies SettingsPathOpView[])) return true
    return false
  } catch {
    // 响应丢失形态：以写前读数为归因基线的读回裁决。
    return !matchedBefore && defaultModelMatches(forms, modelId)
  }
}

/**
 * 授权写入（最后一步）。与 {@link writeDefaultModel} 同口径：明确拒绝按未
 * 授权报告；丢响应后以写前读数为归因基线——写前已是本次授权（换 Key 时未
 * 换模型的旧授权）时，读回匹配不构成本次授权凭证，旧授权不算换 Key 已成功。
 */
async function writeAuthorization(forms: AccessForms, modelId: string): Promise<boolean> {
  const matchedBefore = authorizationMatches(forms, modelId)
  try {
    if (await forms.access.mutate([
      { op: 'set', path: ['setupComplete'], value: true },
      { op: 'set', path: ['validationVersion'], value: Number(VALIDATION_VERSION) },
      { op: 'set', path: ['enabledPlugins'], value: [] },
      { op: 'set', path: ['modelId'], value: modelId },
    ] satisfies SettingsPathOpView[])) return true
    return false
  } catch {
    // 响应丢失形态：以写前读数为归因基线的读回裁决。
    return !matchedBefore && authorizationMatches(forms, modelId)
  }
}

/**
 * The activation write sequence. Order-sensitive by contract: the managed key
 * and catalog facts commit first, authorization last, so a partial write can
 * never unlock the gate without a usable key (分册 03 C 部分语义). The credential
 * step stops the sequence unless the write is confirmed（返回失败、异常后确认
 * 未写入或内容未核实都中止——换 Key 不得把旧授权当成新凭据已保存）; the catalog
 * step merges the live gateway directory into the provider's latest stored
 * list（写前重读、绑定快照修订号，见 {@link syncProviderCatalog}），additive
 * only（现有项在前）；when that write fails for a model the CURRENT readable
 * provider list verifiably does not declare, the sequence stops before the
 * default-model write — activating onto a provider-undeclared model is
 * refused instead of unlocking the gate to a model no provider route serves.
 * An unreadable list（分区缺省）skips without blocking, per the read-failure
 * semantics of the catalog step. A lost response on the default-model or
 * authorization write is adjudicated by a read-back attributed against the
 * pre-write snapshot（写前已匹配的旧值不冒充本次写入）.
 * @param forms - the activation forms.
 * @param credentials - the credential seam.
 * @param key - the verified key.
 * @param modelId - the chosen default model.
 * @param catalog - the live gateway catalog for this key.
 * @returns the outcome: per-step commit state and the merged list.
 */
export async function saveActivation(
  forms: AccessForms, credentials: CredentialsFace, key: string, modelId: string, catalog: readonly GatewayModel[],
): Promise<ActivationOutcome> {
  const outcome: ActivationOutcome = { ok: false, credential: 'absent', catalogSynced: false, defaultModelWritten: false, catalog: [] }
  outcome.credential = await writeCredential(credentials, key)
  if (outcome.credential !== 'written') return outcome
  const sync = await syncProviderCatalog(forms, catalog)
  outcome.catalogSynced = sync.committed
  outcome.catalog = sync.merged
  // 目录写失败的提交裁决以写后当前读回为准（写前旧读数可能已过时）：列表
  // 可读且所选模型确不在内 → 在默认模型写入前中止，避免授权提交到 provider
  // 未声明的模型上；列表不可读（分区缺省）按「读取失败不阻断」放行，
  // provider 仍有 patch 静态目录兜底。
  if (!sync.committed && providerCatalogReadable(forms) && !providerDeclaresModel(modelId, existingProviderModels(forms))) {
    return outcome
  }
  outcome.defaultModelWritten = await writeDefaultModel(forms, modelId)
  if (!outcome.defaultModelWritten) return outcome
  // Authorization commits last so a partial write never unlocks the gate.
  outcome.ok = await writeAuthorization(forms, modelId)
  return outcome
}

/** 读回默认模型快照（仅就绪快照可信）是否已是本次目标（provider 与模型 id 均一致）。 */
function defaultModelMatches(forms: AccessForms, modelId: string): boolean {
  const value = readySectionValue(forms.defaultModel)
  return value?.provider === 'yootun' && value?.model === modelId
}

/** 读回授权快照（仅就绪快照可信）是否已是本次授权（授权成立、同契约版本、同模型）。 */
function authorizationMatches(forms: AccessForms, modelId: string): boolean {
  const value = readySectionValue(forms.access)
  return value?.setupComplete === true && value?.validationVersion === Number(VALIDATION_VERSION) && value?.modelId === modelId
}

/**
 * The recovery write sequence after a partial save: verify by reading back
 * what actually committed, then write only the missing steps（仅补可核实未
 * 完成的步骤）. 顺序与 {@link saveActivation} 相同，每步先读回核实：
 * 凭据——同一会话已确认写入且读回仍存在时跳过，否则重写（幂等覆盖，也是
 * 内容未核实与重开场景唯一的核实手段）；目录——当前就绪列表已声明实时目录
 * 全部模型即跳过（只含所选模型不跳过，本次发现的其余模型仍须并入），写入按
 * 最新就绪快照做并集并绑定其修订号，失败且当前读回列表可读并确不含所选模
 * 型时停止，不可读走原兼容分支放行；默认模型——读回
 * 快照（仅就绪快照可信，分区不再提供时残留旧值不跳过）已是本次目标即跳过；
 * 授权——同口径读回已是本次授权（同模型同版本）即保留真实现状不重写。不
 * 伪称回滚，也不静默改选其他模型。
 * @param forms - the activation forms.
 * @param credentials - the credential seam.
 * @param key - the re-verified key.
 * @param modelId - the re-verified model choice.
 * @param catalog - the live gateway catalog for this key.
 * @param credentialConfirmed - 同一表单会话内凭据已确认写入且输入未变化。
 * @returns the outcome with the same semantics as {@link saveActivation}.
 */
export async function resumeActivation(
  forms: AccessForms,
  credentials: CredentialsFace,
  key: string,
  modelId: string,
  catalog: readonly GatewayModel[],
  credentialConfirmed: boolean,
): Promise<ActivationOutcome> {
  const outcome: ActivationOutcome = { ok: false, credential: 'absent', catalogSynced: false, defaultModelWritten: false, catalog: [] }
  if (credentialConfirmed && await describeKeyConfigured(credentials)) {
    outcome.credential = 'written'
  } else {
    outcome.credential = await writeCredential(credentials, key)
    if (outcome.credential !== 'written') return outcome
  }
  // 目录步的读回判据（判据与并集都取当前就绪列表，凭据步等待期间的新增项
  // 因此保留）：就绪列表已声明实时目录全部模型才算已同步（只含所选模型不
  // 跳过——本次发现的其余模型仍须并入）；有缺项则按最新就绪快照重写并集
  // （只增不删，绑定快照修订号）。写失败且当前读回列表可读并确不含所选模
  // 型时停止，中止口径与 {@link saveActivation} 一致。
  const current = existingProviderModels(forms)
  if (providerCatalogReadable(forms) && catalogCoveredBy(catalog, current)) {
    outcome.catalogSynced = true
    outcome.catalog = mergeModelLists(current, catalog)
  } else {
    const sync = await syncProviderCatalog(forms, catalog)
    outcome.catalogSynced = sync.committed
    outcome.catalog = sync.merged
    if (!sync.committed && providerCatalogReadable(forms) && !providerDeclaresModel(modelId, existingProviderModels(forms))) return outcome
  }
  if (defaultModelMatches(forms, modelId)) {
    outcome.defaultModelWritten = true
  } else {
    outcome.defaultModelWritten = await writeDefaultModel(forms, modelId)
    if (!outcome.defaultModelWritten) return outcome
  }
  outcome.ok = authorizationMatches(forms, modelId) || await writeAuthorization(forms, modelId)
  return outcome
}

/**
 * Revoke authorization before removing the credential, so a partial removal
 * can never leave an unlocked gate without a key. 撤授权被拒绝或传输失败
 * （false / rejection）时返回 false 且不触碰凭据。The credential removal is
 * part of the reported result: 不确认删除成功就不报告完成（不留存旧密钥），
 * 门禁此时已由撤授权锁定，重试安全（撤授权幂等）。
 * @param forms - the access namespace form.
 * @param credentials - the credential seam.
 * @returns whether the authorization was revoked and the credential removal confirmed.
 */
export async function removeAccess(forms: Pick<AccessForms, 'access'>, credentials: CredentialsFace): Promise<boolean> {
  let revoked: boolean
  try {
    revoked = await forms.access.mutate([
      { op: 'set', path: ['setupComplete'], value: false },
      { op: 'set', path: ['validationVersion'], value: 0 },
      { op: 'set', path: ['modelId'], value: '' },
    ] satisfies SettingsPathOpView[])
  } catch {
    // 传输 rejection 同样按未撤权处理：不进入删除凭据步，重试安全（撤授权幂等）。
    return false
  }
  if (!revoked) return false
  try {
    if ((await credentials.unset(ACCESS_CREDENTIAL_REF)).ok === true) return true
    return false
  } catch {
    // 响应丢失形态：读回核实凭据是否已删除（裸 describe——探测异常按删除
    // 未确认报告，保留重试路径）。
    try {
      const probe = await credentials.describe([ACCESS_CREDENTIAL_REF])
      return probe.ok === true && probe.value?.[ACCESS_CREDENTIAL_REF]?.configured === false
    } catch {
      // 读回也失败：无法确认删除，按失败报告。
      return false
    }
  }
}

/**
 * The gate verdict. Known inputs keep the fail-closed semantics（任一已知输入
 * 不满足即未授权）; a missing input — the access section not served yet or the
 * credential probe still pending — reads as unknown, so the gate can render
 * its mask-only state instead of flashing the card at every startup.
 * @param settings - the access section value, or undefined while unavailable.
 * @param credentialConfigured - whether the credential store holds the key; undefined while the probe is pending.
 * @returns true or false when both inputs are known, undefined when either is missing.
 */
export function isAuthorized(settings: AccessSettings | undefined, credentialConfigured: boolean | undefined): boolean | undefined {
  if (credentialConfigured === undefined || settings === undefined) return undefined
  return credentialConfigured && settings.setupComplete === true && settings.validationVersion === Number(VALIDATION_VERSION)
}

/** 门禁未知态回落为卡片的等待时长（毫秒）：判定输入挂起时不能让用户面对没有入口的遮罩。 */
export const GATE_UNKNOWN_FALLBACK_MS = 5_000

/** 门禁渲染相位：unknown 只渲染遮罩层，card 渲染激活卡片，open 不渲染任何层。 */
export type GatePhase = 'unknown' | 'card' | 'open'

/**
 * 门禁渲染相位。已授权 → open；未授权 → card；判定输入未就绪 → unknown，
 * 回落计时到点后同样按 card 处理，授权回包让已回落的卡片立即消失。
 * @param authorized - {@link isAuthorized} 结果（undefined = 输入未就绪）。
 * @param fallbackElapsed - 未知态回落计时是否已到点。
 * @returns the phase to render.
 */
export function gatePhase(authorized: boolean | undefined, fallbackElapsed: boolean): GatePhase {
  if (authorized === true) return 'open'
  return authorized === false || fallbackElapsed ? 'card' : 'unknown'
}

/** 可替换的定时器面（测试注入假时钟）。 */
export interface TimeoutScheduler {
  /**
   * Arm one timeout.
   * @param delayMs - fire-after duration.
   * @param handler - fire callback.
   * @returns the canceller revoking an untriggered timeout.
   */
  schedule(delayMs: number, handler: () => void): () => void
}

/** `setTimeout` / `clearTimeout` 的 {@link TimeoutScheduler} 适配。 */
export const timeoutScheduler: TimeoutScheduler = {
  schedule: (delayMs, handler) => {
    const timer = setTimeout(handler, delayMs)
    return () => { clearTimeout(timer) }
  },
}

/**
 * Map a same-origin route failure reason to its dictionary key. `invalid_key`
 * and unknown reasons fall to the caller's existing copy（表单的 modelError /
 * invalid 兜底）; the other reasons carry their own copy.
 * @param reason - the route's failure reason, undefined when absent.
 * @param refusedFallback - dictionary key rendering a gateway rejection.
 * @returns the dictionary key rendering the failure.
 */
export function accessFailureKey(reason: string | undefined, refusedFallback: AccessLocaleKey): AccessLocaleKey {
  if (reason === 'tenant_mismatch') return 'tenantMismatch'
  if (reason === 'tenant_unavailable') return 'tenantUnavailable'
  if (reason === 'network_unavailable') return 'networkUnavailable'
  return refusedFallback
}

/**
 * Map a failed activation outcome to its dictionary key: the earliest
 * uncommitted step names the stage and the next action（对外只给本地化的阶段
 * 与下一步）. The catalog-abort case is resolved by the form（它持有写前的
 * 目录读数）and never reaches this mapping.
 * @param outcome - the failed activation outcome.
 * @returns the dictionary key rendering the failure stage.
 */
export function activationFailureKey(outcome: ActivationOutcome): AccessLocaleKey {
  if (outcome.credential === 'unverified') return 'credentialUnverified'
  if (outcome.credential !== 'written') return 'saveCredentialFailed'
  if (!outcome.defaultModelWritten) return 'saveDefaultModelFailed'
  return 'saveAuthorizeFailed'
}

/**
 * Whether the credential store currently holds the managed key. Fail-closed:
 * a seam failure or rejection reads as unconfigured（门禁与设置区块共用）.
 * @param credentials - the credential seam.
 * @returns whether the key is configured.
 */
export async function describeKeyConfigured(credentials: CredentialsFace): Promise<boolean> {
  try {
    const response = await credentials.describe([ACCESS_CREDENTIAL_REF])
    return response.ok === true && response.value?.[ACCESS_CREDENTIAL_REF]?.configured === true
  } catch {
    return false
  }
}

/**
 * 设置区块状态行的三态凭据探测：只有 describe 明确应答（ok 且记录
 * `configured === true/false`）才给出 boolean；等待、被拒、异常、响应缺目标
 * 一律 `undefined`（未核实）——「未核实」不得显示成确定未激活。门禁保持
 * {@link describeKeyConfigured} 的 fail-closed 语义，不经本函数。
 * @param credentials - the credential seam.
 * @returns whether the key is configured, or undefined while unverified.
 */
export async function probeCredentialConfigured(credentials: CredentialsFace): Promise<boolean | undefined> {
  try {
    const response = await credentials.describe([ACCESS_CREDENTIAL_REF])
    if (response.ok !== true) return undefined
    const configured = response.value?.[ACCESS_CREDENTIAL_REF]?.configured
    return configured === true ? true : configured === false ? false : undefined
  } catch {
    return undefined
  }
}

export { ACCESS_NAMESPACE }
