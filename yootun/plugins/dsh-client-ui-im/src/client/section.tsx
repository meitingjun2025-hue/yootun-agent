/**
 * 设置页「IM机器人」区块：平台 tab（飞书 / 企业微信 / 微信）+ 按平台的接入
 * 动作 + 机器人设置卡（logo 头像、脱敏 principal、状态灯、原因行、补权限 /
 * 解绑）+ 平台空态。手动接入表单内联展开（字段按状态路由 `platforms` 投影，
 * 支持 verify 的平台提交前先校验）；要求接入名的平台先展开接入表单填客户名
 * 称再生成二维码；扫码面板在 attempt 活动期间内联替换动作条——poller 按当前
 * 平台的 `setup.route` 创建（`awaiting_input` 渲染配对码输入，`succeeded` 后
 * 收起并刷新列表），切换平台时释放旧 poller 再建新的。当前平台之外的机器人
 * 不显示。
 */
import { useId, useSyncExternalStore, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { Button, Input, Modal, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { presetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/display'
import type { BuiltInPresetCopyKey } from '@deepseek-ai/dsh-agent-preset-registry/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  botStatusPresentation, botVerificationKeys, maskPrincipal, orphanVerifications, orphanVerificationKey, remainingCopy, setupStatePresentation,
  type BotVerificationKey,
  type ImSetupPoller, type ImStatusPoller,
} from './status.ts'
import {
  IM_SETUP_ROUTE_PATH, ACTIVE_SETUP_STATES,
  type ImPlatformSetupView, type SetupSubmitOutcome,
} from './routes.ts'
import { platformGlyph } from './platform-art.tsx'
import { PlatformTabs } from './platform-tabs.tsx'
import type {
  BindingInput, BotCompositionOverridesView, BotConfigInput, SetupStartInput, VerifyAnswerView, VerifyReasonView,
} from './routes.ts'
import css from './im.module.css'

/** 客户名称的去首尾空白后长度上限（Unicode 码点计；与服务端同规则预检）。 */
const LABEL_MAX_CODEPOINTS = 64

/** 客户名称的控制字符（U+0000–U+001F、U+007F–U+009F；与服务端同规则预检）。 */
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/u

/** 配对码的形态：去首尾空白后 1–16 位数字或英文字母（与服务端同规则预检）。 */
const VERIFY_CODE_PATTERN = /^[0-9A-Za-z]{1,16}$/u

/**
 * Validate one customer label draft the way the server will: trimmed length
 * 1–64 Unicode code points (`[...label].length`, not UTF-16 units), no
 * control characters.
 * @param value - the raw draft.
 * @returns the trimmed label, or `undefined` when the draft is unusable.
 */
function validateSetupLabel(value: string): string | undefined {
  const label = value.trim()
  const codePoints = [...label].length
  if (codePoints === 0 || codePoints > LABEL_MAX_CODEPOINTS || CONTROL_CHARS.test(label)) return undefined
  return label
}

/**
 * Validate one pairing-code draft the way the server will: trimmed 1–16 ASCII
 * digits or letters.
 * @param value - the raw draft.
 * @returns the trimmed code, or `undefined` when the draft is unusable.
 */
function validateVerifyCodeDraft(value: string): string | undefined {
  const code = value.trim()
  return VERIFY_CODE_PATTERN.test(code) ? code : undefined
}

/** 一次模型目录读取的投影（模型行展开的数据源；由注入面从 Host 目录推导）。 */
export interface ModelCatalogFace {
  /** DSH 默认模型选择（目录缺席时为 undefined，模型行只显示「跟随 DSH 默认」）。 */
  default?: { provider: string; model: string } | undefined
  /** Provider 分组与可选模型（组序即目录序）。 */
  groups: { id: string; name: string; models: { id: string; name: string }[] }[]
}

/** 一次智能体预设目录读取的投影（预设行的数据源；显示名由组件在渲染时解析）。 */
export interface AgentPresetOption {
  /** Stable preset id written to the composition override. */
  id: string
  /** The preset's published name; absent for built-in rows resolved at render. */
  name?: string
}

/** settings.section slot 注入的组件面。 */
export interface ImSectionProps {
  /** 固定文案的词典访问面（typed seat）。 */
  t: TranslateNS<'yootun.im'>
  /** 平台显示名（`platform.<id>` 词条；目录外平台回落原始 id）。 */
  platformName(id: string): string
  /** 平台绑定指引（`platform.<id>.hint` 词条；目录外平台为空串）。 */
  platformHint(id: string): string
  /** 手动接入表单标题（`manualTitle.<id>` 词条；目录外平台回落通用词条）。 */
  manualTitle(id: string): string
  /** 手动接入按钮文案（`manualButton.<id>` 词条；目录外平台回落通用词条）。 */
  manualButton(id: string): string
  /** 平台专属词条（`prefix.<id>` 词条；未收录该平台时回落通用词条 `prefix`）。 */
  setupWord(id: string, prefix: 'setupQrHeading' | 'setupStep1' | 'setupStep2' | 'setupStep3' | 'stateFatal'): string
  /** 绑定表单主键字段标签（`field.<key>` 词条；目录外键回落原始键）。 */
  fieldLabel(key: string): string
  /** 状态轮询器工厂：随区块挂载创建、卸载释放（每次打开设置页立即拉取）。 */
  createStatus(): ImStatusPoller
  /** 扫码轮询器工厂：按平台的 setup 路由前缀创建（`platforms[].setup.route`）。 */
  createSetup(route: string): ImSetupPoller
  /** 提交绑定（写路由）；false 表示失败。 */
  bind(input: BindingInput): Promise<boolean>
  /** 解绑（写路由）；false 表示失败。 */
  unbind(id: string): Promise<boolean>
  /** 开启扫码 attempt（平台的 start 路由）；false 表示失败。 */
  startSetup(route: string, input: SetupStartInput): Promise<boolean>
  /** 取消扫码 attempt（平台的 cancel 路由）；false 表示失败。 */
  cancelSetup(route: string): Promise<boolean>
  /** 提交配对码（平台的 input 路由）；返回值区分格式拒绝、状态漂移与传输失败。 */
  submitSetupCode(route: string, input: { platform: string; code: string }): Promise<SetupSubmitOutcome>
  /** 手动绑定前的凭据校验（verify 路由，不落盘）。 */
  verify(input: { platform: string; appId: string; secret: string }): Promise<VerifyAnswerView>
  /** 保存机器人常用配置（upsert 更新，不需 secret）；false 表示失败。 */
  saveConfig(input: BotConfigInput): Promise<boolean>
  /** Host 原生目录选择；缺席为 undefined（隐藏「选择目录」按钮只留输入）。 */
  pickDirectory?: (() => Promise<string | null>) | undefined
  /** 渲染时判定目录选择服务是否就绪（服务晚于插件就绪时按渲染时刻读取）；缺席视为可用。 */
  canPickDirectory?: (() => boolean) | undefined
  /** 模型目录（展开模型行时读取一次）；undefined 表示读不到（只显示「跟随 DSH 默认」）。 */
  modelCatalog(): Promise<ModelCatalogFace | undefined>
  /** 智能体预设列表（挂载读取、失败后展开兜底重试）；undefined 表示读不到（只显示不可用）。 */
  agentPresets(): Promise<AgentPresetOption[] | undefined>
}

/** verify 的固定失败原因 → 词典键。 */
const VERIFY_REASON_KEYS: Record<VerifyReasonView, Parameters<TranslateNS<'yootun.im'>>[0]> = {
  invalid_credentials: 'verifyInvalidCredentials',
  bot_unavailable: 'verifyBotUnavailable',
  verify_failed: 'verifyFailed',
}

/** Built-in preset display keys carried by this section's dictionary; descriptions stay in the preset manager. */
const BUILTIN_PRESET_NAME_KEYS: Partial<Record<BuiltInPresetCopyKey, Parameters<TranslateNS<'yootun.im'>>[0]>> = {
  presetStandardName: 'presetStandardName',
  presetPtcName: 'presetPtcName',
  presetMinimalName: 'presetMinimalName',
  presetCordisName: 'presetCordisName',
}

/** 组合覆写的键集（与服务端 upsert 校验同集）。 */
const COMPOSITION_KEYS = ['agentPreset', 'provider', 'model', 'cwd'] as const

/** One composition-override key. */
type CompositionKey = (typeof COMPOSITION_KEYS)[number]

/**
 * Merge one edit into a bot's existing overrides: `set` carries the edited
 * values, `clear` names the overrides the edit withdraws (following the DSH
 * default), and the untouched keys keep the record's stored values — the
 * upsert body always carries the full set.
 * @param bot - the bot row with its stored overrides.
 * @param set - the edited values (known keys only, non-empty strings).
 * @param clear - the keys this edit clears.
 * @returns the complete override set to submit.
 */
function mergedComposition(bot: { composition?: BotCompositionOverridesView | undefined }, set: Partial<Record<CompositionKey, string>>, clear: readonly CompositionKey[]): BotCompositionOverridesView {
  const out: BotCompositionOverridesView = {}
  for (const key of COMPOSITION_KEYS) {
    if (clear.includes(key)) continue
    const value = key in set ? set[key] : bot.composition?.[key]
    if (value !== undefined) out[key] = value
  }
  return out
}

/**
 * The display name of one model selection: the catalog entry's name when the
 * directory carries it, the raw model id otherwise.
 * @param catalog - the model catalog, when it loaded.
 * @param provider - the provider route of the selection.
 * @param model - the model id of the selection.
 * @returns the display name.
 */
function modelDisplayName(catalog: ModelCatalogFace | undefined, provider: string, model: string): string {
  const entry = catalog?.groups.flatMap(group => group.models.map(item => ({ group: group.id, id: item.id, name: item.name })))
    .find(candidate => candidate.group === provider && candidate.id === model)
  return entry?.name ?? model
}

/**
 * The display name of one preset option: published metadata for authored rows,
 * or the shared built-in fold resolved through the active locale.
 * @param preset - the roster option.
 * @param t - the section's typed dictionary face.
 * @returns the display name.
 */
function agentPresetDisplayText(preset: AgentPresetOption, t: TranslateNS<'yootun.im'>): string {
  return presetDisplayText(preset, key => {
    const localeKey = BUILTIN_PRESET_NAME_KEYS[key]
    return localeKey === undefined ? key : t(localeKey)
  }).name
}

/**
 * The display name of one stored preset: its roster option when still listed,
 * the raw id otherwise.
 * @param presets - the preset options, when they loaded.
 * @param id - the stored preset id.
 * @param t - the section's typed dictionary face.
 * @returns the display name.
 */
function presetDisplayName(presets: AgentPresetOption[] | undefined, id: string, t: TranslateNS<'yootun.im'>): string {
  const preset = presets?.find(option => option.id === id)
  return preset !== undefined ? agentPresetDisplayText(preset, t) : id
}

/** One bot row's fields the config editor reads. */
type ConfigBot = {
  id: string
  platform: string
  label: string
  principal: string
  enabled: boolean
  /** The derived per-bot default directory; absent on an older server response. */
  defaultCwd?: string | undefined
  composition?: BotCompositionOverridesView | undefined
}

/** The bot targeted by the destructive unbind confirmation. */
interface PendingRemoval {
  /** The registry id sent to the delete route. */
  id: string
  /** The display name shown beside the platform. */
  label: string
  /** The platform display name. */
  platform: string
  /** The effective working directory preserved by unbinding. */
  cwd: string
}

/**
 * 「IM机器人」区块。平台 tab 取状态目录与 setup 能力表的并集（目录序）；接入
 * 动作按平台能力表渲染（支持 create 的平台给扫码按钮，其余只给手动接入）；
 * 机器人卡按 `bot.platform` 过滤当前平台，状态灯 5 态 + 停用态，非在线且启用
 * 的机器人显示原因行。所有固定文案走词典，平台相关词由 id 推导。
 * @param props - 注入面。
 * @returns the section.
 */
export function ImSection(props: ImSectionProps): ReactNode {
  const { t } = props
  // 轮询器随本区块的组件实例创建（挂载即拉取一次），卸载时释放；工厂由注入面
  // 提供，测试可注入受控替身。注册期共享实例会在区块关闭后被 dispose（轮询器
  // 定时停摆、可见性退订），再次打开设置页将永不再拉取——真机列表不刷新的根因。
  const [status] = useState(props.createStatus)
  const snapshot = useSyncExternalStore(status.subscribe, status.getSnapshot, status.getSnapshot)
  useEffect(() => () => { status.dispose() }, [status])
  const [activePlatform, setActivePlatform] = useState('')
  const [manualOpen, setManualOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [setupBusy, setSetupBusy] = useState(false)
  const [setupError, setSetupError] = useState(false)
  // 接入表单（要求接入名的平台）：客户名称草稿（非法草稿由「生成二维码」的
  // 禁用态拦截，服务端校验兜底）；配对码输入的草稿、提交中与就地错误。
  const [setupFormOpen, setSetupFormOpen] = useState(false)
  const [labelDraft, setLabelDraft] = useState('')
  const [codeDraft, setCodeDraft] = useState('')
  const [codeBusy, setCodeBusy] = useState(false)
  const [codeError, setCodeError] = useState<'format' | 'failed' | false>(false)
  // 解绑成功后的乐观移除：行先消失，refresh 落地的新快照不再携带该 id 时自然收敛。
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set())
  // 解绑确认：打开时冻结目标投影；确认提交中禁用关闭，失败保持打开就地报错。
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | undefined>()
  const [removing, setRemoving] = useState(false)
  const [removeError, setRemoveError] = useState(false)
  // 常用配置：一次只有一个展开的编辑器（卡 id + 字段）；工作区、模型与预设
  // 选择为草稿态，「保存」经 upsert 提交完整覆写集。
  const [configEditor, setConfigEditor] = useState<{ id: string; field: 'cwd' | 'model' | 'preset' } | undefined>()
  const [cwdDraft, setCwdDraft] = useState('')
  const [modelPick, setModelPick] = useState<'follow' | { provider: string; model: string } | undefined>()
  const [presetPick, setPresetPick] = useState<{ kind: 'follow' } | { kind: 'preset'; id: string } | undefined>()
  const [catalog, setCatalog] = useState<ModelCatalogFace | undefined>(undefined)
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [presets, setPresets] = useState<AgentPresetOption[] | undefined>(undefined)
  const [presetsLoading, setPresetsLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const formId = useId()

  const view = snapshot.ready && snapshot.view !== undefined ? snapshot.view : undefined
  const platforms = view?.platforms ?? []
  const allBots = view?.bots ?? []
  const bots = allBots.filter(bot => !removed.has(bot.id))

  // 平台 tab 的取值域：状态目录（目录序即平台序，含 setup 能力与 manual 声明）。
  const platformIds = platforms.map(entry => entry.id)
  const active = platformIds.includes(activePlatform) ? activePlatform : platformIds[0] ?? ''
  const platformBots = bots.filter(bot => bot.platform === active)
  const onlineCount = platformBots.filter(bot => bot.state === 'online').length

  // 待核对提示（F05）：卡片内提示按 bot id 关联；目标已删除的孤儿行与降级
  // 提示独立于机器人卡片，渲染在列表上方。孤儿行跟随当前平台 tab（与机器人
  // 列表同口径）；降级提示全局渲染。
  const cardHintsOf = (botId: string): BotVerificationKey[] => view === undefined ? [] : botVerificationKeys(view, botId)
  const orphans = view === undefined ? [] : orphanVerifications(view).filter(row => row.platform === active)
  const degraded = view?.bindingVerificationsDegraded === true

  /** 当前平台的目录条目（能力与绑定字段的数据源）。 */
  const activeEntry = platforms.find(entry => entry.id === active)
  /** 平台的绑定字段投影（状态目录缺席的平台不可手动绑定）。 */
  const manualFields = activeEntry?.fields
  /** 当前平台的扫码接入能力（状态路由 `platforms[].setup`；缺席无扫码）。 */
  const activeSetup: ImPlatformSetupView | undefined = activeEntry?.setup
  /** 扫码轮询器按平台路由创建：飞书路由为默认（挂载即可用），平台切换时重建。 */
  const desiredSetupRoute = activeSetup?.route ?? IM_SETUP_ROUTE_PATH
  const [setupState, setSetupState] = useState<{ route: string; poller: ImSetupPoller }>(() => ({ route: IM_SETUP_ROUTE_PATH, poller: props.createSetup(IM_SETUP_ROUTE_PATH) }))
  const setup = setupState.poller
  const setupSnapshot = useSyncExternalStore(setup.subscribe, setup.getSnapshot, setup.getSnapshot)
  useEffect(() => () => { setup.dispose() }, [setup])
  useEffect(() => {
    if (desiredSetupRoute === setupState.route) return
    setSetupState({ route: desiredSetupRoute, poller: props.createSetup(desiredSetupRoute) })
  }, [desiredSetupRoute, setupState.route, props.createSetup])

  const setupView = setupSnapshot.ready ? setupSnapshot.view : undefined
  const attempt = setupView?.attempt ?? null
  const attemptActive = attempt !== null && ACTIVE_SETUP_STATES.includes(attempt.state)

  /** 平台支持扫码创建（setup 能力带 create）。 */
  const scanSupported = activeSetup !== undefined && activeSetup.modes.includes('create')
  /** 接入前是否必须填显示名（要求接入名的平台先展开接入表单）。 */
  const labelRequired = activeSetup?.label === 'required'
  // 平台支持 setup（出现在状态目录的 setup 字段）即支持手动绑定前的 verify 校验。
  const verifySupported = (platformId: string): boolean =>
    platforms.some(entry => entry.id === platformId && entry.setup !== undefined)
  const repairSupported = (platformId: string): boolean =>
    (platforms.find(entry => entry.id === platformId)?.setup?.modes ?? []).includes('repair')
  /** 平台是否提供手动绑定表单（状态目录 `manual`）。 */
  const manualSupported = activeEntry?.manual === true && manualFields !== undefined

  const activeAttempt = attempt !== null && attempt.platform === active ? attempt : null
  const attemptInView = activeAttempt !== null && attemptActive
  const remaining = activeAttempt !== null && attemptInView && activeAttempt.remainingSeconds !== undefined
    ? remainingCopy(activeAttempt.remainingSeconds)
    : undefined

  /** Switch the platform tab: the manual form, the setup form and their drafts reset with it. */
  const switchPlatform = (next: string): void => {
    setActivePlatform(next)
    setManualOpen(false)
    setSetupFormOpen(false)
    setLabelDraft('')
    setValues({})
    setError('')
  }

  // 扫码 attempt 进入 succeeded 时机器人列表已在服务端落盘：主动拉一次状态。
  // 终态只报一次（快照停留在 succeeded 期间不重复 refresh）。
  const succeededSeen = useRef(false)
  useEffect(() => {
    if (attempt?.state === 'succeeded') {
      if (!succeededSeen.current) {
        succeededSeen.current = true
        status.refresh()
      }
      return
    }
    succeededSeen.current = false
  }, [attempt?.state, status])

  // 快照收敛：refresh 落地后已不在服务端数据里的乐观移除 id 随之清掉。
  useEffect(() => {
    const latest = snapshot.ready && snapshot.view !== undefined ? snapshot.view.bots : []
    setRemoved((current) => {
      if (current.size === 0) return current
      const next = new Set([...current].filter(id => latest.some(bot => bot.id === id)))
      return next.size === current.size ? current : next
    })
  }, [snapshot])

  // 目录挂载即各读一次：模型目录用于跟随默认显示名；预设列表用于行显示与
  // 选择列表。读不到时分别回落到模型 id 与不可用提示。
  const loadCatalog = (): void => {
    if (catalogLoading) return
    setCatalogLoading(true)
    void props.modelCatalog().then((face) => {
      setCatalog(face)
      setCatalogLoading(false)
    })
  }
  useEffect(() => { loadCatalog() }, [])
  const loadPresets = (): void => {
    if (presetsLoading) return
    setPresetsLoading(true)
    void props.agentPresets().then((options) => {
      setPresets(options)
      setPresetsLoading(false)
    })
  }
  useEffect(() => { loadPresets() }, [])
  const workspaceDir = snapshot.ready && snapshot.view !== undefined ? snapshot.view.workspaceDir : undefined
  /** 机器人卡列表容器（成功移除触发行后，焦点落到这个仍然存在的容器）。 */
  const botListRef = useRef<HTMLDivElement | null>(null)
  /** 解绑触发按钮所在的卡片；取消后 Modal 恢复其中的触发按钮。 */
  const removeTriggerRef = useRef<HTMLElement | null>(null)
  const defaultModelName = catalog?.default === undefined
    ? undefined
    : modelDisplayName(catalog, catalog.default.provider, catalog.default.model)

  /**
   * Project one bot's effective working directory: its explicit override wins,
   * then the derived per-bot default, then the legacy top-level workspace root.
   * @param bot - the bot row.
   * @returns the absolute path, or `undefined` when an old response omits all roots.
   */
  const effectiveCwd = (bot: ConfigBot): string | undefined => bot.composition?.cwd ?? bot.defaultCwd ?? workspaceDir

  /** Open one card's config editor, seeding the drafts from its stored values. */
  const openConfig = (bot: ConfigBot, field: 'cwd' | 'model' | 'preset'): void => {
    setConfigEditor({ id: bot.id, field })
    setCwdDraft(effectiveCwd(bot) ?? '')
    setModelPick(bot.composition?.provider !== undefined && bot.composition?.model !== undefined
      ? { provider: bot.composition.provider, model: bot.composition.model }
      : 'follow')
    setPresetPick(bot.composition?.agentPreset !== undefined
      ? { kind: 'preset', id: bot.composition.agentPreset }
      : { kind: 'follow' })
    setSaveError(false)
    if (catalog === undefined) loadCatalog()
    if (presets === undefined) loadPresets()
  }

  const closeConfig = (): void => {
    setConfigEditor(undefined)
    setSaveError(false)
  }

  /** Pick one directory via the native chooser; the draft keeps the current value on cancel. */
  const pickDirectory = async (): Promise<void> => {
    const picked = await props.pickDirectory?.()
    if (picked !== null && picked !== undefined) setCwdDraft(picked)
  }

  /**
   * Save one card's edited config field: the upsert body carries the current
   * row values (label / enabled / principal) plus the full override set with
   * only the edited field patched.
   */
  const saveConfig = async (bot: ConfigBot): Promise<void> => {
    if (configEditor === undefined || configEditor.id !== bot.id || saving) return
    const principalKey = platforms.find(entry => entry.id === bot.platform)?.fields.find(field => !field.secret)?.key
    if (principalKey === undefined) return
    setSaving(true)
    setSaveError(false)
    try {
      // 工作区：空值或与默认目录同值即不覆写（清 cwd 键）；模型：选具体模型写
      // provider + model 两键，选「跟随」清掉两键；预设：选具体 preset 写
      // agentPreset 一键，选「跟随」清掉该键。其余键保留记录既有覆写。
      const cwdValue = cwdDraft.trim()
      const [set, clear]: [Partial<Record<CompositionKey, string>>, readonly CompositionKey[]] = configEditor.field === 'cwd'
        ? (cwdValue === '' || cwdValue === (bot.defaultCwd ?? workspaceDir) ? [{}, ['cwd']] : [{ cwd: cwdValue }, []])
        : configEditor.field === 'model'
          ? (modelPick === 'follow' || modelPick === undefined
            ? [{}, ['provider', 'model']]
            : [{ provider: modelPick.provider, model: modelPick.model }, []])
          : (presetPick === undefined || presetPick.kind === 'follow'
            ? [{}, ['agentPreset']]
            : [{ agentPreset: presetPick.id }, []])
      if (await props.saveConfig({
        id: bot.id,
        platform: bot.platform,
        principalKey,
        principalValue: bot.principal,
        label: bot.label,
        enabled: bot.enabled,
        composition: mergedComposition(bot, set, clear),
      })) {
        // 覆写已落盘：拉一次状态（行的 composition 显示值随之更新）。
        status.refresh()
        closeConfig()
      } else {
        setSaveError(true)
      }
    } catch {
      setSaveError(true)
    } finally {
      setSaving(false)
    }
  }

  const submit = async (): Promise<void> => {
    if (busy || manualFields === undefined) return
    const principal = manualFields.find(field => !field.secret)
    const secret = manualFields.find(field => field.secret)
    const principalValue = principal === undefined ? '' : (values[principal.key] ?? '').trim()
    const secretValue = secret === undefined ? '' : (values[secret.key] ?? '').trim()
    if (principal === undefined || principalValue.length === 0 || secretValue.length === 0) return
    setBusy(true)
    setError('')
    try {
      // 校验先行（不落盘）：支持 verify 的平台凭据错误就地显示原因，且不进入绑定。
      let label: string | undefined
      if (verifySupported(active)) {
        const answer = await props.verify({ platform: active, appId: principalValue, secret: secretValue })
        if (!answer.valid) {
          setError(t(VERIFY_REASON_KEYS[answer.reason ?? 'verify_failed']))
          return
        }
        // 与扫码路径同一 label 口径：verify 返回的应用名非空时用作显示名，
        // 否则沿用服务端缺省（主键值）。
        if (answer.name) label = answer.name
      }
      if (!await props.bind({
        platform: active,
        principalKey: principal.key,
        principalValue,
        secret: secretValue,
        ...(label !== undefined ? { label } : {}),
      })) {
        setError(t('bindError'))
        return
      }
      // 绑定已落盘：主动拉一次列表（轮询周期最长 5 秒，不等下一次 tick）。
      status.refresh()
      setManualOpen(false)
      setValues({})
    } catch {
      setError(t('bindError'))
    } finally {
      setBusy(false)
    }
  }

  /**
   * Open the destructive confirmation and remember the card's trigger so the
   * official modal can restore focus when the user cancels.
   * @param bot - the bot targeted by the card's unbind button.
   * @param event - the button click that opened the dialog.
   */
  const openRemoval = (bot: ConfigBot, event: MouseEvent<HTMLButtonElement>): void => {
    const cwd = effectiveCwd(bot)
    if (cwd === undefined) return
    removeTriggerRef.current = event.currentTarget
    setRemoveError(false)
    setPendingRemoval({ id: bot.id, label: bot.label, platform: props.platformName(bot.platform), cwd })
  }

  /** Close the confirmation while it is not submitting and clear its transient error. */
  const closeRemoval = (): void => {
    if (removing) return
    removeTriggerRef.current?.focus()
    setPendingRemoval(undefined)
    setRemoveError(false)
  }

  /**
   * Confirm the pending removal: the same unbind face performs the request, the
   * row is optimistically removed only after success, and focus moves to the list
   * container when the trigger card disappears.
   */
  const confirmRemoval = async (): Promise<void> => {
    const target = pendingRemoval
    if (target === undefined || removing) return
    setRemoving(true)
    setRemoveError(false)
    try {
      if (await props.unbind(target.id)) {
        // 服务端已删除：行立即消失（乐观移除），再拉一次快照收敛。
        setPendingRemoval(undefined)
        setRemoved(current => new Set(current).add(target.id))
        status.refresh()
        botListRef.current?.focus()
      } else {
        setRemoveError(true)
      }
    } catch {
      setRemoveError(true)
    } finally {
      setRemoving(false)
    }
  }

  /** 平台的 setup 路由前缀（动作与 poller 共用；目录缺席时动作不可达）。 */
  const setupRoute = activeSetup?.route ?? IM_SETUP_ROUTE_PATH

  /**
   * Begin a create attempt. Platforms that require a display name open the
   * inline form instead of starting (the label rides the start call).
   */
  const beginScan = (): void => {
    if (labelRequired) {
      setSetupFormOpen(true)
      return
    }
    void startScan()
  }

  const startScan = async (): Promise<void> => {
    if (setupBusy) return
    setSetupBusy(true)
    setSetupError(false)
    try {
      // 要求接入名的平台在这里提交客户名称（非法草稿已被按钮禁用态拦截）。
      const label = labelRequired ? validateSetupLabel(labelDraft) : undefined
      const input: SetupStartInput = label === undefined
        ? { platform: active, mode: 'create' }
        : { platform: active, mode: 'create', label }
      if (!await props.startSetup(setupRoute, input)) setSetupError(true)
      else {
        setSetupFormOpen(false)
        setLabelDraft('')
      }
    } catch {
      setSetupError(true)
    } finally {
      setSetupBusy(false)
    }
    setup.refresh()
  }

  const startRepair = async (bot: { platform: string; principal: string }): Promise<void> => {
    if (setupBusy) return
    const route = platforms.find(entry => entry.id === bot.platform)?.setup?.route
    if (route === undefined) return
    setSetupBusy(true)
    setSetupError(false)
    try {
      if (!await props.startSetup(route, { platform: bot.platform, mode: 'repair', appId: bot.principal })) setSetupError(true)
    } catch {
      setSetupError(true)
    } finally {
      setSetupBusy(false)
    }
    setup.refresh()
  }

  const cancelScan = async (): Promise<void> => {
    if (setupBusy) return
    setSetupBusy(true)
    setSetupError(false)
    try {
      if (!await props.cancelSetup(setupRoute)) setSetupError(true)
    } catch {
      setSetupError(true)
    } finally {
      setSetupBusy(false)
    }
    setup.refresh()
  }

  /** Submit the pairing code of an awaiting attempt; the copy follows the outcome. */
  const submitCode = async (): Promise<void> => {
    if (codeBusy) return
    const code = validateVerifyCodeDraft(codeDraft)
    if (code === undefined) {
      setCodeError('format')
      return
    }
    setCodeBusy(true)
    setCodeError(false)
    try {
      const outcome = await props.submitSetupCode(setupRoute, { platform: active, code })
      // 400 = 服务端格式拒绝（同规则预检的兜底提示）；409 / 不可达 = 状态已变
      // 或路由不可用，通用失败文案（轮询会刷新出真实状态）。
      setCodeError(outcome === 'ok' ? false : outcome === 'invalid' ? 'format' : 'failed')
      if (outcome === 'ok') setCodeDraft('')
    } catch {
      setCodeError('failed')
    } finally {
      setCodeBusy(false)
    }
    setup.refresh()
  }

  /** 右向 chevron（收起行）。 */
  const chevron = (
    <svg aria-hidden="true" className={css.configChevron} viewBox="0 0 16 16" fill="none">
      <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
  /** 选中对勾（模型列表选中项）。 */
  const check = (
    <svg aria-hidden="true" className={css.configCheck} viewBox="0 0 16 16" fill="none">
      <path d="M3.5 8.5l3 3 6-6.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )

  /**
   * One bot card's config block: the workspace row (effective cwd; the editor
   * offers the input plus the native chooser when the service is present) and
   * the model row (follow-the-DSH-default or one catalog model).
   * @param bot - the card's bot row.
   * @returns the block, or `null` when the platform has no principal field.
   */
  const configBlock = (bot: ConfigBot): ReactNode => {
    const editing = configEditor !== undefined && configEditor.id === bot.id
    const overrides = bot.composition
    const editorButtons = (
      <div className={css.configEditorButtons}>
        <Button size="sm" variant="ghost" disabled={saving} onClick={closeConfig}>{t('setupCancel')}</Button>
        <Button size="sm" variant="primary" disabled={saving} onClick={() => { void saveConfig(bot) }}>
          {saving ? t('configSaving') : t('configSave')}
        </Button>
      </div>
    )
    const workspaceValue = effectiveCwd(bot)
    return (
      <div className={css.config}>
        <div className={css.configLabel}>{t('configTitle')}</div>
        {workspaceValue !== undefined
          ? (
              <div>
                {editing && configEditor?.field === 'cwd'
                  ? (
                      <div className={css.configEditor}>
                        <div className={css.field}>
                          <label htmlFor={`${formId}-cwd-${bot.id}`}>{t('configWorkspace')}</label>
                          <Input
                            id={`${formId}-cwd-${bot.id}`}
                            className={css.fieldInput ?? ''}
                            type="text"
                            autoComplete="off"
                            value={cwdDraft}
                            disabled={saving}
                            onChange={(event) => {
                              const entered = event.currentTarget.value
                              setCwdDraft(entered)
                            }}
                          />
                          {props.pickDirectory !== undefined && (props.canPickDirectory?.() ?? true)
                            ? <Button size="sm" variant="outline" disabled={saving} onClick={() => { void pickDirectory() }}>{t('configPickDirectory')}</Button>
                            : null}
                        </div>
                        {editorButtons}
                      </div>
                    )
                  : (
                      <button type="button" className={css.configRow} onClick={() => { openConfig(bot, 'cwd') }}>
                        <span className={css.configKey}>{t('configWorkspace')}</span>
                        <span className={css.configValue}>
                          {overrides?.cwd === undefined
                            ? <em className={css.configValueMuted}>{t('configFollowDefault')} · </em>
                            : null}
                          <span className={css.configValuePath}>{workspaceValue}</span>
                          {chevron}
                        </span>
                      </button>
                    )}
              </div>
            )
          : null}
        <div>
          {editing && configEditor?.field === 'model'
            ? (
                <div className={css.configEditor}>
                  <div className={css.configLabel}>{t('configModel')}</div>
                  {catalog === undefined
                    ? <p className={css.hint}>{catalogLoading ? t('configModelLoading') : t('configModelUnavailable')}</p>
                    : (
                        <div className={css.configList} role="listbox" aria-label={t('configModel')}>
                          <button
                            type="button"
                            role="option"
                            aria-selected={modelPick === 'follow'}
                            className={css.configOption}
                            onClick={() => { setModelPick('follow') }}
                          >
                            <span className={css.configOptionKey}>{t('configFollowDefault')}</span>
                            <span className={css.configOptionValue}>
                              {defaultModelName !== undefined ? <em className={css.configValueMuted}>{defaultModelName}</em> : null}
                              {modelPick === 'follow' ? check : null}
                            </span>
                          </button>
                          {catalog.groups.flatMap(group => group.models.map(model => {
                            const selected = modelPick !== 'follow' && modelPick !== undefined
                              && modelPick.provider === group.id && modelPick.model === model.id
                            return (
                              <button
                                key={`${group.id}:${model.id}`}
                                type="button"
                                role="option"
                                aria-selected={selected}
                                className={css.configOption}
                                onClick={() => { setModelPick({ provider: group.id, model: model.id }) }}
                              >
                                <span className={css.configOptionKey}>{model.name}</span>
                                <span className={css.configOptionValue}>
                                  <em className={css.configValueMuted}>{group.name}</em>
                                  {selected ? check : null}
                                </span>
                              </button>
                            )
                          }))}
                        </div>
                      )}
                  {editorButtons}
                </div>
              )
            : (
                <button type="button" className={css.configRow} onClick={() => { openConfig(bot, 'model') }}>
                  <span className={css.configKey}>{t('configModel')}</span>
                  <span className={css.configValue}>
                    {overrides?.model !== undefined
                      ? (
                          <>
                            <span className={css.configValuePath}>
                              {modelDisplayName(catalog, overrides.provider ?? '', overrides.model)}
                            </span>
                            {chevron}
                          </>
                        )
                      : (
                          <>
                            <em className={css.configValueMuted}>
                              {defaultModelName !== undefined ? `${t('configFollowDefault')} · ${defaultModelName}` : t('configFollowDefault')}
                            </em>
                            {chevron}
                          </>
                        )}
                  </span>
                </button>
              )}
        </div>
        <div>
          {editing && configEditor?.field === 'preset'
            ? (
                <div className={css.configEditor}>
                  <div className={css.configLabel}>{t('configPreset')}</div>
                  {presets === undefined
                    ? <p className={css.hint}>{presetsLoading ? t('configPresetLoading') : t('configPresetUnavailable')}</p>
                    : (
                        <div className={css.configList} role="listbox" aria-label={t('configPreset')}>
                          <button
                            type="button"
                            role="option"
                            aria-selected={presetPick?.kind === 'follow'}
                            className={css.configOption}
                            onClick={() => { setPresetPick({ kind: 'follow' }) }}
                          >
                            <span className={css.configOptionKey}>{t('configFollowDefault')}</span>
                            <span className={css.configOptionValue}>{presetPick?.kind === 'follow' ? check : null}</span>
                          </button>
                          {presets.map(preset => (
                            <button
                              key={preset.id}
                              type="button"
                              role="option"
                              aria-selected={presetPick?.kind === 'preset' && presetPick.id === preset.id}
                              className={css.configOption}
                              onClick={() => { setPresetPick({ kind: 'preset', id: preset.id }) }}
                            >
                              <span className={css.configOptionKey}>{agentPresetDisplayText(preset, t)}</span>
                              <span className={css.configOptionValue}>{presetPick?.kind === 'preset' && presetPick.id === preset.id ? check : null}</span>
                            </button>
                          ))}
                        </div>
                      )}
                  {editorButtons}
                </div>
              )
            : (
                <button type="button" className={css.configRow} onClick={() => { openConfig(bot, 'preset') }}>
                  <span className={css.configKey}>{t('configPreset')}</span>
                  <span className={css.configValue}>
                    {overrides?.agentPreset !== undefined
                      ? (
                          <>
                            <span className={css.configValuePath}>
                              {presetDisplayName(presets, overrides.agentPreset, t)}
                            </span>
                            {chevron}
                          </>
                        )
                      : (
                          <>
                            <em className={css.configValueMuted}>{t('configFollowDefault')}</em>
                            {chevron}
                          </>
                        )}
                  </span>
                </button>
              )}
        </div>
      </div>
    )
  }

  /** 平台 tab 的 glyph；目录外平台回落 undefined（tab 渲染文字占位）。 */
  const glyphOf = (platformId: string): ReactNode | undefined => platformGlyph(platformId)

  const manualForm = manualOpen && manualFields !== undefined
    ? (
        <div className={css.form}>
          <div className={css.formLabel}>{props.manualTitle(active)}</div>
          <p className={css.hint}>{props.platformHint(active)}</p>
          {manualFields.map(field => (
            <div key={field.key} className={css.field}>
              <label htmlFor={`${formId}-${field.key}`}>{field.secret ? t('secret') : props.fieldLabel(field.key)}</label>
              <Input
                id={`${formId}-${field.key}`}
                className={css.fieldInput ?? ''}
                type={field.secret ? 'password' : 'text'}
                autoComplete="off"
                value={values[field.key] ?? ''}
                disabled={busy}
                placeholder={field.secret ? t('secretPlaceholder') : t('principalPlaceholder')}
                onChange={(event) => {
                  // 先取值再入 state：React 对 reducer 做急切求值，事件对象此后即失效。
                  const entered = event.currentTarget.value
                  setValues(current => ({ ...current, [field.key]: entered }))
                }}
              />
            </div>
          ))}
          {error.length > 0 ? <p className={css.notice} role="alert">{error}</p> : null}
          <div className={css.formButtons}>
            <Button size="md" variant="ghost" disabled={busy} onClick={() => { setManualOpen(false); setValues({}); setError('') }}>
              {t('setupCancel')}
            </Button>
            <Button
              size="md"
              variant="primary"
              disabled={busy
                || (values[manualFields.find(field => !field.secret)?.key ?? ''] ?? '').trim().length === 0
                || (values[manualFields.find(field => field.secret)?.key ?? ''] ?? '').trim().length === 0}
              onClick={() => { void submit() }}
            >
              {busy ? t('binding') : t('bind')}
            </Button>
          </div>
        </div>
      )
    : null

  // 接入表单（要求接入名的平台）：填客户名称后生成二维码；名称非法时按钮
  // 禁用（非法内容带控制字符 / 超长时输入照常，提交前校验就地报错）。
  const setupForm = setupFormOpen && labelRequired
    ? (
        <div className={css.form}>
          <div className={css.formLabel}>{t('setupFormTitle')}</div>
          <p className={css.hint}>{props.platformHint(active)}</p>
          <div className={css.field}>
            <label htmlFor={`${formId}-setup-label`}>{t('setupLabel')}</label>
            <Input
              id={`${formId}-setup-label`}
              className={css.fieldInput ?? ''}
              type="text"
              autoComplete="off"
              value={labelDraft}
              disabled={setupBusy}
              placeholder={t('setupLabelPlaceholder')}
              onChange={(event) => {
                // 先取值再入 state：React 对 reducer 做急切求值，事件对象此后即失效。
                const entered = event.currentTarget.value
                setLabelDraft(entered)
              }}
            />
          </div>
          <p className={css.hint}>{t('setupLabelHint')}</p>
          <div className={css.formButtons}>
            <Button
              size="md"
              variant="ghost"
              disabled={setupBusy}
              onClick={() => { setSetupFormOpen(false); setLabelDraft('') }}
            >
              {t('setupCancel')}
            </Button>
            <Button
              size="md"
              variant="primary"
              disabled={setupBusy || validateSetupLabel(labelDraft) === undefined}
              onClick={() => { void startScan() }}
            >
              {setupBusy ? t('setupScanStarting') : t('setupGenerateQr')}
            </Button>
          </div>
        </div>
      )
    : null

  const scanPanel = attemptInView && activeAttempt !== null
    ? (
        <div className={css.form}>
          <div className={css.qr}>
            {activeAttempt.qrUrl !== undefined
              ? (
                  <div className={css.qrBox}>
                    <QRCodeSVG value={activeAttempt.qrUrl} size={152} marginSize={0} />
                  </div>
                )
              : null}
            <div>
              <p className={css.qrHeading}>
                {activeAttempt.label !== undefined && activeAttempt.label.length > 0
                  ? t('setupQrHeadingWithLabel', { label: activeAttempt.label })
                  : props.setupWord(active, 'setupQrHeading')}
              </p>
              <ol className={css.steps}>
                <li>{props.setupWord(active, 'setupStep1')}</li>
                <li>{props.setupWord(active, 'setupStep2')}</li>
                <li>{props.setupWord(active, 'setupStep3')}</li>
              </ol>
              {remaining !== undefined ? <div className={css.qrRemaining}>{t(remaining.key, remaining.params)}</div> : null}
              {activeAttempt.detail === 'scanned' ? <div className={css.qrRemaining} role="status">{t('setupStateScanned')}</div> : null}
              {activeAttempt.state === 'awaiting_input'
                ? (
                    <div>
                      <div className={css.field}>
                        <label htmlFor={`${formId}-verify-code`}>{t('setupVerifyCodeLabel')}</label>
                        <Input
                          id={`${formId}-verify-code`}
                          className={css.fieldInput ?? ''}
                          type="text"
                          inputMode="numeric"
                          autoComplete="off"
                          value={codeDraft}
                          disabled={codeBusy}
                          placeholder={t('setupVerifyCodePlaceholder')}
                          onChange={(event) => {
                            // 先取值再入 state：React 对 reducer 做急切求值，事件对象此后即失效。
                            const entered = event.currentTarget.value
                            setCodeDraft(entered)
                            setCodeError(false)
                          }}
                        />
                      </div>
                      <p className={css.hint}>{t('setupVerifyCodeHint')}</p>
                      {codeError === 'format' ? <p className={css.notice} role="alert">{t('setupVerifyCodeInvalid')}</p> : null}
                      {codeError === 'failed' ? <p className={css.notice} role="alert">{t('setupFailed')}</p> : null}
                      <div className={css.formButtons}>
                        <Button size="md" variant="ghost" disabled={setupBusy} onClick={() => { void cancelScan() }}>
                          {setupBusy ? t('setupCancelling') : t('setupCancel')}
                        </Button>
                        <Button size="md" variant="primary" disabled={codeBusy} onClick={() => { void submitCode() }}>
                          {codeBusy ? t('setupVerifyCodeSubmitting') : t('setupVerifyCodeSubmit')}
                        </Button>
                      </div>
                    </div>
                  )
                : (
                    <div className={css.actions}>
                      <Button size="md" variant="ghost" disabled={setupBusy} onClick={() => { void cancelScan() }}>
                        {setupBusy ? t('setupCancelling') : t('setupCancel')}
                      </Button>
                      {activeAttempt.qrUrl !== undefined
                        ? <a className={css.qrLink} href={activeAttempt.qrUrl} target="_blank" rel="noreferrer">{t('setupQrOpen')}</a>
                        : <Button size="md" variant="ghost" disabled>{t('setupQrOpen')}</Button>}
                    </div>
                  )}
            </div>
          </div>
        </div>
      )
    : null

  const terminalState = activeAttempt !== null && !attemptInView
    ? <p className={css.attemptState} role="status">{t(setupStatePresentation(activeAttempt))}</p>
    : null

  const actionRow = attemptInView
    ? null
    : (
        <div className={css.actions}>
          {scanSupported
            ? (
                <Button size="md" variant="primary" disabled={setupBusy} onClick={beginScan}>
                  {setupBusy ? t('setupScanStarting') : t('setupScanCreate')}
                </Button>
              )
            : null}
          {manualSupported
            ? (
                <Button size="md" variant="outline" disabled={setupBusy} onClick={() => { setManualOpen(true); setError('') }}>
                  {props.manualButton(active)}
                </Button>
              )
            : null}
        </div>
      )

  const emptyCard = manualOpen || setupFormOpen || attemptInView
    ? null
    : (
        <div className={css.empty}>
          <span aria-hidden="true" className={`${css.logo} ${css.logoLg}`}>
            {glyphOf(active) ?? props.platformName(active).charAt(0).toUpperCase()}
          </span>
          <p className={css.emptyTitle}>{t('noBots')}</p>
          <p className={css.emptyHint}>{props.platformHint(active)}</p>
          <div className={css.actions}>
            {scanSupported
              ? (
                  <Button size="sm" variant="primary" disabled={setupBusy} onClick={beginScan}>
                    {setupBusy ? t('setupScanStarting') : t('setupScanCreate')}
                  </Button>
                )
              : null}
            {manualSupported
              ? (
                  <Button size="sm" variant="outline" disabled={setupBusy} onClick={() => { setManualOpen(true); setError('') }}>
                    {props.manualButton(active)}
                  </Button>
                )
              : null}
          </div>
        </div>
      )

  return (
    <section className={css.section}>
      <h2 className={css.sectionTitle}>{t('nav')}</h2>
      <p className={css.intro}>{t('sectionIntro')}</p>

      {platformIds.length > 0
        ? (
            <div className={css.platformRow}>
              <PlatformTabs
                id={`${formId}-platform`}
                value={active}
                label={t('platformSwitch')}
                options={platformIds.map(platformId => ({
                  value: platformId,
                  label: props.platformName(platformId),
                  count: bots.filter(bot => bot.platform === platformId).length,
                  glyph: glyphOf(platformId),
                }))}
                onChange={switchPlatform}
              />
              <span className={css.onlineCount}>{t('onlineCount', { online: onlineCount, total: platformBots.length })}</span>
            </div>
          )
        : null}

      {actionRow}
      {setupForm}
      {manualForm}
      {scanPanel}
      {terminalState}
      {setupError ? <p className={css.notice} role="alert">{t('setupFailed')}</p> : null}
      {/* 解绑 / 绑定失败而手动表单未打开时，错误在列表上方就地显示（表单打开时
          表单内已有同一 error 的渲染）。 */}
      {error.length > 0 && !manualOpen ? <p className={css.notice} role="alert">{error}</p> : null}

      {/* 待核对提示（F05）：孤儿行与降级提示独立于机器人卡片——目标记录已删除
          的核对结果不能因为没有卡片而不提示，也不把异常伪装成离线或保存失败。 */}
      {degraded ? <p className={css.notice} role="status">{t('verifyDegraded')}</p> : null}
      {orphans.map(row => (
        <p key={`${row.platform}:${row.action}:${row.recordedAt}`} className={css.notice} role="status">
          {t(orphanVerificationKey(row), { platform: props.platformName(row.platform) })}
        </p>
      ))}

      {/* 标题与它下方的内容一致：平台没有机器人且空态卡被隐藏（接入表单打开
          或 attempt 进行中）时不渲染孤立的标题；未就绪、加载失败、有机器人时照常。 */}
      {!(snapshot.ready && snapshot.view !== undefined && platformBots.length === 0 && (manualOpen || setupFormOpen || attemptInView))
        ? (
            <div className={css.listLabel}>
              {t('listTitle')}
              <span className={css.listHelp} role="img" aria-label={t('listHelp')} title={t('listHelp')}>?</span>
            </div>
          )
        : null}
      {!snapshot.ready
        ? null
        : snapshot.view === undefined
          ? <p className={css.notice} role="alert">{t('notLoaded')}</p>
          : (
              <div
                ref={botListRef}
                id={`${formId}-${active}-panel`}
                role="tabpanel"
                tabIndex={-1}
                aria-labelledby={`${formId}-${active}`}
              >
                {platformBots.length === 0
                  ? emptyCard
                  : (
                      <ul className={css.list}>
                        {platformBots.map((bot) => {
                          const presentation = botStatusPresentation(bot)
                          const repairable = repairSupported(bot.platform)
                          return (
                            <li key={bot.id} className={css.card}>
                              <div className={css.cardIdentity}>
                                <span aria-hidden="true" className={`${css.logo} ${css.logoLg}`}>
                                  {glyphOf(bot.platform) ?? props.platformName(bot.platform).charAt(0).toUpperCase()}
                                </span>
                                <div className={css.cardText}>
                                  <div className={css.cardName}>{bot.label}</div>
                                  <div className={css.cardPrincipal}>{maskPrincipal(bot.principal)}</div>
                                </div>
                                <div className={css.cardHeadline}>
                                  <span className={css.cardState}>
                                    <StateDot state={presentation.dot} />
                                    {presentation.key === 'stateFatal'
                                      ? props.setupWord(bot.platform, 'stateFatal')
                                      : t(presentation.key)}
                                  </span>
                                </div>
                              </div>
                              {bot.enabled && bot.state !== 'online' && bot.reason !== undefined
                                ? (
                                    <div className={css.reason}>
                                      <b>{t('reasonPrefix')}</b>
                                      {' '}
                                      {bot.reason}
                                    </div>
                                  )
                                : null}
                              {cardHintsOf(bot.id).map(key => (
                                <p key={key} className={css.hint} role="status">{t(key)}</p>
                              ))}
                              {platforms.find(entry => entry.id === bot.platform)?.fields.some(field => !field.secret) === true
                                ? configBlock(bot)
                                : null}
                              {saveError && configEditor?.id === bot.id ? <p className={css.notice} role="alert">{t('configSaveError')}</p> : null}
                              <div className={css.cardTools}>
                                {repairable
                                  ? (
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={setupBusy || attemptActive}
                                        onClick={() => { void startRepair(bot) }}
                                      >
                                        {t('setupRepair')}
                                      </Button>
                                    )
                                  : null}
                                <Button size="sm" variant="ghost" disabled={removing} onClick={(event) => { openRemoval(bot, event) }}>
                                  {t('unbind')}
                                </Button>
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    )}
              </div>
            )}
      {pendingRemoval !== undefined
        ? (
            <Modal
              open
              onClose={closeRemoval}
              title={t('unbindDialogTitle')}
              closeLabel={t('setupCancel')}
              footer={(
                <div className={css.dialogActions}>
                  <Button variant="ghost" size="sm" data-modal-autofocus disabled={removing} onClick={closeRemoval}>
                    {t('setupCancel')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className={css.dangerConfirm}
                    disabled={removing}
                    aria-busy={removing || undefined}
                    onClick={() => { void confirmRemoval() }}
                  >
                    {removing ? t('unbinding') : t('unbind')}
                  </Button>
                </div>
              )}
            >
              <p className={css.dialogDescription}>
                {t('unbindDialogDescription', { label: pendingRemoval.label, platform: pendingRemoval.platform })}
              </p>
              <div className={css.dialogPath}>
                <span className={css.dialogPathLabel}>{t('unbindDialogWorkspace')}</span>
                <span className={css.dialogPathValue}>{pendingRemoval.cwd}</span>
              </div>
              {removeError ? <p className={css.notice} role="alert">{t('unbindError')}</p> : null}
            </Modal>
          )
        : null}
    </section>
  )
}
