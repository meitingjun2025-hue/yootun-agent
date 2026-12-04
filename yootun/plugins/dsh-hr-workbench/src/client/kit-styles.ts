/**
 * kit 复合层样式表的装载声明（wx/xhs/douyin 同款机制）：本插件是 kit 代码的
 * 唯一加载者，其样式表文本必须随本模块的 meta 安装才能生效。清单为实施单
 * §3.4 冻结的 8 张：页面壳、页头、筛选条与菜单、数据卡、状态族、KPI 卡、
 * 分页。两页（导入 / 台账）与三弹窗落地后，消费面恰为这 8 张——
 * hr-bundle.test.ts 以「清单 = 冻结全集 = 实际消费」严格相等推导守护（同
 * xhs-bundle.test.ts 口径）。容器名 `yootun-kit-page` 的稳定性由构建脚本
 * `cssModules.container: false` 保证。
 * @module
 */
import '@yootun/dsh-client-ui-kit/src/data-card.module.css'
import '@yootun/dsh-client-ui-kit/src/data-state.module.css'
import '@yootun/dsh-client-ui-kit/src/filter-bar.module.css'
import '@yootun/dsh-client-ui-kit/src/filter-menu.module.css'
import '@yootun/dsh-client-ui-kit/src/kpi-card.module.css'
import '@yootun/dsh-client-ui-kit/src/page-shell.module.css'
import '@yootun/dsh-client-ui-kit/src/pager.module.css'
import '@yootun/dsh-client-ui-kit/src/plugin-header.module.css'
