# im-机器人绑定汇总登记 实施单

状态：已确认（2026-12-07），实施中 ｜ 创建：2026-12-07 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 前置单：[im-bot-workspace-layout.md](im-bot-workspace-layout.md)（本单分支基于该单的特性分支；在其 `index.ts` 的绑定与解绑成功处追加上报）

## 0. 背景与现状

### 0.1 现状（2026-12-07 对源码的核对）

| 项 | 现状 | 位置 |
|---|---|---|
| 绑定关系存储 | 只在每台客户端本机的 `$DSH_HOME/yootun/im/bots.json`；没有任何上报 | `yootun/plugins/dsh-im-bots/src/registry.ts` |
| 凭据存储现状 | 本机注册表只存凭据引用 `secretRef`，密钥本体只在本机凭据库；tools 仓从未存过第三方平台凭据；契约禁止工具参数携带凭据类字段 | `yootun/plugins/dsh-im-bots/src/registry.ts`、tools 仓 `docs/1116/yootun-mcp.md` 第 7 节 |
| 客户端标识 | DSH 为每个 harness home 提供匿名安装 id（`$DSH_HOME/.anonymous-user-id`，随机 UUID，跨重启稳定，删除文件即重新生成，不含机器或账户信息） | 官方 `packages/identity/anonymous-user-id` |
| 绑定入口 | 手动绑定走 HTTP 路由；飞书与微信扫码经进程内服务 `yootunImBots.upsert`；两者是同一实现 | `yootun/plugins/dsh-im-bots/src/index.ts` |
| Workbench 面白名单 | 按调用方与域放行，域与调用方都是封闭集合 | `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` |
| 员工主档 | `hr_employee.employee_id` 是主键（建档时生成的 UUID，HR 域业务表的外键指向它）；`account` 是唯一键与跨系统比对键 | tools 仓 `src/tools_dofe/models/entities.py` |

### 0.2 目标

绑定成功时在服务端汇总表新增一行，解绑成功时删除该行。表带 `employee_id` 列，取值留待归属方案落地后回填。

### 0.3 设计原则

| 原则 | 含义 |
|---|---|
| 绑定即新增，解绑即删除 | 每次绑定成功调用一次"新增"，每次解绑成功调用一次"删除"；不做定时对账，不做补报 |
| 本机不受影响 | 上报在后台执行；失败只记日志，不重试、不阻塞绑定与解绑 |
| 只登记，不裁决 | 服务端不判断机器人归属；同一机器人被多台客户端绑定时各行并存 |
| 设备属性不是身份 | `install_id` 由客户端自报，只用于区分设备，不参与鉴权与授权 |
| 密钥不上报 | 应用秘钥只留在本机凭据库；汇总表只登记应用 id，不接收、不保存、不回传任何形式的密钥 |

## 1. 范围

### 1.1 已定决策（2026-12-07 与需求方确认）

| # | 决策 |
|---|---|
| 1 | 汇总表只登记；不做归属裁决 |
| 2 | 绑定成功即新增一行，解绑成功即删一行；失败只记日志，不重试、不阻塞 |
| 3 | 不设计租户维度；表直接带 `employee_id` 列，取值留待归属方案（`employee_id` 或 `account`）落地后回填 |
| 4 | 显示名照实上报：微信为客户名称，飞书为应用名 |
| 5 | tools 仓的开发分支基于主干 `yootun` |
| 6 | 汇总表只保存应用 id，不保存应用秘钥 |
| 7 | 应用 id 的列名为 `app_id`，入参统一用 `appId`；飞书为 appId，企微与微信为 botId |
| 8 | 服务端只提供"新增"与"删除"两个写工具，不提供读工具；查看汇总表走查库 |

### 1.2 做与不做

做：

- tools.dofe.ai 新增 Workbench 域 `im` 两个写工具与汇总表（应用 id、可空的 `employee_id`）。
- yootun-agent 在 `dsh-im-bots` 的绑定成功后调用"新增"、解绑成功后调用"删除"。
- Workbench 白名单增加 `im` 域与 `im-bots` 调用方。

不做：

- 保存应用秘钥：飞书 appSecret、企微机器人 secret、微信 bot_token 的明文、密文与指纹都不进汇总表，也不进任何工具的入参与出参。
- 读工具、对账、待注销清单、重试与退避、同步状态投影。
- 归属裁决、冲突提示、按员工筛选（归属方案落地后另立实施单）。
- 上报凭据引用、工作目录路径、绑定人的平台用户 id、模型覆写。
- 适配器与其它 IM 插件的改动；官方目录与旧 MCP route。

### 1.3 用户可见变化与回退

本单没有用户可见的界面变化；上报失败只出现在日志里。回退方式：回退两仓的应用代码，不执行迁移的降级；汇总表与已登记的行保留。

## 2. 契约增量

### 2.1 命名与面

| 项 | 取值 |
|---|---|
| 面 | Workbench 面 |
| 域 | `im` |
| `serverName` | `yootun-workbench`（既有） |
| 端点 | `https://ixicai.cn/mcp/tools/yootun/v1/workbench`（既有公共入口，不新增 route） |
| 工具名前缀 | `workbench_im_` |
| yootun-agent 调用方 | `im-bots`，可达域 `['im']` |

两个工具不进 Agent 面，不进 Catalog 面的 `yootun_business_*`。

### 2.2 工具清单

| 工具 | 读或写 | confirm | 幂等 |
|---|---|---|---|
| `workbench_im_bot_bind` | 写 | 否 | 唯一键 upsert；重复上报结果一致 |
| `workbench_im_bot_unbind` | 写 | 否 | 按唯一键删除；行不存在即成功 |

Workbench 工具总数、registry 的计数断言与契约文档的计数由 tools 侧同步更新；本仓代码、注释、测试与文档不记总数。

tools 契约文档对齐：`docs/1116/yootun-mcp.md` 新增「IM 机器人绑定登记」一节（待同步，随 B1 提交）。

### 2.3 入参模型

Pydantic 模型，拒绝未知字段，camelCase 别名，与 HR 域同口径。

`workbench_im_bot_bind`：

| 字段 | 类型与约束 | 说明 |
|---|---|---|
| `installId` | 必填，36 字符，小写带连字符的 UUID | 匿名安装 id；设备属性，非身份 |
| `platform` | 必填，`^[a-z][a-z0-9]{0,31}$`，且在服务端平台清单内 | 当前为 `lark`、`wecom`、`weixin` |
| `appId` | 必填，去首尾空白后 1 至 128 字符 | 应用 id：飞书为 appId，企微与微信为 botId；精确匹配，不规范化 |
| `botLabel` | 必填，1 至 128 字符 | 显示名 |
| `boundAt` | 必填，ISO 8601 带时区 | 本地首次绑定时间 |
| `enabled` | 必填，布尔 | 是否启用 |
| `endpoint` | 可选，`https:` URL，不超过 2048 字符 | 平台在绑定时返回的接入点（仅微信有） |

`workbench_im_bot_unbind`：`installId`、`platform`、`appId`，约束同上。

- 服务端平台清单常量与 yootun-agent 适配器目录表的键同步，新增平台时两仓同改；契约文档是单一事实源。
- 模型不含任何身份或凭据字段；`bind` 不接收应用秘钥。请求里出现 `tenantId`、`userId`、`employeeId`、`Authorization`、`apiKey`、`appSecret`、`secret`、`Cookie` 等未知字段即拒绝。
- `employee_id` 列不接受客户端写入，本期任何路径都不设置它。

### 2.4 出参投影

| 工具 | 出参 |
|---|---|
| `bind` | `{ binding: <行> }` |
| `unbind` | `{ removed: boolean }` |

行的字段：`installId`、`platform`、`appId`、`botLabel`、`endpoint`、`boundAt`、`enabled`、`lastReportedAt`。camelCase；时间按 tools 既有投影口径（日期时间 `YYYY-MM-DD HH:mm:ss`，Asia/Shanghai）。字符串字段原样存储与回传，服务端不做规范化。

### 2.5 工具描述必须写明的五点

| 项 | `bind` | `unbind` |
|---|---|---|
| 是否写业务数据 | 是（登记表） | 是（登记表） |
| 是否可能产生模型费用 | 否 | 否 |
| 是否派生异步任务 | 否 | 否 |
| 需要什么样的确认 | 不需要（绑定成功后自动发起） | 不需要（解绑成功后自动发起） |
| 幂等策略 | 唯一键 upsert | 唯一键删除，不存在即成功 |

### 2.6 幂等与写策略

`bind` 与 `unbind` 采用与 `workbench_hr_comptime_import_preview` 同口径的写策略：同步、不要求确认、不建幂等收据。重复上报的幂等性由唯一键保证。策略元组按 `policies.py` 既有字段定义登记。

### 2.7 错误码

| 稳定码 | 触发 | 可重试 |
|---|---|---|
| `VALIDATION_ERROR` | 入参校验失败（既有通用码） | 否，修正入参后重试 |
| `IM_BOT_PLATFORM_UNSUPPORTED` | `platform` 不在服务端平台清单 | 否 |

未知错误走 tools 既有安全兜底；错误里不出现 SQL、traceback、内网地址或本地路径。每个稳定码登记进映射表并有测试。

### 2.8 数据表

迁移文件 `alembic/versions/<合入日期>_0099_im_bot_binding.py`；`down_revision` 取合入时的 alembic head（建单时 head 为媒体生成迁移 0098）。表名 `im_bot_binding`。

```sql
CREATE TABLE im_bot_binding (
    binding_id          VARCHAR(64)   PRIMARY KEY,
    install_id          VARCHAR(36)   NOT NULL,
    platform            VARCHAR(32)   NOT NULL,
    app_id              VARCHAR(128)  NOT NULL,
    bot_label           VARCHAR(128)  NOT NULL,
    bot_platform_name   VARCHAR(128)  NULL,
    endpoint            VARCHAR(2048) NULL,
    app_version         VARCHAR(64)   NULL,
    employee_id         VARCHAR(64)   NULL REFERENCES hr_employee (employee_id),
    bound_at            TIMESTAMPTZ   NOT NULL,
    enabled             BOOLEAN       NOT NULL,
    last_reported_at    TIMESTAMPTZ   NOT NULL,
    created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT uq_im_bot_binding_natural UNIQUE (install_id, platform, app_id)
);
CREATE INDEX ix_im_bot_binding_employee ON im_bot_binding (employee_id);
CREATE INDEX ix_im_bot_binding_bot ON im_bot_binding (platform, app_id);
```

| 字段 | 来源 | 说明 |
|---|---|---|
| `binding_id` | 服务端生成 | 主键 |
| `install_id`、`platform`、`app_id`、`bot_label`、`endpoint`、`bound_at`、`enabled` | 客户端上报 | 2.3 |
| `bot_platform_name`、`app_version` | 本期不写入 | 列保留（可空）；飞书的应用名已在显示名里，桌面版本号本期不取 |
| `employee_id` | 本期不写入 | 可空；外键引用 `hr_employee.employee_id`（员工行不删除，无需级联）；下期按 `account` 比对解析后回填 |
| `last_reported_at`、`created_at` | 服务端 | 服务端时间 |

- 本表没有密钥列：应用秘钥只在本机凭据库，任何形式都不进本表。
- 唯一键不含归属维度；下期引入 `employee_id` 取值时再决定是否纳入唯一键并回填历史行。
- 不存凭据引用、工作目录、绑定人的平台用户 id、模型覆写。
- 与 HR 域同口径：本表不新增身份列。

### 2.9 身份、审计与红线对齐

| 条款 | 本单做法 |
|---|---|
| 只信任网关注入的身份 | `install_id` 定位为设备属性并写入契约文档，不用于鉴权与授权 |
| 工具参数不含身份与凭据 | 模型拒绝未知字段（2.3）；两个工具都不接收密钥 |
| 每个调用记录新 domain 与新工具名 | 审计 domain 为 `yootun-workbench`，tool 为新工具名 |
| 审计附加字段不添敏感值 | 限平台、安装 id、应用 id；不记显示名 |
| 不修改旧 route、不写 legacy 目录 | 两个工具只挂在 yootun Workbench 面 |
| 登记齐全才注册工具 | schema、manifest、policy、taxonomy、snapshot 与无源能力名单同步 |
| 缺少真实 MCP SDK 探测与数据库审计验证不宣布完成 | 见 5.2 |

### 2.10 响应大小

两个写工具的响应体都是固定的小对象（一行或一个布尔值），不做分页与导出。

## 3. 影响面

### 3.1 三仓影响表

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `alembic/versions/`、`models/entities.py`、`services/im/`、`mcp/domains/yootun/workbench/{schemas,server}.py`、`mcp/domains/yootun/{registry,policies}.py`、`tests/yootun/`、`docs/1116/yootun-mcp.md` | 表、服务层、两个写工具、登记、测试、契约文档 | 是 | 第 2 节 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无新路由、队列或环境变量；tools 新版按其既有部署方式上线 |
| yootun-agent | `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` | 域 `im` 与调用方 `im-bots` | 是 | 2.1 |
| yootun-agent | `yootun/plugins/dsh-im-bots/src/index.ts`、`package.json` | 绑定与解绑成功后的上报、两个依赖 | 是 | 3.4、3.5 |
| yootun-agent | README 双语（`dsh-im-bots`） | 上报行为 | 是 | 3.4 |
| yootun-agent | `yootun/docs/1207/00-overview.md` | 登记本单 | 是 | 分区约定 |
| yootun-agent | `yootun/docs/cross-repo-sync.md` | tools 仓分支名由 `dev` 改为 `yootun` | 是（已随文档提交修订，2026-12-07） | 1.1 决策 5 |

### 3.2 tools 集成点

| 文件 | 集成点 |
|---|---|
| `alembic/versions/<合入日期>_0099_im_bot_binding.py` | 建表、两个索引、外键；upgrade 与 downgrade |
| `src/tools_dofe/models/entities.py` | `ImBotBinding` 实体，与 HR 域分区注释同口径（不保存身份列） |
| `src/tools_dofe/services/im/`（新目录，文件划分按 HR 域先例） | 服务层：平台清单常量、upsert、delete、行投影 |
| `src/tools_dofe/mcp/domains/yootun/workbench/schemas.py` | 两个入参模型 |
| `src/tools_dofe/mcp/domains/yootun/workbench/server.py` | 两个工具函数（Pydantic 校验后经 `with_db` 调服务层）与注册字典 |
| `src/tools_dofe/mcp/domains/yootun/registry.py` | `WORKBENCH_TOOLS` 两条，源列为空串；计数断言同步 |
| `src/tools_dofe/mcp/domains/yootun/policies.py` | 两个工具进写且不要求确认的分组 |
| `docs/1116/yootun-mcp.md` | 新增「IM 机器人绑定登记」一节；计数同步 |
| `tests/yootun/test_workbench_im_bot_binding.py`（新） | 3.3 |
| 既有断言工具集合或计数的测试 | 按各自既有口径同步（覆盖矩阵、响应大小防线、Catalog 面） |
| `docs/1207/`（tools 仓实施记录） | 由 tools 侧实施者沿 `docs/1205/` 先例编写，不是本单交付物 |

tools 侧实施先读该仓 `AGENTS.md`；提交规范与本仓一致（中文 Conventional Commits、阶段性提交）。

### 3.3 tools 契约测试清单

| 范围 | 用例 |
|---|---|
| 入参模型 | 两个模型的合法值；未知字段拒绝；长度越界；UUID 格式错误；清单外平台；非 `https` 的 `endpoint`；不带时区的 `boundAt`；携带任何密钥类字段被拒 |
| `bind` | 首次插入；同键重复上报更新显示名、启用状态与最近上报时间且不新增行；不同安装 id 绑定同一机器人时两行并存 |
| `unbind` | 删除已存在的行；行不存在返回 `removed: false`；只删指定安装 id 的行，其他安装 id 的同机器人行不动 |
| 表约束 | 无密钥列；`employee_id` 所有写入路径都不设置且外键约束存在 |
| 审计 | 每次调用有审计行，domain 为 `yootun-workbench`，tool 为新工具名 |
| 登记 | `tools/list` 经真实 MCP SDK 探测含两个工具；registry、policy、taxonomy、snapshot 登记齐全；两个工具在无源能力名单内 |
| 迁移 | upgrade 与 downgrade 往返；唯一约束与索引存在 |

### 3.4 yootun-agent 文件清单与集成点

| 文件 | 集成点 |
|---|---|
| `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` | `WorkbenchDomain` 增加 `'im'`；`WorkbenchCaller` 增加 `'im-bots'`；`CALLER_DOMAINS['im-bots'] = ['im']` |
| `yootun/plugins/dsh-im-bots/src/index.ts` | `upsert` 提交成功后调用"新增"；`remove` 移除成功后调用"删除"；上报函数（请求体组装为纯函数） |
| `yootun/plugins/dsh-im-bots/package.json` | 依赖 `@deepseek-ai/dsh-anonymous-user-id` 与 `@yootun/dsh-workbench-mcp`（按 constraints 规则：官方与本仓的 workspace 成员都写 `workspace:*`）；lockfile 同步 |
| `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | 不改：`yootun-im-bots` 与 Workbench 连接器都已在 bundle 内；上报对连接器服务做可选读取 |
| README：`dsh-im-bots`（双语与 i18n 记录） | 上报行为与失败语义 |

适配器、扫码接入插件、`dsh-im-kit`、设置页均不改：扫码绑定经进程内服务走同一个 `upsert`，自动带上报。

### 3.5 上报机制细则

#### 3.5.1 触发点

| 事件 | 触发位置 | 调用 |
|---|---|---|
| 绑定成功 | `upsert` 的注册表提交成功之后、挂载重载之后 | `workbench_im_bot_bind`，请求体由提交后的记录组装 |
| 解绑成功 | `remove` 的注册表移除成功之后、卸载适配器之后 | `workbench_im_bot_unbind`，取被删记录的平台与应用 id |

- 手动绑定、飞书扫码、微信扫码、常用配置保存都经过同一个 `upsert`，因此都会上报一次；常用配置保存的重复合并到同一行（幂等 upsert）。
- 绑定校验被拒、凭据写入失败、注册表写失败时不触发上报。
- 上报在后台执行，不进入绑定与解绑的响应路径。

#### 3.5.2 请求体的组装

| 字段 | 取值 |
|---|---|
| `installId` | 现读 `getOrCreateAnonymousUserId()` |
| `platform` | 记录的 `platform` |
| `appId` | `principalOf(record)` |
| `botLabel` | 记录的 `label` |
| `boundAt` | 记录的 `createdAt` |
| `enabled` | 记录的 `enabled` |
| `endpoint` | 记录的 `endpoint`（有才带） |

请求体是固定字段集合的纯对象，组装函数单独可测；不含密钥、凭据引用、工作目录、绑定人的平台用户 id、模型覆写。解绑的请求体只含 `installId`、`platform`、`appId`。

#### 3.5.3 失败处理

| 情形 | 处理 |
|---|---|
| 连接器服务不在场（未激活或组合里没有） | 记一条 warn，跳过 |
| 调用失败（网络、未授权、工具未广播、入参被拒等任何稳定码） | 记一条 error（稳定码、平台、应用 id、安装 id）；不重试、不抛出 |
| 上报失败 | 不改变绑定或解绑的结果；服务端与本机可能不一致，不补报 |

#### 3.5.4 卸载与取消

在途上报随插件卸载被中止；中止与失败都只记日志，不产生未处理的拒绝。卸载后不再发起新的上报。

### 3.6 健壮性要求（实现必须满足）

| # | 要求 |
|---|---|
| 1 | 上报的任何失败都不影响本机绑定、解绑、挂载与路由 |
| 2 | 上报在写串行链之外调用，不持有它；每次绑定或解绑成功恰好触发一次 |
| 3 | 不读取、不缓存、不传输本机凭据库里的任何密钥 |
| 4 | 日志不含 secret、Authorization、token 与端点的查询串；可记平台、应用 id、安装 id、稳定码 |
| 5 | 在途调用随 effect 释放；卸载后不再发起调用 |
| 6 | 请求体由纯函数组装，字段集合有测试断言 |
| 7 | 服务端：入参在边界完整校验并拒绝一切密钥类字段；写入在事务内；未知错误安全兜底；每条稳定码有测试 |
| 8 | 空 `catch` 遵守仓库规则：`try` 只含一条语句、绑定以 `_` 命名、注释说明为何丢弃安全 |

### 3.7 编码红线

- yootun-agent：不改官方目录；注册即 effect；不新增 `as unknown`；不读 `ctx.root`；每个导出有 JSDoc；平台中立（`dsh-im-bots/src/` 不出现平台字面量，平台名只来自记录的 `platform` 字段）；测试文件按功能命名并接入 `test` 脚本，测试类型门禁通过。
- tools.dofe.ai：遵守该仓 `AGENTS.md` 与契约规范第 6、7、10 节——显式 schema、稳定错误码、登记齐全、参数不含身份与凭据、不改旧 route、不写 legacy 目录、缺少真实 MCP SDK 探测与数据库审计验证不宣布完成。
- 两仓文档都不写裸 commit hash；本仓不记 Workbench 工具总数。

### 3.8 实施顺序与提交切分

前置：A 单 `im-bot-workspace-layout` 开发侧验收通过（在其特性分支上）；本单分支从该特性分支切出，两单先后合入 `main`。

| 单元 | 仓与分支 | 内容 | 测试 |
|---|---|---|---|
| B0 | yootun-agent，`main` | 本单与当日索引登记 | — |
| B1 | tools.dofe.ai，`feat/1207-im-bot-binding`（基于 `yootun`） | 契约文档一节、迁移、实体、服务层、两个写工具、登记、测试 | 3.3 |
| B2 | tools.dofe.ai | 开发分支自动验收通过后停在分支；合入 `yootun`、推送与部署测试环境等维护者通知 | — |
| B3 | yootun-agent，`feat/1207-im-bot-binding-aggregation`（基于 A 单的特性分支） | 白名单、依赖、上报函数与触发点 | 白名单放行矩阵、附录 A 全表 |
| B4 | 同上 | README 双语、门禁、本机三仓联调 | 5.1 全量 |
| B5 | — | 真机 | 5.3 |

每个单元开发与测试完成、验收通过后提交一次；只提交不推送，合入目标分支与推送等维护者通知。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-07 | `main` | 已确认，随文档提交 `main` |
| B1（tools 服务端）开发侧验收 | 2026-12-08 | `feat/1207-im-bot-binding` | 通过：新测试 26 例、登记相关组合 243 例、全量 6080 例通过（18 例跳过）；ruff、alembic head 为 0099、diff-check 通过。验收决策两条：其一，请求携带未声明字段（含密钥类字段）时沿用 MCP 入口既有的未知参数守卫，在进入工具前以 JSON-RPC `-32602` 拒绝且不写库，不为这两个工具突破该全局口径；进入工具后的入参校验失败仍是 `VALIDATION_ERROR`。其二，`appId` 的 128 上限按原始字符串校验（列宽 128、原样存储），去首尾空白只用于判定非空 |
| B3（白名单、依赖与上报）开发侧验收 | 2026-12-08 | `feat/1207-im-bot-binding-aggregation` | 通过：5.1 中与 B3 相关的命令全部执行通过（`dsh-workbench-mcp` 与 `dsh-im-bots` 的 test、build 与 runtime bundle 校验，bundle 组合，全量测试类型门禁，self-test，frozen-lockfile，constraints，lint，export-jsdoc，no-unknown-casts，cordis-root，translation pairing，test:docs，diff-check；官方目录两种对账均为空）。验收退回三轮：测试替身不响应中止信号，使用例在收尾处挂起（替身已改为响应中止并按脚本错误拒绝）；服务端错误用例与替身对稳定码的断言互相矛盾（统一为服务端稳定码原样进入日志）；`principalOf` 参数类型与 reporter 的在途集合清理。README 双语随代码同步。本机三仓联调见 B4 |
| B4（本机三仓联调与收尾）开发侧验收 | 2026-12-08 | `feat/1207-im-bot-binding-aggregation` | 通过：5.4 的五个场景全部取得证据，清理与共享库未被触碰经独立核对；5.1 全量命令通过。边界：客户端激活门禁以测试夹具置位，未经 models 验证；真实平台的绑定与部署后的网关链路留给 5.3 真机验收 |
| tools 合入 | | `yootun` | 开发分支 `feat/1207-im-bot-binding` |
| docker-helm 部署测试环境 | | — | 无路由、队列或环境变量增量；部署 tools 新版并核对 `tools/list`（等维护者通知） |
| yootun-agent 合入 `main` | | | 开发分支 `feat/1207-im-bot-binding-aggregation` |
| 发版 | | | |

## 5. 验收

### 5.1 开发侧自动验收（yootun-agent）

测试矩阵：

| 范围 | 用例 |
|---|---|
| 白名单 | `im-bots` 可调 `workbench_im_*`；`im-bots` 对其他域被拒；其他调用方对 `im` 域被拒；域解析对非法名返回空 |
| 上报行为 | 附录 A 全表 |
| 请求体 | 字段集合固定；携带应用 id；不含任何密钥、凭据引用、工作目录或指纹 |
| 失败隔离 | 每种失败下绑定与解绑的返回值、注册表内容、挂载状态与不启用上报时完全一致 |
| 组合 | `@yootun/dsh-bundle-yootun` 组合测试连跑通过 |

测试可靠性要求：上报替身用屏障控制完成时机，不用固定睡眠；断言"后台执行"时用屏障让上报挂起，证明绑定响应不等待它；测试替身捕获到的请求参数在断言后清空。

命令（合入前全部执行并记录结果）：

```sh
pnpm --filter @yootun/dsh-workbench-mcp test && pnpm --filter @yootun/dsh-workbench-mcp build
pnpm --filter @yootun/dsh-im-bots test && pnpm --filter @yootun/dsh-im-bots build
pnpm --filter @yootun/dsh-bundle-yootun test
node yootun/scripts/typecheck-tests.mjs --package dsh-workbench-mcp
node yootun/scripts/typecheck-tests.mjs --package dsh-im-bots --package dsh-im-adapter-wecom --package dsh-im-router
node yootun/scripts/self-test.mjs
pnpm install --frozen-lockfile
pnpm run constraints
pnpm run lint
pnpm run verify-translation-pairing
pnpm run verify-export-jsdoc
pnpm run verify-no-unknown-casts
pnpm run verify-cordis-root
pnpm run verify-client-packages
pnpm run verify-repository-references
git diff --check
git diff main --stat -- packages vendor apps docs scripts .github native benchmarks website python ':(exclude).github/workflows/yootun-*.yml'
```

`dsh-im-bots` 的测试类型门禁使用依赖补齐的命令，原因见前置单 5.1 的说明。

新增依赖后先运行 `pnpm install` 更新 lockfile 并随代码一并提交，再用上面的冻结模式校验一致性。最后一条对账命令的输出必须为空（本单零官方改动；lockfile 的变化来自新增依赖，属预期）。改动包在包目录内运行 `node ../../scripts/verify-plugin-runtime-bundle.mjs`。

### 5.2 开发侧自动验收（tools）

在 tools 仓 `feat/1207-im-bot-binding` 分支执行：

```sh
uv run pytest tests/yootun/test_workbench_im_bot_binding.py
uv run pytest tests/yootun/test_workbench_coverage.py tests/yootun/test_response_limits.py tests/yootun/test_catalog_face.py
uv run pytest
```

- 迁移往返测试参照 `tests/hr_comp_time/test_migration_0097_hr_comp_time.py` 的写法。
- 合入前用真实 MCP SDK 客户端对测试环境做一次 `tools/list` 探测并保存输出；对数据库做一次审计行核对。两者缺一不宣布完成。

### 5.3 真机验收（用户执行）

| # | 前置 | 步骤 | 预期 |
|---|---|---|---|
| U1 | 已激活；服务端已部署新版 | 在三个平台各绑定一个机器人 | 查库可见本机安装 id 下三行；应用 id（飞书为 appId，企微与微信为 botId）、显示名与启用状态正确；表中没有密钥列；`employee_id` 为空 |
| U2 | U1 之后 | 解绑其中一个 | 该行消失；其余两行保留 |
| U3 | U1 之后 | 修改其中一个机器人的显示名并保存 | 该行的显示名更新，不新增行 |
| U4 | 微信扫码接入一个机器人 | 查库 | 出现该机器人的一行，带接入点 |
| U5 | 服务端暂未部署新版 | 绑定一个机器人 | 本机功能正常；日志出现工具未广播的 error 一次 |
| U6 | 断开网络 | 绑定一个机器人，再恢复网络 | 绑定即时成功；日志出现上报失败；服务端没有该行（不补报） |

2026-12-08 真机验收记录（需求方在隔离实例上执行飞书与微信，企业微信不在本次范围）：

| # | 结果 | 证据 |
|---|---|---|
| U1 | 通过（飞书、微信） | 两个平台绑定后汇总表各一行：飞书记应用 id，微信记 botId；显示名分别为应用名与客户名称；安装 id 等于隔离实例的匿名安装 id；`employee_id` 等预留列为空；微信带接入点；服务端审计各有 `workbench_im_bot_bind` |
| U2 | 通过 | 解绑微信后该行消失，飞书行保留；审计有 `workbench_im_bot_unbind` |
| U3 | 等价通过 | 设置页没有修改显示名的入口（显示名在绑定时确定）。以保存常用配置触发重复上报：改工作目录、清空恢复默认各一次，连同首次绑定共三次上报后仍是同一行，最近上报时间更新，创建时间与首绑时间不变 |
| U4 | 通过 | 微信扫码接入后一行，带接入点 |
| U5、U6 | 未在真机覆盖 | 由 5.4 联调的场景 d（服务端不可达，客户端恰好一条 `workbench_network_error`，不重试）覆盖等价的失败隔离 |

补充事实：两个适配器绑定后均在线，客户端日志没有上报失败，汇总表没有密钥列。共享开发库在验证前迁移到 0099，验证结束时汇总表为 0 行，没有留下测试数据。解绑微信时客户端有一条 warn：适配器停止时向微信平台发的停止通知未被确认；解绑结果不受影响，属适配器既有行为。

### 5.4 本地联调记录

三仓联调使用本机 `../tools.dofe.ai`（`feat/1207-im-bot-binding`）与 `../docker-helm.dofe.ai` 的数据库与缓存；数据库以 tools 仓 `.env` 指向的为准。合入前在此记录环境、命令与结果。

2026-12-08，开发侧联调（yootun-agent `feat/1207-im-bot-binding-aggregation`，tools `feat/1207-im-bot-binding`）：

- 数据库：tools `.env` 指向的共享开发库当时停在 alembic `20261202_0096`，落后于代码 head。为不改共享库，联调沿用迁移测试的做法，从同一连接派生独立临时库 `tool_dofe_im_binding_joint_<pid>` 并 `alembic upgrade head` 到 0099；服务进程的 `DATABASE_URL` 在加载应用模块前指向该库，并用会话绑定核验库名。联调后临时库已删除，共享库仍为 0096 且没有 `im_bot_binding` 表。
- 服务端：tools 以 `create_app()` 加 uvicorn 监听 `127.0.0.1` 的空闲端口，端点 `/mcp/yootun-workbench`。tools 自身的 `/mcp/<domain>` 入口不做 bearer 校验，鉴权由网关层承担，本机联调不经过网关。
- 客户端：隔离 `DSH_HOME` 的 web 实例，补挂 IM bundle 与 `yootun-workbench-mcp`，`YOOTUN_WORKBENCH_MCP_URL` 指向本机端点。启动命令为 `pnpm dsh --profile web --patch apps/web/tests/pin-browse-picker.overlay.yml --no-open`：当前 CLI 下 `pnpm dsh web --patch` 会把 `--patch` 交给 web 应用参数并报未知选项。
- 激活门禁：本机没有企业激活 key，隔离实例中以测试夹具置位（access 设置快照 `setupComplete` 与 `validationVersion`、凭据库占位值），未经 models 验证。该做法只在临时实例内，两个仓库零改动。
- 场景 a（绑定）：经 `POST /api/desktop/yootun/im/bots` 绑定返回 200；`im_bot_binding` 恰好一行，`install_id` 等于隔离实例的匿名安装 id，`platform`、`app_id`、`bot_label`、`enabled` 与请求一致，`employee_id`、`bot_platform_name`、`app_version`、`endpoint` 为 NULL；tools 审计日志（`tools_dofe.mcp.audit` 结构化日志，不是数据库表）有 `domain = yootun-workbench`、`tool = workbench_im_bot_bind`、`result_code = OK`。
- 场景 b（保存常用配置）：带注册表 id 更新返回 200；仍是同一行且 `binding_id` 不变，显示名更新；审计再次记录 bind。
- 场景 c（解绑）：`POST /api/desktop/yootun/im/bots/delete` 返回 200；表行数为 0；审计记录 `workbench_im_bot_unbind`。
- 场景 d（服务端不可达）：停掉 tools 后绑定另一机器人，路由仍返回 200 且注册表写入；客户端日志恰好一条上报失败，稳定码 `workbench_network_error`，带平台、应用 id 与安装 id，没有重试。
- 场景 e（日志检查）：对占位 secret、`Authorization` 头与 `token=` 值模式的扫描均为零命中。
- 过程说明：服务刚启动时的一次探测调用因库尚未就绪返回 `INTERNAL_ERROR`（`ProgrammingError`），环境修正后全部调用为 OK；该次失败不涉及代码缺陷。
- 未覆盖：models 验证后的真实激活、经网关的生产端点、三个平台的真实绑定与解绑。这些在 5.3 由需求方真机验收。

## 6. 风险

| # | 风险 | 处理 |
|---|---|---|
| R1 | 上报失败、断网或进程在上报完成前退出时，服务端缺这一行，且不补报 | 已定决策 2；只记日志；需要时重新保存一次常用配置即可再次上报 |
| R2 | 升级前已绑定的机器人不会自动出现在汇总表 | 本期不回填；对它们重新保存一次常用配置即可登记 |
| R3 | 服务端未部署新版 | 本机功能不受影响，日志出现工具未广播 |
| R4 | 客户名称随显示名进入服务端库 | 已定决策 4；如需收敛改为只上报应用 id |
| R5 | 客户端时钟不准 | `boundAt` 只作展示；以服务端 `last_reported_at` 为准 |
| R6 | 应用 id 的大小写或空白差异导致同一机器人两行 | 精确匹配不规范化（契约注明）；如平台应用 id 存在等价写法，由平台适配层保证上报值唯一 |
| R7 | 归属维度缺席 | 表已带 `employee_id` 列；下期按 `account` 比对解析后回填，届时决定是否纳入唯一键 |
| R8 | 没有读工具 | 查看汇总表走查库；需要界面或工具时另立实施单 |
| R9 | 流程文档的 tools 分支名与实际不一致 | 已修订：`cross-repo-sync.md` 与 `feature-template.md` 的现行条款改为 `yootun`（2026-12-07） |

## 附录 A：上报行为用例表

| # | 场景 | 期望 |
|---|---|---|
| 1 | 手动绑定成功 | 恰好一次 `bind`；请求体七个字段齐全 |
| 2 | 扫码绑定成功（经进程内服务） | 恰好一次 `bind` |
| 3 | 常用配置保存 | 恰好一次 `bind`（幂等更新同一行） |
| 4 | 绑定请求被预检拒绝 | 不发 `bind` |
| 5 | 凭据写入失败或注册表写失败 | 不发 `bind` |
| 6 | 解绑成功 | 恰好一次 `unbind`；平台与应用 id 为被删记录的值 |
| 7 | 解绑时凭据解绑失败 | 不发 `unbind` |
| 8 | 连接器缺席 | 跳过并记 warn；绑定照常成功 |
| 9 | 服务端返回错误 | 记 error；绑定照常成功；不重试 |
| 10 | 上报挂起 | 绑定响应不等待它 |
| 11 | 卸载时在途 | 中止；不产生未处理的拒绝 |
| 12 | 请求体字段 | 不含密钥、凭据引用、工作目录、指纹 |

## 附录 B：时序

```text
客户端                        dsh-im-bots                     Workbench 连接器        汇总表
  │ 绑定请求 ─────────────────────▶│                              │                    │
  │                                │ 凭据 → 注册表提交 → 挂载重载    │                    │
  │ ◀─ 200 ────────────────────────│                              │                    │
  │                                │ bind(安装 id、平台、应用 id…) ─▶│ ─────────────────▶│ 新增或更新一行
  │                                │   失败：只记日志，不重试        │                    │
  │                                │                              │                    │
  │ 解绑请求 ─────────────────────▶│                              │                    │
  │                                │ 解绑凭据 → 注册表移除 → 卸载     │                    │
  │ ◀─ 200 ────────────────────────│                              │                    │
  │                                │ unbind(安装 id、平台、应用 id) ─▶│ ─────────────────▶│ 删除一行
  │                                │   失败：只记日志，不重试        │                    │
```
