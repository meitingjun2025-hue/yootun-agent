/**
 * 创作台受控图片加载 hook（ResultGrid 缩略图与 ImagePreview 原图共用）：
 * 仅当传入有效 `assetId`（本机可读的已保存作品）时经 {@linkcode fetchCreativeFile}
 * 读取字节，成功后只对真实图片 Blob 创建对象 URL；状态机 idle/loading/ready/failed
 * 封闭。生命周期纪律（实施单 §1.3.7、§3.7）——
 *
 * - 代次隔离：每次查询递增本地序号，迟到响应一律丢弃，绝不落地到当前视图；
 *   迟到字节连对象 URL 都不创建（无泄漏窗口）。
 * - 释放：卸载或查询变化时回收既有对象 URL；失败路径不产生 URL。
 * - `assetId === null`（未保存 / 非图片槽）恒 idle，不发请求。
 * @module
 */
import { useEffect, useRef, useState } from 'react'
import { fetchCreativeFile } from './api.ts'
import { failureOf, type CreativeFailure } from './flows.ts'
import type { CreativeAssetId, CreativeFileVariant, CreativeImageMime } from './schema.ts'

/** 一次受控图片加载的状态（封闭联合）。 */
export type CreativeImageState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; url: string; mime: CreativeImageMime }
  | { kind: 'failed'; failure: CreativeFailure }

/** 一次受控图片加载的查询（作品 ID 与变体）。 */
export interface CreativeImageQuery {
  /** 本机作品 ID；`null` 表示无可读作品（idle，不发请求）。 */
  readonly assetId: CreativeAssetId | null
  /** 文件读取变体（网格缩略图 `thumb`、预览层 `original`）。 */
  readonly variant: CreativeFileVariant
}

/**
 * Load one local gallery image with generational isolation and object-URL
 * hygiene. See the module contract.
 * @param query - asset id (null keeps the hook idle) and file variant.
 * @param retryKey - 变化时对同一查询重新读取（失败重试入口）；省略即只在查询变化时读取。
 * @returns the current load state.
 */
export function useCreativeImage(query: CreativeImageQuery, retryKey?: number | undefined): CreativeImageState {
  const { assetId, variant } = query
  const [state, setState] = useState<CreativeImageState>(() => (assetId === null ? { kind: 'idle' } : { kind: 'loading' }))
  // 请求代次：查询变化、重试或卸载递增，使在途响应失效。
  const seqRef = useRef(0)
  // 当前已交付的对象 URL（cleanup 回收依据）。
  const urlRef = useRef<string | null>(null)
  const retry = retryKey ?? 0

  useEffect(() => {
    seqRef.current += 1
    const seq = seqRef.current
    const release = (): void => {
      if (urlRef.current !== null) {
        URL.revokeObjectURL(urlRef.current)
        urlRef.current = null
      }
    }
    if (assetId === null) {
      release()
      setState({ kind: 'idle' })
      return () => {
        // 卸载同样递增代次：在途响应到达后不得再创建对象 URL 或落地状态。
        seqRef.current += 1
        release()
      }
    }
    setState({ kind: 'loading' })
    void (async () => {
      try {
        const payload = await fetchCreativeFile(assetId, variant)
        if (seqRef.current !== seq) return
        const url = URL.createObjectURL(payload.blob)
        urlRef.current = url
        setState({ kind: 'ready', url, mime: payload.mime })
      } catch (error) {
        if (seqRef.current !== seq) return
        setState({ kind: 'failed', failure: failureOf(error) })
      }
    })()
    return () => {
      // 卸载同样递增代次：在途响应到达后不得再创建对象 URL 或落地状态。
      seqRef.current += 1
      release()
    }
  }, [assetId, variant, retry])

  return state
}
