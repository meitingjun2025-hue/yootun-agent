/** 设置页激活管理区块（分册 05 §3.4）：激活状态、智能体工具、更换 Key、移除 Key。 */
import { useSyncExternalStore, useEffect, useState, type ReactNode } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { AccessForm, type Translate } from './form.tsx'
import { agentStatusPresentation, createAgentStatusPoller, documentVisibility, fetchAgentStatus } from './agent-status.ts'
import { isAuthorized, probeCredentialConfigured, removeAccess, type AccessForms, type CredentialsFace, type AccessSettings } from './logic.ts'
import css from './access.module.css'

/** settings.section slot 注入的组件面。 */
export interface AccessSectionProps {
  forms: AccessForms
  credentials: CredentialsFace
  t: Translate
}

/** 「智能体工具」行 failed 倒计时的刷新周期（毫秒）。 */
const COUNTDOWN_TICK_MS = 1_000

/**
 * 「智能体工具」行：经同源状态路由轮询 Agent 面连接状态——区块挂载且页面
 * 可见时每 5 秒，隐藏即停、恢复可见立即拉一次，卸载清除定时器与在途请求；
 * failed 用路由返回的 `retryAt` 显示倒计时秒数。
 * @param props - 词典访问面。
 * @returns the row.
 */
function AgentToolsRow(props: { readonly t: Translate }): ReactNode {
  const { t } = props
  const [poller] = useState(() => createAgentStatusPoller({ fetch: fetchAgentStatus, visibility: documentVisibility() }))
  const status = useSyncExternalStore(poller.subscribe, poller.getSnapshot, poller.getSnapshot)
  useEffect(() => () => { poller.dispose() }, [poller])
  // failed 的倒计时秒数随时间递减：每秒触发一次重渲染刷新显示。
  const [, setTick] = useState(0)
  const countingDown = status.ready && status.view?.state === 'failed'
  useEffect(() => {
    if (!countingDown) return
    const timer = setInterval(() => { setTick(value => (value + 1) % Number.MAX_SAFE_INTEGER) }, COUNTDOWN_TICK_MS)
    return () => { clearInterval(timer) }
  }, [countingDown])
  const presentation = status.ready ? agentStatusPresentation(status.view, Date.now()) : undefined
  return (
    <div className={css.row}>
      <span className={css.rowLabel}>{t('agent.title')}</span>
      <span className={css.rowValue}>
        {presentation === undefined
          ? <StateDot state="idle" />
          : (
              <span className={css.agentState}>
                <StateDot state={presentation.dot} />
                <span>{t(presentation.key, presentation.values)}</span>
              </span>
            )}
      </span>
    </div>
  )
}

/**
 * 激活管理区块。收起态四行（分册 05 §3.4 + 分册 08 §4.2 状态出口）：激活
 * 状态、智能体工具、更换 Key、移除 Key；「更换 Key」展开门禁同款表单
 * （组件复用），「移除 Key」展开 in-place 确认区（warning + 确认/取消）。
 * @param props - 注入面。
 * @returns the section.
 */
export function AccessSection(props: AccessSectionProps): ReactNode {
  const { forms, credentials, t } = props
  const [editing, setEditing] = useState(false)
  const [confirmingRemove, setConfirmingRemove] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const accessSnapshot = useSyncExternalStore(
    forms.access.subscribe.bind(forms.access), forms.access.getSnapshot.bind(forms.access), forms.access.getSnapshot.bind(forms.access),
  )
  const settings: AccessSettings | undefined = accessSnapshot.status === 'ready' ? accessSnapshot.value : undefined
  // 凭据存在性三态：true/false 仅来自 describe 的明确应答；undefined（探测
  // 等待、被拒、异常或缺目标）按「未核实」显示，不得读成确定未激活。
  const [credentialConfigured, setCredentialConfigured] = useState<boolean | undefined>(undefined)
  // 探测代次：展开「更换 Key」、保存尝试结束、移除尝试结束后重新读取凭据
  // 存在性（失败或重开时按真实状态读回，凭据存在不证明是哪一把 Key）；
  // 新探测启动即回到等待态，旧探测结果不再作为当前状态显示。
  const [probeNonce, setProbeNonce] = useState(0)
  const refreshProbe = (): void => {
    setCredentialConfigured(undefined)
    setProbeNonce(value => value + 1)
  }
  useEffect(() => {
    let active = true
    // probeCredentialConfigured 的 undefined 传播进 isAuthorized 的未知态。
    void probeCredentialConfigured(props.credentials).then((value) => { if (active) setCredentialConfigured(value) })
    return () => { active = false }
  }, [props.credentials, probeNonce])
  const activated = isAuthorized(settings, credentialConfigured)

  const remove = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (!await removeAccess(forms, credentials)) {
        setError(t('removeError'))
        return
      }
      setCredentialConfigured(false)
      setConfirmingRemove(false)
      setEditing(false)
    } catch {
      setError(t('removeError'))
    } finally {
      setBusy(false)
      refreshProbe()
    }
  }

  return (
    <section className={css.section}>
      <h2 className={css.sectionTitle}>{t('nav')}</h2>
      <div className={css.row}>
        <span className={css.rowLabel}>{t('statusTitle')}</span>
        <span className={css.rowValue}>
          {activated === true ? t('statusActive', { model: settings?.modelId ?? '' }) : activated === undefined ? t('statusUnknown') : t('statusInactive')}
        </span>
      </div>
      <AgentToolsRow t={t} />
      {editing
        ? (
            <AccessForm
              forms={forms}
              credentials={credentials}
              t={t}
              onboarding={false}
              onConfigured={(result) => {
                setEditing(false)
                // 目录未同步的准确提示保留在设置区块仍可见的区域：表单收起后
                // 其内部提示随之消失，换 Key 已成功的报告不得掩盖未同步事实。
                if (!result.catalogSynced) setError(t('catalogSyncFailed'))
              }}
              onSettled={refreshProbe}
            />
          )
        : (
            <>
              <div className={css.row}>
                <span className={css.rowLabel}>{t('changeKey')}</span>
                <Button size="sm" disabled={busy} onClick={() => { setEditing(true); setError(''); refreshProbe() }}>{t('changeKey')}</Button>
              </div>
              {confirmingRemove
                ? (
                    <div className={css.row}>
                      <span className={css.rowLabel} role="alert">{t('removeWarning')}</span>
                      <span className={css.actions}>
                        <Button size="sm" className={css.danger} disabled={busy} onClick={() => { void remove() }}>
                          {t('confirmRemove')}
                        </Button>
                        <Button size="sm" disabled={busy} onClick={() => { setConfirmingRemove(false) }}>
                          {t('cancel')}
                        </Button>
                      </span>
                    </div>
                  )
                : (
                    <div className={css.row}>
                      <span className={css.rowLabel}>{t('removeKey')}</span>
                      <Button size="sm" disabled={busy} onClick={() => { setConfirmingRemove(true) }}>{t('remove')}</Button>
                    </div>
                  )}
            </>
          )}
      {error.length > 0 ? <p className={css.notice} role="alert">{error}</p> : null}
    </section>
  )
}
