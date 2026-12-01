/** 设置页「消息渠道」区块：机器人列表与状态灯、扫码接入区块、数据驱动的绑定表单、解绑。 */
import { useId, useSyncExternalStore, useEffect, useRef, useState, type ReactNode } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { Button, Input, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { botStatusPresentation, remainingCopy, setupStatePresentation, type ImSetupPoller, type ImStatusPoller } from './status.ts'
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
 * 「消息渠道」区块。机器人列表逐行状态灯 + 原因文案（支持补权限的平台附扫码
 * 补权限按钮）；扫码接入区块按 setup 路由的能力表数据驱动（能力表为空不渲染），
 * 进行中每秒轮询、终态停止；手动绑定表单的平台下拉与字段来自状态路由的
 * `platforms` 投影，提交前先经 verify 校验（支持 verify 的平台），失败就地
 * 显示原因且不保存。所有固定文案走词典，平台相关词由 id 推导。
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [selectedPlatform, setSelectedPlatform] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [setupPlatformId, setSetupPlatformId] = useState('')
  const [setupBusy, setSetupBusy] = useState(false)
  const [setupError, setSetupError] = useState(false)
  // 解绑成功后的乐观移除：行先消失，refresh 落地的新快照不再携带该 id 时自然收敛。
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set())
  const formId = useId()

  const platforms = snapshot.ready && snapshot.view !== undefined ? snapshot.view.platforms : []
  const allBots = snapshot.ready && snapshot.view !== undefined ? snapshot.view.bots : []
  const bots = allBots.filter(bot => !removed.has(bot.id))
  const selected = platforms.find(entry => entry.id === selectedPlatform) ?? platforms[0]
  const setupView = setupSnapshot.ready ? setupSnapshot.view : undefined
  const setupPlatforms = setupView?.platforms ?? []
  const setupSelected = setupPlatforms.find(entry => entry.id === setupPlatformId) ?? setupPlatforms[0]
  const attempt = setupView?.attempt ?? null
  const attemptActive = attempt !== null && (attempt.state === 'starting' || attempt.state === 'qr_ready'
    || attempt.state === 'polling' || attempt.state === 'saving')
  const remaining = attempt !== null && attemptActive && attempt.remainingSeconds !== undefined
    ? remainingCopy(attempt.remainingSeconds)
    : undefined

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
  // 平台支持 setup（出现在能力表）即支持手动绑定前的 verify 校验。
  const verifySupported = (platformId: string): boolean =>
    setupPlatforms.some(entry => entry.id === platformId)
  const repairSupported = (platformId: string): boolean =>
    (setupPlatforms.find(entry => entry.id === platformId)?.modes ?? []).includes('repair')

  /** Reset the form when the platform changes (field keys differ per platform). */
  useEffect(() => { setValues({}) }, [selected?.id])

  const submit = async (): Promise<void> => {
    if (busy || selected === undefined) return
    const principal = selected.fields.find(field => !field.secret)
    const secret = selected.fields.find(field => field.secret)
    const principalValue = principal === undefined ? '' : (values[principal.key] ?? '').trim()
    const secretValue = secret === undefined ? '' : (values[secret.key] ?? '').trim()
    if (principal === undefined || principalValue.length === 0 || secretValue.length === 0) return
    setBusy(true)
    setError('')
    try {
      // 校验先行（不落盘）：支持 verify 的平台凭据错误就地显示原因，且不进入绑定。
      let label: string | undefined
      if (verifySupported(selected.id)) {
        const answer = await props.verify({ platform: selected.id, appId: principalValue, secret: secretValue })
        if (!answer.valid) {
          setError(t(VERIFY_REASON_KEYS[answer.reason ?? 'verify_failed']))
          return
        }
        // 与扫码路径同一 label 口径：verify 返回的应用名非空时用作显示名，
        // 否则沿用服务端缺省（主键值）。
        if (answer.name) label = answer.name
      }
      if (!await props.bind({
        platform: selected.id,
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

  const startSetup = async (input: SetupStartInput): Promise<void> => {
    if (setupBusy) return
    setSetupBusy(true)
    setSetupError(false)
    try {
      if (!await props.startSetup(input)) setSetupError(true)
    } catch {
      setSetupError(true)
    } finally {
      setSetupBusy(false)
    }
    setup.refresh()
  }

  const cancelSetup = async (): Promise<void> => {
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

  return (
    <section className={css.section}>
      <h2 className={css.sectionTitle}>{t('nav')}</h2>
      <p className={css.intro}>{t('sectionIntro')}</p>

      {setupPlatforms.length > 0
        ? (
            <div className={css.block}>
              <div className={css.blockLabel}>{t('setupTitle')}</div>
              <p className={css.intro}>{t('setupIntro')}</p>
              <div className={css.field}>
                <label htmlFor={`${formId}-setup-platform`}>{t('setupPlatform')}</label>
                <select
                  id={`${formId}-setup-platform`}
                  className={css.selector}
                  value={setupSelected?.id ?? ''}
                  disabled={setupBusy || attemptActive}
                  onChange={(event) => { setSetupPlatformId(event.currentTarget.value) }}
                >
                  {setupPlatforms.map(platform => (
                    <option key={platform.id} value={platform.id}>{props.platformName(platform.id)}</option>
                  ))}
                </select>
              </div>
              {attempt !== null && attemptActive
                ? (
                    <div className={css.attempt}>
                      {attempt.qrUrl !== undefined
                        ? (
                            <div className={css.qr}>
                              <QRCodeSVG value={attempt.qrUrl} size={148} marginSize={1} />
                              <p className={css.qrHint}>{t('setupQrHint')}</p>
                              <a className={css.qrLink} href={attempt.qrUrl} target="_blank" rel="noreferrer">{t('setupQrOpen')}</a>
                              {remaining !== undefined
                                ? <span className={css.qrRemaining}>{t(remaining.key, remaining.params)}</span>
                                : null}
                            </div>
                          )
                        : null}
                      <p className={css.attemptState}>{t(setupStatePresentation(attempt))}</p>
                      <div className={css.actions}>
                        <Button size="md" disabled={setupBusy} onClick={() => { void cancelSetup() }}>
                          {setupBusy ? t('setupCancelling') : t('setupCancel')}
                        </Button>
                      </div>
                    </div>
                  )
                : null}
              {attempt !== null && !attemptActive
                ? <p className={css.attemptState} role="status">{t(setupStatePresentation(attempt))}</p>
                : null}
              {setupError ? <p className={css.notice} role="alert">{t('setupFailed')}</p> : null}
              {!attemptActive
                ? (
                    <div className={css.actions}>
                      <Button
                        size="md"
                        variant="primary"
                        disabled={setupBusy || setupSelected === undefined}
                        onClick={() => { void startSetup({ platform: setupSelected?.id ?? '', mode: 'create' }) }}
                      >
                        {setupBusy ? t('setupCreating') : t('setupCreate')}
                      </Button>
                    </div>
                  )
                : null}
            </div>
          )
        : null}

      <div className={css.blockLabel}>{t('listTitle')}</div>
      {!snapshot.ready
        ? null
        : snapshot.view === undefined
          ? <p className={css.notice} role="alert">{t('notLoaded')}</p>
          : bots.length === 0
            ? <p className={css.empty}>{t('noBots')}</p>
            : (
                <ul className={css.bots}>
                  {bots.map(bot => {
                    const presentation = botStatusPresentation(bot)
                    const repairable = repairSupported(bot.platform)
                    return (
                      <li key={bot.id} className={css.bot}>
                        <span className={css.botState}><StateDot state={presentation.dot} /></span>
                        <span className={css.botName}>
                          {props.platformName(bot.platform)} · {bot.label}
                          <span className={css.botStatus}>
                            {t(presentation.key)}
                            {bot.reason !== undefined && bot.enabled ? ` · ${t('reasonPrefix')}: ${bot.reason}` : ''}
                          </span>
                        </span>
                        <span className={css.actions}>
                          {repairable
                            ? (
                                <Button
                                  size="sm"
                                  disabled={setupBusy || attemptActive}
                                  onClick={() => { void startSetup({ platform: bot.platform, mode: 'repair', appId: bot.principal }) }}
                                >
                                  {t('setupRepair')}
                                </Button>
                              )
                            : null}
                          <Button size="sm" disabled={busy} onClick={() => { void remove(bot.id) }}>
                            {busy ? t('unbinding') : t('unbind')}
                          </Button>
                        </span>
                      </li>
                    )
                  })}
                </ul>
              )}

      <div className={css.blockLabel}>{t('bindTitle')}</div>
      <div className={css.field}>
        <label htmlFor={`${formId}-platform`}>{t('platform')}</label>
        <select
          id={`${formId}-platform`}
          className={css.selector}
          value={selected?.id ?? ''}
          disabled={busy || platforms.length === 0}
          onChange={(event) => { setSelectedPlatform(event.currentTarget.value) }}
        >
          {platforms.length === 0 ? <option value="">{t('platformPlaceholder')}</option> : null}
          {platforms.map(platform => (
            <option key={platform.id} value={platform.id}>{props.platformName(platform.id)}</option>
          ))}
        </select>
        {selected !== undefined ? <p className={css.hint}>{props.platformHint(selected.id)}</p> : null}
      </div>
      {selected?.fields.map(field => (
        <div key={field.key} className={css.field}>
          <label htmlFor={`${formId}-${field.key}`}>{field.secret ? t('secret') : props.fieldLabel(field.key)}</label>
          <Input
            id={`${formId}-${field.key}`}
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
      <div className={css.actions}>
        <Button
          size="md"
          variant="primary"
          disabled={busy || selected === undefined
            || (values[selected?.fields.find(field => !field.secret)?.key ?? ''] ?? '').trim().length === 0
            || (values[selected?.fields.find(field => field.secret)?.key ?? ''] ?? '').trim().length === 0}
          onClick={() => { void submit() }}
        >
          {busy ? t('binding') : t('bind')}
        </Button>
      </div>
    </section>
  )
}
