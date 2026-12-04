/**
 * HR 工作台 locale 词典：zh 为键集事实源，en 全量同步（plugin-ui-ux §七）。
 * 键名按实施单 hr-comptime-ledger §3.4 的键清单组织（本骨架单元先落外壳所需
 * 键组；导入页 / 台账页 / 弹窗 / 列名 / 规则 / 状态标签 / 错误码等键组随下一
 * 提交单元补齐词典后，由 locales.test.ts 启用与 §3.4 清单的全量对账断言）。
 * `placeholder.pending` 是骨架页签占位的临时键，页面内容落地时删除。
 * @module
 */

export const NS = 'yootun.hrWorkbench'

export const zh = {
  'panel': 'HR 工作台',
  'header.subtitle': '导入企业微信加班审批，核算员工调休额度',
  'tab.import': '加班导入',
  'tab.ledger': '调休台账',
  'placeholder.pending': '页面内容将在下一批次接入',
  'header.status.imported': '已导入 {period}',
  'header.status.updated': '已更新至 {time}',
  'action.refresh': '刷新',
  'action.export': '导出',
  'action.export.summary': '导出余额表',
  'action.export.ledger': '导出台账',
  'action.register': '登记使用',
  'action.cancel': '取消',
  'action.revoke': '撤销',
  'action.audit': '操作记录',
}

export const en: Record<keyof typeof zh, string> = {
  'panel': 'HR workbench',
  'header.subtitle': 'Import WeCom overtime approvals and keep employee comp-time balances',
  'tab.import': 'Overtime import',
  'tab.ledger': 'Comp-time ledger',
  'placeholder.pending': 'This page ships in the next batch',
  'header.status.imported': 'Imported {period}',
  'header.status.updated': 'Updated {time}',
  'action.refresh': 'Refresh',
  'action.export': 'Export',
  'action.export.summary': 'Export balance sheet',
  'action.export.ledger': 'Export ledger',
  'action.register': 'Register usage',
  'action.cancel': 'Cancel',
  'action.revoke': 'Revoke',
  'action.audit': 'Audit log',
}

/** 词典键全集（zh 为事实源）。 */
export type HrLocaleKey = keyof typeof zh

/** 页面翻译函数（占位符显式插值；未识别 token 原样保留）。 */
export type Translate = (key: HrLocaleKey, values?: Record<string, string | number>) => string
