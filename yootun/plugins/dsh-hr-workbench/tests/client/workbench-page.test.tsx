/**
 * client 组件测试（jsdom）：两页签布局契约（加班导入 / 调休台账）、页签切换
 * 与面板联动、占位呈现。筛选保留的完整组件级覆盖随下一提交单元的台账页筛选
 * 控件落地后补齐（reducer 层由 tests/workbench-ui.test.ts 锁定）。
 * 运行：`pnpm --filter @yootun/dsh-hr-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import type { WorkbenchPageProps } from '../../src/client/WorkbenchPage.tsx'
import { en, zh, type HrLocaleKey } from '../../src/client/locales.ts'

afterEach(cleanup)

const t = (key: HrLocaleKey, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

/** locale 座位假件：快照对象只建一次（引用稳定）；kit 文案口径与 active 一致（en）。 */
const localeSnapshot = { active: 'en' }
const locale = {
  subscribe: () => () => undefined,
  getSnapshot: () => localeSnapshot,
}

const props: WorkbenchPageProps = { t, locale }

function navTabs(): HTMLElement[] {
  return screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
}

describe('两页签布局契约（实施单 §1.5：加班导入 / 调休台账）', () => {
  it('tab 数量为 2，顺序冻结，默认选中加班导入', () => {
    render(<WorkbenchPage {...props} />)
    const tabs = navTabs()
    expect(tabs.length).toBe(2)
    expect(tabs.map(tab => tab.textContent)).toEqual([en['tab.import'], en['tab.ledger']])
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false')
  })

  it('页头渲染 panel 与 subtitle（locale-owned 文案）', () => {
    render(<WorkbenchPage {...props} />)
    expect(screen.getByRole('region', { name: en.panel })).not.toBeNull()
    expect(screen.getByText(en['header.subtitle'])).not.toBeNull()
  })

  it('点击页签切换选中态；再切回恢复', () => {
    render(<WorkbenchPage {...props} />)
    const tabs = navTabs()
    fireEvent.click(tabs[1]!)
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('false')
    fireEvent.click(tabs[0]!)
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('占位页签下呈占位卡（临时键 placeholder.pending，下一提交单元替换为真实页面）', () => {
    render(<WorkbenchPage {...props} />)
    expect(screen.getAllByText(en['placeholder.pending']).length).toBe(1)
    fireEvent.click(navTabs()[1]!)
    // 切换后台账页签按钮与占位卡标题都出现该文案（页签保持 + 占位卡跟随）。
    expect(screen.getAllByText(en['tab.ledger']).length).toBe(2)
    expect(screen.getAllByText(en['placeholder.pending']).length).toBe(1)
  })

  it('词典两页签文案与页签顺序一致（zh 键名冻结）', () => {
    expect(zh['tab.import']).toBe('加班导入')
    expect(zh['tab.ledger']).toBe('调休台账')
  })
})
