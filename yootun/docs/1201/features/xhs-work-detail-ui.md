# 小红书作品详情弹层重做（单 B）

## 1. 范围

背景：真机反馈「单作品详情页怎么全是趋势图，只要一个观看的趋势图就可以，其他弄成 KPI 以及圆形图，对齐抖音 / 视频号的单作品详情页」。详情数据已由 [1201 详情采集单](xhs-work-detail-ingest.md) 采到并以 `work.detail` / `work.viewTrend` 两个 action 提供；本单把弹层改为消费这两个 action。

做：

- 取数：打开弹层时并行请求 `work.detail`（KPI 累计值、粉丝占比、受众快照）与 `work.viewTrend`（`days: 7`，该篇最新可用的 7 天观看日增量），序号守卫防止迟到响应覆盖；不再请求 `work.trend`。
- 布局自上而下，与抖音 / 视频号详情弹层同构：
  1. 封面与元信息：标题、笔记类型徽标、发布时间、原文链接、详情采集时间（`capturedAt`）。
  2. 核心数据：8 张 KPI 卡——曝光、观看、点赞、评论、收藏、分享、涨粉、互动数；缺失值显示「—」。
  3. 观看趋势：一个 `LineTrendChart`，近 7 天观看日增量。
  4. 观众来源：占比圆环 + 图例百分比紧邻靠左，右侧并列 3 项比率 / 时长指标（平均观看时长、封面点击率、完播率；用户验收 2026-12-02：从核心数据挪出，该行按画像区同样的两列排布，右列与下方「年龄分布」卡左右对齐；两侧各自独立空态）；不展示分来源明细。首版用户验收反馈（2026-12-02）：kit `DonutChart`（人数语义、图例「名 人数 · 占比」）加按来源明细行，与小红书原生「圆环 + 图例百分比」不符，改为插件自有百分比图表 `share-charts`（接口 `valuePct` / 画像 `value` 本身是 0..100 百分点），画像四维随之切换（总览页下钻同享）。
  5. 观众画像：性别环形（图例与圆环紧邻靠左，并与上方观看来源圆环左右对齐，2026-12-02 用户验收）、年龄柱状（柱顶百分比、柱下仅年龄段）、城市横条、兴趣横条（条尾百分比），与账号总览下钻的画像卡同一实现（需要时抽成两个页面共用的模块，不复制）。
- 状态：三个分区各自独立 `DataState`（加载 / 失败 + 重试 / 空态）；弹层整体取数失败沿用现有失败态。空态口径：尚未采到详情（`kpi` 与 `audience` 均为 null）提示「采集后显示」；刚发布的笔记按天数据与来源为空，各自给空态文案。
- 文案 zh / en 成对；弹层宽度与分档沿用既有口径（`width: min(1080px, 100%)`，窄视口降列）。

不做：

- 粉丝占比（`fans`）的展示（数据已入库，需要时再加）；按小时时段；账号总览补齐（单 C）。
- 不改 kit 图表组件（kit 保持「人数」语义服务抖音 / 视频号；小红书百分比语义的图表在插件自有 `share-charts.tsx`）。

## 2. 影响面

| 仓 | 位置 | 改动 | 必改 |
|---|---|---|---|
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/WorkDetailModal.tsx`、`use-workbench-page.tsx`、`schema.ts`（读取器类型如需收窄）、`locales.ts`、`workbench.module.css` | 弹层重做与取数切换 | 是 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/OverviewPage.tsx` | 画像卡抽成共享模块（若复用需要） | 按需 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/tests/client/*` | 弹层渲染 / 空态 / 失败态 / 词条对账用例 | 是 |
| tools.dofe.ai、docker-helm.dofe.ai | — | 不改（两个读 action 已上线 `dev`） | — |

## 3. 验收

- [x] yootun-agent：`pnpm --filter @yootun/dsh-xhs-workbench test`（node --test 252 + vitest 132 全过）、`node yootun/scripts/typecheck-tests.mjs --package dsh-xhs-workbench`（0 条）、`pnpm --filter @yootun/dsh-xhs-workbench build`（两道 bundle 校验过）、`pnpm run lint`、`pnpm run test:docs`。
- [x] 截图矩阵（1280 / 1024 / 768 × 明 / 暗）：阿睿说 11-01 笔记（完整数据）、刚发布笔记（空态）、小包一篇，共 18 张；圆环 / 柱状 / 横条渲染，无水平溢出、无 console error、无失败响应。
- [ ] 独立 review：未安排，本轮以真实 e2e 与截图矩阵代替。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-02 | `main` | 建单 |
| yootun-agent 合入 `main` | 2026-12-02 | `main` | 弹层重做落地（KPI 11 卡 + 单观看趋势 + 来源圆环 + 画像） |
| 用户验收修正 | 2026-12-02 | `main` | 观看来源去分来源明细、改圆环 + 图例百分比；画像 / 来源图表切换到百分比语义的 `share-charts`（接口自带色合法时优先） |
| 真实 e2e 暴露并修复 | 2026-12-02 | `main` | 打开弹层后各分区停在加载态：`work.detail` 的响应被趋势请求的序号守卫丢弃（两族请求共用一个序号），改为两族各自独立的序号与状态、互不重置 |
| 用户验收修正二 | 2026-12-02 | `main` | 观看来源图例与圆环紧邻靠左，不再把圆环推到行尾；单篇观看来源接口不带颜色，按来源类型套用小红书配色 |
| 用户验收修正三 | 2026-12-02 | `main` | 比率 / 时长 3 项从核心数据挪到观看来源右侧（核心数据 8 卡排成 4 + 4）；来源圆环与性别环改为图例紧邻靠左且左右对齐；来源行两侧各自独立空态 |
| docker-helm 部署测试环境 | | — | 不改；随 app 发版 |
| 发版 | | — | 待发 |
