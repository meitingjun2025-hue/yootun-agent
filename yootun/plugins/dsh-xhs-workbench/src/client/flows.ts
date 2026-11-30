/**
 * 小红书工作台数据流适配层（xhs-work-list §2.6；xhs-collect-all §2.7 追加批量
 * machine）：以 Host action 与 schema 投影构造共享 machine
 * （`@yootun/dsh-client-workbench-machines` 的 createWorksQuery /
 * createBatchMachine）。登录 / 探测 / 采集 / 取消 / 删除留在 accounts-machine
 * （本单不改其既有动作语义）；ref 守卫随数据流迁入 machine（恢复代次、序号、
 * 缓存）。
 * @module
 */
import { createBatchMachine, createWorksQuery, type BatchMachine, type WorksQuery } from '@yootun/dsh-client-workbench-machines'
import { hostAction } from './api.ts'
import { readBatchStatus, readWorksPage, type XhsBatchView, type XhsWorkRow, type XhsWorksSummary } from './schema.ts'
import { WORKS_PAGE_SIZE } from './WorksPanel.tsx'

/** 小红书工作台作品查询 machine。 */
export type XhsWorksQuery = WorksQuery<XhsWorkRow, XhsWorksSummary>

/** 小红书工作台批量采集 machine。 */
export type XhsBatchQuery = BatchMachine<XhsBatchView>

/** flows 的页面回调依赖（账号列表刷新由页面经 accounts-machine 提供）。 */
export interface XhsFlowDeps {
  /** 账号列表刷新（批量终态后；页面经 accounts-machine 的 refreshList 注入）。 */
  refreshAccounts(): Promise<void>
}

/** 小红书 flows 集合。 */
export interface XhsFlows {
  works: XhsWorksQuery
  batch: XhsBatchQuery
  /** 批量状态单拍读取（页面轮询 tick 调用；Host 无批量记录时 null）。 */
  pollBatch(): Promise<XhsBatchView | null>
  /** 挂载恢复：collectAll.status 注入 batch machine（查询失败时维持空投影并解锁）。 */
  restoreBatch(): Promise<XhsBatchView | null>
}

/**
 * Create the xhs flows. ports 以 hostAction + schema 投影构造；works 的 summary
 * 随页透传（缺失时 machine 以 null 表达「无摘要」）。
 * @param deps - 页面回调依赖。
 * @returns the works query and batch machines plus restore helpers.
 */
export function createXhsFlows(deps: XhsFlowDeps): XhsFlows {
  const works = createWorksQuery<XhsWorkRow, XhsWorksSummary>({
    list: async (query) => {
      const page = await readWorksPage(await hostAction('works.list', {
        accountId: query.accountId,
        sort: query.sortKey,
        order: query.order,
        limit: query.limit,
        offset: query.offset,
      }))
      // WorksPage 的 summary 可空；machine 透传视图以「缺键 = 无摘要」表达。
      if (page.summary === null) return { rows: page.rows, total: page.total }
      return { rows: page.rows, total: page.total, summary: page.summary }
    },
    pageSize: WORKS_PAGE_SIZE,
  })
  const batch = createBatchMachine<XhsBatchView>({
    start: async () => ({ batch: readBatchStatus(await hostAction('collectAll.start', {})) }),
    status: async () => ({ batch: readBatchStatus(await hostAction('collectAll.status', {})) }),
    cancel: async () => { await hostAction('collectAll.cancel', {}) },
    runningOf: view => view.status === 'running',
    optimisticRunning: () => readBatchStatus({ batch: { status: 'running', phase: 'probing' } }),
    onFinished: view => {
      // 终态收敛：completed/partial 条目的作品缓存各失效一次（failed/cancelled
      // 未保存新作品，失效只会白白丢弃缓存）；账号列表随终态刷新。
      for (const item of view.items) {
        if (item.status === 'completed' || item.status === 'partial') works.invalidateCache(item.accountId)
      }
      void deps.refreshAccounts()
    },
    onRunningChanged: () => undefined,
  })
  return {
    works,
    batch,
    async pollBatch() {
      const res = await hostAction('collectAll.status', {})
      return res.batch === null || res.batch === undefined ? null : readBatchStatus(res)
    },
    async restoreBatch() {
      let res: Record<string, unknown>
      try {
        res = await hostAction('collectAll.status', {})
      } catch {
        // collectAll.status 恢复查询失败：面板维持空投影并解除入口锁定。
        batch.restore(null)
        return null
      }
      const view = res.batch === null || res.batch === undefined ? null : readBatchStatus(res)
      batch.restore(view)
      return view
    },
  }
}
