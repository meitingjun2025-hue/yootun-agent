# xhs-AI 报表服务端实施单（报表内核接入、xhs_operation_report 表、Celery 三任务、8 个工具、部署）

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-11-30 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 前置：[xhs-collect-ingest.md](xhs-collect-ingest.md)（日度表与作品表）、[xhs-accounts-overview.md](xhs-accounts-overview.md)（`account_metric_rows` / `account_fans_rows` / `count_works_in_window` 公开别名）

## 0. 背景与目标

### 0.1 现状

- tools 已有平台无关报表内核 `services/reporting/`（`store.py` 的 `ReportRecordMixin` 与 `ReportPlatform` 协议、`lifecycle.py` 的 `run_report` / `mark_report_failed` / `claim_report`、`schedule.py` 的定时补建、`dispatch.py` 的投递与对账、`periods.py` 的周期、`prompt.py` 的提示词加载、`model.py` 的大模型调用、`schema.py` 的输出校验、`versions.py`）；抖音与视频号各以一份 `reports.py` 适配接入，Celery beat 三条目（schedule-daily / schedule-weekly / reconcile）+ 专属 worker 消费 run 任务。
- 小红书第 2 单已入库账号日度（18 列）、粉丝日度、粉丝画像、作品当前值与日度快照；第 3、4 单提供作品与总览查询。报表数据 = 这三源的周期聚合，无额外采集。
- 小红书工作台「报表」tab 在第 3 单为禁用占位；Agent 面有 10 个 `yootun_xhs_*` 仿写与搜索工具，无报表工具。

### 0.2 目标

tools 新增 `xhs_operation_report` 表、`services/xhs_operation/reports.py`（`ReportPlatform` 适配 + 提示词 + 数据组装）、`config/modules/xhs_operation.toml` 的 `[report]` 段与 `xhs_operation_report_prompt.md`、Celery 三任务与 beat 三条目、专属队列 `tools.xhs_operation_report`；8 个工具（源 route 3 + Workbench 门面 3 + Agent 面 2）；docker-helm 新增 worker。报表为日报 / 周报两种，按账号全量（未删除）生成，数据口径与第 4 单总览一致（复用同一份行查询与窗口计数，不另立口径）。

### 0.3 与视频号的同构与差异

| 项 | 视频号 | 小红书（本单） | 依据 |
|---|---|---|---|
| 表 | `wx_channels_operation_report`（`ReportRecordMixin`） | `xhs_operation_report`（同 Mixin，逐列同构） | 内核契约 |
| `ReportPlatform` 15 字段 | `wx_channels_operation/reports.py` `_platform()` | `xhs_operation/reports.py` `_platform()`，`job_namespace="xhs-operation-report"`、`metadata_domain="xhs_operation"` | 内核契约 |
| 队列 | `tools.wx_channels_operation`（专属 worker） | **`tools.xhs_operation_report`**（新专属 worker）——`tools.xhs_operation` 已被仿写任务占用（prefork 2、stop_grace 27m），报表大模型长任务不能与之共享 | docker-helm 现状 |
| beat 三条目 | `wx-channels-report-schedule-daily` / `-weekly` / `-reconcile` | `xhs-operation-report-schedule-daily` / `-weekly` / `-reconcile`（队列 `tools.maintenance`） | 同构 |
| 工具 | 源 3 + Workbench 3 + Agent 2 | 同左（8 个） | 同构 |
| 配置 | `[report]` 段：`low_base_plays` / `hot_play_threshold`（播放口径） | `[report]` 段：`hot_imp_threshold`（爆款曝光阈值）/ `low_base_imps`（低曝光基数阈值）——小红书曝光与观看是两个指标，爆款按曝光判 | 口径差异 |
| 数据组装 | `build_data`：账号 + 作品 + 日度 + 画像 | 同构；指标名按小红书（`imp_count` / `view_count` / `collect_count` / `fans_gain_count` / `avg_view_time_s` / `cover_click_rate_pct`） | 口径差异 |
| 提示词 | `xhs_operation_copywriting_prompt.md` 风格（中文、结构化） | `xhs_operation_report_prompt.md`：对照视频号报表提示词骨架，指标改为小红书口径，去掉视频号特有的完播率族 | 用户定案：不套抖音完播率族 |

## 1. 范围

做：

- **tools.dofe.ai**：`models/entities.py` 的 `XhsOperationReportRecord`；alembic `20261130_0094_xhs_operation_report.py`（单表）；`core/config/xhs_operation.py` 的 `XhsReportConfig`（若该文件已存在则追加 `[report]` 段解析）；`services/xhs_operation/reports.py`；`config/modules/xhs_operation.toml` `[report]` 段；`config/modules/xhs_operation_report_prompt.md`；`tasks/xhs_operation.py` 三任务 + `celery_app.py` beat 三条目 + `tasks/celery_app.py` 的 import；源 route 3 工具；Workbench 门面 3；Agent 面 2；注册 / 策略 / taxonomy / 两份 snapshot / golden / 基线哈希同步；契约文档；测试。
- **docker-helm.dofe.ai**：`docker-compose.yml` 新增 `tools-worker-xhs-operation-report`（extends `tools-worker`，队列 `tools.xhs_operation_report`，`stop_grace_period: 12m`，并发缺省 2）；Jenkins 无需改（随镜像部署）。
- **yootun-agent**：本单不改（第 6 单 `xhs-report-client` 接入）。

不做：

- 不做月报、不做自定义周期、不做多账号分别生成（按全量账号生成，与视频号一致）；
- 不做报表导出（xlsx / pdf）、不做投递（邮件 / 企微）；
- 不改报表内核 `services/reporting/` 任何文件（内核是平台无关的单一事实源；若适配中发现内核缺口，单独立项）；
- 不改 `tools.xhs_operation` 队列与仿写 worker。

## 2. 契约增量

### 2.1 工具清单

| 面 | 工具名 | 读/写 | 用途 |
|---|---|---|---|
| 源 route `xhs_operation` | `xhs_operation_report_list` | 读 | 报表列表（默认每周期最新一行；游标分页） |
| 源 route | `xhs_operation_report_get` | 读 | 报表详情（含 `result_json` / `summary` / `coverage_summary`） |
| 源 route | `xhs_operation_report_regenerate` | 写 | 同周期追加 `version+1` 并投递；中风险无需确认；幂等 |
| Workbench `xhs` | `workbench_xhs_report_list` | 读 | 等价迁移 |
| Workbench | `workbench_xhs_report_get` | 读 | 等价迁移 |
| Workbench | `workbench_xhs_report_regenerate` | 写 | 等价迁移 |
| Agent `yootun` | `yootun_xhs_reports_list` | 读 | 普通会话只读；进普通会话 = 是（`READ_TOOLS` 免审批，第 6 单登记） |
| Agent | `yootun_xhs_report_get` | 读 | 同上 |

进普通会话：Workbench 面否；Agent 面两个读工具是。

### 2.2 表 `xhs_operation_report`

`ReportRecordMixin` 全部列（`report_id` PK / `report_type` / `period_start` / `period_end` / `version` / `status` / `input_snapshot_hash` / `coverage_summary` / `result_json` / `summary` / `prompt_version` / `model` / `output_schema_version` / `attempt_count` / `error_code` / `error_message` / `is_current` / `lease_expires_at` / `dispatch_status` / `celery_task_id` / `dispatch_attempt_count` / `dispatch_error` / `enqueued_at` / `started_at` / `finished_at` / `created_at` / `updated_at`）+ 唯一索引 `(report_type, period_start, version)`（`period_end` 由报表类型与起始日决定，与视频号迁移及内核 `ReportRecordMixin` 一致） + 部分唯一索引 `(report_type, period_start, period_end) WHERE is_current`（与视频号迁移 `20261126_0092` 逐列同构）。

### 2.3 `ReportPlatform` 适配（`services/xhs_operation/reports.py`）

15 字段逐项对照视频号 `_platform()`：`model=XhsOperationReportRecord`、`job_namespace="xhs-operation-report"`、`metadata_domain="xhs_operation"`、`enqueue=_enqueue_report`（投递到 `tools.xhs_operation_report`，任务名 `tools_dofe.xhs_operation_report_run`）、`models_client` / `api_key_available`（复用 Models 网关，与视频号同模块级接缝）、`prompt_rel_path="config/modules/xhs_operation_report_prompt.md"`、`prompt_error_subject="xhs operation report"`、`config=xhs_report_config`、`schedule_entries`（日报 / 周报两条，`guard_hour` / `guard_weekday` 从配置）、`effective_accounts`（全部 `delete_state='none'`）、`signals` / `coverage` / `build_data` / `build_ai_input`（见 2.6）、`placeholder_input_hash`。

公开入口薄转调内核：`run_report` / `mark_report_failed` / `claim_report` / `list_reports` / `get_report` / `regenerate_report` / `schedule_reports` / `dispatch_pending` / `reconcile_reports`（签名与视频号同名入口一致）。

### 2.4 Celery 三任务（`tasks/xhs_operation.py`）

| 任务名 | 队列 | 行为 |
|---|---|---|
| `tools_dofe.xhs_operation_report_run` | `tools.xhs_operation_report` | `claim_report` → `run_report`；异常 `mark_report_failed`（只记类型） |
| `tools_dofe.xhs_operation_report_schedule` | `tools.maintenance` | beat tick：`schedule_reports(XHS_REPORT_PLATFORM, db)`（建行 + 投递）；`enabled=false` no-op |
| `tools_dofe.xhs_operation_report_reconcile` | `tools.maintenance` | `reconcile_reports(...)`（租约回收 / 超期重投 / 重投上限终结） |

`celery_app.py` beat 三条目：`xhs-operation-report-schedule-daily`（`crontab(hour=daily_hour, minute=0)`）、`-weekly`（`day_of_week` / `hour`）、`-reconcile`（`timedelta(seconds=reconcile_interval_seconds)`），全部 `options={"queue": "tools.maintenance"}`。

### 2.5 配置 `config/modules/xhs_operation.toml` `[report]` 段

```toml
[report]
enabled = true
timezone = "Asia/Shanghai"
daily_hour = 11
weekly_day_of_week = 1
weekly_hour = 12
model = "minimax-m3"
request_timeout_seconds = 180
max_output_tokens = 6000
max_attempts = 3
task_soft_time_limit_seconds = 660
task_time_limit_seconds = 720
lease_seconds = 780
dispatch_timeout_seconds = 180
dispatch_max_attempts = 3
reconcile_interval_seconds = 60
max_top_works = 10
hot_imp_threshold = 100000        # 爆款曝光阈值（报表独立口径，跨账号可比）
low_base_imps = 10000             # 低曝光基数阈值：低于该值时降低比率波动的解读强度
max_input_bytes = 262144
max_payload_bytes = 524288
max_catchup_periods = 4

[report.alerts]
# 与视频号同构（告警接收方 / 阈值），缺省关闭
```

`XhsReportConfig`（`core/config/xhs_operation.py`）：字段与 `WxReportConfig` 同构，`low_base_plays` → `low_base_imps`、`hot_play_threshold` → `hot_imp_threshold`；`model_validator` 预算闭合：`max_attempts × request_timeout < soft < hard < lease`。

### 2.6 数据组装与提示词

`result_json.data` 是客户端渲染的唯一数据源：页面经共享报表包 `@yootun/dsh-client-report` 读取，键集与抖音 / 视频号同形，数值口径按小红书。`build_data(db, *, account_ids, period_start, period_end)` 返回：

| 键 | 内容 |
|---|---|
| `period` | `{ type, start, end }` |
| `generatedAt` | 生成时刻 |
| `coverage` | 账号覆盖：总数 / 已覆盖 / 核心可用 / 上次采集时刻 / 缺采账号清单（原因 `session_expired` / `not_collected` / `no_data`）/ 四信号计数 |
| `coreMetrics` | 矩阵核心指标（第 4 单 `account_metric_rows` 窗口求和 + 3 比率加权，与 `accounts_overview.summary.totals` 同口径）；每项 `{ key, label, value, prevValue, changePct, available, goodDirection }` |
| `accounts` | 账号行：`accountId` / `nickname` / `redId` / `fanCount` / `eachAvailable` / `sessionStatus` / `ownerName`（恒 null）/ `marks`（空数组）/ `metrics { imp, view, netFans, publishes, likes, collects, comments, shares }`（按账号窗口求和；无行 → null 不补 0；`publishes`：窗口内有发布记录 → 条数，无记录但有日度行 → 0，缺采 → null） |
| `works` | 窗口内发布（`publish_time` 在周期内）的作品，按曝光增量降序取 `max_top_works`。作品行 `metrics`：`impDelta` / `viewDelta` / `likeDelta` / `collectDelta` / `commentDelta` / `shareDelta` / `fansGainDelta`（周期内快照首末日差分：末日快照 − 首日快照；只有一个快照时增量 = 该快照值 − 0 并标注 `singleSnapshot = true`；任一端 NULL → 增量 null）+ `impTotal`（当前累计曝光）+ `avgViewTimeS` / `coverClickRatePct`（窗口内最后一个快照的值，比率不做差分）；另有 `noteType`（`normal` 图文 / `video` 视频）、`publishTime`、`isHot` |
| `worksOmittedCount` | 超出 Top N 的作品数 |
| `anomalies` | 空数组（本期不做异常检测规则） |
| `trendSeries` | 日报近 7 天、周报近 4 周（含本期）的 `{ days, bars, line }`：`bars` = 窗口内矩阵曝光增量合计，`line` = 窗口内矩阵净增粉丝合计；整窗口无行 → null |
| `fans` | `netRiseFans` / `totalFans` / `trendDaily[]`（`{ day, fans_count }`，矩阵粉丝总数存量） |
| `profiles` | 周期内最新画像四维（性别 / 年龄 / 城市 / 兴趣）按粉丝数加权聚合 |

`build_ai_input`：`build_data` 结果裁剪为模型输入 `{ period, metrics, accounts, works, worksOmittedCount, fans, profiles, coverage, hotImpThreshold, lowBaseImps }`（`metrics` 来自 `coreMetrics`；大小 ≤ `max_input_bytes`，超限 → `REPORT_ERROR_INPUT_TOO_LARGE`）。

`signals(db, ...)`：`insufficient` 判定同视频号（无账号 / 周期内无任何日度行 → `REPORT_STATUS_INSUFFICIENT`，不调模型）。

提示词 `xhs_operation_report_prompt.md`（`promptVersion: xhs-report-v1`）的依据：

- **小红书官方没有公开的笔记评判标准、推荐权重或及格阈值。** 可依据的官方口径只有数据中心指标定义（即入库字段）与蒲公英的复盘框架（流量 / 内容 / 种草，面向商业投放）。行业流传的互动加权模型（收藏 / 评论 / 分享权重高于点赞）与绝对阈值（完播 ≥ 40%、点击率 ≥ 11% 等）均为推测、来源不一。
- 库里没有视频 2 秒跳出率 / 5 秒完播率，也没有同类创作者对比数据（`analyse_infos`），提示词不得引用。
- 提示词结构：事实边界（只做输入内对比：本期对上期、本期作品对同账号其他作品、单账号对矩阵；缺失不当 0；低曝光基数不强解读）→ 指标口径表（官方字段）→ 评判框架（流量漏斗「曝光 → 封面点击 → 观看 → 互动 → 涨粉」定位瓶颈；图文与视频分判据；互动权重只作解读方向且标注非官方、不打分；日报与周报的差异）→ 六步分析（周期概览 / 漏斗诊断 / 爆款拆解 / 粉丝与画像 / 问题诊断 / 下周期建议）→ 输出 JSON（复用内核 `schema.py`：`summary` / `facts` / `inferences` / `recommendations` / `limitations`，`REPORT_OUTPUT_SCHEMA_VERSION` 不变）→ 输出要求（中文、无内部键名、每条 60 字以内、每类至多 5 条、不用感叹号）。
- **行业绝对阈值不写入生产提示词**（避免类目差异导致系统性误导）；是否以「行业参考、非官方」形式加入，待用户决定。

### 2.7 docker-helm 部署

`docker-compose.yml` 在 `tools-worker-xhs-operation` 块之后新增：

```yaml
  # xhs_operation 小红书 AI 报表（1130 第 5 单）单次调用大模型（软时限 660s /
  # 硬时限 720s），长任务，与仿写 worker、通用 tools-worker 隔离，独立队列 + prefork。
  tools-worker-xhs-operation-report:
    extends:
      service: tools-worker
    container_name: dofe-tools-worker-xhs-operation-report
    stop_grace_period: 12m
    command:
      - celery
      - -A
      - tools_dofe.tasks.celery_app.celery_app
      - worker
      - --pool=${TOOLS_XHS_REPORT_WORKER_POOL:-prefork}
      - --loglevel=info
      - --without-mingle
      - --without-gossip
      - -n
      - xhs-operation-report@tools_dofe
      - -Q
      - tools.xhs_operation_report
      - --concurrency
      - ${TOOLS_XHS_REPORT_WORKER_CONCURRENCY:-2}
      - --prefetch-multiplier
      - '1'
```

nginx / route-registry 不改（工具经既有 `/mcp/yootun-workbench` 与 `/mcp/tools/xhs-operation` 暴露）。

### 2.8 工具入参 / 出参（与视频号逐字段同构）

- `report_list`：`reportType: "daily"|"weekly"|None`、`periodStart: YYYY-MM-DD|None`、`status: "pending"|"running"|"succeeded"|"failed"|"insufficient"|None`、`limit: 1..100 = 20`、`cursor: str|None`、`allVersions: bool = False` → `{items: [report 投影], nextCursor: str|null}`；游标非法 → `INVALID_CURSOR`。
- `report_get`：`reportId` → `{report: report 投影（含 result_json / summary / coverage_summary / error_code / error_message / version / is_current / poll_interval_seconds）}`；不存在 → `REPORT_NOT_FOUND`。
- `report_regenerate`：`reportId`、`idempotencyKey`（模板 `xhs:report_regenerate:{reportId}:{attemptUuid}`）→ `{report, reused: bool}`；同周期已有 pending / running → `reused=true` 不重复派发；非 current 入口自动解析到 current 行；中风险无需确认。

report 投影字段 = 视频号 `report_payload`（`report_id` / `report_type` / `period_start` / `period_end` / `version` / `status` / `summary` / `coverage_summary` / `error_code` / `error_message` / `is_current` / `created_at` / `finished_at` / `dispatch_status`）。

### 2.9 错误码

内核码（`services/reporting/store.py` re-export）：`REPORT_ERROR_*` 与 `REPORT_STATUS_*`；工具层：`INVALID_CURSOR`、`REPORT_NOT_FOUND`、`VALIDATION_ERROR`、`INVALID_IDEMPOTENCY_KEY`、`IDEMPOTENCY_CONFLICT`（视频号同名）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `models/entities.py` | +`XhsOperationReportRecord` | 是 | 2.2 |
| tools.dofe.ai | `alembic/versions/20261130_0094_xhs_operation_report.py` | 新增（`down_revision = "20261130_0093"`） | 是 | 2.2 |
| tools.dofe.ai | `core/config/xhs_operation.py` | +`XhsReportConfig` / `xhs_report_config()`（若文件已存在则追加） | 是 | 2.5 |
| tools.dofe.ai | `services/xhs_operation/reports.py` | 新增（适配 + 数据组装 + 入口） | 是 | 2.3 / 2.6 |
| tools.dofe.ai | `config/modules/xhs_operation.toml`、`xhs_operation_report_prompt.md` | `[report]` 段；提示词 | 是 | 2.5 / 2.6 |
| tools.dofe.ai | `tasks/xhs_operation.py`、`tasks/celery_app.py` | 三任务 + beat 三条目 | 是 | 2.4 |
| tools.dofe.ai | `mcp/domains/xhs_operation/{schemas,server}.py` | +3 源能力 | 是 | 2.1 |
| tools.dofe.ai | `mcp/capabilities.py`、`service_policies.py`、`mcp/service_taxonomy.json`（legacy） | 41→44；manifest +3（2 读 1 写 medium/confirm=False）；policy +3；taxonomy +3 | 是 | 契约不变式 |
| tools.dofe.ai | `mcp/domains/yootun/{registry,policies}.py`、`service_taxonomy.json`、`workbench/server.py`、`agent/server.py` | Workbench 114→117、manifest 155→160（Workbench +3、Agent +2）、Agent `AGENT_TOOLS` 41→43、+3 门面、+2 Agent、`assert` 同步 | 是 | 契约不变式 |
| tools.dofe.ai | 两份 snapshot / golden / 基线哈希 / 计数测试 | 同步 | 是 | 第 2–4 单同模式 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md` | §2 Agent 面 +2、§4.1 35→38、§4.1.1 +3、§8/§11 计数 | 是 | 契约文档 |
| tools.dofe.ai | `tests/xhs_operation/test_reports.py`、`test_report_tasks.py`、`tests/yootun/test_workbench_xhs.py`、`test_agent_xhs_reports.py` | 新增 / 追加 | 是 | 附录 B |
| docker-helm.dofe.ai | `docker-compose.yml` | +`tools-worker-xhs-operation-report` | 是 | 2.7 |
| docker-helm.dofe.ai | `nginx/`、`runtime/mcp-gateway/route-registry.yml`、`jenkins/` | 不改 | 否 | 无新路由 / 入口 |
| yootun-agent | — | 不改 | 否 | 第 6 单 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文 + 1130 索引） | 2026-11-30 | `main` | 首版建单 |
| tools 合入 `dev` | 2026-12-01 | `feat/xhs-report-server` → `dev`（基于第 4 单分支） | 开发完成（2026-11-30 主体；2026-12-01 提示词按调研定稿重写、作品行补评论 / 涨粉增量与最近快照比率、`result_json.data` 对齐共享报表包读取契约）；独立 review 0 P0 / 0 P1 / 3 P2（`build_profiles` 逐账号查询可延后；`publishes` 双口径为设计如此；索引描述笔误已回填本文）；2026-12-01 快进合入 `dev`，其后已推送，本地联调通过，见 [验收记录](../01-local-acceptance-20261201.md) |
| docker-helm 部署测试环境 | 2026-12-07 确认 | `master` | worker 块已合入 `master` 并推送，已通过 CI 部署（需求方确认）；部署后 `docker compose config -q`、`docker ps` 核对 worker、worker 日志确认消费 `tools.xhs_operation_report` 队列、`curl tools/list` 核对 8 个工具，四项核对未单独执行；2026-12-01 本机静态核对队列名与 tools 常量一致，见 [验收记录](../01-local-acceptance-20261201.md) |
| yootun-agent 合入 `main` | | — | 不涉及（第 6 单） |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见 5.2 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本） |

## 5. 验收

### 5.1 自动验收（开发侧执行）

- [x] tools：`uv run pytest tests/xhs_operation/ tests/yootun/ tests/mcp/ -q` 全绿（117 / 160 / 44 / Agent 43）；`ruff src tests` 与基线一致；真实 FastMCP `tools/list` 核对 8 个新工具 `inputSchema`。
- [x] 迁移：`alembic upgrade head` 建表 + 两个索引；`downgrade -1` 删表（临时库或开发库往返后回到 0093）。
- [x] Celery（任务注册、队列、软硬时限、beat 三条目经 `celery_app.tasks` 注册表离线核对；`inspect registered` 需运行中的 broker，待部署环境）：`celery -A tools_dofe.tasks.celery_app.celery_app inspect registered` 含三任务；beat 配置加载无错（`enabled=false` 时 schedule no-op 有用例）。2026-12-07 已通过 CI 部署（需求方确认）；`inspect registered` 在部署环境未单独执行。
- [x] 内核零改动：`git diff` 不触碰 `services/reporting/`。
- [ ] docker-helm：`docker compose config` 语法通过；测试环境部署后 `docker ps | grep xhs-operation-report` 存在；worker 日志显示消费 `tools.xhs_operation_report` 队列。2026-12-07 已通过 CI 部署（需求方确认）；部署后三项核对未单独执行。
- [ ] 端到端（测试环境，需 Models 网关）：手动 `regenerate` 一个日报 → 轮询到 `succeeded`，`result_json` 通过内核 schema 校验；`enabled=false` 时 beat tick 不建行。2026-12-07 真机验收通过（见 5.2）；测试环境的 `result_json` schema 校验与 `enabled=false` 时 beat tick 不建行两项核对未单独执行。

### 5.2 真机验收（用户执行，第 6 单接入页面后）

验收记录：2026-12-07 用户确认真机验证通过（版本 `0.2.3-alpha.3.4`）。

| # | 步骤 | 预期 |
|---|---|---|
| R1 | 进入「报表」tab | 日报 / 周报列表；默认每周期最新一行 |
| R2 | 打开一条已生成报表 | 章节完整（概览 / 指标 / 爆款 / 粉丝 / 诊断 / 建议）；指标为小红书口径，无完播率族 |
| R3 | 点「重新生成」 | 新版本 `pending` → 轮询 → `succeeded`；同周期已有 pending 时按钮禁用 |
| R4 | 无采集数据的账号 | 报表状态 `insufficient`，不调模型 |

### 5.3 本地联调记录

- 开发侧自动验收（2026-12-01）：`pytest tests/xhs_operation/ tests/yootun/ tests/mcp/` 全绿；`ruff check src tests` 与分支基线一致（受审文件 0 错误）；临时库迁移往返两次通过（`0093` → `0094` → 删表 → 再升，索引、CHECK、部分唯一索引逐项核对），`.env` 指向的开发库未做迁移；真实 FastMCP `tools/list` 为 `xhs_operation` 44、Workbench 117、Agent 43，8 个新工具 inputSchema 逐字段核对；Celery 三任务与 beat 三条目核对；两份 service catalog snapshot 锁定校验通过；`services/reporting/` 零改动；提示词 `xhs-report-v1` 加载通过，引用的输入键与 `build_ai_input` 输出逐键一致。
- 端到端（测试环境，需 Models 网关）与部署核对：本地真实数据 e2e 见下条；2026-12-07 已通过 CI 部署（需求方确认），测试环境的部署核对未单独执行。
- 本地联调（2026-12-01）：模拟 beat 触发调度建行，真实模型生成成功，「重新生成」新版本成功并切换为当前版本，幂等重放返回同一报表；页面侧 R1–R3 经 Playwright 截图验收通过。同周期已有 pending 或 running 时服务端直接返回该运行，重复点击不产生第二个版本；防重复由确认弹层与服务端承担，按钮不禁用（与抖音、视频号一致）。部署环境三项在部署环境未单独核对，详见 [验收记录](../01-local-acceptance-20261201.md)。

## 附录 A：逐文件规格

### A1 tools.dofe.ai（分支 `feat/xhs-report-server`，基于 `feat/xhs-accounts-overview`）

| 文件 | 规格 |
|---|---|
| `models/entities.py` | `XhsOperationReportRecord(ReportRecordMixin, Base)`，`__tablename__ = "xhs_operation_report"`，两个索引与视频号同名改前缀 |
| `alembic/versions/20261130_0094_xhs_operation_report.py` | 逐列对照 `20261126_0092_wx_channels_report.py`；downgrade 删表 |
| `core/config/xhs_operation.py` | `XhsReportConfig` / `XhsReportAlertsConfig` / `xhs_report_config()`；若文件已有仿写配置则追加 `[report]` 解析 |
| `services/xhs_operation/reports.py` | `_REPORT_PROMPT_REL_PATH` / `_PROMPT_ERROR_SUBJECT` / `_PLACEHOLDER_HASH`；`ReportParams`；`_schedule_entries`；`_enqueue_report`；`_models_client` / `_api_key_available`；`effective_accounts`；`build_report_data`（2.6 全部键，含 `build_trend_series`、账号行 `metrics`、作品行差分与最近快照比率）；`build_ai_input`；`_platform_signals` / `_platform_coverage` / `_platform_build_data` / `_platform_build_ai_input`；`_platform()`；十个公开入口薄转调 |
| `config/modules/xhs_operation.toml` | `[report]` + `[report.alerts]` |
| `config/modules/xhs_operation_report_prompt.md` | 2.6 的提示词结构；指标口径表逐键对照 `build_ai_input` 输出；输出 JSON 与内核 `schema.py` 一致 |
| `tasks/xhs_operation.py` | 三任务（`StandardTask`） |
| `tasks/celery_app.py` | import + beat 三条目 |
| `mcp/domains/xhs_operation/{schemas,server}.py` | `XhsReportListInput` / `XhsReportGetInput` / `XhsReportRegenerateInput`；3 函数 + `add_tool` |
| `mcp/domains/yootun/workbench/server.py`、`agent/server.py` | Workbench +3；Agent +2（`yootun_xhs_reports_list` / `yootun_xhs_report_get`，`domain=YOOTUN_AGENT_DOMAIN`） |
| 注册四处 + 两份 snapshot + golden | 第 2–4 单同模式；Agent 面计数 41→43 |
| `docs/1116/yootun-mcp.md` | §2 / §4.1 / §4.1.1 / §8 / §11 |
| `tests/xhs_operation/test_reports.py` | B 的 T1–T6 |
| `tests/xhs_operation/test_report_tasks.py` | T7–T9 |
| `tests/yootun/test_workbench_xhs.py`、`test_agent_xhs_reports.py` | T10–T11 |

### A2 docker-helm.dofe.ai（分支 `master`，commit 直接提交）

| 文件 | 规格 |
|---|---|
| `docker-compose.yml` | 2.7 的 worker 块，放在 `tools-worker-xhs-operation` 之后、douyin 分析 worker 之前 |

## 附录 B：测试矩阵

| # | 层 | 被测行为 | 文件 |
|---|---|---|---|
| T1 | 服务层 | `list_reports` 默认最新 / `allVersions` / 游标 / `INVALID_CURSOR` | `tests/xhs_operation/test_reports.py` |
| T2 | 服务层 | `get_report` 存在 / `REPORT_NOT_FOUND` | 同上 |
| T3 | 服务层 | `regenerate_report`：追加 version / 同周期 pending 复用 / 幂等键重放 / 非 current 解析 | 同上 |
| T4 | 服务层 | `build_report_data`：窗口求和与比率加权 / 账号行 `metrics` 求和与 null、`publishes` 三分支 / 作品快照差分（两快照 / 单快照 / 首日 NULL / 无快照）与最近快照比率 / Top-N / `trendSeries` 7 与 4 窗口、缺窗口 null / `anomalies` 为空 / 画像聚合；`build_ai_input` 的 `metrics` 来自 `coreMetrics` | 同上 |
| T5 | 服务层 | `signals`：无账号 / 无日度 → insufficient 不调模型 | 同上 |
| T6 | 服务层 | `build_ai_input` 超 `max_input_bytes` → `REPORT_ERROR_INPUT_TOO_LARGE` | 同上 |
| T7 | Celery | 三任务注册与队列名；`run` 任务 claim → run → 异常 mark_failed（mock 内核） | `tests/xhs_operation/test_report_tasks.py` |
| T8 | Celery | beat 三条目的 crontab 与配置值一致；`enabled=false` no-op | 同上 |
| T9 | 配置 | `XhsReportConfig` 预算闭合校验拒绝非法组合；toml 加载 | `tests/core/test_xhs_report_config.py` |
| T10 | 契约 | 117 / 160 / 44 / Agent 43；8 工具 inputSchema parity；Agent 面两工具在 `READ_TOOLS` 口径 | `tests/yootun/*` |
| T11 | 门面 | Workbench 3 + Agent 2 经真实 FastMCP 调用（mock 报表服务） | `tests/yootun/test_workbench_xhs.py`、`test_agent_xhs_reports.py` |
| T12 | 部署 | `docker compose config`；测试环境 worker 存在且消费队列 | docker-helm |
| T13 | 端到端 | 手动 regenerate → succeeded；`result_json` 过 schema | 测试环境 |
| T14 | 真机 | 5.2 R1–R4 | 第 6 单后 |
