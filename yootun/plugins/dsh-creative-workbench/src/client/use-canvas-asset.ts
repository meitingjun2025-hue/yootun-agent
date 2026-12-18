/**
 * 创作台画布选中作品的按需详情读取 hook（WorkbenchPage 单图画布；UX-01「按
 * 需取详情」）：run 投影只承载槽位状态，无尺寸、收藏与可复用参数；选中某张
 * 后由本 hook 按作品 ID 读取详情并核对身份——`runId`、批内 `index`、
 * `assetId` 与读取代次全部匹配才落地，索引漂移按读取失败呈现（可重试），
 * 迟到响应一律丢弃。职责分界——
 *
 * - 只对现存已保存槽读取：选中槽不是 `saved`（保存中、失败、已删除）时返回
 *   `idle`，不发请求；页面此时把画布退回总览。
 * - 缓存按作品 ID 存放（面板生命周期；切换/往返不重复读取）。命中检查排除
 *   已删除作品；已删除条目惰性留存——已删作品不会再被选中，且删除完成时页
 *   面把画布切到承接对象，本 hook 随 selection 重新解析。
 * - 切图首帧守卫：selection 变化后的首次渲染按 `loading` 呈现，不闪上一张
 *   的详情（落地态按 selection 键比对，与 `StudioCanvas` 同法）。
 * - 失败（读取失败或身份核对不符）落 `failed` 就地呈现重试入口，不静默回
 *   退到加载中，也不冒用漂移详情。
 * @module
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchCreativeAsset } from './api.ts'
import { slotDisplayOf } from './ResultGrid.tsx'
import type { CreativeAssetDetail, CreativeAssetId, CreativeRun, CreativeRunId } from './schema.ts'

/** 画布选中槽位（runId + 批内序号；页面 `canvasSlot` 的形状）。 */
export interface CanvasSelection {
  /** 来源批次的本机 run ID。 */
  readonly runId: CreativeRunId
  /** 批内序号（1 起且不可变）。 */
  readonly index: number
}

/** 画布选中作品的读取状态（`kind` 封闭；`retry` 供失败态重试入口）。 */
export interface CanvasAssetRead {
  /** `idle` 无已保存选中槽（不渲染画布）；`loading` 读取中；`ready` 详情已
   * 核对落地；`failed` 读取失败或身份核对不符（可重试）。 */
  readonly kind: 'idle' | 'loading' | 'ready' | 'failed'
  /** 选中槽的本机作品 ID；仅 `ready` 非 `null`。 */
  readonly assetId: CreativeAssetId | null
  /** 已核对落地的详情；仅 `ready` 非 `null`。 */
  readonly detail: CreativeAssetDetail | null
  /** 失败重试（对当前 selection 重读）。 */
  retry(): void
}

/** 已落地的推进状态（effect 写入；渲染按 selection 键比对后呈现）。 */
interface DeliveredState {
  readonly phase: 'loading' | 'ready' | 'failed'
  readonly detail: CreativeAssetDetail | null
}

/** selection 落地键（切图首帧守卫的比对键）。 */
function selectionKeyOf(selection: CanvasSelection | null, assetId: CreativeAssetId | null): string {
  if (selection === null) return 'none'
  return `${selection.runId}:${String(selection.index)}:${assetId ?? 'none'}`
}

/**
 * Read the selected canvas asset's detail on demand, with identity checks and
 * a panel-lifetime cache. See the module contract.
 * @param run - the previewed run projection (null when no batch is shown).
 * @param selection - the canvas slot selection (null on the overview grid).
 * @param deletedAssets - locally recorded deleted asset ids; their cache
 * entries never hit.
 * @returns the closed read state for the selection.
 */
export function useCanvasAsset(
  run: CreativeRun | null,
  selection: CanvasSelection | null,
  deletedAssets: ReadonlySet<CreativeAssetId>,
): CanvasAssetRead {
  // 选中槽解析（渲染期派生）：只承认现存已保存槽（有本机作品 ID）。其余状态
  // 不进画布取详情。store 快照与 selection 的引用在两次变化之间稳定。
  const resolvedAssetId: CreativeAssetId | null = (() => {
    if (run === null || selection === null || run.runId !== selection.runId) return null
    const slot = run.slots.find(candidate => candidate.index === selection.index)
    if (slot === undefined) return null
    const display = slotDisplayOf(slot)
    return display.kind === 'saved' ? display.assetId : null
  })()

  const [delivered, setDelivered] = useState<DeliveredState>({ phase: 'loading', detail: null })
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback((): void => { setAttempt(value => value + 1) }, [])
  const cacheRef = useRef(new Map<CreativeAssetId, CreativeAssetDetail>())
  const seqRef = useRef(0)

  const selectionKey = selectionKeyOf(selection, resolvedAssetId)
  useEffect(() => {
    if (selection === null || resolvedAssetId === null) {
      seqRef.current += 1
      setDelivered({ phase: 'loading', detail: null })
      return undefined
    }
    const assetId = resolvedAssetId
    const runId = selection.runId
    const index = selection.index
    const cached = cacheRef.current.get(assetId)
    if (cached !== undefined && !deletedAssets.has(assetId)) {
      seqRef.current += 1
      setDelivered({ phase: 'ready', detail: cached })
      return undefined
    }
    seqRef.current += 1
    const seq = seqRef.current
    setDelivered({ phase: 'loading', detail: null })
    void (async () => {
      try {
        const next = await fetchCreativeAsset(assetId)
        if (seqRef.current !== seq) return
        // 身份核对：详情必须就是选中的那张（批次、原序号、作品 ID），索引
        // 漂移按读取失败呈现（可重试），绝不落地到无关作品。
        if (next.runId !== runId || next.index !== index || next.assetId !== assetId) {
          setDelivered({ phase: 'failed', detail: null })
          return
        }
        cacheRef.current.set(assetId, next)
        setDelivered({ phase: 'ready', detail: next })
      } catch (_readFailed) {
        if (seqRef.current !== seq) return
        setDelivered({ phase: 'failed', detail: null })
      }
    })()
    return () => {
      // 卸载同样递增代次：在途详情响应不落地、不进缓存。
      seqRef.current += 1
    }
  }, [attempt, deletedAssets, resolvedAssetId, selection])

  // 切图首帧守卫：selection 键变化后的首次渲染按 loading 呈现（上一张的落地
  // 详情不得顶替新 selection 显示）；键一致后按推进状态呈现。
  const lastKeyRef = useRef<string | null>(null)
  const deliveredForThisSelection = lastKeyRef.current === selectionKey
  lastKeyRef.current = selectionKey

  if (selection === null || resolvedAssetId === null) return { kind: 'idle', assetId: null, detail: null, retry }
  if (!deliveredForThisSelection) return { kind: 'loading', assetId: null, detail: null, retry }
  if (delivered.phase === 'ready' && delivered.detail !== null && delivered.detail.assetId === resolvedAssetId) {
    return { kind: 'ready', assetId: delivered.detail.assetId, detail: delivered.detail, retry }
  }
  if (delivered.phase === 'failed') return { kind: 'failed', assetId: null, detail: null, retry }
  return { kind: 'loading', assetId: null, detail: null, retry }
}
