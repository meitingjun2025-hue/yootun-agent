# 媒体任务排队截止实施单

状态：MQ01–MQ08 本地通过，MQ09 待授权演练 ｜ 创建：2026-12-15 ｜ P0 · F01 ｜ [开发总单](yootun-reliability.md) · [总验收单 MQ](yootun-reliability-acceptance.md) · [跨仓流程](../../cross-repo-sync.md)

## 1. 范围

**无论先执行还是先对账，已超过排队期限且尚未被领取的图片和视频任务都不能提交到外部通道。** 时间点是认领时，不是消息入队、客户端点击或通道返回时。排队上限不截断已合法进入 `running` 的工作。保护所有共用该服务的入口，而非只改微信。

基线：T 当前认领条件只有 ID 与 `queued`。固定时钟、SQLite 和假通道下，同样已排队 601 秒，先执行得到一次通道提交，先对账则零次。执行和对账都依赖 `tools.media_generation` 的消费能力。该证据不证明线上产生过费用。默认期限为 600 秒，真实环境读配置。

不改受理时同事务扣次、失败不自动退次、租约、已发请求标记、通道追踪和未知结果保护。不迁队列、不新增完整对账器、不承诺消费者全停时第 600 秒准时更新状态。若需要离线也及时显示，单独评估仅把轻量排队过期扫描交给 `tools.maintenance` 及唯一调度者，非本单前提。

## 2. 契约增量

T `docs/1116/yootun-mcp.md` §3.2、§4.8：无新增工具和请求字段。保留 Agent、Workbench 原读写分类、确认、幂等、任务 ID 和 `*_media_task_get`。排队超时仍为 `failed`，`error_code=MEDIA_QUEUE_TIMEOUT`，不是 `unknown`。建议澄清「恢复消费时也拦截超期任务」和离线时效限制，不修改错误码。

| 内部调用 | 最小改动 | 调用方保证 |
|---|---|---|
| `claim_media_task` | 显式接收认领截止时间，保留 `claimed/not-claimed/missing-task` | 调用方提供同一 UTC 时刻和截止时间；不得默认跳过期限 |
| `finalize_queued_media_task` | 过期更新必须同时复核 ID、`queued` 和严格早于截止时间 | 仅实际更新一行才算终结；若另有非过期调用者，拆出专用过期函数 |
| `scan_media_tasks`、`throttle_queued_republish` | 补投只选择仍在期限内且符合原补投窗口的行 | 最终仍由执行端条件更新保护，不依赖查询顺序 |
| `run_media_generation_step` | 保留既有 `status/task_id` 返回协议 | 未认领不调用适配器；任务真实状态以数据库和查询投影为准 |

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| T | `src/tools_dofe/services/media_generation/repository.py`、`runtime.py` | 条件认领、终结、对账和补投 | 是 | 两种消息任一都能先到 |
| T | 同目录 `acceptance.py`、`config/modules/media_generation.toml`、`src/tools_dofe/tasks/media_generation.py`、`src/tools_dofe/tasks/celery_app.py` | 只核对扣次、时间配置和路由 | 否 | 不改受理、消息格式或队列拓扑 |
| T | `tests/media_generation/`、`docs/1116/yootun-mcp.md` | 补回归，校正文档时效 | 是 | 对外字段不变，时效不能超出实际保证 |
| D | `docker-compose.yml`、Jenkins 实际发布入口 | 核实所有媒体消费实例版本及生效配置 | 验证，不改路由 | 旧实例仍会抢到积压 |
| A | [媒体生成接入](../../1207/features/infra-agent-media-generation.md)、[机器人额度](../../1209/features/im-bot-video-quota.md) | 验证查询展示与费用口径 | 不改客户端 | 拦截必须发生在服务端 |

### 3.1 实现步骤

1. 先枚举 `claim_media_task`、`finalize_queued_media_task` 和补投节流的全部调用点，包括直接调用仓储的测试。T `runtime.py` 读取现有 `worker.queue_timeout_seconds`，每次认领决策只取一次 `moment = repository.now_utc(now)`，派生 `cutoff = moment - timedelta(seconds=worker.queue_timeout_seconds)`。同一轮对账各分支用该轮 `moment` 和同一计算规则。使用同类型 UTC 时间，不截秒、不分别调用两次当前时钟。
2. `repository.py` 将 `created_at >= cutoff` 加入现有 `UPDATE ... WHERE task_id = :id AND status = 'queued'`，保留写入 `claimed_at`、`lease_expires_at`、`celery_task_id`、`updated_at`。不能用先读行再仅凭 ID 改状态，也不能把过期判断只放 Python。仓储仍只 `flush`，成功判定只认 `rowcount == 1`。
3. `run_media_generation_step` 维持缺行分支；认领成功必须先提交再进入现有适配器处理。未认领时尝试同一 `cutoff` 的过期条件更新，缺行、重复消息、已被其他执行者领取或终态均不得误标。过期更新命中时写原错误码和 `media_error_message`、`updated_at`、清 `channel_request_json`，沿用既有提交职责，返回未认领分支，不经过通道配置、`mark_task_sent` 或任何提交。未命中也正常结束事务，不把它统计成超时。
4. `_reconcile_queue_timeout` 保留 `created_before` 严格小于过滤和 `_run_batch` 的逐条事务、异常隔离与计数；调用同一过期更新，复核过期状态。`_reconcile_republish` 排除已过期行，检查补投节流条件，避免过期行多于单批上限时误补投或饿死有效行；依然先过期后补投。已在消息系统内的任务不靠删除消息阻止执行。
5. 认领提交失败、回滚或结果未知都不得继续调适配器。合法认领后的故障保留现有租约和 `request_sent` 恢复分支，`unknown` 不补交。只记录匿名任务关联、认领时任务年龄、命中状态、超时和实际提交计数。日志里不放请求体或供应商链接。

### 3.2 决策与竞争

| 决策瞬间 | 可写状态 | 外部提交 |
|---|---|---|
| 不存在 | 不创建任务 | 0 |
| `queued` 且 `created_at >= cutoff` | 一个执行者可改 `running`；过期更新不得命中 | 合法任务至多一次 |
| `queued` 且 `created_at < cutoff` | 执行或对账任一可改 `failed`，另一方更新零行 | 0 |
| 已 `running`、终态、结果不明 | 本单两个更新均不得命中 | 此重复消息新增 0 |
| 期限内已认领，随后跨截止线 | 沿用运行中租约和追踪 | 不因排队期限强杀或重发 |

测试用两个数据库会话在「读候选后、更新前」和「更新后、提交前」设置屏障，分别放行执行、对账和第二个执行者；用新会话读取最终值。SQLite 用于确定性顺序，不为 PostgreSQL 锁竞争背书。验收核对 `claimed_at`、`request_sent`、`channel_request_json`、通道记录、业务状态和实际额度流水，不能只看 Celery 返回值。

### 3.3 发布与回退

获批后先核实各消费者、并发、在途和积压年龄；按部署流程保证旧实例不能继续取得积压，先验证候选能读旧消息，再恢复消费。新旧消费者混跑不能证明拦截已生效。回退不得直接把存在过期积压的队列交还旧实现，先隔离新写、核实未决、保持兼容消费能力，必要时暂停恢复并升级处理。不得清队列、改 `created_at`、补发 `unknown` 或自动退次。

## 4. 状态回填

### 4.1 主线程验收记录（2026-12-15）

| 检查 | 方法与结果 |
|---|---|
| T 初验 | `RUN_MEDIA_QUEUE_DEADLINE_PG=1 .venv/bin/python -m pytest -q -m integration tests/media_generation/test_media_queue_deadline_postgres.py` 的 7 项通过。主线程通过 SQLAlchemy 连接事件额外核对 58 次连接，7 个独占 schema 均已移除。使用 T 的 `.env`，未修改原有表、配置或业务数据 |
| MQ01、MQ02 | 主线程另用同库隔离夹具跑图片和视频，分别按执行先到、对账先到和 599、600、601 秒组合，含重复消息，12 组均通过。非默认 30 秒按截止前后 1 微秒和等值分别验证，两种媒体共 6 组通过。模拟外部提交，未调用真实供应商。不同视频用例分别建隔离空间，防止假通道固定 ID 互相干扰 |
| MQ03–MQ05 | 旧消息、在途、缺行、已终态和结果不明不重发。独立会话覆盖竞争认领、锁超时和执行对账交错。锁等待用例只核对本次连接：`pg_blocking_pids` 确认等待方被持锁方阻塞后释放，等待方更新零行，不依赖固定延时 |
| MQ06 | 在同库分别以两种媒体构造 5 条过期、1 条被节流、3 条可补投的积压，批量 2，四轮超时数为 2、2、1、0，仅 3 条合法任务各补投一次。另向过期更新的提交注入异常，回读仍为 `queued`，但 `queue_timed_out` 和 `errors` 均为 1，已要求只统计提交成功的变更 |
| MQ06 故障复验 | 主线程在同库独占 schema 分别为图片和视频创建排队 601、602 秒的两项任务。仅让同批第一次提交抛错，首轮各报告 1 项超时、1 项错误，新会话回读一项 `queued`、一项 `failed`。第二轮只终结余下一项，第三轮各计数为零。终态均为 `MEDIA_QUEUE_TIMEOUT`、未认领、未发出且请求体已清空，三轮均无补投；已复核本次 schema 清理 |
| MQ07、MQ08 | 两种媒体的认领提交前故障均未调用通道，标记已发后租约超时变为 `unknown`，重复执行未重发。视频受理、超时、查询和同键重放共占用一次额度，真实数据库重新打开会话核对 |
| T 返修复验 | 用初验命令复跑扩充后的 PostgreSQL 分册，20 项通过。核对应用连接与 T 的 `.env` 指向同一库，结束后本组随机 schema 残留为零。执行和轮询终结均只在提交成功后统计命中 |
| T 回归 | `.venv/bin/python -m pytest -q -m 'not external and not integration' --ignore=tests/media_generation/test_media_migration_0098.py tests/media_generation/ tests/yootun/test_media_generation_tools.py tests/yootun/test_media_generation_workbench.py`：592 通过，1 个未启用的 PostgreSQL 模块另跑，4 项被过滤。原 598 项包含 6 项[不符合隔离范围的迁移测试](yootun-reliability-acceptance.md#12-执行前登记)，以本次重跑为准。`.venv/bin/ruff check src/tools_dofe/services/media_generation/ tests/media_generation/`、两个生产文件及两个新增测试的格式检查通过 |
| 范围外信号 | Claude Code 补跑 `tests/mcp` 非外部、非集成分组，588 通过、7 失败；其基线对照报告相同失败，涉及工具清单、详情字段、目录快照、SDK 探测及抖音隔离。主线程未独立复核该组，不能据此签署 MCP 全量通过。一次旧迁移测试收集异常后续未复现 |
| A、D 兼容 | 从 `main` 单独提取旧版微信视频包，在包目录执行 `node --test tests/generation-turn.test.ts tests/workflow-integration.test.ts tests/tools.test.ts`，34 项通过，外部依赖为假实现。D 的 `bash jenkins/check-yootun-mcp-routing.sh` 通过，静态核对执行、对账、部署均为 `tools.media_generation`；未据此推断线上消费者健康 |
| MQ09 | 未授权暂停消费者、部署或进行真实外发。线上积压恢复、旧实例退出和真机联调未验证，不可据此放量 |

### 4.2 交付记录

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档 | 2026-12-15 | `feat/yootun-reliability` | 分支内随阶段维护 |
| tools 合入 `yootun` | 待定 | `feat/yootun-reliability` | 本地验收通过，未合入 |
| docker-helm 部署测试环境 | 待定 | `master`（目标） | 记录所有消费实例及积压恢复顺序 |
| yootun-agent 合入 `main` | 不适用 | `main` | 无 A 代码，记录实际客户端版本 |
| 发版 | 待定 | `yootun` / `master` | 未发布 |

## 5. 验收

### 5.1 开发侧自动验收

- [x] [总验收单](yootun-reliability-acceptance.md) MQ01–MQ08：仓储、假通道、对账、额度与 PostgreSQL 竞争；覆盖默认和非默认期限、图片与视频。
- [ ] MQ09：用 T 实际广播、D 测试路由和旧客户端验证原查询可用。未验所有消费实例不签署停机恢复。

### 5.2 用户真机验收

- [ ] 经批准用测试环境普通入口和微信分别查询预置的有效、超期和运行中任务；过期显示真实失败，可查原 ID，不触发新的生成或退次。
- [ ] 对照授权人员提供的假通道提交和额度流水，再确认有效任务能完成。不要通过手动停止生产工作进程制造故障。
