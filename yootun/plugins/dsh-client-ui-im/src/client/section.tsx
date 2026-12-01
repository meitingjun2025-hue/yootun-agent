/**
 * 设置页「消息渠道」区块：平台 tab（飞书 / 企业微信）+ 按平台的接入动作 +
 * 机器人设置卡（logo 头像、脱敏 principal、状态灯、原因行、补权限 / 解绑）+
 * 平台空态。手动接入表单内联展开（字段按状态路由 `platforms` 投影，支持
 * verify 的平台提交前先校验）；扫码面板在 attempt 活动期间内联替换动作条，
 * `succeeded` 后收起并刷新列表。当前平台之外的机器人不显示。
 */
import { useId, useSyncExternalStore, useEffect, useRef, useState, type ReactNode } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { Button, Input, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  botStatusPresentation, maskPrincipal, remainingCopy, setupStatePresentation,
  type ImSetupPoller, type ImStatusPoller,
} from './status.ts'
import { platformGlyph } from './platform-art.tsx'
import { PlatformTabs } from './platform-tabs.tsx'
import type { BindingInput, SetupStartInput, VerifyAnswerView, VerifyReasonView } from './routes.ts'
import css from './im.module.css'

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
  /** 绑定表单主键字段标签（`field.<key>` 词条；目录外键回落原始键）。 */
  fieldLabel(key: string): string
  /** 状态轮询器工厂：随区块挂载创建、卸载释放（每次打开设置页立即拉取）。 */
  createStatus(): ImStatusPoller
  /** 扫码轮询器工厂：随区块挂载创建、卸载释放。 */
  createSetup(): ImSetupPoller
  /** 提交绑定（写路由）；false 表示失败。 */
  bind(input: BindingInput): Promise<boolean>
  /** 解绑（写路由）；false 表示失败。 */
  unbind(id: string): Promise<boolean>
  /** 开启扫码 attempt（start 路由）；false 表示失败。 */
  startSetup(input: SetupStartInput): Promise<boolean>
  /** 取消扫码 attempt（cancel 路由）；false 表示失败。 */
  cancelSetup(): Promise<boolean>
  /** 手动绑定前的凭据校验（verify 路由，不落盘）。 */
  verify(input: { platform: string; appId: string; secret: string }): Promise<VerifyAnswerView>
}

/** verify 的固定失败原因 → 词典键。 */
const VERIFY_REASON_KEYS: Record<VerifyReasonView, Parameters<TranslateNS<'yootun.im'>>[0]> = {
  invalid_credentials: 'verifyInvalidCredentials',
  bot_unavailable: 'verifyBotUnavailable',
  verify_failed: 'verifyFailed',
}

/**
 * 「消息渠道」区块。平台 tab 取状态目录与 setup 能力表的并集（目录序）；接入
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
  const [setup] = useState(props.createSetup)
  const snapshot = useSyncExternalStore(status.subscribe, status.getSnapshot, status.getSnapshot)
  const setupSnapshot = useSyncExternalStore(setup.subscribe, setup.getSnapshot, setup.getSnapshot)
  useEffect(() => () => { status.dispose() }, [status])
  useEffect(() => () => { setup.dispose() }, [setup])
  const [activePlatform, setActivePlatform] = useState('')
  const [manualOpen, setManualOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [setupBusy, setSetupBusy] = useState(false)
  const [setupError, setSetupError] = useState(false)
  // 解绑成功后的乐观移除：行先消失，refresh 落地的新快照不再携带该 id 时自然收敛。
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set())
  const formId = useId()

  const platforms = snapshot.ready && snapshot.view !== undefined ? snapshot.view.platforms : []
  const allBots = snapshot.ready && snapshot.view !== undefined ? snapshot.view.bots : []
  const bots = allBots.filter(bot => !removed.has(bot.id))
  const setupView = setupSnapshot.ready ? setupSnapshot.view : undefined
  const setupPlatforms = setupView?.platforms ?? []
  const attempt = setupView?.attempt ?? null
  const attemptActive = attempt !== null && (attempt.state === 'starting' || attempt.state === 'qr_ready'
    || attempt.state === 'polling' || attempt.state === 'saving')

  // 平台 tab 的取值域：状态目录 ∪ setup 能力表（保持状态目录在前、表序优先）。
  const platformIds: string[] = []
  for (const id of [...platforms.map(entry => entry.id), ...setupPlatforms.map(entry => entry.id)]) {
    if (!platformIds.includes(id)) platformIds.push(id)
  }
  const active = platformIds.includes(activePlatform) ? activePlatform : platformIds[0] ?? ''
  const platformBots = bots.filter(bot => bot.platform === active)
  const onlineCount = platformBots.filter(bot => bot.state === 'online').length

  /** 平台的绑定字段投影（状态目录缺席的平台不可手动绑定）。 */
  const manualFields = platforms.find(entry => entry.id === active)?.fields
  /** 平台支持扫码创建（setup 能力表带 create）。 */
  const scanSupported = setupPlatforms.some(entry => entry.id === active && entry.modes.includes('create'))
  // 平台支持 setup（出现在能力表）即支持手动绑定前的 verify 校验。
  const verifySupported = (platformId: string): boolean =>
    setupPlatforms.some(entry => entry.id === platformId)
  const repairSupported = (platformId: string): boolean =>
    (setupPlatforms.find(entry => entry.id === platformId)?.modes ?? []).includes('repair')

  const activeAttempt = attempt !== null && attempt.platform === active ? attempt : null
  const attemptInView = activeAttempt !== null && attemptActive
  const remaining = activeAttempt !== null && attemptInView && activeAttempt.remainingSeconds !== undefined
    ? remainingCopy(activeAttempt.remainingSeconds)
    : undefined

  /** Switch the platform tab: the manual form and its draft reset with it. */
  const switchPlatform = (next: string): void => {
    setActivePlatform(next)
    setManualOpen(false)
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

  const remove = async (id: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (await props.unbind(id)) {
        // 服务端已删除：行立即消失（乐观移除），再拉一次快照收敛。
        setRemoved(current => new Set(current).add(id))
        status.refresh()
      } else {
        setError(t('unbindError'))
      }
    } catch {
      setError(t('unbindError'))
    } finally {
      setBusy(false)
    }
  }

  const startScan = async (): Promise<void> => {
    if (setupBusy) return
    setSetupBusy(true)
    setSetupError(false)
    try {
      if (!await props.startSetup({ platform: active, mode: 'create' })) setSetupError(true)
    } catch {
      setSetupError(true)
    } finally {
      setSetupBusy(false)
    }
    setup.refresh()
  }

  const startRepair = async (bot: { platform: string; principal: string }): Promise<void> => {
    if (setupBusy) return
    setSetupBusy(true)
    setSetupError(false)
    try {
      if (!await props.startSetup({ platform: bot.platform, mode: 'repair', appId: bot.principal })) setSetupError(true)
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
      if (!await props.cancelSetup()) setSetupError(true)
    } catch {
      setSetupError(true)
    } finally {
      setSetupBusy(false)
    }
    setup.refresh()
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
              <p className={css.qrHeading}>{t('setupQrHeading')}</p>
              <ol className={css.steps}>
                <li>{t('setupStep1')}</li>
                <li>{t('setupStep2')}</li>
                <li>{t('setupStep3')}</li>
              </ol>
              {remaining !== undefined ? <div className={css.qrRemaining}>{t(remaining.key, remaining.params)}</div> : null}
              <div className={css.actions}>
                <Button size="md" variant="ghost" disabled={setupBusy} onClick={() => { void cancelScan() }}>
                  {setupBusy ? t('setupCancelling') : t('setupCancel')}
                </Button>
                {activeAttempt.qrUrl !== undefined
                  ? <a className={css.qrLink} href={activeAttempt.qrUrl} target="_blank" rel="noreferrer">{t('setupQrOpen')}</a>
                  : <Button size="md" variant="ghost" disabled>{t('setupQrOpen')}</Button>}
              </div>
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
                <Button size="md" variant="primary" disabled={setupBusy} onClick={() => { void startScan() }}>
                  {setupBusy ? t('setupScanStarting') : t('setupScanCreate')}
                </Button>
              )
            : null}
          {manualFields !== undefined
            ? (
                <Button size="md" variant="outline" disabled={setupBusy} onClick={() => { setManualOpen(true); setError('') }}>
                  {props.manualButton(active)}
                </Button>
              )
            : null}
        </div>
      )

  const emptyCard = manualOpen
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
                  <Button size="sm" variant="primary" disabled={setupBusy} onClick={() => { void startScan() }}>
                    {setupBusy ? t('setupScanStarting') : t('setupScanCreate')}
                  </Button>
                )
              : null}
            {manualFields !== undefined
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
      {manualForm}
      {scanPanel}
      {terminalState}
      {setupError ? <p className={css.notice} role="alert">{t('setupFailed')}</p> : null}
      {/* 解绑 / 绑定失败而手动表单未打开时，错误在列表上方就地显示（表单打开时
          表单内已有同一 error 的渲染）。 */}
      {error.length > 0 && !manualOpen ? <p className={css.notice} role="alert">{error}</p> : null}

      <div className={css.listLabel}>
        {t('listTitle')}
        <span className={css.listHelp} role="img" aria-label={t('listHelp')} title={t('listHelp')}>?</span>
      </div>
      {!snapshot.ready
        ? null
        : snapshot.view === undefined
          ? <p className={css.notice} role="alert">{t('notLoaded')}</p>
          : (
              <div
                id={`${formId}-${active}-panel`}
                role="tabpanel"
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
                                    {t(presentation.key)}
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
                                <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void remove(bot.id) }}>
                                  {busy ? t('unbinding') : t('unbind')}
                                </Button>
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    )}
              </div>
            )}
    </section>
  )
}
