# xhs-作品详情采集 实施单

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-12-01 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md)

## 1. 范围

背景：真机验证反馈「单作品趋势只有 1 个点、详情弹层只有趋势图」。根因是逐篇详情接口从未接入——[1130 采集单](../../1130/features/xhs-collect-ingest.md) 把逐篇 `note/base` 推给第 3 单，[1130 作品页单](../../1130/features/xhs-work-list.md) 又推给「详情采集单」，该单一直未建。2026-12-01 用真实账号实测了创作者中心页面各区块对应的接口，结论作为本单的契约依据（见本节末「实测事实」）。本单只做采集、入库与读接口；弹层重做（单 B）与账号总览补齐（单 C）另立单。

做：

- 设备端列表：`analyze/list` 补 `post_end_time`（采集日 23:59:59.999，Asia/Shanghai），起点保持 2026-06-01 不变。
- 设备端逐篇详情：列表采集完成后、入库编排（`run_start`）之前新增「详情」阶段，对本次列表中的每篇笔记依次请求 `note/base`、`note/audience/source`、`note/audience/source/detail`（每篇 3 次），请求间隔缺省 1000ms（与分页间隔同口径，测试可注入）；阶段进度、取消在篇间生效、单篇失败记入失败清单不阻塞整轮。详情必须在 run 之前：服务端 run 租约 120s，run 内只允许背靠背写入（`run_start → set_list_meta → ingest_batch×N → ingest_detail_batch×M → ingest_daily → run_finish`），68 篇 × 3 请求 × 1s 间隔的详情采集若放进 run 内必然超租约（零写入被租约回收，`ingest_daily` 报 `RUN_NOT_RUNNING`），不引入心跳定时器。详情阶段的失败语义（详情失败不阻断入库）：取消整轮中止（不建 run、什么都不存）；`CAPTCHA_DETECTED` / `SESSION_EXPIRED` / 其它异常停止详情阶段，当前篇与剩余篇目全部记详情缺口，已采作品与已采详情照常入库结算并正常 finish；该轮不做 ok 上报（`remoteSync` 记 `skipped`；会话失效另补既有失效标记 + 上报）；采集结果以 `detailStopReason` 透出（null = 详情完整跑完）。
- 采什么：`note/base` 顶层的 KPI 累计值（曝光 / 观看 / 点赞 / 评论 / 收藏 / 分享 / 涨粉 / 互动数 / 观看时长 / 封面点击率 / 完播率）与粉丝占比（`*_with_fans`）；`day.view_list` 观看按天数据（仅观看）；`audience/source` 观看来源；`audience/source/detail` 性别 / 年龄 / 城市 / 兴趣。
- 服务端：四张新表与迁移（三张数据表 + 详情批次账本表）、一个写工具、两个读工具（源 route 与 Workbench 门面），注册表 / 策略 / 分类 / 目录快照同步。
- Host：`collect.start` 接入「详情」阶段；新增 `work.detail` 与 `work.viewTrend` 两个 action。UI 消费随单 B。
- 契约样本：把 2026-12-01 的实测响应补进 `tests/fixtures/creator-api/`，作为解析器与单测的依据。

不做：

- 笔记诊断（`analyse_infos`）、按小时序列（`hour.*_list`）、观看以外指标的按天数据。
- 既有 `work_trend`（按采集日累计快照）不改；新读工具并行提供，弹层在单 B 切换。
- 详情弹层重做（单 B）、账号总览补齐（单 C）。
- 列表采集起点变更（已是 2026-06-01）。
- 详情增量采集（只对发布 ≤14 天的作品采详情、更早的作品定期刷新累计值）：暂缓（2026-12-01 决定）。现阶段 4–5 个账号合计不超过 200 篇，每次全量重采的成本可接受；合计作品数达到 600 篇（详情阶段约 40 分钟）时另立实施单启动，长 run 中验证码 / 会话失效频度明显上升时提前启动。届时的方案轮廓：按天数据只更新到发布后第 14 天，每次只采发布 ≤14 天的作品，更早的作品首次采一次、之后每 7 天刷新累计值，`works.list` 补 `detailCapturedAt` 供设备端判定；缩短请求间隔不作为降本手段（风控）。

实测事实（2026-12-01，真实账号，响应样本见 `tests/fixtures/creator-api/`）：

- `note/base` 顶层累计值不受 14 天限制：11-01 发布的笔记在 29 天后与内容分析列表逐项一致；`basic_data_last_update_time` 每日 00:00 刷新，观看与互动为实时值，粉丝占比次日更新。
- `day.view_list` 是日增量：元素 `{date, count, count_with_double}`，`date` 实测为毫秒时间戳（上海自然日直换）；只更新到发布后第 14 天（11-01 发布 → 11-01 至 11-15 共 15 条）。不带年份的 `"MM-DD HH:mm"` 字符串形态按 `note_info.post_time` 推年兼容（月日 ≥ 发布日取发布年，早于取发布年 + 1，跨年）。
- 刚发布的笔记短期内没有数据：列表行缺 `imp_count` 等键，`day` / `hour` 各列表为空；解析与页面都要有空态。
- `analyze/audience/trend` 是受众趋势，与按天数据无关，不采。
- 成本：每篇 3 次请求 + 3 次 1 秒间隔，实测 68 篇 4 分 17 秒（约 3.8 秒/篇）；「采集全部」按账号串行，总时长为各账号作品数之和 × 3.8 秒，每次采集都会发生。

## 2. 契约增量

按 tools.dofe.ai `docs/1116/yootun-mcp.md` 的命名规范：Workbench 面 `workbench_xhs_<capability>`，源 route `xhs_operation_<capability>`。

| 面 | 工具名 | 入参 | 出参 | 错误码 | 读/写 | 进普通会话 |
|---|---|---|---|---|---|---|
| Workbench | `workbench_xhs_collect_ingest_detail_batch`（源 `xhs_operation_collect_ingest_detail_batch`） | `accountId`、`runId`、`batchNo`、`idempotencyKey`（模板 `xhs:detail_ingest:{runId}:{batchNo}`，与服务端常量及 tools 契约文档同模板；与作品批次 `xhs:ingest:` 前缀隔离，同一 run 两种批次各自从 `batchNo=1` 编号）、`details`（≤50）：每项仅 `workId`、`kpi`、`fans`、`viewDaily[]`、`audience` 五键（不含 `capturedAt`——`captured_at` 由服务端自己写） | `{ ingestedWorkCount, failedWorkIds, replayed }` | `VALIDATION_ERROR`、`ACCOUNT_NOT_FOUND`、`RUN_NOT_FOUND`；单篇作品不存在记入 `failedWorkIds`，不整批失败 | 写 | 否 |
| Workbench | `workbench_xhs_work_detail_get`（源 `xhs_operation_work_detail_get`） | `accountId`、`workId` | 最新一份 `day` 的详情：`kpi`、`fans`、`audience`、`capturedAt`；尚未采到时 `kpi` 与 `audience` 为 null | `WORK_NOT_FOUND` | 读 | 是 |
| Workbench | `workbench_xhs_work_view_trend`（源 `xhs_operation_work_view_trend`） | `accountId`、`workId`、`days`（缺省 7，上限 14） | `points[]`：`{ day, viewCount }`，按 `day` 升序，取最新 `days` 天 | `WORK_NOT_FOUND` | 读 | 是 |

字段口径：

- `kpi`：`impCount` ← `impl_count`、`viewCount` ← `view_count`、`likeCount`、`commentCount`、`collectCount`、`shareCount`、`riseFansCount` ← `rise_fans_count`、`interactionCount`（响应有则取，无则取赞 / 评 / 藏 / 享之和，以样本为准）、`viewTimeAvgS` ← `view_time_avg`、`coverClickRatePct` ← `cover_click_rate`、`fullViewRatePct` ← `full_view_rate`。
- `fans`：`impRateWithFans`、`viewRateWithFans`、`likeRateWithFans`、`commentRateWithFans`、`collectRateWithFans`、`shareRateWithFans`、`interactionRateWithFans`、`coverClickRateWithFans`、`viewTimeAvgWithFans`，均取自 `note/base` 的 `*_with_fans`，缺失为 null。
- `viewDaily[]`：`day`（YYYY-MM-DD，按实测事实推年）、`viewCount`（当日增量）。
- `audience`：`viewSource[]`（`sourceType` int ≥0 必填、`title`、`valuePct` 0..100 必填——缺失 `sourceType` 或 `valuePct` 的行设备端直接丢弃，不上报 null；`info`：该来源的曝光 / 观看 / 点赞 / 收藏 / 评论 / 互动数与五项比率，键名钉死为 `clickRatePct` / `impRatePct` / `viewRatePct` / `interactionRatePct` / `viewTimeAvgS`，与 `kpi` 的 `coverClickRatePct` / `viewTimeAvgS` 同一 Pct/S 后缀约定）、`gender[]` / `age[]` / `city[]` / `interest[]`（`title`、`valuePct`）、`sourceUpdatedAt` ← `last_update_time`。

数据表（迁移 0095，共 4 张：三张数据表 + 详情批次账本表；数据表均以 `(account_id, work_id, day)` 唯一，同日重复投递覆盖为最新）：

- `xhs_operation_work_detail`：`run_id`、`captured_at` 与 `kpi` / `fans` 的各列（计数 BIGINT、比率与秒数 NUMERIC，缺失 NULL）。
- `xhs_operation_work_view_daily`：`view_count BIGINT`、`captured_at`。
- `xhs_operation_work_audience`：`view_source JSONB`、`gender JSONB`、`age JSONB`、`city JSONB`、`interest JSONB`（与 `xhs_operation_fans_profile` 的分布存法同构）、`source_updated_at timestamptz NULL`。
- `xhs_operation_collect_run_detail_batch`（批次账本）：与 `xhs_operation_collect_run_batch`（[1130 采集单](../../1130/features/xhs-collect-ingest.md)的作品批次账本）同构——`(run_id, batch_no)` 唯一，`status` / `work_count` / `succeeded_work_ids JSONB` / `failed_work_ids JSONB` / `error` / `created_at` / `updated_at`，重复投递返回既有账本（`replayed=true`）。

tools 契约文档对齐：`docs/1116/yootun-mcp.md` §Workbench 工具清单（待同步，随本单实现，2026-12-01）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `alembic/versions/20261201_0095_xhs_operation_work_detail.py` | 四张新表（三张数据表 + 详情批次账本） | 是 | §2 数据表 |
| tools.dofe.ai | `src/tools_dofe/services/xhs_operation/collect_detail.py`（新）、`collect_queries.py`（扩展） | 批次入库（账本 / 幂等 / 单篇 SAVEPOINT）与两个读查询 | 是 | 与 `collect_ingest.py` 的批次语义同构 |
| tools.dofe.ai | `src/tools_dofe/mcp/domains/xhs_operation/schemas.py`、`server.py` | 源 route 三工具 | 是 | §2 |
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/registry.py`、`policies.py`、`service_taxonomy.json`、`domains/yootun/workbench/server.py`、`mcp/capabilities.py`、`mcp/service_taxonomy.json` | Workbench 门面三工具与登记；`mcp/service_policies.py` 无需改（yootun 工具不进 legacy 政策表） | 是 | 既有 `workbench_xhs_*` 的登记路径 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md`、`docs/superpowers/catalogs/*-snapshot.json` | 契约文档与目录快照 | 是 | 目录快照随登记生成 |
| tools.dofe.ai | `tests/xhs_operation/test_collect_detail_batch.py`、`test_work_detail_queries.py` | 批次 / 幂等 / 单篇失败 / 空列表 / 推年 / 读查询用例 | 是 | 命名按被测功能 |
| tools.dofe.ai | `src/tools_dofe/models/entities.py`、`services/xhs_operation/collect_constants.py`、`collect_schemas.py` | 4 个实体；`DETAIL_INGEST_KEY_PREFIX` / `MAX_BATCH_DETAILS` / 趋势窗口常量；详情批次与读投影 DTO | 是 | §2 |
| tools.dofe.ai | `tests/mcp/test_service_catalog_snapshot.py`、`test_yootun_sdk_probe.py`、`test_douyin_publish_schedule_tools.py`、`tests/yootun/*` 计数断言 | 工具基数同步（yootun 快照 160→163、legacy 294→297、Workbench 面 117→120） | 是 | 新增 3 个工具后基线门禁即红 |
| docker-helm.dofe.ai | — | 不改 | — | 无新路由 / 队列 / env；Workbench 工具经既有 yootun-workbench 路由暴露（1130 批次同面 38 个工具未改路由即可达） |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/collector.ts`、`parse.ts`、`ingest.ts`、`runner.ts`、`handlers.ts`、`route.ts`、`schema.ts`、`locales.ts`、`idempotency.ts`、`runs.ts`、`client/accounts-machine.ts`、`client/AccountSidebar.tsx`、`client/WorksPanel.tsx` | 列表补截止时间；逐篇三接口采集与解析；详情批次入库；流程新阶段；两个新 action 与路由登记 | 是 | §1、§2 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/tests/fixtures/creator-api/*`、`tests/*.test.ts` | 实测样本入库；解析 / 入库 / 流程 / action 对账用例 | 是 | OVERVIEW.md 的样本约定 |
| yootun-agent | `yootun/docs/1130/features/xhs-collect-ingest.md`、`xhs-work-list.md` | 「随详情采集单」两处指向本文 | 是 | 防止两单口径悬空 |
| yootun-agent | `yootun/docs/1110/<分册>.md` | 无需改动 | 否 | 核对结论：分册只有工具映射表与 e2e 验收阶段，无采集流程阶段清单 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-01 | `main` | 建单 |
| tools 合入 `dev` | 2026-12-01 | `dev` | 迁移 0095 四表、三工具与登记；e2e 暴露的 `viewSource[].info` 五键名改为与 KPI 同款约定；`tests/mcp` 三处计数门禁同步。独立 review 可合入（0 P0 / 0 P1），review 建议的「写入中途失败只回滚该篇」用例已补 |
| docker-helm 部署测试环境 | 2026-12-07 确认 | — | 本单不改 docker-helm；tools 已通过 CI 部署（需求方确认） |
| yootun-agent 合入 `main` | 2026-12-01 | `main` | 详情采集挪到 `run_start` 之前（与抖音 / 视频号一致：run 内只剩背靠背写入，不引入心跳；实测 run 在服务端存活 4 秒，此前详情阶段在 run 内 4 分钟零写入导致租约过期）；载荷对齐（去 `capturedAt`、丢弃 `sourceType` / `valuePct` 为空的行、幂等键 `xhs:detail_ingest:`）；详情阶段停止语义与页面提示。未安排 review（用户要求直接验收），以 e2e 为准 |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见第 5 节真机项 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本） |

e2e（2026-12-01，本地 tools + 真实档案）暴露并修复的缺陷：

- 详情阶段在 run 内约 4 分钟零写入 → 服务端租约（120 秒）过期 → `ingest_daily` 报 `RUN_NOT_RUNNING`；作品数超过约 32 篇即触发。修法为改序，不引入心跳。
- 设备端与服务端对契约未钉死的细节各写各的：`details[].capturedAt` 多发、`viewSource[].info` 五键名不同、详情批次幂等键前缀不同（`xhs:ingest_detail:` 与 `xhs:detail_ingest:`）。三处均已在 §2 钉死。
- 残留观察：当日 10 次真实采集中有 2 次在打开页面 / 列表阶段以未分类错误（兜底码 `xhs_operation_request_failed`）失败——1 次与并发构建重叠、1 次无并发，均未复现。已为 `collect_failed` / `ingest_failed` 与详情阶段停止补上底层错误日志（只进 Host 日志），真机再现时可定位。

## 5. 验收

- [x] tools：`pytest tests/xhs_operation` 735 过、`tests/yootun` 391 过、`tests/mcp` 568 过；ruff 全仓 41 与基线持平、改动文件零问题；迁移往返 0094 → 0095 → 0094 表集合一致；本地 `tools/list` 120 个 Workbench 工具含三个新工具。
- [ ] docker-helm：不改；tools 已通过 CI 部署（需求方 2026-12-07 确认）；部署后 `curl tools/list` 核对三个新工具可达未单独执行。
- [x] yootun-agent：`pnpm --filter @yootun/dsh-xhs-workbench test`（node --test 234 + vitest 104 全过）、`node yootun/scripts/typecheck-tests.mjs --package dsh-xhs-workbench`（0 条）、`pnpm --filter @yootun/dsh-xhs-workbench build`（两道 bundle 校验过）、`pnpm run lint`、`pnpm run test:docs`；host 测试 action 对账含新 action。
- [x] e2e（2026-12-01，本地 tools + 真实档案，脚本与结果不入库）：「采集全部」阿睿说 68 篇 + 小包 11 篇均 completed，`work_detail` 与 `work_audience` 当日各 68 / 11 行（等于作品数），`work_view_daily` 924 / 112 行——均从发布日起连续，不足 15 行的篇目对应接口只给 14 天或平台无数据日；11-01 发布的笔记 KPI 曝光 89972 / 点赞 589 与实测样本一致，`work_view_trend(7)` 返回 7 点且末日为 11-15、`(14)` 返回 14 点；新发布笔记详情为空态；取消在详情阶段 → `cancelled` 且不建远端 run；复采两轮幂等（三表行数不变）；未知作品 `WORK_NOT_FOUND`、`days=99` 被 `XHS_ROUTE_INVALID_REQUEST` 拒绝；详情批次账本与作品批次各自从 `batch_no=1` 起编。当日两次未分类失败见第 4 节的残留观察。
- [x] 真机：随单 B 一并（2026-12-07 通过，版本 `0.2.3-alpha.3.4`）。
- [x] 实施单第 4 节回填完整。
