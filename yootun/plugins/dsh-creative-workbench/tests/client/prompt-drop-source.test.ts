/**
 * 创作台内部拖放载荷校验（vitest，jsdom；1221 拖入引用实施单）：拖拽源写入
 * 与 `drop` 侧解析的纯函数契约——严格形状校验（版本、字段、品牌 ID 形状、长
 * 度），伪造 / 变形载荷一律拒绝；绝对 URL 形状判定（对象 URL 与外部链接绝不
 * 写进提示词的依据）。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { isAbsoluteUrlShape, parsePromptDropPayload, setPromptDropPayload, type PromptDropDataTransfer } from '../../src/client/drop-source.ts'
import { isCreativeAssetId, type CreativeAssetId } from '../../src/client/schema.ts'

/** 经品牌守卫产出合法 fixture 作品 ID。 */
function assetIdFixture(candidate: string): CreativeAssetId {
  if (!isCreativeAssetId(candidate)) throw new Error('fixture asset id must pass the brand guard')
  return candidate
}

const ASSET_ID = assetIdFixture('cwa-0f1e2d3c-4b5a-4678-9abc-def012345678')

describe('parsePromptDropPayload：合法形状', () => {
  it('图库作品引用按品牌形状收下', () => {
    const payload = parsePromptDropPayload(JSON.stringify({ v: 1, refs: [{ kind: 'gallery', assetId: ASSET_ID }] }))
    expect(payload).toEqual({ v: 1, refs: [{ kind: 'gallery', assetId: ASSET_ID }] })
  })

  it('草稿 key 引用与非空数组混合按序保留', () => {
    const payload = parsePromptDropPayload(JSON.stringify({ v: 1, refs: [{ kind: 'draft', key: 'file-3' }, { kind: 'gallery', assetId: ASSET_ID }] }))
    expect(payload?.refs).toEqual([{ kind: 'draft', key: 'file-3' }, { kind: 'gallery', assetId: ASSET_ID }])
  })
})

describe('parsePromptDropPayload：伪造与变形一律拒绝', () => {
  const cases: readonly { readonly name: string; readonly text: string }[] = [
    { name: '非 JSON 文本', text: 'blob:http://127.0.0.1:18100/abc' },
    { name: '顶层数组', text: JSON.stringify([{ v: 1, refs: [] }]) },
    { name: '版本不符', text: JSON.stringify({ v: 2, refs: [{ kind: 'gallery', assetId: ASSET_ID }] }) },
    { name: 'refs 缺失', text: JSON.stringify({ v: 1 }) },
    { name: 'refs 空数组', text: JSON.stringify({ v: 1, refs: [] }) },
    { name: 'assetId 非品牌形状', text: JSON.stringify({ v: 1, refs: [{ kind: 'gallery', assetId: '../../etc/passwd' }] }) },
    { name: 'assetId 非字符串', text: JSON.stringify({ v: 1, refs: [{ kind: 'gallery', assetId: 42 }] }) },
    { name: '未知 kind', text: JSON.stringify({ v: 1, refs: [{ kind: 'url', url: 'https://example.invalid/a.png' }] }) },
    { name: 'draft key 超长', text: JSON.stringify({ v: 1, refs: [{ kind: 'draft', key: 'k'.repeat(65) }] }) },
    { name: 'draft key 空串', text: JSON.stringify({ v: 1, refs: [{ kind: 'draft', key: '' }] }) },
    { name: 'refs 元素非对象', text: JSON.stringify({ v: 1, refs: ['file-1'] }) },
  ]
  for (const { name, text } of cases) {
    it(`拒绝：${name}`, () => {
      expect(parsePromptDropPayload(text)).toBeNull()
    })
  }
  it('空串拒绝（未挂载荷的 getData 结果）', () => {
    expect(parsePromptDropPayload('')).toBeNull()
  })
})

describe('isAbsoluteUrlShape：URL 形状文本不进提示词', () => {
  it('对象 URL、file、data 与 http(s) 链接命中', () => {
    expect(isAbsoluteUrlShape('blob:http://127.0.0.1:18100/abc')).toBe(true)
    expect(isAbsoluteUrlShape('file:///home/u/a.png')).toBe(true)
    expect(isAbsoluteUrlShape('data:image/png;base64,AAAA')).toBe(true)
    expect(isAbsoluteUrlShape('https://example.invalid/a.png')).toBe(true)
    expect(isAbsoluteUrlShape('  http://example.invalid/a.png  ')).toBe(true)
  })

  it('普通文字（含含冒号的中文与相对路径）不命中', () => {
    expect(isAbsoluteUrlShape('把图片3的车放进图片1')).toBe(false)
    expect(isAbsoluteUrlShape('把[图片3]的车放进[图片1]')).toBe(false)
    expect(isAbsoluteUrlShape('参考 assets/a.png')).toBe(false)
    expect(isAbsoluteUrlShape('')).toBe(false)
  })
})

describe('setPromptDropPayload：源端写入', () => {
  /** 记录写入的替身（PromptDropDataTransfer 面）。 */
  function recorder(): { readonly transfers: PromptDropDataTransfer; readonly written: Map<string, string> } {
    const written = new Map<string, string>()
    return {
      written,
      transfers: {
        setData: (type: string, value: string): void => { written.set(type, value) },
        effectAllowed: '',
      },
    }
  }

  it('自定义 MIME 携带载荷并置空 text/plain、effectAllowed=copy', () => {
    const { transfers, written } = recorder()
    setPromptDropPayload(transfers, [{ kind: 'gallery', assetId: ASSET_ID }])
    expect(written.get('application/x-yootun-creative-ref')).toBe(JSON.stringify({ v: 1, refs: [{ kind: 'gallery', assetId: ASSET_ID }] }))
    expect(written.get('text/plain')).toBe('')
    expect(transfers.effectAllowed).toBe('copy')
  })

  it('空引用不写任何载荷', () => {
    const { transfers, written } = recorder()
    setPromptDropPayload(transfers, [])
    expect(written.size).toBe(0)
  })
})
