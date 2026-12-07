# xhs-采集全部实施单（受控并发批量采集：worker 队列、错峰、批内熔断、collectAll 三 action）

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-11-30 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 前置：[xhs-collect-ingest.md](xhs-collect-ingest.md)（单账号采集编排）、[xhs-work-list.md](xhs-work-list.md)（左栏「采集全部」占位按钮、`lastCollect` 终态投影）

## 0. 背景与目标

### 0.1 现状

- 小红书单账号采集（第 2 单）的 `collect.start` 在 `handlers.ts` 内联完成：Profile 锁（`deps.locks.acquireProfileLock`）→ `collectRuns` 登记 → 幂等键 → `AbortController` → `taskRegistry.track(runCollect(...))`；进度与终态经 `collect.status` 轮询投影。同一账号至多一个采集，账号之间没有并发控制，也没有「一次采全部」的入口。
- 抖音（`plugins/dsh-douyin-workbench/src/runner.ts`）有批量控制器 `createBatchCollectController` 与候选筛选 `batchCandidates`：全局单飞、与单账号互斥、串行 probing → 受控并发 collecting（worker 队列共享取数游标、启动错峰、取号间隔、批内熔断）、全部被探测拦截时整批失败不伪装完成、结算三态。配置 `batchConcurrency`（1..5，缺省 3）。客户端消费 kit `createBatchMachine`（`packages/dsh-client-workbench-machines/src/batch-machine.ts`），左栏 `BatchPanel` 展示进度与未完成清单。
- 小红书左栏的「采集全部」是第 3 单留下的置灰占位（`client/AccountSidebar.tsx`：`ReasonButton disabled`，文案「功能建设中」）。
- 抖音 Host 只有 `collectAll.start` / `collectAll.status` 两个 action。kit machine 的 `cancel` 端口调用 `collectAll.cancel`，抖音 Host 没有该 handler，抖音页面也不提供批量取消入口。

### 0.2 目标

本仓把抖音批量控制器移植到小红书：`collectAll.start` 对全部可采账号发起受控并发采集，`collectAll.status` 投影批次进度，`collectAll.cancel` 取消整批。左栏占位按钮接入，`BatchPanel` 对齐抖音。单账号采集的语义与行为不变。

### 0.3 与抖音的同构与差异

| 项 | 抖音 | 小红书（本单） | 依据 |
|---|---|---|---|
| 控制器 | `createBatchCollectController({ collect: { start, wait, hasRunning }, probe, logger, trackRun, concurrency, rand, sleep })` | 同签名同语义；`collect.start` / `collect.wait` 接到本仓从 `collect.start` handler 抽出的内部函数 | 逐函数移植 |
| 候选筛选 | `batchCandidates`：pending 账号、`storage_state` 缺失 → skipped | 同构；只排除确定不可采的账号，本仓账号记录无等价的 pending 态时只保留 `storage_state_missing` 一档 | `state.ts` 现状 |
| 阶段 1 探测 | 串行 `probe(accountId, signal)`，结果按账号暂存给阶段 2 复用 | 同构；探测口径 = 本仓 `account.probe` handler 的实测 + 尽力上报，`PROBE_REUSE_TTL_MS` 内复用 | `runner.ts` |
| 常量 | `DEFAULT_BATCH_CONCURRENCY = 3`、`BATCH_STAGGER_BASE_MS = 3000`、`BATCH_STAGGER_SPREAD_MS = 5000`、`BATCH_TAKE_GAP_MS = 3000`、`BATCH_RISK_PAUSE_THRESHOLD = 2` | 同值同语义 | 风控参数对齐 |
| 配置 | `Config.batchConcurrency`（1..5，缺省 3） | 同 | cordis.yml 可调 |
| action | `collectAll.start` / `collectAll.status` | 多一个 `collectAll.cancel` | kit machine 端口已就绪 |
| 客户端 | `createBatchMachine` + `BatchPanel` + `readBatchStatus` + `batchReasonKey` | 消费同一 kit machine；投影与面板按本仓词典实现 | 跨单约束 |

## 1. 范围

做：

- **`src/runner.ts`**：`BatchItem` / `BatchStatus` 类型、`createBatchCollectController`、`batchCandidates`（小红书版）。
- **`src/handlers.ts`**：从 `collect.start` 抽出单账号启动函数供 handler 与批量控制器共用；`collectAll.start` / `collectAll.status` / `collectAll.cancel` 三个 handler；`collect.running` 出参加 `batchRunning`；批量运行中的入口互斥。
- **`src/route.ts`**：三个 action 的入参校验与 `ACTION_TOOL_MAP` 条目。
- **`src/errors.ts`**：`collect_busy` / `no_eligible_account` / `session_required` / `risk_paused` 四个稳定码。
- **`src/index.ts`**：`Config.batchConcurrency`；控制器的创建、接线与卸载等待。
- **client**：`AccountSidebar.tsx` 占位按钮接入与 `BatchPanel`；`schema.ts` 的 `BatchView` / `readBatchStatus`；`format.ts` 的 `batchReasonKey`；批量 machine 的创建、挂载恢复与轮询；`locales.ts` 中英文案；样式。
- 测试：Host 层（控制器语义、action、互斥、取消、卸载）与 client 层（面板、恢复、锁定）。

不做：

- 不做定时采集、不做勾选部分账号（入口语义是「全部可采账号」，与抖音一致）；
- 不改单账号采集的页面动线与 `collect.start` / `collect.status` / `collect.cancel` 的出参；
- 不做并发度的页面配置（走 cordis.yml 的 `Config.batchConcurrency`）；
- 不改 tools、docker-helm；不新增 Workbench 工具。

## 2. 契约增量

无新增 Workbench / Agent 工具。以下是本仓 Host action 契约。

### 2.1 Host action

| action | 入参校验（`ACTION_SCHEMAS`） | `ACTION_TOOL_MAP` | 出参 |
|---|---|---|---|
| `collectAll.start` | `fields: {}` | `kind: 'remote'`、`domain: 'xhs'`、`tools: [...COLLECT_INGEST_TOOLS, 'workbench_xhs_account_list', 'workbench_xhs_session_status_report']`（与 `collect.start` 同一入库工具集，另加账号列表与会话上报） | 启动：`{ status: 'ready', batch: BatchStatus }`；批次已在运行或有单账号采集在运行：`{ status: 'error', reason: 'collect_busy' }`；候选全部被筛掉：`{ status: 'error', reason: 'no_eligible_account', skipped: [...] }`；请求级 signal 中断：`{ status: 'error', reason: 'collect_cancelled' }` |
| `collectAll.status` | `fields: {}` | `kind: 'local'` | `{ status: 'ready', batch: BatchStatus }`；进程内没有批次记录时 `batch` 为 2.2 的空投影（各计数字段为 0、`status` / `batchId` 为 null） |
| `collectAll.cancel` | `fields: {}` | `kind: 'local'` | `{ status: 'ready', batch: BatchStatus }`；没有运行中的批次时为幂等空操作，返回当前投影 |

`collect.running` 出参追加 `batchRunning: boolean`（进程内是否有批次在运行），供页面挂载恢复。

### 2.2 `BatchStatus` / `BatchItem` 投影

与抖音 `runner.ts` 的 `project()` 逐字段一致：

```text
BatchStatus = { batchId, status: 'running' | 'completed' | 'partial' | 'failed' | null,
                phase: 'probing' | 'collecting' | null, startedAt, finishedAt, error,
                currentAccountId, runningAccountIds: string[], concurrency,
                total, runnableTotal, runnableDone,
                completedCount, partialCount, failedCount, skippedCount, probedCount,
                items: BatchItem[] }
BatchItem   = { accountId, status: 'queued' | 'probing' | 'ready' | 'running' | 'completed' | 'partial' | 'failed' | 'skipped',
                reason, finishedAt, collect?: { status, error, result } }
```

`currentAccountId` 派生自 `runningAccountIds[0]`；`concurrency` 在阶段 2 启动时按 `min(配置并发度, ready 账号数)` 落定；`probedCount` 统计已进入 `ready` / `running` / 终态的条目。

### 2.3 批量语义（逐条移植抖音）

1. **全局单飞与互斥**：批次运行中再次 `collectAll.start` → `collect_busy`；任一单账号采集运行中启动批次 → `collect_busy`。
2. **候选筛选**（`batchCandidates`）：读本地账号表，逐账号判断——`storage_state` 缺失 → `skipped: storage_state_missing`；其余入队。请求级 signal 中断抛 `collect_cancelled`，不启动批次。会话是否有效一律由阶段 1 实测决定，缓存口径只用于排除确定不可采的账号。
3. **排序**：条目按 `accountId` 升序稳定排序。
4. **阶段 1 串行 probing**：逐个 `queued` 条目实测探测（探测口径与 `account.probe` 一致：本地实测 + 尽力上报）。`ok` → `ready`（探测结果暂存给阶段 2 复用）；`expired` → `skipped: session_required`；其余 → `skipped: probe_failed`。全部被拦截 → 批次 `failed`，`error = no_eligible_account`。
5. **阶段 2 受控并发 collecting**：`workerCount = min(batchConcurrency, ready 数)`；每个 worker 首次取号前等待 `workerIndex × (3000 + rand × 5000)` 毫秒，其后每次取号前等待 `rand × 3000` 毫秒；取数游标由 worker 共享，同一账号仍单飞（Profile 锁）。
6. **单条目结算**：采集结果按 `collectOutcomeStatus` 落 `completed` / `partial` / `failed`；条目的 `collect` 投影为 `{ status, error, result: projectResult(result) }`。启动失败（如 `PROFILE_BUSY`）→ `failed`，`reason` 为启动拒绝原因。
7. **批内熔断**：同批内「探测通过后采集途中会话失效」的风控信号达到 2 个 → 暂停剩余条目（`skipped: risk_paused`，记暂停时刻），批次 `error = risk_paused`。
8. **批次结算**：`completed`（无 failed / partial）、`partial`（有成功也有失败或部分成功）、`failed`（无任何成功）。
9. **取消**：`collectAll.cancel` 触发批次级 `AbortController`；运行中的账号采集经共享 signal 走既有取消路径（`collect_cancelled`），未开始的条目落 `failed: collect_cancelled`，批次 `failed`。取消后不再启动下一账号，不再发起任何 Workbench 写调用。
10. **崩溃兜底**：`run()` 抛出未预期异常 → 批次 `failed`，`error` 为安全化后的错误码，剩余条目落 `failed`，`runningAccountIds` 清空。

### 2.4 单账号启动函数的抽取边界

- 把 `collect.start` handler 里「幂等重放判断之后、返回 `started` 之前」的启动逻辑抽成内部函数（建议名 `startCollectRun(deps, { accountId, idempotencyKey, signal?, probed? })`），`collect.start` handler 与批量控制器共用。
- **`collect.start` handler 的可观察行为不变**：入参、出参、幂等重放、`PROFILE_BUSY`、`collectId` 生成规则、`collectLatestByAccount` 覆盖、终态与取消语义全部保持；第 2、3 单既有测试不改断言。
- `CollectRun` 追加 `done: Promise<CollectResult | null>`（采集结束 settle；被取消时 resolve `null`），批量控制器据此 `wait`。
- 批量路径的 `idempotencyKey` 由控制器生成（`xhs:collect:batch-{batchId}-{accountId}`），与单账号路径同一幂等登记表；长度不超过路由的 128 上限。
- 阶段 2 复用阶段 1 的探测结果（`probed`），没有暂存结果时该账号回落重新探测。

### 2.5 入口互斥矩阵

| 批次运行中 | 行为 |
|---|---|
| `collect.start`（任意账号） | `{ status: 'error', reason: 'collect_busy' }` |
| `collectAll.start` | `{ status: 'error', reason: 'collect_busy' }` |
| `account.beginLogin` / `account.removeLocal` / `account.probe` | `{ status: 'error', reason: 'collect_busy' }`（登录、删除、探测都要占用浏览器与 Profile，批次期间一律拒绝） |
| `account.loginStatus` / `collect.status` / `collect.cancel` / `collectAll.status` / `collectAll.cancel` | 不受限（例外：批次运行中的 running run 属于当前批次，`collect.cancel` 对其返回 `collect_busy`——批量 run 的取消信号由批次级 controller 承载，逐个取消会被编排终态覆盖，整批取消必须走 `collectAll.cancel`） |
| 其他 action（作品查询、爆款仿写、看板、发布） | 不受限 |

### 2.6 卸载

批次 `run()` 的 promise 经 `taskRegistry.track` 登记，`disposeHostTasks` 在 `disposeBudgetMs` 内等待；卸载信号贯穿批次级 `AbortController`，等待超时后照常告警并继续卸载。

### 2.7 客户端

- **批量 machine**：消费 kit `createBatchMachine<BatchView>`。`start` → `hostAction('collectAll.start', {})`；`status` → `hostAction('collectAll.status', {})`；`cancel` → `hostAction('collectAll.cancel', {})`。运行中每 2 秒轮询一次，终态停轮询。`onFinished` → 刷新账号列表并失效作品缓存（对 `completed` / `partial` 条目的账号各失效一次，当前选中账号重拉）；`onRunningChanged` → 通知页面更新入口锁定。
- **挂载恢复**：`machine.init()` 调 `collect.running`，`batchRunning === true` 时 `markRecoveryPending()` 并调 `collectAll.status`，返回 running 视图则 `restore` + `beginPolling`；恢复查询失败时面板保持空投影并解除入口锁定。
- **左栏**：`AccountSidebar` 的「采集全部」占位按钮改为可用——无账号或浏览器不可用时置灰并给原因；批次运行中文案为「采集全部进行中」并禁用；批次运行中每张账号卡的采集 / 登录 / 删除 / 探测入口禁用（与抖音 `collectLocked` 同口径）。
- **`BatchPanel`**：照抖音 `AccountSidebar.tsx` 的 `BatchPanel`（进度行 / 运行中账号 / 并发度 / 计数 / 熔断提示 / 汇总 / 未完成清单）；运行中多一个「取消」按钮（走既有 `RiskConfirmation` 或二次确认，与单账号采集取消同口径）。
- **`readBatchStatus`**：`collectAll.status` 载荷 → `BatchView`（缺字段按 0 / null / 空数组兜底，不抛错）。**`batchReasonKey`**：条目原因 → 词典键（`session_required` / `session_expired` / `storage_state_missing` / `probe_failed` / `ingest_failed` / `risk_paused` / `collect_cancelled` / `PROFILE_BUSY` → 各自文案，其余 → 通用失败）。
- **通知条**：启动失败（`collect_busy` / `no_eligible_account`）走左栏既有 `NoticeBar`（与单账号采集启动失败同位）。

### 2.8 配置

`Config.batchConcurrency`：`z.number().min(1).max(5).step(1).default(3)`，JSDoc 写明「批量采集并发度」。不传时运行时兜底 `DEFAULT_BATCH_CONCURRENCY = 3`。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/runner.ts` | 批量控制器、候选筛选、类型 | 是 | 2.3 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/handlers.ts` | 单账号启动函数抽取、三 handler、互斥 | 是 | 2.1 / 2.4 / 2.5 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/route.ts` | 三 action 校验与工具映射 | 是 | 2.1 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/errors.ts` | 四个稳定码 | 是 | 2.3 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/index.ts` | `Config.batchConcurrency`、接线、卸载 | 是 | 2.6 / 2.8 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/{AccountSidebar.tsx, schema.ts, format.ts, flows.ts, use-workbench-page.tsx, locales.ts, workbench.module.css, index.ts}` | 2.7 | 是 | 2.7 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/tests/*` | 附录 B | 是 | — |
| yootun-agent | `yootun/packages/dsh-client-workbench-machines` | 不改（`createBatchMachine` 已满足） | 否 | 现状核对 |
| yootun-agent | `yootun/docs/1110/12-xhs-workbench-ui-layout-parity.md` | 状态行追加「采集全部接入」日期 | 是 | 12 册规则 |
| tools.dofe.ai | — | 不改 | 否 | 无新工具、无表变更 |
| docker-helm.dofe.ai | — | 不改 | 否 | 同上 |

若 `pnpm run duplication` 因新增的 `readBatchStatus` / `BatchPanel` 报克隆：`readBatchStatus` 与 `BatchView` 上移到 kit（`batch-machine.ts` 同目录并在 kit `index.ts` 导出），抖音改从 kit 导入；视频号的批量投影字段不同，不动。`BatchPanel` 是 JSX，允许两平台各自持有。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-11-30 | `main` | 建单 |
| yootun-agent 开发 | 2026-12-01 | `feat/xhs-collect-all`（基于 `feat/xhs-report-client`） | worktree 并行开发；Host 层批量控制器与三 action、client 层左栏接入 / 批量面板 / 挂载恢复轮询 |
| yootun-agent review 通过 | 2026-12-01 | | 独立 review 0 P0 / 0 P1 / 2 P2：空投影轮询停表已修，kit `restoreInitiated` 守卫缺 kit 级用例延后（kit 既有）；整合复核 0 P0 / 0 P1 / 3 P2，`startCollectFlow` 同步分支的 `cancelled` 分流与 12 册导航图已对齐；偏差（批量 run 上 `collect.cancel` 返回 `collect_busy`）经独立判定采纳；rebase 到第 6 单分支头的整合经独立复核 |
| yootun-agent 合入 `main` | 2026-12-01 | | 2026-12-01 快进合入 `main`，其后已推送，本地联调通过，见 [验收记录](../01-local-acceptance-20261201.md) |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见 5.2 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本） |

## 5. 验收

### 5.1 本地

- [x] `pnpm --filter @yootun/dsh-xhs-workbench test` 全绿；`node yootun/scripts/typecheck-tests.mjs --package dsh-xhs-workbench` 通过；`pnpm --filter @yootun/dsh-xhs-workbench build` 通过（含两个 verify 脚本）。
- [x] `pnpm run lint`、`pnpm run duplication`、`git diff --check` 通过。
- [x] 第 2、3 单既有测试的断言零改动（单账号行为不变的可运行证据）。
- [ ] 红线：无 `as unknown`；空 catch 命名错误；文件末尾单换行；无 README；无裸 hash。

### 5.2 真机验收（用户执行）

验收记录：2026-12-07 用户确认真机验证通过（版本 `0.2.3-alpha.3.4`）。

| # | 步骤 | 预期 |
|---|---|---|
| R1 | 多个已登录账号，点「采集全部」 | 按钮变「进行中」；面板显示探测进度 → 采集进度、运行中账号、并发度；账号卡入口禁用 |
| R2 | 批次运行中切到其他 tab 再回来、或重开页面 | 面板恢复运行中投影并继续轮询 |
| R3 | 其中一个账号会话过期 | 该账号 `skipped` 并在未完成清单标「会话失效」；其余账号照常完成 |
| R4 | 批次运行中点「取消」并确认 | 运行中采集走取消终态，剩余条目标「已取消」，批次结束为失败；账号卡入口恢复可用 |
| R5 | 批次运行中在账号卡点「采集」/「登录」/「删除」 | 入口禁用，不可点 |
| R6 | 批次完成后 | 账号列表刷新；当前账号作品面板重拉并显示新作品 |

### 5.3 本地联调记录

- 开发侧自动验收（2026-12-01）：小红书测试与构建全绿（node:test 与 vitest，fake timers）；`typecheck-tests` 0 错误；lint、duplication（0 clones）、`git diff --check` 通过；第 2、3 单关于单账号行为的测试断言零改动。
- 产品选择：批量「取消」按钮目前直接取消（与单账号采集取消同口径），是否加确认弹窗仍待用户决定（[验收记录](../01-local-acceptance-20261201.md)第 7 节）；现有行为随 2026-12-07 真机验收通过。
- 本地联调（2026-12-01）：真实界面两个账号「采集全部」批量完成（成功 2、失败 0，16 秒），并发度显示「最多同时采集 2 个账号」，批次运行中账号卡入口禁用、切页后面板恢复，R1、R2、R5、R6 命中；R4 点「取消批量采集」后运行中采集走取消终态、账号卡标「已取消」、入口恢复。汇总行把已取消账号计入「失败」（与抖音同构）。R3 需要会话过期的账号，随 2026-12-07 真机验收（未逐项记录）。详见 [验收记录](../01-local-acceptance-20261201.md)。

## 附录 A：逐文件规格

| 文件 | 规格 |
|---|---|
| `src/runner.ts` | `BatchItem` / `BatchStatus`；`createBatchCollectController(options)`（`start` / `run` / `status` / `running`）；`batchCandidates(deps, signal?)`；五个常量；`interruptibleSleep`；风控信号判定复用 `CollectResult` 的 `status` / `reason` |
| `src/handlers.ts` | `startCollectRun`；`collectAll.start`（候选筛选 → 启动 → 登记 signal 与任务；dispose 已置位时 `plugin_disposing` 拒绝）；`collectAll.status`；`collectAll.cancel`（abort + 清理登记）；`collect.running` 加 `batchRunning`；`collect.start` / `account.beginLogin` / `account.removeLocal` / `account.probe` 加批次运行判断；`collect.cancel` 对批次运行中的 running run 拒绝（`collect_busy`，见 2.5 例外） |
| `src/route.ts` | 2.1 三条；头部 docstring 的 action 计数同步 |
| `src/errors.ts` | 四码进 `LOCAL_ERROR_CODE_VALUES`（或对应分段），`REASON_KEYS` 穷尽后补文案 |
| `src/index.ts` | `Config` / `ConfigInput` 加 `batchConcurrency`；`createXhsHostDeps` 创建控制器并挂到 deps；dispose 等待 |
| `src/client/schema.ts` | `BatchView` / `BatchItemView` / `readBatchStatus` |
| `src/client/format.ts` | `batchReasonKey` |
| `src/client/flows.ts` | `createBatchFlows(ports)`：kit `createBatchMachine` 的包装（start / status / cancel / restore / beginPolling / stop / get / subscribe） |
| `src/client/use-workbench-page.tsx` | 批量 machine 的创建、挂载恢复、轮询与锁定派生值；`onFinished` 的缓存失效 |
| `src/client/AccountSidebar.tsx` | 按钮接入；`BatchPanel`；props 增 `batch` / `batchBusy` / `onCollectAll` / `onCancelBatch` |
| `src/client/locales.ts` | `batch.*` 词条（zh 为键集事实源，en 全量同步）；`accounts.collectAllRunning`；`accounts.collectAllSoon` 删除 |
| `src/client/workbench.module.css` | 面板样式（与抖音同名类的取值一致） |

## 附录 B：测试矩阵

| # | 层 | 被测行为 | 文件 |
|---|---|---|---|
| T1 | runner | 批次运行中再次 start → `collect_busy`；单账号运行中 → `collect_busy` | `tests/runner-batch.test.ts` |
| T2 | runner | 候选全部 skipped → `no_eligible_account` + `skipped` 清单 | 同上 |
| T3 | runner | 串行探测：ok → ready、expired → `session_required`、其他 → `probe_failed`；全部拦截 → failed | 同上 |
| T4 | runner | 并发度 = `min(配置, ready 数)`；worker 数与条目数一致；错峰与取号间隔经注入 `sleep` 断言调用次数与上界 | 同上 |
| T5 | runner | 条目三态结算；批次三态结算 | 同上 |
| T6 | runner | 两个风控信号后剩余条目 `risk_paused`，批次 `error = risk_paused` | 同上 |
| T7 | runner | 取消：运行中条目 `collect_cancelled`、未开始条目 `collect_cancelled`、批次 failed；取消后不再启动下一账号 | 同上 |
| T8 | runner | `run()` 抛出未预期异常 → failed + 剩余条目 failed + `runningAccountIds` 清空 | 同上 |
| T9 | handlers | `collectAll.start` 成功 / `collect_busy` / `no_eligible_account`；`collectAll.status` 空投影；`collectAll.cancel` 幂等 | `tests/handlers-collect-all.test.ts` |
| T10 | handlers | 互斥矩阵 2.5 逐行 | 同上 |
| T11 | handlers | `collect.start` 既有行为：幂等重放、`PROFILE_BUSY`、`collectLatestByAccount`、取消终态（第 2、3 单既有用例不改断言） | 既有文件 |
| T12 | 生命周期 | dispose 等待批次 run；超时告警后照常卸载 | `tests/dispose.test.ts` |
| T13 | 契约 | `ACTION_SCHEMAS` 与 `ACTION_TOOL_MAP` 对账；三 action 工具名均在 2.1 清单内 | `tests/host.test.ts` |
| T14 | client | `readBatchStatus` 全字段 / 缺字段兜底；`batchReasonKey` 全原因 | `tests/client/xhs-collect-all.test.tsx` |
| T15 | client | 面板：运行中进度、终态汇总、未完成清单、熔断提示、取消按钮 | 同上 |
| T16 | client | 挂载恢复：`batchRunning=true` → `collectAll.status` → 轮询；恢复失败解除锁定 | 同上 |
| T17 | client | 批次运行中账号卡入口禁用；终态后账号列表刷新、作品缓存失效 | 同上 |
