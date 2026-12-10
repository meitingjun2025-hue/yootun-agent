/**
 * 品牌名组件渲染语义（jsdom）：未解析到员工时不产出文字节点；解析到员工后渲染显示名；
 * 服务晚就绪与员工变化都经订阅通知原地更新；文字在宿主品牌行 mark 右侧的剩余宽度内
 * 居中，卸载时还原宿主布局；宿主品牌行结构不符时不改动宿主。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-brand test`。
 */
import { StrictMode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { YootunName, type WorkbenchAccessStore } from '../../src/client/YootunMark.tsx'
import type { AccessEmployee, WorkbenchAccessState, WorkbenchAccessService } from '@yootun/dsh-workbench-access'

type Employee = AccessEmployee

const PAULO: Employee = { employeeId: 'e1', account: 'ZhouPingHua', displayName: '保罗' }
const KINO: Employee = { employeeId: 'e2', account: 'BaoJiaYi', displayName: '奇诺' }
/** 两个状态快照各自保持单引用，订阅者重读时不会误判为变化。 */
const UNRESOLVED: WorkbenchAccessState = { status: 'unrestricted', allowed: null, reason: 'test' }
const RESOLVED: WorkbenchAccessState = { status: 'restricted', allowed: ['hr'], reason: 'test' }

/** 官方品牌行结构的最小复刻：logoRow > brand > brandIdentity > [brandMark > img, brandName > slot 包装 > 文字]。
 *  slot 包装是不产生盒子的 display:contents 节点，与真实渲染一致。 */
function brandRow(): { brand: HTMLElement; identity: HTMLElement; nameBox: HTMLElement; seat: HTMLElement } {
  const row = document.createElement('div')
  const brand = document.createElement('button')
  const identity = document.createElement('span')
  const mark = document.createElement('span')
  const nameBox = document.createElement('span')
  const seat = document.createElement('div')
  seat.style.display = 'contents'
  row.setAttribute('data-window-drag', 'true')
  mark.append(document.createElement('img'))
  nameBox.append(seat)
  identity.append(mark, nameBox)
  brand.append(identity)
  row.append(brand)
  document.body.append(row)
  return { brand, identity, nameBox, seat }
}

/** 服务替身：state 与 employee 共用通知轴，`setEmployee` 时通知订阅者。 */
function fakeAccess(initial: Employee | null): { service: WorkbenchAccessService; setEmployee(next: Employee | null): void } {
  let employee = initial
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  return {
    service: {
      state: { getSnapshot: () => (employee === null ? UNRESOLVED : RESOLVED), subscribe },
      employee: { getSnapshot: () => employee, subscribe },
      refresh: async () => undefined,
      isAllowed: () => true,
      whileAllowed: () => () => undefined,
    },
    setEmployee(next) {
      employee = next
      for (const listener of [...listeners]) listener()
    },
  }
}

/** 服务读取桥替身：`setAccess` 时通知组件重读服务。 */
function fakeStore(): WorkbenchAccessStore & { setAccess(next: WorkbenchAccessService | undefined): void } {
  let access: WorkbenchAccessService | undefined
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => access,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    setAccess(next) {
      access = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function expectNoName(container: HTMLElement): void {
  expect(container.textContent).toBe('')
  expect(container.querySelector('span')).toBeNull()
}

describe('YootunName 员工名渲染', () => {
  afterEach(() => {
    cleanup()
    document.body.textContent = ''
  })

  it('服务未就绪：不产出文字节点', () => {
    const { container } = render(<YootunName access={fakeStore()} />)
    expectNoName(container)
  })

  it('已解析员工：渲染显示名并以同名作 title', () => {
    const store = fakeStore()
    store.setAccess(fakeAccess(PAULO).service)
    const { container, getByText } = render(<YootunName access={store} />)
    expect(getByText('保罗').title).toBe('保罗')
    expect(container.textContent).toBe('保罗')
    // 容器不在带 data-window-drag 的品牌行内：不改动任何宿主布局。
    expect(container.style.flexGrow).toBe('')
    expect(container.style.justifyContent).toBe('')
  })

  it('服务晚就绪：注入后原地出现名字', () => {
    const store = fakeStore()
    const { container, getByText } = render(<YootunName access={store} />)
    expectNoName(container)
    act(() => { store.setAccess(fakeAccess(PAULO).service) })
    expect(getByText('保罗')).toBeDefined()
  })

  it('换 key 后员工变化：文字更新为新的显示名', () => {
    const access = fakeAccess(PAULO)
    const store = fakeStore()
    store.setAccess(access.service)
    const { container, getByText } = render(<YootunName access={store} />)
    act(() => { access.setEmployee(KINO) })
    expect(getByText('奇诺').title).toBe('奇诺')
    expect(container.textContent).toBe('奇诺')
  })

  it('员工被清空或显示名为空：不留文字与空节点', () => {
    const access = fakeAccess(PAULO)
    const store = fakeStore()
    store.setAccess(access.service)
    const { container } = render(<YootunName access={store} />)
    act(() => { access.setEmployee(null) })
    expectNoName(container)
    act(() => { access.setEmployee({ ...PAULO, displayName: '' }) })
    expectNoName(container)
  })

  it('品牌行内挂载：剩余宽度分给名字并居中，卸载后还原宿主布局', () => {
    const store = fakeStore()
    store.setAccess(fakeAccess(PAULO).service)
    const { identity, nameBox, seat } = brandRow()
    const view = render(<YootunName access={store} />, { container: seat })
    expect(identity.style.flexGrow).toBe('1')
    expect(nameBox.style.flexGrow).toBe('1')
    expect(nameBox.style.justifyContent).toBe('center')
    expect(nameBox.querySelector('span')?.textContent).toBe('保罗')
    view.unmount()
    expect(identity.style.flexGrow).toBe('')
    expect(nameBox.style.flexGrow).toBe('')
    expect(nameBox.style.justifyContent).toBe('')
  })

  it('名字消失后宿主布局还原', () => {
    const access = fakeAccess(PAULO)
    const store = fakeStore()
    store.setAccess(access.service)
    const { identity, nameBox, seat } = brandRow()
    render(<YootunName access={store} />, { container: seat })
    expect(identity.style.flexGrow).toBe('1')
    act(() => { access.setEmployee(null) })
    expect(identity.style.flexGrow).toBe('')
    expect(nameBox.style.flexGrow).toBe('')
    expect(nameBox.style.justifyContent).toBe('')
  })

  it('品牌行在名字容器前多出子节点时不改动宿主容器', () => {
    const store = fakeStore()
    store.setAccess(fakeAccess(PAULO).service)
    const { identity, nameBox, seat } = brandRow()
    identity.insertBefore(document.createElement('span'), nameBox)
    render(<YootunName access={store} />, { container: seat })
    expect(identity.children.length).toBe(3)
    expect(identity.lastElementChild).toBe(nameBox)
    expect(identity.style.flexGrow).toBe('')
    expect(nameBox.style.flexGrow).toBe('')
    expect(nameBox.style.justifyContent).toBe('')
    expect(nameBox.textContent).toBe('保罗')
  })

  it('品牌行在名字容器后多出子节点时不改动宿主容器', () => {
    const store = fakeStore()
    store.setAccess(fakeAccess(PAULO).service)
    const { brand, identity, nameBox, seat } = brandRow()
    identity.append(document.createElement('span'))
    render(<YootunName access={store} />, { container: seat })
    expect(brand.children.length).toBe(1)
    expect(identity.style.flexGrow).toBe('')
    expect(nameBox.style.flexGrow).toBe('')
    expect(nameBox.style.justifyContent).toBe('')
    expect(nameBox.textContent).toBe('保罗')
  })

  it('品牌不止包含品牌行时不改动宿主容器', () => {
    const store = fakeStore()
    store.setAccess(fakeAccess(PAULO).service)
    const { brand, identity, nameBox, seat } = brandRow()
    brand.append(document.createElement('span'))
    render(<YootunName access={store} />, { container: seat })
    expect(identity.style.flexGrow).toBe('')
    expect(nameBox.style.flexGrow).toBe('')
    expect(nameBox.style.justifyContent).toBe('')
  })

  it('名字容器内名字前有图片：仍定位到品牌行，不误把名字容器当品牌行', () => {
    const store = fakeStore()
    store.setAccess(fakeAccess(PAULO).service)
    const { brand, identity, nameBox, seat } = brandRow()
    seat.append(document.createElement('img'))
    render(<YootunName access={store} />, { container: seat })
    expect(identity.style.flexGrow).toBe('1')
    expect(nameBox.style.flexGrow).toBe('1')
    expect(nameBox.style.justifyContent).toBe('center')
    expect(brand.children.length).toBe(1)
  })

  it('StrictMode 下 effect 双调用：布局只保持应用，卸载后还原', () => {
    const store = fakeStore()
    store.setAccess(fakeAccess(PAULO).service)
    const { identity, nameBox, seat } = brandRow()
    const view = render(<StrictMode><YootunName access={store} /></StrictMode>, { container: seat })
    expect(identity.style.flexGrow).toBe('1')
    expect(nameBox.style.justifyContent).toBe('center')
    view.unmount()
    expect(identity.style.flexGrow).toBe('')
    expect(nameBox.style.flexGrow).toBe('')
    expect(nameBox.style.justifyContent).toBe('')
  })

  it('名字反复出现与消失：每次出现都应用居中，每次消失都还原', () => {
    const access = fakeAccess(PAULO)
    const store = fakeStore()
    store.setAccess(access.service)
    const { identity, nameBox, seat } = brandRow()
    render(<YootunName access={store} />, { container: seat })
    for (let round = 0; round < 3; round += 1) {
      expect(identity.style.flexGrow).toBe('1')
      expect(nameBox.style.justifyContent).toBe('center')
      act(() => { access.setEmployee(null) })
      expect(identity.style.flexGrow).toBe('')
      expect(nameBox.style.justifyContent).toBe('')
      act(() => { access.setEmployee(PAULO) })
    }
  })
})
