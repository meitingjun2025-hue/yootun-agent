/**
 * 账号成员弹层：编导多选，其余角色单选。目录未就绪时禁止添加编导和保存。
 * 冲突重载后按最新成员重置草稿；重载后成员仍不可读时禁用保存。
 * 保存中不关闭，焦点回归由 Modal 承担。
 * @module
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, IconChevronDownOutlineRegular, Input, Menu, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState } from '@yootun/dsh-client-ui-kit'
import { DIRECTOR_MAX, draftOf, isSameDraft, type MemberDraft } from './members.ts'
import { type Translate } from './format.ts'
import type { AccountMembers, EmployeeOption } from './schema.ts'
import type { MemberSaveFailure } from './use-workbench-modals.ts'
import css from './workbench.module.css'

/** 保存业务错误码 → 词典键（未登记码走通用保存失败文案）。 */
const MEMBER_ERROR_KEYS: Readonly<Record<string, 'member.error.accountNotFound' | 'member.error.employeeNotFound' | 'reason.MEMBER_DUPLICATE' | 'reason.MEMBER_LIMIT_EXCEEDED' | 'reason.MEMBER_SAVE_IN_PROGRESS'>> = {
  ACCOUNT_NOT_FOUND: 'member.error.accountNotFound',
  EMPLOYEE_NOT_FOUND: 'member.error.employeeNotFound',
  MEMBER_DUPLICATE: 'reason.MEMBER_DUPLICATE',
  MEMBER_LIMIT_EXCEEDED: 'reason.MEMBER_LIMIT_EXCEEDED',
  MEMBER_SAVE_IN_PROGRESS: 'reason.MEMBER_SAVE_IN_PROGRESS',
}

/** 单值角色（运营 → 拍摄 → 剪辑）。 */
const SINGLE_ROLES = ['operator', 'shooter', 'editor'] as const

type SingleRole = (typeof SINGLE_ROLES)[number]

/** 全部角色（编导为多选，其余单选；渲染顺序固定为编导 → 运营 → 拍摄 → 剪辑）。 */
type Role = 'director' | SingleRole

/** 为 8 名员工和单选的「未设置」或编导上限提示预留空间。 */
const MEMBER_MENU_VISIBLE_ROWS = 9

/** 保存业务错误码 → 文案（未登记码走通用保存失败文案）。 */
function memberErrorText(code: string, t: Translate): string {
  const key = MEMBER_ERROR_KEYS[code]
  return key !== undefined ? t(key) : t('member.error.saveFailed')
}

/** 账号成员弹层 props（页面接线；保存与重载都由页面 hook 执行）。 */
export interface MembersModalProps {
  /** 页面翻译函数。 */
  t: Translate
  /** 打开数据（账号 + 打开时刻的成员投影；冲突重载成功后由页面换入最新值）。 */
  modal: { accountId: string; accountName: string; members: AccountMembers | null }
  /** 员工目录（employee.list 的白名单投影行）。 */
  employees: EmployeeOption[]
  /** 目录加载态（未就绪时禁用编导选择与保存）。 */
  employeesState: 'loading' | 'ready' | 'error'
  /** 目录失败重试（页面重新拉取 employee.list）。 */
  onRetryEmployees(): void
  /** 保存请求在途（保存中禁用关闭与全部编辑入口）。 */
  saving: boolean
  /** 保存（页面执行 account.member.set；返回失败形态或 null = 成功已关弹层）。 */
  onConfirm: (input: { draft: MemberDraft; expectedVersion: number }) => Promise<MemberSaveFailure | null>
  /** 冲突后由页面重拉账号列表并更新 modal.members；失败返回 false。 */
  onReload: () => Promise<boolean>
  /** 关闭弹层（保存中由组件短路）。 */
  onClose(): void
}

/** 账号成员弹层组件。 */
export function MembersModal(props: MembersModalProps): ReactNode {
  const t = props.t
  // baseline：弹层当前认定的最新成员（expectedVersion 与「未改动」基线都取自它；
  // 冲突重载成功后由下面的 effect 跟随 modal.members 重置）。
  const [baseline, setBaseline] = useState(props.modal.members)
  const [draft, setDraft] = useState<MemberDraft>(() => draftOf(props.modal.members))
  const [failure, setFailure] = useState<MemberSaveFailure | null>(null)
  // 是否发生过「冲突后重载成功」；modal.members 为 null 的正常账号不得据此禁用保存。
  const [reloaded, setReloaded] = useState(false)
  const [reloadFailed, setReloadFailed] = useState(false)
  const [reloadPending, setReloadPending] = useState(false)
  const [directorMenuOpen, setDirectorMenuOpen] = useState(false)
  const [singleMenuOpen, setSingleMenuOpen] = useState<SingleRole | null>(null)
  const membersRef = useRef(props.modal.members)

  // 冲突重载成功：页面更新 modal.members（引用变化）→ 草稿、基线与版本按最新成员
  // 重置，冲突与重载失败提示清空，保存按钮随「草稿未改动」回到禁用。
  useEffect(() => {
    if (membersRef.current === props.modal.members) return
    membersRef.current = props.modal.members
    setBaseline(props.modal.members)
    setDraft(draftOf(props.modal.members))
    setFailure(null)
    setReloadFailed(false)
    setReloaded(true)
  }, [props.modal.members])

  const initialDraft = useMemo(() => draftOf(baseline), [baseline])
  const expectedVersion = baseline?.version ?? 0
  const dirty = !isSameDraft(draft, initialDraft)
  const directoryReady = props.employeesState === 'ready'
  const directoryEmpty = directoryReady && props.employees.length === 0
  const atLimit = draft.directors.length >= DIRECTOR_MAX
  const blockingFailure = failure?.kind === 'conflict' || failure?.kind === 'unknown'
  const unreadable = reloaded && baseline === null
  const saveDisabled = props.saving || !directoryReady || !dirty || blockingFailure || unreadable

  // 花名解析：实时目录优先，成员投影快照兜底（已调离员工的展示名），缺失显示「未知成员」。
  const memberNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const option of props.employees) {
      if (option.displayName !== '') names.set(option.employeeId, option.displayName)
    }
    if (baseline !== null) {
      const refs: (AccountMembers['directors'][number] | null)[] = [
        ...baseline.directors, baseline.operator, baseline.shooter, baseline.editor,
      ]
      for (const ref of refs) {
        if (ref === null) continue
        if (!names.has(ref.employeeId) && ref.displayName !== null && ref.displayName !== '') {
          names.set(ref.employeeId, ref.displayName)
        }
      }
    }
    return names
  }, [baseline, props.employees])

  const nameOf = (employeeId: string): string =>
    memberNames.get(employeeId) ?? t('member.unknown')

  /** 已选编导里不在实时目录中的 ID 列表（目录未就绪时不判定，避免误报）。 */
  const notInDirectoryIds = directoryReady
    ? draft.directors.filter(id => !props.employees.some(option => option.employeeId === id))
    : []

  const removeDirector = (employeeId: string): void => {
    setDraft(previous => ({ ...previous, directors: previous.directors.filter(id => id !== employeeId) }))
  }

  const toggleDirector = (employeeId: string): void => {
    setDraft(previous => {
      if (previous.directors.includes(employeeId)) {
        return { ...previous, directors: previous.directors.filter(id => id !== employeeId) }
      }
      if (previous.directors.length >= DIRECTOR_MAX) return previous
      return { ...previous, directors: [...previous.directors, employeeId] }
    })
  }

  const selectSingle = (role: SingleRole, employeeId: string): void => {
    setSingleMenuOpen(null)
    setDraft(previous => ({ ...previous, [role]: employeeId === '' ? null : employeeId }))
  }

  /** 编导菜单：目录为空时只有一条说明；已满 5 人时首行说明上限、未选项置灰。 */
  const directorItems: MenuEntry[] = []
  if (directoryEmpty) {
    directorItems.push({ type: 'label', id: 'member-directory-empty', text: t('member.directoryEmpty') })
  } else {
    if (atLimit) directorItems.push({ type: 'label', id: 'member-director-limit', text: t('member.directorFull') })
    for (const option of props.employees) {
      const label = option.displayName === '' ? option.employeeId : option.displayName
      const selected = draft.directors.includes(option.employeeId)
      directorItems.push({ id: option.employeeId, label, disabled: atLimit && !selected })
    }
  }

  /** 单值角色菜单：首项「未设置」+ 目录员工；当前值不在目录时追加该项。 */
  const singleItems = (role: SingleRole): MenuEntry[] => {
    const items: MenuEntry[] = [{ id: '', label: t('member.none') }]
    for (const option of props.employees) {
      items.push({ id: option.employeeId, label: option.displayName === '' ? option.employeeId : option.displayName })
    }
    const current = draft[role]
    if (current !== null && !props.employees.some(option => option.employeeId === current)) {
      items.push({ id: current, label: nameOf(current) })
    }
    return items
  }

  const submit = async (): Promise<void> => {
    if (props.saving || saveDisabled) return
    const result = await props.onConfirm({ draft, expectedVersion })
    if (result === null) return
    if (result.kind === 'conflict') {
      setReloaded(false)
      setFailure(result)
      return
    }
    setFailure(result)
    if (result.kind === 'error' && result.code === 'EMPLOYEE_NOT_FOUND') props.onRetryEmployees()
  }

  const reload = async (): Promise<void> => {
    setReloadPending(true)
    try {
      const ok = await props.onReload()
      if (!ok) setReloadFailed(true)
    } finally {
      setReloadPending(false)
    }
  }

  const directorsText = draft.directors.length === 0 ? t('member.none') : draft.directors.map(nameOf).join('、')

  /** 角色选择框（四个角色同款：outline 按钮内当前值文本 + 尾部下拉箭头）。 */
  const selectAnchor = (role: Role, text: string, open: boolean, onToggle: () => void, disabled: boolean): ReactNode => (
    <Button
      variant='outline'
      size='sm'
      className={css.memberSelectButton}
      disabled={disabled}
      aria-haspopup='menu'
      aria-expanded={open}
      aria-label={t(`member.role.${role}`)}
      onClick={onToggle}
    >
      <span className={css.memberSelectText}>{text}</span>
      <IconChevronDownOutlineRegular size={14} className={css.memberSelectCaret} />
    </Button>
  )

  const singleFields = SINGLE_ROLES.map(role => {
    const current = draft[role]
    const notInDirectory = directoryReady && current !== null
      && !props.employees.some(option => option.employeeId === current)
    return (
      <div key={role} className={css.memberRoleField}>
        <span className={css.memberFieldLabel}>{t(`member.role.${role}`)}</span>
        <Menu
          open={singleMenuOpen === role}
          onClose={() => { setSingleMenuOpen(previous => previous === role ? null : previous) }}
          portal
          maxVisibleRows={MEMBER_MENU_VISIBLE_ROWS}
          minWidthFromAnchor
          className={css.memberSelectAnchor}
          listClassName={css.memberSelectMenu}
          anchor={selectAnchor(role, current === null ? t('member.none') : nameOf(current), singleMenuOpen === role, () => { setSingleMenuOpen(previous => previous === role ? null : role) }, props.saving)}
          items={singleItems(role)}
          selectedId={current ?? ''}
          onSelect={id => { selectSingle(role, id) }}
        />
        {notInDirectory && <p className={css.memberHint}>{t('member.notInDirectory')}</p>}
      </div>
    )
  })

  return (
    <Modal
      open
      onClose={() => { if (!props.saving) props.onClose() }}
      title={t('member.modalTitle')}
      closeLabel={t('dialog.close')}
      className={css.membersDialog as string}
      contentClassName={css.detailContent as string}
      footer={(
        <>
          <Button variant='ghost' size='sm' disabled={props.saving} onClick={props.onClose}>{t('member.cancel')}</Button>
          <Button variant='primary' size='sm' disabled={saveDisabled} aria-busy={props.saving || undefined} onClick={() => { void submit() }}>
            {props.saving ? t('member.saving') : t('member.save')}
          </Button>
        </>
      )}
    >
      <div className={css.formBody}>
        <label className={css.formField}>
          <span className={css.formLabel}>{t('member.account')}</span>
          <Input value={props.modal.accountName} readOnly aria-readonly='true' />
        </label>
        <div className={css.memberRoleField}>
          <div className={css.memberFieldHead}>
            <span className={css.memberFieldLabel}>{t('member.role.director')}</span>
            <span className={css.formLabel}>{t('member.directorHint')}</span>
          </div>
          <Menu
            open={directorMenuOpen}
            onClose={() => { setDirectorMenuOpen(false) }}
            portal
            maxVisibleRows={MEMBER_MENU_VISIBLE_ROWS}
            minWidthFromAnchor
            className={css.memberSelectAnchor}
            listClassName={css.memberSelectMenu}
            anchor={selectAnchor('director', directorsText, directorMenuOpen, () => { setDirectorMenuOpen(previous => !previous) }, props.saving || !directoryReady)}
            items={directorItems}
            selectedIds={draft.directors}
            onSelect={toggleDirector}
          />
          {draft.directors.length > 0 && (
            <div className={css.memberSelectedRow}>
              {draft.directors.map(id => (
                <Tag key={id}>
                  {nameOf(id)}
                  <button
                    type='button'
                    className={css.memberRemove}
                    aria-label={t('member.remove', { name: nameOf(id) })}
                    disabled={props.saving}
                    onClick={() => { removeDirector(id) }}
                  >
                    ×
                  </button>
                </Tag>
              ))}
            </div>
          )}
          {notInDirectoryIds.length > 0 && (
            <p className={css.memberHint}>
              {notInDirectoryIds.map(id => `「${nameOf(id)}」`).join('、')}{t('member.notInDirectory')}
            </p>
          )}
        </div>
        {singleFields}
        {props.employeesState === 'loading' && (
          <p className={css.memberDirectoryNote} role='status'>{t('member.directoryLoading')}</p>
        )}
        {props.employeesState === 'error' && <DataState state='error' onRetry={props.onRetryEmployees} />}
        {directoryEmpty && <p className={css.memberDirectoryEmpty}>{t('member.directoryEmpty')}</p>}
        {unreadable ? (
          <div className={css.memberErrorBlock} role='alert'>
            <p className={css.formError}>{t('member.error.unreadable')}</p>
          </div>
        ) : failure !== null && (
          <div className={css.memberErrorBlock} role='alert'>
            {failure.kind === 'conflict' || failure.kind === 'unknown' ? (
              <>
                <p className={css.formError}>
                  {failure.kind === 'conflict'
                    ? t('member.error.conflict')
                    : failure.reconciled
                      ? t('member.error.unknownDiffers')
                      : t('member.error.unknownUnverified')}
                </p>
                {reloadFailed && <p className={css.formError}>{t('member.reloadFailed')}</p>}
                <Button variant='outline' size='sm' disabled={props.saving || reloadPending} onClick={() => { void reload() }}>
                  {t('member.reload')}
                </Button>
              </>
            ) : (
              <p className={css.formError}>
                {memberErrorText(failure.code, t)}
              </p>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}
