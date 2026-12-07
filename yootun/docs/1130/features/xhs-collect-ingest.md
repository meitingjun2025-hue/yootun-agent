# xhs-小红书采集入库实施单（账号表、采集 run、作品与日度入库）

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-11-30 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 契约字段事实源：[fixture OVERVIEW.md](../../../plugins/dsh-xhs-workbench/tests/fixtures/creator-api/OVERVIEW.md)

## 0. 背景与目标

### 0.1 现状

- 小红书工作台设备端只采集笔记管理页 `posted` 列表（[collector.ts](../../../plugins/dsh-xhs-workbench/src/collector.ts)），落本地快照 v1，不入库；服务端没有小红书账号 / 作品 / 日度任何表，Workbench 面 `xhs` 域只有仿写任务与看板 19 个工具。
- 抖音与视频号的数据通路是「客户端采集 → `workbench_<domain>_collect_*` 入库 tools 服务端 → 页面经 Workbench MCP 查询」。抖音的 run 模型（服务端生成 `runId`、设备端 `attemptId` 作幂等键段、租约 / 心跳 / `not_in_list` 结算、`publishSince` 固定字面量校验）与入库语义（当前值完整覆盖 + 缺失置 NULL 记 `data_gap`、作品按日快照、账号日度 upsert 只更新非 NULL 列、累计计数列假清零写侧防御）已在本仓与 tools 仓稳定运行。
- 第 1 单已落盘创作者中心五组接口样本（[xhs-creator-api-probe.md](xhs-creator-api-probe.md)），字段级事实源已具备。

### 0.2 目标

在现有 `xhs` 域上追加数据通路，不另起 MCP：tools 新增 `xhs_operation_` 前缀 8 张表与 10 个工具（源 route 与 Workbench 门面各 10 个，同抖音 / 视频号双暴露）；本仓设备端在现有 `collect.start` 编排中接入入库链（`parse.ts` 解析 fixture 结构、`collector.ts` 扩展采集数据中心、`runs.ts` 持久化、`ingest.ts` 幂等重试、`runner.ts` 编排），`collect.status` 从进程内存改为 runs.json + 远端 `run_get` 投影。

### 0.3 与抖音 / 视频号的同构点与差异

| 项 | 抖音 | 视频号 | 小红书（本单） | 依据 |
|---|---|---|---|---|
| 工具暴露 | 源 route + Workbench 门面双暴露 | 同左 | 同左（源 route 新增 10 个 `xhs_operation_*`） | 契约测试 `test_source_capability_mapping_targets_real_legacy_tools` 要求源能力必须真实注册；用户要求对齐抖音 / 视频号 |
| `runId` 来源 | 服务端 `uuid4()` | 设备端 UUID | **服务端生成**（抖音方式），幂等键 `xhs:run_start:{runAttemptId}` | 本仓移植抖音 `ingest.ts` / `runs.ts`，改动最小 |
| 采集范围 | `publishSince` 固定 `2026-05-31T16:00:00Z` | 无 | 同抖音：`WORK_PUBLISH_SINCE_ISO` 固定字面量，`PUBLISH_SINCE_MISMATCH` 零副作用拒绝 | 用户 2026-11-30 定案 |
| 作品日度 | 列表累计值 → 当日快照；详情 `play_trend_daily` 回填 | 官方给当日增量 | 列表累计值 → 当日快照（本单）；逐篇 `note/base.day` 增量回填随[详情采集单](../1201/features/xhs-work-detail-ingest.md) | fixture §5.1 / §5.2 |
| 账号日度 | 单表 `douyin_account_daily`（dashboard + fans 合一） | 分表 `account_metric_daily` / `fans_daily` / `fans_profile` | 分表（视频号方式）：`account/base` 与 `fans/overall_new` 两个接口的日期序列范围不对齐（样本相差 1 天），不能按行合并 | fixture §5.4 / §5.5；探测核对 |
| 假清零防御 | 五个累计计数列 | 无 | 六个累计计数列（曝光 / 观看 / 点赞 / 收藏 / 评论 / 分享） | 对齐抖音写侧防御 |
| 批次类型 | 单类型 `works` | 四类型 | 单类型 `works`（本单）；日度走独立工具 `ingest_daily` | 抖音方式 |
| 账号删除 | `account_remove` 墓碑 | 同左 | **本单不做**，远端墓碑删除随第 3 单导航重组接入；本地 `account.removeLocal` 行为不变 | 范围控制 |

## 1. 范围

做：

- **tools.dofe.ai**：8 张表 + alembic 迁移（纯增量）；服务层 `services/xhs_operation/collect_*.py`（accounts / runs / ingest / serializers / constants / common / schemas）；源 route `xhs_operation` 新增 10 个工具；Workbench 门面新增 10 个 `workbench_xhs_*`；`registry.py` / `policies.py` / `service_taxonomy.json` / `capabilities.py` / `service_policies.py` 同步；契约文档 §4.1 / §8 / §11；测试与计数断言。
- **yootun-agent**：`dsh-xhs-workbench` 新增 `parse.ts` / `runs.ts` / `ingest.ts` / `runner.ts` / `idempotency.ts`；扩展 `collector.ts`（数据中心采集）/ `state.ts`（快照 v2）/ `handlers.ts` / `route.ts` / `errors.ts` / `index.ts` / `lifecycle.ts`；`ACTION_TOOL_MAP`；测试。
- docker-helm.dofe.ai：不改（`/mcp/yootun-workbench` 与 `/mcp/tools/xhs_operation` 两条 upstream 已存在；无新路由 / 队列 / env）。

不做：

- 不新增 MCP server、不新增域、不改白名单（`xhs` 域已在 `CALLER_DOMAINS`）；
- 不做作品列表 / 详情 / 趋势查询工具（第 3 单）、总览工具（第 4 单）、报表（第 5、6 单）、「采集全部」（第 7 单）；
- 不做逐篇 `note/base` 详情采集（[1201 详情采集单](../1201/features/xhs-work-detail-ingest.md)接入：逐篇三接口 + 详情批次 + `work_view_daily` 日增量）；
- 不做远端账号删除 `account_remove`、不做 `collect_run_cancel` 工具（服务层保留 `cancel_run` 供租约回收，不暴露；采集取消只经 AbortController / dispose，与抖音一致）；
- 不改现有仿写任务、看板、发布链路的任何行为；
- 不改 `posted` 列表的既有采集（保留为媒体字段补充源；第 3 单决定是否消费 `images_list`）。

## 2. 契约增量

### 2.1 工具清单

命名按 [yootun-mcp.md §0.1](../../../../../tools.dofe.ai/docs/1116/yootun-mcp.md)；源能力名 = `xhs_operation_<capability>`，Workbench 门面名 = `workbench_xhs_<capability>`。10 个工具读写标记进普通会话一律「否」（Workbench 面 Host 驱动）。

| # | Workbench 门面 | 源能力 | 读/写 | 用途 |
|---|---|---|---|---|
| 1 | `workbench_xhs_account_save` | `xhs_operation_account_save` | 写 | 账号 upsert（`userId` / 昵称 / 头像 / 小红书号 / 粉丝数）；不接受 Cookie |
| 2 | `workbench_xhs_session_status_report` | `xhs_operation_session_status_report` | 写 | 会话探测结果上报（seq 单调） |
| 3 | `workbench_xhs_account_list` | `xhs_operation_account_list` | 读 | 账号列表（含 `sessionStatus` / `lastCollectedAt`） |
| 4 | `workbench_xhs_collect_run_start` | `xhs_operation_collect_run_start` | 写 | 建立 run（服务端生成 `runId`；同账号未过期 running run 复用） |
| 5 | `workbench_xhs_collect_run_set_list_meta` | `xhs_operation_collect_run_set_list_meta` | 写 | 列表元信息 + `publishSince` 校验 |
| 6 | `workbench_xhs_collect_run_heartbeat` | `xhs_operation_collect_run_heartbeat` | 写 | 心跳续租（seq 单调） |
| 7 | `workbench_xhs_collect_ingest_batch` | `xhs_operation_collect_ingest_batch` | 写 | 一批作品（≤50）：当前值 + 当日快照 |
| 8 | `workbench_xhs_collect_ingest_daily` | `xhs_operation_collect_ingest_daily` | 写 | 账号日度 + 粉丝日度 + 粉丝画像 |
| 9 | `workbench_xhs_collect_run_finish` | `xhs_operation_collect_run_finish` | 写 | 终态结算（`not_in_list` 标记、`fanCount` 投影） |
| 10 | `workbench_xhs_collect_run_get` | `xhs_operation_collect_run_get` | 读 | run 状态 + 批次账本 |

### 2.2 标识符与幂等键模板

| 名 | 约束 | 说明 |
|---|---|---|
| `XhsAccountId` | `str` 1–80，strip | `user/info.data.userId`（24 位 hex，样本 `6a69bec20000000013003800`） |
| `XhsRunId` | `str` 1–80，strip | 服务端 `uuid4()` |
| `XhsWorkId` | `str` 1–128，strip | 笔记 `id`（24 位 hex） |
| `XhsIdempotencyKey` | `str` 1–128，strip | 仓库全域不变量 |

幂等键前缀统一 `xhs:`（旧 `xhs_operation` 仿写链用 `xhs_detail:{sha256}`，无交集）。最坏长度按 `accountId` / `runId` 取 80、`sessionSeq` 取 20 位：

| 工具 | 模板 | 最坏长度 | 校验函数 |
|---|---|---|---|
| `account_save` | `xhs:account:{accountId}:{stamp}` | 11 + 80 + 1 + 13 = 105 | `require_account_idempotency_key(prefix=ACCOUNT_SAVE_KEY_PREFIX, suffix=f"{accountId}:{stamp}")`——与抖音一致，`account_save` **不校验**键模板（upsert 幂等由 `accountId` 承载，键只做收据去重） |
| `session_status_report` | `xhs:session:{accountId}:{sessionSeq}` | 12 + 80 + 1 + 20 = 113 | `require_session_idempotency_key`（键内 seq 必须等于参数 `sessionSeq`） |
| `collect_run_start` | `xhs:run_start:{runAttemptId}` | 14 + 32 = 46 | `require_run_start_idempotency_key`（前缀匹配，尝试号非空） |
| `collect_run_set_list_meta` | `xhs:list_meta:{runId}` | 15 + 80 = 95 | `require_account_idempotency_key(suffix=runId)` |
| `collect_run_heartbeat` | `xhs:heartbeat:{runId}:{heartbeatSeq}` | 14 + 80 + 1 + 20 = 115 | `require_account_idempotency_key(suffix=f"{runId}:{seq}")` |
| `collect_ingest_batch` | `xhs:ingest:{runId}:{batchNo}` | 11 + 80 + 1 + 6 = 98 | `require_account_idempotency_key(suffix=f"{runId}:{batchNo}")` |
| `collect_ingest_daily` | `xhs:daily:{runId}` | 10 + 80 = 90 | `require_account_idempotency_key(suffix=runId)` |
| `collect_run_finish` | `xhs:run_finish:{runId}` | 16 + 80 = 96 | `require_account_idempotency_key(suffix=runId)` |

### 2.3 工具入参 / 出参 / 错误码

出参统一为 `dict[str, object]`（FastMCP 自动投影为 `structuredContent`）。错误走 `BusinessError(error_code=…)` 结构化信封。

#### 2.3.1 `account_save`

入参（`XhsAccountSaveInput`，CamelModel）：`accountId: XhsAccountId`、`idempotencyKey`、`nickname: str|null(1..256)`、`avatar: str|null(1..2048)`、`redId: str|null(1..64)`、`fanCount: int|null(ge=0)`、`sessionRef: str|null(1..256)`。

出参：`{"account": {account_id, nickname, avatar, red_id, fan_count, session_status, session_seq, session_checked_at, last_collected_at, delete_state, created_at, updated_at}, "created": bool}`（`created` 与抖音同构）。

幂等：`execute_idempotent_mutation`，`request=model_dump(by_alias=True)`。账号不存在则插入（`session_status='unknown'`、`delete_state='none'`）；存在则只更新非 NULL 的 `nickname` / `avatar` / `red_id` / `fan_count` / `session_ref`。`delete_state != 'none'` 的账号拒绝（`ACCOUNT_DELETED`）。

#### 2.3.2 `session_status_report`

入参（`XhsSessionStatusReportInput`）：`accountId`、`sessionStatus: Literal["ok","expired","unknown"]`、`sessionSeq: Count64`、`checkedAt: str`（ISO 8601，解析为 aware datetime；无时区按 UTC）、`idempotencyKey`、`sessionRef: str|null`。

出参：`{"account": {…同 2.3.1…}, "applied": bool, "reason": str|null}`。规则（与抖音同构）：`sessionSeq` 不大于行内 `session_seq` → 幂等返回 `applied=false, reason=stale_report`（不抛码、不更新、零副作用）；大于 → 更新状态 / seq / checked_at / session_ref，返回 `applied=true`。

#### 2.3.3 `account_list`

入参：`accountId: XhsAccountId|null = None`。出参：`{"accounts": [{…账号投影…}], "count": int}`；`delete_state != 'none'` 默认不返回。按 `account_id` 升序。

#### 2.3.4 `collect_run_start`

入参（`XhsCollectRunStartInput`）：`accountId`、`idempotencyKey`。出参：`{"run": {run 投影}, "reused": bool, "reclaimedRunId": str|null}`。

`run` 投影字段：`run_id`、`account_id`、`status`、`list_complete`、`expected_work_count`、`ingested_work_count`、`not_in_list_marked`、`fan_count`、`publish_since`（ISO 字符串）、`last_heartbeat_seq`、`started_at`、`finished_at`、`last_error`。

前置：账号存在且未删除（`ACCOUNT_NOT_FOUND` / `ACCOUNT_DELETED`）。并发：账号行 `FOR UPDATE` 串行化；同账号有未过期 running run → `reused=true` 返回既有；租约过期 → 回收为 `failed`（`last_error=STALE_RUN_ERROR`）后新建，`reclaimedRunId` 带出。

#### 2.3.5 `collect_run_set_list_meta`

入参（`XhsCollectRunSetListMetaInput`）：`runId`、`expectedWorkCount: int(0..10000)`、`listComplete: bool`、`publishSince: str|null(1..64)`、`idempotencyKey`。

出参：`{"run": {run 投影}}`。`publishSince` 校验与抖音逐字节一致：`None` → 不范围化（不覆盖既有非空值）；`!= WORK_PUBLISH_SINCE_ISO` → `ValueError(PUBLISH_SINCE_MISMATCH)` 在任何写入前抛出，门面以 `retriable_rejections=frozenset({PUBLISH_SINCE_MISMATCH})` 包装，不烧幂等键；与 run 已落库值不同 → 同码拒绝。

#### 2.3.6 `collect_run_heartbeat`

入参（`XhsCollectRunHeartbeatInput`）：`runId`、`heartbeatSeq: Count64`、`idempotencyKey`。出参：`{"run": {run 投影}, "applied": bool, "reason": str|null}`（`applied` / `reason` 与抖音同构）。规则：seq 更大 → 续租（`lease_expires_at = now + LEASE_SECONDS`、`heartbeat_at = now`、`last_heartbeat_seq = seq`），`applied=true`；相同 → 幂等返回 `applied=false`；回退 → `HEARTBEAT_SEQ_REGRESSED`。run 不存在 → `RUN_NOT_FOUND`；非 running → `RUN_NOT_RUNNING`。

#### 2.3.7 `collect_ingest_batch`

入参（`XhsCollectIngestBatchInput`）：`runId`、`accountId`、`batchNo: int(1..100000)`、`works: list[XhsWorkIngestItem](1..50)`、`idempotencyKey`。

`XhsWorkIngestItem`（CamelModel，字段名 = DB 列名，接受驼峰别名）：

| 字段 | 类型 | 来源（`note/analyze/list` 行） | 缺失 |
|---|---|---|---|
| `work_id` | `XhsWorkId` 必填 | `id` | —（缺失整行拒绝 `VALIDATION_ERROR`） |
| `title` | `str\|null(1..1024)` | `title` | NULL + `data_gap.title=not_exposed` |
| `url` | `str\|null(1..2048)` | 设备端构造 `https://www.xiaohongshu.com/explore/{id}` | NULL |
| `cover_url` | `str\|null(1..2048)` | `cover_url` | NULL |
| `note_type` | `Literal["normal","video"]\|null` | `type`：`1→normal`、`2→video`（`type=2` 未取得样本，2026-12-07 真机验收未发现问题，见 2.6） | NULL |
| `publish_time` | `datetime\|null` | `post_time`（毫秒 → ISO） | NULL |
| `imp_count` | `int\|null(ge=0)` | `imp_count` | NULL |
| `view_count` | `int\|null(ge=0)` | `read_count` | NULL |
| `like_count` | `int\|null(ge=0)` | `like_count` | NULL |
| `collect_count` | `int\|null(ge=0)` | `fav_count` | NULL |
| `comment_count` | `int\|null(ge=0)` | `comment_count` | NULL |
| `share_count` | `int\|null(ge=0)` | `share_count` | NULL |
| `danmaku_count` | `int\|null(ge=0)` | `danmaku_count` | NULL |
| `fans_gain_count` | `int\|null(ge=0)` | `increase_fans_count` | NULL |
| `avg_view_time_s` | `float\|null(ge=0)` | `view_time_avg`（秒） | NULL |
| `cover_click_rate_pct` | `float\|null(0..100)` | `coverClickRate × 100`（接口给小数，样本 `0.118`） | NULL |
| `data_gap` | `dict\|null` | 设备端缺口（词表见 2.6） | — |

出参：`{"run": {run 投影}, "batch": {batch_no, status, work_count, succeeded_work_ids, failed_work_ids, error}, "replayed": bool}`。

语义：`(run_id, batch_no)` 账本为幂等锚点，重复投递返回既有账本 `replayed=true`；批内逐作品 SAVEPOINT，单作品失败只记异常类型；`ingested_work_count` 从账本重算；`seen_work_ids` 累积；写入即续租。当前值完整覆盖：缺失字段置 NULL 并把 `data_gap[field] = {reason: not_exposed, at}`；假清零防御见 2.6。当日快照：`day = captured_at` 的 Asia/Shanghai 自然日，`(account_id, work_id, day)` upsert 覆盖，`captured_at` 不晚于既有行则跳过。

#### 2.3.8 `collect_ingest_daily`

入参（`XhsCollectIngestDailyToolInput`）：`accountId`、`runId`、`idempotencyKey`、`accountMetrics: list[XhsAccountMetricDailyItem](0..31)`、`fansDaily: list[XhsFansDailyItem](0..31)`、`fansProfile: XhsFansProfilePayload|null = None`。**三段至少一段非空**，否则 `VALIDATION_ERROR`。

`XhsAccountMetricDailyItem`（来源 `account/base.data.thirty.*_list`，按日对齐）：

| 字段 | 类型 | 来源列表 | 取值 |
|---|---|---|---|
| `day` | `date` 必填 | `*.list[].date` 毫秒 → Asia/Shanghai 日 | — |
| `imp_count` | `int\|null(ge=0)` | `impl_count_list` | `count` |
| `view_count` | `int\|null(ge=0)` | `view_list` | `count` |
| `like_count` | `int\|null(ge=0)` | `like_list` | `count` |
| `collect_count` | `int\|null(ge=0)` | `collect_list` | `count` |
| `comment_count` | `int\|null(ge=0)` | `comment_list` | `count` |
| `share_count` | `int\|null(ge=0)` | `share_list` | `count` |
| `danmaku_count` | `int\|null(ge=0)` | `danmaku_list` | `count` |
| `quote_count` | `int\|null(ge=0)` | `quote_list` | `count` |
| `rise_fans_count` | `int\|null(ge=0)` | `rise_fans_list` | `count` |
| `loss_fans_count` | `int\|null(ge=0)` | `loss_fans_count_list` | `count` |
| `net_rise_fans_count` | `int\|null` | `net_rise_fans_count_list` | `count`（可负） |
| `publish_note_num` | `int\|null(ge=0)` | `publish_note_num_list` | `count` |
| `publish_normal_note_num` | `int\|null(ge=0)` | `publish_normal_note_num_list` | `count` |
| `publish_video_note_num` | `int\|null(ge=0)` | `publish_video_note_num_list` | `count` |
| `home_view_count` | `int\|null(ge=0)` | `home_view_list` | `count` |
| `avg_view_time_s` | `float\|null(ge=0)` | `avg_view_time_list` | `count_with_double`（缺失 / null 则 `count`） |
| `cover_click_rate_pct` | `float\|null(0..100)` | `cover_click_rate_list` | `count_with_double`（缺失 / null 则 `count`；已是百分数不乘） |
| `video_full_view_rate_pct` | `float\|null(0..100)` | `video_full_view_rate_list` | `count_with_double`（缺失 / null 则 `count`） |

`XhsFansDailyItem`（来源 `fans/overall_new.data.thirty.*_list`）：`day: date`（`date` 毫秒）、`fans_count: int|null(ge=0)`（`fans_list[].count`，存量）、`rise_fans_count: int|null(ge=0)`（`rise_fans_list`）、`leave_fans_count: int|null(ge=0)`（`leave_fans_list`）。

`XhsFansProfilePayload`（来源 `fans_portrait_new.data`，`DouyinStrictModel` 风格 extra=forbid）：`gender: list[XhsPortraitItem](≤32)|null`、`age`、`city`、`interest`；`XhsPortraitItem = {title: str(1..64), value: float(ge=0), color: str|null(1..16)}`。

出参：`{"run": {run 投影}, "accountMetricsAccepted": int, "fansDailyAccepted": int, "failedDays": list[str]|null, "fansProfileWritten": bool, "replayed": bool}`。

语义：run 前置校验同 `ingest_batch`；三段各自逐行 SAVEPOINT；`(account_id, day)` upsert **只更新非 NULL 列**；`day > 今天(Asia/Shanghai)` 拒绝 `DAILY_DAY_IN_FUTURE`（单行失败不阻塞）；`fansProfile` 写 `(account_id, 今天)` 行整体覆盖（性别 / 年龄 / 城市 / 兴趣四列全量替换）。幂等：`execute_idempotent_mutation`，`replay_transform` 置 `replayed=true`。

#### 2.3.9 `collect_run_finish`

入参（`XhsCollectRunFinishInput`）：`runId`、`clientStatus: Literal["completed","partial","failed"]`、`clientCounts: {expectedWorkCount: int(0..10000), succeededWorkCount: int(0..10000), failedWorkCount: int(0..10000)} | null`、`idempotencyKey`。出参：`{"run": {run 投影}, "settlement": {not_in_list_marked: int, fan_count: int|null}}`。

语义与抖音 `finish_run` 逐条一致：终态重放返回与首次一致的结算；`completed` 要求 `list_complete=true` 且 `expected == ingested`，否则降 `partial`；`clientCounts` 非空时与账本重算值不一致 → `RUN_COUNT_MISMATCH`；`list_complete=true` 且 `publish_since` 非空时把账号下 `publish_time >= publish_since` 且不在 `seen_work_ids` 的作品标 `not_in_list`；`fan_count` 只在 `completed` 且 `expected > 0` 时从账号行投影落库。

#### 2.3.10 `collect_run_get`

入参：`runId`。出参：`{"run": {run 投影}, "batches": [{batch_no, status, work_count, succeeded_work_ids, failed_work_ids, error, created_at}]}`。不存在 → `RUN_NOT_FOUND`。

### 2.4 表结构（8 张，前缀 `xhs_operation_`，与既有 `xhs_operation_uploads` 等 10 张表同前缀不重名）

所有表单租户，不加 tenant 列；`created_at` / `updated_at` 为 `timestamptz` `server_default=now()`。

| 表 | 主键 | 列（除主键外） | 约束 / 索引 |
|---|---|---|---|
| `xhs_operation_account` | `account_id VARCHAR(128)` | `nickname VARCHAR(256)`、`avatar VARCHAR(2048)`、`red_id VARCHAR(64)`、`fan_count BIGINT`、`session_ref VARCHAR(256)`、`session_status VARCHAR(16) NOT NULL DEFAULT 'unknown'`、`session_seq BIGINT NOT NULL DEFAULT 0`、`session_checked_at`、`last_collected_at`、`delete_state VARCHAR(24) NOT NULL DEFAULT 'none'`、`created_at`、`updated_at` | CHECK `session_status IN ('ok','expired','unknown')`；CHECK `delete_state IN ('none','delete_requested','local_cleared','remote_deleted','cleanup_failed')`；索引 `(delete_state, account_id)` WHERE `delete_state='none'` |
| `xhs_operation_work` | `(account_id VARCHAR(128) FK→account, work_id VARCHAR(128))` | `title TEXT`、`url VARCHAR(2048)`、`cover_url VARCHAR(2048)`、`note_type VARCHAR(16)`、`publish_time timestamptz`、`visibility VARCHAR(24) NOT NULL DEFAULT 'active'`、`latest_collected_at`、`imp_count`、`view_count`、`like_count`、`collect_count`、`comment_count`、`share_count`、`danmaku_count`、`fans_gain_count`（均 BIGINT）、`avg_view_time_s NUMERIC(12,4)`、`cover_click_rate_pct NUMERIC(12,6)`、`data_gap JSONB`、`created_at`、`updated_at` | CHECK `visibility IN ('active','not_in_list')`；CHECK `note_type IN ('normal','video')`（NULL 放行）；CHECK 八个计数列 `>= 0`；CHECK `avg_view_time_s >= 0`；CHECK `cover_click_rate_pct BETWEEN 0 AND 100`；索引 `(account_id, visibility)`、`(account_id, latest_collected_at)` |
| `xhs_operation_work_snapshot` | `(account_id, work_id, day DATE)` | `run_id VARCHAR(128) NOT NULL`、`captured_at timestamptz NOT NULL`、与 work 相同的 8 个计数列 + `avg_view_time_s` + `cover_click_rate_pct`、`data_gap JSONB`、`created_at` | 同 work 的计数 / 比率 CHECK；索引 `(account_id, work_id, captured_at)` |
| `xhs_operation_account_metric_daily` | `(account_id FK→account, day DATE)` | 2.3.8 的 18 个指标列（计数 BIGINT、比率 NUMERIC(12,6)、`avg_view_time_s NUMERIC(12,4)`）、`captured_at timestamptz NOT NULL`、`created_at` | CHECK 计数列 `>= 0`（`net_rise_fans_count` 除外）；CHECK 三个比率 `BETWEEN 0 AND 100` |
| `xhs_operation_fans_daily` | `(account_id FK→account, day DATE)` | `fans_count BIGINT`、`rise_fans_count BIGINT`、`leave_fans_count BIGINT`、`captured_at`、`created_at` | CHECK 三列 `>= 0` |
| `xhs_operation_fans_profile` | `(account_id FK→account, day DATE)` | `gender JSONB`、`age JSONB`、`city JSONB`、`interest JSONB`、`captured_at`、`created_at` | — |
| `xhs_operation_collect_run` | `run_id VARCHAR(128)` | `account_id VARCHAR(128) NOT NULL`、`status VARCHAR(16) NOT NULL DEFAULT 'running'`、`list_complete BOOL`、`expected_work_count INT`、`ingested_work_count INT NOT NULL DEFAULT 0`、`seen_work_ids JSONB NOT NULL DEFAULT '[]'`、`heartbeat_at`、`lease_expires_at`、`last_heartbeat_seq BIGINT NOT NULL DEFAULT 0`、`not_in_list_marked INT NOT NULL DEFAULT 0`、`fan_count BIGINT`、`publish_since timestamptz`、`started_at NOT NULL`、`finished_at`、`last_error TEXT`、`created_at`、`updated_at` | CHECK `status IN ('running','completed','partial','failed','cancelled')`；索引 `(account_id, status, lease_expires_at)` |
| `xhs_operation_collect_run_batch` | `(run_id VARCHAR(128) FK→collect_run ON DELETE CASCADE, batch_no INT)` | `status VARCHAR(16) NOT NULL`、`work_count INT NOT NULL DEFAULT 0`、`succeeded_work_ids JSONB NOT NULL DEFAULT '[]'`、`failed_work_ids JSONB NOT NULL DEFAULT '[]'`、`error TEXT`、`created_at`、`updated_at` | CHECK `status IN ('completed','partial','failed')`；CHECK `batch_no BETWEEN 1 AND 100000` |

alembic：`alembic/versions/20261130_0093_xhs_operation_collect.py`，`down_revision = "20261126_0092"`。纯增量：不改既有列、不删数据；`downgrade` 逆序删 8 张表（只影响本域新增数据）。

### 2.5 字段映射总表（fixture → 入库载荷 → DB 列）

| 创作者中心字段 | 设备端解析 | 入库载荷字段 | DB 列 |
|---|---|---|---|
| `user/info.data.userId` | 原样 | `accountId` | `account.account_id` |
| `user/info.data.userName` / `userAvatar` / `redId` | 原样 | `nickname` / `avatar` / `redId` | `account.nickname` / `avatar` / `red_id` |
| `fans/overall_new.data.thirty.fans_count` | 原样 | `fanCount`（`account_save`） | `account.fan_count` |
| `note_infos[].id` / `title` / `cover_url` / `post_time` | 原样 / 毫秒→ISO | `workId` / `title` / `coverUrl` / `publishTime` | `work.work_id` / `title` / `cover_url` / `publish_time` |
| `note_infos[].type` | `1→normal`、`2→video`（`type=2` 未取得样本，真机验收未发现问题） | `noteType` | `work.note_type` |
| `note_infos[].imp_count` / `read_count` | 原样 | `impCount` / `viewCount` | `work.imp_count` / `view_count` |
| `note_infos[].like_count` / `fav_count` / `comment_count` / `share_count` / `danmaku_count` | 原样 | `likeCount` / `collectCount` / `commentCount` / `shareCount` / `danmakuCount` | 对应列 |
| `note_infos[].increase_fans_count` | 原样 | `fansGainCount` | `work.fans_gain_count` |
| `note_infos[].view_time_avg` | 原样（秒） | `avgViewTimeS` | `work.avg_view_time_s` |
| `note_infos[].coverClickRate` | **× 100** | `coverClickRatePct` | `work.cover_click_rate_pct` |
| `account/base.thirty.{impl,view,like,collect,comment,share,danmaku,quote}_list[].count` | 按日对齐 | `accountMetrics[].{imp…}_count` | `account_metric_daily.*` |
| `account/base.thirty.{rise,loss,net_rise}_fans*_list[].count` | 按日对齐 | `riseFansCount` / `lossFansCount` / `netRiseFansCount` | 同名列 |
| `account/base.thirty.publish_*_num_list[].count` | 按日对齐 | `publishNoteNum` 等 | 同名列 |
| `account/base.thirty.home_view_list[].count` | 按日对齐 | `homeViewCount` | `home_view_count` |
| `account/base.thirty.avg_view_time_list[].count_with_double` | 优先 double | `avgViewTimeS` | `avg_view_time_s` |
| `account/base.thirty.cover_click_rate_list[].count_with_double` | 优先 double，已是百分数 | `coverClickRatePct` | `cover_click_rate_pct` |
| `account/base.thirty.video_full_view_rate_list[].count_with_double` | 优先 double | `videoFullViewRatePct` | `video_full_view_rate_pct` |
| `fans/overall_new.thirty.{fans,rise_fans,leave_fans}_list[].count` | 按日对齐 | `fansDaily[].fansCount` 等 | `fans_daily.*` |
| `fans_portrait_new.data.{gender,age,city,interest}[]` | 只取 `title` / `value` / `color`，丢 `set_*` | `fansProfile.{gender,age,city,interest}` | `fans_profile.*` |

### 2.6 解析规则（设备端 `parse.ts`，纯函数，输入 fixture 结构）

R1 **日期**：所有毫秒时间戳按 `Asia/Shanghai` 取自然日（`new Date(ms)` → `Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Shanghai'})` 或等价 `(ms + 8h) / 86400000` 取整）；`day` 字符串格式 `YYYY-MM-DD`。

R2 **序列方向**：`account/base.*_list` 倒序（最新在前）、`fans/overall_new.*_list` 正序；解析器不依赖顺序，按 `date` 对齐到 `day`，同 `day` 以最后一次出现为准。

R3 **计数 vs 比率**：计数类列表取 `count`；`avg_view_time_list` / `cover_click_rate_list` / `video_full_view_rate_list` 取 `count_with_double`，缺失 / `null` 时退回 `count`。**不按 `count_with_double` 是否为 0 判断**（`account/base` 计数类的 `count_with_double` 恒为 0，而 `note/base.day` 计数类的 `count_with_double` 等于 `count`，语义不稳定）。

R4 **按日对齐**：同一 `day` 的多个列表合并为一行；某列表缺该 `day` 则对应字段 `null`（不补 0）。只保留 `day <= 今天(Asia/Shanghai)` 的行（数据未出完整的当日与未来日丢弃，服务端亦拒绝）。

R5 **`note_type`**：`type === 1 → 'normal'`、`type === 2 → 'video'`、其他 → `null` + `data_gap.note_type = not_exposed`。**核对状态**：样本只有 `type=1`（图文），`2` 是否为视频未取得样本单独核对；2026-12-07 真机验收（版本 `0.2.3-alpha.3.4`）未发现问题；若映射不同只改此处一处常量。

R6 **封面点击率单位**：`analyze/list` 的 `coverClickRate` 为小数（0.118 → 11.8%），设备端 ×100 后上报；`note/base` 的 `cover_click_rate` 已是百分数（第 3 单消费，不乘）。两处常量分开定义并注释单位来源。

R7 **缺失不补 0**：任一指标字段缺失 / 非有限数 → 载荷中省略该键（服务端置 NULL 记 `not_exposed`）；绝不上报 0 冒充。合法 0 原样上报。

R8 **发布时间缺失**：`post_time` 缺失 / 非法的行计入 `missingPublishTimeCount`，**不入库**（无法判定是否在采集范围内），进度事件带出。

R9 **采集范围**：请求 `note/analyze/list?post_begin_time=<2026-05-31T16:00:00Z 的毫秒>&type=0&page_size=<N>&page_num=<从 1 起>`；本地再按 `post_time >= 2026-05-31T16:00:00Z` 防御性过滤，过滤掉的行计入 `outOfRangeCount`。`page_size` 常量 `ANALYZE_PAGE_SIZE` 默认 50，经 `pageSize` 注入口可配；接口拒绝或截断时的退档是联调校准动作（5.3 回填），不做自动降档。

R10 **终止条件**：`page_num × page_size >= total` 或本页 `note_infos` 为空；触达 `DEFAULT_MAX_PAGES`（30）且 `total` 未覆盖 → `truncated=true`、`listComplete=false`。

R11 **业务码**：`success === true && code === 0` 为成功；`code === -1` 或响应非 JSON → `SESSION_EXPIRED`；其他非零 → `COLLECT_FAILED`。`data.note_infos` 非数组 → `COLLECT_FAILED`（结构漂移 fail-loud）。

R12 **假清零（服务端）**：`imp_count` / `view_count` / `like_count` / `collect_count` / `comment_count` / `share_count` 六列，本次 0 且主表历史有正值 → 主表保留旧值、当日快照已有行保留旧值（无行写 NULL）、`data_gap[field].reason = suspected_false_zero`；历史无正值（含首采）0 照常落库。

R13 **`data_gap` 词表**（服务端收口，非词表归一为 `unclassified`）：`not_exposed`、`request_failed`、`suspected_false_zero`、`unclassified`。

R14 **账号日度「今天」**：`day == 今天(Asia/Shanghai)` 的行设备端丢弃（R4）；服务端 `DAILY_DAY_IN_FUTURE` 只拒未来日，今天由设备端负责（与抖音口径一致：服务端兜底拒未来，设备端过滤今天）。

### 2.7 稳定错误码

服务端（`BusinessError.error_code`，全部为抖音同名码，新增码无）：`VALIDATION_ERROR`、`INVALID_IDEMPOTENCY_KEY`、`IDEMPOTENCY_CONFLICT`、`ACCOUNT_NOT_FOUND`、`ACCOUNT_DELETED`、`RUN_NOT_FOUND`、`RUN_NOT_RUNNING`、`RUN_ACCOUNT_MISMATCH`、`RUN_LIST_META_REQUIRED`、`RUN_COUNT_MISMATCH`、`RUN_ALREADY_FINISHED`、`HEARTBEAT_SEQ_REGRESSED`、`PUBLISH_SINCE_MISMATCH`、`DAILY_DAY_IN_FUTURE`、`PAYLOAD_TOO_LARGE`、`XHS_TOOL_UNAVAILABLE`（域门 / 未广播）。会话上报 seq 回退不抛码，走 2.3.2 的 `stale_report` 幂等返回。

设备端（`errors.ts` `STABLE_ERROR_CODES` 新增）：`XHS_SESSION_EXPIRED`、`XHS_CAPTCHA_DETECTED`、`XHS_COLLECT_FAILED`、`XHS_RUN_STATE_CORRUPT`、`XHS_TOOL_UNAVAILABLE`、`XHS_LIST_META_FAILED`、`XHS_INGEST_ABORTED`；现有 `CollectError.code`（`COLLECT_FAILED` / `SESSION_EXPIRED` / `CAPTCHA_DETECTED`）保持不变由 `safeCode` 投影。

### 2.8 Host action 与 `ACTION_TOOL_MAP`

| action | 绑定 | 说明 |
|---|---|---|
| `accounts.list` | local + `remote: [workbench_xhs_account_list]` | 本地 `accounts.json` 为主，远端列表补 `lastCollectedAt` / `sessionStatus`（远端失败降级为本地，不报错） |
| `account.beginLogin` | local + `remote: [workbench_xhs_account_save, workbench_xhs_session_status_report]` | 登录成功后 `account_save` + `session_status_report(ok)`；失败不阻断登录（`remoteSync: 'failed'`） |
| `account.probe` | local + `remote: [workbench_xhs_session_status_report]` | 探测后上报（现有 seq 逻辑保留） |
| `account.removeLocal` | local | 行为不变；远端账号不删（见 0.3） |
| `collect.start` | `remote: [account_save, session_status_report, collect_run_start, collect_run_set_list_meta, collect_run_heartbeat, collect_ingest_batch, collect_ingest_detail_batch, collect_ingest_daily, collect_run_finish]` | 第 2 单主体：探测 → 采集 → 入库编排（`collect_ingest_detail_batch` 随 [1201 详情采集单](../1201/features/xhs-work-detail-ingest.md)接入；详情采集在 `run_start` 之前完成，run 内只剩背靠背写入） |
| `collect.status` | local + `remote: [workbench_xhs_collect_run_get]` | 本地 `runs.json` 记录 + 远端终态投影；远端不可达给 `recovery_required` |
| `collect.cancel` | local | AbortController，不调远端 |
| `collect.running` | local | 新增：当前 running run 的 accountId 列表（供页面刷新后恢复）；本单只做 host action，client 侧接线随第 3 单 |
| `browser.status` | local | 不变 |

`collect.start` 响应 `result` 投影新增字段：`runId`、`runStatus`（远端终态）、`ingest: {batchLog, succeededWorkIds, failedWorkIds}`、`dailyAccepted: {accountMetrics, fansDaily, fansProfile}`、`publishSince`、`listComplete`、`expectedWorkCount`、`truncated`、`outOfRangeCount`、`missingPublishTimeCount`、`remoteSync`（`'ok' | 'failed' | 'skipped'`）。现有 `pagesDone` / `notesTotal` 保留；`summary` 不再投影（`runCollect` 不调 `collectNotes`，无来源；client `CollectState` 不消费）；`snapshotPath` 只留在 `CollectResult` 内部，不进响应（本地路径不进响应是全仓红线）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `src/tools_dofe/models/entities.py` | 新增 8 个 `XhsOperation*Record` | 是 | 2.4 |
| tools.dofe.ai | `alembic/versions/20261130_0093_xhs_operation_collect.py` | 新增迁移 | 是 | 2.4 |
| tools.dofe.ai | `src/tools_dofe/services/xhs_operation/{collect_constants,collect_common,collect_schemas,collect_accounts,collect_runs,collect_ingest,collect_serializers}.py` | 新增服务层 | 是 | A1 |
| tools.dofe.ai | `src/tools_dofe/mcp/domains/xhs_operation/{schemas,server}.py` | 新增 10 个源能力函数 + Input DTO + `mcp.add_tool` | 是 | 2.3 |
| tools.dofe.ai | `src/tools_dofe/mcp/capabilities.py`、`service_policies.py` | `MCP_TOOL_CATALOG["xhs_operation"]` 25→35；`TOOL_MANIFEST` +10；policy +10 | 是 | 契约不变式 |
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/{registry,policies}.py`、`service_taxonomy.json` | `WORKBENCH_TOOLS` 98→108；`YOOTUN_MCP_TOOL_CATALOG["yootun-workbench"]` +10；`YOOTUN_TOOL_MANIFEST` +10；policies +10（`_YOOTUN_INGEST` 组 8 写、`_YOOTUN_QUERY` 组 2 读）；taxonomy +10 | 是 | 契约不变式 |
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/workbench/server.py` | 新增 10 个 `workbench_xhs_*` 门面；`_IMPLEMENTED_TOOLS` +10；`_TOOL_FUNCTIONS` 映射 +10 | 是 | 2.1 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md` | §0.1 无需改；§4.1 小红书 19→29；§8 / §11 计数 98→108、139→149；新增 §4.1.1 列 10 个工具 | 是 | 契约文档 |
| tools.dofe.ai | `tests/yootun/test_contract.py`、`test_workbench_coverage.py`、`test_schema_parity.py`、`test_response_limits.py`、`test_workbench_xhs.py` | 计数断言 + 新工具覆盖 | 是 | A1 测试矩阵 |
| tools.dofe.ai | `tests/xhs_operation/`（新建目录）+ `tests/xhs_operation/conftest.py` | 服务层测试（sqlite 内存库，同 `tests/wx_channels_operation/` 模式） | 是 | A1 测试矩阵 |
| docker-helm.dofe.ai | — | 不改 | 否 | `/mcp/yootun-workbench` 与 `/mcp/tools/xhs_operation` upstream 已存在；无新队列 / env / URL 前缀 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/{parse,runs,ingest,runner,idempotency}.ts` | 新增 | 是 | A2 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/{collector,state,handlers,route,errors,index,lifecycle,workbench}.ts` | 扩展 | 是 | A2 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/tests/` | 新增 `parse.test.ts`、`runs.test.ts`、`ingest.test.ts`、`runner.test.ts`、`idempotency.test.ts`；扩展 `state.test.ts`、`host.test.ts`、`session.test.ts`、`lifecycle-budget.test.ts`、`dispose.test.ts` | 是 | A2 测试矩阵 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/tests/fixtures/creator-api/**` | 只读消费（第 1 单产出） | 否 | 解析器输入 |
| yootun-agent | `yootun/docs/1110/12-xhs-workbench-ui-layout-parity.md` | 本单不改（第 3 单修订导航约束） | 否 | 范围控制 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文 + 1130 索引） | 2026-11-30 | `main` | 首版建单；同日按开发与 review 结果修订口径（2.3.1 / 2.3.2 / 2.3.6 出参、2.7 去 `SESSION_SEQ_REGRESSED`、2.8 投影、R9 退档、A1 实体位置 / `_jsonable` / `service_policies` +9 与契约强制同步项、A2 `parseAccountBase` / `runs` / 会话上报三重防御） |
| tools 合入 `dev` | 2026-12-01 | `feat/xhs-collect-ingest` → `dev` | 开发 + review 修复完成（2026-11-30，两次本地提交）；2026-12-01 补修批次入库测试对系统本地时区的隐性依赖（原在上海时间 00:00–08:00 必败，仅测试侧，产品侧日期推导无误，另补跨日界回归用例）；2026-12-01 快进合入 `dev`，其后已推送，本地联调通过，见 [验收记录](../01-local-acceptance-20261201.md) |
| docker-helm 部署测试环境 | | — | 不涉及 |
| yootun-agent 合入 `main` | 2026-12-01 | `feat/xhs-collect-ingest` → `main` | 开发 + review 修复完成（2026-11-30，两次本地提交）；2026-12-01 快进合入 `main`，其后已推送，本地联调通过，见 [验收记录](../01-local-acceptance-20261201.md)；分支基于第 1 单 `feat/xhs-creator-api-probe`，依赖第 1 单与 tools 先合入 |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见 5.2 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本） |

## 5. 验收

### 5.1 自动验收（开发侧执行）

tools.dofe.ai：

- [x] `uv run pytest tests/xhs_operation/ tests/yootun/ -q` 全绿（含契约计数：`WORKBENCH_TOOLS == 108`、`len(YOOTUN_TOOL_MANIFEST) == 149`、`MCP_TOOL_CATALOG["xhs_operation"]` 35 个、`xhs_operation` 路由 `tools/list` 35 个、Workbench 面 `tools/list` 108 个）；
- [x] `uv run alembic upgrade head` 后 8 张表存在；`downgrade -1` 后 8 张表删除、其他表不变；
- [x] `uv run ruff check src tests` 与 `uv run mypy src/tools_dofe/services/xhs_operation src/tools_dofe/mcp/domains/xhs_operation`（若仓库配置）通过；
- [x] 真实 FastMCP `tools/list` 核对：`xhs_operation` 面新增 10 个工具的 `inputSchema` 与 2.3 一致；Workbench 面新增 10 个；
- [x] 本地 PG：`tests/xhs_operation/test_collect_ingest_pg.py` 未编写，不适用。

yootun-agent：

- [x] `pnpm --filter @yootun/dsh-xhs-workbench test` 全绿（新增 5 个测试文件 + 扩展 5 个）；
- [x] `node yootun/scripts/typecheck-tests.mjs --package dsh-xhs-workbench` 0 错误；
- [x] `pnpm run build`（含 `build:check`）通过；
- [x] `pnpm run lint` 通过；
- [x] `pnpm run test:docs` 21 项通过（本文与索引）；
- [x] `host.test.ts` 对账：`ACTION_TOOL_MAP` 每个 remote action 列出的工具都在 `_IMPLEMENTED_TOOLS`（通过 tools 仓 `registry.py` 导出核对，本地联调时执行）。

### 5.2 真机验收（用户执行）

验收记录：2026-12-07 用户确认真机验证通过（版本 `0.2.3-alpha.3.4`）。

| # | 步骤 | 预期 |
|---|---|---|
| Q1 | 启动桌面端，进入小红书工作台，账号管理栏已有扫码账号 | `accounts.list` 返回该账号；控制台无 `workbench_tool_unavailable` |
| Q2 | 点「重新采集」 | 终端依次出现 `account_sync → run_started → probing → list → ingest batch_done → daily_ingested → finished`；页面进度条与阶段文案同步 |
| Q3 | 采集完成后刷新页面 | `collect.status` 返回 `completed`；`result.expectedWorkCount` = 范围内笔记数（2026-06-01 之后）；`ingest.succeededWorkIds.length == expectedWorkCount` |
| Q4 | 查 PG：`xhs_operation_work` 行数 = `expectedWorkCount`；`xhs_operation_work_snapshot` 当日行数相同；`xhs_operation_account_metric_daily` 29–30 行；`xhs_operation_fans_daily` 29–30 行；`xhs_operation_fans_profile` 当日 1 行 | 全部命中；NULL 列只出现在接口未暴露的字段 |
| Q5 | 再次点「重新采集」 | 新 run；`work` 当前值刷新；当日 `work_snapshot` 覆盖；日度表行数不变（upsert） |
| Q6 | 采集进行中点「取消」 | run 终态 `cancelled` 或保持 `running` 至租约过期；页面显示已取消；本地 `runs.json` 该记录 `cancelled` |
| Q7 | 采集前手动让 Cookie 失效（另一设备登录同账号） | `account.probe` 上报 `expired`；`collect.start` 不启动 run，返回 `session_required` |
| Q8 | 采集期间出现验证码 | run `failed`、`error=CAPTCHA_DETECTED`；不绕过 |

### 5.3 本地联调记录

- 开发（2026-11-30）：两仓由 Claude Code（claude-opus-5-5，effort high）并行开发。tools 39 文件（8 表 + 迁移、服务层 7 文件、源 route 10 工具、Workbench 门面 10 工具、registry / policies / taxonomy / capabilities / 两份 snapshot / golden 同步、契约文档、服务层 50 用例 + 门面 10 用例）；yootun 26 文件（`parse` / `idempotency` / `runs` / `ingest` / `runner` 新增，`collector` / `state` / `errors` / `handlers` / `route` / `workbench` / `lifecycle` / `index` 扩展，`client/format.ts` 与 `locales.ts` 补 7 个稳定码中英文文案，5 个新测试文件 + 5 个扩展）。
- review（2026-11-30，两仓各一轮，独立 Claude Code 只读审查，对照实施单与抖音模板逐项核实）：
- tools：0 P0 / 3 P1 / 4 P2，8 条自报偏差全部成立（迁移往返、既有表完好、`future annotations` 移除零影响均独立复验）。P1-1 门面 `ingest_daily` 直传 `None` 拒绝合法单段投递 → `or []` 与源 route 一致；P1-2 空三段校验在 `with_db` 外返回裸文本 → 移入 `_op`，测试改为显式空数组断言信封并新增只传 `fansDaily` 的成功用例；P1-3 本文 `SESSION_SEQ_REGRESSED` 为幽灵码（抖音域同样不存在，实现忠实 `stale_report`）→ 本文修订。P2-1 `_WORK_VALUE_FIELDS` 注释对齐已修；P2-2 PG 数据路径测试（`on_conflict_do_update` 迟到防护）待补；P2-3 `clientCounts` 签名统一、P2-4 `heartbeat` / `account_save` 出参如实随本文回填。修复后 1032 passed。
- yootun：0 P0 / 2 P1 / 6 P2，8 条自报偏差：7 条成立（其中偏差 7「ingest 恢复路径重发 listMeta」是对抖音次序缺陷的修正），1 条（recover 与 collect.start 竞态）不成立——全部 `runs.json` 读写走同一 per-root FIFO 队列，recover 在 `createXhsHostDeps` 时入队先于任何写入。P1-1 `reportSessionOk` 缺抖音三重防御（身份门槛 / 远端对账 / seq floor；profile 被重扫为另一账号时会把 ok 上报到旧账号远端行，多设备远端 seq 推高后本地永远追不上）→ 逐条移植，`nextSessionSeqWithFloor`，探测后 / 采集后 / 登录链三调用点接入，3 条用例；P1-2 `ingest.test.ts` 缺 list_meta 失败用例 → 补。P2-3 `collect.summary` 恒 null（无来源、client 不消费）→ 移除；P2-4 `PAYLOAD_TOO_LARGE` 不在 `safeCode` 服务端白名单（会无谓退避 3 次）→ 补；P2-6 `OPEN_TIMEOUT_MS` / `SIGN_WAIT_TIMEOUT_MS` 两处重复 → collector 导出复用；P2-5 `ANALYZE_PAGE_SIZE` 配置化、P2-7 `getRun`、P2-8 签名级偏差随本文回填。修复后 191 passed。
- 开发侧验证（2026-11-30）：tools `pytest tests/xhs_operation/ tests/yootun/` 1032 passed；`ruff src tests` 与 `dev` 基线一致（`make lint` 的范围另含 `alembic/`，本单迁移文件的 ruff 问题已于 2026-12-01 修复，见 [验收记录](../01-local-acceptance-20261201.md)）；`alembic heads` 单 head 0093；真实 PG 迁移往返（临时库）通过，开发库 `alembic current` 回到 0092 且既有 19 张 `xhs_operation_*` 表完好；真实 FastMCP `tools/list`：`xhs_operation` 35、`yootun-workbench` 108。yootun 191 passed；typecheck 0 错误；build 过；lint 过；`test:docs` 21 passed。
- 真机确认（2026-12-07，版本 `0.2.3-alpha.3.4`）：用户确认小红书工作台未发现问题，覆盖 `type=2` 是否为视频（R5，集中在 `NOTE_TYPE_MAP` 一处）、`page_size=50` 是否被接口接受（R9）、多账号 `userId` 是否按登录账号返回；三项未逐项记录取证结果。
- 本地联调（2026-12-01）：迁移往返与全量测试通过；真实采集入库 67 篇、2 批，账号日度 30 行、粉丝日度 30 行、画像 1 份，Q3、Q4 命中；取消终态与幂等重放通过。真实界面暴露「采集在未注入浏览器工厂时必然失败」并已修复，详见 [验收记录](../01-local-acceptance-20261201.md)。

## 附录 A：逐文件规格

### A1 tools.dofe.ai（分支 `feat/xhs-collect-ingest`，基于 `dev`）

| 文件 | 规格 |
|---|---|
| `services/xhs_operation/collect_constants.py` | 租约 `LEASE_SECONDS`（同抖音 `douyin_operation/constants.py` 值）、`RUN_STATUS_*`（running / completed / partial / failed / cancelled）、`BATCH_STATUS_*`（completed / partial / failed）、`VISIBILITY_*`、`DELETE_STATE_*`、`GAP_REASON_*`（not_exposed / request_failed / suspected_false_zero / unclassified）、`STALE_RUN_ERROR`、`WORK_PUBLISH_SINCE_ISO = "2026-05-31T16:00:00Z"`、`PUBLISH_SINCE_MISMATCH`、八个 `*_KEY_PREFIX`（2.2）、`OP_RUN_START = "xhs_operation.collect_run_start"` 等幂等收据 operation 名 |
| `services/xhs_operation/collect_common.py` | 移植抖音 `common.py` 的 `now_utc` / `as_aware` / `lease_expires_at` / `lease_expired` / `require_running` / `lock_run`（类型改为 `XhsCollectRunRecord`）/ `require_account_idempotency_key` / `require_run_start_idempotency_key` / `require_session_idempotency_key`（错误文案改为 `xhs:` 模板） |
| `services/xhs_operation/collect_schemas.py` | `XhsAccountId` / `XhsRunId` / `XhsWorkId` / `XhsIdempotencyKey` 类型别名（2.2，文件头注释最坏长度推导同抖音）；`XhsStrictModel`（extra=forbid）；`XhsWorkIngestItem` / `XhsAccountMetricDailyItem` / `XhsFansDailyItem` / `XhsPortraitItem` / `XhsFansProfilePayload`（CamelModel，字段与 2.3.7 / 2.3.8 一致；`net_rise_fans_count` 用 `int \| None = Field(default=None, le=2**63-1)` 不加 `ge`） |
| `services/xhs_operation/collect_accounts.py` | `save_account` / `report_session_status` / `list_accounts` / `require_account` / `require_active_account`，逐条对应抖音 `accounts.py`（去掉 `owner_*` 与 `remove_account`）；`save_account` 多 `red_id`；`ACCOUNT_DELETED` 在 `delete_state != 'none'` 时抛 |
| `services/xhs_operation/collect_runs.py` | `account_lock_statement` / `start_run` / `set_list_meta` / `_resolve_publish_since` / `heartbeat` / `finish_run` / `cancel_run` / `get_run`，逐条对应抖音 `runs.py`；`finish_run` 的 `not_in_list` 标记与 `fan_count` 投影逻辑照搬，类型换 `Xhs*Record` |
| `services/xhs_operation/collect_ingest.py` | `ingest_batch` / `_refresh_run_counters` / `_ingest_work` / `_append_snapshot` / `_hold_false_zero` / `_not_exposed_gaps` / `ingest_daily` / `_upsert_account_metric_daily` / `_upsert_fans_daily` / `_upsert_fans_profile`；移植抖音 `ingest.py` 对应函数，去掉 audience / hotword / play_trend_backfill / `_jsonable`（xhs 无 Pydantic JSON 子块消费者）；`_WORK_VALUE_FIELDS` = 2.3.7 的非数值字段；`_WORK_METRICS` 八个计数列；`_RATIO_FIELDS` 两个比率列；`_COUNTER_METRICS` 六列（R12）；`ingest_daily` 三段各自 SAVEPOINT，`_DAILY_*_FIELDS` 三组 upsert 只更新非 NULL 列；PG 走 `on_conflict_do_update`、sqlite 走 get+update（同抖音） |
| `services/xhs_operation/collect_serializers.py` | `account_payload` / `run_payload` / `batch_payload`（字段与 2.3 投影一致；datetime → isoformat；`publish_since` → ISO 字符串；`seen_work_ids` 不投影） |
| `models/entities.py` | 2.4 的 8 个 Record，类名 `XhsOperationAccountRecord` / `XhsOperationWorkRecord` / `XhsOperationWorkSnapshotRecord` / `XhsOperationAccountMetricDailyRecord` / `XhsOperationFansDailyRecord` / `XhsOperationFansProfileRecord` / `XhsOperationCollectRunRecord` / `XhsOperationCollectRunBatchRecord`；放在 `XhsOperationHotboard*` 块之后、`SupplyChain*` 之前（仓库现状：`Douyin*` 块在 Hotboard 之前） |
| `alembic/versions/20261130_0093_xhs_operation_collect.py` | 2.4 全部列与 CHECK / 索引；FK `account_id → xhs_operation_account.account_id`、`run_id → xhs_operation_collect_run.run_id ON DELETE CASCADE`；文件头 docstring 列 8 张表用途 |
| `mcp/domains/xhs_operation/schemas.py` | 新增 10 个 Input 类：`XhsAccountSaveInput` / `XhsSessionStatusReportInput` / `XhsAccountListInput` / `XhsCollectRunStartInput` / `XhsCollectRunSetListMetaInput` / `XhsCollectRunHeartbeatInput` / `XhsCollectIngestBatchInput` / `XhsCollectIngestDailyInput` / `XhsCollectRunFinishInput` / `XhsCollectRunGetInput`（字段与门面函数签名一致，供 Workbench 门面复用） |
| `mcp/domains/xhs_operation/server.py` | 新增 10 个 `xhs_operation_*` 函数，签名与 2.3 一致，body 调服务层；`mcp.add_tool` 10 行；模块 docstring 补「数据采集面（1130 第 2 单）」一段 |
| `mcp/capabilities.py` | `MCP_TOOL_CATALOG["xhs_operation"]` 追加 10 个源能力名；`TOOL_MANIFEST` 追加：8 写 `_write(name, risk=low, confirm=False)`、2 读 `_read(name)` |
| `mcp/service_policies.py` | 9 个源能力的 policy 条目（与抖音同名能力同值）；`xhs_operation_account_save` 与抖音 `douyin_account_save` 同口径不加条目（fail-closed 保留 unknown） |
| `mcp/service_taxonomy.json`（legacy） | 新增 service `content.xhs-ingestion`（10 工具，归 `content-operations` category）；snapshot 生成在 service 未分配时直接 `RuntimeError`，属契约强制 |
| `scripts/export_service_catalog_snapshot.py`、`docs/superpowers/catalogs/{service-catalog-snapshot,yootun-service-catalog-snapshot}.json`、`tests/mcp/data/legacy_policy_snapshot.json` | 基线哈希与两份 snapshot 重生成（既有条目零变化）；legacy policy golden +9；均为契约不变式同步的强制项 |
| `mcp/domains/yootun/registry.py` | `YOOTUN_MCP_TOOL_CATALOG["yootun-workbench"]` 在 xhs 19 个之后追加 10 个；`YOOTUN_TOOL_MANIFEST` 追加 10 条（8 `_write(..., risk=low, confirm=False)`、2 `_read`）；`WORKBENCH_TOOLS` 追加 10 条映射；`assert len(WORKBENCH_TOOLS) == 108`；模块 docstring 「98→108、139→149」 |
| `mcp/domains/yootun/policies.py` | `_YOOTUN_INGEST` 组追加 8 个写工具；`_YOOTUN_QUERY` 组追加 2 个读工具；docstring 计数同步 |
| `mcp/domains/yootun/service_taxonomy.json` | `yootun.workbench-face.tools` 追加 10 个；`description` 计数 139→149 |
| `mcp/domains/yootun/workbench/server.py` | 新增 10 个 `workbench_xhs_*` 函数（签名与源能力一致；`_op` 内先 `require_*_idempotency_key` 再 `execute_idempotent_mutation` / 直接调服务层；`with_db(domain=YOOTUN_WORKBENCH_DOMAIN, tool=…)`，写工具带 `audit_extra`）；`_IMPLEMENTED_TOOLS` 追加 10 个；`_TOOL_FUNCTIONS` 字典追加 10 条；`WORKBENCH_FACE_INSTRUCTIONS` 补「小红书采集入库」一句；章节注释「小红书（19）」改「小红书（29）」 |
| `docs/1116/yootun-mcp.md` | §4.1 小红书工具表追加 10 行（名称 / 入参 / 出参 / 错误码 / 读写 / 进会话）；§4.1 标题计数 19→29；§8、§11 的 98→108、139→149；新增 §4.1.1「小红书采集入库（1130 第 2 单）」写明与抖音同构、与视频号的分表差异、`publishSince` 固定值 |
| `tests/xhs_operation/__init__.py`、`conftest.py` | 空 `__init__.py`；`conftest.py` 提供 `db_session`（sqlite 内存 + `Base.metadata.create_all`，同 `tests/wx_channels_operation/conftest.py`）、`account_id` / `run_id` fixture、`make_run()` 工厂 |
| `tests/xhs_operation/test_collect_accounts.py` | save 插入 / 更新非 NULL / deleted 拒绝；session seq 三分支；list 过滤 deleted |
| `tests/xhs_operation/test_collect_runs.py` | start 复用 / 回收 / 并发串行化（sqlite 下验证锁语句可执行）；set_list_meta 四分支（None / 等值 / 不等 / 同 run 不同值）；heartbeat 三分支；finish 的 completed 降级 / COUNT_MISMATCH / not_in_list / fan_count 投影 / 终态重放一致 |
| `tests/xhs_operation/test_collect_ingest_batch.py` | 首批写入（当前值 + 快照）；重复投递 replayed；部分失败账本 partial；缺失字段 NULL + data_gap；假清零六列；快照当日覆盖 / 迟到跳过；`ingested_work_count` 从账本重算 |
| `tests/xhs_operation/test_collect_ingest_daily.py` | 三段写入；upsert 只更新非 NULL；未来日拒绝不阻塞；fans_profile 当日覆盖；空三段 VALIDATION_ERROR；replayed 收据 |
| `tests/xhs_operation/test_collect_schemas.py` | Input DTO 拒绝未知字段；`cover_click_rate_pct` 100.01 拒绝；`net_rise_fans_count` 负值放行；`works` 51 项拒绝 |
| `tests/yootun/test_contract.py` | 计数改 108 / 149 / 35；`test_source_capability_mapping_targets_real_legacy_tools` 不改（源能力已真实注册） |
| `tests/yootun/test_workbench_coverage.py`、`test_schema_parity.py`、`test_response_limits.py` | 新工具纳入覆盖 / parity / 限制断言（具体断言随现有结构） |
| `tests/yootun/test_workbench_xhs.py` | 新增 10 个工具经门面调用成功（mock db）+ 幂等键模板错误经门面返回 `INVALID_IDEMPOTENCY_KEY` 信封 |

### A2 yootun-agent（分支 `feat/xhs-collect-ingest`，基于 `main`；`@yootun/dsh-xhs-workbench`）

| 文件 | 规格 |
|---|---|
| `src/idempotency.ts`（新） | 移植抖音 `idempotency.ts`，前缀 `xhs:`：`attemptUuid()`（32 位 hex）、`accountSaveIdempotencyKey` / `sessionIdempotencyKey` / `runStartIdempotencyKey` / `listMetaIdempotencyKey` / `heartbeatIdempotencyKey` / `ingestBatchIdempotencyKey` / `ingestDailyIdempotencyKey` / `runFinishIdempotencyKey` |
| `src/parse.ts`（新） | 纯函数，输入 fixture 结构：`parseAnalyzeListPage(raw) → {works: AnalyzeWorkRow[], total: number|null, nextPage: number|null}`（R5–R11）；`mapAnalyzeWork(row) → XhsWorkIngestPayload`（2.5 映射，缺失省略键）；`parseAccountBase(raw) → AccountMetricDailyRow[]`（R1–R4，计数 vs 比率列表名常量分组；`account/base` 无 `fans_count`，不返回粉丝汇总）；`parseFansOverall(raw) → {daily: FansDailyRow[], summary: {fanCount, rise, loss}}`（`fanCount` 唯一来源，§2.5）；`parseFansPortrait(raw) → FansProfilePayload \| null`（丢 `set_*`）；`parseUserInfo(raw) → {accountId, nickname, avatar, redId} \| null`；`WORK_PUBLISH_SINCE_ISO`、`WORK_PUBLISH_SINCE_MS`、`ANALYZE_PAGE_SIZE`、`NOTE_TYPE_MAP`、`COVER_URL_BASE` 常量；`filterInRange(works, sinceIso) → {kept, outOfRangeCount, missingPublishTimeCount}`（R8 / R9） |
| `src/collector.ts`（扩展） | 保留 `collectNotes` / `mapNote` / `parsePostedPage` / `summarizeSnapshot` 不动；新增：`signedFetchJson(page, path)`（抽出 `signedFetchInPage` + JSON 解析 + 业务码判定，返回 `unknown` 或抛 `CollectError`）；`collectAnalyzeListOn(page, options) → {works, total, pagesDone, truncated, outOfRangeCount, missingPublishTimeCount}`（R9 / R10，翻页间隔 `PAGE_INTERVAL_MS`）；`collectAccountBaseOn(page) → AccountMetricDailyRow[]`；`collectFansOverallOn(page)`；`collectFansPortraitOn(page)`；`collectAccountDataOn(page, options)`（顺序调上面四个，返回 `CollectedAccountData`）；`ACCOUNT_BASE_PATH` / `FANS_OVERALL_PATH` / `FANS_PORTRAIT_PATH` / `ANALYZE_LIST_PATH` 常量；导出 `OPEN_TIMEOUT_MS` / `SIGN_WAIT_TIMEOUT_MS`（runner 复用）；导出 `collectAccountData`（无头入口，与 `collectNotes` 同骨架：profile 锁外置、launchWithTimeout、`NOTE_MANAGER_URL` 打开、签名等待、会话 / 验证码判定、落快照 v2、返回） |
| `src/state.ts`（扩展） | `SnapshotNote` 不变；新增 `SnapshotV2 = {schemaVersion: 2, accountId, capturedAt, source, notes: SnapshotNote[], works: XhsWorkIngestPayload[], accountMetrics: AccountMetricDailyRow[], fansDaily: FansDailyRow[], fansProfile: FansProfilePayload \| null, truncated?}`；`saveSnapshot` 接受 v1 / v2（按 `schemaVersion` 写不同文件名 `notes-<stamp>.json` / `data-<stamp>.json`）；`readLatestSnapshot(accountId)` 新增（v2 优先）；`SnapshotNote` 的 `metrics` 字段保留（页面「基本数据卡」继续消费）；`AccountRecord` 新增 `redId?: string \| null`、`fanCount?: number \| null`；`updateAccount` 透传 |
| `src/runs.ts`（新） | 移植抖音 `runs.ts`：`RunRecord`（字段同抖音，`publishSince` 固定字面量）、`runsFilePath`、`createAttemptId`、`readRuns` / `writeRuns` / `updateRun` / `recoverInterruptedRuns` / `removeAccountRuns` / `markRunInterruptedIfRunning`（dispose 收口用，per-root 队列内原子；调用方需要单条时 `readRuns` 后按 key 取）；错误类 `XhsError('XHS_RUN_STATE_CORRUPT', …)`；`RUNS_VERSION = 1` |
| `src/state.ts`（扩展，会话序号） | `nextSessionSeqWithFloor(root, accountId, floor)`（队列内单次 RMW，返回 `max(本地, floor) + 1`）；`nextSessionSeq` 委托它；`reportSessionStatus` 增加可选 `floorSessionSeq` |
| `src/runner.ts`（新，会话上报三重防御） | `reportSessionOk` 对照抖音 `reportSessionOkAfterCollect`：①`profile.accountId !== accountId` → skip `profile_unverified`；②`workbench_xhs_account_list` 远端账号缺失 → skip `remote_account_unavailable`；③远端已 `ok` → 本地 seq 对齐 `max(本地, 远端)` 后 skip `already_ok`（写失败只 emit `session_ok_report_align_failed`，不改变采集结果）；④否则以 `max(本地, 远端)` 为 floor 取新序号上报。任何 skip / 失败不阻断 run，`remoteSync` 投影 reported→`ok` / skipped→`skipped` / 失败→`failed` |
| `src/ingest.ts`（新） | 移植抖音 `ingest.ts`：`BATCH_SIZE = 50`、`MAX_BATCH_NO`、`DEFAULT_RETRIES`、`DETERMINISTIC_ERRORS`（抖音集合去掉 `DOUYIN_TOOL_UNAVAILABLE` 加 `XHS_TOOL_UNAVAILABLE`）、`RECOVERABLE_ERRORS`；`createIngestClient({workbench, accountId, attemptId?, persistence?, batchSize?, retries?, signal?})`（工具名全部 `workbench_xhs_collect_*`；`startRun` 读 `payload.run.run_id`）；`ingestCollectedWorks(deps)`：`startRun → publishListMeta → ingestAll(works) → ingestDaily({accountMetrics, fansDaily, fansProfile}) → finish`；`dailyAccepted` 投影三段 |
| `src/runner.ts`（新） | 移植抖音 `runner.ts` 的单账号部分（去掉 `collectAll` / `batchCandidates` / `isRiskSignal`，第 7 单再加）：`RunnerDeps`、`checkCollectionReadiness`、`ensureRemoteAccount`（`account_save` 带 `redId` / `fanCount`）、`reportSessionOk`、`collectOutcomeStatus`、`projectResult`、`runCollect(deps, {accountId, attemptId, onProgress, signal, probed?})`：探测（`probeSession`）→ `expired` 则不启动 run → `ensureRemoteAccount` → `launchChrome` + `collectAccountDataOn` → `ingestCollectedWorks` → ok 上报 → 落快照 v2 → `updateRun` 终态；`SessionExpired` 走过期收尾（部分成果保留、`listComplete=false`、无作品不建 run） |
| `src/errors.ts`（扩展） | `STABLE_ERROR_CODES` 追加 2.7 设备端 7 个码；`safeCode` 把 `CollectError.code` 三值投影到既有码（不改）；新增 `XhsError` 构造便利（若无） |
| `src/handlers.ts`（扩展） | `collect.start`：幂等键 → `attemptId`；`collectRuns` 改为持 `RunRecord` 引用；启动 `runCollect`（`taskRegistry.track`）；`collect.status`：先读 `runs.json`（`running` 则 `withInterrupted` 等待），再调 `workbench_xhs_collect_run_get` 投影远端终态（失败 → `recovery_required`，不伪造）；新增 `collect.running`；`account.beginLogin` / `account.probe` 登录 / 探测成功后调 `account_save` + `session_status_report`（失败只记 `remoteSync`，不阻断）；`accounts.list` 合并远端列表（远端失败降级）；`account.removeLocal` 调 `removeAccountRuns`；`XhsHostDeps` 新增 `callTool: XhsWorkbenchFace['callTool']` 绑定、`lockProfile` 已有；`createXhsHostDeps` 启动时 `recoverInterruptedRuns` |
| `src/route.ts`（扩展） | `ACTION_SCHEMAS` 新增 `collect.running: {fields: {}}`；`ACTION_TOOL_MAP`（新导出，结构同抖音 `ActionToolBinding`，domain `'xhs'`）按 2.8；模块 docstring 计数 30→31 |
| `src/workbench.ts`（扩展） | `XhsWorkbenchFace` 不变（已是 `callTool(caller, domain, name, args, signal)`）；新增 `XHS_CALLER = 'xhs-workbench'`、`createWorkbenchCaller(face)`：工具名必须 `workbench_xhs_` 前缀否则抛 `XhsError('XHS_TOOL_UNAVAILABLE')` |
| `src/lifecycle.ts`（扩展） | `disposeHostTasks` 的 `deps` 类型补 `runSignals`（若有独立信号表）或复用 `collectSignals`；清空 `collectRuns` 前先把 `running` 记录标 `interrupted` 落盘（重启恢复语义一致） |
| `src/index.ts`（扩展） | 导出新增模块（`parse` / `runs` / `ingest` / `runner` / `idempotency` / `ACTION_TOOL_MAP` / `createWorkbenchCaller`）；`apply` 中 `recoverInterruptedRuns(root)` 在 route 注册前调用（失败 `ctx.logger.warn`，不阻断加载）；`Config` 不变 |
| `tests/idempotency.test.ts`（新） | 8 个模板各一组（正常 / 前缀错 / 后缀空） |
| `tests/parse.test.ts`（新） | 读 fixture（`tests/fixtures/creator-api/**/*.sample.json`）驱动：`parseAnalyzeListPage` 10 行 + `total=21`；`mapAnalyzeWork` 字段齐全行 / 缺 `coverClickRate` 行 / `type=2` 行 / `type=99` 行；`filterInRange`（范围内 / 范围外 / 缺 `post_time` 三类计数）；`parseAccountBase` 30 行、倒序输入输出按 `day` 升序、比率取 `count_with_double`、计数取 `count`、今天行丢弃；`parseFansOverall` 30 行正序、与 `parseAccountBase` 日期范围不重合不报错；`parseFansPortrait` 丢 `set_*`；`parseUserInfo` 样本 / 缺 `userId` → null；R6 单位（`0.118 → 11.8`） |
| `tests/runs.test.ts`（新） | 移植抖音 `runs.test.ts`（临时目录）：读写 / `run_state_corrupt` 五种非法结构 / `recoverInterruptedRuns` / `removeAccountRuns` |
| `tests/ingest.test.ts`（新） | 移植抖音 `ingest.test.ts`：假 workbench 记录调用序列 `run_start → set_list_meta → ingest_batch×N → ingest_daily → run_finish`；`RUN_NOT_RUNNING` 重建 run 重发 listMeta ≤3；确定性错误不重试；退避可被 abort 中断；`list_meta_failed` 不进结算；daily 三段计数；`batchSize` 越界抛 |
| `tests/runner.test.ts`（新） | 假 chrome / 假 collector / 假 workbench：`session_required`；探测 expired 不建 run；成功路径 `run.json` 终态 `completed`、`publishSince` 字面量、远端调用参数含 `publishSince`；采集抛 `SESSION_EXPIRED` 中途 → run `failed`、远端 run 经 `run_finish(failed)` 收口；`CAPTCHA_DETECTED` → `failed` |
| `tests/state.test.ts`（扩展） | v2 快照写读 / v1 仍可读 / `readLatestSnapshot` v2 优先 / `redId` `fanCount` 透传 |
| `tests/host.test.ts`（扩展） | `ACTION_TOOL_MAP` 对账（每个 remote 工具名以 `workbench_xhs_` 开头且在 2.1 清单内）；`collect.start` 返回 `result.runId`；`collect.status` 远端失败 → `recovery_required`；`collect.running` 返回 running 账号 |
| `tests/session.test.ts`、`lifecycle-budget.test.ts`、`dispose.test.ts`（扩展） | 登录成功后 `account_save` 被调用且失败不阻断登录；dispose 把 running run 标 interrupted |

## 附录 B：测试矩阵

| # | 层 | 被测行为 | 文件 | 类型 |
|---|---|---|---|---|
| T1 | tools 服务层 | `save_account` 插入 / 更新 / deleted 拒绝 | `tests/xhs_operation/test_collect_accounts.py` | 单测（sqlite） |
| T2 | tools 服务层 | `session_status_report` seq 三分支 | 同上 | 单测 |
| T3 | tools 服务层 | `start_run` 复用 / 回收 / 串行化 | `tests/xhs_operation/test_collect_runs.py` | 单测 |
| T4 | tools 服务层 | `set_list_meta` `publishSince` 四分支 | 同上 | 单测 |
| T5 | tools 服务层 | `finish_run` 降级 / COUNT_MISMATCH / not_in_list / fan_count / 重放一致 | 同上 | 单测 |
| T6 | tools 服务层 | `ingest_batch` 首批 / replayed / partial / NULL+gap / 假清零 / 快照覆盖与迟到跳过 / 计数重算 | `tests/xhs_operation/test_collect_ingest_batch.py` | 单测 |
| T7 | tools 服务层 | `ingest_daily` 三段 / 非 NULL upsert / 未来日 / 画像覆盖 / 空段 / replayed | `tests/xhs_operation/test_collect_ingest_daily.py` | 单测 |
| T8 | tools 服务层 | PG `on_conflict_do_update` 路径 | `tests/xhs_operation/test_collect_ingest_pg.py`（需 PG，缺省 skip） | 集成 |
| T9 | tools 契约 | 计数 108 / 149 / 35；源能力真实注册；policies / taxonomy 全覆盖 | `tests/yootun/test_contract.py` | 契约 |
| T10 | tools 门面 | 10 个工具经 Workbench 门面调用 + 幂等键模板错误信封 | `tests/yootun/test_workbench_xhs.py` | 契约 |
| T11 | tools 门面 | 新工具纳入 coverage / parity / limits | `tests/yootun/test_workbench_coverage.py` 等 | 契约 |
| T12 | 本仓 parse | R1–R11 全部规则，fixture 驱动 | `tests/parse.test.ts` | 单测 |
| T13 | 本仓 runs | 持久化 / corrupt / recover / remove | `tests/runs.test.ts` | 单测 |
| T14 | 本仓 ingest | 调用序列 / 重试 / 恢复 / abort / daily 三段 | `tests/ingest.test.ts` | 单测 |
| T15 | 本仓 runner | 成功 / 过期 / 中途失效 / 验证码 / 不建 run | `tests/runner.test.ts` | 单测 |
| T16 | 本仓 host | `ACTION_TOOL_MAP` 对账 / `collect.status` 恢复 / `collect.running` | `tests/host.test.ts` | 单测 |
| T17 | 本仓 state | 快照 v2 / v1 兼容 / 账号字段透传 | `tests/state.test.ts` | 单测 |
| T18 | 本仓 lifecycle | dispose 标 interrupted；登录后远端同步失败不阻断 | `tests/dispose.test.ts`、`session.test.ts` | 单测 |
| T19 | 真机 | 5.2 Q1–Q8 | — | 人工 |
