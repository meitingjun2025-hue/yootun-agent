# xhs-账号总览页实施单（account_overview / accounts_overview / fans_profile_get）

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-11-30 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 前置：[xhs-collect-ingest.md](xhs-collect-ingest.md)（日度表）、[xhs-work-list.md](xhs-work-list.md)（kit 折线上移、五 tab 导航）

## 0. 背景与目标

### 0.1 现状

- 第 2 单已把账号日度（`xhs_operation_account_metric_daily`，18 列）、粉丝日度（`xhs_operation_fans_daily`，`fans_count` / `rise_fans_count` / `leave_fans_count`）与粉丝画像（`xhs_operation_fans_profile`，性别 / 年龄 / 城市 / 兴趣）入库；Workbench 面没有查询工具。
- 第 3 单已把导航重组为五 tab，「账号总览」当前为禁用占位。
- 视频号的账号总览页（[OverviewPage.tsx](../../../plugins/dsh-wx-channels-workbench/src/client/OverviewPage.tsx)）是「窗口筛选条 + 多账号汇总 KPI 行 + 粉丝总数趋势折线 + 账号表格 + 单账号下钻（指标卡 / 粉丝趋势 / 画像）」，数据来自 `accounts_overview` 与 `fans_profile_get` 两个 action；服务端 `account_overview` / `accounts_overview` 的窗口块（`totals` / `daysObserved` / `daysExpected` / `rowAvailability`）、合计趋势（`trendDaily`）与账号集合解析已稳定运行。

### 0.2 目标

tools 新增 `account_overview` / `accounts_overview` / `fans_profile_get` 三个读工具（源 route + Workbench 门面）；本仓 Host 两 action（`overview.accounts` / `fans.profile.get`，与视频号同名）；client 新增 `OverviewPage`（由禁用占位接入），视觉复用视频号：kit 组件 + 视频号 `charts.tsx` 的画像图表上移 kit。

### 0.3 与视频号的同构与差异

| 项 | 视频号 | 小红书（本单） | 依据 |
|---|---|---|---|
| 工具清单 | `account_overview` / `accounts_overview` / `fans_profile_get` | 同左 | 1130 索引原写 `account_trend`（抖音名）；小红书日度表与视频号同构（分表 + 窗口块），逐日序列已含在 `fans_trend.daily`，不需要独立的 `account_trend`，改为对齐视频号 |
| 窗口 | `yesterday`（2 天，首日环比）/ `last_7d` / `last_30d` / `custom` | 同左；`latest_completed_day()` = 今天(Asia/Shanghai) − 1 | 抖音 / 视频号同口径 |
| `metrics.totals` | 计数列逐行累加（缺失不补 0） | 15 个计数列累加；**3 个比率列加权**（`avg_view_time_s` 按 `view_count`、`cover_click_rate_pct` 按 `imp_count`、`video_full_view_rate_pct` 按 `view_count`），不直接求和 | 第 3 单 `work_list.summary.cover_click_rate_pct` 已用曝光加权，口径一致 |
| `fans_trend` | `follower_add_count` / `follower_reduce_count` / `follower_net_count` + `followerTotalCount` + `daily[]` | `rise_fans_count` / `leave_fans_count` / `net_rise_fans_count`（可负）+ `followerTotalCount`（窗口内最新非空 `fans_count`）+ `daily[]` | 字段名按小红书表 |
| 排序键 | `play` / `like` / `net_fans` / `followers` / `works` | `imp` / `view` / `like` / `net_fans` / `followers` / `works` | 多一个 `view`（小红书曝光与观看是两个独立指标） |
| 画像 | 五维（含 `device`） | 四维（`gender` / `age` / `city` / `interest`） | 第 2 单 `fans_portrait_new` 只有四维 |
| 图表 | `charts.tsx`：`LineTrendChart`（多系列）/ `DonutChart` / `ColumnChart` / `RankBars` | 本单把 `DonutChart` / `ColumnChart` / `RankBars` 上移 kit（第 3 单已上移抖音单系列 `LineTrendChart`）；视频号多系列 `LineTrendChart` 仍留插件 | 小红书总览页只需要单系列粉丝趋势 + 三种画像图 |

## 1. 范围

做：

- **tools.dofe.ai**：`services/xhs_operation/collect_overview.py`（窗口解析 / 账号集合解析 / 行查询 / 窗口块 / 加权比率 / 合计趋势 / 三工具服务层）；源 route 与 Workbench 门面各 3 个读工具；注册 / 策略 / taxonomy / 两份 snapshot / golden 同步（111→114、152→155、38→41）；契约文档；测试。
- **yootun-agent Host**：`handlers.ts` 两 action（`overview.accounts` / `fans.profile.get`）、`route.ts` 的 `ACTION_SCHEMAS` + `ACTION_TOOL_MAP`；测试。
- **yootun-agent client**：`OverviewPage.tsx`、`charts` 消费 kit、`schema.ts` 扩展、`flows.ts` / `use-workbench-page.tsx` / `workbench-ui.ts` 扩展（`overview` tab 激活、筛选状态）、`format.ts` / `locales.ts` / `workbench.module.css`；`WorkbenchPage.tsx` 把 `overview` 从禁用占位接入页面。
- **yootun-agent kit**：`packages/dsh-client-ui-kit/src/{portrait-charts.tsx}`（从视频号 `charts.tsx` 上移 `DonutChart` / `ColumnChart` / `RankBars`）+ `index.ts` 导出；视频号 `charts.tsx` 删除上移部分改 import，`OverviewPage.tsx` 的 import 改到 kit。

不做：

- 不做自定义窗口的日历控件（`custom` 窗口用两个原生 date input，对照视频号）；
- 不做导出（抖音 `overview_export` / `analysis_export`）、账号诊断（抖音 `account_analysis`）、AI 分析；
- 不上移视频号多系列 `LineTrendChart`（无第三个消费者）；
- 不改第 2 单表结构、入库链路、第 3 单账号作品页。

## 2. 契约增量

### 2.1 工具清单

| # | Workbench 门面 | 源能力 | 读/写 | 用途 |
|---|---|---|---|---|
| 1 | `workbench_xhs_account_overview` | `xhs_operation_account_overview` | 读 | 单账号窗口块 + 粉丝趋势逐日 + 最新画像 |
| 2 | `workbench_xhs_accounts_overview` | `xhs_operation_accounts_overview` | 读 | 多账号汇总 KPI + 逐账号行 + 合计趋势 |
| 3 | `workbench_xhs_fans_profile_get` | `xhs_operation_fans_profile_get` | 读 | 单账号最新画像 |

### 2.2 窗口与账号集合解析（与视频号逐条同构）

- `_WINDOW_SIZES = {yesterday: 2, last_7d: 7, last_30d: 30}`；`custom` 需 `fromDay` / `toDay`（`YYYY-MM-DD`），`toDay - fromDay + 1 ≤ 92`（`MAX_DAILY_WINDOW_DAYS` 同视频号取值），否则 `INVALID_TIME_WINDOW`。
- `end_day = latest_completed_day()`（今天 Asia/Shanghai − 1）；`start_day = end_day − (size − 1)`；`custom` 时 `toDay` 不得晚于 `end_day`（未来日无数据 → `INVALID_TIME_WINDOW`）。
- 账号集合：`accountIds` 缺省 / 空列表 → 全部未删除账号；显式点名 → 整体校验，任一不存在 / 已删除 → `ACCOUNT_NOT_FOUND` / `ACCOUNT_DELETED`；`sessionStatus` 叠加过滤。
- 合计趋势窗口 `max(窗口天数, 7)`，以窗口末日为锚。

### 2.3 `account_overview`

入参（`XhsAccountOverviewInput`）：`accountId: XhsAccountId`、`window: Literal["yesterday","last_7d","last_30d","custom"]`、`fromDay: str|None`、`toDay: str|None`。

出参：

```text
{
  "window": str,
  "metrics": {
    "window": {"startDay", "endDay"},
    "totals": {imp_count, view_count, like_count, collect_count, comment_count, share_count,
               danmaku_count, quote_count, rise_fans_count, loss_fans_count, net_rise_fans_count,
               publish_note_num, publish_normal_note_num, publish_video_note_num, home_view_count,
               avg_view_time_s, cover_click_rate_pct, video_full_view_rate_pct},   # 15 计数累加 + 3 比率加权；全缺键不出现
    "daysObserved": int, "daysExpected": int,
    "rowAvailability": "ok" | "partial" | "no_data"
  },
  "fans_trend": {
    "window": {...}, "totals": {rise_fans_count, leave_fans_count, net_rise_fans_count},
    "followerTotalCount": int|null,       # 窗口内最新非空 fans_count
    "daysObserved", "daysExpected", "rowAvailability",
    "daily": [{"day", "fans_count", "net_rise_fans_count"}]   # 窗口逐日，缺失日不出行
  },
  "fans_profile": {account_id, day, gender[], age[], city[], interest[], captured_at} | null,   # 最新 day
  "availability": {"account_metrics", "fans_trend", "fans_profile": "ok" | "no_data"}
}
```

`yesterday` 窗口的 `totals` 为末日单日值，另带 `previousTotals`（首日单日）供环比（同视频号 P1-2 修正）。

比率加权：`avg_view_time_s = SUM(avg × view) / SUM(view WHERE avg IS NOT NULL)`，分母用 `case((avg IS NOT NULL), view)` 限定同一行集合；`cover_click_rate_pct` 按 `imp_count`；`video_full_view_rate_pct` 按 `view_count`。`round(float(...), 2)`；分母为 0 / NULL → 键不出现。

### 2.4 `accounts_overview`

入参（`XhsAccountsOverviewInput`）：`accountIds: list[XhsAccountId](≤100)|None`、`window`、`fromDay`、`toDay`、`sort: Literal["imp","view","like","net_fans","followers","works"] = "imp"`、`sessionStatus: Literal["ok","expired","unknown"]|None`。

规则：`yesterday` 一律按末日单日处理（不返回 `previousTotals`）；性能同视频号——日表一次 `account_id IN (...)` 查询覆盖 `min(window_start, trend_start)..window_end`，内存分组后分别聚合，不逐账号循环查询；`work_count` 为窗口内 `publish_time` 落在窗口的作品数（有记录回填 0 是真实值，无记录不出现键）。

出参：

```text
{
  "window": str,
  "summary": {
    "accountCount": int, "accountTotal": int,
    "window": {startDay, endDay},
    "totals": {…15 计数求和 + 3 比率按账号重新加权…, work_count},
    "fans_totals": {rise_fans_count, leave_fans_count, net_rise_fans_count},
    "followerTotalCount": int|null,          # 各账号 followerTotalCount 之和；账号窗口内无 fans_count 时回退账号表 fan_count（同视频号），该回退值参与求和与 followers 排序
    "trendWindow": {startDay, endDay},
    "trendDaily": [{"day", "fans_count": int|null}],   # 各账号当日 fans_count 非空值之和；当日全缺为 null；行数 = 趋势天数
    "daysObserved": {"account_metrics", "fans_trend"}
  },
  "accounts": [{account_id, nickname, avatar, red_id, session_status, follower_total_count,
                metrics{totals, daysObserved, daysExpected, rowAvailability},
                fans_trend{totals, followerTotalCount, daysObserved, daysExpected, rowAvailability}}],
  "availability": {"account_metrics", "fans_trend"}
}
```

排序：`sort_key is None` 的行排最后；`-key` 降序；`account_id` 升序兜底。

### 2.5 `fans_profile_get`

入参：`accountId`。出参：`{"account_id", "fans_profile": {...同 2.3...} | null, "availability": "ok" | "no_data"}`。无画像返回 `no_data`，不造空分布。

### 2.6 Host action

| action | 入参 schema | 绑定 |
|---|---|---|
| `overview.accounts` | `accountId: string(128)`、`window: string(16)`、`fromDay: string(10)`、`toDay: string(10)`、`sort: string(16)`、`sessionStatus: string(16)` | `remote: [workbench_xhs_accounts_overview]` |
| `fans.profile.get` | `accountId` | `remote: [workbench_xhs_fans_profile_get]` |

`accountId` 非空时透传给 `accountIds: [accountId]`（单账号模式，与视频号 `requestArgsOf` 一致）。

### 2.7 总览页（对照视频号 `OverviewPage.tsx`）

```text
┌ tabpanel: overview ───────────────────────────────────────────────┐
│ FilterBar：窗口（昨日 / 近 7 天 / 近 30 天 / 自定义 → 两个 date input）│
│            排序（曝光 / 观看 / 点赞 / 净增粉 / 粉丝数 / 作品数）      │
├ 多账号汇总 KPI 行（summary.totals / fans_totals）：                    │
│   曝光 / 观看 / 点赞 / 收藏 / 净增粉 / 粉丝总数（6 卡）               │
├ ChartFrame：粉丝总数趋势折线（summary.trendDaily，kit LineTrendChart）│
├ DataCard：账号表格                                                  │
│   账号（头像 / 昵称）/ 粉丝数 / 曝光 / 观看 / 涨粉 / 作品数 / 可用度  │
│   行点击 → 单账号下钻                                               │
├ 单账号下钻（选中后展开，对照视频号）：                               │
│   KPI 行：窗口 metrics.totals 全部 18 项（15 计数 + 3 比率）         │
│   ChartFrame：粉丝总数趋势（fans_trend.daily）                      │
│   画像三图（fans_profile）：性别 DonutChart / 年龄 ColumnChart /     │
│   城市 RankBars + 兴趣 RankBars                                    │
└────────────────────────────────────────────────────────────────────┘
```

- **数据流**：`overview.accounts` 一次取多账号 + 合计趋势；选中账号后 `fans.profile.get` 取画像（单账号的 `fans_trend.daily` 由 `account_overview` 提供——**Host 层 `overview.accounts` 在 `accountId` 非空时额外并发调 `workbench_xhs_account_overview` 取 `fans_trend.daily`**，合并进响应的 `accountDetail` 字段；避免 client 发两次请求）。
- **可用度**：`rowAvailability` 为 `no_data` 时该块显示「未采集」空态（kit `DataState`），`partial` 时 footnote 显示 `daysObserved / daysExpected`。
- **NULL**：KPI 卡对缺失键显示「—」（`formatCount(null)`），不显示 0。
- **视觉**：kit `FilterBar` / `KpiCard` / `ChartFrame` / `ChartLegend` / `ChartTooltip` / `DataCard` / `DataState` + 上移后的 `LineTrendChart` / `DonutChart` / `ColumnChart` / `RankBars`；CSS Modules + `--yt-*` token。
- **无障碍**：表格 `aria-label`、行点击 `aria-label`（含昵称）、图表 focus 与 hover 等价、筛选控件 `aria-label`。
- **文案**：`locales.ts` 中英文成对，键前缀 `overview.*`。

### 2.8 kit 上移画像图表

新文件 `packages/dsh-client-ui-kit/src/portrait-charts.tsx`：从视频号 `charts.tsx` 原样迁移 `DonutChart` / `ColumnChart` / `RankBars` 及其入参类型（`slices` 的最小结构在 kit 内定义，不依赖视频号 `schema.ts`）；`index.ts` 导出。视频号 `charts.tsx` 删除这三个定义改 import，`OverviewPage.tsx` 的 import 改到 kit；视频号多系列 `LineTrendChart` 留在插件内不动。视频号 `pnpm --filter @yootun/dsh-wx-channels-workbench test` + `build` 必须通过。

### 2.9 稳定错误码

服务端：`VALIDATION_ERROR`、`INVALID_TIME_WINDOW`、`INVALID_SORT`、`ACCOUNT_NOT_FOUND`、`ACCOUNT_DELETED`、`TOO_MANY_ACCOUNTS`（视频号同名）。`TOO_MANY_ACCOUNTS` 有两道拦截：MCP 路径上 DTO `accountIds` 的 `max_length=100` 先拦为 `VALIDATION_ERROR`，服务层 `_resolve_overview_accounts` 的同名码只在直接调用（第 5 单报表复用）时生效。设备端 `errors.ts` `SERVER_COLLECT_ERROR_CODE_VALUES` +`INVALID_TIME_WINDOW` / `INVALID_SORT`。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `services/xhs_operation/collect_overview.py` | 新增 | 是 | 2.2–2.5 |
| tools.dofe.ai | `mcp/domains/xhs_operation/{schemas,server}.py` | +3 源能力 + DTO | 是 | 2.1 |
| tools.dofe.ai | 注册四处 + 两份 snapshot + golden + 计数测试 | 114 / 155 / 41 | 是 | 契约不变式（第 2、3 单同模式） |
| tools.dofe.ai | `docs/1116/yootun-mcp.md` | §4.1 32→35、§4.1.1 +3、§8/§11 | 是 | 契约文档 |
| tools.dofe.ai | `tests/xhs_operation/test_collect_overview.py`、`tests/yootun/test_workbench_xhs.py` | 新增 / 追加 | 是 | 附录 B |
| docker-helm.dofe.ai | — | 不改 | 否 | 读工具 |
| yootun-agent | `plugins/dsh-xhs-workbench/src/{handlers,route,errors}.ts` + 测试 | 两 action、`ACTION_TOOL_MAP` | 是 | 2.6 |
| yootun-agent | `plugins/dsh-xhs-workbench/src/client/**` | 2.7 全部 + `WorkbenchPage.tsx` 接入 `overview` tab | 是 | 本单主体 |
| yootun-agent | `packages/dsh-client-ui-kit/src/{portrait-charts.tsx,index.ts}` | 上移 | 是 | 2.8 |
| yootun-agent | `plugins/dsh-wx-channels-workbench/src/client/{charts,OverviewPage}.tsx` | 改 import | 是 | 2.8 |
| yootun-agent | `plugins/dsh-douyin-workbench/**` | 不改 | 否 | 抖音总览页有自己的图表，本单不触碰 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文 + 1130 索引） | 2026-11-30 | `main` | 首版建单 |
| tools 合入 `dev` | 2026-12-01 | `feat/xhs-accounts-overview` → `dev`（基于第 3 单分支） | 开发 + review 修复完成（2026-11-30，两次本地提交；review 0 P0 / 0 P1 / 9 P2，必修 3 + 顺手 3 已修、文档 2 已回填、延后 1）；2026-12-01 快进合入 `dev`，其后已推送，本地联调通过，见 [验收记录](../01-local-acceptance-20261201.md) |
| docker-helm 部署测试环境 | | — | 不涉及 |
| yootun-agent 合入 `main` | 2026-12-01 | `feat/xhs-accounts-overview` → `main`（基于第 3 单分支） | 开发完成（worktree 并行开发，2026-11-30 至 12-01）；rebase 到第 3 单分支头后独立 review 0 P0 / 0 P1 / 2 P2：头注释计数已修，竞态守卫 / 缓存命中 / yesterday 环比三个行为用例已补；rebase 整合（禁用 tab、稳定码例外对账五码）经独立复核正当；2026-12-01 快进合入 `main`，其后已推送，本地联调通过，见 [验收记录](../01-local-acceptance-20261201.md) |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见 5.2 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本） |

## 5. 验收

### 5.1 自动验收（开发侧执行）

- [x] tools：`uv run pytest tests/xhs_operation/ tests/yootun/ -q` 全绿（114 / 155 / 41）；`ruff src tests` 与基线一致；真实 FastMCP `tools/list` 核对 3 个新工具 `inputSchema`。
- [ ] yootun-agent kit：`pnpm --filter @yootun/dsh-client-ui-kit test`、`build` 通过。
- [ ] yootun-agent 视频号：`pnpm --filter @yootun/dsh-wx-channels-workbench test`、`build` 通过（import 改动零行为变化）。
- [ ] yootun-agent 小红书：`pnpm --filter @yootun/dsh-xhs-workbench test`、typecheck、`build`、`pnpm run lint`、`pnpm run build`、`pnpm run test:docs` 通过。
- [x] `host.test.ts` 对账：`ACTION_TOOL_MAP` 新增两 action 的工具名在 2.1 清单内。

### 5.2 真机验收（用户执行）

验收记录：2026-12-07 用户确认真机验证通过（版本 `0.2.3-alpha.3.4`）。

| # | 步骤 | 预期 |
|---|---|---|
| O1 | 进入「账号总览」tab（不再禁用） | 默认 `last_7d`；汇总 KPI 六卡有值（第 2 单采集 ≥1 次后）|
| O2 | 切窗口到「昨日」 | KPI 变为单日值；有环比 footnote |
| O3 | 切「自定义」选 2026-11-01 ~ 2026-11-15 | 请求带 `fromDay` / `toDay`；超过 92 天被拒绝并提示 |
| O4 | 排序切「粉丝数」 | 账号表格重排；NULL 行排最后 |
| O5 | 点账号行 | 下钻展开：18 项 KPI + 粉丝趋势折线 + 性别环形 / 年龄柱状 / 城市与兴趣横条 |
| O6 | 未采集过的账号 | KPI 显示「未采集」空态，不显示 0 |
| O7 | 明暗主题、三档宽度 | 无溢出；窄宽度下 KPI 行换行、表格横向滚动 |

### 5.3 本地联调记录

- 开发（2026-11-30）：tools 由 Claude Code（claude-opus-5-5，effort high）实现，28 文件 +1895/−92；`pytest tests/xhs_operation/ tests/yootun/` 1071 passed；真实 FastMCP `tools/list`：`xhs_operation` 41、Workbench 114；无新迁移（alembic 仍 0092）。
- review（2026-11-30，tools 侧一轮，独立 Claude Code 只读审查，在隔离 worktree 执行）：0 P0 / 0 P1 / 9 P2。比率加权三列分子分母各用对应权重列无串用、窗口边界（92 / 93 天、yesterday 单日 + previousTotals）、账号集合两档码整体拒绝零副作用、一次 IN 查询无循环、`trendDaily` 缺失日 null、排序六键兜底、契约 41 / 114 / 155 全部核实通过。
- P2 处置：必修三条已修——P2-1 补 `cover_click_rate_pct` 的 imp / view 加权可区分数据与 `video_full_view_rate_pct` 正向断言；P2-2 `trendDaily` 行内键 `fansCount` → `fans_count`（本文 §2.4 同步修订；yootun 第 4 单与 tools 第 5 单已同步该变更）；P2-3 测试注释数值 6.2 → 5.8。顺手修三条——P2-4 补「无作品记录账号 `work_count` 不出现键」断言、P2-5 补 `account_overview` 全缺数据三块独立 `no_data` 用例、P2-9 补 `net_fans` / `followers` 真降序断言。文档两条已回填本文——P2-6 §2.9 补 `TOO_MANY_ACCOUNTS` 两道拦截、P2-7 §2.4 补 `followerTotalCount` 回退规则。可延后一条——P2-8 「一次 IN 查询」无 SQL 计数断言（视频号模板同款无此断言，结构审查已证实正确），随后续补。
- 既有问题（视频号，不属本单）：视频号 `schema.ts` 的 `readAccountsOverview` 从 `summary.availability` 读取，而其服务端把 `availability` 放在响应顶层；页面靠降级路径正常，建议另行建单修复。
- 真机确认（2026-12-07，版本 `0.2.3-alpha.3.4`）：用户确认小红书工作台未发现问题，覆盖 `type=2` 是否为视频与 `page_size=50` 是否被接口接受；未逐项记录取证结果。
- 本地联调（2026-12-01）：`overview.accounts` 四档窗口与两种排序真实链路通过，环比仅「昨日」携带；页面侧 O1–O5、O7 经 Playwright 截图验收通过，两个账号的合并汇总与下钻均正常。超长自定义窗口被服务端拒绝时原先只有通用失败态，已补上原因文案（O3）。O6 需要未采集过的账号，随 2026-12-07 真机验收（未逐项记录）。详见 [验收记录](../01-local-acceptance-20261201.md)。

## 附录 A：逐文件规格

### A1 tools.dofe.ai（分支 `feat/xhs-accounts-overview`，基于 `feat/xhs-work-list`）

| 文件 | 规格 |
|---|---|
| `services/xhs_operation/collect_overview.py` | `latest_completed_day` / `_parse_day` / `_WINDOW_SIZES` / `_resolve_window` / `_trend_window` / `_resolve_overview_accounts` / `_metric_rows` / `_fans_rows`（一次 `IN` 查询，返回 `dict[account_id, rows]`）/ `_count_works_in_window` / `_metric_window_block`（含 3 比率加权）/ `_fans_window_block`（含 `daily`）/ `_latest_fans_profile` / `_account_sort_keys` / `_sum_account_totals` / `_trend_daily` / `account_overview` / `accounts_overview` / `fans_profile_get`；包内公开别名 `account_metric_rows` / `account_fans_rows` / `count_works_in_window`（第 5 单报表复用） |
| `mcp/domains/xhs_operation/schemas.py` | `XhsAccountOverviewInput` / `XhsAccountsOverviewInput` / `XhsFansProfileGetInput` |
| `mcp/domains/xhs_operation/server.py` | 3 个函数 + `add_tool` |
| `mcp/domains/yootun/workbench/server.py` | 3 个门面 + `_IMPLEMENTED_TOOLS` + `_registered`（仓库现状的函数登记字典名，与 `_IMPLEMENTED_TOOLS` 对账）；章节注释 32→35 |
| 注册四处 + 两份 snapshot + golden | 第 2、3 单同模式 |
| `docs/1116/yootun-mcp.md` | §4.1 +3、§4.1.1 +3、计数 |
| `tests/xhs_operation/test_collect_overview.py` | B 的 T1–T7 |
| `tests/yootun/test_workbench_xhs.py` | +3 门面用例 |

### A2 yootun-agent（分支 `feat/xhs-accounts-overview`，基于 `feat/xhs-work-list`）

| 文件 | 规格 |
|---|---|
| `packages/dsh-client-ui-kit/src/portrait-charts.tsx`（新） | 2.8 |
| `packages/dsh-client-ui-kit/src/index.ts` | +3 导出 |
| `plugins/dsh-wx-channels-workbench/src/client/charts.tsx` | 删 3 个定义改 import |
| `plugins/dsh-wx-channels-workbench/src/client/OverviewPage.tsx` | import 改到 kit |
| `plugins/dsh-xhs-workbench/src/handlers.ts` | `overview.accounts`（`accountId` 非空时并发调 `account_overview` 合并 `accountDetail`）、`fans.profile.get` |
| `plugins/dsh-xhs-workbench/src/route.ts` | `ACTION_SCHEMAS` +2；`ACTION_TOOL_MAP` +2 |
| `plugins/dsh-xhs-workbench/src/errors.ts` | +2 服务端码 |
| `plugins/dsh-xhs-workbench/src/client/OverviewPage.tsx`（新） | 2.7 |
| `plugins/dsh-xhs-workbench/src/client/schema.ts` | +`AccountsOverview` / `AccountDetail` / `FansProfile` 响应校验 |
| `plugins/dsh-xhs-workbench/src/client/{flows,use-workbench-page,workbench-ui}.ts(x)` | `overview` 筛选状态（窗口 / 排序 / 选中账号）、加载与刷新 |
| `plugins/dsh-xhs-workbench/src/client/WorkbenchPage.tsx` | `overview` tab 从禁用改为渲染 `OverviewPage`；`report` 仍禁用 |
| `plugins/dsh-xhs-workbench/src/client/{format,locales}.ts`、`workbench.module.css` | 格式化、文案、样式 |
| `plugins/dsh-xhs-workbench/tests/**` | `host.test.ts` +2 对账；vitest：`OverviewPage` 渲染 / 窗口切换请求参数 / 空态 / 下钻展开 / 禁用 tab 只剩 `report` |

## 附录 B：测试矩阵

| # | 层 | 被测行为 | 文件 |
|---|---|---|---|
| T1 | tools | 窗口解析：四窗口边界 / custom 超 92 天拒绝 / toDay 未来拒绝 | `tests/xhs_operation/test_collect_overview.py` |
| T2 | tools | 账号集合：缺省全量 / 显式点名不存在 / 已删除 / sessionStatus 过滤 | 同上 |
| T3 | tools | `account_overview` 窗口块：15 计数累加缺失不补 0 / 3 比率加权与除零 / `yesterday` 单日 + previousTotals | 同上 |
| T4 | tools | `fans_trend.daily` 逐日 / `followerTotalCount` 最新非空 | 同上 |
| T5 | tools | `accounts_overview`：summary 求和与比率重新加权 / `trendDaily` 当日全缺为 null / `work_count` / 排序六键 + NULL 最后 + account_id 兜底 | 同上 |
| T6 | tools | `fans_profile_get` 存在 / `no_data` | 同上 |
| T7 | tools 契约 | 114 / 155 / 41；门面 3 工具 | `tests/yootun/*` |
| T8 | kit | `DonutChart` / `ColumnChart` / `RankBars` 渲染 | kit tests |
| T9 | 视频号回归 | import 改动后 test + build | 既有 |
| T10 | xhs Host | 两 action 与 `ACTION_TOOL_MAP` 对账；`accountId` 非空时并发合并 | `tests/host.test.ts` |
| T11 | xhs client | `OverviewPage` / `WorkbenchPage` 五 tab 全启用除 report | vitest |
| T12 | 真机 | 5.2 O1–O7 | 人工 |
