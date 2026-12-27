# Yootun 四仓协作：从客户端需求定位主责仓

先确定谁对最终行为负责，再沿调用链检查消费者。**需要核对不等于需要改动。** 新需求采用 `yootun-deploy:docs/development-documentation.md` 规范 1.1，本文说明 Agent 的应用方式。旧实施单保留原位，不再决定新需求的仓库、分支或环境。官方内核升级另见[上游同步](upstream-sync.md)。

## 一、四仓分工

| 仓库 | 负责 | 不负责 |
|---|---|---|
| `yootun-agent` | 激活、对话、工作台、IM、工具调用与审批、品牌、桌面打包和本地持久化 | 共享业务数据、服务端授权裁决、供应商密钥 |
| `yootun-tools` | 业务规则与数据、MCP 工具契约及实现、员工与角色权限、采集、媒体、任务与调度 | 项目 Key 签发、模型网关治理、基础设施实例 |
| `yootun-token` | TokenHub 项目 Key、供应商、授权模型、路由、网关用量与费用 | 员工绑定、业务角色和工作台权限 |
| `yootun-deploy` | Nginx、FRP、MCP 网关、容器、配置注入、Jenkins、部署与恢复 | 客户端插件、业务规则和应用表结构 |

### 调用与身份

- 激活与模型：用户手动录入项目 Key，[激活路由](../packages/dsh-client-ui-access/src/route.ts)通过 TokenHub `GET /v1/models` 核验；对话按[产品配置](../packages/dsh-bundle-yootun/cordis.patch.yml)经 TokenHub `/v1` 访问模型。Tools 的 Ark、GPT 图片等直连业务渠道不默认经过 TokenHub。
- 业务：Agent → 云端 Nginx → frps/frpc → CI 侧 MCP 网关 → Tools API → 业务服务或队列与 Worker。周期任务由唯一 Beat 调度。网关只转发下述两个精确入口，定义见 `yootun-deploy:runtime/mcp-gateway/gateway_routes.json`。
- 身份：Agent 仅用 `Authorization: Bearer` 传递项目 Key，不自报员工或角色。网关清除来路身份声明，经 TokenHub `/api/internal/mcp/auth-context` 核验；Key 无效或核验不可用时拒绝。Tools 验证受信网关，解析员工绑定、角色与资源权限。**Key 有效不代表已绑定员工，绑定员工也不代表拥有管理权限。** 换 Key 时核对绑定；客户端显示、隐藏和审批都不能代替服务端授权。
- 凭据：管理员在 TokenHub 签发项目 Key，在 Agent 系统管理工作台维护员工绑定，由 Tools 保存。用户凭据交客户端凭据存储；浏览器页面通过 Host 同源路由访问服务，不直接读取凭据。供应商密钥留在对应后台或受控配置，服务端环境参数由应用定义、Deploy 按进程注入。用户 Key 失败不回退到后台 Key，不恢复旧 SSO、Models 或租户身份依赖。改变客户端接入方式须另行确认。

## 二、白名单机制

MCP 工具名、所属面、字段、错误码及读写语义由 Tools 定义。核对 `yootun-tools:src/tools_dofe/mcp/domains/yootun/` 下的 `agent/`、`workbench/`、`registry.py`、`policies.py` 和 `yootun-tools:tests/yootun/` 的契约测试。不要将工具数量写入代码、注释、测试或部署配置。

### 2.1 Workbench 面：按域放行

[工作台入口](../plugins/dsh-workbench-mcp/src/constants.ts)为 `/mcp/tools/yootun/v1/workbench`。连接时核对 `serverName` 为 `yootun-workbench`，不要求 `tools/list` 包含固定工具子集。Host 选择工具，不接受浏览器任意指定工具名。

[域白名单](../plugins/dsh-workbench-mcp/src/whitelist.ts)以 `CALLER_DOMAINS` 和 `workbench_<domain>_<rest>` 校验调用方。越域返回 `workbench_tool_denied`；域内工具未广播返回 `workbench_tool_unavailable`，不发出 `tools/call`。不在本仓复制工具清单，新增已授权域内工具不扩大调用方权限。

### 2.2 Agent 面：逐工具策略表

[普通会话入口](../plugins/dsh-managed-mcp/src/constants.ts)为 `/mcp/tools/yootun/v1/agent`。[策略表](../plugins/dsh-managed-mcp/src/guard.ts)决定审批方式，不是服务端授权表。

| 分类 | 会话行为 |
|---|---|
| `READ_TOOLS` | 已确认的只读工具免审批 |
| `TASK_WRITE_TOOLS` | 启动或变更任务、可能计费的操作固定 `ask` |
| `SCHEDULE_WRITE_TOOLS` | 发布排期等同步幂等写固定 `ask` |
| 表外 `yootun_*` | 未分类，`ask` 交人工确认 |

普通会话对 `yootun-workbench`、`yootun-catalog` 保持 `deny`。新增审批类别须在 [locales.ts](../plugins/dsh-managed-mcp/src/locales.ts) 成对维护中英文卡片文案，模型可见的 `reason` 保持英文。

## 三、速查表：改 X 要动哪几个仓

| 需求 | 主责 | 何时联动 |
|---|---|---|
| 桌面交互、品牌、IM 消息、审批展示、本机设备 | Agent | 需要新远端数据或操作，才查 Tools 的权限与副作用 |
| 完整业务工作台 | Tools 定业务契约，Agent 实现 Host 和页面 | 只改页面由 Agent 主责；新增运行依赖查 Deploy，涉及模型网关查 Token |
| 已授权域新增工作台工具 | Tools | Agent 按需接 Host 和页面；新调用方或新域才核对类型、域集合和最小授权 |
| 普通会话工具、参数、分页、错误码或读写变化 | Tools | 查 Agent 消费、审批和旧版兼容；查 Deploy 契约验证，新增工具通常不新增网关路由 |
| 员工角色、资源权限、绑定 | Tools | 管理入口或展示改变时改 Agent，不把业务授权移给 Token |
| 激活、项目 Key、身份传递 | Agent 管交互，Token 管核验 | 核验协议变化查 Deploy 网关和 Tools 身份解析 |
| 模型供应商、授权、目录、路由与费用 | Token | 先查后台能力；协议或目录变化查 Agent、Tools，运行参数变化查 Deploy |
| 采集、直连媒体、业务存储 | Tools | 用户入口变化查 Agent；凭据和挂载变化查 Deploy |
| 异步任务、队列、定时作业 | Tools | Deploy 核对消费队列、Worker 规格与单 Beat；状态展示变化查 Agent |
| 数据库表、迁移、回填 | 业务数据归 Tools，模型治理数据归 Token | Deploy 核对实例、最小权限、备份恢复与迁移顺序；应用不能跨库写对方的表 |
| 本地会话、插件状态和查询索引 | Agent | 遵守[会话格式版本](../../docs/session-format-status.md)与对应存储迁移规则；不可用重建派生索引的方式清除原始数据，不复制服务端权威库 |
| 域名、证书、FRP、网关、发布与恢复 | Deploy | 接入地址、协议或构建要求变化才查实际应用消费者 |

## 四、实施单

新需求按[功能文档模板](feature-template.md)分文件记录，不再由 Agent 维护所有仓共用的一张实施单。按首次建档的北京时间统一 `YYYY-MM-DD/<feature>`，Agent 放在 `yootun/docs/` 下，其他仓按各自规则选择文档根目录。跨天、复验和回退仍用原目录；在[分区总览](../OVERVIEW.md)登记本仓功能入口。旧目录不迁移。

一项需求只有一个主责仓维护需求、总体方案和跨仓契约。Tools 始终负责 MCP 工具定义，主责仓引用其定义，不另造一套。联动仓只写本仓消费版本、改动与实测；只读仓不建目录。跨仓用纯文本 `仓库名:仓内相对路径` 加契约版本，仓内用相对链接。

接手时先读仓库及目标目录的 `AGENTS.md` / `CLAUDE.md` 和前置材料，再读本仓功能入口 → 主责仓需求、方案、契约 → 本仓开发指南和验收表。核实分支、源码、消费者及授权；资料缺失、版本不符、职责或权限扩大时，先列明影响并暂停确认。

## 五、顺序与门禁

### 5.1 分支

- **首次写文档或代码前**，按 `yootun-deploy:docs/development-documentation.md#branches` 核对工作区、工作树、分支归属和各仓 `origin`。四仓权威来源为 GitHub `meitingjun2025-hue` 下的同名仓库。分别抓取本仓 `main`，回读远端确认 HEAD 指向 `main`、完整 SHA 与 `origin/main` 一致、本地和远端均无同名分支。基准无法核实、有不明改动或重名时先停下确认。
- 每个实际改动仓从自己的最新 `origin/main` 建一个同名 `<type>/<topic>` 分支。类型按整次目标定（如 `feat/media-processing`），各仓合入目标为本仓 `main`。主题与功能目录名一致，用小写英文、数字和单短横线，不加日期、人名或阶段编号。文档、实现、测试、评审修复和验收全程用原分支，不直接在 `main` 开发。业务开发不以 `master`、`upstream` 或旧调查提交为起点。
- 在本仓功能入口登记仓库、核对日期、基准引用、起点完整 SHA 和分支；无文档的小修复记入提交正文。续做核对起点祖先关系、交接 HEAD 和后续差异，不重建分支。交接、合入前刷新并比较基准，前移时保留原起点，确认同步方式后在原分支复验，不自动变基或覆盖历史。

### 5.2 契约、联测与交付

1. 先确认契约增量，再实现。兼容扩展升次版本，破坏兼容升主版本并先确认并行窗口、切换顺序与恢复条件。新增能力优先验证服务端，再联测客户端与缺失能力时的表现；删除或改名先移除客户端调用，确认旧版退出后再删服务端能力。
2. 只用获准的隔离候选和隔离环境，不沿用旧仓 `.env` 或连接生产数据库、队列、调度、可写外部存储及真实用户请求。验证双面隔离、拒绝路径、分页、审批、幂等、费用与外部副作用。数据变化另验迁移、回填、备份恢复和旧版兼容；回退镜像不等于回退配置或数据。
3. 各仓独立自测和记录。编码阶段安排独立评审，修复后复验；只读调查和纯文档不触发代码评审。分开签认模拟、隔离联测、真机、真实供应商调用和正式上线。跨仓验收须有同版契约两侧证据，依赖变化重开受影响项。只留脱敏标识，不记录凭据、连接串、签名或原始回执。
4. 按 `yootun-deploy:docs/development-documentation.md#commits` 使用中文 Conventional Commits，正文说明原因、实际改动和验证结果。方案每仓一笔 `docs:`；编码单元通过后连同测试、配套文档和验收证据立即本地提交。文档、提交不授权推送、合入、真实外联、付费、迁移、恢复或发布；各项另行确认。

## 六、与上游同步的关系

Agent 保留官方 DeepSeek Harness `upstream/master` → 官方镜像 `master` → 企业 `main` 的[同步流程](upstream-sync.md)。企业业务不写进镜像分支。官方 API 改动先检查企业插件和[内联改动登记簿](inline-changes.md)，如 `McpClientHost` 或 `tools/pre-execute` 变化先核对两个连接器；只有影响对外协议或服务行为时才按上表确认跨仓工作。Tools、Deploy 旧产品仓的退役规则不适用于 Agent 官方上游。
