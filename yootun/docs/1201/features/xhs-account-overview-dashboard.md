# 小红书账号总览看板补齐（单 C）

## 1. 范围

背景：真机反馈「账号总览页太单调」。定稿口径（2026-12-02）：默认窗口近 7 日不变；顶部 KPI 卡与「账号表现」保持现状；趋势图默认观看、可切粉丝；新增观看来源；粉丝画像按小红书「粉丝数据」页样式重画。

做：

- **C1（tools.dofe.ai）**：账号级「观看来源」与「观看时段」快照入库与读取。新表 `xhs_operation_account_audience`（`(account_id, day, window)` 唯一，`window` 为 `seven` / `thirty`，迁移 0096）；`collect_ingest_daily` 新增可选段 `audienceSnapshots[]`（每窗口一项：`window`、`windowBeginDay`、`windowEndDay`、`viewSource[]{sourceType,title,valuePct,color}`、`viewPeriods[]{startHour,endHour,viewCount}`，同日同窗口覆盖为最新）；`account_overview` 下钻响应新增 `audience{seven,thirty}` 与 `availability.audience_snapshot`，独立降级。
- **C2（yootun-agent 设备端）**：账号级采集阶段在 `account/base`、粉丝两接口之后追加两个签名请求 `datacenter/audience/source/account` 与 `datacenter/audience/view/periods`，解析 `seven` / `thirty` 两窗口及四个窗口时间戳（毫秒 → Asia/Shanghai 日），随 `ingest_daily` 投递；请求间隔与验证码检查同既有账号级请求（背靠背，无额外间隔）；任一接口失败只记段落缺口、不阻断采集与入库（与粉丝画像同口径；CAPTCHA / SESSION_EXPIRED 除外——按既有账号级请求口径传播）；两段全缺或窗口时间戳不齐的窗口不投递（服务端契约窗口日期必填且单项两段不能同空）。
- **C3（yootun-agent Host + 页面）**：
  - `overview.accounts` 投影与 `schema.ts` 读取器补两处服务端已返回但客户端未消费的数据：下钻 `metrics.daily` 的按天指标行（此前只消费粉丝序列的 `fans_count`）、`audience` 段；下钻 `availability.audience_snapshot` 并入顶层 `availability` 透传。
  - 趋势图（单账号下钻趋势卡）：`SegmentedControl`「观看 / 粉丝」，默认观看；观看为下钻 `metrics.daily` 的 `view_count` 按天，粉丝沿用现有逐日粉丝趋势；切换只换序列不重新请求；`LineTrendChart` 的刻度与单点处理沿用抖音 / 视频号所用的 kit 行为（日期多时只显示固定几个刻度、单点锚在末日），不改 kit。
  - 观看来源卡（新分区，置于下钻趋势图之后）：`ShareDonut` 按 `valuePct`，图例「来源名 + 百分比」与圆环紧邻靠左（2026-12-02 用户验收），标题旁标「统计周期 MM-DD 至 MM-DD」（取所选快照自带的窗口日期）；`last_30d` 取 `thirty`、其余窗口取 `seven`；所选窗口无快照而另一窗口有时退另一窗口并如实标注其统计周期；两窗口全缺 → 空态「采集后显示」，快照无可见来源行 → 「暂无观看来源数据」。
  - 粉丝画像（共享画像卡模块 `PortraitCards` 内扩展，详情弹层同步）：性别 `ShareDonut` + 图例；年龄 `ShareColumns` 柱顶带百分比；兴趣改 `ShareTags` 标签（按占比降序前 8、只显示名称、占比进 aria）；地域横条带百分比（前 10）；「城市分布」文案更名「地域分布」。
  - 下钻不重复出窗口指标卡：用户验收（2026-12-02）拍板移除下钻原有的「该账号 · 近 N 天」18 项指标块（与顶部 KPI 卡重复；单账号选中时顶部六卡即该账号的窗口指标），下钻只保留趋势切换、观看来源与粉丝画像。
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
| yootun-agent | `src/handlers.ts`、`client/schema.ts`、`client/OverviewPage.tsx`、共享画像卡模块（`client/PortraitCards.tsx`、`client/share-charts.tsx`）、`client/locales.ts`、`client/accounts-machine.ts`（`dailyAccepted` 类型对齐）、`workbench.module.css`、`tests/client/*` | C3 | 是 |
| docker-helm.dofe.ai | — | 不改（`ingest_daily` / `account_overview` 均为既有工具） | — |

## 3. 验收

- [x] tools：`pytest tests/xhs_operation` 752 过、`tests/yootun` 393 过、`tests/mcp` 三文件 40 过；ruff 全仓 41 与基线持平；迁移往返 0095 → 0096 → 0095 表集合一致。
- [x] yootun-agent：`pnpm --filter @yootun/dsh-xhs-workbench test`（node --test 252 + vitest 132 全过）、`node yootun/scripts/typecheck-tests.mjs --package dsh-xhs-workbench`（0 条）、build（两道 bundle 校验过）、`pnpm run lint`、`pnpm run test:docs` 全过。
- [x] e2e（2026-12-02，本地 tools + 真实档案）：小包与阿睿说各采集一次，`xhs_operation_account_audience` 两账号 `seven` / `thirty` 各一行（观看来源 5 / 3 项、观看时段各 24 项，采集日 2026-12-02）；`overview.accounts` 下钻返回 `audience.seven` / `audience.thirty` 与按天指标行（页面近 30 日观看趋势 30 点、观看来源统计周期 11-02 至 12-01）。
- [x] 截图矩阵（1280 / 1024 / 768 × 明 / 暗）：默认近 7 日、切近 30 日、下钻趋势「观看 / 粉丝」，共 24 张；无水平溢出、无 console error、无失败响应。移除下钻 18 项指标块后重拍，六组下钻文本无指标块残留。
- [ ] 独立 review：未安排，本轮以真实 e2e 与截图矩阵代替。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-02 | `main` | 建单 |
| C1 tools 合入 `dev` | 2026-12-02 | `dev` | 迁移 0096 新表、`ingest_daily` 新段 `audienceSnapshots`、`account_overview` 的 `audience` 段；另补下钻 `metrics.daily` 逐日指标行。「至少一段非空」由三段扩为四段（`accountMetrics` / `fansDaily` / `fansProfile` / `audienceSnapshots`），`ingest_daily` 写入即续租 |
| docker-helm 部署测试环境 | | — | 不改；须先部署 tools 再发 app——设备端已随 `ingest_daily` 投递 `audienceSnapshots`，旧服务端按未声明字段拒收整次调用 |
| C2 + C3 yootun-agent 合入 `main` | 2026-12-02 | `main` | 设备端采集观看来源与观看时段两接口并随 `ingest_daily` 投递；总览下钻趋势「观看 / 粉丝」切换、观看来源卡、画像 2×2；用户验收后移除下钻 18 项指标块，观看来源圆环改为图例紧邻靠左 |
| 发版 | | — | 待发 |
