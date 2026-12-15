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

### 4.1 主线程本地基线（2026-12-15）

`Jenkinsfile.service-local` 和 `Jenkinsfile.remote-deploy` 都列出 API、媒体消费者和 Beat。远程入口按服务等待启动；仅凭启动顺序不能证明消费者实际接到任务。`verify-ci-public-mcp-workers.sh` 固定媒体进程下限为 5，预派生并发 2 时正常的 3 个进程会被拒绝，并发 8 时只有 5 个进程也会被放过。未访问 CI 或真实容器，生效配置和最近取件未核实。

对分页初稿的 `parse` 子命令输入合成响应：JSON 正常页、错误请求 ID、错误输入 schema、损坏 JSON 的判断符合预期；合法单行及跨多行 `data:` 的 SSE 消息均未读出，错误协议版本仍被当作通过。聚合还需核对同一路由多个必要能力、游标原样回传、协议错误不输出上游原文、失败页不能再汇总为通过。只使用离线内容，未触发原发布脚本。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档与 D 离线核验 | 2026-12-16 | `feat/yootun-reliability` | 静态顺序、池与分页本地通过，真实消费仍缺证 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

### 4.2 消费端离线对照（2026-12-15）

主线程读取 T 三个实际 FastMCP 实例的 `list_tools()`，核对业务目录与 Agent、Workbench 的注册集合。对每个面用 A 的 TypeScript SDK `Client` 和 `StreamableHTTPClientTransport` 注入本地假传输，分别以 JSON、SSE 返回两页含不透明游标的清单，再破坏第二页的输出模式。三面九项均按预期读完或拒绝。此项只证明本地 SDK 行为，不代表 D 分页脚本、现网路由或消费健康已通过。

### 4.3 主线程离线复验（2026-12-16）

总验收单 §2.4 五项静态检查和六个脚本的 `bash -n` 通过。`bash jenkins/check-tools-deploy-order.sh` 通过 12 项，`bash jenkins/check-worker-pool-offline.sh` 通过 43 项。独立核对预派生并发 2、4、8 的进程下限随并发变化，拒绝 0 和前导零；有进程时仍列出 14 条队列及 Beat 的消费缺证，不能推断已取件。远程入口未接部署后验证，`Jenkinsfile.local` 是否参与发布待确认。未在真实环境演练 MX01–MX03、HC02、HC03。

`bash jenkins/check-tools-paging-offline.sh` 初检通过 101 项，但隔离 `PATH` 仅提供容器解释器替身，模拟容器看不到宿主临时文件时，第一页构造请求即失败。改用标准输入传递游标与请求体后，主线程复跑 106 项通过。独立核对解析输入 12 项、两页传输 12 项、HTTP 200 后传输中断 1 项、协议及游标 4 项、容器回退 1 项，均符合预期。传输中断在阻断模式下返回 1，未输出合规；容器替身能读完两页。D 的 `docs/1215/yootun-reliability-deployment.md` 记录兼容判据、回退顺序及未核实清单。

测试偏差：开发侧一次手工提取替身失败，实际调用了系统 curl 解析保留测试域 `fixture.invalid`，返回 6，未建立连接。后续仅运行静态脚本和受控替身；该次调用不作通过证据。未部署，未开启强制分页阻断。

## 5. 验收

### 5.1 开发侧自动验收

- [x] 本地夹具覆盖部署顺序、池与并发、无取件证据时的缺证提示、后页关键工具、错误游标和坏 schema。命令、失败复验和未覆盖项见 §4.3。
- [ ] MX01–MX03 混合版本与撤回演练、HC02–HC03 实际取件及调度证据待授权。缺证提示不等于发现了实际停消费。

### 5.2 用户真机验收

- [ ] 经批准后由部署负责人核实消费者、取件、Beat 和对账；无信号标未核实。
