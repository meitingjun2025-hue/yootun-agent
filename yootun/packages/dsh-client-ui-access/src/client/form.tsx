/** 激活表单：key 维护 + 模型加载选择（分册 03 决策点 8 范围），门禁与设置区块共用。移除流程独立在设置区块（分册 05 §3.4 三行结构）。 */
import { useEffect, useRef, useState } from 'react'
import { Button, Input, Menu, Switch, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { GatewayModel } from '../route.ts'
import { accessFailureKey, activationFailureKey, existingProviderModels, providerCatalogReadable, providerDeclaresModel, validateAndLoadModels, saveActivation, resumeActivation, type AccessForms, type ActivationOutcome, type CredentialsFace } from './logic.ts'
import css from './access.module.css'
import type { AccessLocaleKey } from './locales.ts'

/** 词典访问面（locale.bind 返回形态的最小声明）。 */
export type Translate = (key: AccessLocaleKey, values?: Record<string, string>) => string

/** 激活成功时表单交给宿主的核实结果。 */
export interface ConfiguredResult {
  /** 目录目标是否核实达成（false 时宿主应保留「未同步」提示）。 */
  catalogSynced: boolean
}

/** 表单两处宿主共有的行为面。 */
export interface AccessFormProps {
  forms: AccessForms
  credentials: CredentialsFace
  t: Translate
  /** 门禁态：首屏聚焦并显示帮助；设置区块态不显示。 */
  onboarding: boolean
  /** 激活成功回调（门禁用它刷新授权判定，设置区块用它收起表单并保留目录核实提示）。 */
  onConfigured?: (result: ConfiguredResult) => void
  /** 每次保存尝试结束（成功或失败）回调；宿主用它刷新凭据存在性探测。 */
  onSettled?: () => void
}

/** 二次验证裁决通过后的所选模型与本次实时目录。 */
interface VerifiedSelection {
  id: string
  catalog: readonly GatewayModel[]
}

/**
 * 激活表单。失败信息 in-place 呈现（role="alert"）；提交中禁用全部控件；
 * Enter 触发模型加载，主按钮触发验证与顺序写入；部分成功后提供「继续设置」
 * 只补可核实未完成的步骤。输入或验证代次改变时废弃迟到结果（旧结果不得
 * 覆盖新选择或触发写入）。
 * @param props - 行为面与注入。
 * @returns the form.
 */
export function AccessForm(props: AccessFormProps) {
  const { forms, credentials, t, onboarding } = props
  const [key, setKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [models, setModels] = useState<readonly GatewayModel[]>([])
  const [modelId, setModelId] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [loading, setLoading] = useState(false)
  const loadingRef = useRef(false)
  const [error, setError] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  // 验证代次：输入变化或新验证发起时推进；迟到响应的代次已过期即废弃。
  const validationGenRef = useRef(0)
  // 存活标记：验证尚未完成就卸载（如用户直接离开页面）时，在途异步结果不得
  // 再驱动写入、界面更新或宿主回调。
  const aliveRef = useRef(true)
  useEffect(() => () => { aliveRef.current = false }, [])
  // 最近一次未完成保存的核实结果（「继续设置」补缺的依据）；输入或选择变化即失效。
  const [pendingOutcome, setPendingOutcome] = useState<ActivationOutcome | undefined>(undefined)

  const interactionBusy = busy || loading

  const loadModels = async (): Promise<void> => {
    const entered = key.trim()
    if (entered.length === 0 || loadingRef.current || busyRef.current) return
    const gen = ++validationGenRef.current
    loadingRef.current = true
    setLoading(true)
    setError('')
    setPendingOutcome(undefined)
    try {
      const { models: found, reason } = await validateAndLoadModels(entered)
      if (!aliveRef.current || validationGenRef.current !== gen) return
      if (found.length === 0) {
        setModels([])
        setModelId('')
        setError(t(accessFailureKey(reason, 'modelError')))
        return
      }
      // 初次展示保留可用默认选项的正常流程：列表首个作为默认选择。
      setModels(found)
      setModelId(found[0]?.id ?? '')
    } catch {
      if (!aliveRef.current || validationGenRef.current !== gen) return
      setModels([])
      setModelId('')
      setError(t('modelError'))
    } finally {
      loadingRef.current = false
      if (aliveRef.current) setLoading(false)
    }
  }

  /**
   * 保存与继续共用的二次验证裁决：用本次输入重新验证并确认所选模型仍在
   * 返回列表中（消失或清空时零写入，不默选第一项）。消失时刷新列表、清
   * 失效选择、显示重选原因；仍存在时保留所选 ID。返回 null 表示裁决未
   * 通过或结果已过期（界面态已处理）。
   */
  const verifySelection = async (entered: string): Promise<VerifiedSelection | null> => {
    const gen = ++validationGenRef.current
    let verdict: { models: GatewayModel[]; reason?: string }
    try {
      verdict = await validateAndLoadModels(entered)
    } catch {
      if (!aliveRef.current || validationGenRef.current !== gen) return null
      setError(t('modelError'))
      return null
    }
    if (!aliveRef.current || validationGenRef.current !== gen) return null
    if (verdict.models.length === 0) {
      setModels([])
      setModelId('')
      setError(t(accessFailureKey(verdict.reason, 'invalid')))
      return null
    }
    const selected = verdict.models.find(model => model.id === modelId)
    if (selected === undefined) {
      setModels(verdict.models)
      setModelId('')
      setError(t('modelReselect'))
      return null
    }
    // 仍存在：保留所选 ID，本地列表同步为本次验证结果（变序不影响选择）。
    setModels(verdict.models)
    return { id: selected.id, catalog: verdict.models }
  }

  /**
   * 保存结果裁决：失败时按最靠前的未完成阶段定位文案，目录中止文案只覆盖
   * 凭据已确认写入的失败（凭据步失败——含未核实——按阶段文案呈现，不被
   * 目录错误遮住；中止判定与逻辑层同口径，读写后当前读回），保留核实结果
   * 供「继续设置」补缺；成功时清空输入、携带目录核实结果上报完成。
   */
  const applyOutcome = (outcome: ActivationOutcome, selectedId: string): void => {
    if (!outcome.ok) {
      const catalogAbort = outcome.credential === 'written' && !outcome.catalogSynced
        && providerCatalogReadable(forms) && !providerDeclaresModel(selectedId, existingProviderModels(forms))
      setError(catalogAbort ? t('modelNotAvailable') : t(activationFailureKey(outcome)))
      setPendingOutcome(outcome)
      return
    }
    setPendingOutcome(undefined)
    if (!outcome.catalogSynced) setError(t('catalogSyncFailed'))
    setKey('')
    setModels([])
    setModelId('')
    props.onConfigured?.({ catalogSynced: outcome.catalogSynced })
  }

  /** 保存与继续共用的收尾：存活才复位界面态并通知宿主（卸载后不再通知）。 */
  const finishAttempt = (): void => {
    busyRef.current = false
    if (!aliveRef.current) return
    setBusy(false)
    props.onSettled?.()
  }

  const save = async (): Promise<void> => {
    const entered = key.trim()
    if (busyRef.current || loadingRef.current || entered.length === 0 || modelId.length === 0 || models.length === 0) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      const selection = await verifySelection(entered)
      if (!aliveRef.current || selection === null) return
      const outcome = await saveActivation(forms, credentials, entered, selection.id, selection.catalog)
      if (!aliveRef.current) return
      applyOutcome(outcome, selection.id)
    } catch {
      if (aliveRef.current) setError(t('saveError'))
    } finally {
      finishAttempt()
    }
  }

  const resume = async (): Promise<void> => {
    const entered = key.trim()
    if (busyRef.current || loadingRef.current || entered.length === 0 || modelId.length === 0) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      const selection = await verifySelection(entered)
      if (!aliveRef.current || selection === null) return
      const outcome = await resumeActivation(forms, credentials, entered, selection.id, selection.catalog, pendingOutcome?.credential === 'written')
      if (!aliveRef.current) return
      applyOutcome(outcome, selection.id)
    } catch {
      if (aliveRef.current) setError(t('saveError'))
    } finally {
      finishAttempt()
    }
  }

  /** 输入或选择变化使在途验证结果与上一次部分完成的核实结果同时失效。 */
  const invalidatePending = (): void => {
    validationGenRef.current += 1
    setPendingOutcome(undefined)
  }

  const selectedItem = models.find(model => model.id === modelId)
  const menuItems = models.map(model => ({ id: model.id, label: model.name === model.id ? model.id : `${model.name} (${model.id})` }))
  const selectorTrigger = useRef<HTMLButtonElement>(null)

  return (
    <div className={css.form} aria-busy={interactionBusy}>
      <div className={css.field}>
        <div className={css.labelRow}>
          <label htmlFor="yu-access-key">{t('key')}</label>
          <span className={css.visibility}>
            <Switch checked={showKey} onChange={setShowKey} label={t(showKey ? 'hideKey' : 'showKey')} disabled={interactionBusy} />
            {t(showKey ? 'hideKey' : 'showKey')}
          </span>
        </div>
        <Input
          id="yu-access-key"
          type={showKey ? 'text' : 'password'}
          autoComplete="off"
          autoFocus={onboarding}
          value={key}
          disabled={interactionBusy}
          placeholder={t('keyPlaceholder')}
          onChange={(event) => {
            setKey(event.currentTarget.value)
            setModels([])
            setModelId('')
            setError('')
            invalidatePending()
          }}
          onKeyDown={(event) => { if (event.key === 'Enter') void loadModels() }}
        />
        <div className={css.actions}>
          <Button size="sm" disabled={interactionBusy || key.trim().length === 0} onClick={() => { void loadModels() }}>
            {loading ? t('loading') : t('load')}
          </Button>
          {models.length > 0 ? <p className={css.status} role="status">{t('modelsLoaded', { count: String(models.length) })}</p> : null}
        </div>
      </div>
      <div className={css.field}>
        <label id="yu-access-model-label" htmlFor="yu-access-model">{t('model')}</label>
        <Menu
          open={menuOpen && !interactionBusy && models.length > 0}
          onClose={() => { setMenuOpen(false) }}
          items={menuItems}
          selectedId={modelId}
          onSelect={(id) => {
            selectorTrigger.current?.focus({ preventScroll: true })
            setMenuOpen(false)
            setModelId(id)
            setPendingOutcome(undefined)
          }}
          portal
          autoFocus
          minWidthFromAnchor
          anchor={(
            <button
              ref={selectorTrigger}
              id="yu-access-model"
              type="button"
              className={css.selector}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-labelledby={`yu-access-model-label yu-access-model-value`}
              disabled={interactionBusy || models.length === 0}
              onClick={() => { setMenuOpen(value => !value) }}
            >
              <span id="yu-access-model-value" className={css.selectorLabel}>
                {selectedItem === undefined ? t('modelPlaceholder') : selectedItem.name === selectedItem.id ? selectedItem.id : `${selectedItem.name} (${selectedItem.id})`}
              </span>
              <IconChevronDownOutlineRegular className={css.chevron} />
            </button>
          )}
        />
      </div>
      {onboarding ? <p className={css.help}>{t('help')}</p> : null}
      {error.length > 0 ? <p className={css.notice} role="alert">{error}</p> : null}
      <div className={css.actions}>
        <Button
          size="md"
          variant="primary"
          disabled={interactionBusy || key.trim().length === 0 || modelId.length === 0 || models.length === 0}
          onClick={() => { void save() }}
        >
          {busy ? t('saving') : t('submit')}
        </Button>
        {pendingOutcome !== undefined
          ? (
              <Button size="md" disabled={interactionBusy || key.trim().length === 0 || modelId.length === 0} onClick={() => { void resume() }}>
                {busy ? t('saving') : t('resume')}
              </Button>
            )
          : null}
      </div>
      {/* 提示按凭据核实结果区分：仅凭据已确认写入才称「部分配置已保存」；
          未核实或明确拒绝时没有任何已确认写入，不得声称部分保存。 */}
      {pendingOutcome !== undefined
        ? <p className={css.status} role="status">{t(pendingOutcome.credential === 'written' ? 'resumeHint' : 'resumeHintUnverified')}</p>
        : null}
    </div>
  )
}
