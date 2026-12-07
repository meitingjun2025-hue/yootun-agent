# xhs-AI 报表客户端实施单（三 action、报表页消费共享报表包、Agent 面只读登记）

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-11-30 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 前置：[xhs-report-server.md](xhs-report-server.md)（tools 契约与 `result_json.data` 键）、[xhs-accounts-overview.md](xhs-accounts-overview.md)（五 tab 接入模式）

## 0. 背景与目标

### 0.1 现状

- tools 已有 8 个报表工具（第 5 单）：源 route `xhs_operation_report_list / get / regenerate`、Workbench 门面 `workbench_xhs_report_list / get / regenerate`、Agent 面 `yootun_xhs_reports_list` / `yootun_xhs_report_get`。`result_json.data` 的键为 `period` / `generatedAt` / `coverage` / `coreMetrics` / `accounts` / `works` / `worksOmittedCount` / `anomalies` / `trendSeries` / `fans` / `profiles`（见第 5 单 2.6）。
- 共享报表包 `@yootun/dsh-client-report`（`packages/dsh-client-report`）承载列表 / 详情双态、详情轮询、重新生成幂等、HTML 导出与组合趋势图，抖音与视频号两个消费者。请求函数、错误文案、文件名前缀、幂等键前缀、作品卡指标布局由插件注入。
- 包内有平台相关的固定口径：账号明细表的列与键固定为 `plays / netFans / publishes / likes / comments / shares`（表头「播放增量」等）；头部口径、趋势图说明、作品省略说明的词典文案以「播放」为主词（「互动率 = 互动总量 ÷ 播放增量」「爆款 = 报表独立口径（播放 ≥ 阈值）」「按播放量取前 N 条」）；`ReportAccountRow.metrics` 是固定六键的类型。
- 小红书工作台「报表」tab 在第 3 单为禁用占位（`workbench-ui.ts` 的 `DISABLED_TABS` 含 `'report'`）；页面没有插件级轻通知（第 3 单删掉了无调用点的预留代码）；`plugins/dsh-managed-mcp/src/guard.ts` 的 `READ_TOOLS` 未登记两个报表读工具。
- 小红书的口径与抖音 / 视频号不同：没有「播放」，顶层流量是曝光与观看两个指标；互动含收藏；爆款按累计曝光判定。

### 0.2 目标

1. 共享报表包追加两个可选注入面（账号明细列、平台口径文案），并把账号行指标读取泛化；缺省值等于现状，抖音与视频号的渲染与行为不变。
2. 小红书插件接入：三个 action（路由校验、工具映射、handler、稳定码、词典），「报表」tab 消费 `ReportPage`，页面级轻通知。
3. `READ_TOOLS` 登记两个 Agent 面报表读工具并同步对账测试。

### 0.3 与抖音 / 视频号的同构与差异

| 项 | 抖音 / 视频号 | 小红书（本单） | 依据 |
|---|---|---|---|
| 页面组件 | `<ReportPage request locale errorText onNotice filePrefix regenerateKeyPrefix requestFailedCode work />`（视频号另传 `renderWorkExtra`） | 同一组 props，另传 `accountColumns` 与 `copy` | 包注入面 |
| 账号明细表 | 包内固定六列 | 经 `accountColumns` 注入：曝光增量 / 观看增量 / 净增粉丝 / 发布 / 点赞 / 收藏 / 评论 / 分享 | 口径差异 |
| 趋势图 | 柱 = 播放增量、线 = 净增粉丝 | 柱 = 曝光增量、线 = 净增粉丝（数据同形，只有文案不同） | 口径差异 |
| 幂等键前缀 | `douyin:report_regenerate` / `wx:report_regenerate` | `xhs:report_regenerate`（tools 侧模板 `xhs:report_regenerate:{reportId}:{attemptUuid}`） | 第 5 单 2.1 |
| 稳定码 | 13 个 `REPORT_*` 码进 STABLE | 同 13 码，另加 `INVALID_IDEMPOTENCY_KEY`（`report.regenerate` 幂等键模板的路由拒绝需直达 reason 槽，与抖音同名 action 同口径） | 内核同源 |
| 轻通知 | 页面 reducer 的 `notify` 动作 | 照抖音实现 | 同构 |

## 1. 范围

做：

- **`packages/dsh-client-report`**：`ReportAccountRow.metrics` 泛化为数值键集合；`ReportPageProps` 追加 `accountColumns?` 与 `copy?`；`ReportWork.extra` 追加收纳作品行顶层的非保留键；`createReportTranslate` 接受覆盖词典；测试。
- **`yootun/plugins/dsh-xhs-workbench/src`**：`route.ts` 三 action；`handlers.ts` 三个透传 handler；`errors.ts` 报表码分段；`client/` 的接入（`WorkbenchPage.tsx`、`workbench-ui.ts`、`kit-styles.ts`、`locales.ts`、`format.ts`、`index.ts`、样式、`package.json` 依赖）。
- **`yootun/plugins/dsh-managed-mcp`**：`guard.ts` 的 `READ_TOOLS` + 对账测试。
- 测试与文档：`host.test.ts`、client 测试、包测试；12 册状态行；索引状态。

不做：

- 不做小红书专属报表页（跨单约束：报表页直接消费共享包，不复制）；
- 不做报表导出 xlsx / pdf、不做按账号筛选报表、不做月报；
- 不改 tools、docker-helm；不改 `result_json` 的任何键；
- 不改抖音与视频号插件的调用方式（它们不传新 props）。

## 2. 契约增量

无新增 Workbench / Agent 工具（第 5 单已交付）。以下是本仓 Host action 契约与共享包的注入面增量。

### 2.1 Host action

| action | 入参校验（`ACTION_SCHEMAS`） | `ACTION_TOOL_MAP` | handler |
|---|---|---|---|
| `report.list` | `fields: { reportType: 'string', periodStart: 'date', status: 'string', limit: 'integer', cursor: 'string', allVersions: 'boolean' }`；`limits: { status: 16, cursor: 512 }`；`ranges: { limit: { min: 1, max: 100 } }`；`enums: { reportType: ['daily', 'weekly'], status: ['pending', 'running', 'succeeded', 'failed', 'insufficient'] }`（与抖音 / 视频号同构；`ActionSchema` 为此追加可选 `enums`，校验器 string 档在非空检查后校验命中，拒绝形态与抖音逐字一致） | `kind: 'remote'`、`domain: 'xhs'`、`tools: ['workbench_xhs_report_list']` | 白名单透传六个字段（未列出的字段丢弃），携带请求级 signal |
| `report.get` | `required: ['reportId']`；`fields: { reportId: 'string' }`；`limits: { reportId: 128 }` | `tools: ['workbench_xhs_report_get']` | 透传 `reportId` |
| `report.regenerate` | `required: ['reportId', 'idempotencyKey']`；`idempotency: { idempotencyKey: { segment: 'xhs:report_regenerate', boundField: 'reportId' } }`；`fields: { reportId: 'string', idempotencyKey: 'string' }`；`limits: { reportId: 128, idempotencyKey: 128 }` | `tools: ['workbench_xhs_report_regenerate']` | 透传两字段 |

三 action 的服务端信封与抛错两路都收敛到 `safeCode`：报表域 13 码（2.3）原样投影到 reason 槽；契约外码兜底 `xhs_operation_request_failed`（与第 3 单读路径同口径）。

### 2.2 共享报表包注入面增量

```ts
// 包内新增（均可选；缺省值 = 现状）
export interface ReportAccountColumn { key: string; label: string }

export interface ReportPageProps {
  // …既有 props 不变…
  /** 账号明细表的指标列（账号 / 负责人 / 现有粉丝 三列之后）。缺省为现行的
   *  plays / netFans / publishes / likes / comments / shares 六列与包内文案。 */
  accountColumns?: ReadonlyArray<ReportAccountColumn> | undefined
  /** 平台口径文案覆盖：键为包内 ReportLocaleKey，值覆盖该语言的词典项。
   *  只影响文案，不影响结构。 */
  copy?: Partial<Record<ReportLocaleKey, string>> | undefined
}

export interface ReportAccountRow {
  // …既有字段不变…
  /** 账号行指标：读取器遍历服务端给出的数值键（同 ReportWork.metrics 规则）。 */
  metrics: Readonly<Record<string, number | null>>
}

export interface ReportWork {
  // …既有字段不变…
  /** 扩展区数据：metrics 内的非数值键 + 作品行顶层的非保留键
   *  （保留键：workId / title / nickname / accountId / isHot / metrics）。 */
  extra: Readonly<Record<string, unknown>>
}
```

规则：

- 账号明细表：表头与单元格按 `accountColumns`（或缺省六列）渲染；单元格取 `row.metrics[key]`，缺采账号或值为 null 显示「—*」；键为 `netFans` 的列保持带符号渲染（正数加「+」，负数用「−」）。负责人列的显隐规则不变。
- `copy` 经 `createReportTranslate(locale, copy)` 生效，覆盖页面内全部包内词条（列表、详情、导出 HTML 共用同一个 `t`）；键不在 `ReportLocaleKey` 内是类型错误。
- 包 `index.ts` 另导出 `formatDate`（UTC+8、只到日；非法或缺失显示「—」），供作品卡发布日期使用。
- 抖音与视频号不传 `accountColumns` / `copy`，渲染结果与现状逐项一致。

### 2.3 小红书稳定码与词典

`errors.ts` 追加报表码分段并进 STABLE（与抖音 `errors.ts` 的 13 码同集）：`REPORT_NOT_FOUND`、`REPORT_DISABLED`、`REPORT_INSUFFICIENT_DATA`、`REPORT_MODEL_FAILED`、`REPORT_SCHEMA_INVALID`、`REPORT_TIMEOUT`、`REPORT_TRUNCATED`、`REPORT_INPUT_TOO_LARGE`、`REPORT_PAYLOAD_TOO_LARGE`、`REPORT_ENQUEUE_FAILED`、`REPORT_MODEL_CONFIG_MISSING`、`REPORT_LEASE_EXPIRED`、`REPORT_PROMPT_INVALID`。这 13 码经路由直达 reason 槽，是 SERVER 分段「不进 STABLE」口径的显式例外（注释写明，同第 3 单三码的写法）。

词典（`client/locales.ts`，zh 为键集事实源，en 全量同步）：

- `report.filePrefix`：zh「小红书运营」/ en「Xiaohongshu operations」。
- `report.error.*`：展开自共享包 `REPORT_REASONS_ZH` / `REPORT_REASONS_EN`（与抖音 `locales.ts` 同一展开写法），另加 `report.error.default`。
- `tab.report.disabledHint` 删除（tab 不再禁用）。

### 2.4 小红书注入值

```ts
// 账号明细列（对应 result_json.data.accounts[].metrics 的键）
accountColumns = [
  { key: 'imp',       label: '曝光增量' },
  { key: 'view',      label: '观看增量' },
  { key: 'netFans',   label: '净增粉丝' },
  { key: 'publishes', label: '发布' },
  { key: 'likes',     label: '点赞' },
  { key: 'collects',  label: '收藏' },
  { key: 'comments',  label: '评论' },
  { key: 'shares',    label: '分享' },
]

// 作品卡指标布局（对应 result_json.data.works[].metrics 的键）
work = {
  primary: [
    { key: 'impDelta',    label: '曝光增量' },
    { key: 'viewDelta',   label: '观看增量' },
    { key: 'likeDelta',   label: '点赞' },
    { key: 'collectDelta', label: '收藏' },
  ],
  secondary: [
    { key: 'commentDelta',      label: '评论',      kind: 'count' },
    { key: 'shareDelta',        label: '分享',      kind: 'count' },
    { key: 'fansGainDelta',     label: '涨粉',      kind: 'count' },
    { key: 'coverClickRatePct', label: '封面点击率', kind: 'percent' },
    { key: 'avgViewTimeS',      label: '平均观看时长', kind: 'seconds' },
  ],
  // 无完播进度条
}
```

`copy` 覆盖项（zh；en 同步给英文句）：

| 键 | 小红书文案（zh） |
|---|---|
| `report.header.kpiDaily` | 「KPI 与账号明细」各数值 = {day} 单日增量（曝光 / 观看 / 互动 / 涨粉为当日新增；发布 = 当日新发笔记数） |
| `report.header.interactionText` | 互动总量 = 点赞 + 收藏 + 评论 + 分享 |
| `report.header.worksText` | 作品卡 / Top 作品 = 周期内快照差分增量（末日快照 − 首日快照；单快照 = 累计值 − 0） |
| `report.header.noteText` | 「—*」= 该账号周期内无采集数据（不补零，未发布显示 0） · 爆款 = 报表独立口径（累计曝光 ≥ 阈值） |
| `report.trend.daily` / `report.trend.weekly` | 近 7 天曝光与净增粉丝如何变化 / 近 4 周曝光与净增粉丝如何变化 |
| `report.trend.barDaily` / `report.trend.barWeekly` | 曝光增量 = 当日（当周）矩阵内所有有效账号曝光增量之和 |
| `report.trend.noBars` | 无有效曝光数据 |
| `report.col.plays` | 曝光增量（趋势图柱的图例标签） |
| `report.works.daily` / `report.works.weekly` | {day} 新发笔记（{count} 条）/ 本周 Top 笔记（{count} 条） |
| `report.works.omitted` | 其余 {count} 条作品未展示（按曝光增量取前 {shown} 条，上限为服务端配置） |
| `report.works.empty` | 周期内无新发笔记 |

`report.empty`（调度时刻说明）不覆盖：小红书的日报 11:00、周报周一 12:00 与文案一致。

`renderWorkExtra`：笔记类型徽标（`noteType` 为 `normal` → 「图文」、`video` → 「视频」，其余不渲染）+ 发布日期（`publishTime`，经共享包导出的 `formatDate` 按 UTC+8 格式化为 `YYYY-MM-DD`，不直出 ISO 原串）+ `singleSnapshot === true` 时的「增量 = 单快照累计值」标注。

`requestFailedCode = 'xhs_operation_request_failed'`；`errorText(code)`：码为空 → `report.error.default`；`report.error.<code>` 在词典内 → 该文案；其余落既有 `reason.*` 映射，再无 → `error.unknownWithCode`（照抖音 `domainErrorText` 的解析顺序，在 `format.ts` 内实现 `reportErrorText`）。

### 2.5 页面接入

- `workbench-ui.ts`：`DISABLED_TABS` 去掉 `'report'`（第 4 单已去掉 `'overview'`，本单后为空数组）；`tabItems` 的报表项文案不变；禁用 tab 的 label 包装逻辑在空数组下无效果，保留。
- `WorkbenchPage.tsx`：`ui.tab === 'report'` 渲染 `<ReportPage …/>`（props 见 0.3 与 2.4）。
- 轻通知：`workbench-ui.ts` 的 reducer 追加 `notify` / `dismissNotice` 动作与 `notice` 状态；页面在 body 顶部渲染一次性通知条（成功 / 默认两种 tone，照抖音 `use-workbench-page.tsx` 的 `notify` 实现）；第 6 单之后它只被报表页调用。
- `kit-styles.ts` 追加 `@yootun/dsh-client-report/src/report.module.css`；`package.json` 追加 `@yootun/dsh-client-report: workspace:*`；包的样式清单守护同步。
- 五 tab 现在全部可用；`RewritePage` / `HotboardPage` / `WorksPanel` / `OverviewPage` 零改动。

### 2.6 Agent 面只读登记

`plugins/dsh-managed-mcp/src/guard.ts` 的 `READ_TOOLS` 在「小红书」段追加 `yootun_xhs_reports_list` 与 `yootun_xhs_report_get`（普通会话免审批；`regenerate` 不入表，调用时由 guard 交人工确认）。消费 `AGENT_TOOL_NAMES` 的测试与夹具同步。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/packages/dsh-client-report/src/{report-page.tsx, report-detail.tsx, schema.ts, locales.ts, index.ts}` | 2.2 | 是 | 第三个消费者 |
| yootun-agent | `yootun/packages/dsh-client-report/tests/report-client.test.tsx` | 附录 B T1–T4 | 是 | — |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/{route.ts, handlers.ts, errors.ts, index.ts}` | 2.1 / 2.3 | 是 | — |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/{WorkbenchPage.tsx, workbench-ui.ts, kit-styles.ts, locales.ts, format.ts, workbench.module.css, index.ts}`、`package.json` | 2.4 / 2.5 | 是 | — |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/tests/*` | 附录 B T5–T9 | 是 | — |
| yootun-agent | `yootun/plugins/dsh-managed-mcp/src/guard.ts` 与测试 | 2.6 | 是 | — |
| yootun-agent | `yootun/plugins/dsh-douyin-workbench`、`dsh-wx-channels-workbench` | 不改调用；测试与构建必须保持全绿 | 否 | 缺省值 = 现状 |
| yootun-agent | `yootun/docs/1110/12-xhs-workbench-ui-layout-parity.md` | 状态行追加「报表 tab 接入」日期 | 是 | 12 册规则 |
| tools.dofe.ai | — | 不改 | 否 | 契约已由第 5 单交付 |
| docker-helm.dofe.ai | — | 不改 | 否 | 同上 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-11-30 | `main` | 建单 |
| yootun-agent 开发 | 2026-11-30 至 12-01 | `feat/xhs-report-client`（基于 `feat/xhs-accounts-overview`） | worktree 并行开发；共享包两个注入面 + 小红书三 action / 报表 tab / 轻通知 + Agent 面只读登记 |
| yootun-agent review 通过 | 2026-12-01 | | 独立 review 0 P0 / 2 P1 / 6 P2：P1（`report.list` 缺枚举校验、发布日期直出 ISO 原串）已修，P2 四条小项已修、一条文案引号差异不改；rebase 到第 4 单分支头的整合经独立复核 |
| yootun-agent 合入 `main` | 2026-12-01 | | 2026-12-01 快进合入 `main`，其后已推送，本地联调通过，见 [验收记录](../01-local-acceptance-20261201.md) |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见 5.2 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本） |

## 5. 验收

### 5.1 本地

- [x] `pnpm --filter @yootun/dsh-client-report test` 与 `build` 通过。
- [x] `pnpm --filter @yootun/dsh-douyin-workbench test` 与 `build`、`pnpm --filter @yootun/dsh-wx-channels-workbench test` 与 `build` 通过（渲染不变的证据）。
- [x] `pnpm --filter @yootun/dsh-xhs-workbench test` 全绿；`node yootun/scripts/typecheck-tests.mjs --package dsh-xhs-workbench` 通过；`pnpm --filter @yootun/dsh-xhs-workbench build` 通过（含样式清单与运行时 bundle 两个 verify 脚本）。
- [x] `pnpm --filter @yootun/dsh-managed-mcp test` 通过。
- [x] `pnpm run lint`、`pnpm run duplication`、`git diff --check` 通过。
- [ ] 红线：无 `as unknown`；空 catch 命名错误；文件末尾单换行；无 README；无裸 hash；UI 文案经词典。

### 5.2 真机验收（用户执行，第 5 单 R1–R4 的页面侧）

验收记录：2026-12-07 用户确认真机验证通过（版本 `0.2.3-alpha.3.4`）。

| # | 步骤 | 预期 |
|---|---|---|
| R1 | 进入「报表」tab | 日报 / 周报列表；默认每周期最新一行；空态文案为调度时刻说明 |
| R2 | 打开一条已生成报表 | 头部口径为小红书措辞（曝光 / 观看 / 收藏）；KPI 卡；趋势图柱 = 曝光增量、线 = 净增粉丝；账号明细为固定的账号、负责人、现有粉丝三列加 8 个注入指标列；作品卡 4 + 5 指标与笔记类型徽标；AI 洞察四段 |
| R3 | 点「重新生成」并确认 | 确认弹层追加新版本 `pending` → 轮询 → `succeeded`；重复点击不产生第二个版本（防重复由确认弹层与服务端承担，同周期已有 pending 或 running 时服务端返回该运行；按钮不禁用，与抖音、视频号一致） |
| R4 | 导出 HTML | 自包含单文件，文件名以「小红书运营」开头 |
| R5 | 在 Agent 会话里调用两个报表读工具 | 免审批直接返回 |
| R6 | 无采集数据时打开报表 | 状态「数据不足」，不调模型 |

### 5.3 本地联调记录

- 开发侧自动验收（2026-12-01）：共享包、抖音、视频号、小红书、managed-mcp 测试与构建全绿（抖音 / 视频号不传新 props，作为渲染不变的证据）；`typecheck-tests` 三包 0 错误；lint、duplication（0 clones）、`git diff --check` 通过。
- 与实施单的偏差：账号明细列与作品卡的 label 经词典构造（2.4 给的是 zh 字面值；zh 逐字一致，en 同步给出）；导出 HTML 的账号表与详情页同表按注入列渲染。
- 开发侧自动验收时本地没有真实报表数据，页面载荷按第 5 单 §2.6 的键构造；真实数据 e2e 已在 2026-12-01 本地联调执行，见下条与 [验收记录](../01-local-acceptance-20261201.md)。
- 本地联调（2026-12-01）：报表 tab 的 R1–R4 经 Playwright 截图验收通过——列表只显示每周期最新版本、详情五个段落均为小红书口径、「重新生成」追加新版本成功、导出 `小红书运营日报_<日期>.html` 为自包含单文件；Agent 面两个报表读工具的登记随 e2e 一并核对。详见 [验收记录](../01-local-acceptance-20261201.md)。

## 附录 A：逐文件规格

| 文件 | 规格 |
|---|---|
| `packages/dsh-client-report/src/schema.ts` | `ReportAccountRow.metrics` 泛化；账号行读取遍历数值键；`ReportWork.extra` 追加顶层非保留键 |
| `packages/dsh-client-report/src/report-page.tsx` | `ReportAccountColumn`；`accountColumns?` / `copy?`；页面级 `t` 携带 copy |
| `packages/dsh-client-report/src/report-detail.tsx` | 账号明细表按列定义渲染；`netFans` 带符号 |
| `packages/dsh-client-report/src/locales.ts` | `createReportTranslate(locale, copy?)` |
| `packages/dsh-client-report/src/index.ts` | 导出 `ReportAccountColumn` |
| `src/route.ts` | 2.1 三条；头部 docstring 的 action 计数同步 |
| `src/handlers.ts` | 三个透传 handler |
| `src/errors.ts` | 报表码分段 + STABLE + 注释 |
| `src/client/format.ts` | `reportErrorText` |
| `src/client/locales.ts` | `report.filePrefix`、`report.error.*`；删 `tab.report.disabledHint` |
| `src/client/workbench-ui.ts` | `DISABLED_TABS`；`notice` 状态与 `notify` / `dismissNotice` |
| `src/client/use-workbench-page.tsx` / `WorkbenchPage.tsx` | `notify`；`reportWorkLayout` / `accountColumns` / `copy` / `renderWorkExtra`；报表 tab 渲染 |
| `src/client/kit-styles.ts`、`package.json` | 样式与依赖 |
| `plugins/dsh-managed-mcp/src/guard.ts` | `READ_TOOLS` +2 |

## 附录 B：测试矩阵

| # | 层 | 被测行为 | 文件 |
|---|---|---|---|
| T1 | 包 | 缺省：账号明细六列与表头文案不变（抖音 / 视频号路径） | `packages/dsh-client-report/tests/report-client.test.tsx` |
| T2 | 包 | 自定义 `accountColumns`：表头与单元格按注入列渲染；null → 「—*」；`netFans` 带符号 | 同上 |
| T3 | 包 | `copy` 覆盖头部口径 / 趋势说明 / 作品省略说明，且导出 HTML 使用同一文案 | 同上 |
| T4 | 包 | 账号行任意数值键均被读取；作品行顶层非保留键进入 `extra` | `report-client.test.tsx` 或 `schema` 用例 |
| T5 | Host | `ACTION_SCHEMAS` 与 `ACTION_TOOL_MAP` 对账；三工具名在 2.1 清单内 | `tests/host.test.ts` |
| T6 | Host | `report.regenerate` 幂等键：不匹配 `xhs:report_regenerate:<reportId>:` 前缀被路由拒绝；匹配则透传 | 同上 |
| T7 | Host | `report.list` 白名单透传（未知字段丢弃）；`report.get` 缺 `reportId` 拒绝 | 同上 |
| T8 | Host | 13 个报表码经信封与抛错两路原样投影；契约外码兜底 `xhs_operation_request_failed`；STABLE 与报表码分段的交集断言 | 同上 |
| T9 | client | 报表 tab 可切换；`ReportPage` 收到 2.4 的注入值（布局 / 列 / 文案前缀 / 幂等前缀）；`onNotice` 触发页面通知条 | `tests/client/xhs-report.test.tsx` |
