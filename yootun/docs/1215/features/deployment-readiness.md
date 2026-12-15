# 兼容发布与消费健康核验实施单

阶段 11 · F16、F17 ｜ 创建：2026-12-15 ｜ [跨仓流程](../../cross-repo-sync.md) · [开发总单](yootun-reliability.md) §3.7–3.8 · [总验收单](yootun-reliability-acceptance.md) MX、HC

## 1. 范围

保留兼容迁移与旧消息，明确开放新写入的前置条件。分开观测进程存活、实际消费和工具分页。开发步骤和异常处理以总单 §3.7–3.8 为准。

## 2. 契约增量

无 MCP 变更。只使用原协议、既有无副作用信号和隔离夹具；新增健康信号先旁路，不能削弱旧检查。

## 3. 影响面

| 仓 | 位置与处理 |
|---|---|
| A · yootun-agent | 不改连接器，用现有 SDK 复验 |
| T · tools.dofe.ai | 不改原业务任务，不使用付费生成探活 |
| D · docker-helm.dofe.ai | 核对 `jenkins/Jenkinsfile.service-local`、`jenkins/Jenkinsfile.remote-deploy`，修改 `runtime/verify-ci-public-mcp-workers.sh`、`runtime/mcp-gateway/verify-routes.sh` 及对应验证 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档 | 2026-12-15 | `feat/yootun-reliability` | 已登记；自测和主线程验收待回填 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

## 5. 验收

### 5.1 开发侧自动验收

- [ ] 以本地夹具覆盖部署顺序、池与并发、无取件、后页关键工具、错误游标和坏 schema。记录 MX、HC 适用项的实际命令、结果、失败复验和未覆盖项。

### 5.2 用户真机验收

- [ ] 经批准后由部署负责人核实消费者、取件、Beat 和对账；无信号标未核实。
