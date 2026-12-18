/**
 * 词典契约测试：zh 键集事实源、en 全量同步、非空、占位符一致、稳定错误码
 * 全覆盖、六个工作台键齐全。运行：包 vitest 段。
 */
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { en, NS, zh } from '../../src/client/locales.ts'
import { STABLE_ERROR_CODES } from '../../src/errors.ts'

/** Extract ordered `{token}` placeholders without changing literal text. */
function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/gu)].map(match => match[1] ?? '')
}

describe('sysmgmt workbench locales', () => {
  it('freezes the namespace and keeps zh as the key source', () => {
    expect(NS).toBe('yootun.sysmgmtWorkbench')
    expect(Object.keys(zh).length).toBeGreaterThan(0)
  })

  it('syncs every en key and value with zh', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(en[key], `en 缺键或非字符串: ${key}`).toBeTypeOf('string')
      expect(en[key].length).toBeGreaterThan(0)
      expect(zh[key].length).toBeGreaterThan(0)
      expect(placeholdersOf(en[key]), `en 占位符不一致: ${key}`).toEqual(placeholdersOf(zh[key]))
    }
  })

  it('covers every stable error code exposed by the Host error model', () => {
    for (const code of STABLE_ERROR_CODES) {
      expect(Object.hasOwn(zh, `error.${code}`), `缺少错误码词条: ${code}`).toBe(true)
      expect(Object.hasOwn(en, `error.${code}`), `en 缺少错误码词条: ${code}`).toBe(true)
    }
  })

  it('covers all six workbench ids in contract order with creative last', () => {
    expect(Object.keys(zh).filter(key => key.startsWith('workbench.'))).toEqual([
      'workbench.wx', 'workbench.xhs', 'workbench.douyin', 'workbench.hr', 'workbench.sysmgmt', 'workbench.creative',
    ])
  })

  it('covers all three bot platform ids in contract order', () => {
    expect(Object.keys(zh).filter(key => key.startsWith('bot.platform.'))).toEqual([
      'bot.platform.lark', 'bot.platform.wecom', 'bot.platform.weixin',
    ])
  })
})
