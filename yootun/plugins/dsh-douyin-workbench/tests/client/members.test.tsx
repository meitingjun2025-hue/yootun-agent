/**
 * 账号成员 client 数据层测试（W4a；1214 实施单 §6.6）：members 投影读取器、
 * employee.list 选项读取器、members.ts 纯函数、与 Host 侧 readMembersPayload
 * 的同规则对拍、经 readAccounts / readOverview / readAnalysis 的真实投影、
 * 词典新增键与占位符契约。
 * 运行：`npx vitest run`（tests/client/**，vitest 配置 include 覆盖）。
 * @module
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  readAccounts, readAnalysis, readOverview,
  readEmployeeOptions, readMembers,
  type AccountMembers, type CatalogEntry,
} from '../../src/client/schema.ts'
import {
  DIRECTOR_MAX, accountInMemberScope, draftOf, hasAnyMember,
  isSameDraft, memberIdsOf, memberOptionsOf, roleLinesOf,
  type MemberDraft,
} from '../../src/client/members.ts'
import { readMembersPayload } from '../../src/members.ts'
import { en, zh } from '../../src/client/locales.ts'

/** 成员引用构造。 */
const ref = (employeeId: string, displayName: string | null): { employeeId: string; displayName: string | null } => ({ employeeId, displayName })

/** 全键成员投影构造（缺省为空成员结构，version 3）。 */
const membersOf = (overrides: Partial<AccountMembers> = {}): AccountMembers => ({
  version: 3, directors: [], operator: null, shooter: null, editor: null, ...overrides,
})

/** 目录项构造（成员字段按需覆盖）。 */
const catalogEntry = (accountId: string, members: AccountMembers | null): CatalogEntry => ({
  accountId, nickname: null, workCount: 1, ownerName: null, members,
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
    sessionCheckedAt: null, lastCollectedAt: null, ownerName: `主理人-${accountId}`,
    deleteState: 'none', isPending: false, members,
  })
  const memberWire = membersOf({ version: 4, directors: [ref('d1', '陈一')], operator: ref('o1', '王五') })

  it('accounts.list 账号行带 members 读出、缺键为 null，ownerName 照旧', () => {
    const rows = readAccounts({ accounts: [accountRow('a1', memberWire), accountRow('a2', undefined)] })
    expect(rows[0]!.ownerName).toBe('主理人-a1')
    expect(rows[0]!.members).toEqual(memberWire)
    expect(rows[1]!.ownerName).toBe('主理人-a2')
    expect(rows[1]!.members).toBeNull()
  })

  it('畸形 members 在投影中降级为 null；ownerName 不受影响', () => {
    const rows = readAccounts({ accounts: [accountRow('a1', { version: -1 })] })
    expect(rows[0]!.members).toBeNull()
    expect(rows[0]!.ownerName).toBe('主理人-a1')
  })

  it('overview.get 排行行与目录项带 members 读出、缺键为 null', () => {
    const payload = {
      overview: {
        summary: {},
        accounts: [accountRow('a1', memberWire)],
        accountOptions: [
          { accountId: 'a1', nickname: '昵称-a1', workCount: 3, ownerName: '主理人-a1', members: memberWire },
          { accountId: 'a2', nickname: '昵称-a2', workCount: 0, ownerName: '主理人-a2' },
        ],
        hotWorks: [],
        accountTotal: 2,
      },
    }
    const data = readOverview(payload)
    expect(data.accounts[0]!.members).toEqual(memberWire)
    expect(data.accounts[0]!.ownerName).toBe('主理人-a1')
    expect(data.catalog).toHaveLength(2)
    expect(data.catalog[0]!.members).toEqual(memberWire)
    expect(data.catalog[1]!.members).toBeNull()
    expect(data.catalog[1]!.ownerName).toBe('主理人-a2')
  })

  it('account.analysis 账号块 members 随投影读出、缺键为 null', () => {
    const withMembers = readAnalysis({ analysis: { account: accountRow('a1', memberWire), kpi: {} } })
    expect(withMembers.account!.members).toEqual(memberWire)
    expect(withMembers.account!.ownerName).toBe('主理人-a1')
    const withoutMembers = readAnalysis({ analysis: { account: accountRow('a2', undefined), kpi: {} } })
    expect(withoutMembers.account!.members).toBeNull()
    expect(withoutMembers.account!.ownerName).toBe('主理人-a2')
  })
})

describe('词典新增键（W4a）', () => {
  const memberKeys = [
    'member.modalTitle', 'member.account', 'member.role.director', 'member.role.operator',
    'member.role.shooter', 'member.role.editor', 'member.directorHint', 'member.directorAdd',
    'member.directorFull', 'member.remove', 'member.none', 'member.notInDirectory',
    'member.unknown', 'member.directoryLoading', 'member.directoryEmpty', 'member.saved',
    'member.error.employeeNotFound', 'member.error.accountNotFound', 'member.error.conflict',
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
