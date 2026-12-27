/**
 * 提示词 @ 引用与提交一致性回归（vitest，jsdom；1221 实施单）：真实
 * {@linkcode CreativeWorkbenchStore}（拦截 fetch 的 bootstrap / create /
 * run / file 动作），覆盖——
 *
 * - 段落拍平：标签按当前参考列表转为『[图片N]』；重排位移自动重算；失效
 *   （移除 / 清空 / 图库删除）拍空串并新增 `stalePromptRefs` 阻断。
 * - 绑定稳定性：`setPrompt` 纯文本整置清空标签（历史回填不错绑）；模型切
 *   换保留；resetDraft 清空。
 * - 提交一致性：直调提交在失效时零网络请求；通过时快照 prompt 与有序
 *   `references` 数组严格一致（标签文本 = 发送序号；未引用图照原顺序全部
 *   发送；重复引用同一张只发一次）。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CreativeWorkbenchStore, type CreativePromptSegment } from '../../src/client/creative-store.ts'
import { PreprocessError, type PreparedImage, type PreprocessLimits } from '../../src/client/image-preprocess.ts'
import type { ReferenceImagePreparer } from '../../src/client/references.ts'
import { isCreativeAssetId, type CreativeAssetId } from '../../src/client/schema.ts'
import type { AccessEmployee } from '@yootun/dsh-workbench-access'
import { refEn, refZh } from '../../src/client/reference-locales.ts'

// ---------------------------------------------------------------------------

/** 标签拍平文本（与生产拍平文案同源：词典键 `ref.promptTagLabel`，『[图片N]』）。 */
function labelOf(index: number): string {
  return refZh['ref.promptTagLabel'].replace('{index}', String(index))
}

/** 经品牌守卫产出合法 fixture 作品 ID。 */
function assetIdFixture(candidate: string): CreativeAssetId {
  if (!isCreativeAssetId(candidate)) throw new Error('fixture asset id must pass the brand guard')
  return candidate
}

const ASSET_ID = assetIdFixture(`cwa-0f1e2d3c-4b5a-4678-9abc-def012345678`)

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
  if (action === '') {
    // 文件路由（图库缩略图）：按 variant 回字节。
    return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'content-type': 'image/png' } })
  }
  const request: RecordedRequest = { action, body: raw }
  requests.push(request)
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
// wire fixture（与 creative-first-screen 同形状）。
// ---------------------------------------------------------------------------

const RUN_ID = 'cwr-0f1e2d3c-4b5a-4678-9abc-def012345678'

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
      '3:4': { '1K': { width: 864, height: 1152 }, '1.5K': { width: 1344, height: 1792 }, '2K': { width: 1776, height: 2368 } },
      '16:9': { '1K': { width: 1344, height: 756 }, '1.5K': { width: 2048, height: 1152 }, '2K': { width: 2688, height: 1512 } },
      '9:16': { '1K': { width: 756, height: 1344 }, '1.5K': { width: 1152, height: 2048 }, '2K': { width: 1512, height: 2688 } },
    },
  },
  limits: LIMITS_WIRE,
  recent: [],
  revision: 1,
}

const RUN_SETTLED_WIRE = {
  runId: RUN_ID,
  kind: 'image',
  createdAt: '2026-12-21T08:32:00Z',
  updatedAt: '2026-12-21T08:33:00Z',
  phase: 'settled',
  requestedCount: 1,
  prompt: '历史提示词',
  settings: {
    channel: 'ark',
    model: MODEL_WIRE.modelId,
    ratio: null,
    resolution: '1K',
    outputFormat: 'png',
    background: 'auto',
    optimizeMode: 'standard',
  },
  referenceCount: 0,
  remoteId: null,
  slots: [{ index: 1, remote: 'succeeded', save: 'saved', assetId: ASSET_ID, errorCode: null }],
  revision: 3,
}

const ALICE: AccessEmployee = { employeeId: 'emp-1', account: 'E-emp-1', displayName: '甲' }

/** 可手动推进的员工读面替身。 */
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

/** 受控预处理替身（jsdom 无解码器）：小图原样透传。 */
async function preparedOf(file: File, _limits: PreprocessLimits): Promise<PreparedImage> {
  return { blob: file, processed: false, width: 8, height: 8, hasAlpha: false, sourceDigest: '0'.repeat(64) }
}

/** 就绪 store：bootstrap 就绪；create / run 应答受理落定 run；可注入预处理。 */
async function readyStore(prepare: ReferenceImagePreparer = preparedOf): Promise<CreativeWorkbenchStore> {
  const seat = new EmployeeSeat()
  const store = new CreativeWorkbenchStore({
    employee: seat,
    pollIntervalMs: 3_600_000,
    prepareImage: prepare,
  })
  liveStores.push(store)
  respond = request => {
    if (request.action === 'bootstrap') return okEnvelope(BOOTSTRAP_WIRE)
    if (request.action === 'create') return okEnvelope({ run: RUN_SETTLED_WIRE, replayed: false })
    if (request.action === 'run') return okEnvelope({ run: RUN_SETTLED_WIRE })
    if (request.action === 'recent') return okEnvelope({ page: { rows: [], nextCursor: null } })
    throw new Error(`unexpected action: ${request.action}`)
  }
  seat.set(ALICE)
  await vi.waitFor(() => {
    if (store.getSnapshot().bootstrap.kind !== 'ready') throw new Error('bootstrap not ready')
  })
  return store
}

/** 追加 N 个本机参考文件（经真实 addReferenceFiles 管线，预处理替身直通）。 */
async function addFiles(store: CreativeWorkbenchStore, count: number): Promise<void> {
  const files = Array.from({ length: count }, (_, index) => new File([new Uint8Array([1, index + 1])], `ref-${String(index + 1)}.png`, { type: 'image/png' }))
  store.actions.addReferenceFiles(files)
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

/** 按 key 找参考项（缺失即失败）。 */
function itemOf(store: CreativeWorkbenchStore, key: string): ReferenceItemShape {
  const item = store.getSnapshot().refs.items.find(entry => entry.key === key)
  if (item === undefined) throw new Error(`reference item ${key} missing`)
  return item
}

interface ReferenceItemShape {
  readonly key: string
  readonly kind: 'file' | 'gallery'
  readonly phase: 'reading' | 'ready' | 'failed'
}

// ---------------------------------------------------------------------------

describe('提示词参考标签：拍平与重排', () => {
  it('标签按当前列表序拍平为『[图片N]』；重排后自动重算；promptSegments 原样保留', async () => {
    const store = await readyStore()
    await addFiles(store, 2)
    const first = keyAt(store, 0)
    const second = keyAt(store, 1)
    const segments: readonly CreativePromptSegment[] = [
      { kind: 'text', text: '把 ' },
      { kind: 'refTag', refKey: second },
      { kind: 'text', text: ' 放进 ' },
      { kind: 'refTag', refKey: first },
    ]
    store.actions.setPromptSegments(segments)
    expect(store.getSnapshot().draft?.prompt).toBe(`把 ${labelOf(2)} 放进 ${labelOf(1)}`)
    expect(store.getSnapshot().draft?.promptSegments).toBe(segments)

    // 重排：第二张前移到第 1 位 → 拍平编号位移重算，段落结构不变。
    store.actions.moveReference(second, -1)
    expect(store.getSnapshot().draft?.prompt).toBe(`把 ${labelOf(1)} 放进 ${labelOf(2)}`)
    expect(store.getSnapshot().draft?.promptSegments).toBe(segments)
  })

  it('移除未引用项后编号位移重算；移除所引项后失效拍空串并阻断直调提交', async () => {
    const store = await readyStore()
    await addFiles(store, 3)
    const first = keyAt(store, 0)
    const third = keyAt(store, 2)
    store.actions.setPromptSegments([
      { kind: 'text', text: '车放进 ' },
      { kind: 'refTag', refKey: third },
    ])
    expect(store.getSnapshot().draft?.prompt).toBe(`车放进 ${labelOf(3)}`)
    expect(store.getSnapshot().submitBlockReason).toBeNull()

    // 删除无关的第 1 张：被引项从第 3 位位移到第 2 位。
    store.actions.removeReference(first)
    expect(store.getSnapshot().draft?.prompt).toBe(`车放进 ${labelOf(2)}`)
    expect(store.getSnapshot().submitBlockReason).toBeNull()

    // 删除所引项：标签失效（拍空串，文本段保留）+ 提交阻断。
    store.actions.removeReference(third)
    expect(store.getSnapshot().draft?.prompt).toBe('车放进 ')
    expect(store.getSnapshot().submitBlockReason).toBe('stalePromptRefs')
    // 直调提交零网络请求（守卫兜底；按钮与快捷键走同一状态源）。
    const createCount = requests.filter(request => request.action === 'create').length
    store.actions.submit()
    expect(requests.filter(request => request.action === 'create')).toHaveLength(createCount)
  })

  it('清空参考与图库作品删除都使标签失效；删除失效标签后恢复可提交', async () => {
    const store = await readyStore()
    await addFiles(store, 1)
    store.actions.setPromptSegments([{ kind: 'refTag', refKey: keyAt(store, 0) }])
    expect(store.getSnapshot().submitBlockReason).toBeNull()

    // 图库引用并入草稿（缩略图经文件路由按需读取）。
    store.actions.addGalleryReferences([ASSET_ID])
    await vi.waitFor(() => {
      const gallery = store.getSnapshot().refs.items.find(entry => entry.kind === 'gallery')
      if (gallery?.thumbState !== 'loaded') throw new Error('thumb not loaded')
    })
    // 图库删除联动：项转 failed → refsFailed 优先于 stalePromptRefs。
    store.actions.markGalleryReferenceDeleted(ASSET_ID)
    expect(store.getSnapshot().submitBlockReason).toBe('refsFailed')

    // 移除失败项后：文件标签所引项仍就绪 → 阻断解除（标签仍有效）。
    const galleryKey = itemOf(store, store.getSnapshot().refs.items.find(entry => entry.kind === 'gallery')?.key ?? '').key
    store.actions.removeReference(galleryKey)
    expect(store.getSnapshot().submitBlockReason).toBeNull()

    // 清空参考：文件标签所引项消失 → 拍空串 + stalePromptRefs（不悄悄改指）。
    store.actions.resetReferences()
    expect(store.getSnapshot().draft?.prompt).toBe('')
    expect(store.getSnapshot().submitBlockReason).toBe('stalePromptRefs')

    // 删除失效标签（段落整置为纯文本）→ 恢复可提交。
    store.actions.setPromptSegments([{ kind: 'text', text: '重新描述' }])
    expect(store.getSnapshot().submitBlockReason).toBeNull()
  })

  it('setPrompt 纯文本整置清空标签（历史回填不错绑）；resetDraft 清空；模型切换保留标签', async () => {
    const store = await readyStore()
    await addFiles(store, 2)
    store.actions.setPromptSegments([{ kind: 'text', text: 'x ' }, { kind: 'refTag', refKey: keyAt(store, 0) }])
    expect(store.getSnapshot().submitBlockReason).toBeNull()

    // 历史回填：纯文本落为单文本段，标签清空、不错绑。
    store.actions.setPrompt('回填的历史提示词')
    expect(store.getSnapshot().draft?.prompt).toBe('回填的历史提示词')
    expect(store.getSnapshot().draft?.promptSegments).toEqual([{ kind: 'text', text: '回填的历史提示词' }])
    expect(store.getSnapshot().submitBlockReason).toBeNull()

    // 模型切换保留段落标签。
    const second = keyAt(store, 1)
    store.actions.setPromptSegments([{ kind: 'refTag', refKey: second }])
    store.actions.setModel(MODEL_WIRE.modelId)
    expect(store.getSnapshot().draft?.promptSegments).toEqual([{ kind: 'refTag', refKey: second }])

    // 新建创作清空。
    store.actions.resetDraft()
    expect(store.getSnapshot().draft?.prompt).toBe('')
    expect(store.getSnapshot().draft?.promptSegments).toEqual([])
  })
})

describe('提示词参考标签：异步失败与提交冻结', () => {
  it('同批读取中乱序：先行就绪项被引用后，慢项失败移除统一重算编号', async () => {
    const releaseSlowRef: { current: (() => void) | null } = { current: null }
    const slowGate = new Promise<void>(resolve => { releaseSlowRef.current = resolve })
    const releaseSlow = (): void => { releaseSlowRef.current?.() }
    const prepare: ReferenceImagePreparer = async (file: File, limits: PreprocessLimits): Promise<PreparedImage> => {
      if (file.name === 'bad.png') {
        await slowGate
        throw new PreprocessError('undecodable', 'gated slow rejection')
      }
      return preparedOf(file, limits)
    }
    const store = await readyStore(prepare)
    const bad = new File([new Uint8Array([1])], 'bad.png', { type: 'image/png' })
    const good = new File([new Uint8Array([2])], 'good.png', { type: 'image/png' })
    store.actions.addReferenceFiles([bad, good])
    await vi.waitFor(() => {
      if (store.getSnapshot().refs.items.find(item => item.name === 'good.png')?.phase !== 'ready') throw new Error('good not ready')
    })
    const goodKey = keyAt(store, 1)
    store.actions.setPromptSegments([{ kind: 'refTag', refKey: goodKey }])
    expect(store.getSnapshot().draft?.prompt).toBe(labelOf(2))
    // 慢项落定失败：从列表移除，被引项编号 2→1 统一重算。
    releaseSlow()
    await vi.waitFor(() => {
      if (store.getSnapshot().refs.items.length !== 1) throw new Error('bad not rejected yet')
    })
    expect(store.getSnapshot().draft?.prompt).toBe(labelOf(1))
    expect(store.getSnapshot().submitBlockReason).toBeNull()
  })

  it('编码间隙重排不改变本批：按提交时刻冻结的顺序发送、编号不漂移', async () => {
    const originalRead = FileReader.prototype.readAsDataURL
    const resumeRef: { current: (() => void) | null } = { current: null }
    const gate = new Promise<void>(resolve => { resumeRef.current = resolve })
    const resume = (): void => { resumeRef.current?.() }
    FileReader.prototype.readAsDataURL = function read(this: FileReader, blob: Blob): void {
      const original = originalRead
      void gate.then(() => { original.call(this, blob) })
    }
    try {
      const store = await readyStore()
      await addFiles(store, 3)
      const third = keyAt(store, 2)
      store.actions.setPromptSegments([{ kind: 'text', text: '只提到 ' }, { kind: 'refTag', refKey: third }])
      expect(store.getSnapshot().draft?.prompt).toBe(`只提到 ${labelOf(3)}`)
      store.actions.submit()
      // 编码暂停期间重排第 3 张前移：冻结的提示词与发送顺序不受影响。
      store.actions.moveReference(third, -1)
      resume()
      await vi.waitFor(() => {
        if (store.getSnapshot().submit.kind !== 'run') throw new Error(`submit kind ${store.getSnapshot().submit.kind}`)
      })
      const create = requests.find(request => request.action === 'create')
      expect(create?.body['prompt']).toBe(`只提到 ${labelOf(3)}`)
      const references = create?.body['references'] as unknown[]
      expect(references).toHaveLength(3)
    } finally {
      FileReader.prototype.readAsDataURL = originalRead
    }
  })

  it('冻结项在编码期间被移除：意图未发出，状态回到空闲（零网络请求）', async () => {
    const originalRead = FileReader.prototype.readAsDataURL
    const resumeRef: { current: (() => void) | null } = { current: null }
    const gate = new Promise<void>(resolve => { resumeRef.current = resolve })
    const resume = (): void => { resumeRef.current?.() }
    FileReader.prototype.readAsDataURL = function read(this: FileReader, blob: Blob): void {
      const original = originalRead
      void gate.then(() => { original.call(this, blob) })
    }
    try {
      const store = await readyStore()
      await addFiles(store, 2)
      store.actions.setPromptSegments([{ kind: 'refTag', refKey: keyAt(store, 0) }])
      store.actions.submit()
      expect(store.getSnapshot().submit.kind).toBe('pending')
      // 编码暂停期间删除被引项：已冻结编号指向不存在的参考 → 取消提交。
      store.actions.removeReference(keyAt(store, 0))
      resume()
      await vi.waitFor(() => {
        if (store.getSnapshot().submit.kind !== 'idle') throw new Error(`submit kind ${store.getSnapshot().submit.kind}`)
      })
      expect(requests.filter(request => request.action === 'create')).toHaveLength(0)
    } finally {
      FileReader.prototype.readAsDataURL = originalRead
    }
  })
})

describe('提示词参考标签：图库重选与提交重校验', () => {
  it('移除后重选同一图库作品：标签按当前序复活重算，显示与发送一致', async () => {
    const store = await readyStore()
    await addFiles(store, 2)
    const galleryKey = `gallery:${ASSET_ID}`
    store.actions.addGalleryReferences([ASSET_ID])
    await vi.waitFor(() => {
      if (store.getSnapshot().refs.items.find(item => item.kind === 'gallery')?.thumbState !== 'loaded') throw new Error('thumb not loaded')
    })
    store.actions.setPromptSegments([{ kind: 'text', text: '主体' }, { kind: 'refTag', refKey: galleryKey }])
    expect(store.getSnapshot().draft?.prompt).toBe(`主体${labelOf(3)}`)

    // 移除被引图库项：标签失效（拍空串）+ 阻断。
    store.actions.removeReference(galleryKey)
    expect(store.getSnapshot().draft?.prompt).toBe('主体')
    expect(store.getSnapshot().submitBlockReason).toBe('stalePromptRefs')

    // 重选同一作品：稳定 key（gallery:assetId）复活标签，按当前序（第 3 位）
    // 立即重算拍平，阻断解除——显示与发送同源。
    store.actions.addGalleryReferences([ASSET_ID])
    await vi.waitFor(() => {
      if (store.getSnapshot().refs.items.find(item => item.kind === 'gallery')?.thumbState !== 'loaded') throw new Error('re-added thumb not loaded')
    })
    expect(store.getSnapshot().submitBlockReason).toBeNull()
    expect(store.getSnapshot().draft?.prompt).toBe(`主体${labelOf(3)}`)

    // 提交瞬间重新拍平：create 的 prompt 与有序 references 一致。
    store.actions.submit()
    await vi.waitFor(() => {
      if (store.getSnapshot().submit.kind !== 'run') throw new Error(`submit kind ${store.getSnapshot().submit.kind}`)
    })
    const create = requests.find(request => request.action === 'create')
    expect(create?.body['prompt']).toBe(`主体${labelOf(3)}`)
    const references = create?.body['references'] as readonly { kind: string }[]
    expect(references).toHaveLength(3)
    expect(references[2]?.kind).toBe('gallery')
  })

  it('重选不同图库作品：旧标签继续失效阻断，不悄悄改指', async () => {
    const store = await readyStore()
    await addFiles(store, 1)
    const firstGalleryKey = `gallery:${ASSET_ID}`
    store.actions.addGalleryReferences([ASSET_ID])
    await vi.waitFor(() => {
      if (store.getSnapshot().refs.items.find(item => item.kind === 'gallery')?.thumbState !== 'loaded') throw new Error('thumb not loaded')
    })
    store.actions.setPromptSegments([{ kind: 'refTag', refKey: firstGalleryKey }])
    expect(store.getSnapshot().submitBlockReason).toBeNull()
    store.actions.removeReference(firstGalleryKey)
    expect(store.getSnapshot().submitBlockReason).toBe('stalePromptRefs')

    // 选回不同作品：新标签是新 key，旧失效标签不复活。
    const otherId = assetIdFixture('cwa-9f8e7d6c-5b4a-4678-9abc-def012345678')
    store.actions.addGalleryReferences([otherId])
    await vi.waitFor(() => {
      if (store.getSnapshot().refs.items.length !== 2) throw new Error('other gallery not added')
    })
    expect(store.getSnapshot().submitBlockReason).toBe('stalePromptRefs')
    expect(store.getSnapshot().draft?.prompt).toBe('')
  })
})

describe('提示词参考标签：提交一致性', () => {
  it('通过守卫的提交：快照 prompt 与有序 references 一致；未引用图照发；重复引用不多发', async () => {
    const store = await readyStore()
    await addFiles(store, 3)
    // 引用第 1 张两次 + 第 3 张一次；第 2 张不被引用。
    const one = keyAt(store, 0)
    const three = keyAt(store, 2)
    store.actions.setPromptSegments([
      { kind: 'refTag', refKey: one },
      { kind: 'text', text: '的车放进' },
      { kind: 'refTag', refKey: three },
      { kind: 'text', text: '，参照' },
      { kind: 'refTag', refKey: one },
    ])
    expect(store.getSnapshot().draft?.prompt).toBe(`${labelOf(1)}的车放进${labelOf(3)}，参照${labelOf(1)}`)

    store.actions.submit()
    await vi.waitFor(() => {
      const kind = store.getSnapshot().submit.kind
      if (kind !== 'run') throw new Error(`submit not settled: ${kind}`)
    })
    const create = requests.find(request => request.action === 'create')
    expect(create).toBeDefined()
    // 快照 prompt = 拍平文本（标签文本与发送序号一致）。
    expect(create?.body['prompt']).toBe(`${labelOf(1)}的车放进${labelOf(3)}，参照${labelOf(1)}`)
    // 三张参考照草稿顺序全部发送；重复引用 file-1 不多发。
    const references = create?.body['references'] as unknown[]
    expect(references).toHaveLength(3)
  })
})

describe('提示词参考标签：拍平分隔', () => {
  it('连续标签与紧随文字：拍平文本带方括号，不与相邻内容黏连', async () => {
    const store = await readyStore()
    await addFiles(store, 5)
    const keys = store.getSnapshot().refs.items.map(item => item.key)
    store.actions.setPromptSegments([
      { kind: 'text', text: '帮我把' },
      ...keys.map(refKey => ({ kind: 'refTag' as const, refKey })),
      { kind: 'text', text: '5张图片融合下，出一个汽车广告宣传图' },
    ])
    // 标签之间、标签与紧随的「5张」之间均由方括号分隔，不依赖用户输入空格。
    const expected = '帮我把[图片1][图片2][图片3][图片4][图片5]5张图片融合下，出一个汽车广告宣传图'
    expect(store.getSnapshot().draft?.prompt).toBe(expected)
    expect(store.getSnapshot().submitBlockReason).toBeNull()

    // 发送面：create 的 prompt 与快照拍平文本一致，参考按草稿顺序全量发送。
    store.actions.submit()
    await vi.waitFor(() => {
      const kind = store.getSnapshot().submit.kind
      if (kind !== 'run') throw new Error(`submit not settled: ${kind}`)
    })
    const create = requests.find(request => request.action === 'create')
    expect(create?.body['prompt']).toBe(expected)
    expect(create?.body['references']).toHaveLength(5)
  })

  it('两位数编号：第 10 张标签拍平为『[图片10]』；删除前面项后位移重算且不与文字黏连', async () => {
    const store = await readyStore()
    await addFiles(store, 10)
    // 引用第 10 张与第 1 张：两位数编号进入拍平文本。
    const first = keyAt(store, 0)
    const tenth = keyAt(store, 9)
    store.actions.setPromptSegments([
      { kind: 'refTag', refKey: tenth },
      { kind: 'text', text: '和' },
      { kind: 'refTag', refKey: first },
      { kind: 'text', text: '10张图片融合' },
    ])
    const expected = `${labelOf(10)}和${labelOf(1)}10张图片融合`
    expect(store.getSnapshot().draft?.prompt).toBe(expected)
    expect(store.getSnapshot().submitBlockReason).toBeNull()

    // 提交面：拍平文本与有序 references（10 张）一致。
    store.actions.submit()
    await vi.waitFor(() => {
      if (store.getSnapshot().submit.kind !== 'run') throw new Error(`submit not settled: ${store.getSnapshot().submit.kind}`)
    })
    const create = requests.find(request => request.action === 'create')
    expect(create?.body['prompt']).toBe(expected)
    expect(create?.body['references']).toHaveLength(10)

    // 删除第 1 张：第 10 张位移到第 9 位，两位数标签随之重算（不残留旧编号）。
    store.actions.removeReference(first)
    expect(store.getSnapshot().draft?.prompt).toBe(`${labelOf(9)}和10张图片融合`)
  })

  it('词典：拍平键带方括号，编辑器内标签的显示键不带方括号', () => {
    expect(refZh['ref.promptTagLabel'].replace('{index}', '2')).toBe('[图片2]')
    expect(refEn['ref.promptTagLabel'].replace('{index}', '2')).toBe('[Image 2]')
    expect(refZh['ref.tagLabel'].replace('{index}', '2')).toBe('图片2')
    expect(refEn['ref.tagLabel'].replace('{index}', '2')).toBe('Image 2')
  })
})
