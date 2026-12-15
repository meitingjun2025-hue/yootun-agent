# 抖音成员与成功收据一致性实施单

阶段 10 · F14 ｜ 创建：2026-12-15 ｜ [跨仓流程](../../cross-repo-sync.md) · [开发总单](yootun-reliability.md) §3.6 · [总验收单](yootun-reliability-acceptance.md) TX

## 1. 范围

仅处理成员纯数据库写入路径。恢复时先查询成员与版本，不换键盲写。开发步骤和异常处理以总单 §3.6 为准。

## 2. 契约增量

T §4.2.1 的 `workbench_douyin_account_member_set` 仍为 Workbench 写。保留 `expectedVersion`、角色全量替换、冲突、重放及非 MCP 调用者的提交行为。

## 3. 影响面

| 仓 | 位置与处理 |
|---|---|
| A · yootun-agent | `yootun/plugins/dsh-douyin-workbench/src/client/use-workbench-modals.ts` 与界面测试 |
| T · tools.dofe.ai | `src/tools_dofe/services/douyin_operation/members.py`、Workbench 写入口和成员测试 |
| D · docker-helm.dofe.ai | 不改消息、队列和路由 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 本地复验 | 2026-12-16 | `feat/yootun-reliability` | 事务可见性、历史快照及未决核对通过 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

### 4.1 主线程初验：业务变更先于成功收据可见

在 T 配置的 PostgreSQL 内使用五个独占临时 schema，调用实际成员写入口与幂等执行器，从独立连接观察可见性。业务回调已写入、执行器尚未持久化成功收据时注入异常，成员版本已升为 1、编导已有一人，收据却是 `indeterminate`。同键并发时，第二个请求返回 `IDEMPOTENCY_IN_PROGRESS`，但首个回调未返回时第三个连接已读到版本 1。两项不通过，修复后必须在成功提交前仍读到旧成员和旧版本。

对照组：回调前失败未改成员，成功提交后丢响应可同键重放，同键异参冲突，不同键同版本并发仅一个写入成功。五个临时 schema 均已清理；不涉及生产账号操作。

### 4.2 主线程复验（2026-12-16）

T 的五个独占 schema 均复验通过并完成清理。写前失败、写后 `flush` 成功但收据未完成两种情况，独立连接读到的版本和编导人数都是 0，收据为 `indeterminate`；提交后响应丢失、同键并发均只有一次变更和一条成功收据。不同键同版本竞争只有一个成功，另一个报告版本冲突。

A 使用单独副本的 `vitest run tests/client/acceptance.test.tsx` 驱动真实 `useWorkbenchModals`。八项中明确校验拒绝和 `IDEMPOTENCY_OUTCOME_UNKNOWN` 的核对通过；`host_unreachable`、工作台超时、取消、协议错误和服务端内部错误均未触发只读核对。另在核对读未返回时再次保存，第二次写已发出。须保持保存锁直至核对结束，明确拒绝与无法确定是否已提交分别处理，核对失败也不解锁盲写。

### 4.3 历史数据回归及测试隔离（2026-12-16）

主线程按节点运行 `test_report_member_snapshot.py` 五项、普通排期的增改查、跨账号、冲突与删除四项、`test_reports.py` 再生成三项，合计 12 项通过。只用内存库、模拟模型和模拟投递，没有选择迁移夹具。

新事务测试的 SQLite 连接未在 URL 中传 `uri=true`。只读核查发现开发测试临时目录存在 39 个带测试前缀的 SQLite 文件，不能将该轮表述为纯内存。T 工作区没有这些文件。需核对实际连接的 `PRAGMA database_list` 并在独占空目录复跑，确认没有新增库文件；不删除归属未明确的历史文件。

### 4.4 交付记录（2026-12-16）

T 使用独占空目录与不可达的外部服务地址，单独运行 `python -m pytest -q -p no:cacheprovider tests/douyin_operation/test_member_set_receipt_atomicity.py`（测试路径用绝对路径），7 项通过，`PRAGMA database_list` 主库文件名为空，运行目录无新增文件。定向 `ruff check` 通过。并发隔离以 §4.2 指定 PostgreSQL 的独立连接结果为准，不用 SQLite 读未提交模式替代。未运行含建删库夹具的旧成员测试文件。

A 在独立副本重跑 §4.2 八项，全部通过。结果未决时核对原账号、下一版本和全部角色，核对在途不再提交。`pnpm --filter @yootun/dsh-douyin-workbench test` 的 Node 247 项及组件 298 项通过，包构建、定向 lint 和 42 文件测试类型门通过。开发自测曾有一次组件等待超时，复跑与主线程验收均未再现，未放宽阈值。离线 Chrome 在 420、1050 像素中文和 380 像素英文下实际清空编导并保存，模拟回执未知与重载失败，三组均只写一次、禁用再次保存、无页面溢出。真实账号的权限和交互待验。

## 5. 验收

### 5.1 开发侧自动验收

- [x] 三个故障点核对业务和收据；同库隔离测试并发同键和不同键同版本。记录 TX 适用项的实际命令、结果、失败复验和未覆盖项。

### 5.2 用户真机验收

- [ ] 保存及清空成员，验证并发冲突、未知结果核对和历史成员快照。
