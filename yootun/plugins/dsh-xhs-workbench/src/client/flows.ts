/**
 * 小红书工作台数据流适配层（xhs-work-list §2.6）：以 Host action 与 schema 投影
 * 构造共享 machine（`@yootun/dsh-client-workbench-machines` 的 createWorksQuery，
 * 第三个消费者）。登录 / 探测 / 采集 / 取消 / 删除留在 accounts-machine（本单
 * 不改其逻辑）；本模块只持作品查询 machine。ref 守卫随数据流迁入 machine
 * （恢复代次、序号、缓存）。
 * @module
 */
import { createWorksQuery, type WorksQuery } from '@yootun/dsh-client-workbench-machines'
import { hostAction } from './api.ts'
import { readWorksPage, type XhsWorkRow, type XhsWorksSummary } from './schema.ts'
import { WORKS_PAGE_SIZE } from './WorksPanel.tsx'

/** 小红书工作台作品查询 machine。 */
export type XhsWorksQuery = WorksQuery<XhsWorkRow, XhsWorksSummary>

/** 小红书 flows 集合。 */
export interface XhsFlows {
  works: XhsWorksQuery
}

/**
 * Create the xhs flows. ports 以 hostAction + schema 投影构造；summary 随页
 * 透传（缺失时 machine 以 null 表达「无摘要」）。
 * @returns the works query machine.
 */
export function createXhsFlows(): XhsFlows {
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
  return { works }
}
