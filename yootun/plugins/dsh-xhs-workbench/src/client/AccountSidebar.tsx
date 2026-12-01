/**
 * 左侧账号管理栏（账号作品页左栏，xhs-work-list §2.6；xhs-collect-all §2.7
 * 接入「采集全部」与批量面板；accounts-machine.ts 的登录 / 探测 / 采集 / 取消
 * / 删除逻辑保留）：标题行「账号管理 + 采集全部（无账号或浏览器不可用置灰并
 * 给原因；批次运行中变「采集全部进行中」并禁用）」→ 批量进度面板（运行中进度
 * + 运行中账号 + 并发数 + 计数行 + 取消按钮；终态三态汇总 + 熔断暂停提示 +
 * 未完成明细）→ 通知条（成功/警告/错误可关闭；错误走稳定码文案映射）→ 账号
 * 卡片列表（头像/昵称/最近同步/会话状态行（含发布窗口打开中标识）+ 按会话状
 * 态分流的 ghost sm 操作：检测或重新登录 + 采集（运行中变取消）+ 红字移除本
 * 地；批次运行中全部禁用）→ 添加账号宽主按钮 → 登录等待提示 → 采集进度（运
 * 行中页数/作品数）与最近一次采集结果摘要行（成功 / 部分成功 / 失败 + 入库作
 * 品数，取 machine 的 lastCollect 终态投影）。Chrome 缺失时栏内阻断提示。
 * @module
 */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, Modal, StateDot, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ReasonButton } from '@yootun/dsh-client-ui-kit'
import { avatarFallbackChar, batchReasonKey, formatDateTime, reasonText, safeHttpUrl, type Translate } from './format.ts'
import css from './workbench.module.css'
import { createAccountsMachineWithHost, type AccountRow, type AccountsMachine, type AccountsNotice, type CollectState } from './accounts-machine.ts'
import type { XhsBatchView } from './schema.ts'

class AccountHolder {
  private machine: AccountsMachine | null = null
  get(): AccountsMachine | null {
    return this.machine
  }
  set(machine: AccountsMachine): void {
    this.machine = machine
  }
}

const accountsHolder = new AccountHolder()

/**
 * 账号 machine 单例取用（侧栏与页面 hook 共用同一实例：侧栏挂载/卸载驱动
 * init/stop 生命周期，页面 hook 只读订阅投影）。
 * @returns the shared accounts machine.
 */
export function getAccountsMachine(): AccountsMachine {
  const existing = accountsHolder.get()
  if (existing !== null) return existing
  const machine = createAccountsMachineWithHost()
  accountsHolder.set(machine)
  return machine
}

/** 采集终态的摘要投影（collect.start 结果投影的白名单视图）。 */
export interface CollectSummaryView {
  status: 'completed' | 'partial' | 'failed'
  /** 入库成功作品数（result.succeededWorkCount，缺失回退 ingest 成功清单长度）。 */
  works: number | null
}

/** 终态 run 投影 → 摘要（取消态不给摘要行：取消未保存，无作品数可报；无投影返回 null）。 */
function summaryOf(collect: CollectState | null): CollectSummaryView | null {
  if (collect === null) return null
  const status = collect.collectStatus
  if (status !== 'completed' && status !== 'partial' && status !== 'failed') return null
  const result = collect.result
  const works = typeof result?.succeededWorkCount === 'number' && Number.isFinite(result.succeededWorkCount)
    ? result.succeededWorkCount
    : Array.isArray(result?.ingest?.succeededWorkIds) ? result.ingest.succeededWorkIds.length : null
  return { status, works }
}

export interface AccountSidebarProps {
  t: Translate
  /** 批量面板投影（页面 hook 的 batch machine 快照；null = 无批量记录）。 */
  batch: XhsBatchView | null
  /** 批量对采集入口的占用（批量运行中，或挂载恢复的批量确认查询在途）。 */
  batchBusy: boolean
  /** 点「采集全部」（页面 hook 的 startBatch）。 */
  onCollectAll: () => void
  /** 批量取消（页面 hook 的 cancelBatch）。 */
  onCancelBatch: () => void
}

/**
 * Render the account sidebar (标题 + 采集全部 + 批量面板 + 通知条 + 账号卡列表
 * + 添加 + 登录等待 + 采集进度与结果摘要).
 * @param props - page translator and batch wiring.
 * @returns the sidebar node.
 */
export function AccountSidebar(props: AccountSidebarProps): ReactNode {
  const t = props.t
  const machine = getAccountsMachine()
  const state = useSyncExternalStore(machine.subscribe, machine.get, machine.get)
  const [removing, setRemoving] = useState<AccountRow | null>(null)

  // 生命周期：进入时拉列表/恢复轮询，离开时停轮询（单例状态跨切换保留）。
  useEffect(() => {
    machine.init()
    return () => { machine.stop() }
  }, [machine])

  const loginWaiting = state.login !== null && state.login.status === 'waiting'
  const collectRunning = state.collect !== null && state.collect.collectStatus === 'running'
  // 详情阶段进行中（1201）：detailTotal 已下发且逐篇推进未完成。
  const detailCollecting = collectRunning
    && (state.collect?.detailTotal ?? 0) > 0
    && (state.collect?.detailDone ?? 0) < (state.collect?.detailTotal ?? 0)
  // 详情阶段中途停止（1201）：stopReason 非空即提示（运行中的入库阶段与终态摘要各一行）；
  // 缺口数 = 详情总量 − 已完成（停止后 done 不再推进）。验证码单独给原因文案。
  const stoppedHintOf = (collect: CollectState | null): string | null => {
    const reason = collect?.detailStopReason ?? null
    if (reason === null || reason === '') return null
    const missing = Math.max(0, (collect?.detailTotal ?? 0) - (collect?.detailDone ?? 0))
    return t(reason === 'CAPTCHA_DETECTED' ? 'accounts.detailStoppedCaptcha' : 'accounts.detailStopped', { count: missing })
  }
  const collectStoppedHint = stoppedHintOf(state.collect)
  const lastStoppedHint = stoppedHintOf(state.lastCollect)
  // 批量运行中账号卡的采集 / 登录 / 删除 / 探测入口一并禁用（xhs-collect-all
  // §2.7，与抖音 collectLocked 同口径）。
  const anyRunning = loginWaiting || collectRunning || state.probing.size > 0 || props.batchBusy
  // 最近一次采集结果摘要：直接派生自 machine 的 lastCollect 终态投影（异步终
  // 态帧同样可见）；运行中不显示，取消态 summaryOf 返回 null 不显示摘要行。
  const lastSummary = collectRunning ? null : summaryOf(state.lastCollect)
  const batchRunning = props.batch !== null && props.batch.status === 'running'
  // 采集全部的资格：存在会话 ok 的账号且浏览器可用（候选口径与 Host
  // batchCandidates 对齐：本机登录备份缺失的账号由批次条目逐个给出原因）。
  const collectable = state.accounts.some(account => account.sessionStatus === 'ok')

  return (
    <aside className={css.sidebar} aria-label={t('accounts.title')}>
      <div className={css.sidebarHead}>
        <h2 className={css.sidebarTitle}>{t('accounts.title')}</h2>
        {/* 采集全部：无账号或浏览器不可用置灰并给原因；批次运行中（或恢复确认
            在途）文案变「进行中」并禁用。 */}
        <ReasonButton
          variant='primary'
          size='sm'
          disabled={batchRunning || props.batchBusy || state.chromeAvailable === false || !collectable}
          reason={batchRunning || props.batchBusy || state.chromeAvailable === false ? undefined : !collectable ? t('accounts.collectAllBlocked') : undefined}
          onClick={props.onCollectAll}
        >
          {batchRunning || props.batchBusy ? t('accounts.collectAllRunning') : t('accounts.collectAll')}
        </ReasonButton>
      </div>
      <BatchPanel t={t} batch={props.batch} accounts={state.accounts} onCancel={props.onCancelBatch} />
      {state.chromeAvailable === false && (
        <p className={css.accountsChromeBlock} role='alert'>{t('accounts.chromeBlock')}</p>
      )}
      {state.notice !== null && <NoticeBar notice={state.notice} machine={machine} t={t} />}
      <div className={css.accountList}>
        {state.listError !== null && <p className={css.sidebarHint} role='alert'>{t(state.listError as Parameters<Translate>[0])}</p>}
        {state.accounts.length === 0
          ? <p className={css.sidebarHint}>{state.loading ? t('state.loading') : t('accounts.empty')}</p>
          : state.accounts.map(account => (
            <AccountCard
              key={account.accountId}
              t={t}
              account={account}
              selected={account.accountId === state.selectedId}
              probing={state.probing.has(account.accountId)}
              anyRunning={anyRunning}
              loginWaiting={loginWaiting}
              collectRunning={collectRunning && (state.collect?.accountId === account.accountId || state.collect?.accountId === '')}
              onProbe={accountId => { void machine.probeNow(accountId) }}
              onRelogin={() => { void machine.beginLoginFlow({ accountId: account.accountId }) }}
              onSelect={accountId => { machine.select(accountId) }}
              onCollect={accountId => { void machine.startCollectFlow(accountId) }}
              onCancelCollect={() => { void machine.cancelCollectFlow() }}
              onRemove={setRemoving}
            />
          ))}
      </div>
      <Button variant='primary' className={css.addAccountButton} disabled={loginWaiting || props.batchBusy}
        onClick={() => { void machine.beginLoginFlow({}) }}>
        {t('accounts.add')}
      </Button>
      {loginWaiting && (
        <p className={css.sidebarHint} role='status'>
          <StateDot state='ongoing' /> {t('accounts.loginWaiting')}
        </p>
      )}
      {collectRunning && (
        <p className={css.sidebarHint} role='status' aria-busy='true'>
          {/* 详情阶段进行中（1201）切详情文案；中途停止切停止提示，不做布局改动。 */}
          {detailCollecting
            ? t('accounts.collectingDetail', { done: state.collect?.detailDone ?? 0, total: state.collect?.detailTotal ?? 0 })
            : collectStoppedHint !== null
              ? collectStoppedHint
              : t('accounts.collecting', { pages: state.collect?.pagesDone ?? 0, notes: state.collect?.notesTotal ?? 0 })}
        </p>
      )}
      {!collectRunning && lastSummary !== null && (
        <p className={css.sidebarHint} role='status' data-tone={lastSummary.status}>
          {lastSummary.status === 'failed'
            ? t('sidebar.collectSummary.failed')
            : t(
              lastSummary.status === 'partial' ? 'sidebar.collectSummary.partial' : 'sidebar.collectSummary.completed',
              { works: lastSummary.works ?? 0 },
            )}
        </p>
      )}
      {!collectRunning && lastStoppedHint !== null && (
        <p className={css.sidebarHint} role='status'>{lastStoppedHint}</p>
      )}
      <RemoveModal removeAccount={removing} machine={machine} t={t} onClose={() => { setRemoving(null) }} />
    </aside>
  )
}

/** 单张账号卡片：主体切换选中，操作行按会话状态分流（探测或重新登录 + 采集 + 移除）。 */
function AccountCard(props: {
  t: Translate
  account: AccountRow
  selected: boolean
  probing: boolean
  anyRunning: boolean
  loginWaiting: boolean
  collectRunning: boolean
  onProbe: (accountId: string) => void
  onRelogin: () => void
  onSelect: (accountId: string) => void
  onCollect: (accountId: string) => void
  onCancelCollect: () => void
  onRemove: (account: AccountRow) => void
}): ReactNode {
  const t = props.t
  const account = props.account
  const name = account.nickname ?? account.accountId
  const avatarSrc = safeHttpUrl(account.avatar)
  return (
    <article className={css.accountCard} aria-current={props.selected ? 'true' : undefined}>
      <button type='button' className={css.accountCardMain} onClick={() => { props.onSelect(account.accountId) }}>
        <span className={css.accountAvatar} aria-hidden='true'>
          {avatarSrc !== null
            ? <img className={css.accountAvatarImg} src={avatarSrc} alt='' loading='lazy' referrerPolicy='no-referrer' />
            : avatarFallbackChar(name)}
        </span>
        <span className={css.accountCardBody}>
          <Tooltip label={name} onlyWhenClipped portal><span className={css.accountName}>{name}</span></Tooltip>
          <span className={css.accountMeta}>
            {account.lastCollectedAt !== null
              ? t('accounts.syncLabel', { time: formatDateTime(account.lastCollectedAt) })
              : '—'}
          </span>
          <span className={css.accountStateLine}>
            <StateDot state={account.sessionStatus === 'ok' ? 'done' : account.sessionStatus === 'expired' ? 'error' : 'idle'} />
            <span>{account.sessionStatus === 'ok' ? t('accounts.statusOk') : account.sessionStatus === 'expired' ? t('accounts.statusExpired') : t('accounts.statusUnknown')}</span>
          </span>
          {/* 发布窗口打开中（存在 running 发布 run）：警示状态点 + 说明。 */}
          {account.publishWindowOpen === true && (
            <Tooltip label={t('account.publishWindowHint')} portal><span className={css.accountStateLine}>
              <StateDot state='warning' />
              <span>{t('account.publishWindowOpen')}</span>
            </span></Tooltip>
          )}
        </span>
      </button>
      {/* 操作按会话状态分流（原账号管理页同款）+ 采集入口（运行中变取消）。 */}
      <div className={css.accountActions}>
        {account.sessionStatus === 'ok'
          ? (
            <Button variant='ghost' size='sm' disabled={props.probing || props.anyRunning}
              onClick={() => { props.onProbe(account.accountId) }}>
              {props.probing ? t('accounts.probing') : t('accounts.probe')}
            </Button>
          )
          : (
            <Button variant='ghost' size='sm' disabled={props.loginWaiting || props.anyRunning}
              onClick={props.onRelogin}>
              {t('accounts.relogin')}
            </Button>
          )}
        {props.collectRunning
          ? (
            <Button variant='ghost' size='sm' onClick={props.onCancelCollect}>
              {t('collect.cancel')}
            </Button>
          )
          : (
            <Button variant='primary' size='sm' disabled={props.anyRunning}
              onClick={() => { props.onCollect(account.accountId) }}>
              {t('sidebar.collect')}
            </Button>
          )}
        <Button variant='ghost' size='sm' className={css.dangerButton} disabled={props.anyRunning}
          onClick={() => { props.onRemove(account) }}>
          {t('accounts.removeLocal')}
        </Button>
      </div>
    </article>
  )
}

/** 通知条：成功/警告/错误均可关闭；错误走稳定码文案映射（不透出原始码）。 */
function NoticeBar(props: { notice: AccountsNotice; machine: AccountsMachine; t: Translate }): ReactNode {
  const { notice, machine, t } = props
  const text = notice.reason !== undefined ? reasonText(notice.reason, t) : t(notice.key as Parameters<Translate>[0])
  return (
    <div
      className={notice.kind === 'error' ? css.accountsNoticeError : notice.kind === 'warn' ? css.accountsNoticeWarn : css.accountsNoticeOk}
      role={notice.kind === 'error' ? 'alert' : 'status'}
    >
      <span>{text}</span>
      <button type='button' className={css.hbNoticeClose} aria-label={t('hb.close')} onClick={() => { machine.dismissNotice() }}>×</button>
    </div>
  )
}

/** 移除确认弹层（官方 Modal 承担焦点陷阱与 Esc）。 */
function RemoveModal(props: { removeAccount: AccountRow | null; machine: AccountsMachine; t: Translate; onClose: () => void }): ReactNode {
  const { removeAccount, machine, t } = props
  return (
    <Modal
      open={removeAccount !== null}
      onClose={props.onClose}
      title={t('accounts.removeLocal')}
      closeLabel={t('hb.closeDrawer')}
    >
      <p className={css.confirmText}>{t('accounts.removeConfirm')}</p>
      <div className={css.actionRow}>
        <Button variant='primary' onClick={() => {
          if (removeAccount !== null) void machine.removeAccount(removeAccount.accountId)
          props.onClose()
        }}>
          {t('action.confirmYes')}
        </Button>
        <Button variant='ghost' onClick={props.onClose}>{t('action.confirmNo')}</Button>
      </div>
    </Modal>
  )
}

/**
 * 批量采集面板（xhs-collect-all §2.7；对齐抖音 BatchPanel）：运行中显示总进度
 * （探测进度 / 采集完成数）+ 运行中账号列表 + 并发数 + 三类计数 + 取消按钮
 * （与单账号采集取消同口径：直接生效）；终态三态汇总（完成/部分完成/未完成）
 * + 熔断暂停提示 + 未完成明细（七类原因文案）。
 */
function BatchPanel(props: { t: Translate; batch: XhsBatchView | null; accounts: AccountRow[]; onCancel: () => void }): ReactNode {
  const batch = props.batch
  const t = props.t
  if (batch === null || batch.status === null) return null
  const running = batch.status === 'running'
  const nameOf = (accountId: string): string =>
    props.accounts.find(row => row.accountId === accountId)?.nickname ?? accountId
  const runningNames = batch.runningAccountIds.map(nameOf)
  const pausedCount = batch.items.filter(item => item.reason === 'risk_paused').length
  const progress = running
    ? batch.phase === 'probing'
      ? t('batch.progress.checking', { index: Math.min(batch.total, batch.probedCount + batch.skippedCount), total: batch.total })
      : batch.total > 0
        ? t('batch.progress.concurrent', { done: batch.runnableDone, total: batch.runnableTotal })
        : t('batch.progress.fallback')
    : null
  const summaryKey = batch.status === 'completed' ? 'batch.summary.completed'
    : batch.status === 'partial' ? 'batch.summary.partial'
      : 'batch.summary.failed'
  const unfinished = running ? [] : batch.items.filter(item => item.status === 'failed' || item.status === 'partial' || item.status === 'skipped')
  return (
    <div
      className={css.batchPanel}
      role={running ? 'status' : undefined}
      aria-live={running ? 'polite' : undefined}
      aria-busy={running || undefined}
      data-tone={running ? 'running' : batch.status}
    >
      {running && (
        <>
          <p className={css.batchProgress}><StateDot state='ongoing' />{progress}</p>
          {runningNames.length > 0 && (
            <p className={css.batchLine}>{t('batch.currentList', { names: runningNames.join('、') })}</p>
          )}
          {batch.concurrency > 0 && (
            <p className={css.batchLine}>{t('batch.concurrency', { count: batch.concurrency })}</p>
          )}
          <p className={css.batchLine}>
            {t('batch.counts', { completed: batch.completedCount, partial: batch.partialCount, failed: batch.failedCount, skipped: batch.skippedCount })}
          </p>
          <Button variant='ghost' size='sm' onClick={props.onCancel}>{t('batch.cancel')}</Button>
        </>
      )}
      {!running && (
        <>
          {batch.error === 'risk_paused' && (
            <p className={css.batchPaused} role='alert'>{t('batch.paused', { remaining: pausedCount })}</p>
          )}
          <p className={css.batchSummary} data-tone={batch.status === 'completed' ? 'ok' : batch.status === 'partial' ? 'partial' : 'error'} role='status'>
            {t(summaryKey, { completed: batch.completedCount, partial: batch.partialCount, failed: batch.failedCount, skipped: batch.skippedCount })}
          </p>
          {unfinished.length > 0 && (
            <div className={css.batchDetail}>
              <p className={css.batchLine}>{t('batch.unfinishedTitle')}</p>
              {unfinished.map(item => (
                <p key={item.accountId} className={css.batchItem}>
                  <span className={css.batchItemName}>{nameOf(item.accountId)}</span>
                  <span className={css.batchItemReason}>{t(batchReasonKey(item.reason))}</span>
                </p>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
