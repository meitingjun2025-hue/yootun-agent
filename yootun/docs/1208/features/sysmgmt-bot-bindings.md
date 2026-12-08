# sysmgmt-机器人绑定列表 实施单

状态：已确认（2026-12-08），实施中 ｜ 创建：2026-12-08 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 前置单：[sysmgmt-workbench.md](../../1207/features/sysmgmt-workbench.md)（系统管理工作台与系统管理权限校验）、[im-bot-binding-aggregation.md](../../1207/features/im-bot-binding-aggregation.md)（`im_bot_binding` 表与两个写工具）

## 0. 阅读指引与实施顺序

### 0.1 读者 → 必读

| 读者 | 必读 | 选读 |
|---|---|---|
| tools.dofe.ai 开发者 | §1、§2 全部、§3.1、§5.1、§6.1 | §4 |
| yootun-agent 开发者 | §1、§2.1、§2.3、§4 全部、§5.2、§6.2 | §3.2 |
| 验收者 | §2、§3、§6、§7 全部 | — |

### 0.2 工单顺序

| 工单 | 仓 | 分支 | 内容 | 前置 |
|---|---|---|---|---|
| B1 | tools.dofe.ai | `feat/im-bot-binding-list`（基于 `yootun`） | 只读工具 `workbench_im_bot_bindings_list`、服务层 `list_bindings`、registry / 策略 / taxonomy / 计数锁 / 快照 / 契约文档 / 测试 | 本单 |
| B2 | yootun-agent | `feat/im-bot-binding-list`（基于 `main`） | 白名单域扩展、Host action `binding.list`、第三个页签、locale、测试 | 本单（与 B1 并行，契约以 §2 为准） |
| B3 | 主智能体 | 两条特性分支 | 按 §6 逐项验收；通过后各分支本地提交；回填 §7 | B1、B2 |

B1 与 B2 互不阻塞：B2 的 Host 测试用 fake face，不依赖 B1 已部署；本机 e2e（§6.3）需要两仓代码同时在位。合入 `yootun` / `main` 与推送在验收通过后由维护者确认，不在工单内。

### 0.3 全局不变式（违反即返工）

1. 只读：不新增任何写 `im_bot_binding` 的工具、Host action 或页面入口；`workbench_im_bot_bind` / `workbench_im_bot_unbind` 零改动。
2. 系统管理页对 `im` 域只放行 `workbench_im_bot_bindings_list` 一个工具（Host 路由 action 级 allowlist）；白名单是域级放行，扩域后 `bind` / `unbind` 在域门层面可达，但没有任何 action 映射到它们。
3. 服务端读工具首行必须是 `hr_access.require_sysmgmt(db)`；无权、无身份、Key 未命中一律 `SYSMGMT_FORBIDDEN`，不返回任何行。
4. 不读取、不返回、不记录任何密钥；出参复用既有 `project_binding` 投影，不新增字段。
5. 既有「员工信息」「角色管理」两个页签的行为、文案键、测试零改动；只在 `workbench-page.test.tsx` 的页签断言里追加第三项。
6. tools 不改依赖与 lockfile；legacy 快照不动；yootun-agent 官方目录零改动。
7. 文案全部经 `t()`；zh 为键集事实源，en 全量同步。

## 1. 范围

### 1.1 已定决策（2026-12-08 与需求方确认）

| # | 决策 |
|---|---|
| 1 | 在系统管理工作台新增「机器人绑定」页签，只读查询 `im_bot_binding`，不做新增 / 编辑 / 删除 / 解绑 |
| 2 | 按仓库流程走：先建本单，tools 与 yootun-agent 各切特性分支由子智能体开发，主智能体验收 |
| 3 | 现网数据参考：CI 库当前 2 行，同一 `install_id` 下 `lark`（`app_id` 为 `cli_` 前缀，`endpoint` 为空）与 `weixin`（`app_id` 为 `@im.bot` 后缀，`endpoint` 为平台接入点 URL）各一行，`enabled` 均为 `true`，`bot_platform_name` / `app_version` / `employee_id` 均为 NULL；本文与测试夹具只记录字段形态，不复制现网 id |

### 1.2 侦察事实（决定方案形态；实施前无需重读）

| 项 | 现状 | 位置（tools.dofe.ai） |
|---|---|---|
| 表 | `im_bot_binding`：`binding_id` PK、`install_id(36)`、`platform(32)`、`app_id(128)`、`bot_label(128)`、`bot_platform_name?`、`endpoint?`、`app_version?`、`employee_id?`、`bound_at`、`enabled`、`last_reported_at`、`created_at`；唯一键 `(install_id, platform, app_id)`；迁移 0099 | `src/tools_dofe/models/entities.py` `ImBotBinding`、`alembic/versions/20261207_0099_im_bot_binding.py` |
| 服务层 | `upsert_binding` / `delete_binding` / `project_binding(row)`；`project_binding` 返回 `{installId, platform, appId, botLabel, endpoint, boundAt, enabled, lastReportedAt}`，时间为 Asia/Shanghai `YYYY-MM-DD HH:mm:ss`；没有 list 函数 | `src/tools_dofe/services/im/bindings.py` |
| 写工具 | `workbench_im_bot_bind` / `workbench_im_bot_unbind` 已注册；无系统管理守卫（由 `im-bots` 调用） | `src/tools_dofe/mcp/domains/yootun/workbench/server.py` |
| 系统管理守卫 | `require_sysmgmt(db)`：解析网关身份 Key → 员工 → 角色，角色不含 `sysmgmt` 即抛 `SYSMGMT_FORBIDDEN` | `src/tools_dofe/services/hr/admin/access.py` |
| 既有只读样例 | `workbench_hr_role_list() -> dict`：无入参、无 Input 模型、`_op` 首行 `require_sysmgmt`、`with_db(_op, domain=YOOTUN_WORKBENCH_DOMAIN, tool=...)` | 同 `server.py` |
| 计数 | Workbench 148、总 194、无源 27、policies 194；registry 模块加载即 assert | `registry.py`、`policies.py`、`service_catalog.py`、`service_taxonomy.json` |

| 项 | 现状 | 位置（yootun-agent） |
|---|---|---|
| 域门 | `CALLER_DOMAINS['sysmgmt-workbench'] = ['hr']`；`domainOf('workbench_im_bot_bindings_list')` 解析为 `im` | `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` |
| Host 调用缝 | `SysmgmtWorkbenchFace.callTool` 的 domain 固定 `'hr'`；`createWorkbenchCaller` 只放行 `workbench_hr_` 前缀 | `yootun/plugins/dsh-sysmgmt-workbench/src/workbench.ts` |
| 路由 | `ACTION_SCHEMAS` 8 个 action；`ACTION_TOOL_MAP` 的 `ActionToolBinding.domain: 'hr'`；`handlers.ts` `passthrough` 只传工具名 | `src/route.ts`、`src/handlers.ts` |
| 页面 | `TabValue = 'employees' \| 'roles'`；`tabItems` 两项；`WorkbenchPage.tsx` 挂载时并行拉员工与角色，外层 `DataState` 只看 `employeesState`；主操作按钮按 tab 二选一 | `src/client/workbench-ui.ts`、`src/client/WorkbenchPage.tsx` |
| 只读页样例 | `RolesPage.tsx`：`DataCard` + `FilterBar` 搜索 + 计数 + 表格 + 空态；角色不分页 | `src/client/RolesPage.tsx` |
| 样式类 | `tableWrap` / `dataTable` / `numCol` / `nowrapCell` / `monoSecondary` / `quiet` / `tagGroup` / `countText` | `src/client/workbench.module.css` |

### 1.3 做与不做

做：

- tools：服务层 `list_bindings(db)`；Workbench 读工具 `workbench_im_bot_bindings_list`（无入参、系统管理守卫、`{items}` 出参、固定排序）；registry / policies / taxonomy / 计数锁 / 快照 / 契约文档同步；测试。
- yootun-agent：`sysmgmt-workbench` caller 可达域扩为 `['hr', 'im']`；Host action `binding.list`；系统管理页第三个页签「机器人绑定」（只读表格、搜索、计数、空态、失败重试）；locale；测试。

不做：

- 任何写路径：新增 / 编辑 / 删除 / 解绑 / 启停；页面主操作按钮在机器人绑定页签下不渲染。
- 服务端筛选、分页、按员工归属筛选（归属方案未落地，`employee_id` 恒为 NULL）。
- 显示 `binding_id` / `created_at` / `bot_platform_name` / `app_version` / `employee_id`（不在 `project_binding` 投影内，本期不扩投影）。
- KPI 卡、图表、导出。
- 既有 `workbench_im_bot_bind` / `workbench_im_bot_unbind` 与 `dsh-im-bots` 上报逻辑；既有两个页签；`dsh-workbench-access`；bundle 配置（插件已注册，零改动）。
- docker-helm：不新增 route / 队列 / env，MCP 公共入口不变。

### 1.4 用户可见变化与回退

系统管理工作台页签行多出「机器人绑定」，进入后看到只读表格。旧客户端不调用新工具，不受影响；新客户端对未部署 B1 的服务端调用 `binding.list` 时按既有 `workbench_tool_unavailable` 投影为 `SYSMGMT_TOOL_UNAVAILABLE`，机器人绑定页签就地显示失败与重试，员工 / 角色页签不受影响。回退方式：回退两仓应用代码；无迁移、无数据变更。

## 2. 契约增量

### 2.1 命名与面

| 项 | 取值 |
|---|---|
| 面 | Workbench 面（`serverName` `yootun-workbench`，端点 `https://ixicai.cn/mcp/tools/yootun/v1/workbench`，不新增 route） |
| 域 | `im`（工具名 `workbench_im_bot_bindings_list`，`domainOf` 解析首段 `im`） |
| taxonomy | 归入既有 service `yootun.im-bot-binding` |
| 进 Agent 面 | 否（无 `yootun_im_*` 对应物；Agent 面连接器对 `yootun-workbench` 保持 deny） |
| yootun-agent 调用方 | `sysmgmt-workbench`，可达域 `['hr', 'im']` |
| Host action | `binding.list`（路由 `/api/desktop/yootun/sysmgmt-workbench`，入参 `{}`） |

### 2.2 工具 `workbench_im_bot_bindings_list`

| 面 | 工具名 | 入参 | 出参 | 错误码 | 读/写 | 进普通会话 |
|---|---|---|---|---|---|---|
| Workbench | `workbench_im_bot_bindings_list` | 无（任何参数都是未声明字段，入口守卫以 JSON-RPC `-32602` 拒绝且不进工具） | `{"items": [<行>, …]}`；行 = `project_binding` 投影 `{installId, platform, appId, botLabel, endpoint, boundAt, enabled, lastReportedAt}`，`endpoint` 可为 `null`，时间 `YYYY-MM-DD HH:mm:ss`（Asia/Shanghai） | `SYSMGMT_FORBIDDEN`（不可重试：无身份 / Key 未命中 / 无角色 / 角色不含系统管理）；`INTERNAL_ERROR` | 读 | 否 |

排序：`bound_at DESC, platform ASC, app_id ASC`（首绑时间倒序，同时刻按自然键升序稳定）。空表返回 `{"items": []}`。不写业务数据；审计由 `with_db` 既有口径落一行（`domain` `yootun-workbench`、`tool` `workbench_im_bot_bindings_list`）。清单条目：`_read('workbench_im_bot_bindings_list')`（低风险、无确认、无幂等键）。

tools 契约文档对齐：`docs/1116/yootun-mcp.md` §4.9 改为 3 个工具并增读工具行（待同步，随 B1 提交）。

### 2.3 yootun-agent Host action `binding.list`

| 项 | 取值 |
|---|---|
| 路由 schema | `'binding.list': { fields: {} }`（任何字段都是未知字段 → `SYSMGMT_ROUTE_INVALID_REQUEST`） |
| 工具绑定 | `'binding.list': { kind: 'remote', domain: 'im', tools: ['workbench_im_bot_bindings_list'] }` |
| Host 行为 | 透传 `{}`，不补 `confirm`、不校验幂等键；响应 `data` 原样返回 |
| 失败收敛 | 与既有 action 同款：MCP 错误信封 → 稳定码；白名单外 → `INTERNAL_ERROR`；超时 → `TIMEOUT`；域门拒绝 → `SYSMGMT_TOOL_UNAVAILABLE` |
| client 投影 | `readBotBindings(payload)`：`items` 非对象元素丢弃；`enabled` 缺省 `false`；文本字段缺失为 `null` |

## 3. UI 参考

### 3.1 页面结构（第三个页签，与「员工信息」「角色管理」同构）

复用 `PluginPageShell` + `PluginHeader` + `SegmentedTabs`（三项）+ `DataState`。机器人绑定页签下 `PluginHeader` 不渲染 `primaryAction`；头部状态（同步中 / 已同步 / 同步失败）仍由员工列表状态驱动，不改。页签面板 `id` `sysmgmt-panel-body` 不变，`aria-labelledby` 切到 `sysmgmt-tab-bots`。

页面主体一张 `DataCard`：`title` = 「机器人绑定」、`description` 一句来源说明；工具条 = `FilterBar` 搜索框 + 计数文本；表格 + 空态；无 KPI、无页脚说明、无行内操作列。

### 3.2 规格表

| 区块 | 规格 |
|---|---|
| 页签 | 第三项，值 `bots`，文案 `tab.bots`「机器人绑定」/「Bot bindings」，顺序固定在「角色管理」之后 |
| 主操作按钮 | `employees` → 新增员工；`roles` → 新建角色；`bots` → 不渲染 |
| 加载 | 与员工 / 角色同一次挂载并行拉取（三个请求各自归约，互不阻塞）；`botsState` `idle → loading → ready / error`；失败保留已加载行，`DataCard` 呈现 Retry，重试走整页 `reload` |
| 搜索 | client 侧大小写不敏感，匹配 `botLabel` / `appId` / `installId` / 平台原码；不重置页码（无分页） |
| 计数 | `bots.count`「共 {count} 个」取筛选后行数 |
| 列顺序 | 平台 ｜ 机器人 ｜ App ID ｜ 接入点 ｜ 首绑时间 ｜ 最近上报 ｜ 状态（7 列；首版 8 列在 1440 宽下把「状态」挤出视口，e2e 截图后改为把安装 ID 收进「机器人」单元格次行） |
| 平台 | 已知 `lark` / `wecom` / `weixin` → `Tag tone='neutral'` 文案「飞书」「企业微信」「微信」；未知原码 → `monoSecondary` 原样显示（服务端扩平台时不丢信息） |
| 机器人 | 两行单元格（沿用员工表「花名 + mono 账号」的 `employeeName` + mono 次行模式）：首行 `botLabel`，次行安装 ID `monoSecondary` 单行省略 + `title` 全文 |
| App ID | `monoSecondary` |
| 接入点 | `null` → `quiet` 的 `—`；有值 → `monoSecondary` 单行省略（`.ellipsisCell`，最大 180px）+ `title` 全文 |
| 首绑时间 / 最近上报 | 服务端已格式化的 `YYYY-MM-DD HH:mm:ss`，`nowrapCell`，client 不再转时区 |
| 状态 | `enabled=true` → `Tag tone='neutral'`「已启用」；`false` → `Tag tone='outline'`「已停用」 |
| 空态 | `ready` 且筛选后 0 行 → `DataState state='empty'`「还没有机器人绑定」 |
| 响应式 | 1440 宽（侧栏展开）全部 7 列可见、无横向滚动（e2e 以「状态列右缘不超过表格容器右缘」断言）；更窄容器沿用 `tableWrap` 横向滚动，首列（平台）不换行 |

### 3.3 locale 键表（NS `yootun.sysmgmtWorkbench`；zh 为键集事实源，en 全量同步）

| 键 | zh | en | 备注 |
|---|---|---|---|
| `panel.subtitle` | 员工、角色与机器人绑定 | Employees, roles, and bot bindings | 改既有值（顶部说明覆盖三个页签） |
| `tab.bots` | 机器人绑定 | Bot bindings | 页签 |
| `bots.title` | 机器人绑定 | Bot bindings | DataCard 标题 |
| `bots.desc` | 客户端绑定成功后登记到服务端的机器人；解绑即删除，本页只读 | Bots registered by clients after a successful bind; unbinding removes the row; this page is read-only | DataCard 描述 |
| `bots.search` | 按名称、App ID 或安装 ID 搜索 | Search by name, app id, or install id | 搜索框占位 |
| `bots.count` | 共 {count} 个 | {count} bindings | 计数 |
| `bots.empty` | 还没有机器人绑定 | No bot bindings yet | 空态 |
| `col.platform` | 平台 | Platform | 列头 |
| `col.botLabel` | 机器人 | Bot | 列头 |
| `col.appId` | App ID | App ID | 列头 |
| `col.endpoint` | 接入点 | Endpoint | 列头 |
| `col.boundAt` | 首绑时间 | Bound at | 列头 |
| `col.lastReportedAt` | 最近上报 | Last reported | 列头 |
| `col.enabled` | 状态 | Status | 列头 |
| `bot.enabled` | 已启用 | Enabled | 状态标签 |
| `bot.disabled` | 已停用 | Disabled | 状态标签 |
| `bot.platform.lark` | 飞书 | Lark | 平台标签 |
| `bot.platform.wecom` | 企业微信 | WeCom | 平台标签 |
| `bot.platform.weixin` | 微信 | Weixin | 平台标签 |

`action.*`、`error.*`、`workbench.*` 等既有键零改动；`footer.note` 只在员工页使用，不改。

## 4. yootun-agent 精确改动（B2）

### 4.1 `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts`

```ts
  'sysmgmt-workbench': ['hr', 'im'],
```

只改这一行。类型 `WorkbenchDomain` 已含 `im`，不改。

### 4.2 `dsh-sysmgmt-workbench/src/workbench.ts`（全文替换）

```ts
/** Workbench 面调用缝：caller 固定 `sysmgmt-workbench`，domain 取自 action 的工具绑定（`hr` / `im`）。 */
import { SysmgmtError } from './errors.ts'

/** 本页可达的 Workbench 域（与 dsh-workbench-mcp `CALLER_DOMAINS['sysmgmt-workbench']` 一致）。 */
export type SysmgmtDomain = 'hr' | 'im'

export interface SysmgmtWorkbenchFace {
  callTool(caller: 'sysmgmt-workbench', domain: SysmgmtDomain, name: string, args: unknown, signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }>
}

export const SYSMGMT_CALLER = 'sysmgmt-workbench' as const

/** 工具名必须以 `workbench_<domain>_` 开头；跨域工具在到达 MCP 前拒绝。 */
export function createWorkbenchCaller(face: SysmgmtWorkbenchFace): (tool: string, domain: SysmgmtDomain, args: Record<string, unknown>) => Promise<{ structuredContent: unknown; content: unknown }> {
  return async (tool, domain, args) => {
    if (!tool.startsWith(`workbench_${domain}_`)) throw new SysmgmtError('SYSMGMT_TOOL_UNAVAILABLE', `tool "${tool}" is outside the ${domain} group`)
    return face.callTool(SYSMGMT_CALLER, domain, tool, args)
  }
}
```

`src/index.ts` 的导出行追加 `type SysmgmtDomain`。

### 4.3 `src/handlers.ts`

```ts
export interface SysmgmtHandlerDeps { callTool: (tool: string, domain: SysmgmtDomain, args: Record<string, unknown>) => Promise<{ structuredContent: unknown; content: unknown }> }
```

`passthrough` 内取 `binding = ACTION_TOOL_MAP[action]`，`binding === undefined || tool === undefined` 时抛 `SYSMGMT_ROUTE_UNKNOWN_ACTION`；调用改为 `deps.callTool(tool, binding.domain, args)`。`buildRouteHandlers` 追加：

```ts
    'binding.list': async args => passthrough(deps, 'binding.list', toolArgs(args)),
```

模块头注释「5 个写 action」不变（本 action 是读）。

### 4.4 `src/route.ts`

```ts
export type ActionToolBinding = { kind: 'remote'; domain: SysmgmtDomain; tools: readonly [string] }
```

`ACTION_SCHEMAS` 追加 `'binding.list': { fields: {} }`；`ACTION_TOOL_MAP` 追加 `'binding.list': { kind: 'remote', domain: 'im', tools: ['workbench_im_bot_bindings_list'] }`；头注释「8 action」→「9 action」。`ACTION_TOOL_MAP` 需导入 `SysmgmtDomain` 类型。

### 4.5 `src/client/schema.ts`（文件末尾追加）

```ts
/** 机器人绑定行（服务端 project_binding 投影；文本缺失为 null，enabled 缺省 false）。 */
export interface BotBindingRow {
  installId: string | null
  platform: string | null
  appId: string | null
  botLabel: string | null
  endpoint: string | null
  boundAt: string | null
  enabled: boolean
  lastReportedAt: string | null
}

/** binding.list 响应投影。 */
export interface BotBindingsData {
  items: BotBindingRow[]
}

/** 机器人绑定行投影（非对象元素丢弃，不猜测字段语义）。 */
function botBindingRowOf(entry: unknown): BotBindingRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    installId: textOf(record.installId),
    platform: textOf(record.platform),
    appId: textOf(record.appId),
    botLabel: textOf(record.botLabel),
    endpoint: textOf(record.endpoint),
    boundAt: textOf(record.boundAt),
    enabled: booleanOf(record.enabled),
    lastReportedAt: textOf(record.lastReportedAt),
  }
}

/**
 * binding.list 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the bot bindings projection.
 */
export function readBotBindings(payload: Record<string, unknown>): BotBindingsData {
  return { items: rowsOf(payload.items, botBindingRowOf) }
}
```

### 4.6 `src/client/flows.ts`

导入 `readBotBindings` 与 `BotBindingsData`；在 `fetchRoles` 之后追加：

```ts
/**
 * 拉取机器人绑定列表（只读；行数小，不做 client 分页）。
 * @returns the bot bindings projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function fetchBotBindings(): Promise<BotBindingsData> {
  return readBotBindings(payloadOf(await hostAction('binding.list', {})))
}
```

### 4.7 `src/client/format.ts`（追加；模块头注释补「机器人平台标签」）

```ts
/** 机器人平台封闭清单（与 tools `IM_BOT_PLATFORMS` 同步；服务端扩平台时两仓同改）。 */
export const BOT_PLATFORM_IDS = ['lark', 'wecom', 'weixin'] as const

/** 机器人平台 id 的封闭类型。 */
export type BotPlatformId = typeof BOT_PLATFORM_IDS[number]

/**
 * 是否为已知平台 id。
 * @param id - 服务端返回的平台原码。
 * @returns whether the id is in the closed list.
 */
export function isBotPlatform(id: string): id is BotPlatformId {
  return (BOT_PLATFORM_IDS as readonly string[]).includes(id)
}

/**
 * 平台 id → 用户可见标签；未知平台回退原码（不丢信息）。
 * @param t - 页面翻译函数。
 * @param id - 服务端返回的平台原码。
 * @returns the platform label.
 */
export function botPlatformLabel(t: Translate, id: BotPlatformId): string {
  const keys: Record<BotPlatformId, SysmgmtLocaleKey> = {
    lark: 'bot.platform.lark', wecom: 'bot.platform.wecom', weixin: 'bot.platform.weixin',
  }
  return t(keys[id])
}
```

### 4.8 `src/client/workbench-ui.ts`

- 模块头注释：「两 tab」→「三 tab（员工 / 角色 / 机器人绑定）」，补一句「机器人绑定页只读：列表与筛选，无弹窗」。
- `export type TabValue = 'employees' | 'roles' | 'bots'`。
- `tabItems` 的参数类型改为 `(key: 'tab.employees' | 'tab.roles' | 'tab.bots') => string`；注释「两页签项」→「三页签项」；数组追加第三项 `{ value: 'bots', label: t('tab.bots'), id: 'sysmgmt-tab-bots', panelId: 'sysmgmt-panel-body' }`。
- `WorkbenchUiState` 追加 `bots: BotBindingRow[]`、`botsState: LoadState`、`botsError: FlowFailure | null`、`botsSearch: string`（放在 `rolesSearch` 之后、`employeeDialog` 之前）；导入 `BotBindingRow` 类型。
- `initialWorkbenchUi` 追加 `bots: []`、`botsState: 'idle'`、`botsError: null`、`botsSearch: ''`。
- `WorkbenchUiAction` 在 `roles.search` 之后追加：

```ts
  | { type: 'bots.load' }
  | { type: 'bots.loaded'; rows: BotBindingRow[] }
  | { type: 'bots.failed'; failure: FlowFailure }
  | { type: 'bots.search'; value: string }
```

- reducer 在 `case 'roles.search'` 之后追加：

```ts
    case 'bots.load':
      return { ...state, botsState: 'loading', botsError: null }
    case 'bots.loaded':
      return { ...state, bots: action.rows, botsState: 'ready', botsError: null }
    case 'bots.failed':
      return { ...state, botsState: 'error', botsError: action.failure }
    case 'bots.search':
      return { ...state, botsSearch: action.value }
```

`tab.switch` 分支不改（机器人绑定页没有弹窗，置空三个弹窗状态对它无副作用）。

### 4.9 `src/client/WorkbenchPage.tsx`

- 模块头注释：「两个页签」→「三个页签」，「并行拉员工与角色」→「并行拉员工、角色与机器人绑定」。
- 导入 `BotBindingsPage`、`fetchBotBindings`。
- `reload`：先 `dispatch({ type: 'bots.load' })`，再把 `fetchBotBindings().then(data => { dispatch({ type: 'bots.loaded', rows: data.items }) }, error => { dispatch({ type: 'bots.failed', failure: failureOf(error) }) })` 加入 `Promise.allSettled`；注释「并行拉双列表」→「并行拉三列表」。
- `openPrimary`：`if (ui.tab === 'employees') … else if (ui.tab === 'roles') …`（`bots` 不进分支）。
- `primaryAction` 改为 `ui.tab === 'bots' ? undefined : (<Button …>)`。
- 面板渲染改三支：`ui.tab === 'employees' ? <EmployeesPage …/> : ui.tab === 'roles' ? <RolesPage …/> : <BotBindingsPage t={t} ui={ui} dispatch={dispatch} onReload={reloadPage} />`。

### 4.10 `src/client/BotBindingsPage.tsx`（新文件）

```tsx
/**
 * 机器人绑定页：只读列表、搜索与计数。没有新增 / 编辑 / 删除 / 解绑入口——
 * 登记与解绑由 IM 机器人插件在客户端成功后调用服务端完成，本页只呈现汇总表。
 * @module
 */
import type { ReactNode } from 'react'
import { Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, DataState, FilterBar } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { botPlatformLabel, isBotPlatform } from './format.ts'
import type { Translate } from './locales.ts'
import type { BotBindingRow } from './schema.ts'
import type { WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'

export interface BotBindingsPageProps {
  t: Translate
  ui: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** 列表加载失败后的重试回调（页面组件保留三列表同一次加载编排）。 */
  onReload: () => void
}

/** 可空文本单元格：null → quiet 占位；有值 → 等宽次要文本；`title` 为全文时单行省略，全文只在 title。 */
function MonoCell(props: { value: string | null; title?: boolean }): ReactNode {
  const { value, title } = props
  if (value === null) return <span className={css.quiet}>—</span>
  const className = title ? `${css.monoSecondary} ${css.ellipsisCell}` : css.monoSecondary
  return <span className={className} {...(title ? { title: value } : {})}>{value}</span>
}

/** 机器人绑定表格行。 */
function BotBindingTableRow(props: { row: BotBindingRow; t: Translate }): ReactNode {
  const { row, t } = props
  const platform = row.platform
  return (
    <tr>
      <td className={css.nowrapCell}>
        {platform !== null && isBotPlatform(platform)
          ? <Tag tone='neutral'>{botPlatformLabel(t, platform)}</Tag>
          : <MonoCell value={platform} />}
      </td>
      <td>
        <div>
          <span className={css.employeeName}>{row.botLabel ?? '—'}</span>
          <MonoCell value={row.installId} title />
        </div>
      </td>
      <td><MonoCell value={row.appId} /></td>
      <td><MonoCell value={row.endpoint} title /></td>
      <td className={css.nowrapCell}>{row.boundAt ?? '—'}</td>
      <td className={css.nowrapCell}>{row.lastReportedAt ?? '—'}</td>
      <td className={css.nowrapCell}>
        <Tag tone={row.enabled ? 'neutral' : 'outline'}>{row.enabled ? t('bot.enabled') : t('bot.disabled')}</Tag>
      </td>
    </tr>
  )
}

/** 大小写不敏感的 client 侧搜索：名称 / App ID / 安装 ID / 平台原码。 */
function matchesSearch(row: BotBindingRow, search: string): boolean {
  if (search === '') return true
  const needle = search.toLowerCase()
  return [row.botLabel, row.appId, row.installId, row.platform].some(value => value !== null && value.toLowerCase().includes(needle))
}

/**
 * Render the bot bindings tab body.
 * @param props.t - page translate function.
 * @param props.ui - the whole page reducer state.
 * @param props.dispatch - page reducer dispatch.
 * @param props.onReload - retry the page lists after a bindings load failure.
 * @returns the bot bindings page element.
 */
export function BotBindingsPage(props: BotBindingsPageProps): ReactNode {
  const { t, ui, dispatch, onReload } = props
  const filtered = ui.bots.filter(row => matchesSearch(row, ui.botsSearch))
  return (
    <div className={css.page}>
      <DataCard title={t('bots.title')} description={t('bots.desc')} state={ui.botsState === 'idle' ? 'loading' : ui.botsState} onRetry={onReload}>
        <FilterBar
          search={{
            value: ui.botsSearch,
            placeholder: t('bots.search'),
            onChange: value => { dispatch({ type: 'bots.search', value }) },
          }}
        >
          <span className={css.countText}>{t('bots.count', { count: filtered.length })}</span>
        </FilterBar>
        <div className={css.tableWrap}>
          <table className={css.dataTable}>
            <thead>
              <tr>
                <th scope='col'>{t('col.platform')}</th>
                <th scope='col'>{t('col.botLabel')}</th>
                <th scope='col'>{t('col.appId')}</th>
                <th scope='col'>{t('col.endpoint')}</th>
                <th scope='col'>{t('col.boundAt')}</th>
                <th scope='col'>{t('col.lastReportedAt')}</th>
                <th scope='col'>{t('col.enabled')}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((row, index) => (
                <BotBindingTableRow key={`${row.installId ?? index}:${row.platform ?? ''}:${row.appId ?? ''}`} row={row} t={t} />
              ))}
            </tbody>
          </table>
        </div>
        {ui.botsState === 'ready' && filtered.length === 0 && <DataState state='empty' emptyLabel={t('bots.empty')} />}
      </DataCard>
    </div>
  )
}
```

表格行 `key` 用自然键三元组（服务端唯一键），不依赖 `binding_id`。`workbench.module.css` 追加一个类：`.ellipsisCell { display: block; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`（放在 `.accountMono` 之后，注释说明长标识单行省略、全文只在 title）；`employeeName` 复用既有类。

### 4.11 `src/client/locales.ts`

按 §3.3 逐键落 `zh` 与 `en`：`panel.subtitle` 改值；`tab.bots` 紧跟 `tab.roles`；`bots.*` 放在 `roles.empty` 之后；`col.platform` 放在 `col.llmKey` 之后、`col.actions` 之前；`col.botLabel` / `col.appId` / `col.installId` / `col.endpoint` / `col.boundAt` / `col.lastReportedAt` / `col.enabled` 放在 `col.employeeCount` 之后；`bot.enabled` / `bot.disabled` / `bot.platform.lark` / `bot.platform.wecom` / `bot.platform.weixin` 放在 `role.noWorkbench` 之后。模块头注释「两页」→「三页」。

## 5. tools 精确改动（B1）

### 5.1 服务层 `src/tools_dofe/services/im/bindings.py`（追加在 `delete_binding` 之后）

```python
def list_bindings(db: Session) -> list[ImBotBinding]:
    """全部登记行按首绑时间倒序、平台与 App ID 升序返回；空表返回空列表，不提交事务。"""
    return list(
        db.execute(
            select(ImBotBinding).order_by(
                ImBotBinding.bound_at.desc(),
                ImBotBinding.platform.asc(),
                ImBotBinding.app_id.asc(),
            )
        )
        .scalars()
        .all()
    )
```

模块 docstring 首行「upsert / delete / 投影」→「upsert / delete / list / 投影」。

### 5.2 工具 `src/tools_dofe/mcp/domains/yootun/workbench/server.py`（追加在 `workbench_im_bot_unbind` 之后）

```python
def workbench_im_bot_bindings_list() -> dict[str, object]:
    """机器人绑定登记列表（读；系统管理侧只读）。需调用方角色含系统管理。

    返回全部登记行，按首绑时间倒序、再按平台与 App ID 升序；不接受筛选与
    分页参数（任何参数都是未声明字段，入口守卫在进入工具前拒绝）。只读，
    不触发外部调用，不读取或返回任何密钥。
    """

    def _op(db: Session) -> dict[str, object]:
        hr_access.require_sysmgmt(db)
        return {"items": [project_binding(row) for row in list_bindings(db)]}

    return with_db(
        _op,
        domain=YOOTUN_WORKBENCH_DOMAIN,
        tool="workbench_im_bot_bindings_list",
    )
```

import 区把 `list_bindings` 并入既有 `from tools_dofe.services.im.bindings import …`；工具分派字典在 `"workbench_im_bot_unbind"` 之后追加 `"workbench_im_bot_bindings_list": workbench_im_bot_bindings_list`。不新增 Input 模型（与 `workbench_hr_role_list` 同款零入参）。

### 5.3 registry / 策略 / taxonomy

| 文件 | 改动 |
|---|---|
| `src/tools_dofe/mcp/domains/yootun/registry.py` | `YOOTUN_MCP_TOOL_CATALOG["yootun-workbench"]` 在 `workbench_im_bot_bind` 与 `workbench_im_bot_unbind` 之间插入 `"workbench_im_bot_bindings_list"`（保持字典序），注释「138→140」→「138→140，1208 单追加只读列表 1 个」；`YOOTUN_TOOL_MANIFEST` 追加 `_read('workbench_im_bot_bindings_list')`；`WORKBENCH_TOOLS` 在 `workbench_im_bot_unbind` 之后追加 `"workbench_im_bot_bindings_list": ""`（源列空串，自动进入 `WORKBENCH_SOURCELESS_TOOLS`）；模块 docstring 与 `YOOTUN_CATALOG_TOOLS` / `WORKBENCH_TOOLS` 注释中的 148 → 149、194 → 195；`assert len(WORKBENCH_TOOLS) == 148` → 149 |
| `src/tools_dofe/mcp/domains/yootun/policies.py` | `_GROUPS` 在 IM 写组之前插入 `(_YOOTUN_DATABASE, ("workbench_im_bot_bindings_list",))`，注释「IM 机器人绑定列表（1208 实施单）：只查库、同步、无审计副作用」；模块 docstring 194 → 195 |
| `src/tools_dofe/mcp/domains/yootun/service_taxonomy.json` | service `yootun.im-bot-binding` 的 `tools` 在 `workbench_im_bot_bind` 之后插入 `"workbench_im_bot_bindings_list"`；`id` 与 `name` 不改 |
| `src/tools_dofe/mcp/domains/yootun/service_catalog.py` | 第 3 行注释 194 → 195 |
| `scripts/export_service_catalog_snapshot.py` | docstring 中 194 → 195；重新生成 `docs/superpowers/catalogs/yootun-service-catalog-snapshot.json`（命令：`PYTHONPATH=src .venv/bin/python scripts/export_service_catalog_snapshot.py --scope yootun`，再 `--check`） |

### 5.4 计数锁与契约测试（全部改为新值；用 `grep -rn "148\|194\|== 27" tests/ src/ docs/1116/yootun-mcp.md` 逐个核对，只改与本工具相关的计数）

| 文件 | 改动 |
|---|---|
| `tests/yootun/test_contract.py` | 模块 docstring 194 → 195；`== 194` 三处 → 195；`test_workbench_face_has_exactly_148_tools` 改名 149 并改断言；`298 + 194 + 5` → `298 + 195 + 5` |
| `tests/yootun/test_schema_parity.py` | `test_parity_matrix_covers_all_194_tools_exactly_once` 改名 195；注释「无源能力 30 … IM 绑定 Workbench 2」→「31 … IM 绑定 Workbench 3」；`len(WORKBENCH_SOURCELESS_TOOLS) == 27` → 28，注释「IM 绑定 2」→「3」、`= 27` → `= 28` |
| `tests/yootun/test_catalog_face.py` | 194 三处 → 195；148 → 149 |
| `tests/yootun/test_provider_isolation.py` | 194 → 195 |
| `tests/yootun/test_media_generation_workbench.py` | 148 → 149 |
| `tests/yootun/test_workbench_wx_tos.py` | 148 → 149 |
| `tests/yootun/test_workbench_im_bot_binding.py` | `assert len(tools) == 148` → 149；`test_tools_list_contains_workbench_im_tools` 的集合断言加入新工具名，并断言其 `inputSchema.properties` 为空对象且有 description；`test_registry_policy_taxonomy_snapshot_are_complete` 的 `names` 扩为三工具，对新工具断言 `effect == "read"`、`requires_confirm is False`、`requires_idempotency_key is False` |
| `tests/mcp/test_douyin_publish_schedule_tools.py` | docstring 与断言 148 → 149、194 → 195 |
| `tests/mcp/test_service_catalog_snapshot.py` | docstring 与断言 194 → 195 |
| `tests/mcp/test_yootun_sdk_probe.py` | 194 两处 → 195 |
| `tests/mcp/test_media_generation_walkthrough.py` | 运行后按失败处同步 |
| `docs/1116/yootun-mcp.md` | §4 开头计数链「Workbench 148」→「149」并补「2026-12-08 起补入 IM 机器人绑定列表 1 工具（Workbench 148 → 149，1208 实施单）」；§4.9 标题「2 个」→「3 个」，首段「不做读工具」改为「只做登记、解绑与系统管理侧的只读列表，不做对账、重试或归属裁决」，表格追加 `workbench_im_bot_bindings_list` 行（读 / — / 无入参，`boundAt` 倒序），并补一段出参与权限说明（§2.2 口径）；§5.4 / §8 清单中的 148 / 194 同步 |

### 5.5 新增用例（`tests/yootun/test_workbench_im_bot_binding.py`）

| 用例 | 预期 |
|---|---|
| `test_bindings_list_returns_rows_sorted_and_projected` | 构造管理员身份（角色 `workbenches` 含 `sysmgmt`，员工 `llm_key` 与身份 Key 一致；身份注入方式对照 `tests/yootun/test_workbench_hr_admin.py` 的 `hr_admin_identity` fixture，本文件内自带同款 fixture 或在用例内 `monkeypatch.setattr(hr_access, "current_gateway_identity", …)`）；直接写 3 行不同 `bound_at`（含同一时刻两行按 `platform, app_id` 升序）；调用返回 `items` 顺序正确、每行键集等于 `project_binding` 的 8 键、`endpoint` 为 `None` 时原样 `None`；`_assert_audit(yootun_audit, "workbench_im_bot_bindings_list")` |
| `test_bindings_list_empty_table` | 空表返回 `{"items": []}` |
| `test_bindings_list_rejects_unknown_arguments_without_reading` | 带任意参数调用 → JSON-RPC 错误（对照 `test_secret_field_is_rejected_without_writing` 的断言方式），不返回行 |
| `tests/yootun/test_workbench_hr_admin_access.py` | `PROTECTED_TOOL_CASES` 追加 `("workbench_im_bot_bindings_list", {})`，使既有 `no_sysmgmt` / `no_identity` / `key_not_found` 三场景与 bootstrap 放行场景自动覆盖新工具 |

## 6. 影响面（三仓逐文件；"不改"也列出）

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `src/tools_dofe/services/im/bindings.py` | 追加 `list_bindings` | 是 | §5.1 |
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/workbench/server.py` | 追加工具与分派 | 是 | §5.2 |
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/{registry.py,policies.py,service_taxonomy.json,service_catalog.py}` | 注册与计数 | 是 | §5.3 |
| tools.dofe.ai | `scripts/export_service_catalog_snapshot.py`、`docs/superpowers/catalogs/yootun-service-catalog-snapshot.json` | 重生成 | 是 | §5.3 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md` | §4 / §4.9 / §5.4 / §8 | 是 | §5.4 |
| tools.dofe.ai | `tests/yootun/*`、`tests/mcp/*` 计数锁与新增用例 | 是 | §5.4 / §5.5 |
| tools.dofe.ai | `alembic/versions/*` | 不改 | — | 无表结构变更 |
| tools.dofe.ai | `src/tools_dofe/services/im/bindings.py` 的 `upsert_binding` / `delete_binding` / `project_binding` | 不改 | — | 不变量 1、4 |
| tools.dofe.ai | `pyproject.toml` / `uv.lock` / 依赖 | 不改 | — | 无新依赖 |
| tools.dofe.ai | `docs/superpowers/catalogs/service-catalog-snapshot.json`（legacy） | 不改 | — | legacy 锁定 |
| docker-helm.dofe.ai | `runtime/mcp-gateway/*`、`nginx/`、`docker-compose.yml` | 不改 | — | 无新 route / 队列 / env；Workbench 公共入口不变 |
| yootun-agent | `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` | `sysmgmt-workbench` 扩 `im` | 是 | §4.1 |
| yootun-agent | `yootun/plugins/dsh-workbench-mcp/tests/workbench-mcp.test.ts` | 第 98 行断言 `['hr', 'im']`；`sysmgmt-workbench caller 放行 hr 域工具` 用例追加 `isAllowedFor('sysmgmt-workbench', 'workbench_im_bot_bindings_list') === true`，并断言 `hr-workbench` / `workbench-access` / `im-bots` 对 `im` 域与 `hr` 域的既有边界不变 | 是 | §4.1 |
| yootun-agent | `yootun/plugins/dsh-sysmgmt-workbench/src/{workbench.ts,handlers.ts,route.ts,index.ts}` | Host 调用缝与 action | 是 | §4.2–§4.4 |
| yootun-agent | `yootun/plugins/dsh-sysmgmt-workbench/src/client/{schema.ts,flows.ts,format.ts,workbench-ui.ts,WorkbenchPage.tsx,BotBindingsPage.tsx,locales.ts,api.ts,kit-styles.ts}` 与包 `package.json` 描述 | 页签与注释同步 | 是 | §4.5–§4.11 |
| yootun-agent | `yootun/plugins/dsh-sysmgmt-workbench/tests/*` | 测试 | 是 | §6.1 |
| yootun-agent | `yootun/plugins/dsh-sysmgmt-workbench/src/client/workbench.module.css` | 追加 `.ellipsisCell`（长标识单行省略） | 是 | §3.2 接入点 / 安装 ID；e2e 返修 |
| yootun-agent | `yootun/plugins/dsh-sysmgmt-workbench/src/client/{EmployeesPage,RolesPage,EmployeeDialog,RoleDialog,DeleteRoleDialog}.tsx` | 不改 | — | 不变量 5 |
| yootun-agent | `yootun/plugins/dsh-sysmgmt-workbench/src/errors.ts` | 不改 | — | 无新稳定码 |
| yootun-agent | `yootun/plugins/dsh-workbench-access/*`、`yootun/plugins/dsh-im-bots/*` | 不改 | — | 范围外 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/*` | 不改 | — | 插件已注册 |
| yootun-agent | 官方目录 `packages/` `apps/` `scripts/` | 不改 | — | 分区红线 |

### 6.1 yootun-agent 测试清单（文件 → 用例 → 预期）

| 文件 | 用例 | 预期 |
|---|---|---|
| `tests/host.test.ts` | 「9 个 action 全部放行」 | `binding.list` 以 `{}` 通过校验 |
| 同上 | 「未知 action、未知字段、缺必填均被路由校验拒绝」 | `binding.list` 带 `platform` 字段 → `SYSMGMT_ROUTE_INVALID_REQUEST`，不调工具 |
| 同上 | `ACTION_TOOL_MAP` 对账 | 键集相等；8 个 `hr` + 1 个 `im`；工具唯一；列表含 `workbench_im_bot_bindings_list`；每个 binding 的 `domain` 与其工具前缀 `workbench_<domain>_` 一致 |
| 同上 | 新增「binding.list 透传空入参且不补 confirm」 | fake face 收到 `(name='workbench_im_bot_bindings_list', args={})`；`structuredContent` 原样进 `data` |
| 同上 | 新增「createWorkbenchCaller 跨域工具拒绝」 | `callTool('workbench_hr_role_list', 'im', {})` 与 `callTool('workbench_im_bot_bind', 'hr', {})` 抛 `SYSMGMT_TOOL_UNAVAILABLE`，face 未被调用 |
| `tests/client/workbench-page.test.tsx` | 「renders both frozen tabs…」改名三页签 | `navTabs()` 文案为三项；点第三项后出现 `bots.title` 标题、`aria-labelledby` 为 `sysmgmt-tab-bots`、页面不存在「Add employee」/「New role」按钮 |
| 同上 | 新增「binding.list 失败时机器人绑定页就地重试」 | `binding.list` 抛 `HostActionError` → 点第三页签见 Retry；再点 Retry 成功后出现行；员工页与角色页不受影响 |
| `tests/client/bot-bindings-page.test.tsx`（新） | 渲染 `botBindingRows` | 7 列表头；每行平台标签文案（Lark / WeCom / Weixin）、名称、机器人单元格内安装 ID `title`、App ID、接入点为空显示 `—`、状态标签 |
| 同上 | 未知平台 | `platform: 'matrix'` → 等宽原码 `matrix`，无 Tag |
| 同上 | 搜索 | 输入 App ID 片段只剩一行；计数文案随之变化；大小写不敏感 |
| 同上 | 空态与失败态 | `ready` 且 0 行显示 `bots.empty`；`error` 显示 Retry |
| `tests/client/flows.test.ts` | `fetchBotBindings` | 调 `binding.list` 且入参 `{}`；非对象元素丢弃；`enabled` 缺省 `false`；文本缺失 `null` |
| `tests/client/format.test.ts` | `botPlatformLabel` / `isBotPlatform` | 三平台命中；未知 id `isBotPlatform` 为 `false` |
| `tests/client/locales.test.ts` | 既有 zh/en 对账自动覆盖新键 | 追加断言 `bot.platform.*` 三键按 `lark / wecom / weixin` 顺序存在 |
| `tests/client/support.ts` | 追加 `botBindingRows` 夹具 | 3 行：`lark`（`endpoint: null`）、`weixin`（`endpoint` 有值）、`wecom`（`enabled: false`）；字段形态对照 §1.1 第 3 条，值用合成值（不复制现网 id） |

## 7. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-08 | `main` | 建单 |
| tools 合入 `yootun` | 2026-12-08 | `feat/im-bot-binding-list` | 已合入 `yootun` 并推送；本地开发分支已删除 |
| docker-helm 部署测试环境 | | — | 无部署改动；随 tools 常规发布 |
| yootun-agent 合入 `main` | 2026-12-08 | `feat/im-bot-binding-list`（页签）+ `fix/workbench-access-retry`（附录 A） | 已合入 `main` 并推送；本地开发分支已删除 |
| 发版 | | — | 客户端需重新打包 |

## 8. 验收

### 8.1 开发侧自动验收（命令 + 预期）

tools（在 `tools.dofe.ai` 根目录，`.venv`）：

- `grep -rn "workbench_im_bot_bindings_list" src/ tests/ docs/1116/yootun-mcp.md docs/superpowers/catalogs/yootun-service-catalog-snapshot.json` → 注册、分派、策略、taxonomy、快照、文档、测试全部命中。
- `PYTHONPATH=src .venv/bin/python scripts/export_service_catalog_snapshot.py --scope yootun --check` → 通过。
- `.venv/bin/python -m pytest tests/yootun tests/mcp tests/hr_comp_time -q` → 全绿（含计数锁、新用例、`PROTECTED_TOOL_CASES` 新增项）。
- `.venv/bin/python -m pytest tests/hr_comp_time/test_migration_0100_hr_admin.py -q` → 通过（确认未动迁移）。

yootun-agent（在仓库根目录）：

- `pnpm --filter @yootun/dsh-workbench-mcp test && pnpm --filter @yootun/dsh-workbench-mcp build` → 通过。
- `pnpm --filter @yootun/dsh-sysmgmt-workbench test && pnpm --filter @yootun/dsh-sysmgmt-workbench build` → 通过（host `node --test` + vitest + `verify-bundle-stylesheets`）。
- `node yootun/scripts/typecheck-tests.mjs` → 通过。
- `pnpm run lint` 对两包改动文件无新告警。
- `pnpm run test:docs` → 通过。

### 8.2 本机 e2e（主智能体执行；脚本在 `.ui-review/sysmgmt-phase2-e2e/scripts/`，仓库外）

1. `tmpdb.py create` → `restart-tools.sh`（18001）→ 启动 `gateway-proxy.mjs 18002 18001 <tools/.env>` → `start-web.sh`（端口 18100，profile `sysmgmt`）。
2. `MODELS_API_KEY=<激活 Key> python seed.py admin`：员工 `E2E001` 持 5 工作台角色，Key = 激活 Key。
3. 经代理用 MCP `workbench_im_bot_bind` 写 3 行：`lark`（`endpoint` 空）、`weixin`（`endpoint` 有值）、`wecom`（先 `enabled: true`，再 upsert 为 `enabled: false`）。
4. 无头 Chrome 打开 Web → 激活 → 进入「系统管理」→ 点「机器人绑定」页签：截图明 / 暗主题、三档宽度（1440 / 1024 / 640）；断言三个页签、无主操作按钮、7 列表头、3 行顺序与内容（平台 Tag、名称 + 安装 ID 次行 title、App ID、接入点 `—` / 全文 title、两个时间、状态 Tag）、状态列右缘不超过表格容器右缘（1440 无横向滚动）。
5. 搜索框输入 `@IM.BOT`（大小写不敏感）：只剩微信 1 行且计数 `1 bindings`；输入无匹配串显示空态；清空恢复 3 行。
6. MCP 守卫：带 `platform` 参数调用读工具 → JSON-RPC `-32602`「Unknown arguments」且不返回行；`seed.py douyin-xhs`（角色不含 `sysmgmt`）→ 读工具返回 `SYSMGMT_FORBIDDEN`（`retryable=false`）；`seed.py restore-admin` 后恢复 3 行。
7. 回到员工页签：侧栏 5 个工作台可见、「Add employee」按钮存在（既有页签未受影响）。
8. 控制台无错误；证据 JSON 不含 Key。

### 8.3 真机验收（用户执行）

1. 用持「系统管理员」角色的 Key 激活新客户端 → 侧栏出现「系统管理」→ 页签行有「员工信息 / 角色管理 / 机器人绑定」三项。
2. 进入「机器人绑定」：看到现网 2 行（飞书 1 行、微信 1 行），微信行接入点显示平台 URL，飞书行接入点为 `—`，状态均为「已启用」，微信行（后绑定）排在飞书行（先绑定）之前（首绑时间倒序）。
3. 头部无「新增」类按钮；搜索微信行的机器人名称只剩 1 行；清空恢复 2 行。
4. 切回「员工信息」「角色管理」：行为与之前一致（新增 / 编辑 / 删除、Key 小眼睛）。
5. 用不含系统管理角色的 Key 激活：侧栏无「系统管理」（既有行为）。

### 8.4 完成定义

- §8.1 全部命令通过；§8.2 截图与证据归档到 `.ui-review/sysmgmt-phase2-e2e/screenshots/`（仓库外）。
- 两条特性分支各一次本地提交（中文 Conventional Commits：tools `feat(im): 新增机器人绑定只读列表工具`；yootun-agent `feat(yootun): 系统管理新增机器人绑定页签`）。
- 本文 §7 回填；验收记录写入 §8.5。

### 8.5 验收记录（每阶段验收后回填）

2026-12-08，主智能体按 §8.1 / §8.2 复跑；B1、B2 由子智能体开发，主智能体验收并返修。

**tools（`feat/im-bot-binding-list`，1 次本地提交）**

- `pytest tests/yootun tests/mcp tests/hr_comp_time -q` → 1328 passed、0 failed；`test_migration_0100_hr_admin.py` → 7 passed（迁移未动）。
- `export_service_catalog_snapshot.py --scope yootun --check` → `snapshot ok`（categories=1、services=7、tools=195）。
- 真实 `tools/list` 条目：`workbench_im_bot_bindings_list`，`inputSchema.properties = {}`，描述为工具 docstring；真实调用出参 `{items}`，行精确 8 键，顺序 `boundAt` 倒序。
- 验收返修：`registry.py` 的 `WORKBENCH_TOOLS` 计数注释改为按时间顺序「1207 IM 绑定 138→140、HR 域管理 140→148、1208 只读列表 148→149」。子智能体额外同步的 `services/im/__init__.py` re-export 与 `catalog/server.py` 文案属于同一工具的注册同步，接受。

**yootun-agent（`feat/im-bot-binding-list`，2 次本地提交；`fix/workbench-access-retry` 见附录 A）**

- `pnpm --filter @yootun/dsh-workbench-mcp test` → 40 pass；`build` 通过。
- `pnpm --filter @yootun/dsh-sysmgmt-workbench test` → host 14 pass、vitest 72 pass（10 文件）；`build` 通过（`verify-bundle-stylesheets` 与 `verify-plugin-runtime-bundle` 均通过）。
- `node yootun/scripts/typecheck-tests.mjs` → 237 个文件、0 条类型错误。
- 验收返修：包 `package.json` 描述、`client/api.ts` 与 `client/kit-styles.ts` 注释由「8 项 action / 两页」改为「9 项 / 三页」；`host.test.ts` 一条用例名去掉未在该用例内断言的「未知字段拒绝」（该断言在另一条用例内）。
- 验收返修（e2e 发现）：首版 8 列在 1440 宽下把「状态」列挤出视口；改为安装 ID 收进「机器人」单元格次行、接入点单行省略（新增 `.ellipsisCell`），7 列在默认宽度全部可见；对应单测同步为 7 列，72 pass。

**本机 e2e（真实链路：隔离 `DSH_HOME` 的 Web ← 同源路由 ← Workbench MCP ← 网关身份代理 ← tools 临时库 `alembic head 0101`；脚本与证据在 `.ui-review/sysmgmt-phase2-e2e/`，仓库外）**

- `bots-flow.mjs` 6 步全部通过，控制台 0 错误、页面 0 错误：
  - 登记：`workbench_im_bot_bind` 4 次调用 0 失败；读工具返回 3 行，顺序 `wecom(off) → weixin(on) → lark(on)`（`boundAt` 12:00 / 11:00 / 10:00），每行 8 键，飞书行 `endpoint = null`。
  - 页签：`["Employees", "Roles", "Bot bindings"]`；页头按钮为空（无主操作）；`aria-labelledby = sysmgmt-tab-bots`；表头 7 列；3 行内容与 Tag tone 正确；状态列右缘在容器内。
  - 搜索：`@IM.BOT` 只剩微信 1 行、计数 `1 bindings`；无匹配显示「No bot bindings yet」；清空恢复 3 行。
  - 守卫：带参数 → `-32602`「Unknown arguments for tool workbench_im_bot_bindings_list: ['platform']」，无行泄露；角色切到 `douyin + xhs` → `SYSMGMT_FORBIDDEN`、`retryable=false`；恢复 `e2e_admin` 后返回 3 行。
  - 既有页签：侧栏 5 个工作台可见，员工页签「Add employee」存在。
- 截图：`ui/02-bots-tab-light-1440.png`、`-dark-1440.png`、`-light-1024.png`、`-light-640.png`、`ui/03-bots-search-filtered.png`、`-empty.png`。
- e2e 工具返修（不涉及产品）：`seed.py` 的写工具信封仍按旧的顶层 `item` 读取，改为嵌套 `role` / `employee` 并支持幂等重跑；首轮 `installId` 夹具少 1 位被服务端 `VALIDATION_ERROR` 正确拒绝，修正夹具并把断言加严后重跑。
- 清理：Web / 代理 / tools 进程停止、端口释放；临时库 `DROP DATABASE … WITH (FORCE)`；含凭据的 `dsh-home` 删除；共享开发库仍为 `0098`、无 `im_bot_binding` 表；两仓工作区零改动。

**合入与推送（2026-12-08）**：tools `feat/im-bot-binding-list` 合入 `yootun`；yootun-agent `feat/im-bot-binding-list` 与 `fix/workbench-access-retry` 合入 `main`；三条分支均已推送，本地开发分支已删除。

**未完成项**：CI 部署、真机验收（§8.3）与发版（客户端需重新打包）。

## 附录 A：同期独立修复——可见性解析失败自动重试（`fix/workbench-access-retry`）

### A.1 问题与根因

旧客户端升级后，启动期一次解析失败（tools 慢或不可达）会让 `@yootun/dsh-workbench-access` 的 client 状态停在 `unavailable` 且没有快照，fail-open 下所有工作台保持可见，只有重开客户端才再次解析。根因：`refresh()` 失败后不再发起解析；且 Host 路由把传输失败投影成 HTTP 200 的 `mode: unavailable` 载荷，client 的 `fetchResolution` 不抛错，所以「只对抛错重试」会漏掉主路径。

### A.2 行为（`yootun/plugins/dsh-workbench-access/src/client/service.ts`、`src/client/index.ts`）

- 解析结果为 `unavailable`（同源路由抛出，或 Host 投影的 200 载荷）即视为本次失败，按 `RETRY_DELAYS_MS = [1s, 3s, 10s]` 自动重试，最多 3 次；`unrestricted` / `restricted` 是确定答案，不重试。
- 成功或显式 `refresh()` 重置重试预算；新的 `refresh()` 取消挂起的重试；每次 refresh 递增 generation，await 返回后过期的结果丢弃，只有最新一次结果落到状态。
- 新增 `dispose()`（`DisposableWorkbenchAccess`，只由 provider 使用；工作台消费者依赖的 `WorkbenchAccessService` 不变）：释放定时器、丢弃在途结果、清空订阅，之后 `refresh()` 不再发起解析。client 半在 effect dispose 时调用。
- 不改 Host 路由、tools 与其他工作台插件。

### A.3 测试

- `node --test tests/service.test.ts`：新增 6 条——退避序列（999ms 不重试、1s / 3s / 10s 各一次、成功即停）、预算耗尽后停止与显式 refresh 重置、`unavailable` 载荷同样重试且 `unrestricted` 不重试、新 refresh 取消挂起重试与 dispose 后不再重试、并发只取最新结果、dispose 丢弃在途结果；合计 19 pass（host 8 + client 11）。
- 包 `build` 通过；`typecheck-tests.mjs` 通过。

### A.4 本机 e2e（`retry-flow.mjs`，与 §8.5 同一拓扑）

- 前置：员工 `E2E001` 换到 `e2e_douyin_xhs`（不含系统管理）；tools 停止、代理仍在（502）；页面只 `goto` 一次。
- 时间线（相对页面打开）：566ms 首次解析 → 200（`unavailable`）→ fail-open 5 个工作台全部可见；重试请求在 1707ms、4743ms、14777ms；tools 在第 10.2 秒就绪；第 14777ms 的重试成功，侧栏在第 15.2 秒收敛为「抖音 + 小红书」，「系统管理 / HR / 视频号」消失，未重开客户端；控制台 0 错误。
- 截图：`ui/1208-retry-before.png`（全可见）与 `ui/1208-retry-after.png`（收敛后）。

### A.5 遗留风险

- 3 次重试（约 14 秒）内 tools 仍未恢复时，客户端保持 `unavailable`（fail-open 全部可见），直到显式 `refresh()`（系统管理页保存）或重开客户端；如需更长窗口可加焦点触发的 refresh，本次不做。
