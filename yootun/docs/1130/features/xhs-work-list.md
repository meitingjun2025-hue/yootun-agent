# xhs-账号作品页实施单（work_list / work_get / work_trend 与导航重组）

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-11-30 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 前置：[xhs-collect-ingest.md](xhs-collect-ingest.md)（第 2 单）

## 0. 背景与目标

### 0.1 现状

- 第 2 单已把作品当前值（`xhs_operation_work`）、作品日度快照（`xhs_operation_work_snapshot`）入库；Workbench 面没有查询工具，页面无法消费。
- 小红书工作台 client 现为三 tab「爆款仿写（默认）/ 账号管理 / 车衣爆款看板」（[WorkbenchPage.tsx](../../../plugins/dsh-xhs-workbench/src/client/WorkbenchPage.tsx)）；账号管理是独立 tab（[AccountsPage.tsx](../../../plugins/dsh-xhs-workbench/src/client/AccountsPage.tsx) + [accounts-machine.ts](../../../plugins/dsh-xhs-workbench/src/client/accounts-machine.ts)），没有作品列表。
- 抖音与视频号的账号作品页是「左栏账号管理栏 + 右栏 KPI 行 / 筛选条 / 表格 / Pager」，数据流经 `@yootun/dsh-client-workbench-machines` 的 `createWorksQuery`，服务端排序分页（[douyin WorksPanel.tsx](../../../plugins/dsh-douyin-workbench/src/client/WorksPanel.tsx)、[AccountSidebar.tsx](../../../plugins/dsh-douyin-workbench/src/client/AccountSidebar.tsx)、[flows.ts](../../../plugins/dsh-douyin-workbench/src/client/flows.ts)）。

### 0.2 目标

tools 新增 `work_list` / `work_get` / `work_trend` 三个读工具（源 route + Workbench 门面）；本仓 Host 三 action、`ACTION_TOOL_MAP`；client 新增账号作品页（左栏 `AccountSidebar` 由现有账号管理栏改造，右栏 `WorksPanel` 含 KPI 行 / 排序 / 表格 / Pager，行点击打开 `WorkDetailModal` 展示核心数据与趋势折线）；顶级导航重组为「账号作品（默认）/ 账号总览 / 爆款仿写 / 车衣爆款看板 / 报表」，其中账号总览与报表在本单为禁用占位（第 4、6 单接入）。

### 0.3 与抖音 / 视频号的同构与差异

| 项 | 抖音 | 视频号 | 小红书（本单） | 依据 |
|---|---|---|---|---|
| 服务端排序 | `_SORTABLE_FIELDS` 11 个 + 服务端 `ORDER BY` | 同构 | 10 个（按 2.2 字段表） | 用户定案：排序在服务端 |
| summary 聚合 | 作品数 / 播放 / 涨粉 / 加权完播率 / 缺口数 | 同构 | 作品数 / 曝光 / 观看 / 涨粉 / 加权封面点击率 / 缺口数 | 小红书口径 |
| 数据流 | `createWorksQuery<WorkRow, Summary>` | 同左 | 同左（第三个消费者） | 跨单约束 |
| 左栏 | `AccountSidebar` | 同左 | 由现有 `AccountsPage` 改造，`accounts-machine.ts` 全部逻辑保留 | 跨单约束：账号管理栏并入账号作品页左栏 |
| 详情弹窗 | 趋势 / 流量 / 观众 / 投流 | 同构 | **本单只有核心数据 + 趋势**（流量来源 / 观众画像随[详情采集单](../1201/features/xhs-work-detail-ingest.md)） | 范围控制 |
| 折线图 | `charts.tsx`：单系列折线 + 分布条 + 性别环 | `charts.tsx`：多系列折线 + 环形 + 柱状 + Top-N（与抖音差异 649 行） | 本单把抖音 `LineTrendChart` / `LineRow` / `useMeasuredWidth` / `workTrendRows` 上移 kit 新文件 `line-trend.tsx`，抖音改 import，xhs 消费；视频号多系列折线不动 | 两份 `charts.tsx` 本就不同构，「三平台共用一份」的前提不成立；单系列折线是三平台共有的最小子集，先上移它 |

## 1. 范围

做：

- **tools.dofe.ai**：`services/xhs_operation/collect_queries.py`（`list_works` / `get_work` / `work_trend`）；源 route 与 Workbench 门面各 3 个读工具；registry / policies / taxonomy / capabilities / service_policies / 两份 snapshot / golden 同步（108→111、149→152、35→38）；契约文档；测试。
- **yootun-agent Host**：`handlers.ts` 三 action（`works.list` / `work.get` / `work.trend`）、`route.ts` 的 `ACTION_SCHEMAS` + `ACTION_TOOL_MAP`；测试。
- **yootun-agent client**：`AccountSidebar.tsx`（由 `AccountsPage.tsx` 改造）、`WorksPanel.tsx`、`WorkDetailModal.tsx`、`flows.ts`、`use-workbench-page.tsx`、`workbench-ui.ts`、`schema.ts`、`api.ts` 扩展、`format.ts`、`locales.ts`、`workbench.module.css`；`WorkbenchPage.tsx` 导航重组；`index.ts` 导出；vitest 用例。
- **yootun-agent kit**：`packages/dsh-client-ui-kit/src/line-trend.tsx`（从抖音 `charts.tsx` 上移）+ `index.ts` 导出；抖音 `charts.tsx` 删除上移部分改 import，`WorkDetailModal.tsx` / `OverviewPage.tsx` / `AnalysisPage.tsx` 的 import 改到 kit。
- **文档**：[12 册](../../1110/12-xhs-workbench-ui-layout-parity.md) §2「顶级导航只能是三个页面」修订为五 tab 并在顶部标注调整日期与依据。

不做：

- 不做 `note/base` 逐篇详情采集（流量来源 / 观众画像 / 2 秒跳出 / 完播等增强字段），随[详情采集单](../1201/features/xhs-work-detail-ingest.md)；
- 不做账号总览页（第 4 单）、报表页（第 5、6 单）、「采集全部」（第 7 单）；
- 不做导出（xlsx / csv）、投流、发布排期、负责人（抖音特有）；
- 不上移视频号的多系列折线、环形图、柱状分布（第 4 单总览页时评估）；
- 不改第 2 单的表结构、入库链路、`accounts-machine.ts` 的登录 / 探测 / 采集 / 删除逻辑。

## 2. 契约增量

### 2.1 工具清单

| # | Workbench 门面 | 源能力 | 读/写 | 用途 |
|---|---|---|---|---|
| 1 | `workbench_xhs_work_list` | `xhs_operation_work_list` | 读 | 服务端排序分页 + 整账号聚合 summary |
| 2 | `workbench_xhs_work_get` | `xhs_operation_work_get` | 读 | 作品当前值 + 最近快照 |
| 3 | `workbench_xhs_work_trend` | `xhs_operation_work_trend` | 读 | 日度快照序列（累计值按日） |

进普通会话：否（Workbench 面 Host 驱动）。

### 2.2 `work_list`

入参（`XhsWorkListInput`）：`accountId: XhsAccountId`、`includeNotInList: bool = False`、`sort: Literal[...] = "publish_time"`、`order: Literal["asc","desc"] = "desc"`、`limit: int(1..100)|None = None`、`offset: int(0..1_000_000) = 0`。

`sort` 枚举（10 个，与 `xhs_operation_work` 列一一对应）：`publish_time`、`imp_count`、`view_count`、`like_count`、`collect_count`、`comment_count`、`share_count`、`fans_gain_count`、`avg_view_time_s`、`cover_click_rate_pct`。

规则（与抖音 `list_works` 逐条同构）：`sort` 不在枚举 → `VALIDATION_ERROR`；`offset > 0` 且 `limit is None` → `VALIDATION_ERROR`；账号不存在或已删除 → `ACCOUNT_NOT_FOUND` / `ACCOUNT_DELETED`；过滤集合 F = 账号全部作品，`includeNotInList=False` 时排除 `visibility='not_in_list'`；`total` / `summary` 恒基于 F；排序 `ORDER BY <col> asc|desc NULLS LAST, publish_time DESC NULLS LAST, work_id ASC`（`sort == publish_time` 时省略第二键）；`limit` 非空时 `OFFSET/LIMIT`。

出参：

```text
{
  "account_id": str,
  "works": [work 投影],            # 第 2 单 collect_serializers.work_payload：account_id / work_id / title / url /
                                    # cover_url / note_type / publish_time / visibility / latest_collected_at /
                                    # imp_count … fans_gain_count / avg_view_time_s / cover_click_rate_pct / data_gap
  "total": int,
  "limit": int|null, "offset": int,
  "summary": {
    "work_count": int,
    "imp_count": int|null,          # SUM(imp_count)
    "view_count": int|null,
    "fans_gain_count": int|null,
    "cover_click_rate_pct": float|null,  # 曝光加权：SUM(rate × imp) / SUM(imp WHERE rate IS NOT NULL)，round 2
    "gap_count": int                # F 中 data_gap 非空的作品数
  }
}
```

`SUM(bigint)` 在 PG 返回 `Decimal`，出参显式 `int()` 收敛（同抖音）。

### 2.3 `work_get`

入参：`accountId`、`workId: XhsWorkId`。出参：`{"account_id", "work": work 投影, "latest_snapshot": snapshot 投影 | null}`（最近一个 `day` 的快照；首采当天与 `work` 当前值相同）。不存在 → `WORK_NOT_FOUND`。

### 2.4 `work_trend`

入参：`accountId`、`workId`。出参：`{"account_id", "work_id", "snapshots": [snapshot 投影], "total": int}`，按 `day ASC, captured_at ASC` 排序（同抖音：必须按 `day` 排，回填行按 `captured_at` 会乱序）。snapshot 投影：`account_id / work_id / day / run_id / captured_at / imp_count … cover_click_rate_pct / data_gap`。作品不存在 → `WORK_NOT_FOUND`；存在但无快照 → `snapshots=[]`、`total=0`。

### 2.5 Host action

| action | 入参 schema | 绑定 |
|---|---|---|
| `works.list` | `accountId: string(128)`、`includeNotInList: boolean`、`sort: string(32)`、`order: string(4)`、`limit: number`、`offset: number` | `remote: [workbench_xhs_work_list]` |
| `work.get` | `accountId`、`workId: string(128)` | `remote: [workbench_xhs_work_get]` |
| `work.trend` | `accountId`、`workId` | `remote: [workbench_xhs_work_trend]` |

响应：远端 `structuredContent` 原样投影（字段名保持 snake_case，与抖音 `works.list` 一致；client `schema.ts` 按 snake_case 校验）。

### 2.6 账号作品页

```text
┌─ PluginHeader ───────────────────────────────────────────────┐
│ [账号作品] [账号总览(禁用)] [爆款仿写] [车衣爆款看板] [报表(禁用)] │
├─ tabpanel: works ────────────────────────────────────────────┤
│ ┌ AccountSidebar ┐ ┌ WorksPanel ────────────────────────────┐ │
│ │ 账号列表（头像/  │ │ KPI 行（4 卡）：作品数 / 曝光 / 涨粉 /   │ │
│ │  昵称/状态点）   │ │   封面点击率                            │ │
│ │ [+ 扫码登录]    │ │ 表头排序：发布时间 / 曝光 / 观看 / 点赞 / │ │
│ │ 行操作：探测 /  │ │   收藏 / 评论 / 分享 / 涨粉 / 平均观看 /  │ │
│ │  采集 / 删除    │ │   封面点击率（点击切 asc/desc）           │ │
│ │ 采集进度条      │ │ 表格行：封面 / 标题+类型 / 发布时间 / 8 列 │ │
│ │                │ │ 行点击 → WorkDetailModal                 │ │
│ │                │ │ Pager（10 条/页，total 来自服务端）        │ │
│ └────────────────┘ └────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────┘
```

- **左栏 `AccountSidebar`**：由 `AccountsPage.tsx` 改造——去掉页面级标题与外层间距，宽度与布局对照抖音 `AccountSidebar.tsx`；`accounts-machine.ts` 的登录 / 探测 / 采集 / 取消 / 删除 / 进度投影**全部保留**，只改呈现容器。第 2 单的 `collect.start` 结果投影（`runStatus` / `ingest` / `dailyAccepted`）在采集进度条下方以一行摘要呈现（成功 / 部分成功 / 失败 + 作品数），文案进 `locales.ts`。
- **右栏 `WorksPanel`**：`createWorksQuery<XhsWorkRow, XhsWorksSummary>`（kit `@yootun/dsh-client-workbench-machines`），`ports.list` 调 `hostAction('works.list', {accountId, sortKey→sort, order, limit: 10, offset})`；`WORKS_PAGE_SIZE = 10`；选中账号变化 → `works.load(accountId)`；采集成功 → `invalidateCache` + 重载（对照抖音 `flows.ts:140–146`）；无账号 / 未选中 → `DataState shape='rows'` 空态文案（locale）。
- **表格列**（小红书口径）：封面（`cover_url`，`WorkCover` 对照视频号同名组件的懒加载与占位）/ 标题 + 类型徽标（`note_type`：图文 / 视频）/ 发布时间（`publish_time`）/ 曝光 / 观看 / 点赞 / 收藏 / 评论 / 分享 / 涨粉 / 平均观看时长（秒）/ 封面点击率（%）。NULL 显示「—」并带缺口 tooltip（`data_gap[field].reason`），不显示 0。可排序列 = 2.2 的 10 个（标题 / 类型 / 封面不可排）。
- **`WorkDetailModal`**：顶部标题 + 类型 + 发布时间 + 原文链接（`url`，新标签）；核心数据 8 卡（曝光 / 观看 / 点赞 / 收藏 / 评论 / 分享 / 涨粉 / 平均观看时长）+ 封面点击率 1 卡；下方趋势区：指标选择（曝光 / 观看 / 点赞 / 收藏 / 分享，默认曝光）+ `LineTrendChart`（kit `line-trend.tsx`），数据来自 `work.trend` 的 `snapshots[].<metric>`，`workTrendRows` 转换；`total <= 1` 时显示「采集多天后生成趋势」提示。
- **视觉**：全部复用 kit（`PluginPageShell` / `PluginHeader` / `KpiCard` / `Pager` / `DataState` / `ChartFrame` / `ChartLegend` / `ChartTooltip`）与官方 primitives（`SegmentedTabs` / `StateDot` / `Dialog`）；CSS Modules + `--yt-*` token；不新造控件。
- **无障碍**：表格 `aria-label`、`aria-busy`（请求在途）、表头排序按钮 `aria-sort`、行点击 `aria-label`（含标题）、弹窗焦点陷阱与 Esc 关闭、图表焦点点与 hover 等价（对照抖音 `WorksPanel.tsx` / `WorkDetailModal.tsx`）。
- **文案**：全部进 `locales.ts`（中英文成对，`verify-client-ui-i18n` 门禁），键前缀 `works.*` / `sidebar.*` / `detail.*` / `tab.*`。

### 2.7 导航重组

`TabValue = 'works' | 'overview' | 'rewrite' | 'hotboard' | 'report'`，默认 `'works'`。五个顶级 tab 顺序固定：账号作品 / 账号总览 / 爆款仿写 / 车衣爆款看板 / 报表。`overview` 与 `report` 本单为**禁用占位**（`SegmentedTabs` 项 `disabled`，`title` 为「随账号总览单接入」/「随报表单接入」文案），不渲染面板。`rewrite` / `hotboard` 面板不变。`scrollAncestorToTop` 与页头浏览器状态保留。

[12 册](../../1110/12-xhs-workbench-ui-layout-parity.md) §2 第 52 行「顶级导航只能是三个页面」改为「五个页面（账号作品 / 账号总览 / 爆款仿写 / 车衣爆款看板 / 报表）」，册顶部状态行追加「2026-11-30 调整：随小红书对齐抖音 / 视频号数据通路，顶级导航由三页扩为五页，账号管理栏并入账号作品页左栏（[1130 索引](../1130/00-overview.md) 跨单约束）」。

### 2.8 kit 上移 `LineTrendChart`

新文件 `packages/dsh-client-ui-kit/src/line-trend.tsx`：从抖音 `charts.tsx` 原样迁移 `LineRow` / `LineTrendChart` / `useMeasuredWidth` / `workTrendRows` / `accountTrendRows`（后两个的 `TrendPoint` 入参类型改为 kit 内定义的最小结构 `{day: string; value: number | null}`，不再依赖插件 `schema.ts`）；样式如需独立文件则 `line-trend.module.css`，否则复用 `chart-frame.module.css`；`index.ts` 导出五个符号。抖音 `charts.tsx` 删除这五个定义改 `import ... from '@yootun/dsh-client-ui-kit'`，`DistributionBars` / `GenderRing` 留在插件内；抖音 `WorkDetailModal.tsx:20` 与 `OverviewPage.tsx` / `AnalysisPage.tsx` 中对这五个符号的 import 改到 kit。kit 的 `verify-*` 门禁、类型检查、抖音与视频号 `pnpm --filter ... test` 与 `build` 必须通过。

### 2.9 稳定错误码

服务端：`VALIDATION_ERROR`、`ACCOUNT_NOT_FOUND`、`ACCOUNT_DELETED`、`WORK_NOT_FOUND`（新增，抖音同名）。设备端 `errors.ts` `SERVER_COLLECT_ERROR_CODE_VALUES` 补 `WORK_NOT_FOUND`；client 空态 / 缺口文案走 locale。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `src/tools_dofe/services/xhs_operation/collect_queries.py` | 新增 | 是 | 2.2–2.4 |
| tools.dofe.ai | `mcp/domains/xhs_operation/{schemas,server}.py` | +3 源能力 + Input DTO | 是 | 2.1 |
| tools.dofe.ai | `mcp/capabilities.py`、`service_policies.py`、`mcp/service_taxonomy.json`（legacy） | 35→38；manifest +3 读；policy +3；taxonomy `content.xhs-ingestion` +3 | 是 | 契约不变式 |
| tools.dofe.ai | `mcp/domains/yootun/{registry,policies}.py`、`service_taxonomy.json`、`workbench/server.py` | 108→111、149→152、+3 读、+3 门面 | 是 | 契约不变式 |
| tools.dofe.ai | 两份 snapshot / golden / `export_service_catalog_snapshot.py` 基线 / 计数测试 | 同步 | 是 | 第 2 单实证的契约强制项 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md` | §4.1 29→32、§4.1.1 +3、§8/§11 计数 | 是 | 契约文档 |
| tools.dofe.ai | `tests/xhs_operation/test_collect_queries.py`、`tests/yootun/test_workbench_xhs.py` | 新增 / 追加 | 是 | 附录 B |
| docker-helm.dofe.ai | — | 不改 | 否 | 读工具，无新路由 / 队列 / env |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/{handlers,route,errors}.ts` + 测试 | 三 action、`ACTION_TOOL_MAP`、错误码 | 是 | 2.5 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/**` | 2.6 全部 | 是 | 本单主体 |
| yootun-agent | `yootun/packages/dsh-client-ui-kit/src/{line-trend.tsx,index.ts}` | 上移 | 是 | 2.8 |
| yootun-agent | `yootun/plugins/dsh-douyin-workbench/src/client/{charts,WorkDetailModal,OverviewPage,AnalysisPage}.tsx` | 改 import | 是 | 2.8 |
| yootun-agent | `yootun/docs/1110/12-xhs-workbench-ui-layout-parity.md` | §2 修订 + 顶部标注 | 是 | 2.7 |
| yootun-agent | `yootun/plugins/dsh-wx-channels-workbench/**` | 不改 | 否 | 视频号多系列折线留第 4 单 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文 + 1130 索引） | 2026-11-30 | `main` | 首版建单；同日按开发与 review 结果回填（12 册修订随 yootun feat 分支） |
| tools 合入 `dev` | 2026-12-01 | `feat/xhs-work-list` → `dev`（基于第 2 单分支） | 开发 + review 修复完成（2026-11-30，两次本地提交；review 0 P0 / 0 P1 / 2 P2 已补）；2026-12-01 快进合入 `dev`，其后已推送，本地联调通过，见 [验收记录](../01-local-acceptance-20261201.md) |
| docker-helm 部署测试环境 | | — | 不涉及 |
| yootun-agent 合入 `main` | 2026-12-01 | `feat/xhs-work-list` → `main`（基于第 2 单分支） | 开发 + review 修复完成（2026-11-30，两次本地提交；review 2 P1 阻塞 + 8 P2，P1 已修复并复验通过，2026-11-30）；2026-12-01 修复本单引入的一处回归：折线图上移 kit 时四个样式类名与共享报表包撞名、触发报表包样式隔离守卫（kit 类名加 `lt` 前缀）；本单既有的 `partial` 终态通知条与摘要行口径不一致已随第 4 单修复轮对齐；2026-12-01 快进合入 `main`，其后已推送，本地联调通过，见 [验收记录](../01-local-acceptance-20261201.md) |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见 5.2 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本） |

## 5. 验收

### 5.1 自动验收（开发侧执行）

- [x] tools：`uv run pytest tests/xhs_operation/ tests/yootun/ -q` 全绿（111 / 152 / 38 计数）；`ruff src tests` 与基线一致；真实 FastMCP `tools/list` 核对 3 个新工具 `inputSchema`。
- [x] yootun-agent kit：`pnpm --filter @yootun/dsh-client-ui-kit test`、`build`、kit 的 `verify-*` 门禁通过。
- [x] yootun-agent 抖音：`pnpm --filter @yootun/dsh-douyin-workbench test`、`build` 通过（import 改动零行为变化）。
- [x] yootun-agent xhs：`pnpm --filter @yootun/dsh-xhs-workbench test`（含 vitest 新用例）、`node yootun/scripts/typecheck-tests.mjs --package dsh-xhs-workbench`、`build`、`pnpm run lint`、`verify-client-ui-i18n`（经 `build` / 门禁）通过。
- [ ] `pnpm run build`（含 `build:check`）与 `pnpm run test:docs` 通过。
- [x] `host.test.ts` 对账：`ACTION_TOOL_MAP` 新增三 action 的工具名在 2.1 清单内。

### 5.2 真机验收（用户执行）

验收记录：2026-12-07 用户确认真机验证通过（版本 `0.2.3-alpha.3.4`）。

| # | 步骤 | 预期 |
|---|---|---|
| W1 | 进入小红书工作台 | 默认落在「账号作品」；五个 tab 顺序正确且全部可用（账号总览随第 4 单、报表随第 6 单解禁） |
| W2 | 左栏有第 2 单已扫码账号 | 头像 / 昵称 / 状态点；点「采集」进度条与摘要正常；采集完成后右栏自动刷新 |
| W3 | 右栏 KPI 四卡 | 作品数 = 第 2 单 `expectedWorkCount`；曝光 / 涨粉 / 封面点击率为聚合值 |
| W4 | 点「曝光」表头两次 | 第一次降序、第二次升序；URL 不变、请求带 `sort=imp_count&order=asc`；NULL 行排最后 |
| W5 | 翻到第 2 页 | `offset=10`；Pager 禁用态正确；total 不变 |
| W6 | 点任一行 | 弹窗显示标题 / 类型 / 发布时间 / 9 张指标卡；趋势区默认曝光折线（首采 1 个点时显示提示） |
| W7 | 切换趋势指标到「点赞」 | 折线重绘，tooltip 正确 |
| W8 | 切到「爆款仿写」「车衣爆款看板」 | 页面与第 2 单前一致，无回归 |
| W9 | 明暗主题、三档宽度（1280 / 1024 / 768） | 左栏在窄宽度下折叠为顶部账号选择器（对照抖音）；无溢出、无截断异常 |

### 5.3 本地联调记录

- 开发（2026-11-30）：两仓由 Claude Code（claude-opus-5-5，effort high）并行开发。tools 26 文件 +1136/−87（`collect_queries.py`、源 route 3、Workbench 门面 3、注册与两份 snapshot 同步、服务层 11 用例 + 门面 3 用例）；yootun 41 文件 +3105/−758（kit `line-trend.tsx` 上移 + 5 用例、抖音 9 文件改 import 与清理零引用 CSS、Host 3 action + `ACTION_TOOL_MAP`、client `AccountSidebar` / `WorksPanel` / `WorkDetailModal` / `WorkCover` / `flows` / `schema` / `use-workbench-page` / `workbench-ui`、五 tab 导航、12 册 §2 修订）。
- review（2026-11-30，两仓各一轮，独立 Claude Code 只读审查）：
  - tools：0 P0 / 0 P1 / 2 P2，3 条自报偏差全部成立（`work_trend` 加作品存在性校验按本文 §2.4、summary 聚合 6 列多一个 `view_count`、文档陈旧计数 139→152 收敛）。P2-1 主排序键为 NULL 的用例、P2-2 并列 `work_id` 兜底用例已补。修复后 13 passed。
  - yootun：**2 P1 阻塞 + 8 P2**，9 条自报偏差核实（偏差 1「抖音 OverviewPage 未改」与偏差 3「表格 12 列」暴露本文两处笔误：§2.8 误列 OverviewPage、§2.6 布局图「8 列」应为 9 数值列）。P1-1 / P1-2 同一根因：`accounts-machine.ts` 的 `settleCollectTerminal` 直接 `setState({ collect: null })`，终态帧（含 Host 返回的 `result`）从不进入投影 → 「采集完成后右栏自动刷新」与「左栏采集摘要行」两个真实功能失效；旧测试因 mock 让 `collect.start` 直接返回 completed 而假绿。修法：`AccountsSnapshot` 新增 `lastCollect` 持久槽（终态投影保留到下次采集开始），`use-workbench-page` 失效判定改为消费 `lastCollect`（仅 completed / partial 触发），`AccountSidebar` 摘要改为纯派生；新增 `xhs-collect-settle.test.tsx` 走真实 `collect.status` 轮询链路（fake timers）。P2 必修（`handlers.ts` 头注释 31→34、`locales.ts` 删三死键）与顺手三条（`rel` 加 `noopener`、删 `disabledHintKeyOf` 死导出、`SERVER_COLLECT ∩ STABLE` 三码对账用例）已修；可延后四条（禁用 tab `aria-disabled`、排序端到端参数断言、趋势失败态、官方件 disabled 支持）记录于此。修复后 node --test 14 文件全过 + vitest 56 passed；独立复验进行中。
- 开发侧验证（2026-11-30）：tools `pytest tests/xhs_operation/ tests/yootun/ tests/mcp/` 1611 passed；`WORKBENCH_TOOLS` 111；真实 FastMCP `tools/list` 核对 3 个新工具 `inputSchema`。yootun kit 94 passed / 抖音 178 passed / 小红书 56 passed；typecheck 0 错误；三包 build 过；lint 过。
- 真机确认（2026-12-07，版本 `0.2.3-alpha.3.4`）：用户确认小红书工作台未发现问题，覆盖 W1–W9、`type=2` 是否为视频（R5）与 `page_size=50` 是否被接口接受（R9）；未逐项记录取证结果。
- 本地联调（2026-12-01）：`works.list`、`work.get`、`work.trend` 真实链路通过，Host 投影与直连 MCP 逐字段一致；页面侧 W1–W7、W9 经 Playwright 截图验收通过。验收中发现并修复三处与抖音、视频号的布局走样：tab 行限宽导致「车衣爆款看板」折行、作品表格区域未固定高度（现为 60vh）、详情弹层未覆盖官方 Modal 的 380px 默认宽度（现为 1080px），详见 [验收记录](../01-local-acceptance-20261201.md)。

## 附录 A：逐文件规格

### A1 tools.dofe.ai（分支 `feat/xhs-work-list`，基于 `feat/xhs-collect-ingest`）

| 文件 | 规格 |
|---|---|
| `services/xhs_operation/collect_queries.py` | `_SORTABLE_FIELDS`（10）；`list_works`（2.2：过滤集合 F、聚合一行 `select(func.count(), func.sum(imp), func.sum(fans), func.sum(rate × imp), func.sum(case(rate IS NOT NULL, imp)))`、`gap_count`、`ORDER BY`、`OFFSET/LIMIT`、`int()` 收敛）；`get_work`（2.3：`work` + `latest_snapshot` 按 `day DESC LIMIT 1`）；`work_trend`（2.4） |
| `mcp/domains/xhs_operation/schemas.py` | `XhsWorkListInput` / `XhsWorkGetInput` / `XhsWorkTrendInput`（CamelModel） |
| `mcp/domains/xhs_operation/server.py` | 3 个 `xhs_operation_work_*` 函数 + `add_tool`，`with_db` 直调服务层 |
| `mcp/domains/yootun/workbench/server.py` | 3 个 `workbench_xhs_work_*` 门面 + `_IMPLEMENTED_TOOLS` + `_TOOL_FUNCTIONS`；章节注释 29→32 |
| 注册四处 + 两份 snapshot + golden | 同第 2 单模式 |
| `docs/1116/yootun-mcp.md` | §4.1 +3 行、§4.1.1 +3、计数 |
| `tests/xhs_operation/test_collect_queries.py` | B 的 T1–T6 |
| `tests/yootun/test_workbench_xhs.py` | +3 门面用例 |

### A2 yootun-agent（分支 `feat/xhs-work-list`，基于 `feat/xhs-collect-ingest`）

| 文件 | 规格 |
|---|---|
| `packages/dsh-client-ui-kit/src/line-trend.tsx`（新） | 2.8 |
| `packages/dsh-client-ui-kit/src/index.ts` | +5 导出 |
| `plugins/dsh-douyin-workbench/src/client/charts.tsx` | 删 5 个定义改 import；保留 `DistributionBars` / `GenderRing` |
| `plugins/dsh-douyin-workbench/src/client/{WorkDetailModal,OverviewPage,AnalysisPage}.tsx` | import 改到 kit |
| `plugins/dsh-xhs-workbench/src/handlers.ts` | `works.list` / `work.get` / `work.trend`：校验 args → `deps.workbench.callTool(XHS_CALLER, 'xhs', 'workbench_xhs_work_*', args, signal)` → `structuredContent` 原样返回；`XHS_TOOL_UNAVAILABLE` / 服务端信封经 `safeCode` |
| `plugins/dsh-xhs-workbench/src/route.ts` | `ACTION_SCHEMAS` +3；`ACTION_TOOL_MAP` +3；docstring 计数 |
| `plugins/dsh-xhs-workbench/src/errors.ts` | `SERVER_COLLECT_ERROR_CODE_VALUES` +`WORK_NOT_FOUND` |
| `plugins/dsh-xhs-workbench/src/client/schema.ts`（新） | zod（或仓库既有校验方式，对照抖音 `schema.ts`）：`WorkRow` / `WorksSummary` / `WorksPage` / `WorkDetail` / `WorkTrend` 响应校验，snake_case 字段 |
| `plugins/dsh-xhs-workbench/src/client/AccountSidebar.tsx`（新，由 `AccountsPage.tsx` 改造） | 2.6 左栏；`AccountsPage.tsx` 删除 |
| `plugins/dsh-xhs-workbench/src/client/WorksPanel.tsx`（新） | 2.6 右栏；`WORKS_PAGE_SIZE = 10`；`WorkColumn` 定义 10 列与可排序标记 |
| `plugins/dsh-xhs-workbench/src/client/WorkDetailModal.tsx`（新） | 2.6 弹窗；趋势区用 kit `LineTrendChart` + `workTrendRows` |
| `plugins/dsh-xhs-workbench/src/client/WorkCover.tsx`（新） | 对照视频号同名组件 |
| `plugins/dsh-xhs-workbench/src/client/flows.ts`（新） | `createXhsFlows(deps)`：`works = createWorksQuery<XhsWorkRow, XhsWorksSummary>`；`loadWorks` / `changeWorksSort` / `changeWorksPage`；采集成功后 `invalidateCache` + 重载 |
| `plugins/dsh-xhs-workbench/src/client/use-workbench-page.tsx`（新） | 页面级 hook：tab / 选中账号 / works 状态 / 弹窗状态 / toast；对照抖音同名文件裁剪 |
| `plugins/dsh-xhs-workbench/src/client/workbench-ui.ts`（新） | `TabValue` 五值、`TAB_ITEMS`、`initialWorkbenchUi` / `workbenchReducer`（对照抖音裁剪） |
| `plugins/dsh-xhs-workbench/src/client/WorkbenchPage.tsx` | 导航重组（2.7）；`tab === 'works'` 渲染左栏 + 右栏 |
| `plugins/dsh-xhs-workbench/src/client/api.ts` | 无需改（`hostAction` 已通用）；若 `SYNC_PROBE_ACTION_TIMEOUTS_MS` 之外需加超时则加 |
| `plugins/dsh-xhs-workbench/src/client/{format,locales}.ts`、`workbench.module.css` | 格式化函数（秒 / 百分比 / 缺口文案）、中英文文案、布局样式 |
| `plugins/dsh-xhs-workbench/src/client/index.ts` | 导出更新 |
| `plugins/dsh-xhs-workbench/tests/**` | `host.test.ts` +3 action 对账；vitest：`WorksPanel` 渲染 / 排序点击 / 空态 / NULL 显示「—」、`WorkDetailModal` 趋势 0 / 1 / 多点、`WorkbenchPage` 五 tab 与默认 tab、禁用 tab |
| `yootun/docs/1110/12-xhs-workbench-ui-layout-parity.md` | 2.7 |

## 附录 B：测试矩阵

| # | 层 | 被测行为 | 文件 |
|---|---|---|---|
| T1 | tools | `list_works` 排序枚举拒绝 / offset 无 limit 拒绝 / 账号不存在 | `tests/xhs_operation/test_collect_queries.py` |
| T2 | tools | `list_works` 默认排序 desc + NULLS LAST + 并列稳定 | 同上 |
| T3 | tools | `list_works` summary 聚合（SUM / 加权封面点击率 / gap_count）与分页 total 不变 | 同上 |
| T4 | tools | `includeNotInList` 过滤 | 同上 |
| T5 | tools | `get_work` 存在 / `WORK_NOT_FOUND` / `latest_snapshot` 取最近 day | 同上 |
| T6 | tools | `work_trend` 按 day 升序 / 空 / `WORK_NOT_FOUND` | 同上 |
| T7 | tools 契约 | 111 / 152 / 38；门面 3 工具 | `tests/yootun/*` |
| T8 | kit | `LineTrendChart` 渲染 / `workTrendRows` 转换 / `useMeasuredWidth` | kit tests |
| T9 | 抖音回归 | import 改动后 test + build | 既有 |
| T10 | xhs Host | 三 action 调用与 `ACTION_TOOL_MAP` 对账 | `tests/host.test.ts` |
| T11 | xhs client | `WorksPanel` / `WorkDetailModal` / `WorkbenchPage` | vitest |
| T12 | 真机 | 5.2 W1–W9 | 人工 |
