# 报表投递次数与宽限实施单

阶段 9 · F13 ｜ 创建：2026-12-15 ｜ [跨仓流程](../../cross-repo-sync.md) · [开发总单](yootun-reliability.md) §3.5 · [总验收单](yootun-reliability-acceptance.md) RD、MX

## 1. 范围

首次和重投统一计数及退避，最后等待窗后才终结未领取任务；不得覆盖领取结果和续租。开发步骤和异常处理以总单 §3.5 为准。

## 2. 契约增量

沿用 `REPORT_ENQUEUE_FAILED`、原消息和报告 ID，不新增外部状态。三张表 `douyin_operation_report`、`wx_channels_report`、`xhs_operation_report` 的 `enqueued_at` 仅表明已入队，`updated_at` 也会被其他更新改写。登记新增可空、带时区的 `dispatch_attempted_at`，供同一次预占、退避和过期判定使用；不以普通更新时间补值。保留旧行次数与已入队时间，旧写端不要求设置新列。先扩展表再升级进程；回退先停新写、处理在途任务并保留可空列，不在指定库执行全局迁移。

## 3. 影响面

| 仓 | 位置与处理 |
|---|---|
| A · yootun-agent | 不改报表对外字段，联验共享页 |
| T · tools.dofe.ai | `src/tools_dofe/services/reporting/dispatch.py`、`lifecycle.py`、`store.py` 与 `tests/reporting/` |
| D · docker-helm.dofe.ai | 核实原消费者与配置，不另加队列 |

## 4. 状态回填

2026-12-15，主线程在 T 指定 PostgreSQL 的独占 schema 内，用 `MinimalReportRecord`、固定时钟和持续抛错的假 `enqueue` 复现 RD01。上限 3，首次失败后推进 12 个独立扫描窗口，假通道共调用 13 次，`dispatch_attempt_count=1`，状态仍为 `pending`，无终态错误码。外层事务回滚后确认本次 schema 不存在。此记录是修复前对照，不是通过结论。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档 | 2026-12-15 | `feat/yootun-reliability` | 已登记；自测和主线程验收待回填 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

## 5. 验收

### 5.1 开发侧自动验收

- [ ] 同库隔离验证持续失败、预占后崩溃、重复消息、旧计数、最后时刻领取与续租。记录 RD、MX 适用项的实际命令、结果、失败复验和未覆盖项。

### 5.2 用户真机验收

- [ ] 查看测试报告重投进度和失败提示，旧成功报告仍可查。
