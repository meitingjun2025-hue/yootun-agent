/**
 * 创作台参考草稿状态 hook（实施单 §3.7 流程层、§1.4 输入处理）：本地选择、
 * 拖入、粘贴与图库引用进入同一有序草稿；异步读取按用户顺序落地，乱序完成
 * 不改变顺序。职责分界——
 *
 * - 顺序：`addFiles` 按调用顺序插入 `reading` 占位项，解码完成只填充投影，
 *   从不重排；图库引用登记即就绪（提交只送 `assetId`），缩略图异步补预览。
 * - 预算与去重（客户端可见反馈，Host 在登记前最终裁决）：同步预检 MIME、
 *   空文件与单张字节；内容摘要按批裁决重复；解码后校验像素上限。拒绝与失
 *   败都保留已有项、逐原因聚合进一次播报结果，不静默截断。
 * - 提交：存在 `reading` 或图库删除失败项时 `submitBlocked`；`toReferenceArgs`
 *   此刻才把本机文件编码 dataUri（不提前上传），未就绪拒绝组装。
 * - 生命周期：换员工（代次轴）与卸载清空草稿、回收全部对象 URL、按代次序号
 *   抑制迟到回调；移除与重置同样回收单项资源。无持久化，不写浏览器存储。
 *
 * 批处理编排是模块级纯函数（`runFileBatch` / `loadGalleryThumb`），以操作面
 * （refs + 受控 setState + 注入解码器）驱动；hook 主体只接线生命周期与动作，
 * 全部回调引用稳定。
 * @module
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { fetchCreativeFile } from './api.ts'
import { PreprocessError, prepareReferenceImage, type PreparedImage } from './image-preprocess.ts'
import {
  classifyFileOf,
  digestHexOf,
  galleryAssetIdsOf,
  mapBounded,
  preprocessLimitsOf,
  referenceArgsOf,
  rejectCodeOfPreprocess,
  type ReferenceAddResult,
  type ReferenceImagePreparer,
  type ReferenceItem,
  type ReferenceSource,
  type ReferenceThumbState,
} from './references.ts'
import type { CreativeAssetId, CreativeBootstrapLimits, CreativeReferenceArg } from './schema.ts'

/** 批处理在途并发（1221 实施单）：大图解码像素约 96 MiB/张，两在途即可控。 */
export const PREPROCESS_CONCURRENCY = 2

/** hook 消费的员工读面结构（与 WorkbenchPage 的 EmployeeObservable 同构）。 */
export interface ReferenceEmployee {
  /** 员工读面变化通知；返回退订函数。 */
  subscribe(listener: () => void): () => void
  /** 当前员工投影；未解析为 `null`。 */
  getSnapshot(): { readonly employeeId: string } | null
}

/** hook 注入面：预算、可注入预处理（测试替身）与员工读面。 */
export interface UseReferencesOptions {
  readonly limits: CreativeBootstrapLimits
  /** 安全预处理；缺省 `prepareReferenceImage`（浏览器实现，1221 实施单）。 */
  readonly prepareImage?: ReferenceImagePreparer | undefined
  /** 员工读面；换人时清空草稿并回收资源（与 use-creative 同一代次轴）。 */
  readonly employee?: ReferenceEmployee | null | undefined
}

/** 参考草稿的派生状态（组件与表单的受控输入）。 */
export interface ReferenceDraftState {
  readonly items: readonly ReferenceItem[]
  /** 解析中（`reading`）项数；大于 0 时禁止提交。 */
  readonly pendingCount: number
  /** 图库删除失败项数；大于 0 时禁止提交（§1.5）。 */
  readonly blockedCount: number
  /** `pendingCount > 0 || blockedCount > 0`。 */
  readonly submitBlocked: boolean
  /** 阻断原因（`reading` 优先）；未阻断为 `null`。 */
  readonly blockReason: 'reading' | 'failed' | null
  /** 最近一次批量添加结果（播报区只读一次；无记录为 `null`）。 */
  readonly lastResult: ReferenceAddResult | null
}

/** hook 消费面：状态 + 动作（组件保持纯展示）。 */
export interface ReferenceController {
  readonly state: ReferenceDraftState
  readonly actions: {
    /** 追加本机图片文件（选择、拖入、粘贴共用入口），按调用顺序入列。 */
    addFiles(files: readonly File[]): void
    /** 追加图库作品引用（图库选择回调接线），按调用顺序入列。 */
    addGalleryRefs(assetIds: readonly CreativeAssetId[]): void
    /** 移除一项（解析中移除即取消：迟到结果不再落地）。 */
    removeItem(key: string): void
    /** 前移（`-1`）或后移（`1`）一项；越界方向无效。 */
    moveItem(key: string, direction: -1 | 1): void
    /** 图库删除联动：被引用作品的项转失败并阻止提交（§1.5）。 */
    markGalleryAssetDeleted(assetId: CreativeAssetId): void
    /** 清空草稿并回收全部资源（新建创作 / 重置）。 */
    reset(): void
    /**
     * 组装 create 发送输入的有序 `references`；此刻才编码本机文件 dataUri。
     * @throws {ReferenceAssemblyError} 存在未就绪项时（不隐式丢参考）。
     */
    toReferenceArgs(): Promise<readonly CreativeReferenceArg[]>
  }
}

// ---------------------------------------------------------------------------
// 操作面：批处理纯函数消费的 refs 与受控更新（hook 构造一次，引用稳定）。
// ---------------------------------------------------------------------------

interface ReferenceOps {
  readonly limits: CreativeBootstrapLimits
  readonly prepare: ReferenceImagePreparer
  /** 代次序号：换人 / 卸载递增，在途回调落地前核对。 */
  readonly seqRef: { current: number }
  readonly itemsRef: { current: readonly ReferenceItem[] }
  readonly sourcesRef: { current: Map<string, ReferenceSource> }
  readonly digestsRef: { current: Map<string, string> }
  readonly urlsRef: { current: Set<string> }
  readonly setItems: (update: (current: readonly ReferenceItem[]) => readonly ReferenceItem[]) => void
  readonly setLastResult: (result: ReferenceAddResult) => void
}

/** 内部批处理的单条目（稳定键 + 内存来源）。 */
interface BatchEntry {
  readonly key: string
  readonly source: ReferenceSource
}

/** 一批的拒绝计数（按首次出现顺序输出为稳定拒绝组）。 */
type RejectionCounts = Map<ReferenceAddResult['rejected'][number]['code'], number>

/** 空的 `reading` 文件占位项。 */
function readingFileItemOf(entry: BatchEntry): ReferenceItem {
  if (entry.source.kind !== 'file') throw new Error('reading item requires a file source')
  return {
    key: entry.key,
    kind: 'file',
    phase: 'reading',
    name: entry.source.file.name,
    assetId: null,
    previewUrl: null,
    thumbState: 'none',
    width: null,
    height: null,
    hasAlpha: null,
    bytes: entry.source.file.size,
    errorCode: null,
  }
}

/** 登记即就绪的图库引用项（缩略图状态独立加载）。 */
function readyGalleryItemOf(entry: BatchEntry): ReferenceItem {
  if (entry.source.kind !== 'gallery') throw new Error('gallery item requires a gallery source')
  return {
    key: entry.key,
    kind: 'gallery',
    phase: 'ready',
    name: '',
    assetId: entry.source.assetId,
    previewUrl: null,
    thumbState: 'loading',
    width: null,
    height: null,
    hasAlpha: null,
    bytes: null,
    errorCode: null,
  }
}

/** 把占位项从列表移除并聚合拒绝原因（不创建任何 URL）。 */
function rejectEntry(entry: BatchEntry, code: ReferenceAddResult['rejected'][number]['code'], counts: RejectionCounts, ops: ReferenceOps): void {
  ops.sourcesRef.current.delete(entry.key)
  ops.digestsRef.current.delete(entry.key)
  ops.setItems(current => current.filter(item => item.key !== entry.key))
  counts.set(code, (counts.get(code) ?? 0) + 1)
}

/** 在册对象 URL 创建（登记回收集合）。 */
function createPreviewUrl(blob: Blob, ops: ReferenceOps): string {
  const url = URL.createObjectURL(blob)
  ops.urlsRef.current.add(url)
  return url
}

/** 在册对象 URL 回收（未登记的 URL 不动）。 */
function revokePreviewUrl(url: string, ops: ReferenceOps): void {
  if (ops.urlsRef.current.delete(url)) URL.revokeObjectURL(url)
}

/** 释放单项资源（预览 URL、内存来源与摘要）。 */
function releaseItem(item: ReferenceItem, ops: ReferenceOps): void {
  if (item.previewUrl !== null) revokePreviewUrl(item.previewUrl, ops)
  ops.sourcesRef.current.delete(item.key)
  ops.digestsRef.current.delete(item.key)
}

/** 一个本机文件的内容摘要；读取失败按解码失败拒绝（返回 `null`）。 */
async function digestOfFile(source: ReferenceSource): Promise<string | null> {
  if (source.kind !== 'file') return null
  try {
    return await digestHexOf(new Uint8Array(await source.file.arrayBuffer()))
  } catch {
    return null
  }
}

/**
 * 一批本机文件的完整处理（1221 实施单）：顺序读摘要（内存平稳）→ 按插入顺
 * 序裁决重复 → 有界并发做安全预处理（超原文件上限拒绝、坏图/多帧/像素炸弹
 * 拦截、按需等比缩小压缩到提交目标）→ 全部落定后一次性记录播报结果。用户顺
 * 序由插入顺序冻结，预处理完成顺序不影响列表顺序。
 */
async function runFileBatch(entries: readonly BatchEntry[], seq: number, precheckRejected: RejectionCounts, ops: ReferenceOps): Promise<void> {
  const digests: (string | null)[] = []
  for (const entry of entries) {
    digests.push(await digestOfFile(entry.source))
  }
  if (ops.seqRef.current !== seq) return
  // 已有就绪文件项的摘要 + 本批先前幸存者构成重复判定集合。
  const kept = new Set<string>()
  for (const item of ops.itemsRef.current) {
    const digest = ops.digestsRef.current.get(item.key)
    if (item.kind === 'file' && digest !== undefined) kept.add(digest)
  }
  const failures: RejectionCounts = new Map()
  const survivors: BatchEntry[] = []
  for (const [index, entry] of entries.entries()) {
    const digest = digests[index]
    if (digest === null || digest === undefined) {
      rejectEntry(entry, 'undecodable', failures, ops)
      continue
    }
    if (kept.has(digest)) {
      rejectEntry(entry, 'duplicate', failures, ops)
      continue
    }
    kept.add(digest)
    ops.digestsRef.current.set(entry.key, digest)
    survivors.push(entry)
  }
  let addedCount = 0
  // 幸存项按有界窗口做预处理（用户顺序由插入顺序冻结，完成时序无关）；每批
  // 启动前过滤已移除项、代次失效即停——移除/清空/换员工后在途任务不继续启
  // 动剩余原件的无用处理。失败计数按落定顺序聚合。
  const outcomes = await mapBounded(survivors, PREPROCESS_CONCURRENCY, entry => settleDecode(entry, seq, ops), {
    shouldContinue: () => ops.seqRef.current === seq,
    isActive: entry => ops.itemsRef.current.some(item => item.key === entry.key),
  })
  for (const outcome of outcomes) {
    if (outcome === 'ready') addedCount += 1
    else if (outcome !== undefined && outcome !== 'late') failures.set(outcome, (failures.get(outcome) ?? 0) + 1)
  }
  if (ops.seqRef.current !== seq) return
  const merged: RejectionCounts = new Map(failures)
  for (const [code, count] of precheckRejected) merged.set(code, (merged.get(code) ?? 0) + count)
  if (addedCount === 0 && merged.size === 0) return
  ops.setLastResult({ addedCount, rejected: groupsOf(merged) })
}

/** 预处理一条幸存项并落地投影：`ready` 就绪、`late` 代次失效、其余为失败码。 */
async function settleDecode(entry: BatchEntry, seq: number, ops: ReferenceOps): Promise<'ready' | 'late' | ReferenceAddResult['rejected'][number]['code']> {
  const source = entry.source
  if (source.kind !== 'file') return 'late'
  let prepared: PreparedImage
  try {
    prepared = await ops.prepare(source.file, preprocessLimitsOf(ops.limits))
  } catch (error: unknown) {
    // 取消/代次过期的失败不播报：先核对代次与项在册（用户已移除的项不计数、
    // 不再移除一次），再按稳定码拒绝并聚合。
    if (ops.seqRef.current !== seq) return 'late'
    if (!ops.itemsRef.current.some(item => item.key === entry.key)) return 'late'
    if (error instanceof PreprocessError) {
      const code = rejectCodeOfPreprocess(error.code)
      rejectEntry(entry, code, new Map(), ops)
      return code
    }
    rejectEntry(entry, 'undecodable', new Map(), ops)
    return 'undecodable'
  }
  if (ops.seqRef.current !== seq) return 'late'
  // 先核对代次与项存在，再登记产物与创建对象 URL：迟到回调不产生任何资源。
  if (!ops.itemsRef.current.some(item => item.key === entry.key)) return 'late'
  const previewUrl = createPreviewUrl(prepared.blob, ops)
  // 产物挂来源：提交只编码 prepared.blob，实际缩放项声明原图摘要。
  ops.sourcesRef.current.set(entry.key, { ...source, prepared })
  ops.setItems(current => current.map(item => item.key === entry.key
    ? {
        ...item,
        phase: 'ready',
        previewUrl,
        width: prepared.width,
        height: prepared.height,
        hasAlpha: prepared.hasAlpha,
        bytes: prepared.blob.size,
      }
    : item))
  return 'ready'
}

/**
 * 图库缩略图加载：失败只标 `thumbState`（引用登记即就绪，可提交）；迟到或
 * 项已移除时不落地、回收 URL。缩略图经同一受控文件路由（同源，不上传）。
 */
async function loadGalleryThumb(entry: BatchEntry, seq: number, ops: ReferenceOps): Promise<void> {
  if (entry.source.kind !== 'gallery') return
  let blob: Blob
  try {
    blob = (await fetchCreativeFile(entry.source.assetId, 'thumb')).blob
  } catch {
    if (ops.seqRef.current !== seq) return
    patchThumb(entry.key, { thumbState: 'failed' }, ops)
    return
  }
  if (ops.seqRef.current !== seq) return
  // 先核对项存在，再创建对象 URL：迟到回调不产生任何资源。
  if (!ops.itemsRef.current.some(item => item.key === entry.key)) return
  const previewUrl = createPreviewUrl(blob, ops)
  patchThumb(entry.key, { thumbState: 'loaded', previewUrl }, ops)
}

function patchThumb(key: string, patch: { readonly thumbState: ReferenceThumbState; readonly previewUrl?: string }, ops: ReferenceOps): void {
  ops.setItems(current => current.map(item => item.key === key ? { ...item, ...patch } : item))
}

/** 拒绝计数 → 拒绝组（按首次出现顺序）。 */
function groupsOf(counts: RejectionCounts): ReferenceAddResult['rejected'] {
  return [...counts].map(([code, count]) => ({ code, count }))
}

// ---------------------------------------------------------------------------
// hook 主体。
// ---------------------------------------------------------------------------

/** hook 缺省的常量退订。 */
function subscribeNone(): () => void {
  return () => undefined
}

/** hook 缺省的常量快照。 */
function returnNullSnapshot(): { readonly employeeId: string } | null {
  return null
}

/**
 * 参考草稿控制器：见模块文档。所有在途异步以代次序号 + 项存在性双重核对，
 * 迟到结果不落地、不创建 URL；对象 URL 全部经内部登记回收。
 * @param options - limits, preparer and employee seat.
 * @returns the reference draft controller.
 */
export function useReferences(options: UseReferencesOptions): ReferenceController {
  const { limits, prepareImage, employee } = options
  const prepare = prepareImage ?? prepareReferenceImage
  const employeeKey = useSyncExternalStore(
    employee?.subscribe ?? subscribeNone,
    employee?.getSnapshot ?? returnNullSnapshot,
    returnNullSnapshot,
  )
  const employeeId = employeeKey?.employeeId ?? null

  const [items, setItemsState] = useState<readonly ReferenceItem[]>([])
  const [lastResult, setLastResultState] = useState<ReferenceAddResult | null>(null)
  const itemsRef = useRef<readonly ReferenceItem[]>([])
  itemsRef.current = items
  const seqRef = useRef(0)
  const nextKeyRef = useRef(0)
  // 非渲染态登记：内存来源（含 `File`）、就绪文件摘要与在册对象 URL。
  const sourcesRef = useRef(new Map<string, ReferenceSource>())
  const digestsRef = useRef(new Map<string, string>())
  const urlsRef = useRef(new Set<string>())

  const ops = useMemo<ReferenceOps>(() => ({
    limits,
    prepare,
    seqRef,
    itemsRef,
    sourcesRef,
    digestsRef,
    urlsRef,
    setItems: update => { setItemsState(update) },
    setLastResult: result => { setLastResultState(result) },
  }), [prepare, limits])

  const releaseAll = useCallback((): void => {
    for (const item of itemsRef.current) releaseItem(item, ops)
    setItemsState([])
    setLastResultState(null)
  }, [ops])

  // 员工代次轴与卸载：清空草稿、回收资源、递增代次使全部在途回调失效。
  useEffect(() => {
    ops.seqRef.current += 1
    releaseAll()
    return releaseAll
  }, [employeeId, ops, releaseAll])

  const addFiles = useCallback((files: readonly File[]): void => {
    const seq = ops.seqRef.current
    const rejected: RejectionCounts = new Map()
    const accepted: File[] = []
    const capacity = Math.max(0, ops.limits.maxReferences - ops.itemsRef.current.length)
    for (const file of files) {
      const precheck = classifyFileOf(file, ops.limits)
      if (precheck !== null) {
        rejected.set(precheck, (rejected.get(precheck) ?? 0) + 1)
        continue
      }
      if (accepted.length >= capacity) {
        rejected.set('over_limit', (rejected.get('over_limit') ?? 0) + 1)
        continue
      }
      accepted.push(file)
    }
    if (accepted.length === 0) {
      if (rejected.size > 0) ops.setLastResult({ addedCount: 0, rejected: groupsOf(rejected) })
      return
    }
    // 按调用顺序插入 reading 占位：用户顺序在此冻结，异步只填充投影。
    const entries: BatchEntry[] = accepted.map(file => {
      const key = `file-${String(nextKeyRef.current++)}`
      ops.sourcesRef.current.set(key, { kind: 'file', file })
      return { key, source: { kind: 'file', file } }
    })
    ops.setItems(current => [...current, ...entries.map(readingFileItemOf)])
    void runFileBatch(entries, seq, rejected, ops)
  }, [ops])

  const addGalleryRefs = useCallback((assetIds: readonly CreativeAssetId[]): void => {
    const seq = ops.seqRef.current
    const rejected: RejectionCounts = new Map()
    const existing = new Set(galleryAssetIdsOf(ops.itemsRef.current))
    let capacity = Math.max(0, ops.limits.maxReferences - ops.itemsRef.current.length)
    const accepted: CreativeAssetId[] = []
    for (const assetId of assetIds) {
      if (existing.has(assetId)) {
        rejected.set('duplicate', (rejected.get('duplicate') ?? 0) + 1)
        continue
      }
      if (capacity <= 0) {
        rejected.set('over_limit', (rejected.get('over_limit') ?? 0) + 1)
        continue
      }
      capacity -= 1
      existing.add(assetId)
      accepted.push(assetId)
    }
    if (rejected.size > 0) ops.setLastResult({ addedCount: accepted.length, rejected: groupsOf(rejected) })
    if (accepted.length === 0) return
    // 登记即就绪（提交只送 assetId）；缩略图异步补预览，失败不影响提交。
    const entries: BatchEntry[] = accepted.map(assetId => {
      const key = `gallery:${assetId}`
      ops.sourcesRef.current.set(key, { kind: 'gallery', assetId })
      return { key, source: { kind: 'gallery', assetId } }
    })
    ops.setItems(current => [...current, ...entries.map(readyGalleryItemOf)])
    for (const entry of entries) {
      void loadGalleryThumb(entry, seq, ops)
    }
  }, [ops])

  const removeItem = useCallback((key: string): void => {
    const target = ops.itemsRef.current.find(item => item.key === key)
    if (target === undefined) return
    releaseItem(target, ops)
    ops.setItems(current => current.filter(item => item.key !== key))
  }, [ops])

  const moveItem = useCallback((key: string, direction: -1 | 1): void => {
    ops.setItems(current => {
      const index = current.findIndex(item => item.key === key)
      const target = index + direction
      if (index < 0 || target < 0 || target >= current.length) return current
      const next = [...current]
      const moved = next[index]
      if (moved === undefined) return current
      next.splice(index, 1)
      next.splice(target, 0, moved)
      return next
    })
  }, [ops])

  const markGalleryAssetDeleted = useCallback((assetId: CreativeAssetId): void => {
    const target = ops.itemsRef.current.find(item => item.kind === 'gallery' && item.assetId === assetId)
    if (target === undefined || target.phase !== 'ready') return
    if (target.previewUrl !== null) revokePreviewUrl(target.previewUrl, ops)
    ops.setItems(current => current.map(item => item.key === target.key
      ? { ...item, phase: 'failed', previewUrl: null, thumbState: 'none', errorCode: 'gallery_missing' }
      : item))
  }, [ops])

  const reset = useCallback((): void => {
    releaseAll()
  }, [releaseAll])

  const toReferenceArgs = useCallback((): Promise<readonly CreativeReferenceArg[]> => {
    return referenceArgsOf(ops.itemsRef.current, ops.sourcesRef.current)
  }, [ops])

  const pendingCount = items.filter(item => item.phase === 'reading').length
  const blockedCount = items.filter(item => item.phase === 'failed').length
  const blockReason: ReferenceDraftState['blockReason'] = pendingCount > 0
    ? 'reading'
    : blockedCount > 0 ? 'failed' : null

  const state = useMemo<ReferenceDraftState>(() => ({
    items,
    pendingCount,
    blockedCount,
    submitBlocked: blockReason !== null,
    blockReason,
    lastResult,
  }), [blockReason, blockedCount, items, lastResult, pendingCount])

  const actions = useMemo<ReferenceController['actions']>(() => ({
    addFiles: files => { addFiles(files) },
    addGalleryRefs: assetIds => { addGalleryRefs(assetIds) },
    removeItem: key => { removeItem(key) },
    moveItem: (key, direction) => { moveItem(key, direction) },
    markGalleryAssetDeleted: assetId => { markGalleryAssetDeleted(assetId) },
    reset: () => { reset() },
    toReferenceArgs: () => toReferenceArgs(),
  }), [addFiles, addGalleryRefs, markGalleryAssetDeleted, moveItem, removeItem, reset, toReferenceArgs])

  return useMemo(() => ({ state, actions }), [actions, state])
}
