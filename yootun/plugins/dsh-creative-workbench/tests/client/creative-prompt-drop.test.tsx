/**
 * 提示词拖入参考图入库裁决回归（vitest，jsdom；1221 拖入引用实施单）：真实
 * {@linkcode CreativeWorkbenchStore}（拦截 fetch 的 bootstrap / run / file 动
 * 作，预处理注入受控替身），覆盖——
 *
 * - 图库作品来源：新作品按 ID 登记就绪项；重拖已有项复用原 key 不重复添加
 *   （含满 10 重拖仍可引用）；满 10 新作品超限拒绝并播报。
 * - 草稿 key 来源：在册复用原 key；伪造 key 拒绝且无播报。
 * - 本机文件来源与参考条上传完全同链（classifyFileOf + prepareReferenceImage
 *   同一校验）：PNG/JPEG 按内容类型放行；WebP、空 MIME、空文件、超原文件上
 *   限逐原因拒绝聚合播报；混合多文件只给通过的项返回 key。
 * - 异步失败修剪：拖入即插标签后解码失败的占位项移除时，联动删除引用该 key
 *   的标签段——不留错误标签。
 * - 图库重拖复活：标签失效后重拖同一作品按稳定 key 恢复拍平编号。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CreativeWorkbenchStore, type CreativePromptSegment } from '../../src/client/creative-store.ts'
import { PreprocessError, type PreparedImage, type PreprocessLimits } from '../../src/client/image-preprocess.ts'
import { referenceRejectionNoticeOf, type ReferenceImagePreparer } from '../../src/client/references.ts'
import { isCreativeAssetId, type CreativeAssetId } from '../../src/client/schema.ts'
import { refZh, type RefTranslate } from '../../src/client/reference-locales.ts'
import type { AccessEmployee } from '@yootun/dsh-workbench-access'

// ---------------------------------------------------------------------------

/** 参考单元 translate（zh；拒绝播报断言与生产同一映射）。 */
const refT: RefTranslate = (key, values) => {
  const text = refZh[key]
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
    const value = values[token]
    return value === undefined ? match : String(value)
  })
}

/** 标签拍平文本（与生产拍平文案同源：词典键 `ref.promptTagLabel`，『[图片N]』）。 */
function labelOf(index: number): string {
  return refZh['ref.promptTagLabel'].replace('{index}', String(index))
}

/** 经品牌守卫产出合法 fixture 作品 ID。 */
function assetIdFixture(candidate: string): CreativeAssetId {
  if (!isCreativeAssetId(candidate)) throw new Error('fixture asset id must pass the brand guard')
  return candidate
}

const ASSET_ID = assetIdFixture('cwa-0f1e2d3c-4b5a-4678-9abc-def012345678')
const OTHER_ASSET_ID = assetIdFixture('cwa-0f1e2d3c-4b5a-4678-9abc-def012345679')

// ---------------------------------------------------------------------------
// fetch 替身：host 动作按需应答；文件路由（无 action 的 thumb 请求）回 PNG 字节。
// ---------------------------------------------------------------------------

interface RecordedRequest {
  readonly action: string
  readonly body: Record<string, unknown>
}

let requests: RecordedRequest[] = []
let respond: (request: RecordedRequest) => Response = () => {
  throw new Error('test did not install a responder')
}

const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const raw = JSON.parse(typeof init?.body === 'string' ? init.body : 'null') as Record<string, unknown>
  const action = String(raw['action'] ?? '')
  const request: RecordedRequest = { action, body: raw }
  requests.push(request)
  if (action === '') {
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'content-type': 'image/png' } })
  }
  return respond(request)
})

beforeEach(() => {
  requests = []
  vi.stubGlobal('fetch', fetchMock)
  URL.createObjectURL = vi.fn((blob: Blob) => `blob:ref-${String(blob.size)}`)
  URL.revokeObjectURL = vi.fn(() => undefined)
})

afterEach(() => {
  for (const store of liveStores) store.dispose()
  liveStores.length = 0
  vi.unstubAllGlobals()
})

const liveStores: CreativeWorkbenchStore[] = []

function okEnvelope(payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ status: 'ok', ...payload }), { status: 200, headers: { 'content-type': 'application/json' } })
}

// ---------------------------------------------------------------------------
// wire fixture（与 creative-prompt-refs 同形状）。
// ---------------------------------------------------------------------------

const MODEL_WIRE = {
  modelId: 'doubao-seedream-5-5-261028',
  displayName: 'Seedream 5.5',
  channel: 'ark',
  maxReferences: 10,
  maxCount: 4,
  sizeTiers: ['1K'],
  outputFormats: ['png'],
  defaultOutputFormat: 'png',
  backgrounds: ['auto'],
  defaultBackground: 'auto',
  transparentBackgroundReferenceImages: null,
  optimizeModes: ['standard'],
  defaultOptimizeMode: 'standard',
}

const LIMITS_WIRE = {
  creationEnabled: true,
  maxCount: 4,
  maxReferences: 10,
  promptMaxCodepoints: 4000,
  maxBytesPerImage: 4194304,
  maxSourceBytesPerImage: 31457280,
  targetBytesPerImage: 3145728,
  maxEdgePixels: 8192,
  maxDecodedPixels: 6144,
  maxRequestBytes: 25165824,
}

const BOOTSTRAP_WIRE = {
  models: [MODEL_WIRE],
  defaults: {
    modelId: MODEL_WIRE.modelId,
    ratio: null,
    resolution: '1K',
    count: 1,
    ratios: ['1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16'],
    ratioPixels: {
      '1:1': { '1K': { width: 1024, height: 1024 }, '1.5K': { width: 1536, height: 1536 }, '2K': { width: 2048, height: 2048 } },
      '3:2': { '1K': { width: 1248, height: 832 }, '1.5K': { width: 1872, height: 1248 }, '2K': { width: 2496, height: 1664 } },
      '2:3': { '1K': { width: 832, height: 1248 }, '1.5K': { width: 1248, height: 1872 }, '2K': { width: 1664, height: 2496 } },
      '4:3': { '1K': { width: 1152, height: 864 }, '1.5K': { width: 1792, height: 1344 }, '2K': { width: 2368, height: 1776 } },
      '3:4': { '1K': { width: 864, height: 1152 }, '1.5K': { width: 1348, height: 1798 }, '2K': { width: 1776, height: 2368 } },
      '16:9': { '1K': { width: 1344, height: 756 }, '1.5K': { width: 2048, height: 1152 }, '2K': { width: 2688, height: 1512 } },
      '9:16': { '1K': { width: 756, height: 1344 }, '1.5K': { width: 1152, height: 2048 }, '2K': { width: 1512, height: 2688 } },
    },
  },
  limits: LIMITS_WIRE,
  recent: [],
  revision: 1,
}

const ALICE: AccessEmployee = { employeeId: 'emp-1', account: 'E-emp-1', displayName: '甲' }

class EmployeeSeat {
  private current: AccessEmployee | null = null
  private readonly listeners = new Set<() => void>()

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  readonly getSnapshot = (): AccessEmployee | null => this.current

  set(employee: AccessEmployee | null): void {
    this.current = employee
    for (const listener of [...this.listeners]) listener()
  }
}

/** 受控预处理替身：默认小图原样透传；按文件名注入失败码。 */
function preparerOf(failures: ReadonlyMap<string, PreprocessError> = new Map()): ReferenceImagePreparer {
  return async (file: File, _limits: PreprocessLimits): Promise<PreparedImage> => {
    const failure = failures.get(file.name)
    if (failure !== undefined) throw failure
    return { blob: file, processed: false, width: 8, height: 8, hasAlpha: false, sourceDigest: '0'.repeat(64) }
  }
}

/** 就绪 store：bootstrap 就绪；可注入预处理替身。 */
async function readyStore(prepare: ReferenceImagePreparer = preparerOf()): Promise<CreativeWorkbenchStore> {
  const seat = new EmployeeSeat()
  const store = new CreativeWorkbenchStore({
    employee: seat,
    pollIntervalMs: 3_600_000,
    prepareImage: prepare,
  })
  liveStores.push(store)
  respond = request => {
    if (request.action === 'bootstrap') return okEnvelope(BOOTSTRAP_WIRE)
    if (request.action === 'recent') return okEnvelope({ page: { rows: [], nextCursor: null } })
    throw new Error(`unexpected action: ${request.action}`)
  }
  seat.set(ALICE)
  await vi.waitFor(() => {
    if (store.getSnapshot().bootstrap.kind !== 'ready') throw new Error('bootstrap not ready')
  })
  return store
}

/** 追加 N 个本机参考文件并等待全部就绪。 */
async function addFiles(store: CreativeWorkbenchStore, count: number): Promise<void> {
  const files = Array.from({ length: count }, (_, index) => new File([new Uint8Array([1, index + 1])], `ref-${String(index + 1)}.png`, { type: 'image/png' }))
  store.actions.addReferenceFiles(files)
  await settle(store)
}

/** 等待参考批处理落定（无读取中项）。 */
async function settle(store: CreativeWorkbenchStore): Promise<void> {
  await vi.waitFor(() => {
    if (store.getSnapshot().refs.pendingCount !== 0) throw new Error('references still reading')
  })
}

/** 当前参考项稳定键（插入序；store 从 file-0 起分配，测试不硬编码）。 */
function keyAt(store: CreativeWorkbenchStore, position: number): string {
  const key = store.getSnapshot().refs.items[position]?.key
  if (key === undefined) throw new Error(`reference item at ${String(position)} missing`)
  return key
}

// ---------------------------------------------------------------------------

describe('图库作品来源：登记、复用与超限', () => {
  it('新作品按 ID 登记就绪项并返回稳定 key；缩略图走受控文件路由', async () => {
    const store = await readyStore()
    const result = store.actions.addReferencesForPromptDrop([{ kind: 'gallery', assetId: ASSET_ID }])
    expect(result.keys).toEqual([`gallery:${String(ASSET_ID)}`])
    const item = store.getSnapshot().refs.items[0]
    expect(item?.kind).toBe('gallery')
    expect(item?.phase).toBe('ready')
    expect(item?.assetId).toBe(ASSET_ID)
    await vi.waitFor(() => {
      if (!requests.some(request => request.action === '')) throw new Error('thumb fetch missing')
    })
  })

  it('重拖已有作品复用原 key，不新增项、不播报重复', async () => {
    const store = await readyStore()
    store.actions.addGalleryReferences([ASSET_ID])
    const before = store.getSnapshot().refs.items.length
    const result = store.actions.addReferencesForPromptDrop([{ kind: 'gallery', assetId: ASSET_ID }])
    expect(result.keys).toEqual([`gallery:${String(ASSET_ID)}`])
    expect(store.getSnapshot().refs.items.length).toBe(before)
    expect(store.getSnapshot().refs.lastResult).toBeNull()
  })

  it('满 10 重拖已有作品仍可引用；新作品超限拒绝并播报', async () => {
    const store = await readyStore()
    await addFiles(store, 9)
    store.actions.addGalleryReferences([ASSET_ID])
    expect(store.getSnapshot().refs.items.length).toBe(10)
    const reused = store.actions.addReferencesForPromptDrop([{ kind: 'gallery', assetId: ASSET_ID }])
    expect(reused.keys).toEqual([`gallery:${String(ASSET_ID)}`])
    expect(store.getSnapshot().refs.items.length).toBe(10)
    const rejected = store.actions.addReferencesForPromptDrop([{ kind: 'gallery', assetId: OTHER_ASSET_ID }])
    expect(rejected.keys).toEqual([null])
    const notice = store.getSnapshot().refs.lastResult
    expect(notice?.rejected).toEqual([{ code: 'over_limit', count: 1 }])
    expect(referenceRejectionNoticeOf(notice ?? { addedCount: 0, rejected: [] }, refT)).toBe('1 张超出参考图上限')
  })
})

describe('草稿 key 来源：在册复用与伪造拒绝', () => {
  it('在册 key 原样复用', async () => {
    const store = await readyStore()
    await addFiles(store, 1)
    const key = keyAt(store, 0)
    const result = store.actions.addReferencesForPromptDrop([{ kind: 'draft', key }])
    expect(result.keys).toEqual([key])
    expect(store.getSnapshot().refs.items.length).toBe(1)
  })

  it('伪造 key 拒绝（无标签来源）、无播报', async () => {
    const store = await readyStore()
    const result = store.actions.addReferencesForPromptDrop([{ kind: 'draft', key: 'file-999' }])
    expect(result.keys).toEqual([null])
    expect(store.getSnapshot().refs.items.length).toBe(0)
    expect(store.getSnapshot().refs.lastResult).toBeNull()
  })
})

describe('本机文件来源：与参考条上传同一校验链', () => {
  it('PNG 与 JPEG 按 MIME 放行；WebP、空 MIME、空文件逐原因拒绝聚合播报', async () => {
    const store = await readyStore()
    const result = store.actions.addReferencesForPromptDrop([
      { kind: 'file', file: new File([new Uint8Array([0x89, 0x50])], 'a.webp', { type: 'image/webp' }) },
      { kind: 'file', file: new File([new Uint8Array([1, 2])], 'b.png', { type: 'image/png' }) },
      { kind: 'file', file: new File([new Uint8Array([3, 4])], 'c.jpg', { type: 'image/jpeg' }) },
      { kind: 'file', file: new File([new Uint8Array([5, 6])], 'd.png', { type: '' }) },
      { kind: 'file', file: new File([], 'e.png', { type: 'image/png' }) },
    ])
    // 通过项按输入顺序返回 key；拒绝项 null（不给标签来源）。
    expect(result.keys[1]).not.toBeNull()
    expect(result.keys[2]).not.toBeNull()
    expect(result.keys.filter(key => key === null).length).toBe(3)
    expect(store.getSnapshot().refs.items.length).toBe(2)
    // 播报随文件批落定（同步拒绝合并进批结果一次记录）。
    await settle(store)
    const notice = store.getSnapshot().refs.lastResult
    expect(notice?.addedCount).toBe(2)
    expect(referenceRejectionNoticeOf(notice ?? { addedCount: 0, rejected: [] }, refT)).toBe('2 张不是支持的 PNG/JPEG 图片；1 张是空文件')
  })

  it('超原文件上限拒绝并播报（同一 maxSourceBytesPerImage 预算）', async () => {
    const store = await readyStore()
    const oversized = new File([new ArrayBuffer(LIMITS_WIRE.maxSourceBytesPerImage + 1)], 'big.png', { type: 'image/png' })
    const result = store.actions.addReferencesForPromptDrop([{ kind: 'file', file: oversized }])
    expect(result.keys).toEqual([null])
    expect(referenceRejectionNoticeOf(store.getSnapshot().refs.lastResult ?? { addedCount: 0, rejected: [] }, refT)).toBe('1 张超过单张大小限制')
    expect(store.getSnapshot().refs.items.length).toBe(0)
  })

  it('通过项入列读取中占位并按既有批处理就绪', async () => {
    const store = await readyStore()
    const result = store.actions.addReferencesForPromptDrop([{ kind: 'file', file: new File([new Uint8Array([1, 2, 3])], 'ok.png', { type: 'image/png' }) }])
    const key = result.keys[0]
    expect(key).not.toBeNull()
    expect(store.getSnapshot().refs.items[0]?.phase).toBe('reading')
    await settle(store)
    expect(store.getSnapshot().refs.items[0]?.phase).toBe('ready')
    expect(store.getSnapshot().refs.items[0]?.key).toBe(key)
  })
})

describe('异步失败修剪：不留错误标签', () => {
  it('解码失败的占位项移除时联动删除引用它的标签段；就绪项标签保留', async () => {
    const failures = new Map([[ 'bad.png', new PreprocessError('undecodable', 'fixture decode failure') ]])
    const store = await readyStore(preparerOf(failures))
    const result = store.actions.addReferencesForPromptDrop([
      { kind: 'file', file: new File([new Uint8Array([1])], 'ok.png', { type: 'image/png' }) },
      { kind: 'file', file: new File([new Uint8Array([2])], 'bad.png', { type: 'image/png' }) },
    ])
    const okKey = result.keys[0]
    const badKey = result.keys[1]
    expect(okKey).not.toBeNull()
    expect(badKey).not.toBeNull()
    // 拖入路径：占位项在册即插标签（emitFromDom 回写段落）。
    store.actions.setPromptSegments([
      { kind: 'text', text: '把 ' },
      { kind: 'refTag', refKey: badKey as string },
      { kind: 'text', text: ' 放进 ' },
      { kind: 'refTag', refKey: okKey as string },
    ])
    await settle(store)
    // 失败项移除 + 标签段联动修剪；就绪项标签保留并重算编号。
    expect(store.getSnapshot().refs.items.map(item => item.key)).toEqual([okKey])
    expect(store.getSnapshot().draft?.promptSegments).toEqual([{ kind: 'text', text: '把 ' }, { kind: 'text', text: ' 放进 ' }, { kind: 'refTag', refKey: okKey }])
    expect(store.getSnapshot().draft?.prompt).toBe(`把  放进 ${labelOf(1)}`)
    const notice = store.getSnapshot().refs.lastResult
    expect(notice?.rejected).toEqual([{ code: 'undecodable', count: 1 }])
  })
})

describe('图库重拖复活：稳定 key 恢复失效标签', () => {
  it('移除后重拖同一作品按作品标识恢复拍平编号', async () => {
    const store = await readyStore()
    await addFiles(store, 1)
    const fileKey = keyAt(store, 0)
    store.actions.addGalleryReferences([ASSET_ID])
    const galleryKey = `gallery:${String(ASSET_ID)}`
    const segments: readonly CreativePromptSegment[] = [
      { kind: 'refTag', refKey: galleryKey },
      { kind: 'text', text: ' 在 ' },
      { kind: 'refTag', refKey: fileKey },
    ]
    store.actions.setPromptSegments(segments)
    expect(store.getSnapshot().draft?.prompt).toBe(`${labelOf(2)} 在 ${labelOf(1)}`)
    // 移除图库参考：标签失效拍空串（既有失效阻断语义）。
    store.actions.removeReference(galleryKey)
    expect(store.getSnapshot().draft?.prompt).toBe(` 在 ${labelOf(1)}`)
    // 重拖同一作品：按稳定 key 新增并复活标签（拍平编号按当前序列重算）。
    const result = store.actions.addReferencesForPromptDrop([{ kind: 'gallery', assetId: ASSET_ID }])
    expect(result.keys).toEqual([galleryKey])
    expect(store.getSnapshot().draft?.prompt).toBe(`${labelOf(2)} 在 ${labelOf(1)}`)
  })
})

describe('拖入文件就绪：拍平投影与提交可用性刷新', () => {
  it('reading→ready 落定后标签拍平为『[图片N]』（prompt 非空、可提交判定恢复）', async () => {
    const store = await readyStore()
    const result = store.actions.addReferencesForPromptDrop([{ kind: 'file', file: new File([new Uint8Array([9, 9])], 'only.png', { type: 'image/png' }) }])
    const key = result.keys[0] as string
    store.actions.setPromptSegments([{ kind: 'refTag', refKey: key }])
    // 读取中：拍平为空串（refsReading 阻断）。
    expect(store.getSnapshot().draft?.prompt).toBe('')
    expect(store.getSnapshot().submitBlockReason).toBe('refsReading')
    await settle(store)
    // 就绪：拍平立即刷新（不重插标签、不重渲染依赖）。
    expect(store.getSnapshot().draft?.prompt).toBe(labelOf(1))
    expect(store.getSnapshot().submitBlockReason).toBeNull()
    expect(store.getSnapshot().draft?.promptSegments).toEqual([{ kind: 'refTag', refKey: key }])
  })
})

describe('OS 文件重拖：按内容摘要复用原项编号', () => {
  it('重拖同一内容（异名）复用原项：不重复添加、标签改绑、无拒绝播报', async () => {
    const store = await readyStore()
    const originalFile = new File([new Uint8Array([1, 1])], 'ref-1.png', { type: 'image/png' })
    store.actions.addReferenceFiles([originalFile])
    await settle(store)
    const originalKey = keyAt(store, 0)
    const segments: readonly CreativePromptSegment[] = [{ kind: 'refTag', refKey: originalKey }]
    store.actions.setPromptSegments(segments)
    // 同内容异名（复用按摘要匹配，与文件名无关）。
    const result = store.actions.addReferencesForPromptDrop([
      { kind: 'file', file: new File([new Uint8Array([1, 1])], 'renamed-copy.png', { type: 'image/png' }) },
    ])
    const placeholderKey = result.keys[0]
    expect(placeholderKey).not.toBeNull()
    await settle(store)
    // 占位折叠到原项：列表不增长；标签改绑原项 key；拍平恢复编号。
    expect(store.getSnapshot().refs.items.map(item => item.key)).toEqual([originalKey])
    expect(store.getSnapshot().draft?.promptSegments).toEqual([{ kind: 'refTag', refKey: originalKey }])
    expect(store.getSnapshot().draft?.prompt).toBe(labelOf(1))
    expect(store.getSnapshot().refs.lastResult?.rejected ?? []).toEqual([])
  })

  it('满 10 重拖同一内容仍复用（不超限、不空手而回）', async () => {
    const store = await readyStore()
    await addFiles(store, 10)
    const firstKey = keyAt(store, 0)
    store.actions.setPromptSegments([{ kind: 'refTag', refKey: firstKey }])
    const result = store.actions.addReferencesForPromptDrop([
      { kind: 'file', file: new File([new Uint8Array([1, 1])], 'dup-of-first.png', { type: 'image/png' }) },
    ])
    expect(result.keys[0]).not.toBeNull()
    await settle(store)
    expect(store.getSnapshot().refs.items.length).toBe(10)
    expect(store.getSnapshot().draft?.promptSegments).toEqual([{ kind: 'refTag', refKey: firstKey }])
    expect(store.getSnapshot().refs.lastResult?.rejected ?? []).toEqual([])
    expect(store.getSnapshot().submitBlockReason).toBeNull()
  })

  it('批内两个相同文件：第二个折叠复用第一个的 key', async () => {
    const store = await readyStore()
    const result = store.actions.addReferencesForPromptDrop([
      { kind: 'file', file: new File([new Uint8Array([7, 7])], 'first.png', { type: 'image/png' }) },
      { kind: 'file', file: new File([new Uint8Array([7, 7])], 'second.png', { type: 'image/png' }) },
    ])
    expect(result.keys.filter(key => key !== null).length).toBe(2)
    store.actions.setPromptSegments(result.keys.map(key => ({ kind: 'refTag', refKey: key as string })))
    await settle(store)
    expect(store.getSnapshot().refs.items.length).toBe(1)
    const survivingKey = store.getSnapshot().refs.items[0]?.key
    expect(store.getSnapshot().draft?.promptSegments).toEqual([
      { kind: 'refTag', refKey: survivingKey },
      { kind: 'refTag', refKey: survivingKey },
    ])
    expect(store.getSnapshot().refs.lastResult?.rejected ?? []).toEqual([])
  })

  it('同名异内容不复用（按内容而非文件名匹配）', async () => {
    const store = await readyStore()
    await addFiles(store, 1)
    store.actions.addReferencesForPromptDrop([
      { kind: 'file', file: new File([new Uint8Array([8, 8, 8])], 'ref-1.png', { type: 'image/png' }) },
    ])
    await settle(store)
    expect(store.getSnapshot().refs.items.length).toBe(2)
    expect(store.getSnapshot().refs.lastResult?.rejected ?? []).toEqual([])
  })

  it('满 10 拖新内容：延迟裁决为超限——占位与标签移除并播报', async () => {
    const store = await readyStore()
    await addFiles(store, 10)
    const result = store.actions.addReferencesForPromptDrop([
      { kind: 'file', file: new File([new Uint8Array([6, 6, 6, 6])], 'brand-new.png', { type: 'image/png' }) },
    ])
    const placeholderKey = result.keys[0]
    expect(placeholderKey).not.toBeNull()
    store.actions.setPromptSegments([{ kind: 'text', text: '前 ' }, { kind: 'refTag', refKey: placeholderKey as string }])
    await settle(store)
    // 最终容量裁决：占位移除、标签段联动修剪、over_limit 播报。
    expect(store.getSnapshot().refs.items.length).toBe(10)
    expect(store.getSnapshot().draft?.promptSegments).toEqual([{ kind: 'text', text: '前 ' }])
    expect(store.getSnapshot().draft?.prompt).toBe('前 ')
    expect(store.getSnapshot().refs.lastResult?.rejected).toEqual([{ code: 'over_limit', count: 1 }])
  })
})
