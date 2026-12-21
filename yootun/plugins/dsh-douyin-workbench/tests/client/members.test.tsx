/**
 * 账号成员 client 测试（W4a 数据层 + W4b 弹层 + W4c 总览与分析页；1214 实施单
 * §6.6–§6.9 / §7.2）：members 投影读取器、employee.list 选项读取器、members.ts
 * 纯函数（含保存后筛选校准）、与 Host 侧 readMembersPayload 的同规则对拍、经
 * readAccounts / readOverview / readAnalysis 的真实投影、词典增删键与占位符契
 * 约、成员弹层组件行为（四行角色选择框与编导多选上限、三个单选、下拉无搜索
 * 与 portal 渲染、目录状态、保存禁用矩阵、错误与冲突重载）、useWorkbenchModals
 * 成员流（目录序号守卫、保存收尾、冲突重载；未决结果默认核对——明确拒绝码
 * 之外的错误一律先核对原账号成员与版本，保存锁保持到核对结束）、作品页工具栏
 * 入口文案、总览编导列悬浮卡与成员筛选、refreshSeq 重查、分析页成员行、
 * 保存后校准整页收尾。
 * 运行：`npx vitest run`（tests/client/**，vitest 配置 include 覆盖）。
 * @module
 */
// @vitest-environment jsdom
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, renderHook, act } from '@testing-library/react'
import { createKitTranslate, en as kitEn, KitLocaleProvider } from '@yootun/dsh-client-ui-kit'
import { MembersModal } from '../../src/client/MembersModal.tsx'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import { WorksPanel } from '../../src/client/WorksPanel.tsx'
import { useWorkbenchModals, type WorkbenchModalDeps } from '../../src/client/use-workbench-modals.ts'
import { DEFAULT_WORK_SORT } from '../../src/client/format.ts'
import {
  readAccounts, readAnalysis, readOverview,
  readEmployeeOptions, readMembers,
  type AccountMembers, type AccountRow, type CatalogEntry, type EmployeeOption,
} from '../../src/client/schema.ts'
import {
  DIRECTOR_MAX, accountInMemberScope, calibrateMemberFilters, draftOf, hasAnyMember,
  isSameDraft, matchesSaveIntent, memberCardRowsOf, memberIdsOf, memberOptionsOf, roleLinesOf,
  type MemberDraft,
} from '../../src/client/members.ts'
import { DEFAULT_OVERVIEW_FILTERS, OverviewPage, type OverviewFilters } from '../../src/client/OverviewPage.tsx'
import { AnalysisPage } from '../../src/client/AnalysisPage.tsx'
import { readMembersPayload } from '../../src/members.ts'
import { en, zh, type DouyinLocaleKey } from '../../src/client/locales.ts'
import memberCss from '../../src/client/workbench.module.css'

const apiMock = vi.hoisted(() => ({ hostAction: vi.fn() }))

vi.mock('../../src/client/api.ts', () => apiMock)

afterEach(cleanup)

/** en 词典直取的翻译函数（与组件测试同构底盘）。 */
const t = (key: DouyinLocaleKey, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

/** 成员引用构造。 */
const ref = (employeeId: string, displayName: string | null): { employeeId: string; displayName: string | null } => ({ employeeId, displayName })

/** 全键成员投影构造（缺省为空成员结构，version 3）。 */
const membersOf = (overrides: Partial<AccountMembers> = {}): AccountMembers => ({
  version: 3, directors: [], operator: null, shooter: null, editor: null, ...overrides,
})

/** 员工目录选项构造。 */
const employee = (employeeId: string, displayName: string): EmployeeOption =>
  ({ employeeId, displayName, account: `${displayName}.a`, department: '新媒体部' })

/** 带成员投影的账号行构造（其余字段取最小合法值）。 */
const accountRowOf = (accountId: string, members: AccountMembers | null, nickname: string | null = null): AccountRow => ({
  accountId, nickname, avatar: null, fanCount: 10, sessionStatus: 'ok', sessionCheckedAt: null,
  lastCollectedAt: null, members, deleteState: 'none', isPending: false,
})

/** 目录项构造（成员字段按需覆盖）。 */
const catalogEntry = (accountId: string, members: AccountMembers | null): CatalogEntry => ({
  accountId, nickname: null, workCount: 1, members,
})

describe('DIRECTOR_MAX', () => {
  it('编导上限等于 5（与 tools MEMBER_DIRECTOR_MAX、路由 maxItems 同值，对账另见 source-conventions.test.ts）', () => {
    expect(DIRECTOR_MAX).toBe(5)
  })
})

describe('hasAnyMember', () => {
  it('null 为 false；四个角色全空为 false', () => {
    expect(hasAnyMember(null)).toBe(false)
    expect(hasAnyMember(membersOf())).toBe(false)
  })

  it('仅编导或仅单值任一非空为 true', () => {
    expect(hasAnyMember(membersOf({ directors: [ref('e1', '陈一')] }))).toBe(true)
    expect(hasAnyMember(membersOf({ operator: ref('e2', '李四') }))).toBe(true)
    expect(hasAnyMember(membersOf({ shooter: ref('e3', null) }))).toBe(true)
    expect(hasAnyMember(membersOf({ editor: ref('e4', '王五') }))).toBe(true)
  })
})

describe('memberIdsOf', () => {
  it('按编导存储顺序 → 运营 → 拍摄 → 剪辑汇总；null 为空数组', () => {
    const members = membersOf({
      directors: [ref('d1', '陈一'), ref('d2', '李四')],
      operator: ref('o1', '王五'),
      shooter: ref('s1', '赵六'),
      editor: ref('ed1', '钱七'),
    })
    expect(memberIdsOf(members)).toEqual(['d1', 'd2', 'o1', 's1', 'ed1'])
    expect(memberIdsOf(null)).toEqual([])
  })

  it('兼任同一员工只出现一次（保首次出现序）', () => {
    const members = membersOf({
      directors: [ref('e1', '陈一'), ref('e2', '李四')],
      operator: ref('e2', '李四'),
      shooter: ref('e1', '陈一'),
    })
    expect(memberIdsOf(members)).toEqual(['e1', 'e2'])
  })
})

describe('accountInMemberScope', () => {
  it('任一角色命中为 true，否则 false；null 成员数据恒 false', () => {
    const members = membersOf({ directors: [ref('d1', '陈一')], editor: ref('ed1', '钱七') })
    expect(accountInMemberScope(members, 'd1')).toBe(true)
    expect(accountInMemberScope(members, 'ed1')).toBe(true)
    expect(accountInMemberScope(members, 'other')).toBe(false)
    expect(accountInMemberScope(null, 'd1')).toBe(false)
  })
})

describe('memberOptionsOf', () => {
  it('跨账号按 employeeId 去重；有花名按 zh-Hans-CN 排序', () => {
    const catalog = [
      catalogEntry('a1', membersOf({ directors: [ref('z', '张三')] })),
      catalogEntry('a2', membersOf({ operator: ref('c', '陈一'), shooter: ref('l', '李四') })),
    ]
    expect(memberOptionsOf(catalog)).toEqual([
      { employeeId: 'c', label: '陈一' },
      { employeeId: 'l', label: '李四' },
      { employeeId: 'z', label: '张三' },
    ])
  })

  it('花名为 null 或空串的以 employeeId 为标签排最后（内部按 employeeId 排序）', () => {
    const catalog = [
      catalogEntry('a1', membersOf({ directors: [ref('w', '王五'), ref('b', null)], editor: ref('d', '') })),
      catalogEntry('a2', membersOf({ operator: ref('a', null) })),
    ]
    expect(memberOptionsOf(catalog)).toEqual([
      { employeeId: 'w', label: '王五' },
      { employeeId: 'a', label: 'a' },
      { employeeId: 'b', label: 'b' },
      { employeeId: 'd', label: 'd' },
    ])
  })

  it('同一 employeeId 多次出现取首个花名；空目录为空数组；目录成员为 null 不产生选项', () => {
    const catalog = [
      catalogEntry('a1', membersOf({ operator: ref('e1', '李四') })),
      catalogEntry('a2', membersOf({ directors: [ref('e1', '陈一')] })),
    ]
    expect(memberOptionsOf(catalog)).toEqual([{ employeeId: 'e1', label: '李四' }])
    expect(memberOptionsOf([])).toEqual([])
    expect(memberOptionsOf([catalogEntry('a3', null)])).toEqual([])
  })
})

describe('draftOf', () => {
  it('null 成员数据 → directors 空数组且三个单值为 null', () => {
    expect(draftOf(null)).toEqual({ directors: [], operator: null, shooter: null, editor: null })
  })

  it('值为各角色 employeeId，编导顺序保留', () => {
    const members = membersOf({
      directors: [ref('d2', '李四'), ref('d1', '陈一')],
      operator: ref('o1', '王五'),
      editor: ref('ed1', '钱七'),
    })
    expect(draftOf(members)).toEqual({ directors: ['d2', 'd1'], operator: 'o1', shooter: null, editor: 'ed1' })
  })
})

describe('isSameDraft', () => {
  const base: MemberDraft = { directors: ['d1', 'd2'], operator: 'o1', shooter: null, editor: 'e9' }

  it('完全相等为 true', () => {
    expect(isSameDraft(base, { directors: ['d1', 'd2'], operator: 'o1', shooter: null, editor: 'e9' })).toBe(true)
  })

  it('directors 顺序不同即不等；长度不同即不等', () => {
    expect(isSameDraft(base, { ...base, directors: ['d2', 'd1'] })).toBe(false)
    expect(isSameDraft(base, { ...base, directors: ['d1'] })).toBe(false)
  })

  it('任一单值不同即不等', () => {
    expect(isSameDraft(base, { ...base, operator: null })).toBe(false)
    expect(isSameDraft(base, { ...base, shooter: 's1' })).toBe(false)
    expect(isSameDraft(base, { ...base, editor: null })).toBe(false)
  })
})

describe('matchesSaveIntent（1215 F14 未知结果核对）', () => {
  const draft: MemberDraft = { directors: ['d1', 'd2'], operator: 'o1', shooter: null, editor: null }

  it('版本恰为保存前 +1 且四角色全量一致（directors 保序）为 true', () => {
    const latest = membersOf({ version: 3, directors: [ref('d1', '陈一'), ref('d2', '李四')], operator: ref('o1', '王五') })
    expect(matchesSaveIntent(latest, draft, 2)).toBe(true)
  })

  it('版本不是保存前 +1 即为 false——角色相同不足以断言收据成功', () => {
    const latest = membersOf({ version: 3, directors: [ref('d1', '陈一'), ref('d2', '李四')], operator: ref('o1', '王五') })
    expect(matchesSaveIntent(latest, draft, 3)).toBe(false)
    expect(matchesSaveIntent(latest, draft, 1)).toBe(false)
    expect(matchesSaveIntent(latest, draft, 0)).toBe(false)
  })

  it('版本 +1 但任一角色不同为 false（含 directors 顺序不同）', () => {
    expect(matchesSaveIntent(
      membersOf({ version: 3, directors: [ref('d2', '李四'), ref('d1', '陈一')], operator: ref('o1', '王五') }), draft, 2,
    )).toBe(false)
    expect(matchesSaveIntent(
      membersOf({ version: 3, directors: [ref('d1', '陈一'), ref('d2', '李四')], shooter: ref('s1', '赵六') }), draft, 2,
    )).toBe(false)
  })

  it('成员数据不可读为 false；清空意图与全空成员（版本 +1）匹配', () => {
    expect(matchesSaveIntent(null, draft, 2)).toBe(false)
    const emptyDraft: MemberDraft = { directors: [], operator: null, shooter: null, editor: null }
    expect(matchesSaveIntent(membersOf({ version: 1 }), emptyDraft, 0)).toBe(true)
    expect(matchesSaveIntent(membersOf({ version: 2, operator: ref('o1', '王五') }), emptyDraft, 1)).toBe(false)
  })
})

describe('roleLinesOf', () => {
  it('只列已设置角色，顺序固定为编导、运营、拍摄、剪辑；花名 null 保留', () => {
    const members = membersOf({
      directors: [ref('d1', '陈一'), ref('d2', null)],
      shooter: ref('s1', '赵六'),
      editor: ref('ed1', null),
    })
    expect(roleLinesOf(members)).toEqual([
      { role: 'director', names: ['陈一', null] },
      { role: 'shooter', names: ['赵六'] },
      { role: 'editor', names: [null] },
    ])
  })

  it('null 成员数据与四角色全空均为空数组', () => {
    expect(roleLinesOf(null)).toEqual([])
    expect(roleLinesOf(membersOf())).toEqual([])
  })
})

describe('memberCardRowsOf（总览编导列悬浮卡行）', () => {
  it('固定四行：编导「、」连接、花名 null 替换为 unknownLabel、未设置角色为 null', () => {
    const rows = memberCardRowsOf(
      membersOf({ directors: [ref('d1', '陈一'), ref('d2', null)], operator: ref('o1', '王五') }),
      '未知',
    )
    expect(rows.map(row => row.role)).toEqual(['director', 'operator', 'shooter', 'editor'])
    expect(rows.map(row => row.text)).toEqual(['陈一、未知', '王五', null, null])
  })

  it('编导为空时保留其他角色；无成员数据或四项全空时各行均为 null', () => {
    expect(memberCardRowsOf(membersOf({ operator: ref('o1', '王五') }), '未知').map(row => row.text))
      .toEqual([null, '王五', null, null])
    expect(memberCardRowsOf(null, '未知').map(row => row.text)).toEqual([null, null, null, null])
    expect(memberCardRowsOf(membersOf(), '未知').map(row => row.text)).toEqual([null, null, null, null])
  })

  it('花名空串同缺失替换', () => {
    expect(memberCardRowsOf(membersOf({ shooter: ref('s1', '') }), '未知').map(row => row.text))
      .toEqual([null, null, '未知', null])
  })
})

describe('calibrateMemberFilters（W4c 保存后筛选校准）', () => {
  it('筛选成员已无人挂载 → memberEmployeeId 与 accountIds 一起清空', () => {
    const previous: OverviewFilters = { ...DEFAULT_OVERVIEW_FILTERS, memberEmployeeId: 'e1', accountIds: ['acc-1'] }
    expect(calibrateMemberFilters(previous, [accountRowOf('acc-1', membersOf())])).toEqual({ ...DEFAULT_OVERVIEW_FILTERS })
  })

  it('成员有人挂载但已选账号不在刷新目录 → 只清空 accountIds', () => {
    const previous: OverviewFilters = { ...DEFAULT_OVERVIEW_FILTERS, memberEmployeeId: 'e1', accountIds: ['acc-gone'] }
    expect(calibrateMemberFilters(previous, [accountRowOf('acc-1', membersOf({ operator: ref('e1', '陈一') }))]))
      .toEqual({ ...DEFAULT_OVERVIEW_FILTERS, memberEmployeeId: 'e1' })
  })

  it('成员有人挂载但已选账号不在该成员范围 → 只清空 accountIds', () => {
    const previous: OverviewFilters = { ...DEFAULT_OVERVIEW_FILTERS, memberEmployeeId: 'e1', accountIds: ['acc-2'] }
    expect(calibrateMemberFilters(previous, [
      accountRowOf('acc-1', membersOf({ operator: ref('e1', '陈一') })),
      accountRowOf('acc-2', membersOf({ shooter: ref('e2', '李四') })),
    ])).toEqual({ ...DEFAULT_OVERVIEW_FILTERS, memberEmployeeId: 'e1' })
  })

  it('本次保存的账号在刷新后成员包含筛选成员 → 保留（返回原对象引用不变）', () => {
    const previous: OverviewFilters = { ...DEFAULT_OVERVIEW_FILTERS, memberEmployeeId: 'e1', accountIds: ['acc-1'] }
    const rows = [accountRowOf('acc-1', membersOf({ directors: [ref('e1', '陈一')] }))]
    expect(calibrateMemberFilters(previous, rows)).toBe(previous)
  })

  it('筛选为空（全部）或已选账号为空时无需变更 → 原样返回原对象', () => {
    expect(calibrateMemberFilters(DEFAULT_OVERVIEW_FILTERS, [])).toBe(DEFAULT_OVERVIEW_FILTERS)
    const noAccount: OverviewFilters = { ...DEFAULT_OVERVIEW_FILTERS, memberEmployeeId: 'e1' }
    expect(calibrateMemberFilters(noAccount, [accountRowOf('acc-1', membersOf({ operator: ref('e1', '陈一') }))])).toBe(noAccount)
  })
})

describe('readMembers 合法矩阵', () => {
  it('全键满员、version 0、directors 空数组、单值 null、花名 null 均读出', () => {
    const full = {
      version: 2,
      directors: [ref('d1', '陈一'), ref('d2', '李四')],
      operator: ref('o1', '王五'),
      shooter: ref('s1', null),
      editor: null,
    }
    expect(readMembers(full)).toEqual(full)
    expect(readMembers({ version: 0, directors: [], operator: null, shooter: null, editor: null }))
      .toEqual({ version: 0, directors: [], operator: null, shooter: null, editor: null })
  })

  it('返回的 directors 是新数组（改动不影响原值）', () => {
    const source = { version: 1, directors: [ref('d1', '陈一')], operator: null, shooter: null, editor: null }
    const members = readMembers(source)
    expect(members).not.toBeNull()
    members!.directors.push(ref('d2', '李四'))
    expect(source.directors).toHaveLength(1)
  })
})

describe('readMembers 畸形矩阵', () => {
  const malformed: unknown[] = [
    null,
    42,
    'members',
    [ref('d1', '陈一')],
    {},
    { directors: [], operator: null, shooter: null, editor: null },
    { version: '1', directors: [], operator: null, shooter: null, editor: null },
    { version: -1, directors: [], operator: null, shooter: null, editor: null },
    { version: 2 ** 53, directors: [], operator: null, shooter: null, editor: null },
    { version: 1, operator: null, shooter: null, editor: null },
    { version: 1, directors: 'no', operator: null, shooter: null, editor: null },
    { version: 1, directors: ['d1'], operator: null, shooter: null, editor: null },
    { version: 1, directors: [{ displayName: '陈一' }], operator: null, shooter: null, editor: null },
    { version: 1, directors: [ref('', '陈一')], operator: null, shooter: null, editor: null },
    { version: 1, directors: [{ employeeId: 'd1', displayName: 7 }], operator: null, shooter: null, editor: null },
    { version: 1, directors: [], shooter: null, editor: null },
    { version: 1, directors: [], operator: 'o1', shooter: null, editor: null },
    { version: 1, directors: [], operator: null, shooter: 3, editor: null },
    { version: 1, directors: [], operator: null, shooter: null },
  ]
  it('非对象、version 与 directors 与单值各项畸形一律整体返回 null', () => {
    for (const sample of malformed) expect(readMembers(sample), JSON.stringify(sample) ?? String(sample)).toBeNull()
  })
})

describe('readMembers 与 Host 侧 readMembersPayload 对拍', () => {
  const valid = [
    { version: 1, directors: [ref('d1', '陈一')], operator: ref('o1', '王五'), shooter: ref('s1', null), editor: ref('e1', '钱七') },
    { version: 0, directors: [], operator: null, shooter: null, editor: null },
    { version: 2 ** 31 - 1, directors: [ref('d1', null), ref('d2', '李四')], operator: null, shooter: null, editor: null },
    { version: 5, directors: [], operator: ref('o1', ''), shooter: ref('s1', '赵六'), editor: null },
  ]
  it('同一批合法与畸形样本两份实现结果完全相等（规则一致锁）', () => {
    const samples: unknown[] = [...valid, ...[
      null,
      'members',
      0,
      {},
      { directors: [], operator: null, shooter: null, editor: null },
      { version: 1.5, directors: [], operator: null, shooter: null, editor: null },
      { version: -0, directors: [], operator: null, shooter: null, editor: null },
      { version: 1, directors: {}, operator: null, shooter: null, editor: null },
      { version: 1, directors: [null], operator: null, shooter: null, editor: null },
      { version: 1, directors: [{ employeeId: 'd1' }], operator: null, shooter: null, editor: null },
      { version: 1, directors: [], operator: {}, shooter: null, editor: null },
      { version: 1, directors: [], operator: null, shooter: undefined, editor: null },
      { version: 1, directors: [], operator: null, shooter: null, editor: [] },
    ]]
    expect(samples.length).toBeGreaterThanOrEqual(12)
    for (const sample of samples) {
      expect(readMembers(sample), JSON.stringify(sample) ?? String(sample)).toEqual(readMembersPayload(sample))
    }
  })
})

describe('readEmployeeOptions', () => {
  it('四键白名单：角色、Key 掩码、可用余额、实名、部门路径不进入返回值', () => {
    const options = readEmployeeOptions({
      employees: [{
        employeeId: 'e1', displayName: '陈一', account: 'director.a', department: '新媒体部',
        roleId: 'r1', llmKeyMasked: 'sk-***', availableHours: 8, realName: '真名甲', departmentPath: '公司/新媒体部',
      }],
    })
    expect(options).toEqual([{ employeeId: 'e1', displayName: '陈一', account: 'director.a', department: '新媒体部' }])
    expect(Object.keys(options[0]!).sort()).toEqual(['account', 'department', 'displayName', 'employeeId'])
  })

  it('保持服务端顺序；缺 employeeId、空串 employeeId、displayName 非字符串与行非对象均丢弃', () => {
    const options = readEmployeeOptions({
      employees: [
        { employeeId: 'e2', displayName: '李四' },
        { displayName: '无 ID' },
        { employeeId: '', displayName: '空 ID' },
        { employeeId: 'e3', displayName: 7 },
        'not-an-object',
        { employeeId: 'e1', displayName: '陈一' },
      ],
    })
    expect(options.map(option => option.employeeId)).toEqual(['e2', 'e1'])
  })

  it('account 与 department 缺失或非字符串归 null', () => {
    const options = readEmployeeOptions({
      employees: [
        { employeeId: 'e1', displayName: '陈一', account: 1, department: null },
        { employeeId: 'e2', displayName: '李四' },
      ],
    })
    expect(options[0]).toEqual({ employeeId: 'e1', displayName: '陈一', account: null, department: null })
    expect(options[1]).toEqual({ employeeId: 'e2', displayName: '李四', account: null, department: null })
  })

  it('employees 非数组或载荷为空对象时返回空数组', () => {
    expect(readEmployeeOptions({ employees: 'no' })).toEqual([])
    expect(readEmployeeOptions({})).toEqual([])
  })
})

describe('members 经真实投影', () => {
  const accountRow = (accountId: string, members: unknown) => ({
    accountId, nickname: `昵称-${accountId}`, fanCount: 10, sessionStatus: 'ok',
    sessionCheckedAt: null, lastCollectedAt: null,
    deleteState: 'none', isPending: false, members,
  })
  const memberWire = membersOf({ version: 4, directors: [ref('d1', '陈一')], operator: ref('o1', '王五') })

  it('accounts.list 账号行带 members 读出、缺键为 null；ownerName 键被忽略', () => {
    const rows = readAccounts({ accounts: [accountRow('a1', memberWire), accountRow('a2', undefined)] })
    expect(rows[0]!.members).toEqual(memberWire)
    expect(rows[1]!.members).toBeNull()
    // ownerName 删除后读取器不再读该键（mock 残留不产生投影字段）。
    expect('ownerName' in rows[0]!).toBe(false)
  })

  it('畸形 members 在投影中降级为 null，不报错', () => {
    const rows = readAccounts({ accounts: [accountRow('a1', { version: -1 })] })
    expect(rows[0]!.members).toBeNull()
  })

  it('overview.get 排行行与目录项带 members 读出、缺键为 null', () => {
    const payload = {
      overview: {
        summary: {},
        accounts: [accountRow('a1', memberWire)],
        accountOptions: [
          { accountId: 'a1', nickname: '昵称-a1', workCount: 3, members: memberWire },
          { accountId: 'a2', nickname: '昵称-a2', workCount: 0 },
        ],
        hotWorks: [],
        accountTotal: 2,
      },
    }
    const data = readOverview(payload)
    expect(data.accounts[0]!.members).toEqual(memberWire)
    expect(data.catalog).toHaveLength(2)
    expect(data.catalog[0]!.members).toEqual(memberWire)
    expect(data.catalog[1]!.members).toBeNull()
  })

  it('account.analysis 账号块 members 随投影读出、缺键为 null', () => {
    const withMembers = readAnalysis({ analysis: { account: accountRow('a1', memberWire), kpi: {} } })
    expect(withMembers.account!.members).toEqual(memberWire)
    const withoutMembers = readAnalysis({ analysis: { account: accountRow('a2', undefined), kpi: {} } })
    expect(withoutMembers.account!.members).toBeNull()
  })
})

describe('词典新增键（W4a）', () => {
  const memberKeys = [
    'member.modalTitle', 'member.account', 'member.role.director', 'member.role.operator',
    'member.role.shooter', 'member.role.editor', 'member.directorHint',
    'member.directorFull', 'member.remove', 'member.none', 'member.notInDirectory',
    'member.unknown', 'member.directoryLoading', 'member.directoryEmpty', 'member.saved',
    'member.save', 'member.cancel', 'member.saving',
    'member.error.employeeNotFound', 'member.error.accountNotFound', 'member.error.conflict',
    'member.error.unknownDiffers', 'member.error.unknownUnverified', 'member.reconciledSaved',
    'member.reload', 'member.reloadFailed', 'member.error.saveFailed', 'member.error.unreadable',
    'overview.filter.member', 'overview.member.all', 'overview.chip.member', 'overview.col.director',
    'works.membersUnset', 'works.membersAdd', 'works.membersEdit',
    'promotion.cancel', 'promotion.saving', 'promotion.save',
  ] as const

  it('member.*、overview 成员、works.members*、promotion 按钮键在 zh 与 en 中存在', () => {
    for (const key of memberKeys) {
      expect(zh[key], key).toBeDefined()
      expect(en[key], key).toBeDefined()
      expect(typeof en[key], key).toBe('string')
    }
  })

  it('含占位符的键 zh 与 en 占位符集合一致（member.remove {name}、overview.chip.member {value}）', () => {
    const tokens = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/gu)].map(match => match[1]!).sort()
    expect(tokens(en['member.remove'])).toEqual(tokens(zh['member.remove']))
    expect(tokens(zh['member.remove'])).toEqual(['name'])
    expect(tokens(en['overview.chip.member'])).toEqual(tokens(zh['overview.chip.member']))
    expect(tokens(zh['overview.chip.member'])).toEqual(['value'])
  })
})

describe('词典删除键（W4c）', () => {
  const removedKeys = [
    'owner.modalTitle', 'owner.account', 'owner.field', 'owner.save', 'owner.cancel',
    'owner.saving', 'owner.saved', 'owner.error.required', 'owner.error.invalid',
    'owner.error.accountNotFound', 'owner.error.saveFailed',
    'overview.filter.owner', 'overview.owner.all', 'overview.chip.owner', 'overview.col.owner',
    'works.ownerLabel', 'works.ownerNotSet', 'works.ownerAdd', 'works.ownerEdit',
    'analysis.owner',
  ] as const

  it('owner 组旧键（负责人弹层/总览筛选与列/作品入口/分析页行）在 zh 与 en 中都不存在', () => {
    for (const key of removedKeys) {
      expect(key in zh, `zh ${key}`).toBe(false)
      expect(key in en, `en ${key}`).toBe(false)
    }
  })

  it('编导选择框不使用独立的「添加编导」文案', () => {
    expect('member.directorAdd' in zh).toBe(false)
    expect('member.directorAdd' in en).toBe(false)
  })

  it('reason.OWNER_NAME_REQUIRED 与 reason.OWNER_NAME_INVALID 保留（主理人稳定码仍在白名单）', () => {
    expect(zh['reason.OWNER_NAME_REQUIRED']).toBeDefined()
    expect(en['reason.OWNER_NAME_REQUIRED']).toBeDefined()
    expect(zh['reason.OWNER_NAME_INVALID']).toBeDefined()
    expect(en['reason.OWNER_NAME_INVALID']).toBeDefined()
  })
})


describe('账号成员弹层（W4b）', () => {
  /** 弹层 props 底盘（onConfirm/onReload 默认成功；overrides 覆盖后仍为完整 props）。 */
  const modalProps = (overrides: Partial<Parameters<typeof MembersModal>[0]> = {}): Parameters<typeof MembersModal>[0] => ({
    t,
    modal: { accountId: 'acc-1', accountName: '账号一', members: membersOf({ version: 2 }) },
    employees: [employee('e1', '陈一'), employee('e2', '李四'), employee('e3', '王五')],
    employeesState: 'ready',
    onRetryEmployees: vi.fn(),
    saving: false,
    onConfirm: vi.fn(async () => null),
    onReload: vi.fn(async () => true),
    onClose: vi.fn(),
    ...overrides,
  })

  const renderModal = (props: Parameters<typeof MembersModal>[0]) =>
    render(<KitLocaleProvider value={createKitTranslate(kitEn)}><MembersModal {...props} /></KitLocaleProvider>)

  const openDirectorMenu = (): void => {
    fireEvent.click(screen.getByRole('button', { name: en['member.role.director'] }))
  }

  it('打开即渲染账号名称只读、四个角色选择框（当前值或「未设置」）；草稿未改动时保存禁用', () => {
    renderModal(modalProps())
    expect(screen.getByRole('dialog', { name: 'Account members' })).not.toBeNull()
    const accountInput = screen.getByLabelText('Account name') as HTMLInputElement
    expect(accountInput.value).toBe('账号一')
    expect(accountInput.readOnly).toBe(true)
    // 四个角色各一行带下拉箭头的选择框：编导空显示「未设置」。
    expect(screen.getByRole('button', { name: 'Director' }).textContent).toContain(en['member.none'])
    expect(screen.getByRole('button', { name: 'Operator' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Videographer' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Editor' })).not.toBeNull()
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(true)
  })

  it.each(['Director', 'Operator', 'Videographer', 'Editor'])('%s 菜单不带搜索，并为 8 名员工与首行预留空间', role => {
    const employees = Array.from({ length: 8 }, (_, i) => employee(`e${i}`, `员工${i}`))
    renderModal(modalProps({ employees }))
    const trigger = screen.getByRole('button', { name: role })
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu')
    expect(screen.getByRole('dialog').contains(menu)).toBe(false)
    expect(menu.hasAttribute('data-match-anchor-width')).toBe(true)
    expect(menu.style.getPropertyValue('--dsh-menu-visible-rows')).toBe('9')
    expect(menu.querySelector('input')).toBeNull()
    expect(screen.getByRole('menuitem', { name: '员工7' })).not.toBeNull()
    expect(trigger.parentElement?.className).toContain(memberCss.memberSelectAnchor)
    expect(menu.className).toContain(memberCss.memberSelectMenu)
  })

  it('编导选两人：菜单选中不关闭、Tag 出现、载荷 draft.directors 顺序保留且未设置角色不出现', async () => {
    const props = modalProps()
    renderModal(props)
    openDirectorMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    // 选中不关闭：菜单仍开着，可继续点选。
    fireEvent.click(screen.getByRole('menuitem', { name: '李四' }))
    // Tag 以内嵌移除按钮为标志（菜单开着时同名菜单项仍在列表里，不能按文本断言）。
    expect(screen.getByRole('button', { name: 'Remove 陈一' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Remove 李四' })).not.toBeNull()
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(props.onConfirm).toHaveBeenCalledTimes(1))
    expect(props.onConfirm).toHaveBeenCalledWith({
      draft: { directors: ['e1', 'e2'], operator: null, shooter: null, editor: null },
      expectedVersion: 2,
    })
  })

  it('选满 5 人：菜单首行出现上限说明、未选项置灰、添加按钮仍可点；移除一个后可再选', () => {
    const five = ['e1', 'e2', 'e3', 'e4', 'e5'].map(id => ref(id, `名-${id}`))
    renderModal(modalProps({
      modal: { accountId: 'acc-1', accountName: '账号一', members: membersOf({ version: 4, directors: five }) },
      employees: [...five.map(item => employee(item.employeeId, item.displayName ?? '')), employee('e6', '第六人')],
    }))
    expect(screen.getByRole('button', { name: 'Remove 名-e1' })).not.toBeNull()
    openDirectorMenu()
    expect(screen.getByText(en['member.directorFull'])).not.toBeNull()
    expect((screen.getByRole('menuitem', { name: '第六人' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('menuitem', { name: '名-e1' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: en['member.role.director'] }) as HTMLButtonElement).disabled).toBe(false)
    // 已选项仍可取消（Tag 随之消失，菜单保持开着）。
    fireEvent.click(screen.getByRole('menuitem', { name: '名-e1' }))
    expect(screen.queryByRole('button', { name: 'Remove 名-e1' })).toBeNull()
    // 未选项恢复可选。
    fireEvent.click(screen.getByRole('menuitem', { name: '第六人' }))
    expect(screen.getByRole('button', { name: 'Remove 第六人' })).not.toBeNull()
  })

  it('三个单选：选择替换、选「未设置」清空；当前值不在目录时关闭态显示花名并带提示，菜单里可再选到', () => {
    const props = modalProps({
      modal: { accountId: 'acc-1', accountName: '账号一', members: membersOf({ version: 2, operator: ref('e9', '陈九') }) },
    })
    renderModal(props)
    const operatorButton = screen.getByRole('button', { name: 'Operator' })
    expect(operatorButton.textContent).toContain('陈九')
    expect(screen.getByText(en['member.notInDirectory'])).not.toBeNull()
    fireEvent.click(operatorButton)
    expect(screen.getByRole('menuitem', { name: en['member.none'] })).not.toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    const operatorAfter = screen.getByRole('button', { name: 'Operator' })
    expect(operatorAfter.textContent).toContain('陈一')
    expect(screen.queryByText(en['member.notInDirectory'])).toBeNull()
    // 选「未设置」即清空。
    fireEvent.click(operatorAfter)
    fireEvent.click(screen.getByRole('menuitem', { name: en['member.none'] }))
    expect(screen.getByRole('button', { name: 'Operator' }).textContent).toContain(en['member.none'])
  })

  it('目录状态三态：loading 文案、error 重试、空目录提示且移除已有编导后保存可用', () => {
    const retry = vi.fn()
    renderModal(modalProps({ employeesState: 'loading', onRetryEmployees: retry }))
    expect(screen.getByText(en['member.directoryLoading'])).not.toBeNull()
    cleanup()

    renderModal(modalProps({ employeesState: 'error', onRetryEmployees: retry }))
    expect(screen.getByText('Failed to load')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledTimes(1)
    cleanup()

    const props = modalProps({
      employees: [],
      modal: { accountId: 'acc-1', accountName: '账号一', members: membersOf({ version: 2, directors: [ref('e1', '陈一')] }) },
    })
    renderModal(props)
    expect(screen.getByText(en['member.directoryEmpty'])).not.toBeNull()
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: `Remove 陈一` }))
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('已选但不在目录中的编导：Tag 保留可移除并带提示；花名 null 显示「未知成员」', () => {
    renderModal(modalProps({
      modal: { accountId: 'acc-1', accountName: '账号一', members: membersOf({ version: 2, directors: [ref('e1', '陈一'), ref('e9', null)] }) },
      employees: [employee('e1', '陈一')],
    }))
    expect(screen.getByText('Unknown member')).not.toBeNull()
    expect(screen.getByText(`「Unknown member」${en['member.notInDirectory']}`)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Unknown member' }))
    expect(screen.queryByText('Unknown member')).toBeNull()
    expect(screen.queryByText(en['member.notInDirectory'])).toBeNull()
  })

  it('目录未就绪时不显示「不在目录」提示（避免把已选项误报为已调离）', () => {
    renderModal(modalProps({
      employees: [],
      employeesState: 'loading',
      modal: { accountId: 'acc-1', accountName: '账号一', members: membersOf({ version: 2, directors: [ref('e1', '陈一')] }) },
    }))
    expect(screen.queryByText(en['member.notInDirectory'])).toBeNull()
    // 编导选择框关闭态仍显示已选花名（Tag 内同名文本按角色选择框唯一定位）。
    expect(screen.getByRole('button', { name: en['member.role.director'] }).textContent).toContain('陈一')
  })

  it('保存业务失败 EMPLOYEE_NOT_FOUND：弹层与草稿保留、显示对应文案并重载一次人员目录', async () => {
    const retry = vi.fn()
    const props = modalProps({ onRetryEmployees: retry, onConfirm: vi.fn(async () => ({ kind: 'error' as const, code: 'EMPLOYEE_NOT_FOUND' })) })
    renderModal(props)
    openDirectorMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(screen.getByText(en['member.error.employeeNotFound'])).not.toBeNull())
    expect(retry).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Remove 陈一' })).not.toBeNull()
    expect(screen.getByRole('dialog', { name: 'Account members' })).not.toBeNull()
  })

  it('保存失败按错误码分文案：重复与超限走 reason 键，其余走通用保存失败', async () => {
    const props = modalProps({ onConfirm: vi.fn(async () => ({ kind: 'error' as const, code: 'MEMBER_DUPLICATE' })) })
    renderModal(props)
    openDirectorMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(screen.getByText(en['reason.MEMBER_DUPLICATE'])).not.toBeNull())
    cleanup()

    const fallback = modalProps({ onConfirm: vi.fn(async () => ({ kind: 'error' as const, code: 'IDEMPOTENCY_CONFLICT' })) })
    renderModal(fallback)
    openDirectorMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(screen.getByText(en['member.error.saveFailed'])).not.toBeNull())
  })

  it('冲突：显示冲突文案与「重新加载」、保存禁用；重载失败保持冲突态', async () => {
    const props = modalProps({
      onConfirm: vi.fn(async () => ({ kind: 'conflict' as const })),
      onReload: vi.fn(async () => false),
    })
    renderModal(props)
    openDirectorMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(screen.getByText(en['member.error.conflict'])).not.toBeNull())
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(true)
    // 重载失败：reloadFailed 文案出现，冲突文案与草稿保留，保存仍禁用。
    fireEvent.click(screen.getByRole('button', { name: en['member.reload'] }))
    await waitFor(() => expect(screen.getByText(en['member.reloadFailed'])).not.toBeNull())
    expect(screen.getByText(en['member.error.conflict'])).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Remove 陈一' })).not.toBeNull()
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('冲突重载成功：弹层的编导与版本按最新成员重置，冲突提示清空，保存回到禁用', async () => {
    const props = modalProps({ onConfirm: vi.fn(async () => ({ kind: 'conflict' as const })) })
    const view = renderModal(props)
    openDirectorMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(screen.getByText(en['member.error.conflict'])).not.toBeNull())
    // 页面更新 modal.members（引用变化）→ 草稿、版本重置，冲突提示清空。
    const reloaded = membersOf({ version: 5, directors: [ref('e2', '李四')] })
    view.rerender(<KitLocaleProvider value={createKitTranslate(kitEn)}><MembersModal {...props} modal={{ accountId: 'acc-1', accountName: '账号一', members: reloaded }} /></KitLocaleProvider>)
    await waitFor(() => expect(screen.queryByText(en['member.error.conflict'])).toBeNull())
    expect(screen.getByRole('button', { name: 'Remove 李四' })).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove 陈一' })).toBeNull()
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(true)
    // 重置后的版本来自最新成员：再改草稿（移除李四）保存时 expectedVersion = 5。
    fireEvent.click(screen.getByRole('button', { name: 'Remove 李四' }))
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(props.onConfirm).toHaveBeenLastCalledWith(expect.objectContaining({ expectedVersion: 5 })))
  })

  it('重载成功但成员仍不可读：显示 unreadable 文案并保持保存禁用（不出现「重新加载」）', async () => {
    const props = modalProps({ onConfirm: vi.fn(async () => ({ kind: 'conflict' as const })) })
    const view = renderModal(props)
    openDirectorMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(screen.getByText(en['member.error.conflict'])).not.toBeNull())
    view.rerender(<KitLocaleProvider value={createKitTranslate(kitEn)}><MembersModal {...props} modal={{ accountId: 'acc-1', accountName: '账号一', members: null }} /></KitLocaleProvider>)
    await waitFor(() => expect(screen.getByText(en['member.error.unreadable'])).not.toBeNull())
    expect(screen.queryByRole('button', { name: en['member.reload'] })).toBeNull()
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('保存结果未知且成员不一致：显示核对提示与「重新加载」、保存禁用；重载成功后草稿重置提示清空', async () => {
    const props = modalProps({ onConfirm: vi.fn(async () => ({ kind: 'unknown' as const, reconciled: true })) })
    const view = renderModal(props)
    openDirectorMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(screen.getByText(en['member.error.unknownDiffers'])).not.toBeNull())
    expect(screen.getByRole('button', { name: en['member.reload'] })).not.toBeNull()
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(true)
    // 重载成功（页面换入最新成员）→ 草稿与版本重置，未知提示清空。
    view.rerender(<KitLocaleProvider value={createKitTranslate(kitEn)}><MembersModal {...props} modal={{ accountId: 'acc-1', accountName: '账号一', members: membersOf({ version: 6, operator: ref('e2', '李四') }) }} /></KitLocaleProvider>)
    await waitFor(() => expect(screen.queryByText(en['member.error.unknownDiffers'])).toBeNull())
    expect(screen.getByRole('button', { name: 'Operator' }).textContent).toContain('李四')
  })

  it('保存结果未知且未能核对：显示未核对文案与「重新加载」，保存禁用', async () => {
    const props = modalProps({ onConfirm: vi.fn(async () => ({ kind: 'unknown' as const, reconciled: false })) })
    renderModal(props)
    openDirectorMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(screen.getByText(en['member.error.unknownUnverified'])).not.toBeNull())
    expect(screen.getByRole('button', { name: en['member.reload'] })).not.toBeNull()
    expect((screen.getByRole('button', { name: en['member.save'] }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('防重入错误码走专属文案：上一次保存在进行中', async () => {
    const props = modalProps({ onConfirm: vi.fn(async () => ({ kind: 'error' as const, code: 'MEMBER_SAVE_IN_PROGRESS' })) })
    renderModal(props)
    openDirectorMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(screen.getByText(en['reason.MEMBER_SAVE_IN_PROGRESS'])).not.toBeNull())
  })

  it('保存中 Esc / 遮罩 / 取消按钮都不关闭弹层；保存按钮呈「保存中…」并禁用', async () => {
    const props = modalProps({ saving: true })
    renderModal(props)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(props.onClose).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog', { name: 'Account members' })
    const mask = dialog.previousElementSibling
    expect(mask).not.toBeNull()
    if (mask !== null) fireEvent.click(mask)
    expect(props.onClose).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: en['member.cancel'] }) as HTMLButtonElement).disabled).toBe(true)
    const saving = screen.getByRole('button', { name: en['member.saving'] }) as HTMLButtonElement
    expect(saving.disabled).toBe(true)
    expect(saving.getAttribute('aria-busy')).toBe('true')
  })
})

describe('useWorkbenchModals 成员流（W4b）', () => {
  it('openMembers 拉目录恰一次并写入 ready；关闭再打开重新拉取', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [employee('e1', '陈一'), employee('e2', '李四')] })
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts: vi.fn(async () => []),
      accounts: [accountRowOf('acc-1', membersOf({ version: 2 }), '账号一')],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result, rerender } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    expect(result.current.membersModal).toEqual({ accountId: 'acc-1', accountName: '账号一', members: depsBox.current.accounts[0]?.members ?? null })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    expect(result.current.employees.map(option => option.employeeId)).toEqual(['e1', 'e2'])
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'employee.list')).toHaveLength(1)
    act(() => { result.current.closeMembers() })
    expect(result.current.membersModal).toBeNull()
    rerender()
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'employee.list')).toHaveLength(2)
  })

  it('弹层关闭与切换账号后迟到的目录响应被丢弃（序号守卫）', async () => {
    apiMock.hostAction.mockReset()
    let resolveFirst: (value: unknown) => void = () => undefined
    apiMock.hostAction.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts: vi.fn(async () => []),
      accounts: [accountRowOf('acc-1', null), accountRowOf('acc-2', null)],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result, rerender } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    act(() => { result.current.closeMembers() })
    resolveFirst({ status: 'ready', employees: [employee('e9', '迟到者')] })
    await act(async () => { await Promise.resolve() })
    expect(result.current.employees).toEqual([])
    expect(result.current.employeesState).toBe('loading')
    expect(result.current.membersModal).toBeNull()

    // 关闭后再打开另一账号：前一个账号的迟到响应不覆盖后一个的目录。
    let resolveSlow: (value: unknown) => void = () => undefined
    apiMock.hostAction.mockImplementationOnce(() => new Promise(resolve => { resolveSlow = resolve }))
    act(() => { result.current.openMembers('acc-1') })
    apiMock.hostAction.mockImplementationOnce(async () => ({ status: 'ready', employees: [employee('e2', '李四')] }))
    act(() => { result.current.openMembers('acc-2') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    expect(result.current.employees.map(option => option.employeeId)).toEqual(['e2'])
    resolveSlow({ status: 'ready', employees: [employee('e9', '迟到者')] })
    await act(async () => { await Promise.resolve() })
    expect(result.current.employees.map(option => option.employeeId)).toEqual(['e2'])
    rerender()
  })

  it('保存成功：载荷含 accountId/expectedVersion/有序 directors/幂等键前缀，被清空角色不出现；随后关弹层、toast、账号列表刷新、总览重查、按刷新目录校准筛选各恰一次', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [employee('e1', '陈一'), employee('e2', '李四'), employee('e3', '王五')] })
    const refreshedRows = [accountRowOf('acc-1', membersOf({ version: 3, operator: ref('e1', '陈一') }), '账号一')]
    const refreshAccounts = vi.fn(async () => refreshedRows)
    const invalidateOverview = vi.fn()
    const applyOverviewFilters = vi.fn()
    const notify = vi.fn()
    const depsBox = { current: {
      t, notify, refreshAccounts,
      accounts: [accountRowOf('acc-1', membersOf({ version: 2 }), '账号一')],
      selectedAccountId: null, invalidateOverview, applyOverviewFilters,
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => ({ status: 'ready', data: {} }))
    let failure: unknown = 'not-run'
    await act(async () => {
      failure = await result.current.saveMembers({
        draft: { directors: ['e2', 'e1'], operator: null, shooter: null, editor: 'e3' },
        expectedVersion: 2,
      })
    })
    expect(failure).toBeNull()
    const setCall = apiMock.hostAction.mock.calls.find(([action]) => action === 'account.member.set')
    expect(setCall?.[1]).toEqual({
      accountId: 'acc-1',
      expectedVersion: 2,
      directors: ['e2', 'e1'],
      editor: 'e3',
      idempotencyKey: expect.stringMatching(/^douyin:account_member_set:[0-9a-f]{32}$/u),
    })
    expect(result.current.membersModal).toBeNull()
    expect(refreshAccounts).toHaveBeenCalledTimes(1)
    expect(invalidateOverview).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith(en['member.saved'], 'success')
    // 第 4 步校准：收到刷新返回的目录行，更新函数按保存前筛选态计算（成员在
    // 刷新后范围内 → 保持原筛选对象引用不变）。
    expect(applyOverviewFilters).toHaveBeenCalledTimes(1)
    const update = applyOverviewFilters.mock.calls[0]?.[0] as (previous: OverviewFilters) => OverviewFilters
    const previous: OverviewFilters = { ...DEFAULT_OVERVIEW_FILTERS, memberEmployeeId: 'e1' }
    expect(update(previous)).toBe(previous)
  })

  it('保存成功但刷新失败（null）：跳过筛选校准，总览重查照常', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [] })
    const refreshAccounts = vi.fn(async (): Promise<AccountRow[] | null> => null)
    const invalidateOverview = vi.fn()
    const applyOverviewFilters = vi.fn()
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts,
      accounts: [accountRowOf('acc-1', null)],
      selectedAccountId: null, invalidateOverview, applyOverviewFilters,
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => ({ status: 'ready', data: {} }))
    await act(async () => {
      await result.current.saveMembers({ draft: { directors: ['e1'], operator: null, shooter: null, editor: null }, expectedVersion: 0 })
    })
    expect(invalidateOverview).toHaveBeenCalledTimes(1)
    expect(applyOverviewFilters).not.toHaveBeenCalled()
  })

  it('从未设置过成员的账号保存载荷 expectedVersion 为 0', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [employee('e1', '陈一')] })
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts: vi.fn(async () => []),
      accounts: [accountRowOf('acc-2', null)],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-2') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => ({ status: 'ready', data: {} }))
    await act(async () => {
      await result.current.saveMembers({ draft: { directors: ['e1'], operator: null, shooter: null, editor: null }, expectedVersion: 0 })
    })
    const setCall = apiMock.hostAction.mock.calls.find(([action]) => action === 'account.member.set')
    expect(setCall?.[1]).toMatchObject({ accountId: 'acc-2', expectedVersion: 0 })
  })

  it('保存失败归一：CONCURRENT_MODIFICATION → conflict（弹层保留），其余错误码原样透传', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [] })
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts: vi.fn(async () => []),
      accounts: [accountRowOf('acc-1', null)],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => { throw new Error('CONCURRENT_MODIFICATION') })
    let conflict: unknown = null
    await act(async () => {
      conflict = await result.current.saveMembers({ draft: { directors: [], operator: null, shooter: null, editor: null }, expectedVersion: 1 })
    })
    expect(conflict).toEqual({ kind: 'conflict' })
    expect(result.current.membersModal).not.toBeNull()
    apiMock.hostAction.mockImplementationOnce(async () => { throw new Error('EMPLOYEE_NOT_FOUND') })
    let coded: unknown = null
    await act(async () => {
      coded = await result.current.saveMembers({ draft: { directors: [], operator: null, shooter: null, editor: null }, expectedVersion: 1 })
    })
    expect(coded).toEqual({ kind: 'error', code: 'EMPLOYEE_NOT_FOUND' })
  })

  it('reloadMembers 以刷新返回的最新目录为准（deps 目录保持旧值、不经渲染更新）', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [] })
    // deps 持有旧目录行且全程不更新；refreshAccounts 直接返回新行（新成员、新版本）。
    const fresh = accountRowOf('acc-1', membersOf({ version: 5, directors: [ref('e2', '李四')] }), '账号一')
    const refreshAccounts = vi.fn(async () => [fresh])
    const notify = vi.fn()
    const depsBox = { current: {
      t, notify, refreshAccounts,
      accounts: [accountRowOf('acc-1', membersOf({ version: 2 }), '账号一')],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    await act(async () => { expect(await result.current.reloadMembers()).toBe(true) })
    expect(result.current.membersModal?.members).toEqual(fresh.members)
    expect(result.current.membersModal?.members?.version).toBe(5)
    expect(notify).not.toHaveBeenCalled()
  })

  it('reloadMembers：刷新失败（null）→ 返回 false 且弹层保持打开', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [] })
    const refreshAccounts = vi.fn(async (): Promise<AccountRow[] | null> => null)
    const notify = vi.fn()
    const depsBox = { current: {
      t, notify, refreshAccounts,
      accounts: [accountRowOf('acc-1', membersOf({ version: 2 }), '账号一')],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    await act(async () => { expect(await result.current.reloadMembers()).toBe(false) })
    expect(result.current.membersModal).not.toBeNull()
  })

  it('reloadMembers：刷新返回的目录没有该账号 → 提示、关闭弹层、返回 false', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [] })
    const refreshAccounts = vi.fn(async () => [])
    const notify = vi.fn()
    const depsBox = { current: {
      t, notify, refreshAccounts,
      accounts: [accountRowOf('acc-1', membersOf({ version: 2 }), '账号一')],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    await act(async () => { expect(await result.current.reloadMembers()).toBe(false) })
    expect(notify).toHaveBeenCalledWith(en['member.error.accountNotFound'])
    expect(result.current.membersModal).toBeNull()
  })

  it('保存结果未知（IDEMPOTENCY_OUTCOME_UNKNOWN）：先按原账号核对，成员与版本已匹配则按成功收尾且不再发起第二次保存', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [employee('e1', '陈一')] })
    // 核对读到的最新事实：版本 +1、角色与本次保存意图一致（清空后的保存意图）。
    const refreshed = [accountRowOf('acc-1', membersOf({ version: 1, operator: ref('e1', '陈一') }), '账号一')]
    const refreshAccounts = vi.fn(async () => refreshed)
    const invalidateOverview = vi.fn()
    const applyOverviewFilters = vi.fn()
    const notify = vi.fn()
    const depsBox = { current: {
      t, notify, refreshAccounts,
      accounts: [accountRowOf('acc-1', membersOf({ version: 0 }), '账号一')],
      selectedAccountId: null, invalidateOverview, applyOverviewFilters,
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => { throw new Error('IDEMPOTENCY_OUTCOME_UNKNOWN') })
    let failure: unknown = 'not-run'
    await act(async () => {
      failure = await result.current.saveMembers({
        draft: { directors: [], operator: 'e1', shooter: null, editor: null },
        expectedVersion: 0,
      })
    })
    // 已匹配展示最新事实：无失败返回（成功收尾），且不换键重发。
    expect(failure).toBeNull()
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'account.member.set')).toHaveLength(1)
    expect(notify).toHaveBeenCalledWith(en['member.reconciledSaved'], 'success')
    expect(result.current.membersModal).toBeNull()
    expect(refreshAccounts).toHaveBeenCalledTimes(1)
    expect(invalidateOverview).toHaveBeenCalledTimes(1)
    expect(applyOverviewFilters).toHaveBeenCalledTimes(1)
  })

  it('保存结果未知且核对发现成员与本次保存不一致：返回 unknown 形态、弹层保留、不换键重发', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [employee('e1', '陈一')] })
    // 云端是别人写入的不同成员（版本 +1 但角色不同）。
    const refreshed = [accountRowOf('acc-1', membersOf({ version: 1, directors: [ref('e9', '陈九')] }), '账号一')]
    const refreshAccounts = vi.fn(async () => refreshed)
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts,
      accounts: [accountRowOf('acc-1', membersOf({ version: 0 }), '账号一')],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => { throw new Error('IDEMPOTENCY_OUTCOME_UNKNOWN') })
    let failure: unknown = 'not-run'
    await act(async () => {
      failure = await result.current.saveMembers({
        draft: { directors: ['e1'], operator: null, shooter: null, editor: null },
        expectedVersion: 0,
      })
    })
    expect(failure).toEqual({ kind: 'unknown', reconciled: true })
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'account.member.set')).toHaveLength(1)
    // 弹层保留原样（对比由人通过重新加载发起，不自动换入成员）。
    expect(result.current.membersModal?.members?.version).toBe(0)
  })

  it('保存结果未知且核对失败（刷新为 null）：返回 unknown 未核对形态、弹层保留', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [] })
    const refreshAccounts = vi.fn(async (): Promise<AccountRow[] | null> => null)
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts,
      accounts: [accountRowOf('acc-1', membersOf({ version: 0 }), '账号一')],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => { throw new Error('IDEMPOTENCY_OUTCOME_UNKNOWN') })
    let failure: unknown = 'not-run'
    await act(async () => {
      failure = await result.current.saveMembers({
        draft: { directors: [], operator: null, shooter: null, editor: null },
        expectedVersion: 0,
      })
    })
    expect(failure).toEqual({ kind: 'unknown', reconciled: false })
    expect(result.current.membersModal).not.toBeNull()
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'account.member.set')).toHaveLength(1)
  })

  /** 保存流测试底盘：打开 acc-1 弹层、目录就绪（各用例自行覆写 account.member.set）。 */
  const mountMemberSave = (overrides: {
    refreshAccounts: () => Promise<AccountRow[] | null>
    notify: (text: string, tone?: 'success') => void
    invalidateOverview: () => void
    applyOverviewFilters: (update: (previous: OverviewFilters) => OverviewFilters) => void
  }) => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [employee('e1', '陈一')] })
    const depsBox = { current: {
      t, notify: overrides.notify, refreshAccounts: overrides.refreshAccounts,
      accounts: [accountRowOf('acc-1', membersOf({ version: 0 }), '账号一'), accountRowOf('acc-2', null, '账号二')],
      selectedAccountId: null, invalidateOverview: overrides.invalidateOverview, applyOverviewFilters: overrides.applyOverviewFilters,
    } as WorkbenchModalDeps }
    const hook = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { hook.result.current.openMembers('acc-1') })
    return hook
  }

  /** 已发出的 account.member.set 写调用次数。 */
  const writeCount = (): number =>
    apiMock.hostAction.mock.calls.filter(([action]) => action === 'account.member.set').length

  it.each([
    'host_unreachable', 'workbench_network_error', 'workbench_call_timeout', 'workbench_call_cancelled',
    'workbench_protocol_error', 'workbench_call_failed', 'workbench_server_error', 'workbench_unavailable',
    'douyin_operation_request_failed', 'IDEMPOTENCY_IN_PROGRESS', 'INTERNAL_ERROR', 'plugin_disposing',
  ])('未决码 %s（默认口径）触发只读核对：云端不匹配返回 unknown、恰一次写、无成功收尾', async reason => {
    // 云端是别人写入的不同成员（版本 +1 但角色不同）→ 核对不匹配。
    const refreshAccounts = vi.fn(async () => [accountRowOf('acc-1', membersOf({ version: 1, directors: [ref('e9', '陈九')] }), '账号一')])
    const notify = vi.fn()
    const { result } = mountMemberSave({ refreshAccounts, notify, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn() })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => { throw new Error(reason) })
    let failure: unknown = 'not-run'
    await act(async () => {
      failure = await result.current.saveMembers({
        draft: { directors: [], operator: 'e1', shooter: null, editor: null },
        expectedVersion: 0,
      })
    })
    expect(failure).toEqual({ kind: 'unknown', reconciled: true })
    expect(refreshAccounts).toHaveBeenCalledTimes(1)
    expect(writeCount()).toBe(1)
    expect(notify).not.toHaveBeenCalled()
    expect(result.current.membersModal?.accountId).toBe('acc-1')
  })

  it('传输类未决码（host_unreachable）核对到成员与版本已匹配：按成功收尾且不换键重发', async () => {
    const refreshed = [accountRowOf('acc-1', membersOf({ version: 1, operator: ref('e1', '陈一') }), '账号一')]
    const refreshAccounts = vi.fn(async () => refreshed)
    const notify = vi.fn()
    const invalidateOverview = vi.fn()
    const applyOverviewFilters = vi.fn()
    const { result } = mountMemberSave({ refreshAccounts, notify, invalidateOverview, applyOverviewFilters })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => { throw new Error('host_unreachable') })
    let failure: unknown = 'not-run'
    await act(async () => {
      failure = await result.current.saveMembers({
        draft: { directors: [], operator: 'e1', shooter: null, editor: null },
        expectedVersion: 0,
      })
    })
    expect(failure).toBeNull()
    expect(writeCount()).toBe(1)
    expect(notify).toHaveBeenCalledWith(en['member.reconciledSaved'], 'success')
    expect(result.current.membersModal).toBeNull()
    expect(invalidateOverview).toHaveBeenCalledTimes(1)
    expect(applyOverviewFilters).toHaveBeenCalledTimes(1)
  })

  it('核对读在途时再次保存被拒：不发第二次写，保存锁保持到核对结束', async () => {
    const refreshed = [accountRowOf('acc-1', membersOf({ version: 1, operator: ref('e1', '陈一') }), '账号一')]
    let resolveRefresh: (rows: AccountRow[]) => void = () => undefined
    const refreshAccounts = vi.fn((): Promise<AccountRow[]> => new Promise(resolve => { resolveRefresh = resolve }))
    const { result } = mountMemberSave({ refreshAccounts, notify: vi.fn(), invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn() })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => { throw new Error('IDEMPOTENCY_OUTCOME_UNKNOWN') })
    let first: Promise<unknown> = Promise.resolve(null)
    act(() => {
      first = result.current.saveMembers({
        draft: { directors: [], operator: 'e1', shooter: null, editor: null },
        expectedVersion: 0,
      })
    })
    // 核对读已发起且挂起：此窗口内 hook 层再保存必须被在途守卫拦下。
    await waitFor(() => expect(refreshAccounts).toHaveBeenCalledTimes(1))
    expect(result.current.membersSaving).toBe(true)
    act(() => { result.current.closeMembers() })
    expect(result.current.membersModal).not.toBeNull()
    let busy: unknown = 'not-run'
    await act(async () => {
      busy = await result.current.saveMembers({
        draft: { directors: [], operator: null, shooter: null, editor: null },
        expectedVersion: 0,
      })
    })
    expect(busy).toEqual({ kind: 'error', code: 'MEMBER_SAVE_IN_PROGRESS' })
    expect(writeCount()).toBe(1)
    resolveRefresh(refreshed)
    await act(async () => { expect(await first).toBeNull() })
    // 核对结束（匹配收尾）后仍只有第一次写。
    expect(writeCount()).toBe(1)
  })

  it.each(['VALIDATION_ERROR', 'EMPLOYEE_NOT_FOUND'])('明确拒绝码 %s 不触发核对：刷新不发起、返回 error、恰一次写', async reason => {
    const refreshAccounts = vi.fn(async (): Promise<AccountRow[] | null> => [])
    const notify = vi.fn()
    const { result } = mountMemberSave({ refreshAccounts, notify, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn() })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => { throw new Error(reason) })
    let failure: unknown = 'not-run'
    await act(async () => {
      failure = await result.current.saveMembers({
        draft: { directors: [], operator: null, shooter: null, editor: null },
        expectedVersion: 0,
      })
    })
    expect(failure).toEqual({ kind: 'error', code: reason })
    expect(refreshAccounts).not.toHaveBeenCalled()
    expect(writeCount()).toBe(1)
    expect(notify).not.toHaveBeenCalled()
    expect(result.current.membersModal?.accountId).toBe('acc-1')
  })

  it('未决核对在途时切到另一账号、核对匹配：不关新弹层，成功收尾照做', async () => {
    const refreshed = [accountRowOf('acc-1', membersOf({ version: 1, operator: ref('e1', '陈一') }), '账号一')]
    let resolveRefresh: (rows: AccountRow[]) => void = () => undefined
    const refreshAccounts = vi.fn((): Promise<AccountRow[]> => new Promise(resolve => { resolveRefresh = resolve }))
    const notify = vi.fn()
    const invalidateOverview = vi.fn()
    const { result } = mountMemberSave({ refreshAccounts, notify, invalidateOverview, applyOverviewFilters: vi.fn() })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    apiMock.hostAction.mockImplementationOnce(async () => { throw new Error('host_unreachable') })
    let first: Promise<unknown> = Promise.resolve(null)
    act(() => {
      first = result.current.saveMembers({
        draft: { directors: [], operator: 'e1', shooter: null, editor: null },
        expectedVersion: 0,
      })
    })
    await waitFor(() => expect(refreshAccounts).toHaveBeenCalledTimes(1))
    // 核对读在途时切到 acc-2 弹层；acc-1 的匹配收尾不得关闭 acc-2。
    act(() => { result.current.openMembers('acc-2') })
    resolveRefresh(refreshed)
    await act(async () => { expect(await first).toBeNull() })
    expect(notify).toHaveBeenCalledWith(en['member.reconciledSaved'], 'success')
    expect(result.current.membersModal?.accountId).toBe('acc-2')
    expect(invalidateOverview).toHaveBeenCalledTimes(1)
  })

  it('保存请求在途时再次保存被拒绝：不发出第二个保存请求', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [] })
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts: vi.fn(async () => []),
      accounts: [accountRowOf('acc-1', null)],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    let resolveSave: (value: unknown) => void = () => undefined
    apiMock.hostAction.mockImplementationOnce(() => new Promise(resolve => { resolveSave = resolve }))
    const firstSave = result.current.saveMembers({ draft: { directors: ['e1'], operator: null, shooter: null, editor: null }, expectedVersion: 0 })
    let busy: unknown = 'not-run'
    await act(async () => {
      busy = await result.current.saveMembers({ draft: { directors: [], operator: null, shooter: null, editor: null }, expectedVersion: 0 })
    })
    expect(busy).toEqual({ kind: 'error', code: 'MEMBER_SAVE_IN_PROGRESS' })
    resolveSave({ status: 'ready', data: {} })
    await act(async () => { await firstSave })
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'account.member.set')).toHaveLength(1)
  })

  it('保存成功响应在途时切到另一账号：旧保存不关闭新弹层，收尾刷新照做', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [] })
    const refreshed = [accountRowOf('acc-2', membersOf({ version: 4 }), '账号二')]
    const refreshAccounts = vi.fn(async () => refreshed)
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts,
      accounts: [accountRowOf('acc-1', membersOf({ version: 0 }), '账号一'), accountRowOf('acc-2', null, '账号二')],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    let resolveSave: (value: unknown) => void = () => undefined
    apiMock.hostAction.mockImplementationOnce(() => new Promise(resolve => { resolveSave = resolve }))
    const firstSave = result.current.saveMembers({ draft: { directors: [], operator: null, shooter: null, editor: null }, expectedVersion: 0 })
    // 保存在途时切到 acc-2 弹层（编程路径；UI 遮罩下不会发生，守卫旧响应）。
    act(() => { result.current.openMembers('acc-2') })
    expect(result.current.membersModal?.accountId).toBe('acc-2')
    resolveSave({ status: 'ready', data: {} })
    let outcome: unknown = 'not-run'
    await act(async () => { outcome = await firstSave })
    expect(outcome).toBeNull()
    // acc-2 弹层保留（不被 acc-1 的迟到成功关闭）。
    expect(result.current.membersModal?.accountId).toBe('acc-2')
    expect(refreshAccounts).toHaveBeenCalledTimes(1)
  })

  it('重新加载在途时切到另一账号：旧重载不把前一账号成员换入新弹层', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [] })
    const acc1Fresh = accountRowOf('acc-1', membersOf({ version: 5, directors: [ref('e1', '陈一')] }), '账号一')
    const refreshAccounts = vi.fn(async () => [acc1Fresh])
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts,
      accounts: [accountRowOf('acc-1', membersOf({ version: 0 }), '账号一'), accountRowOf('acc-2', null, '账号二')],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    let resolveReload: (value: AccountRow[]) => void = () => undefined
    refreshAccounts.mockImplementationOnce(() => new Promise(resolve => { resolveReload = resolve }))
    const pendingReload = result.current.reloadMembers()
    // 重载在途时切到 acc-2。
    act(() => { result.current.openMembers('acc-2') })
    resolveReload([acc1Fresh])
    await act(async () => { await pendingReload })
    // acc-2 弹层不被换入 acc-1 的成员。
    expect(result.current.membersModal?.accountId).toBe('acc-2')
    expect(result.current.membersModal?.members).toBeNull()
  })

  it('closeMembers 在保存中不关闭；保存完成后可正常关闭', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue({ status: 'ready', employees: [] })
    const depsBox = { current: {
      t, notify: vi.fn(), refreshAccounts: vi.fn(async () => []),
      accounts: [accountRowOf('acc-1', null)],
      selectedAccountId: null, invalidateOverview: vi.fn(), applyOverviewFilters: vi.fn(),
    } as WorkbenchModalDeps }
    const { result } = renderHook(() => useWorkbenchModals(depsBox.current))
    act(() => { result.current.openMembers('acc-1') })
    await waitFor(() => expect(result.current.employeesState).toBe('ready'))
    let resolveSave: (value: unknown) => void = () => undefined
    apiMock.hostAction.mockImplementationOnce(() => new Promise(resolve => { resolveSave = resolve }))
    let savePromise: Promise<unknown> = Promise.resolve(null)
    await act(async () => {
      savePromise = result.current.saveMembers({ draft: { directors: [], operator: null, shooter: null, editor: null }, expectedVersion: 0 })
    })
    act(() => { result.current.closeMembers() })
    expect(result.current.membersModal).not.toBeNull()
    resolveSave({ status: 'ready', data: {} })
    await act(async () => { await savePromise })
    expect(result.current.membersModal).toBeNull()
    act(() => { result.current.closeMembers() })
  })
})

describe('作品页工具栏成员入口（W4b）', () => {
  const panelProps = (account: AccountRow | null): Parameters<typeof WorksPanel>[0] => ({
    t,
    localeTag: 'en',
    accountId: account?.accountId ?? '',
    account,
    works: [],
    worksState: 'ready',
    worksSort: DEFAULT_WORK_SORT,
    worksPage: 1,
    worksTotal: 0,
    worksSummary: null,
    worksBusy: false,
    onSortChange: () => undefined,
    onPageChange: () => undefined,
    onRetryWorks: () => undefined,
    collectBusy: false,
    collectRecord: null,
    collectStartReason: null,
    onStartCollect: () => undefined,
    batchRunning: false,
    browserBlocked: false,
    refreshing: false,
    refreshFailedParts: [],
    onRefresh: () => undefined,
    exporting: false,
    onExport: () => undefined,
    onOpenMembers: vi.fn(),
    onOpenWork: () => undefined,
  })

  const renderPanel = (account: AccountRow | null): Parameters<typeof WorksPanel>[0] => {
    const props = panelProps(account)
    render(<KitLocaleProvider value={createKitTranslate(kitEn)}><WorksPanel {...props} /></KitLocaleProvider>)
    return props
  }

  it('已设置成员显示「编辑成员」；未设置显示「未设置 · 设置成员」', () => {
    renderPanel(accountRowOf('acc-1', membersOf({ operator: ref('e1', '陈一') })))
    expect(screen.getByRole('button', { name: en['works.membersEdit'] })).not.toBeNull()
    cleanup()
    renderPanel(accountRowOf('acc-2', null))
    expect(screen.getByRole('button', { name: `${en['works.membersUnset']} · ${en['works.membersAdd']}` })).not.toBeNull()
  })

  it('未选中账号时入口禁用；选中后点击触发 onOpenMembers', () => {
    renderPanel(null)
    const disabledEntry = screen.getByRole('button', { name: `${en['works.membersUnset']} · ${en['works.membersAdd']}` })
    expect((disabledEntry as HTMLButtonElement).disabled).toBe(true)
    cleanup()
    const props = renderPanel(accountRowOf('acc-1', null, '账号一'))
    const entry = screen.getByRole('button', { name: `${en['works.membersUnset']} · ${en['works.membersAdd']}` })
    expect((entry as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(entry)
    expect(props.onOpenMembers).toHaveBeenCalledTimes(1)
  })
})


describe('账号成员保存整页收尾（W4b）', () => {
  it('保存成功后弹层关闭、出现「账号成员已保存」toast，accounts.list 被重新拉取恰一次', async () => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux', hint: null }
      if (action === 'accounts.list') return { status: 'ready', accounts: [accountRowOf('acc-1', null, '账号一')], remoteError: null }
      if (action === 'works.list') {
        return { status: 'ready', accountId: 'acc-1', works: [], total: 0, limit: 10, offset: 0, summary: { work_count: 0, play_count: null, fans_gain_count: null, completion_rate_pct: null, gap_count: 0 } }
      }
      if (action === 'collect.running') return { status: 'ready', collect: null, batchRunning: false }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      if (action === 'collectAll.status') return { status: 'ready', batch: null }
      if (action === 'employee.list') return { status: 'ready', employees: [employee('e1', '陈一')] }
      if (action === 'account.member.set') return { status: 'ready', data: {} }
      throw new Error(`unexpected action ${action}`)
    })
    const localeSnapshot = { active: 'en' }
    render(<WorkbenchPage t={t} locale={{ subscribe: () => () => undefined, getSnapshot: () => localeSnapshot }} />)
    const entry = await screen.findByRole('button', { name: `${en['works.membersUnset']} · ${en['works.membersAdd']}` })
    fireEvent.click(entry)
    await screen.findByRole('dialog', { name: 'Account members' })
    // 等目录就绪后选一名编导（草稿改动解锁保存）。
    await waitFor(() => expect((screen.getByRole('button', { name: en['member.role.director'] }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: en['member.role.director'] }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '陈一' }))
    const setPayload = apiMock.hostAction.mock.calls.filter(([action]) => action === 'account.member.set')
    expect(setPayload).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    // 收尾：关弹层 → toast → 账号列表刷新（accounts.list 第 2 次）。
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Account members' })).toBeNull())
    expect(await screen.findByText(en['member.saved'])).not.toBeNull()
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'accounts.list')).toHaveLength(2)
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'employee.list')).toHaveLength(1)
    const setCalls = apiMock.hostAction.mock.calls.filter(([action]) => action === 'account.member.set')
    expect(setCalls).toHaveLength(1)
    expect(setCalls[0]?.[1]).toMatchObject({ accountId: 'acc-1', expectedVersion: 0, directors: ['e1'] })
  })
})

describe('总览编导列与成员筛选（W4c）', () => {
  /** acc-1 成员：编导陈一 + 花名缺失的 d2、运营王五。 */
  const acc1Members = membersOf({ directors: [ref('d1', '陈一'), ref('d2', null)], operator: ref('o1', '王五') })
  /** acc-3 成员：只挂运营（编导为空 → 「—」）。 */
  const acc3Members = membersOf({ operator: ref('o1', '王五') })
  const rankRow = (accountId: string, nickname: string, members: AccountMembers | null) => ({
    accountId, nickname, members, fanCount: 10, windowNetFansCount: null, windowPlayCount: null,
    workCount: 1, medianPlayCount: null, hotWorkCount: null, hotRatePct: null, engagementRatePct: null,
    sessionStatus: 'ok', suspiciousEmptyCollect: false, lastCollectedAt: null,
  })
  const overviewReady = {
    status: 'ready',
    overview: {
      summary: { accountCount: 3, workCount: 3 },
      accounts: [
        rankRow('acc-1', '账号一', acc1Members),
        rankRow('acc-2', '账号二', null),
        rankRow('acc-3', '账号三', acc3Members),
      ],
      hotWorks: [],
      accountOptions: [
        { accountId: 'acc-1', nickname: '账号一', workCount: 1, members: acc1Members },
        { accountId: 'acc-2', nickname: '账号二', workCount: 1, members: null },
        { accountId: 'acc-3', nickname: '账号三', workCount: 1, members: acc3Members },
      ],
      accountTotal: 3,
    },
  }

  /** 受控宿主：模拟页面 reducer 持有 OverviewFilters（onFiltersChange 即 setState）。 */
  function OverviewHost(props: { initial: OverviewFilters; refreshSeq: number }) {
    const [filters, setFilters] = useState(props.initial)
    return (
      <KitLocaleProvider value={createKitTranslate(kitEn)}>
        <OverviewPage
          t={t}
          localeTag='en'
          filters={filters}
          onFiltersChange={setFilters}
          refreshSeq={props.refreshSeq}
          onOpenAccount={() => undefined}
          onOpenWork={() => undefined}
          onNotice={() => undefined}
        />
      </KitLocaleProvider>
    )
  }

  const mountOverview = (initial: OverviewFilters = { ...DEFAULT_OVERVIEW_FILTERS }, refreshSeq = 0) => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockResolvedValue(overviewReady)
    return render(<OverviewHost initial={initial} refreshSeq={refreshSeq} />)
  }

  const overviewCalls = () => apiMock.hostAction.mock.calls.filter(([action]) => action === 'overview.get')
  const lastOverviewArgs = (): Record<string, unknown> =>
    overviewCalls().at(-1)?.[1] as Record<string, unknown>

  it('编导列：多人「、」连接、花名 null 显示「未知成员」、无编导与 null 成员显示「—」；表头为编导且不再有负责人', async () => {
    const view = mountOverview()
    const rankTable = await screen.findByRole('table', { name: en['overview.rank.title'] })
    const headers = [...rankTable.querySelectorAll('thead th')].map(th => th.textContent)
    expect(headers[2]).toBe(en['overview.col.director'])
    expect(headers).not.toContain('Owner')
    const cells = [...rankTable.querySelectorAll('tbody tr')].map(row => row.querySelectorAll('td')[2]!.textContent)
    expect(cells).toEqual(['陈一、Unknown member', '—', '—'])
    // 单元格保留省略样式类（超宽省略仍由 .directorCell 承担）。
    expect(rankTable.querySelector('tbody td:nth-child(3) span')?.className).not.toBe('')
    view.unmount()
  })

  it.each([null, membersOf()])('成员数据为 %j 时，悬停超过展开延迟也不显示浮层', async members => {
    apiMock.hostAction.mockResolvedValueOnce({
      status: 'ready',
      overview: { ...overviewReady.overview, accounts: [rankRow('acc-2', '账号二', members)] },
    })
    render(<OverviewHost initial={DEFAULT_OVERVIEW_FILTERS} refreshSeq={0} />)
    const table = await screen.findByRole('table', { name: en['overview.rank.title'] })
    const anchor = table.querySelector('tbody td:nth-child(3) span')!
    expect(anchor.textContent).toBe('—')
    vi.useFakeTimers()
    try {
      fireEvent.pointerOver(anchor)
      await act(async () => { await vi.advanceTimersByTimeAsync(600) })
      expect(document.querySelector('[class*="memberCard"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('编导列悬浮卡：悬停编导文本出现四行浮层（编导/运营/拍摄/剪辑），未设置角色显示「未设置」；非截断也可悬停', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const view = mountOverview()
      const rankTable = await screen.findByRole('table', { name: en['overview.rank.title'] })
      // 悬浮前页面不含浮层内容。
      expect(screen.queryByText(en['member.none'])).toBeNull()
      const anchor = [...rankTable.querySelectorAll('tbody tr')][0]?.querySelectorAll('td')[2]?.querySelector('span') as HTMLElement
      fireEvent.pointerOver(anchor)
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
      // 浮层固定四行、顺序编导/运营/拍摄/剪辑（grid 内 label 与 value 交替的 8 个 span）。
      const card = screen.getAllByText(en['member.none'])[0]?.closest('div') as HTMLElement
      expect(card.className).toMatch(/memberCard/u)
      const spans = [...card.children] as HTMLElement[]
      expect(spans.map(span => span.textContent)).toEqual([
        'Director', '陈一、Unknown member',
        'Operator', '王五',
        'Videographer', 'Not set',
        'Editor', 'Not set',
      ])
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('编导列为空但运营已设置：锚文本「—」悬停仍出现四行浮层（缺项显示「未设置」）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const view = mountOverview()
      const rankTable = await screen.findByRole('table', { name: en['overview.rank.title'] })
      const acc3Anchor = [...rankTable.querySelectorAll('tbody tr')][2]?.querySelectorAll('td')[2]?.querySelector('span') as HTMLElement
      expect(acc3Anchor.textContent).toBe('—')
      fireEvent.pointerOver(acc3Anchor)
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
      const card = screen.getAllByText(en['member.none'])[0]?.closest('div') as HTMLElement
      const spans = [...card.children] as HTMLElement[]
      expect(spans.map(span => span.textContent)).toEqual([
        'Director', 'Not set',
        'Operator', '王五',
        'Videographer', 'Not set',
        'Editor', 'Not set',
      ])
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('成员下拉：选项来自目录成员按花名排序、「全部」恒首、只显示花名（不标注角色）', async () => {
    const view = mountOverview()
    const memberButton = await screen.findByRole('button', { name: en['overview.filter.member'] })
    await waitFor(() => expect((memberButton as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(memberButton)
    expect(screen.getAllByRole('menuitem').map(item => item.textContent))
      .toEqual([en['overview.member.all'], '陈一', '王五', 'd2'])
    view.unmount()
  })

  it('选中成员后请求带 memberEmployeeId，账号下拉随之收窄为该成员范围内的账号', async () => {
    const view = mountOverview()
    await screen.findByRole('table', { name: en['overview.rank.title'] })
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.member'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    await waitFor(() => expect(lastOverviewArgs()).toMatchObject({ memberEmployeeId: 'd1' }))
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.account'] }))
    expect(screen.getAllByRole('menuitem').map(item => item.textContent))
      .toEqual([en['overview.filter.allAccounts'], '账号一'])
    view.unmount()
  })

  it('清除成员 chip 同时清空账号选择（后续请求不带 memberEmployeeId 与 accountIds）', async () => {
    const view = mountOverview()
    await screen.findByRole('table', { name: en['overview.rank.title'] })
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.member'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    await waitFor(() => expect(lastOverviewArgs()).toMatchObject({ memberEmployeeId: 'd1' }))
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.account'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: '账号一' }))
    await waitFor(() => expect(lastOverviewArgs()).toMatchObject({ memberEmployeeId: 'd1', accountIds: ['acc-1'] }))
    // chip 显示所选花名；点清除按钮（kit Clear: {chip}）后两者一起清空。
    expect(screen.getByText(en['overview.chip.member'].replace('{value}', '陈一'))).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: `${kitEn['filter.clear']}: ${en['overview.chip.member'].replace('{value}', '陈一')}` }))
    await waitFor(() => {
      const args = lastOverviewArgs()
      expect('memberEmployeeId' in args).toBe(false)
      expect('accountIds' in args).toBe(false)
    })
    view.unmount()
  })

  it('筛选成员不在当前选项里：请求不带该参数（目录到达前后都不带，且不引发额外查询）', async () => {
    const view = mountOverview({ ...DEFAULT_OVERVIEW_FILTERS, memberEmployeeId: 'ghost' })
    await screen.findByRole('table', { name: en['overview.rank.title'] })
    await waitFor(() => expect(overviewCalls()).toHaveLength(1))
    expect('memberEmployeeId' in lastOverviewArgs()).toBe(false)
    view.unmount()
  })

  it('有效成员筛选在目录到达后才带参（已知行为）：首查不带 memberEmployeeId，数据到达后守卫翻转发第二次带参查询并收敛', async () => {
    const view = mountOverview({ ...DEFAULT_OVERVIEW_FILTERS, memberEmployeeId: 'd1' })
    await waitFor(() => expect(overviewCalls()).not.toHaveLength(0))
    const firstArgs = overviewCalls()[0]?.[1] as Record<string, unknown>
    expect(
      'memberEmployeeId' in firstArgs,
      '首查应不带 memberEmployeeId：挂载时目录未到、memberInOptions 守卫为 false，buildArgs 剥掉该参数；这是筛选守卫的已知代价，不是缺陷',
    ).toBe(false)
    // 数据到达：守卫翻转为 true，buildArgs 变化 → 补发带参查询。
    await waitFor(() => expect(lastOverviewArgs()).toMatchObject({ memberEmployeeId: 'd1' }))
    // 收敛：稳定后恰好 2 次，不再追加第三次。
    await waitFor(() => expect(overviewCalls()).toHaveLength(2))
    await act(async () => { await Promise.resolve() })
    expect(overviewCalls()).toHaveLength(2)
    view.unmount()
  })

  it('切换成员：已选账号在新成员范围内保留，不在则清空', async () => {
    const view = mountOverview()
    await screen.findByRole('table', { name: en['overview.rank.title'] })
    // 默认（全部成员）下选账号 acc-3（只挂运营王五）。
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.account'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: '账号三' }))
    await waitFor(() => expect(lastOverviewArgs()).toMatchObject({ accountIds: ['acc-3'] }))
    // 切到陈一：acc-3 不挂陈一 → 账号清空。
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.member'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    await waitFor(() => expect(lastOverviewArgs()).toMatchObject({ memberEmployeeId: 'd1' }))
    expect('accountIds' in lastOverviewArgs()).toBe(false)
    // 选账号 acc-1（挂陈一）→ 切到王五：acc-1 兼任运营王五 → 保留。
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.account'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: '账号一' }))
    await waitFor(() => expect(lastOverviewArgs()).toMatchObject({ memberEmployeeId: 'd1', accountIds: ['acc-1'] }))
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.member'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: '王五' }))
    await waitFor(() => expect(lastOverviewArgs()).toMatchObject({ memberEmployeeId: 'o1', accountIds: ['acc-1'] }))
    view.unmount()
  })

  it('refreshSeq 变化时总览重查恰一次；首次挂载只查一次；同序号重复渲染不重查', async () => {
    const view = mountOverview()
    await screen.findByRole('table', { name: en['overview.rank.title'] })
    expect(overviewCalls()).toHaveLength(1)
    view.rerender(<OverviewHost initial={{ ...DEFAULT_OVERVIEW_FILTERS }} refreshSeq={1} />)
    await waitFor(() => expect(overviewCalls()).toHaveLength(2))
    view.rerender(<OverviewHost initial={{ ...DEFAULT_OVERVIEW_FILTERS }} refreshSeq={1} />)
    expect(overviewCalls()).toHaveLength(2)
    view.rerender(<OverviewHost initial={{ ...DEFAULT_OVERVIEW_FILTERS }} refreshSeq={2} />)
    await waitFor(() => expect(overviewCalls()).toHaveLength(3))
    view.unmount()
  })
})

describe('分析页成员行（W4c）', () => {
  const mountAnalysis = (members: unknown) => {
    apiMock.hostAction.mockReset()
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'account.analysis') {
        return {
          status: 'ready',
          analysis: {
            account: { accountId: 'acc-1', nickname: '账号一', members, fanCount: 10, lastCollectedAt: null, sessionStatus: 'ok', suspiciousEmptyCollect: false },
            kpi: {},
          },
        }
      }
      if (action === 'account.trend') return { status: 'ready', trend: { metric: 'play', gapDays: 0, points: [] } }
      if (action === 'aiAnalysis.get') return { status: 'ready', aiStatus: 'not_analyzed', analysis: null }
      throw new Error(`unexpected action ${action}`)
    })
    render(<KitLocaleProvider value={createKitTranslate(kitEn)}>
      <AnalysisPage
        t={t}
        localeTag='en'
        accountId='acc-1'
        rangeLabel='Last 30 days'
        onBack={() => undefined}
        onOpenWork={() => undefined}
        onNotice={() => undefined}
      />
    </KitLocaleProvider>)
  }

  it('成员行只列已设置角色、顺序与连接符正确；花名 null 显示「未知成员」', async () => {
    mountAnalysis(membersOf({ directors: [ref('d1', '陈一'), ref('d2', null)], shooter: ref('s1', '赵六') }))
    expect(await screen.findByText('Director 陈一、Unknown member · Videographer 赵六')).not.toBeNull()
  })

  it('四项全空或 members 为 null 时不渲染成员行', async () => {
    mountAnalysis(membersOf())
    await screen.findByRole('heading', { name: 'Account: 账号一' })
    expect(screen.queryByText(/^Director /u)).toBeNull()
    cleanup()
    mountAnalysis(null)
    await screen.findByRole('heading', { name: 'Account: 账号一' })
    expect(screen.queryByText(/^Director /u)).toBeNull()
  })
})

describe('账号成员保存整页校准（W4c）', () => {
  /** 排行行构造（总览 mock 用）。 */
  const rankRowOf = (accountId: string, nickname: string, members: AccountMembers | null) => ({
    accountId, nickname, members, fanCount: 10, windowNetFansCount: null, windowPlayCount: null,
    workCount: 1, medianPlayCount: null, hotWorkCount: null, hotRatePct: null, engagementRatePct: null,
    sessionStatus: 'ok', suspiciousEmptyCollect: false, lastCollectedAt: null,
  })

  it('保存后当前筛选成员已无人挂载：筛选被清空，切回总览只发一次查询且不带 memberEmployeeId', async () => {
    apiMock.hostAction.mockReset()
    const membersBefore = membersOf({ operator: ref('e1', '陈一') })
    const membersAfter = membersOf({ operator: ref('e9', '陈九') })
    let currentMembers = membersBefore
    apiMock.hostAction.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux', hint: null }
      if (action === 'accounts.list') return { status: 'ready', accounts: [accountRowOf('acc-1', currentMembers, '账号一')], remoteError: null }
      if (action === 'overview.get') {
        return {
          status: 'ready',
          overview: {
            summary: { accountCount: 1, workCount: 1 },
            accounts: [rankRowOf('acc-1', '账号一', currentMembers)],
            hotWorks: [],
            accountOptions: [{ accountId: 'acc-1', nickname: '账号一', workCount: 1, members: currentMembers }],
            accountTotal: 1,
          },
        }
      }
      if (action === 'works.list') {
        return { status: 'ready', accountId: args.accountId, works: [], total: 0, limit: 10, offset: 0, summary: { work_count: 0, play_count: null, fans_gain_count: null, completion_rate_pct: null, gap_count: 0 } }
      }
      if (action === 'collect.running') return { status: 'ready', collect: null, batchRunning: false }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      if (action === 'collectAll.status') return { status: 'ready', batch: null }
      if (action === 'employee.list') return { status: 'ready', employees: [employee('e9', '陈九')] }
      if (action === 'account.member.set') {
        // 保存落库的瞬间成员生效：随后的 accounts.list 刷新读到新投影。
        currentMembers = membersAfter
        return { status: 'ready', data: {} }
      }
      throw new Error(`unexpected action ${action}`)
    })
    const localeSnapshot = { active: 'en' }
    render(<WorkbenchPage t={t} locale={{ subscribe: () => () => undefined, getSnapshot: () => localeSnapshot }} />)
    // 总览选成员陈一：请求带 memberEmployeeId: 'e1'。
    fireEvent.click(screen.getByRole('tab', { name: en['tab.overview'] }))
    const memberButton = await screen.findByRole('button', { name: en['overview.filter.member'] })
    await waitFor(() => expect((memberButton as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(memberButton)
    fireEvent.click(screen.getByRole('menuitem', { name: '陈一' }))
    const overviewCalls = () => apiMock.hostAction.mock.calls.filter(([action]) => action === 'overview.get')
    await waitFor(() => expect(overviewCalls().at(-1)?.[1]).toMatchObject({ memberEmployeeId: 'e1' }))
    // 切作品页打开成员弹层：运营从陈一换成陈九并保存。
    fireEvent.click(screen.getByRole('tab', { name: en['tab.works'] }))
    fireEvent.click(await screen.findByRole('button', { name: en['works.membersEdit'] }))
    await screen.findByRole('dialog', { name: 'Account members' })
    await waitFor(() => expect((screen.getByRole('button', { name: 'Operator' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Operator' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '陈九' }))
    fireEvent.click(screen.getByRole('button', { name: en['member.save'] }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Account members' })).toBeNull())
    // 刷新后的目录里陈一已无人挂载（保存落库时生效）→ 校准清空筛选。
    // 切回总览：恰发一次查询、不带 memberEmployeeId、成员 chip 消失。
    const callsBeforeBack = overviewCalls().length
    fireEvent.click(screen.getByRole('tab', { name: en['tab.overview'] }))
    await screen.findByRole('table', { name: en['overview.rank.title'] })
    expect(overviewCalls()).toHaveLength(callsBeforeBack + 1)
    expect('memberEmployeeId' in (overviewCalls().at(-1)?.[1] as Record<string, unknown>)).toBe(false)
    // 成员 chip 不以任何形态存在：花名（校准前）与 employeeId 兜底（守卫路径）都排除。
    expect(screen.queryByText(en['overview.chip.member'].replace('{value}', '陈一'))).toBeNull()
    expect(screen.queryByText(en['overview.chip.member'].replace('{value}', 'e1'))).toBeNull()
  })
})
