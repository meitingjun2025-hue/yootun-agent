# 2026-11-30 实施单索引

建单日期：2026-11-30 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-11-30 建单的业务特性实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 背景：小红书工作台对齐抖音与视频号

抖音与视频号工作台的数据通路是「客户端采集 → 入库 tools 服务端 → 页面经 Workbench MCP 查询」，并在此之上有账号作品、账号总览与 AI 报表三个页面。小红书工作台（[p3 基线](../1110/p3-xhs-workbench-baseline.md)）目前只有本地快照（笔记列表，不入库）、账号管理、爆款仿写与车衣爆款看板，没有上述三个页面。

目标：小红书按同一数据通路接入——采集扩展到创作者中心的笔记数据详情与数据中心（账号概览、粉丝），入库后在服务端提供作品、总览与报表工具，桌面端新增三个页面，导航与账号管理栏形态对齐抖音与视频号。

```text
设备端（xhs Host）                               tools 服务端                       页面（xhs client）
──────────────────────────                      ─────────────────                  ─────────────────
扫码登录 → account_save / session_status_report → 账号表、会话状态
collect.start：
  ├ 笔记管理页 posted 列表（已有）               ─┐
  ├ 笔记数据详情（新）                            ├ ingest_batch → 笔记表、笔记日度表
  ├ 数据中心·账号概览按日（新）                    ├ ingest_daily → 账号日度表
  ├ 数据中心·粉丝按日 + 画像（新）                 ├ ingest_daily → 粉丝日度表
  └ 落本地快照 v2（缓存）                         └ run_finish
                                                  ↓
                                                  work_list / work_get / work_trend     ← works.list / work.get / work.trend
                                                  account_overview / accounts_overview  ← overview.get / overview.account
                                                  report_list / get / regenerate        ← report.list / report.get / report.regenerate
```

## 实施单索引

| 实施单 | 内容 | 状态 |
|---|---|---|
| [xhs-creator-api-probe.md](features/xhs-creator-api-probe.md) | 创作者中心接口探测与 fixture：系统 Chrome 有头登录（用户扫码一次，复用登录态），交互探索模式点出数据中心三页面与笔记详情新标签页，收集账号概览 / 内容分析笔记列表 / 笔记详情 / 粉丝 / 笔记管理五组接口样本，脱敏后落到插件 `tests/fixtures/creator-api/`，产出 `manifest.json` 与 `OVERVIEW.md`；作为后续各单契约字段的事实源 | 开发完成，fixture 已落盘（2026-11-30），已合入 `main` 并推送（测试资产，不发版） |
| [xhs-collect-ingest.md](features/xhs-collect-ingest.md) | 采集入库：tools 新增 `xhs_operation_` 前缀 8 张表（账号 / 作品当前值 / 作品日度快照 / 账号日度 / 粉丝日度 / 粉丝画像 / 采集 run / 批次账本）与 10 个工具（源 route 与 Workbench 门面双暴露，抖音 run 模型）；本仓 `parse.ts`（fixture 驱动解析）/ `collector.ts` 扩展（数据中心采集）/ 快照 v2 / `runs.ts` / `ingest.ts` / `runner.ts` / `ACTION_TOOL_MAP`，`collect.start` 接入入库链 | 已发版（`0.2.3-alpha.3.4`），真机验收通过；开发完成，两仓 Claude Code 开发 + 独立 review 修复通过（2026-11-30，tools 1032 passed / yootun 191 passed）；2026-12-01 已快进合入并推送，本地联调通过，见 [验收记录](01-local-acceptance-20261201.md)；2026-12-01 tools 补修入库测试的时区依赖 |
| [xhs-work-list.md](features/xhs-work-list.md) | 账号作品页：tools `work_list` / `work_get` / `work_trend` 三个读工具（服务端排序分页 + 整账号聚合）；本仓三 action、`AccountSidebar`（账号管理栏改造为左栏）/ `WorksPanel`（KPI 行 + 表头排序 + 表格 + Pager）/ `WorkDetailModal`（核心数据 + 趋势折线）、`createWorksQuery` 数据流、导航重组为「账号作品（默认）/ 账号总览 / 爆款仿写 / 车衣爆款看板 / 报表」；抖音单系列折线上移 kit；12 册 §2 修订 | 已发版（`0.2.3-alpha.3.4`），真机验收通过；开发完成（tools 与 yootun 均独立 review 通过；yootun 2 P1 已修复并复验；2026-12-01 修复折线图样式类名撞名回归）；2026-12-01 已快进合入并推送，本地联调通过，见 [验收记录](01-local-acceptance-20261201.md) |
| [xhs-accounts-overview.md](features/xhs-accounts-overview.md) | 账号总览页：tools `account_overview` / `accounts_overview` / `fans_profile_get` 三读工具（窗口块 + 比率加权 + 合计趋势）；本仓两 action、`OverviewPage`（汇总 KPI / 粉丝趋势折线 / 账号表格 / 单账号下钻画像）、画像三图上移 kit、五 tab 中「账号总览」接入 | 已发版（`0.2.3-alpha.3.4`），真机验收通过；tools 与 yootun 均开发完成并独立 review 通过；2026-12-01 已快进合入并推送，本地联调通过，见 [验收记录](01-local-acceptance-20261201.md) |
| [xhs-report-server.md](features/xhs-report-server.md) | AI 报表服务端：报表内核接入、`xhs_operation_report` 表、提示词与配置、Celery 三任务、专属队列 `tools.xhs_operation_report`、8 个工具（源 3 + Workbench 3 + Agent 2）、docker-helm worker | 已发版（`0.2.3-alpha.3.4`），真机验收通过；开发完成，独立 review 通过（0 P0 / 0 P1；tools 与 docker-helm 均已合入并推送，已通过 CI 部署；部署环境核对与测试环境端到端未单独执行）；2026-12-01 已快进合入并推送，本地联调通过，见 [验收记录](01-local-acceptance-20261201.md) |
| [xhs-report-client.md](features/xhs-report-client.md) | AI 报表客户端：共享报表包 `@yootun/dsh-client-report` 追加账号明细列与平台口径文案两个注入面（缺省值等于现状）；本仓三 action（`report.list` / `get` / `regenerate`）、稳定码与词典、「报表」tab 消费 `ReportPage`、页面级轻通知；`dsh-managed-mcp` 的 `READ_TOOLS` 登记两个报表读工具 | 已发版（`0.2.3-alpha.3.4`），真机验收通过；开发完成，独立 review 2 P1 已修复；2026-12-01 已快进合入并推送，本地联调通过，见 [验收记录](01-local-acceptance-20261201.md) |
| [xhs-collect-all.md](features/xhs-collect-all.md) | 采集全部：移植抖音批量控制器（串行探测 → 受控并发 worker 队列 + 启动错峰 + 批内熔断），`collectAll.start` / `status` / `cancel` 三 action，`Config.batchConcurrency`；左栏占位按钮接入与 `BatchPanel` | 已发版（`0.2.3-alpha.3.4`），真机验收通过；开发完成，独立 review 通过；2026-12-01 已快进合入并推送，本地联调通过，见 [验收记录](01-local-acceptance-20261201.md) |
| [im-feishu-wecom.md](features/im-feishu-wecom.md) | 飞书 + 企业微信（智能机器人）接入：路线 A（原生 `ctx.im` 之上接入）；飞书复用官方 `im-bundle`，企微新写 Satori 适配器；yootun 自有路由 / 渲染 / 监管 / 设置页；内核升级兼容与官方适配器切换手册。配套：[设计规格](features/im-feishu-wecom-design.md)、[阶段工单](features/im-feishu-wecom-work-orders.md) | 已发版（`0.2.3-alpha.3.4`），真机验收通过；M0–M5 已验收（自动） |

本地联调与验收结论（迁移、真实数据链路 e2e、Playwright 截图矩阵、修复清单、遗留）见 [01-local-acceptance-20261201.md](01-local-acceptance-20261201.md)。

## 后续建单计划（第 2 单已建单；第 3 单起契约字段以 `plugins/dsh-xhs-workbench/tests/fixtures/creator-api/OVERVIEW.md` 为准）

| 序 | 实施单 | 范围 | 仓库 | 前置 |
|---|---|---|---|---|
| 2 | [`xhs-collect-ingest`](features/xhs-collect-ingest.md) | 已实施，见上表 | tools → 本仓（docker-helm 不动） | 1 |
| 3 | [`xhs-work-list`](features/xhs-work-list.md) | 已实施，见上表 | tools → 本仓 | 2 |
| 4 | [`xhs-accounts-overview`](features/xhs-accounts-overview.md) | 已实施，见上表（`account_trend` 改为对齐视频号的 `fans_profile_get`） | tools → 本仓 | 2（与 3 并行） |
| 5 | [`xhs-report-server`](features/xhs-report-server.md) | 已实施，见上表（表名 `xhs_operation_report`） | tools + docker-helm | 2 |
| 6 | [`xhs-report-client`](features/xhs-report-client.md) | 已实施，见上表（共享报表包先参数化再接入） | 本仓 | 5 |
| 7 | [`xhs-collect-all`](features/xhs-collect-all.md) | 已实施，见上表 | 本仓 | 3 |

建单顺序的理由：第 2 单起的入参出参字段必须来自真实接口样本（分区规则：契约增量先于代码，不凭假设补全）；探测完成前建单只能填占位符，不符合实施单「可据此开发」的要求。

## 跨单约束（用户 2026-11-30 定案）

| 项 | 约束 | 适用单 |
|---|---|---|
| UI 视觉 | 页面骨架、表格、KPI 卡、筛选条、状态族、趋势图等全部复用抖音与视频号的现有实现，不另起视觉：原子控件来自官方 `@deepseek-ai/dsh-client-ui-primitives`，复合组件来自 `@yootun/dsh-client-ui-kit`（`ChartFrame` / `ChartLegend` / `ChartTooltip` / `KpiCard` / `FilterBar` / `Pager` 等），报表页直接消费 `@yootun/dsh-client-report`（包内以「播放」为主词的口径文案与固定账号列先参数化为注入面，缺省值等于现状，抖音与视频号不改调用；见 [xhs-report-client.md](features/xhs-report-client.md) 2.2）；抖音与视频号各自插件内的折线图与组合趋势图（`charts.tsx`）在小红书成为第三个消费者时上移到 kit，三平台共用一份，不复制。指标列按小红书口径裁剪（曝光 / 观看 / 点赞 / 收藏 / 评论 / 分享 / 涨粉 / 平均观看时长 / 封面点击率），视觉与交互不变 | 3、4、6 |
| 数据流 | 账号作品页复用 `@yootun/dsh-client-workbench-machines` 的 `works-query`（抖音、视频号已共用），页面只做组合与投影 | 3 |
| 导航 | 对齐抖音与视频号：账号管理栏是「账号作品」页左栏，不是独立 tab；顶级 Tab 为「账号作品（默认）/ 账号总览 / 爆款仿写 / 车衣爆款看板 / 报表」，[12 册](../1110/12-xhs-workbench-ui-layout-parity.md) §2「顶级导航只能是三个页面」的约束由第 3 单修订并在 12 册顶部标注调整日期 | 3 |
| 排序与时间窗 | 作品排序、总览时间窗与筛选都在服务端从入库表计算，设备端只负责全量采集入库（用户 2026-11-30 确认，与抖音 / 视频号同构） | 2、3、4 |
| 采集范围 | 与抖音一致：`2026-06-01T00:00:00+08:00` 起发布的笔记；小红书接口原生支持 `post_begin_time`，采集直接传该下界，并上报等值 UTC `2026-05-31T16:00:00Z` | 2 |
| 指标口径 | 以小红书创作者中心采集到的字段为准，不套用抖音的完播率族；平台差异正常（用户 2026-11-30 确认）。字段清单见 fixture `OVERVIEW.md` §5 | 2、3、4、5 |

## 推进顺序

1 → 2 →（3 ∥ 4 ∥ 5）→ 6 → 7。第 3、4、5 单在 2 合入后并行；第 6 单等服务端报表有数据后接入；第 7 单最后做。跨仓各单按 [cross-repo-sync.md 第五节](../cross-repo-sync.md#五顺序与门禁) 的推荐序：tools 合入 `dev` → docker-helm 部署测试环境 → 本仓实现 → 三仓联调 → 真机 → 分别合入。

## 对现有功能的影响

| 单 | 变化 | 谁会感受到 | 回退方式 |
|---|---|---|---|
| 接口探测与 fixture | 无用户可见变化（工具脚本与测试资产） | 无 | 按单回退 |
| 后续各单 | 随各单第 0 节回填 | — | — |
| [飞书 + 企业微信接入](features/im-feishu-wecom.md) | 设置页新增「消息渠道」分区（绑定 / 解绑 / 状态灯）；绑定后飞书 / 企微聊天可驱动 yootun 会话并收到流式回答；产品 patch 预置通配来源 `yootun-all`，准入由路由规则按注册表启用 bot 判定，未绑定机器人时不接纳任何消息 | 绑定了机器人的用户 | 从 `@yootun/dsh-bundle-yootun` patch 移除 IM 行并回退 #12 |

## 验收分工

各单第 5 节分两张清单：5.1 开发侧自动验收（测试、构建、静态核对），5.2 真机验收由用户执行。本机联调与真机验收的数据库以 `tools.dofe.ai` 的 `.env` 指向的数据库为准（[cross-repo-sync.md 第五节](../cross-repo-sync.md#五顺序与门禁)）。各单 5.3 预留本地联调记录，合入前回填。

本单按阶段工单 M0–M5 推进，每阶段由验收人核对工单「完成定义」通过后进入下一阶段；M0–M4 全部集成后在 M5 统一测试，不分阶段上线。各单第 5 节分两张清单：5.1 开发侧自动验收，5.2 真机验收由用户执行。
