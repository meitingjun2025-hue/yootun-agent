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

阶段 5 在途实现还在 `dsh-im-bots/src/binding-verify.ts` 使用同根队列。应将最终核对标记写入与注册表一起纳入使用者清单，并在该阶段完成后重新枚举。

2026-12-16 主线程用 A 构建产物验证同一根标识：把小红书 `lib/index.js` 导出的 `runInRootQueue` 首项挂起，分别从同一入口、抖音 `lib/index.js` 和 Host Kit `lib/index.js` 发起第二项。同入口在释放后才进入，后两者均在释放前进入。抖音、小红书和视频号的构建产物分别内联了队列实现，IM 直接导入 Host Kit。仅验证源码模块或将原 `Map` 改名无法证明跨产物共享；该合成测试没有写业务文件，不代表已发生线上数据丢失。三平台依赖 `yootunWorkbench`，IM 登记在该服务缺席时仍须保留本地功能，不能为获得锁而将它改为 IM 的硬依赖。应在共同的企业宿主作用域验证，未确认共同所有者前不移除现有串行保护。

2026-12-16 主线程核对 F20：复用阶段 4 小红书 `receiptTarget`，对 `main` 与候选的创建、状态、取消、结果四个真实处理器各输入 13 组合成回执。52 次请求的工具及参数均与基线一致，45 项投影完全一致。状态、取消和结果各两项缺失或错目标改为 `task_target_mismatch`；取消缺状态不再补造受理，共 7 项预期差异。对应界面及真实 T 侧重放、取消见[仿写实施单](xhs-rewrite-recovery.md)。不另改无关业务映射。

### 4.1 主线程复验（2026-12-16）

T 实际注册为两个业务面共 198 项，旧说明仍写 195。用 FastMCP 切换全集、3 项子集、空集并按域筛选，返回的 `total` 均为本次匹配数，说明不再写死规模。`tests/yootun/test_catalog_face.py` 在内存网关下 11 项通过；按真实注册重新生成缺少抖音成员写入的企业目录快照，`scripts/export_service_catalog_snapshot.py --scope yootun --check` 通过。A 在工作台 MCP 包中用实际 SDK 对三个面的完整注册逐个模拟两页 JSON、SSE、损坏的第二页，9 项通过。这里没有部署网关或改变普通会话权限。

LC06 复查：`rg 'runInRootQueue\('` 在四个插件的生产源码中命中 27 处，含 IM 登记与核对标记。阻塞小红书入口首项并令其失败，同入口异根先行、同根等释放后继续；Host Kit 和抖音的同根调用均提前进入。未确认能覆盖全部使用者且不改变 IM 离线依赖的共同所有者，按总单 §3.12 保留现有保护，不签跨产物串行与最后使用者释放。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 本地核验 | 2026-12-16 | `feat/yootun-reliability` | 目录、SDK 和局部投影通过；LC06 阻断 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

## 5. 验收

### 5.1 开发侧自动验收

- [x] 验证动态注册、SDK 分页和局部映射差异，记录 CT、EQ 的本地结果。
- [ ] LC06：跨产物同根串行与最后使用者释放未通过；共同所有者、改造授权待确认。

### 5.2 用户真机验收

- [ ] 工作台切换与机器人设置互不影响，重启可读，普通会话权限不变。
