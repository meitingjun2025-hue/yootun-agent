# 小红书账号总览看板补齐（单 C）

## 1. 范围

背景：真机反馈「账号总览页太单调」。定稿口径（2026-12-02）：默认窗口近 7 日不变；顶部 KPI 卡与「账号表现」保持现状；趋势图默认观看、可切粉丝；新增观看来源；粉丝画像按小红书「粉丝数据」页样式重画。

做：

- **C1（tools.dofe.ai）**：账号级「观看来源」与「观看时段」快照入库与读取。新表 `xhs_operation_account_audience`（`(account_id, day, window)` 唯一，`window` 为 `seven` / `thirty`，迁移 0096）；`collect_ingest_daily` 新增可选段 `audienceSnapshots[]`（每窗口一项：`window`、`windowBeginDay`、`windowEndDay`、`viewSource[]{sourceType,title,valuePct,color}`、`viewPeriods[]{startHour,endHour,viewCount}`，同日同窗口覆盖为最新）；`account_overview` 下钻响应新增 `audience{seven,thirty}` 与 `availability.audience_snapshot`，独立降级。
- **C2（yootun-agent 设备端）**：账号级采集阶段在 `account/base`、粉丝两接口之后追加两个签名请求 `datacenter/audience/source/account` 与 `datacenter/audience/view/periods`，解析 `seven` / `thirty` 两窗口及四个窗口时间戳（毫秒 → Asia/Shanghai 日），随 `ingest_daily` 投递；请求间隔与验证码检查同既有账号级请求（背靠背，无额外间隔）；任一接口失败只记段落缺口、不阻断采集与入库（与粉丝画像同口径；CAPTCHA / SESSION_EXPIRED 除外——按既有账号级请求口径传播）；两段全缺或窗口时间戳不齐的窗口不投递（服务端契约窗口日期必填且单项两段不能同空）。
- **C3（yootun-agent Host + 页面）**：
  - `overview.accounts` 投影与 `schema.ts` 读取器补两处服务端已返回但客户端未消费的数据：下钻 `metrics.trendDaily` 的按天指标行（现只读 `fans_count`）、`audience` 段。
  - 趋势图：`SegmentedControl`「观看 / 粉丝」，默认观看；观看为 `view_count` 按天，粉丝沿用现有粉丝趋势；`LineTrendChart` 的刻度与单点处理沿用抖音 / 视频号所用的 kit 行为（日期多时只显示固定几个刻度、单点锚在末日），不改 kit。
  - 观看来源卡：`DonutChart` 按 `valuePct`，图例「来源名 + 百分比」，标题旁标「统计周期 MM-DD 至 MM-DD」（取快照自带的窗口日期）；窗口 ≤ 7 日取 `seven`，否则取 `thirty`；昨日 / 自定义窗口取 `seven` 并如实标注其统计周期；无快照 → 空态「采集后显示」。
  - 粉丝画像：性别 `DonutChart` + 图例；年龄 `ColumnChart` 柱顶带百分比；兴趣做成标签（按占比排序）；地域横条带百分比（前 10）；复用单 B 抽出的共享画像卡模块，呈现形态在该模块内扩展。
  - 各分区独立 `DataState` 三态；词条 zh / en 成对。

不做：

- 顶部 KPI 卡与「账号表现」的任何改动。
- 观看时段（24 小时分布）的展示——只采只存；按小时级采集。
- kit 图表组件改动。

## 2. 影响面

| 仓 | 位置 | 改动 | 必改 |
|---|---|---|---|
| tools.dofe.ai | `alembic/versions/20261202_0096_xhs_operation_account_audience.py`、`models/entities.py`、`services/xhs_operation/collect_schemas.py`、`collect_ingest.py`、`collect_overview.py`、`docs/1116/yootun-mcp.md`、目录快照 | C1 | 是 |
| yootun-agent | `plugins/dsh-xhs-workbench/src/collector.ts`、`parse.ts`、`ingest.ts`、`runner.ts`、`state.ts`（快照 v2 留档）、契约样本 | C2 | 是 |
| yootun-agent | `src/handlers.ts`、`client/schema.ts`、`client/OverviewPage.tsx`、共享画像卡模块、`client/locales.ts`、`workbench.module.css`、`tests/client/*` | C3 | 是 |
| docker-helm.dofe.ai | — | 不改（`ingest_daily` / `account_overview` 均为既有工具） | — |

## 3. 验收

- [ ] tools：`pytest tests/xhs_operation`、`tests/yootun`、`tests/mcp` 三文件全过；ruff 基线 41；迁移往返 0095 → 0096 → 0095。
- [ ] yootun-agent：`pnpm --filter @yootun/dsh-xhs-workbench test`、typecheck、build、lint、test:docs 全过。
- [ ] e2e：真实账号采集一次后 `xhs_operation_account_audience` 两个窗口各一行；`overview.accounts` 下钻返回 `audience.seven` / `audience.thirty` 与按天指标行。
- [ ] 截图矩阵（1280 / 1024 / 768 × 明 / 暗）：总览页默认近 7 日与切近 30 日、趋势「观看 / 粉丝」切换、观看来源圆环与统计周期、粉丝画像四卡；无水平溢出、无 console error。
- [ ] 独立 review。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-02 | `main` | 建单 |
| C1 tools 合入 `dev` | | `feat/xhs-account-audience-ingest` | |
| C2 + C3 yootun-agent 合入 `main` | | 待建 | 依赖单 B 合入（共用画像卡模块） |
