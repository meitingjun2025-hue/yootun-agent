# 小红书仿写提交恢复与取消实施单

状态：开发中，待主线程验收 ｜ 创建：2026-12-15 ｜ P1 · F04，联修 P2 · F11、规范 LC04 ｜ [开发总单](yootun-reliability.md) · [总验收单 XH](yootun-reliability-acceptance.md) · [跨仓流程](../../cross-repo-sync.md)

## 1. 范围

同一次仿写提交遇到双击、慢响应、断线或切页，不能在用户不知情的情况下再创建一个任务。已请求取消仍展示进度，最终允许完成、失败或取消。保留图片、视频理解、主题、方向、对标笔记与账号、单版编辑和人工发布。模型仍负责素材理解与文案生成，程序不凭文案猜执行状态。

当前 `RewritePage.onSubmit` 每次生成新键，任务机收到成功才保存输入。前端通用等待默认 30 秒，连接器调用预算默认 60 秒且从建连后计算；前端停止等待并不代表 T 未受理。T 同键同参可返回原任务，换键是新意图。已有服务层复现不等同真实图片、视频已发生重复计费。单纯放大超时不解决二次提交。

**恢复范围是同一个工作台插件实例。** 支持离开页面再回来、停查再查，不承诺进程重启后自动找回未知写入。不得将原图、视频、签名地址、原请求写入浏览器存储。插件彻底退出后按现有可用记录人工核对，找不到时明示未知；需要跨冷启动恢复须另审安全存储和服务端查找能力。

## 2. 契约增量

T `docs/1116/yootun-mcp.md` §4.1：无新增 MCP；仅 Workbench。A 本地端口须保留取消回执，区分受理不明和明确拒绝。不得让通用连接器自动重试写入。

| A 动作 | T 工具 | 请求与响应 | 读写 |
|---|---|---|---|
| `task.create` | `workbench_xhs_task_create` | 现有完整输入、`confirm:true`、`versionCount:1`、原键；Host `status:'created'`、`taskId`、`taskStatus` | 写 |
| `task.status` | `workbench_xhs_task_get` | 仅原 `taskId`，读取业务状态、步骤和失败信息 | 读 |
| `task.result` | `workbench_xhs_result_get` | 原 `taskId`，成功后读取版本；本入口仍只接受一套可编辑结果 | 读 |
| `task.cancel` | `workbench_xhs_task_cancel` | 原 `taskId`、现有取消键规则、`confirm:true`；Host `status:'ready'`、`taskId`、`taskStatus` | 写 |

Host 的 `created/ready` 是动作响应，不是任务成功。保留 `IDEMPOTENCY_IN_PROGRESS`、`IDEMPOTENCY_OUTCOME_UNKNOWN`、`IDEMPOTENCY_CONFLICT` 的差别。沿 `src/errors.ts` 的 `safeCode` → `src/route.ts` → `HostActionError.code` → `src/client/format.ts` 与 `locales.ts` 核对映射；目前已有稳定码和词典，不能在任务机里一律压成 `createFailed`。`host_unreachable` 是本地通信结论，不能据此推断服务器一定未执行。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| A | `yootun/plugins/dsh-xhs-workbench/src/client/index.ts`、`WorkbenchPage.tsx`、`RewritePage.tsx` | 插件持有仿写实例，注入到页面，明确恢复与新建按钮 | 是 | 页面切换需恢复，插件实例之间不得共享 |
| A | 同目录 `task-machine.ts`、`rewrite-stores.ts`、双语词典，`src/upload-machine.ts`、`src/handlers.ts` | 状态、端口、清理、回执投影 | 是 | Host 必须核对服务返回的任务 ID，不能把请求 ID 当作响应证据 |
| A | `yootun/packages/dsh-client-ui-kit/src/host-action.ts`、`yootun/packages/dsh-workbench-host-kit/src/route.ts` | 核对超时和错误传递 | 原则不改 | 不改变所有工作台的超时行为 |
| T | `src/tools_dofe/mcp/domains/yootun/workbench/server.py`、`services/xhs_operation/workflow.py`（相对 `src/tools_dofe/`）、契约文档 | 同键重放与最终状态联验 | 不改 | 已有创建、读取、取消能力 |
| D | `runtime/mcp-gateway/route-registry.yml`、`docker-compose.yml` | 既有路由和任务消费 | 不改 | 无新增工具或队列 |
| A 文档 | [小红书联调](../../1110/13-xhs-workbench-x7-local-e2e-plan.md) | 沿用账号、上传和手动发布前提 | 不改历史 | 不扩大自动发布权限 |

### 3.1 先冻结一次意图，再派发

1. 保留当前页只校验本次素材组的规则：所选组非空、无上传中或失败、URL 齐备。以同步锁阻止同一事件循环的第二次提交，不能只依赖下次 React 渲染后的 `busy`。键的创建和意图替换由任务机的一次操作统一拥有，可参考 `yootun/plugins/dsh-hr-workbench/src/client/idempotency.ts` 的意图复用，不直接复制调休领域规则。
2. 在调用 `ports.createTask` 前，保存不可变输入副本、一次性生成的键、提交序号、状态及可选的服务端 ID。复制数组及嵌套值，不保留可变上传对象引用。将上一次已完成任务和本次尚未受理的意图区分，不能让旧 ID 接管新请求。提交阶段先更新订阅者再发出调用，页面重挂载不能绕过锁。
3. **快照要覆盖完整业务含义。** 主题和方向按原规则裁剪；`refNote` 映射 `references:[{source:'manual',url}]`，`refAccount` 映射 `accounts:[{name}]`，未提供时沿用现有空数组；图片保留 `mediaType:'images'`、原 `imageUrls` 顺序与 `coverIndex:0`；视频保留 `mediaType:'video'`、`videoUrl`、`videoUnderstanding`。核对 Host 最终构造的 T 入参而不只比表单。相同意图不能重新上传、重新签名、换 URL、交换图序或使用新默认值。
4. 原意图和当前编辑草稿分离。修改素材、顺序、主题、开关或引用会形成不同请求，但**编辑本身不发起提交**。旧结果不明时，给出原任务可能已创建的提示，保留核对入口；只有用户明确选择另做一次才分配新键并切换跟踪对象。已知 ID 不因切页、重渲染或查询失败丢失。若快照缺失或地址过期，不强拼新载荷复用旧键。

### 3.2 结果驱动的下一步

以下是 A 端拟定的判定，不增加 T 枚举。状态机以同一提交序号和插件存活为接纳写响应的条件；是否可见只决定是否启动页面轮询。读请求另有观察代次，不能用切页使仍有效的创建回执永久丢失。

| 结果 | 更新 | 后续允许动作 |
|---|---|---|
| 明确本地校验失败或服务端明确未受理 | 说明需改字段，不说已经创建 | 修正后明确提交 |
| 请求待响应 | 保留键和快照、禁止同一意图并发写 | 切页后仍可接纳本次有效回执 |
| 网络中断、前端超时、成功包缺 ID | 保留原意图，显示提交结果待核对 | 无 ID 时仅用户明确选择重试原操作才可同键同参；有 ID 只查询 |
| `IDEMPOTENCY_IN_PROGRESS` | 仍在处理，不认定失败 | 等候或人工核对，禁止自动循环写入 |
| `IDEMPOTENCY_OUTCOME_UNKNOWN` | 服务明确无法判定 | 停自动写，核对已有结果；不把换键包装成重试 |
| `IDEMPOTENCY_CONFLICT` | 同键不同内容，停止 | 核实快照差异，不自动分配新键 |
| 已获取原 `taskId` | 记 ID 与真实状态，移交查询 | 查询失败仍保留 ID；不退回创建 |
| `succeeded` 但结果暂不可读 | 区分生成成功和结果读取失败 | 只重读结果；不得重新生成 |

### 3.3 取消、结果与卸载

- `RewritePage` 的 `cancelTask` 不再丢弃 `hostAction` 返回值。更新任务机端口及所有夹具，检查 Host 动作、非空 ID 与当前目标一致。`requestCancel` 同步锁住重复点击、失效旧观察者；业务 `cancel_requested` 时显示「正在取消」，关闭 `canCancel`，沿用原低频单次调度查原任务，不宣布停止或退费。
- 取消响应丢失或状态无法识别先查原 ID；不能用缺失值推导 `cancelled`。取消失败也恢复原查询。只有真实 `cancelled` 才显示已取消，`failed` 展示失败步骤和本地化原因，`succeeded` 即使先收到取消请求也进入 `loadResult`。终态后停止定时器，迟到读或取消响应不能倒退结果。`resume()`、重试与轮询共享同一活跃只读请求。
- `taskMachineHolder`、`uploadVersion`、`uploadHolder` 从模块移至 `src/client/index.ts` 的插件实例，沿 `WorkbenchPage` 注入 `RewritePage`。同一实例持有订阅、上传和任务状态，页面挂载调用 `resume()`，离开时 `machine.stop()`、`upload.stopAll()` 按既有语义停止观察，清页面订阅，不取消远端任务，不跨实例共享。
- 插件最终卸载先拒绝新工作，撤销订阅，停止定时器、中止可中止的本地传输，等待已接工作收尾，释放本实例对象 URL 和引用。失效回调不得发通知或重建计时器。新实例不接管旧内存键。保留单版编辑、复制、有效账号选择和人工发布；不能因恢复成功就自动发布。

回退前先核实结果不明的提交和取消并保留原 ID，避免旧客户端再次点击生成；不可把内存快照当作跨版本数据迁移。若必须在未决操作期间切换，明确告知无法可靠恢复的部分并人工核对。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档 | 2026-12-15 | `feat/yootun-reliability` | 分支内随阶段维护 |
| tools 合入 `yootun` | 不适用 | `yootun` | 复用原幂等和查询 |
| docker-helm 部署测试环境 | 无新增部署 | 不适用 | 真实联调待授权 |
| yootun-agent 合入 `main` | 待定 | `feat/yootun-reliability` | 开发中，未合入 |
| 发版 | 待定 | `main` | 未发布 |

### 4.1 主线程初验（2026-12-15）

| 核对项 | 结果与范围 |
|---|---|
| XH03、XH05、XH08：T 真实持久化 | 使用 T `.env` 指向的 PostgreSQL，独占随机 schema，每条连接校验搜索路径和测试表归属。调用 Workbench 创建、取消、状态、结果处理函数及真实 Driver 取消分支；只替换会话工厂、对标详情解析和消息投递。两图有序、视频理解开、视频理解关三组各新增一个任务、仅一次模拟派发，主题、方向、账号和单版参数一致。同键逆序或切换开关均返回 `IDEMPOTENCY_CONFLICT`；同键同参分别读回原 ID 的 `queued`、`cancel_requested`、`cancelled`。结束已复核本次 schema 不存在。未经过真实网关、外部模型或发布平台 |
| XH04、XH09、XH10：A 观察恢复 | 初稿未通过。挂起首次状态查询后切页返回，或在取消请求受理后先触发下一次查询，再释放旧读，均停在第一次查询且没有后续定时器。旧结果读取挂起时切换新任务也能复现，已退回修复 |
| XH03、XH05、XH10、LC04：A 回执和卸载 | 初稿遇到 `xhs_operation_request_failed` 丢弃提交键；Host 以请求 ID 覆盖取消响应的 ID，不能识别错误目标。须补服务响应、Host 动作与页面任务三方一致性验证，以及最终卸载不通知、不恢复、不留引用的测试。未通过前不得签收 |

## 5. 验收

### 5.1 开发侧自动验收

- [ ] 执行[总验收单](yootun-reliability-acceptance.md) XH、LC04，覆盖 `tests/task-machine.test.ts`、`tests/upload-machine.test.ts`、实际组件、Host 和 T 同键同参重放；分别用图片与视频，不只用文本夹具。
- [ ] 控制请求在服务器受理后丢响应，核对业务任务数、最终提交参数、上传次数、取消终态、轮询和对象 URL 释放。

### 5.2 用户真机验收

- [ ] 图片组选择主题与对标，视频组切换理解开关，分别提交、切页、回来核对、编辑结果。对同一次提交做核对不生成第二单，主动新建可正常创建。
- [ ] 在测试任务中请求取消，等真实终态，再检查完成抢先的预置场景能展示文案和人工发布入口；不实际向公开平台发布。
