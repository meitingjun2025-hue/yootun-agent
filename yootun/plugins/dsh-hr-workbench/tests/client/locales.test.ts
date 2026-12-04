/**
 * 词典测试（jsdom 无关，纯键集断言）：zh / en 键集完全一致、占位符集合一致。
 * 与实施单 §3.4 全量键清单的对账断言在下一提交单元补齐词典后启用（骨架单元
 * 只落外壳键组）。
 * 运行：`pnpm --filter @yootun/dsh-hr-workbench test`（vitest 段）。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { NS, en, zh } from '../../src/client/locales.ts'

/** 抽取一个文案里的 {token} 占位符集合。 */
function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/gu)].map(match => match[1] ?? '').sort()
}

describe('词典键集（zh 为事实源，en 全量同步）', () => {
  it('NS 固定为 yootun.hrWorkbench', () => {
    expect(NS).toBe('yootun.hrWorkbench')
  })

  it('en 与 zh 键集完全一致', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('en 与 zh 每键占位符一致', () => {
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(placeholdersOf(en[key]), `占位符不一致: ${key}`).toEqual(placeholdersOf(zh[key]))
    }
  })

  it('文案非空（防止占位字符串漏填）', () => {
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(zh[key].length).toBeGreaterThan(0)
      expect(en[key].length).toBeGreaterThan(0)
    }
  })

  it('骨架单元外壳键组在位（panel / 两页签 / subtitle / action 组）', () => {
    for (const key of [
      'panel', 'tab.import', 'tab.ledger', 'header.subtitle',
      'action.refresh', 'action.export', 'action.export.summary', 'action.export.ledger',
      'action.register', 'action.cancel', 'action.revoke', 'action.audit',
    ] as const) {
      expect(key in zh, `缺外壳键 ${key}`).toBe(true)
    }
  })
})
