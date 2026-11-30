/** 设置页「消息渠道」区块：机器人列表与状态灯、数据驱动的绑定表单、解绑。 */
import { useId, useSyncExternalStore, useEffect, useState, type ReactNode } from 'react'
import { Button, Input, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { botStatusPresentation, type ImStatusPoller } from './status.ts'
import type { BindingInput } from './routes.ts'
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
  /** 状态轮询器（组件卸载时释放）。 */
  status: ImStatusPoller
  /** 提交绑定（写路由）；false 表示失败。 */
  bind(input: BindingInput): Promise<boolean>
  /** 解绑（写路由）；false 表示失败。 */
  unbind(id: string): Promise<boolean>
}

/**
 * 「消息渠道」区块。机器人列表逐行状态灯 + 原因文案；绑定表单的平台下拉与
 * 字段全部来自状态路由的 `platforms` 投影（secret 字段渲染密码框），提交到
 * upsert 路由；每行提供解绑。所有固定文案走词典，平台相关词由 id 推导。
 * @param props - 注入面。
 * @returns the section.
 */
export function ImSection(props: ImSectionProps): ReactNode {
  const { t, status } = props
  const snapshot = useSyncExternalStore(status.subscribe, status.getSnapshot, status.getSnapshot)
  useEffect(() => () => { status.dispose() }, [status])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [selectedPlatform, setSelectedPlatform] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const formId = useId()

  const platforms = snapshot.ready && snapshot.view !== undefined ? snapshot.view.platforms : []
  const bots = snapshot.ready && snapshot.view !== undefined ? snapshot.view.bots : []
  const selected = platforms.find(entry => entry.id === selectedPlatform) ?? platforms[0]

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
      if (!await props.bind({ platform: selected.id, principalKey: principal.key, principalValue, secret: secretValue })) {
        setError(t('bindError'))
        return
      }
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
      if (!await props.unbind(id)) setError(t('unbindError'))
    } catch {
      setError(t('unbindError'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={css.section}>
      <h2 className={css.sectionTitle}>{t('nav')}</h2>
      <p className={css.intro}>{t('sectionIntro')}</p>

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
