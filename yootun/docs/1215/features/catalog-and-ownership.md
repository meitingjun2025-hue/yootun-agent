# 目录说明、局部映射与共享队列实施单

阶段 13 · F19、F20、LC06 ｜ 创建：2026-12-15 ｜ [跨仓流程](../../cross-repo-sync.md) · [开发总单](yootun-reliability.md) §3.10–3.12 · [总验收单](yootun-reliability-acceptance.md) CT、EQ、LC06

## 1. 范围

目录不写死规模。仅在已涉及域内提取重复映射。共享写队列必须维持同根串行与异根并行。开发步骤和异常处理以总单 §3.10–3.12 为准。

## 2. 契约增量

T §5 保留 `yootun_business_capabilities_list` 返回与权限，普通会话不注入。内部队列接口变更同步所有消费者。

## 3. 影响面

| 仓 | 位置与处理 |
|---|---|
| A · yootun-agent | `yootun/packages/dsh-workbench-host-kit/src/state-store.ts`、已有使用者和宿主生命周期。找不到共同所有者时先报告，不拆成独立锁 |
| T · tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/catalog/server.py`、`tests/yootun/test_catalog_face.py` 与目录说明 |
| D · docker-helm.dofe.ai | 无路由、队列或拓扑变化 |

## 4. 状态回填

2026-12-15 本地核查：`runInRootQueue` 的生产使用者包括抖音、小红书、视频号的 `state.ts` 和 `runs.ts`，以及 `dsh-im-bots/src/registry.ts`。抖音和小红书还有对外转出。现有队列在末项完成后删除空闲记录；迁移时必须保留这个行为，不能只验证单个插件实例，也不能在一个调用者卸载时清空整个队列。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档 | 2026-12-15 | `feat/yootun-reliability` | 已登记；自测和主线程验收待回填 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

## 5. 验收

### 5.1 开发侧自动验收

- [ ] 验证动态注册、映射等价、同根多实例并发、前项失败继续写和最后使用者释放。记录 CT、EQ、LC06 适用项的实际命令、结果、失败复验和未覆盖项。

### 5.2 用户真机验收

- [ ] 工作台切换与机器人设置互不影响，重启可读，普通会话权限不变。
