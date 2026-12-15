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
| 文档 | 2026-12-15 | `feat/yootun-reliability` | 已登记；自测和主线程验收待回填 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

## 5. 验收

### 5.1 开发侧自动验收

- [ ] 三个故障点核对业务和收据；同库隔离测试并发同键和不同键同版本。记录 TX 适用项的实际命令、结果、失败复验和未覆盖项。

### 5.2 用户真机验收

- [ ] 保存及清空成员，验证并发冲突、未知结果核对和历史成员快照。
