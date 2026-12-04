/**
 * kit 复合层样式表的装载声明（wx/xhs/douyin 同款机制）：本插件是 kit 代码的
 * 唯一加载者，其样式表文本必须随本模块的 meta 安装才能生效。清单为实施单
 * §3.4 冻结的 8 张：页面壳、页头、筛选条与菜单、数据卡、状态族、KPI 卡、
 * 分页。骨架单元的占位只消费其中 page-shell / plugin-header / data-card /
 * data-state 四张，其余四张（filter-bar / filter-menu / kpi-card / pager）随
 * 下一提交单元的台账页消费——清单按冻结全集装载，hr-bundle.test.ts 以
 * 「冻结全集相等 + 实际消费为其子集」两断言守护，页面齐全后升级为严格相等
 * 推导（同 xhs-bundle.test.ts 口径）。容器名 `yootun-kit-page` 的稳定性由
 * 构建脚本 `cssModules.container: false` 保证。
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
