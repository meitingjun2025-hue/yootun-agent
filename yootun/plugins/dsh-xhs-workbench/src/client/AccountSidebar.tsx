/**
 * 左侧账号管理栏（账号作品页左栏，xhs-work-list §2.6；由 AccountsPage 改造，
 * accounts-machine.ts 的登录 / 探测 / 采集 / 取消 / 删除逻辑全部保留）：标题
 * 行「账号管理 + 采集全部（占位）」→ 通知条（成功/警告/错误可关闭；错误走稳
 * 定码文案映射）→ 账号卡片列表（头像/昵称/最近同步/会话状态行（含发布窗口
 * 打开中标识）+ 按会话状态分流的 ghost sm 操作：检测或重新登录 + 采集（运行
 * 中变取消）+ 红字移除本地）→ 添加账号宽主按钮 → 登录等待提示 → 采集进度
 * （运行中页数/作品数）与最近一次采集结果摘要行（成功 / 部分成功 / 失败 +
 * 入库作品数，取 collect.start 结果投影）。Chrome 缺失时栏内阻断提示。
 * @module
 */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, Modal, StateDot, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ReasonButton } from '@yootun/dsh-client-ui-kit'
import { avatarFallbackChar, formatDateTime, reasonText, safeHttpUrl, type Translate } from './format.ts'
import css from './workbench.module.css'
import { createAccountsMachineWithHost, type AccountRow, type AccountsMachine, type AccountsNotice, type CollectState } from './accounts-machine.ts'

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

/** 终态 run 投影 → 摘要（取消态不给摘要行：取消未保存，无作品数可报）。 */
function summaryOf(collect: CollectState): CollectSummaryView | null {
  const status = collect.collectStatus
  if (status !== 'completed' && status !== 'partial' && status !== 'failed') return null
  const result = collect.result
  const works = typeof result?.succeededWorkCount === 'number' && Number.isFinite(result.succeededWorkCount)
    ? result.succeededWorkCount
    : Array.isArray(result?.ingest?.succeededWorkIds) ? result.ingest.succeededWorkIds.length : null
  return { status, works }
}

export interface AccountSidebarProps { t: Translate }

/**
 * Render the account sidebar (标题 + 通知条 + 账号卡列表 + 添加 + 登录等待 +
 * 采集进度与结果摘要).
 * @param props - page translator.
 * @returns the sidebar node.
 */
export function AccountSidebar(props: AccountSidebarProps): ReactNode {
  const t = props.t
  const machine = getAccountsMachine()
  const state = useSyncExternalStore(machine.subscribe, machine.get, machine.get)
  const [removing, setRemoving] = useState<AccountRow | null>(null)
  // 最近一次采集终态摘要（machine 收敛后清运行态，摘要行由本组件本地保留）。
  const [lastSummary, setLastSummary] = useState<CollectSummaryView | null>(null)

  // 生命周期：进入时拉列表/恢复轮询，离开时停轮询（单例状态跨切换保留）；
  // 终态帧捕获摘要（machine 的 settleCollectTerminal 随后清 collect）。
  useEffect(() => {
    machine.init()
    return () => { machine.stop() }
  }, [machine])

  useEffect(() => {
    const collect = state.collect
    if (collect !== null) {
      const summary = summaryOf(collect)
      if (summary !== null) setLastSummary(summary)
    }
  }, [state.collect])

  const loginWaiting = state.login !== null && state.login.status === 'waiting'
  const collectRunning = state.collect !== null && state.collect.collectStatus === 'running'
  const anyRunning = loginWaiting || collectRunning || state.probing.size > 0

  return (
    <aside className={css.sidebar} aria-label={t('accounts.title')}>
      <div className={css.sidebarHead}>
        <h2 className={css.sidebarTitle}>{t('accounts.title')}</h2>
        {/* 采集全部：占位按钮，功能随「采集全部」单接入（置灰防误触）。 */}
        <ReasonButton variant='primary' size='sm' disabled reason={t('accounts.collectAllSoon')}>
          {t('accounts.collectAll')}
        </ReasonButton>
      </div>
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
      <Button variant='primary' className={css.addAccountButton} disabled={loginWaiting}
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
          {t('accounts.collecting', { pages: state.collect?.pagesDone ?? 0, notes: state.collect?.notesTotal ?? 0 })}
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
