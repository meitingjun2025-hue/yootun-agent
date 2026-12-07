# 小红书账号总览看板补齐（单 C）

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-12-02 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

背景：真机反馈「账号总览页太单调」。定稿口径（2026-12-02）：默认窗口近 7 日不变；顶部 KPI 卡与「账号表现」保持现状；趋势图默认观看、可切粉丝；新增观看来源；粉丝画像按小红书「粉丝数据」页样式重画。

做：

- **C1（tools.dofe.ai）**：账号级「观看来源」与「观看时段」快照入库与读取。新表 `xhs_operation_account_audience`（`(account_id, day, window)` 唯一，`window` 为 `seven` / `thirty`，迁移 0096）；`collect_ingest_daily` 新增可选段 `audienceSnapshots[]`（每窗口一项：`window`、`windowBeginDay`、`windowEndDay`、`viewSource[]{sourceType,title,valuePct,color}`、`viewPeriods[]{startHour,endHour,viewCount}`，同日同窗口覆盖为最新）；`account_overview` 下钻响应新增 `audience{seven,thirty}` 与 `availability.audience_snapshot`，独立降级。 另：`accounts_overview` 汇总新增合计观看逐日序列 `summary.viewDaily`（用户定稿 2026-12-02，方案 A）——与合计粉丝 `trendDaily` 同窗同行数、共用同一日轴，每行为该日各账号非空观看数之和、当日全缺为 null；全部账号与点名单账号同一口径。
- **C2（yootun-agent 设备端）**：账号级采集阶段在 `account/base`、粉丝两接口之后追加两个签名请求 `datacenter/audience/source/account` 与 `datacenter/audience/view/periods`，解析 `seven` / `thirty` 两窗口及四个窗口时间戳（毫秒 → Asia/Shanghai 日），随 `ingest_daily` 投递；请求间隔与验证码检查同既有账号级请求（背靠背，无额外间隔）；任一接口失败只记段落缺口、不阻断采集与入库（与粉丝画像同口径；CAPTCHA / SESSION_EXPIRED 除外——按既有账号级请求口径传播）；两段全缺或窗口时间戳不齐的窗口不投递（服务端契约窗口日期必填且单项两段不能同空）。
- **C3（yootun-agent Host + 页面）**：
  - `overview.accounts` 投影与 `schema.ts` 读取器补服务端已返回但客户端未消费的数据：汇总的合计观看逐日 `viewDaily`、下钻 `audience` 段；下钻 `availability.audience_snapshot` 并入顶层 `availability` 透传。下钻 `metrics.daily` 仍由服务端返回，页面已不消费、读取器不再投影。
  - 趋势图（页面顶部唯一一张，替换原「粉丝总数趋势」；2026-12-02 用户定稿）：`SegmentedControl`「观看 / 粉丝」，默认观看；随上方筛选的时间窗与账号变化（默认近 7 天）；观看取汇总 `summary.viewDaily`、粉丝取 `summary.trendDaily`，两条序列同一日轴（`max(窗口天数, 7)` 行，缺失日 null 断线）；切换只换序列不重新请求；旧服务端不返回 `viewDaily` 时观看落空态；`LineTrendChart` 为 kit 组件，刻度与单点处理以 kit 为准（2026-12-03 起短窗口补空位靠右、单点取整数刻度、万级标签区分不了相邻刻度时改用完整数字，见 [xhs-device-verification-fixes.md](xhs-device-verification-fixes.md) 第 7 节）。单账号下钻不再重复出趋势图。
  - 观看来源卡（新分区，置于下钻趋势图之后）：`ShareDonut` 按 `valuePct`，图例「来源名 + 百分比」与圆环紧邻靠左（2026-12-02 用户验收），标题旁标「统计周期 MM-DD 至 MM-DD」（取所选快照自带的窗口日期）；`last_30d` 取 `thirty`、其余窗口取 `seven`；所选窗口无快照而另一窗口有时退另一窗口并如实标注其统计周期；两窗口全缺 → 空态「采集后显示」，快照无可见来源行 → 「暂无观看来源数据」。
  - 观看时段卡（用户追加，2026-12-02；对照小红书账号概览）：与观看来源卡左右并列（≤879 上下堆叠），展示所选快照 24 个小时档的观看次数柱状分布（`view-period-chart.tsx`：柱高相对纵轴峰值、横轴 00:00 至 24:00、悬停 / 聚焦显示「HH:00-HH:00 + 观看次数」；接口未下发的档位不出柱、不造 0）；窗口选取、退窗口与统计周期口径同观看来源卡。读取器补 `viewPeriods` 投影：越界 / 缺字段的档丢弃、按 startHour 升序、同一档只留后出现的一行。
  - 粉丝画像（共享画像卡模块 `PortraitCards` 内扩展，详情弹层同步）：性别 `ShareDonut` + 图例紧邻靠左，并与同页观看来源圆环左右对齐（2026-12-02 用户验收）；年龄 `ShareColumns` 柱顶带百分比；兴趣改 `ShareTags` 标签（按占比降序前 8、只显示名称、占比进 aria）；地域横条带百分比（前 10）；「城市分布」文案更名「地域分布」。
  - 下钻不重复出窗口指标卡：用户验收（2026-12-02）拍板移除下钻原有的「该账号 · 近 N 天」18 项指标块（与顶部 KPI 卡重复；单账号选中时顶部六卡即该账号的窗口指标），下钻只保留趋势切换、观看来源与粉丝画像。
  - 各分区独立 `DataState` 三态；词条 zh / en 成对。

不做：

- 顶部 KPI 卡与「账号表现」的任何改动。
- kit 图表组件改动。

## 2. 影响面

| 仓 | 位置 | 改动 | 必改 |
|---|---|---|---|
| tools.dofe.ai | `alembic/versions/20261202_0096_xhs_operation_account_audience.py`、`models/entities.py`、`services/xhs_operation/collect_schemas.py`、`collect_ingest.py`、`collect_overview.py`、`docs/1116/yootun-mcp.md`、目录快照 | C1 | 是 |
| yootun-agent | `plugins/dsh-xhs-workbench/src/collector.ts`、`parse.ts`、`ingest.ts`、`runner.ts`、`state.ts`（快照 v2 留档）、契约样本 | C2 | 是 |
| yootun-agent | `src/handlers.ts`、`client/schema.ts`、`client/OverviewPage.tsx`、观看时段图（`client/view-period-chart.tsx`，新）、共享画像卡模块（`client/PortraitCards.tsx`、`client/share-charts.tsx`）、`client/locales.ts`、`client/accounts-machine.ts`（`dailyAccepted` 类型对齐）、`workbench.module.css`、`tests/client/*` | C3 | 是 |
| docker-helm.dofe.ai | — | 不改（`ingest_daily` / `account_overview` 均为既有工具） | — |

## 3. 验收

- [x] tools：`pytest tests/xhs_operation` 754 过、`tests/yootun` 393 过、目录快照与 SDK probe 9 过；ruff 全仓 41 与基线持平；迁移往返 0095 → 0096 → 0095 表集合一致。
- [x] yootun-agent：`pnpm --filter @yootun/dsh-xhs-workbench test`（node --test 253 + vitest 147 全过）、`node yootun/scripts/typecheck-tests.mjs --package dsh-xhs-workbench`（0 条）、build（两道 bundle 校验过）、`pnpm run lint`、`pnpm run test:docs` 全过。
- [x] e2e（2026-12-02，本地 tools + 真实档案）：小包与阿睿说各采集一次，`xhs_operation_account_audience` 两账号 `seven` / `thirty` 各一行（观看来源 5 / 3 项、观看时段各 24 项，采集日 2026-12-02）；`overview.accounts` 下钻返回 `audience.seven` / `audience.thirty` 与按天指标行（页面近 30 日观看趋势 30 点、观看来源统计周期 11-02 至 12-01）。
- [x] 截图矩阵（1280 / 1024 / 768 × 明 / 暗）：默认近 7 日、切近 30 日、下钻（观看来源 / 观看时段 / 画像）与趋势「粉丝」切换，共 24 张；独立 review 修复后重拍，无水平溢出、无 console error、无失败响应。趋势图单独核查：默认观看 7 点、粉丝 7 点、近 30 日两序列各 30 点、选账号后换为该账号序列（明 / 暗一致）。另补 390 × 844 窄屏：总览单列堆叠，无横向溢出。
- [x] 独立 review（2026-12-02，三路，结论均可合入、无 P0）。
- [x] review 修复——服务端：audience 段投影不在降级保护内、降级用例因无快照行未命中（投影移入 `try`，补查询失败与投影失败两条用例）；四个总览工具描述未提 `metrics.daily` / `audience` / `viewDaily`（同步并重生成目录快照）。
- [x] review 修复——设备端：两条测试盲区（来源行 `color` 空串置 null、来源接口抛非采集错误原样传播）补用例。
- [x] review 修复——客户端：画像卡失败态无重试入口（补 `onRetry`）；观看时段纵轴半量刻度出小数（仅整数时显示）；跨目标迟到响应用例见 [详情弹层实施单](xhs-work-detail-ui.md)。
- [x] 真机（Windows 桌面端，2026-12-07）：用户确认真机验收通过（版本 `0.2.3-alpha.3.4`）。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-02 | `main` | 建单 |
| C1 tools 合入 `dev` | 2026-12-02 | `dev` | 迁移 0096 新表、`ingest_daily` 新段 `audienceSnapshots`、`account_overview` 的 `audience` 段；另补下钻 `metrics.daily` 逐日指标行。「至少一段非空」由三段扩为四段（`accountMetrics` / `fansDaily` / `fansProfile` / `audienceSnapshots`），`ingest_daily` 写入即续租 |
| docker-helm 部署测试环境 | 2026-12-07 确认 | — | 不改；tools 已通过 CI 部署（需求方确认）。设备端随 `ingest_daily` 投递 `audienceSnapshots`，旧服务端按未声明字段拒收整次调用，须先部署 tools 再发 app |
| C2 + C3 yootun-agent 合入 `main` | 2026-12-02 | `main` | 设备端采集观看来源与观看时段两接口并随 `ingest_daily` 投递；总览下钻趋势「观看 / 粉丝」切换、观看来源卡、画像 2×2；用户验收后移除下钻 18 项指标块，观看来源圆环改为图例紧邻靠左 |
| 用户定稿：趋势图收敛为顶部一张 + 合计观看逐日 | 2026-12-02 | `dev` / `main` | 服务端汇总新增 `viewDaily`（方案 A）；页面去掉顶部粉丝总数趋势与下钻趋势图，改为顶部一张「观看 / 粉丝」切换、随筛选变化；读取器移除已无消费方的下钻逐日指标投影 |
| 用户追加：观看时段卡 | 2026-12-02 | `main` | 读取器补 `viewPeriods`；新增 `view-period-chart.tsx` 与观看时段卡，和观看来源卡左右并列；统计周期 / 采集后显示两词条改为两卡共用的中性键；性别环与观看来源圆环左右对齐 |
| 独立 review 与修复 | 2026-12-02 | `dev` / `main` | 三路 review 均可合入；修复服务端降级保护与工具描述、客户端画像卡重试与纵轴刻度，补设备端用例；提交已推送 |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见第 3 节真机项 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本） |
