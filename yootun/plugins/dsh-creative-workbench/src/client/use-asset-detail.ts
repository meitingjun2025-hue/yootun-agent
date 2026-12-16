/**
 * 创作台作品详情读取 hook（AssetDetail 专用）：按 {@linkcode CreativeAssetId}
 * 经真实读取层读取作品详情，状态机 loading/ready/failed 封闭。生命周期纪律与
 * {@linkcode useCreativeImage} 同款——assetId 变化、重试或卸载递增本地序号，
 * 迟到响应一律丢弃，绝不落地到当前视图；失败经 flows 的 `failureOf` 归一稳定
 * 码，页面按码走词典，不回显原始错误文本。
 * @module
 */
import { useEffect, useRef, useState } from 'react'
import { fetchCreativeAsset } from './api.ts'
import { failureOf, type CreativeFailure } from './flows.ts'
import type { CreativeAssetDetail, CreativeAssetId } from './schema.ts'

/** 一次详情读取的状态（封闭联合）。 */
export type AssetDetailState =
  | { kind: 'loading' }
  | { kind: 'ready'; detail: CreativeAssetDetail }
  | { kind: 'failed'; failure: CreativeFailure }

/**
 * Read one asset detail with generational isolation. See the module contract.
 * @param assetId - the local asset id to read.
 * @param retryKey - 变化时对同一 assetId 重新读取（失败重试入口）；省略即只在
 * assetId 变化时读取。
 * @returns the current read state.
 */
export function useAssetDetail(assetId: CreativeAssetId, retryKey?: number | undefined): AssetDetailState {
  const [state, setState] = useState<AssetDetailState>({ kind: 'loading' })
  // 请求代次：assetId 变化、重试或卸载递增，使在途响应失效。
  const seqRef = useRef(0)
  const retry = retryKey ?? 0

  useEffect(() => {
    seqRef.current += 1
    const seq = seqRef.current
    setState({ kind: 'loading' })
    void (async () => {
      try {
        const detail = await fetchCreativeAsset(assetId)
        if (seqRef.current !== seq) return
        setState({ kind: 'ready', detail })
      } catch (error) {
        if (seqRef.current !== seq) return
        setState({ kind: 'failed', failure: failureOf(error) })
      }
    })()
    return () => {
      // 卸载同样递增代次：在途响应到达后不得落地状态。
      seqRef.current += 1
    }
  }, [assetId, retry])

  return state
}
