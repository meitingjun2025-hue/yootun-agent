# sysmgmt-workbench-员工信息与角色管理 实施单

状态：已确认（2026-12-07），实施中 ｜ 创建：2026-12-07 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ UI demo：[浅色四场景](assets/sysmgmt-workbench/ui-demo-light.png)、[深色员工信息与编辑弹窗](assets/sysmgmt-workbench/ui-demo-dark.png) ｜ tools 分支：`feat/hr-admin`（基于 `yootun`，已建）｜ yootun-agent 分支：`feat/sysmgmt-workbench`（基于 `main`，W5 前建）

本单在 yootun-agent 新增「系统管理」工作台（员工信息 / 角色管理两个 tab），tools 侧扩展 `hr_employee`（角色、LLM Key）并新建 `hr_role`，并给出按角色控制工作台可见性的完整链路。tools 侧的「通过 Key 解析员工」实现（Phase 2）由维护者在本单交付后另行完成；本单把契约、调用链与客户端门禁一次铺好，Phase 2 只填一个服务端函数，yootun-agent 零改动。

本文是实施智能体（Codex 子智能体）的唯一技术依据：按 §0.2 的工单顺序逐单实施，每单有文件清单、完整代码骨架、完成定义与验证命令。**本文未覆盖的事实以源码为准**：Host 路由范式读 `yootun/plugins/dsh-hr-workbench/src/{route,handlers,errors,index}.ts`，client 范式读其 `src/client/*`，kit 组件 props 读 `yootun/packages/dsh-client-ui-kit/src/*.tsx`，官方原子控件读 `packages/client/ui-primitives/src/client/*.tsx`，tools 范式读 `src/tools_dofe/services/hr/comp_time/*` 与 `mcp/domains/yootun/workbench/{schemas,service,server}.py`。实施中发现本文与源码不符，以源码为准并在交付报告「与实施单的偏差」一节列出，不自行发明约定。

## 0. 阅读指引与实施顺序

### 0.1 读者 → 必读

| 读者 | 必读 |
|---|---|
| tools 实施者（W1–W4） | §1、§4、§5、§6、§7、§11、§12.1 |
| yootun-agent 基础设施实施者（W5） | §1、§2、§8、§10、§11、§12.1 |
| yootun-agent 工作台实施者（W6–W8） | §1、§2、§3、§9、§10、§11、§12 |
| 验收人 | §12 全部、§13、§14 |
| Phase 2 实施者（Key 解析） | §2.1.1、§5.4、§13 |

### 0.2 工单顺序（每单独立可交付、可验证；按序推进，前一事先定义完成）

| 工单 | 仓 / 分支 | 产出 | 完成定义 | 验证命令 |
|---|---|---|---|---|
| W0 | yootun-agent `main` | 本文、索引行、demo PNG | 文档门禁通过；相对链接可解析 | `pnpm run test:docs` |
| W1 | tools `feat/hr-admin` | 迁移 `20261207_0100_hr_admin.py`、`HrRole`、`HrEmployee` 两列 | alembic 往返；迁移测试通过 | `uv run pytest tests/hr_comp_time/test_migration_0100_hr_admin.py -q` |
| W2 | tools | `services/hr/admin/{__init__,employees,roles,access}.py`、`ledger.py` 的 `employee_list` 增键 | 服务层测试通过 | `uv run pytest tests/hr_comp_time/test_hr_admin_employees.py tests/hr_comp_time/test_hr_admin_roles.py -q` |
| W3 | tools | `workbench/{schemas,service,server}.py` 8 个工具 | 工具测试通过；本地 `tools/list` 可见且在 workbench 面 | `uv run pytest tests/yootun/test_workbench_hr_admin.py -q` |
| W4 | tools | `registry.py`、`policies.py`、`service_taxonomy.json`、`docs/1116/yootun-mcp.md` §4.10、计数锁 | contract / parity / snapshot 测试通过 | `uv run pytest tests/yootun/test_contract.py tests/yootun/test_schema_parity.py tests/mcp/test_service_catalog_snapshot.py -q` |
| W5 | yootun-agent `feat/sysmgmt-workbench` | `plugins/dsh-workbench-access/`、白名单 +2 caller、bundle +2 行 | 包 `test` + `build` 通过；bundle 契约通过 | `pnpm --filter @yootun/dsh-workbench-access test && pnpm --filter @yootun/dsh-workbench-access build && pnpm --filter @yootun/dsh-workbench-mcp test && pnpm --filter @yootun/dsh-bundle-yootun test` |
| W6 | yootun-agent | `plugins/dsh-sysmgmt-workbench/src/{errors,workbench,route,handlers,index}.ts` | `host.test.ts` 通过；包 `build` 通过 | `pnpm --filter @yootun/dsh-sysmgmt-workbench test && pnpm --filter @yootun/dsh-sysmgmt-workbench build` |
| W7 | yootun-agent | `plugins/dsh-sysmgmt-workbench/src/client/*`、`package.json` `dsh.client.inject`、bundle insert | client 测试通过；bundle 样式校验通过；§12.2 步骤 2、3 由用户真机通过 | 同上 + `node tests/client/verify-bundle-stylesheets.mjs` |
| W8 | yootun-agent | 4 个既有工作台 client 半接入 `whileAllowed` | 4 包既有测试零改动通过 + 各加 1 条快照；bundle 契约通过 | `pnpm --filter @yootun/dsh-wx-channels-workbench test && pnpm --filter @yootun/dsh-xhs-workbench test && pnpm --filter @yootun/dsh-douyin-workbench test && pnpm --filter @yootun/dsh-hr-workbench test` |
| W9 | 三仓 | 本地联调 | §12.2 真机清单由用户逐条通过 | 按 §12.2 |
| W10 | tools `feat/hr-admin` | `access.py` 真实解析 + 七个工具 `require_sysmgmt` + 两份测试 + §4.10 改写 | §12.1「Phase 2 验收」各行通过；yootun-agent 零改动 | `uv run pytest tests/hr_comp_time/test_hr_admin_access.py tests/yootun/test_workbench_hr_admin_access.py tests/yootun/test_workbench_hr_admin.py -q` |

推荐序按 [cross-repo-sync.md](../../cross-repo-sync.md) 第五节：W1–W4 合入 `yootun` 并部署测试环境后再做 W5–W8（服务端先于客户端不是硬约束：客户端先发只是新工具显示「暂不可用」，门禁回落 unrestricted，旧功能不受影响）。

### 0.3 全局不变式（每个工单都受约束，违反即返工）

1. 官方目录（`packages/` `vendor/` `apps/` `docs/` `scripts/` `.github/`）零改动；需要时先登记 `yootun/docs/inline-changes.md`。
2. 不新增任何 `yootun_hr_*` 工具；`AGENT_TOOLS` 零改动；`dsh-managed-mcp` 的三张策略表与 `FORBIDDEN_SERVER_NAMES` 零改动。
3. 跨插件 client 协作只经 cordis service；不新增 `@deepseek-ai/*` 值导入（构建期纯度门会拒绝）。
4. 注册即 effect：每个 `slots.inject` / `webServer.register` / `slots.subscribe` / `locale.register` 都经 `ctx.effect` 返回 disposer。
5. 文案 locale-owned：zh 为键集事实源、en 全量同步；组件内不写死中文。
6. `llmKey` 值不出现在日志、审计 JSON、错误信封、幂等收据、列表出参；审计只写 `llmKeyChanged: true`。
7. `dsh-hr-workbench` 插件除 §5.6 列出的审计 `entityType` 枚举扩展（3 个触点）外零改动，含其 `errors.ts` 白名单；HR 工作台只消费 `employee_list` 既有键。
8. 测试文件按被测功能命名，不用章节号 / 批次号；每个新测试文件登记进所在包 `package.json` 的 `test` 脚本。
9. 不 `git push`；阶段性提交用中文 Conventional Commits（`feat:` / `test:` / `docs:`），是否提交由维护者在审查后决定。
10. 写操作一律 `confirm=True` + 固定幂等键模板 + `execute_idempotent_mutation`；可预期拒绝进 `retriable_rejections`，不烧键。

## 1. 范围

背景：员工使用 yootun-agent 时以 LLM Key 激活并请求 ixicai.cn，同一 Key 也是 Workbench MCP 的鉴权凭证。目前所有激活用户都能看到全部工作台（视频号 / 小红书 / 抖音 / HR），没有按人控制的入口。需求：新增系统管理工作台，在页面上维护员工档案（含角色与 LLM Key）与角色（可见工作台集合）；员工登录后按「Key → 员工 → 角色 → 工作台集合」决定能看到哪些工作台。约束：yootun-agent 请求 ixicai 的方式与调用 MCP 的方式不变；系统管理的 MCP 工具不进入 Agent 面；不影响既有四个工作台的正常功能。

做：

- tools（`feat/hr-admin`）：`hr_employee` 增 `role_id`（FK）与 `llm_key`（部分唯一索引）；新建 `hr_role`（`workbenches` JSONB、种子 `admin`）；迁移 `20261207_0100`；8 个仅 Workbench 面的新工具 + `workbench_hr_employee_list` 增键；registry / policies / taxonomy / sourceless / 契约文档 / 测试同步。
- yootun-agent（`feat/sysmgmt-workbench`）：新基础设施插件 `@yootun/dsh-workbench-access`（Host 路由 + client 服务 `ctx.yootunWorkbenchAccess`）；新工作台插件 `@yootun/dsh-sysmgmt-workbench`（员工信息 / 角色管理两 tab，含新增、编辑、Key 掩码与行内显示）；`dsh-workbench-mcp` 白名单增 2 个 caller；既有 4 个工作台 client 半接入 `whileAllowed`；bundle 插入 2 行。
- docker-helm：不改（同 URL、同域、无新队列 / env / 路由）。

不做（本期）：

- LLM Key 的生成、迁移、与外部平台的同步；tools 侧 Key → 员工的解析实现（Phase 2）。
- 服务端按角色的工具级授权（Phase 2，随解析一起做）。
- 多角色、角色继承、员工删除、工作台内 tab 级权限、独立审计页（沿用 HR 审计弹窗即可查看 `employee.*` / `role.*` 记录）。
- 任何 Agent 面工具：不新增 `yootun_hr_*`；`dsh-managed-mcp` 的三张策略表与 `FORBIDDEN_SERVER_NAMES` 零改动。

### 1.1 已定决策（2026-12-07 与需求方确认）

| # | 事项 | 结论 |
|---|---|---|
| D1 | 角色的工作台集合存储 | `hr_role.workbenches` JSONB 数组（5 值封闭枚举、无按工作台反查、与既有 `counts` / `rule_hits` JSONB 同款）；只有出现按工作台挂元数据才升级为关联表 |
| D2 | `workbench_hr_access_my_workbenches` 本期形态 | 落 tools 契约桩：本期恒返回 `unrestricted`；Phase 2 只填 `services/hr/admin/access.py` 的解析函数 |
| D3 | LLM Key 展示 | 列表只返回掩码；行内「显示」按钮调 `employee_get` 取全文，再点恢复掩码；编辑弹窗打开时拉全文回填 |
| D4 | 员工新增 / 编辑 | 页面可新增、可编辑全部字段（含 Key）；不提供删除（沿用 1203 决策 3「员工行不删除」） |
| D5 | 既有 4 个工作台 | 本期接入 `whileAllowed`（fail-open，注册集合与改动前逐项相等） |
| D6 | 命名 | 工作台 id `sysmgmt`；命名总表见 §9.12 |
| D7 | Phase 2「Key 未命中」 | 严格：`restricted` + 空集，不注册任何工作台；bootstrap 见 §2.1.1 |

### 1.2 侦察事实（决定方案形态；实施前无需重读）

| # | 事实 | 出处 |
|---|---|---|
| F1 | 每个工作台是独立插件；client 半在 `apply()` 内用 `ctx.effect(() => ctx.slots.inject('main', …))` 与 `inject('sidebar.panellist', …)` 无条件注册；sidebar 从 `entriesOfSlot('sidebar.panellist')` 建列表；PANEL_ORDER wx 50 / xhs 51 / douyin 52 / hr 53 | `plugins/dsh-*-workbench/src/client/index.ts`、`packages/client/ui-sidebar/src/client/index.ts` |
| F2 | 官方条件加载范式 `configForms.whileServed(namespaces, register)`：注册寿命绑定响应式条件，条件不满足即 dispose；跨插件 client 服务用 `ctx.reflect.provide` + `declare module`；`main` 面板注销时 layout 自动把 `activePanelId` 归 null | `ui-settings/src/client/config-form.ts`、`ui-layout/src/client/index.ts`、`ui-layout/src/client/stores.ts` |
| F3 | client bundle 纯度门：跨插件值导入构建期拒绝，"Cross-plugin collaboration goes through cordis services" | `packages/client/tsdown.client.ts` |
| F4 | Workbench 连接器 `ctx.yootunWorkbench.callTool(caller, domain, name, args, signal?)`，域门 `CALLER_DOMAINS`（caller × domain），错误码 `workbench_not_activated / workbench_tool_unavailable / workbench_call_timeout / workbench_network_error / workbench_call_failed / workbench_unauthorized / workbench_server_error / …`；鉴权凭证即 `MODELS_API_KEY`；单 endpoint `https://ixicai.cn/mcp/tools/yootun/v1/workbench` | `plugins/dsh-workbench-mcp/src/{index,errors,whitelist,constants}.ts` |
| F5 | tools 网关身份 `McpGatewayIdentity` 已携带 `api_key_id / member_id / principal_id / models_api_key`（docker-helm 从 Models `auth_request` 注入，客户端自报头被 scrub）；`current_actor_id()` 只做追踪展示、不做权限判断 | `mcp/core/gateway_identity.py`、docker-helm `runtime/mcp-gateway/mcp-context.inc.template` |
| F6 | `hr_employee` 9 列（`account` 唯一）；12 个 `workbench_hr_*`；计数锁 184 / 138 / 46 与 sourceless 17；写工具 = `confirm=True` + 固定幂等键模板 + `execute_idempotent_mutation`；审计表 `entity_type` 为 `String(16)` 无 CHECK | `mcp/domains/yootun/registry.py`、`tests/yootun/test_contract.py`、`tests/yootun/test_schema_parity.py`、`alembic/versions/20261204_0097_hr_comp_time.py` |
| F7 | workbench 路由按前缀 rewrite 到单一 upstream；tools 部署闸门自动校验 tools/list schema 顶层 `type=object` | docker-helm `runtime/mcp-gateway/default.conf.template`、`route-registry.yml`、`jenkins/check-yootun-mcp-routing.sh` |
| F8 | alembic head（建单时）`20261205_0098`；`hr_employee.version` 已存在、尚无乐观锁读路径；0099 由 `im-bot-binding-aggregation` 预留且同以 0098 为父 | `alembic/versions/`、[im-bot-binding-aggregation.md](im-bot-binding-aggregation.md) |
| F9 | Agent 面连接器 `FORBIDDEN_SERVER_NAMES = {'yootun-workbench', 'yootun-catalog'}`：普通会话不注册、`tools/pre-execute` deny，有测试锁定 | `plugins/dsh-managed-mcp/src/constants.ts`、`tests/managed-mcp.test.ts` |
| F10 | Catalog 面按设计同时描述两面、可按 `domain` 过滤；bundle 默认不挂载、会话内 deny | `mcp/domains/yootun/catalog/server.py`、`cordis.patch.yml` 注释 |
| F11 | `BusinessError(message, *, error_code=…)`；`execute_idempotent_mutation(db, *, operation, idempotency_key, request, execute, replay_transform, after_commit, retriable_rejections)`；`_op_name(tool)` → `yootun_workbench.<短名>`；`_mark_replay` / `with_replay` 注入 `idempotentReplay` | `tools_dofe/exceptions.py`、`mcp/core/idempotency.py`、`workbench/server.py:616,1554`、`workbench/service.py:478` |
| F12 | 官方原子控件 props：`SegmentedTabs{items:[SegmentedTab{value,label,id,panelId}], value, onChange, label}`、`Tag{tone: outline|solid|neutral|quiet|success|info|warning|danger}`、`Button{variant: primary|ghost|outline|toolbar, size: md|sm, icon, …native}`、`Modal{open, onClose, title, tone?, description?, footer?, contentClassName?}`、`Input{icon?, …native}`、`Checkbox{checked, onChange, label, disabled?, title?}`；kit：`PluginPageShell{label, header, filter?, dock?, children}`、`PluginHeader{title, subtitle?, status?, primaryAction?, actions?}`、`KpiCard{label, value, footnote?, state?, onRetry?}`、`DataCard{title, description?, actions?, state?, onRetry?, children, footnote?}`、`FilterBar{search?, chips?, onClearAll?, children}`、`Pager{page, pageSize, total, onPage, busy?}`、`DataState{state, shape?, emptyLabel?, onRetry?, children}` | `packages/client/ui-primitives/src/client/*.tsx`、`yootun/packages/dsh-client-ui-kit/src/*.tsx` |

## 2. 判定链路与可见性模型

### 2.1 判定链路与四态

判定链路：`MODELS_API_KEY → 网关 identity.models_api_key → normalize_llm_key → hr_employee.llm_key → role_id → hr_role.workbenches`。查找字段固定为 `identity.models_api_key`，不是 `member_id` / `principal_id`（那是 Models 平台身份）。`normalize_llm_key` = NFKC + strip，大小写敏感精确匹配；管理页写入与查找共用同一函数（冻结契约）。一个 Key 只能指向一个员工，由部分唯一索引保证。

`workbench_hr_access_my_workbenches` 出参由服务端决定模式、客户端只执行：

```python
{
  "mode": "unrestricted" | "restricted",
  "workbenches": list[HrWorkbenchId] | None,   # unrestricted 时为 null
  "reason": "not_implemented" | "no_identity" | "provisioning" | "key_not_found" | "no_role" | "ok",
  "employee": {"employeeId": str, "account": str, "displayName": str} | None,
  "role": {"code": str, "name": str} | None,
}
```

| 场景 | 出参 | 客户端 |
|---|---|---|
| 本期桩（W1–W4） | `mode:unrestricted, workbenches:null, reason:not_implemented` | 全部注册（= 现状） |
| P2 身份缺失 / Key 为空 | `restricted, [], no_identity` | 不注册任何工作台 |
| P2 未命中且库内零 Key（bootstrap） | `unrestricted, null, provisioning` | 全部注册 |
| P2 未命中（D7） | `restricted, [], key_not_found` | 不注册任何工作台 |
| P2 命中、无角色 | `restricted, [], no_role, employee` | 不注册任何工作台 |
| P2 命中、有角色 | `restricted, role.workbenches, ok, employee, role` | 仅注册集合内 |

#### 2.1.1 Bootstrap（Phase 2 一次性）

稳态严格；`COUNT(hr_employee WHERE llm_key IS NOT NULL) = 0` 期间未命中按 unrestricted（`reason: provisioning`）。管理员首次进入后先建角色分配给自己、再填自己的 Key；≥ 1 个 Key 即严格。已知边界：若日后清空全部 Key，窗口重开。备选：部署 Phase 2 前由运维 SQL 写入首个管理员的 Key 与角色（无窗口，需库访问）。Phase 2 实现位置见 §5.4。

Phase 2 实施修订（W10）：上述链路已在 tools `feat/hr-admin` 实现，服务端代码见 §5.4，工具入口校验见 §6.3 末尾，测试见 §7.5。

### 2.2 客户端映射与时序

Host `resolve` 的三种 HTTP 结果 → client `state.status`：

| Host 结果 | `status` | `allowed` | `isAllowed()` |
|---|---|---|---|
| `{mode: 'unrestricted'}` | `unrestricted` | null | 恒 true |
| `{mode: 'restricted', workbenches: [...]}` | `restricted` | 集合（可为空） | `allowed.includes(id)` |
| `{mode: 'unavailable'}` | `unavailable` | 沿用上次 known 的 `allowed`；首次 → null | 有上次 restricted 快照 → 按快照；否则恒 true |
| 路由拒绝 / 服务缺席（`host_unreachable`） | `unavailable` | 同上 | 同上 |

`unavailable` 沿用上次 known 状态（stale-while-error）：避免 MCP 瞬断让已受限用户突然看到全部、或让全部用户突然失去工作台。

时序：

```
启动 → access client provide(state=unknown) → 5 个工作台 whileAllowed 立即注册（unknown 即允许）
     → service.refresh() → POST /api/desktop/yootun/workbench-access {action:'resolve'}
         → Host callTool('workbench-access','hr','workbench_hr_access_my_workbenches',{})
             本期：{mode:'unrestricted', reason:'not_implemented'} → state=unrestricted（无变化）
             P2： {mode:'restricted', workbenches:[…]}      → state=restricted → 不含者 dispose
管理员在系统管理页改角色 / 员工 / Key 成功 → 页调 ctx.yootunWorkbenchAccess.refresh()
激活 Key 更新 → 连接器失效缓存 → 下次 resolve 自然用新 Key
```

面板被 dispose 时若为当前面板，layout 自动把 `activePanelId` 归 null（F2），无需手写回退导航。

## 3. UI 参考

### 3.1 Demo

| 图 | 内容 |
|---|---|
| [ui-demo-light.png](assets/sysmgmt-workbench/ui-demo-light.png) | 浅色四场景：① 员工信息 tab（第 3 行是点过「显示」的全文态；第 2、6 行未配置 Key、无眼睛）② 编辑员工弹窗 ③ 角色管理 tab（第 5 行空集合角色）④ 编辑角色弹窗（含警示行） |
| [ui-demo-dark.png](assets/sysmgmt-workbench/ui-demo-dark.png) | 深色：① 员工信息 tab ② 编辑员工弹窗 |

样式来源见 §15；交互版 HTML 不入库。demo 中的员工姓名是 1203 实施单的脱敏样本（E001–E008），Key 为示意值。

### 3.2 页面结构（与抖音 / 小红书工作台同构）

```
PluginPageShell(label=t('panel'), header=<PluginHeader …/>)      ← kit 壳，容器 yootun-kit-page
├─ PluginHeader(title=t('panel'), subtitle=t('panel.subtitle'), status=<StateDot+文案>, primaryAction=<Button primary>{按 tab 切换}</Button>)
├─ div.css.tabsRow > SegmentedTabs(items=[员工信息, 角色管理], value=ui.tab, onChange=switchTab, label=t('panel'))
└─ DataState(state) > div[role=tabpanel]  → ui.tab === 'employees' ? <EmployeesPage/> : <RolesPage/>
```

与 `dsh-douyin-workbench/src/client/WorkbenchPage.tsx`、`dsh-xhs-workbench/src/client/WorkbenchPage.tsx` 的差异只有三处：页签 2 项、无二级 `SegmentedControl`、无 `AccountSidebar`。头部状态行沿用 `<span className={css.headerStatus}><StateDot state='done'/>已同步 · {time}</span>`（加载中 `ongoing`、失败 `error`）；`time` 为固定 Asia/Shanghai 的 `MM-DD HH:mm`（`format.ts` 的 `syncedTimeText`，与 HR 工作台 `formatStamp` 同口径，不依赖宿主时区）。

### 3.3 员工信息 tab 规格表

| 区域 | 组件归属 | 规格 |
|---|---|---|
| KPI 三卡 | kit `KpiCard` ×3，`div.css.kpiGrid`（`repeat(3, minmax(0,1fr))`，gap 10px） | 员工总数（footnote「共 {count} 人」）/ 已分配角色（footnote「{unassigned} 人未分配，登录后不显示任何工作台」）/ 已配置 Key（footnote「{missing} 人未配置」）；数值 22/500 tabular-nums |
| 列表卡 | kit `DataCard(title='员工信息', description=…)` | 无卡级操作 |
| 筛选 | kit `FilterBar(search={value, onChange, placeholder}, children=<角色下拉 + 计数>)`（kit 的 search 无 `onClear`，自带清空按钮触发 `onChange('')`） | 搜索 220px、防抖 300ms，client 侧匹配花名 / 账号（`employee.list` 不分页、一次拉全量，与 HR 员工目录同口径）；角色下拉用官方 `Menu`（与 HR 台账的状态筛选同构），选项 = `role.list` 的 `name`，值 `roleId`，含「全部」；两者都是 client 过滤 |
| 表格 | 页面局部 `.tableWrap > table.dataTable` | 表头 32 / 12-500；行 36 / 13；横滚只在表内；列：员工（花名块 + mono 账号块）/ 真名 / 部门 / 角色 / LLM Key / 操作（右对齐） |
| 角色 Tag | 官方 `Tag tone='neutral'` | 未分配 → `<span class="quiet">未分配</span>` |
| Key 列 | 页面局部 `.keyCell` | §3.4 |
| 行操作 | 官方 `Button variant='ghost' size='sm'` | 「编辑」 |
| 分页 | kit `Pager(page, pageSize=20, total=filtered.length, onPage)` | client 分页：每页 20 行；搜索 / 角色过滤变化回第 1 页（§9.8.1） |
| 空态 | kit `DataState state='empty' emptyLabel=t('employees.empty')` | 搜索无命中与真空态同文案 |
| 页脚说明 | `.footerNote` | 「角色决定员工可见的工作台；Key 用于匹配员工身份，列表只显示掩码，点「显示」查看全文」 |

### 3.4 Key 列状态机（D3）

每行一个 `revealed: boolean` 组件态 + 一个 `fullKey: string | null` 缓存（只在组件内存活，切 tab / 离开页面即销毁）：

| 当前 | 事件 | 下一态 | 副作用 |
|---|---|---|---|
| `llmKeySet=false` | — | 显示「未配置」（tertiary 文本），无按钮 | — |
| `llmKeySet=true, revealed=false` | 点「显示」 | `revealed=true, loading` | 调 `employee.get(employeeId)` → `fullKey` |
| `revealed=true, loading` | 成功 | 显示全文 mono（`.keyRevealed` 小底）+ 按钮「隐藏」（eye-off 图标） | — |
| `revealed=true, loading` | 失败 | 该格下方一行 12px `state-error-primary` 文案 `errorKey(code)`；保持掩码 | 不弹 Toast |
| `revealed=true` | 点「隐藏」 | `revealed=false, fullKey=null` | — |
| `revealed=true` | 切 tab / 页面卸载 | 重置为 `revealed=false` | `fullKey` 丢弃 |
| 任意 | 列表重拉（保存成功 / 翻页 / 筛选） | 全部行 `revealed=false` | 防止全文与新数据错位 |

全文不进入 `workbench-ui.ts` 的 reducer 状态（不落全局 store），只在 `EmployeesPage` 的行组件 `useState` 中；请求经 `flows.ts` 的 `fetchEmployeeFull`。

### 3.5 EmployeeDialog（新增 / 编辑共用，D4）

官方 `Modal`（380px，`open`, `onClose`, `title`, `footer`）；字段用官方 `Input`（36px，由 `.formInput` 包裹）、角色用官方 `Menu` 下拉；字段规格：

| 字段 | 新增 | 编辑 | 校验（client 预检 + 服务端） |
|---|---|---|---|
| 花名 `displayName` | 可填 | 可改 | 必填、trim 非空、≤128 |
| 账号 `account` | 可填 | 只读（`.formInput.readonly`，mono，secondary） | 必填、NFKC+strip、≤128、唯一（`EMPLOYEE_ACCOUNT_CONFLICT`） |
| 真名 `realName` | 可空 | 可改、可清 | ≤128 |
| 部门 `department` | 可空 | 可改、可清 | ≤128 |
| 部门路径 `departmentPath` | 可空 | 可改、可清 | ≤256 |
| 角色 `roleId` | 下拉（含「未分配」） | 同左 | 必须是 `role.list` 现存 id；「未分配」→ null |
| LLM Key `llmKey` | 可空 | 打开时 `employee.get` 拉全文回填；可改；输入框右侧「显示 / 隐藏」切换 `type=password/text` | trim 非空（若填）、≤512、唯一（`LLM_KEY_CONFLICT`） |
| 清除 Key `clearLlmKey` | 不显示 | 官方 `Checkbox`；勾选后 Key 输入框禁用并清空 | 与 `llmKey` 互斥（同时给出 → `VALIDATION_ERROR`，client 预检也拒绝） |

底部提示块 `.hintBlock`：「角色决定该员工登录后可见的工作台；Key 用于匹配员工身份，请妥善保管。」页脚：`Button ghost`「取消」+ `Button primary`「保存」（提交中 `disabled`）。保存成功：关闭弹窗、重拉列表、调 `ctx.yootunWorkbenchAccess.refresh()`（角色变更可能影响可见性）、页级一次性 Toast「已保存」。编辑用 `expectedVersion` = 打开弹窗时 `employee.get` 返回的 `version`；`CONCURRENT_MODIFICATION` → 弹窗内显示 `error.CONCURRENT_MODIFICATION` 并提供「重新加载」。

### 3.6 角色管理 tab 规格表

| 区域 | 组件 | 规格 |
|---|---|---|
| 头部主操作 | `Button primary` | 「新建角色」（与员工 tab 的「新增员工」互斥出现） |
| KPI 三卡 | `KpiCard` ×3 | 角色数（footnote「含种子角色「系统管理员」」）/ 含系统管理的角色（footnote「至少保留一个，避免失去本页入口」）/ 未分配员工（footnote「未分配角色的员工不显示任何工作台」） |
| 列表卡 | `DataCard(title='角色', description=…)` | — |
| 筛选 | `FilterBar(search)` | 搜索名称 / 代码（client 过滤，角色数小，不分页） |
| 表格 | `.dataTable` | 列：角色 / 代码（mono secondary）/ 可见工作台（`Tag neutral` 组，`.tagGroup` gap 4px；空集合 → `quiet`「无（不显示任何工作台）」）/ 员工数（右对齐 tabular）/ 操作 |
| 行操作 | `Button ghost sm` ×2 | 「编辑」「删除」 |
| 空态 | `DataState empty` | 「还没有角色」（种子保证不会出现，仍保留） |

### 3.7 RoleDialog / DeleteRoleDialog

`RoleDialog`（`Modal` 380px）字段：角色名称（必填 ≤128）、角色代码（新增可填、编辑只读 mono；hint「创建后不可改；小写字母、数字、下划线」；client 正则预检 `^[a-z][a-z0-9_]{1,63}$`）、可见工作台（官方 `Checkbox` ×5，顺序 `wx / xhs / douyin / hr / sysmgmt`，`.checkboxGroup` gap 10px 16px，可全不勾）、说明（≤256）。勾选含 `sysmgmt` 时在字段下方渲染 `.warnBlock`：`t('dialog.role.sysmgmtWarning')`。页脚同 3.5；保存成功后重拉 `role.list` + `refresh()`。

`DeleteRoleDialog`（`Modal` 380px，`tone` 默认）：正文 `t('dialog.delete.desc', {name})`；若 `employeeCount > 0`，正文替换为 `t('dialog.delete.inUse', {count})` 且「确认删除」`disabled`；页脚「取消」+「确认删除」（`Button primary`）。服务端 `ROLE_IN_USE` 作为兜底（并发 newly assigned）同样映射到 `dialog.delete.inUse` 文案。

### 3.8 locale 键表（NS `yootun.sysmgmtWorkbench`；zh 为键集事实源，en 全量同步；子智能体逐键落 `locales.ts`）

| 键 | zh | en |
|---|---|---|
| `panel` | 系统管理 | System management |
| `panel.subtitle` | 员工信息与角色管理 | Employees and roles |
| `header.status.synced` | 已同步 · {time} | Synced · {time} |
| `header.status.loading` | 同步中… | Syncing… |
| `header.status.failed` | 同步失败 | Sync failed |
| `tab.employees` | 员工信息 | Employees |
| `tab.roles` | 角色管理 | Roles |
| `action.addEmployee` | 新增员工 | Add employee |
| `action.addRole` | 新建角色 | New role |
| `action.edit` | 编辑 | Edit |
| `action.delete` | 删除 | Delete |
| `action.cancel` | 取消 | Cancel |
| `action.save` | 保存 | Save |
| `action.confirmDelete` | 确认删除 | Delete |
| `action.close` | 关闭 | Close |
| `action.retry` | 重试 | Retry |
| `action.reload` | 重新加载 | Reload |
| `action.show` | 显示 | Show |
| `action.hide` | 隐藏 | Hide |
| `kpi.employees` | 员工总数 | Employees |
| `kpi.employees.foot` | 共 {count} 人 | {count} in total |
| `kpi.assigned` | 已分配角色 | Role assigned |
| `kpi.assigned.foot` | {count} 人未分配，登录后不显示任何工作台 | {count} unassigned; they see no workbench |
| `kpi.keys` | 已配置 Key | Keys configured |
| `kpi.keys.foot` | {count} 人未配置 | {count} without a key |
| `kpi.roles` | 角色数 | Roles |
| `kpi.roles.foot` | 含种子角色「系统管理员」 | Includes the seeded "System administrator" |
| `kpi.sysmgmtRoles` | 含系统管理的角色 | Roles with system management |
| `kpi.sysmgmtRoles.foot` | 至少保留一个，避免失去本页入口 | Keep at least one to avoid losing this page |
| `kpi.unassigned` | 未分配员工 | Unassigned employees |
| `kpi.unassigned.foot` | 未分配角色的员工不显示任何工作台 | Unassigned employees see no workbench |
| `employees.title` | 员工信息 | Employees |
| `employees.desc` | 花名 / 真名 / 部门随最新审批单更新；角色与 LLM Key 由本页维护，导入不覆盖 | Name, real name and department follow the latest approval; role and LLM key are maintained here and never overwritten by imports |
| `employees.search` | 按姓名或账号搜索 | Search by name or account |
| `employees.roleFilter.all` | 角色：全部 | Role: all |
| `employees.roleFilter` | 角色：{role} | Role: {role} |
| `employees.count` | 共 {count} 人 | {count} employees |
| `employees.empty` | 没有匹配的员工 | No matching employees |
| `roles.title` | 角色 | Roles |
| `roles.desc` | 角色决定员工可见的工作台；代码创建后不可改；删除前需先改派该角色下的员工 | Roles decide visible workbenches; codes are immutable; reassign employees before deleting a role |
| `roles.search` | 按名称或代码搜索 | Search by name or code |
| `roles.count` | 共 {count} 个 | {count} roles |
| `roles.empty` | 还没有角色 | No roles yet |
| `col.employee` | 员工 | Employee |
| `col.realName` | 真名 | Real name |
| `col.department` | 部门 | Department |
| `col.role` | 角色 | Role |
| `col.llmKey` | LLM Key | LLM key |
| `col.actions` | 操作 | Actions |
| `col.code` | 代码 | Code |
| `col.workbenches` | 可见工作台 | Visible workbenches |
| `col.employeeCount` | 员工数 | Employees |
| `role.unassigned` | 未分配 | Unassigned |
| `role.noWorkbench` | 无（不显示任何工作台） | None (no workbench) |
| `key.notSet` | 未配置 | Not set |
| `key.show` | 显示 Key | Show key |
| `key.hide` | 隐藏 Key | Hide key |
| `key.loadFailed` | Key 获取失败 | Could not load key |
| `pager.info` | 共 {total} 条 · 第 {page} / {pages} 页 | {total} rows · page {page} of {pages} |
| `footer.note` | 角色决定员工可见的工作台；Key 用于匹配员工身份，列表只显示掩码，点「显示」查看全文 | Roles decide which workbenches an employee sees; keys identify the employee, the list shows masks only and "Show" reveals the full key |
| `dialog.employee.edit` | 编辑员工 | Edit employee |
| `dialog.employee.create` | 新增员工 | Add employee |
| `field.displayName` | 花名 | Display name |
| `field.account` | 账号 | Account |
| `field.account.hint` | 唯一键，导入时按它匹配 | Unique key; imports match on it |
| `field.realName` | 真名 | Real name |
| `field.department` | 部门 | Department |
| `field.departmentPath` | 部门路径 | Department path |
| `field.role` | 角色 | Role |
| `field.llmKey` | LLM Key | LLM key |
| `field.llmKey.placeholder` | 粘贴该员工激活客户端使用的 Key | Paste the key this employee activates the client with |
| `field.llmKey.clear` | 清除 Key（保存后该员工将无法通过 Key 匹配到身份） | Clear key (the employee can no longer be identified by key after saving) |
| `dialog.employee.hint` | 角色决定该员工登录后可见的工作台；Key 用于匹配员工身份，请妥善保管。 | Roles decide which workbenches this employee sees after signing in; keys identify the employee, keep them safe. |
| `dialog.employee.saved` | 已保存 | Saved |
| `dialog.role.edit` | 编辑角色 | Edit role |
| `dialog.role.create` | 新建角色 | New role |
| `field.roleName` | 角色名称 | Role name |
| `field.roleCode` | 角色代码 | Role code |
| `field.roleCode.hint` | 创建后不可改；小写字母、数字、下划线 | Immutable after creation; lowercase letters, digits, underscores |
| `field.workbenches` | 可见工作台 | Visible workbenches |
| `field.description` | 说明 | Description |
| `dialog.role.sysmgmtWarning` | 此角色含「系统管理」；若取消勾选，持有该角色的员工（含你本人）将看不到系统管理工作台，需另一位管理员恢复。 | This role includes "System management"; unchecking it hides this workbench from every employee holding the role (including you) until another administrator restores it. |
| `dialog.role.saved` | 已保存 | Saved |
| `dialog.delete.title` | 删除角色 | Delete role |
| `dialog.delete.desc` | 删除「{name}」后不可恢复；该角色下的员工将变为未分配。 | Deleting "{name}" cannot be undone; its employees become unassigned. |
| `dialog.delete.inUse` | 该角色下仍有 {count} 名员工，请先改派。 | {count} employees still hold this role; reassign them first. |
| `dialog.delete.done` | 已删除 | Deleted |
| `workbench.wx` | 视频号工作台 | Channels |
| `workbench.xhs` | 小红书工作台 | Xiaohongshu |
| `workbench.douyin` | 抖音工作台 | Douyin |
| `workbench.hr` | HR 工作台 | HR |
| `workbench.sysmgmt` | 系统管理 | System management |
| `error.EMPLOYEE_ACCOUNT_CONFLICT` | 账号已存在 | Account already exists |
| `error.LLM_KEY_CONFLICT` | 该 Key 已分配给其他员工 | This key is already assigned to another employee |
| `error.ROLE_NOT_FOUND` | 角色不存在 | Role not found |
| `error.ROLE_CODE_CONFLICT` | 角色代码已存在 | Role code already exists |
| `error.ROLE_IN_USE` | 该角色下仍有员工，请先改派 | Employees still hold this role; reassign them first |
| `error.EMPLOYEE_NOT_FOUND` | 员工不存在 | Employee not found |
| `error.CONCURRENT_MODIFICATION` | 数据已被他人修改，请刷新后重试 | The record changed; reload and retry |
| `error.VALIDATION_ERROR` | 输入不合法 | Invalid input |
| `error.CONFIRMATION_REQUIRED` | 缺少确认 | Confirmation required |
| `error.INVALID_IDEMPOTENCY_KEY` | 请求标识不合法，请重试 | Invalid request identifier; try again |
| `error.IDEMPOTENCY_CONFLICT` | 重复提交的参数不一致 | The replayed request differs |
| `error.IDEMPOTENCY_IN_PROGRESS` | 上一次提交仍在处理 | The previous request is still in progress |
| `error.IDEMPOTENCY_OUTCOME_UNKNOWN` | 上一次提交结果未知，请稍后重试 | The previous outcome is unknown; retry later |
| `error.INTERNAL_ERROR` | 服务暂时不可用，请稍后重试 | Service unavailable; try again later |
| `error.TIMEOUT` | 请求超时，请重试 | Request timed out |
| `error.NETWORK` | 网络不可用，请检查连接 | Network unavailable |
| `error.host_unreachable` | 本地服务不可达 | Local service unreachable |
| `error.SYSMGMT_ROUTE_INVALID_REQUEST` | 请求参数不合法 | Invalid request |
| `error.SYSMGMT_ROUTE_UNKNOWN_ACTION` | 未知操作 | Unknown action |
| `error.SYSMGMT_ROUTE_PAYLOAD_TOO_LARGE` | 请求体过大 | Request body too large |
| `error.SYSMGMT_ROUTE_REFUSED` | 请求被拒绝 | Request refused |
| `error.SYSMGMT_TOOL_UNAVAILABLE` | 功能尚未部署 | Feature not deployed yet |

`workbench.*` 五键同时是角色弹窗复选框与角色表 Tag 的文案来源；键名后缀 = `WorkbenchId` 枚举值（§9.12），顺序固定 `wx / xhs / douyin / hr / sysmgmt`（与侧栏 order 一致）。

### 3.9 容器断点（容器名 `yootun-kit-page`，与 kit 页面壳共享）

| 宽度 | 变化 |
|---|---|
| ≥ 1120 | KPI 三列一行；筛选一行；表格全列 |
| 640–1119 | KPI 三列不变；筛选换行（搜索 + 角色下拉 + 计数）；表格横滚只在表内 |
| ≤ 639 | KPI 两列（第三卡换行）；页头折两行（标题行 + 操作行，`PluginHeader` 自带）；表单字段单列；表格横滚 |

## 4. 数据模型（tools）

### 4.1 迁移 `alembic/versions/20261207_0100_hr_admin.py`（全文）

```python
"""Add HR admin tables (sysmgmt-workbench 1207 实施单 §4).

新建 ``hr_role``（角色：可见工作台集合，JSONB 数组；种子 ``admin``）；
``hr_employee`` 增 ``role_id``（FK → hr_role，ON DELETE RESTRICT）与 ``llm_key``
（部分唯一索引：一个 Key 只能指向一个员工）。与 HR 域同款约定：不带
``tenant_id``，操作者记 ``actor_id``。

纯增量：不改既有列、不删数据。downgrade 按逆序 drop 索引、列、表。

Revision ID: 20261207_0100
Revises: 20261205_0098
Create Date: 2026-12-07 12:00:00
"""

import json
from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "20261207_0100"
down_revision: str | None = "20261205_0098"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

#: 种子「系统管理员」的固定主键（幂等种子便于测试与回填识别）。
SEED_ADMIN_ROLE_ID = "00000000-0000-4000-8000-00000000a001"
#: 全部工作台 id（顺序与侧栏 order 一致；枚举的单一来源是 schemas.HrWorkbenchId）。
ALL_WORKBENCHES = ("wx", "xhs", "douyin", "hr", "sysmgmt")


def upgrade() -> None:
    op.create_table(
        "hr_role",
        sa.Column("role_id", sa.String(length=64), nullable=False),
        sa.Column("code", sa.String(length=64), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("workbenches", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("description", sa.String(length=256), nullable=True),
        sa.Column("version", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        sa.PrimaryKeyConstraint("role_id"),
        sa.UniqueConstraint("code", name="uq_hr_role_code"),
    )
    op.add_column("hr_employee", sa.Column("role_id", sa.String(length=64), nullable=True))
    op.add_column("hr_employee", sa.Column("llm_key", sa.String(length=512), nullable=True))
    op.create_foreign_key(
        "fk_hr_employee_role_id", "hr_employee", "hr_role", ["role_id"], ["role_id"], ondelete="RESTRICT"
    )
    op.create_index("ix_hr_employee_role_id", "hr_employee", ["role_id"])
    op.create_index(
        "uq_hr_employee_llm_key", "hr_employee", ["llm_key"],
        unique=True, postgresql_where=sa.text("llm_key IS NOT NULL"),
    )
    # 种子：管理员角色（全部工作台可见）。固定主键 + ON CONFLICT DO NOTHING：幂等、可回填识别。
    op.execute(
        sa.text(
            "INSERT INTO hr_role (role_id, code, name, workbenches, description) "
            "VALUES (:role_id, 'admin', '系统管理员', CAST(:workbenches AS jsonb), '全部工作台可见') "
            "ON CONFLICT (code) DO NOTHING"
        ).bindparams(role_id=SEED_ADMIN_ROLE_ID, workbenches=json.dumps(list(ALL_WORKBENCHES)))
    )


def downgrade() -> None:
    op.drop_index("uq_hr_employee_llm_key", table_name="hr_employee")
    op.drop_index("ix_hr_employee_role_id", table_name="hr_employee")
    op.drop_constraint("fk_hr_employee_role_id", "hr_employee", type_="foreignkey")
    op.drop_column("hr_employee", "llm_key")
    op.drop_column("hr_employee", "role_id")
    op.drop_table("hr_role")
```

`down_revision` 建单时为 `20261205_0098`；实施时先 `uv run alembic heads` 核对（§4.3）。

### 4.2 ORM（`src/tools_dofe/models/entities.py`；`HrRole` 放在 `HrEmployee` 之前）

```python
class HrRole(Base):
    """HR 角色：可见工作台集合（sysmgmt-workbench 实施单 §4）。

    ``code`` 是稳定机器码（小写字母 / 数字 / 下划线，创建后不可改、唯一）；
    ``workbenches`` 是 5 值封闭枚举 ``("wx","xhs","douyin","hr","sysmgmt")`` 的去重
    子集，允许空（= 不显示任何工作台），元素合法性由 Pydantic ``HrWorkbenchId``
    在 MCP 边界校验。``version`` 供管理页乐观锁；``admin`` 种子由迁移 0100 写入。
    """

    __tablename__ = "hr_role"
    __table_args__ = (
        UniqueConstraint("code", name="uq_hr_role_code"),
    )

    role_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    code: Mapped[str] = mapped_column(String(64), nullable=False)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    workbenches: Mapped[list[str]] = mapped_column(JSONB, nullable=False)
    description: Mapped[str | None] = mapped_column(String(256), nullable=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now()
    )


class HrEmployee(Base):
    """HR 员工主档：企微审批导出「申请人账号」的自动建档当前值 + 管理页维护的角色与 Key。

    ``account`` 精确区分大小写，是唯一键与跨系统比对键（1203 实施单 §1.1 决策 2）；
    花名 / 真名 / 部门仅展示，随最新审批单更新（§2.11）。``role_id`` / ``llm_key``
    由系统管理工作台维护（sysmgmt-workbench 实施单 §4），导入的 upsert 不触碰。
    ``llm_key`` 部分唯一：一个 Key 只能指向一个员工（Phase 2 按 Key 解析身份的前提）。
    员工行不删除（决策 3）。``version`` 供服务层并发条件更新使用。
    """

    __tablename__ = "hr_employee"
    __table_args__ = (
        UniqueConstraint("account", name="uq_hr_employee_account"),
        Index("uq_hr_employee_llm_key", "llm_key", unique=True, postgresql_where=text("llm_key IS NOT NULL")),
        Index("ix_hr_employee_role_id", "role_id"),
    )

    employee_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    account: Mapped[str] = mapped_column(String(128), nullable=False)
    display_name: Mapped[str] = mapped_column(String(128), nullable=False)
    real_name: Mapped[str | None] = mapped_column(String(128), nullable=True)
    department: Mapped[str | None] = mapped_column(String(128), nullable=True)
    department_path: Mapped[str | None] = mapped_column(String(256), nullable=True)
    role_id: Mapped[str | None] = mapped_column(
        String(64), ForeignKey("hr_role.role_id", ondelete="RESTRICT"), nullable=True
    )
    llm_key: Mapped[str | None] = mapped_column(String(512), nullable=True)
    first_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
```

既有 import 列表补 `ForeignKey`、`Index`、`text`（`JSONB` 已从 `sqlalchemy.dialects.postgresql` 导入；sqlite 下 `JSONB` 由 SQLAlchemy 按通用 JSON 处理、`postgresql_where` 被忽略，sqlite 的唯一索引允许多个 NULL，语义与 PG 一致）。

### 4.3 与 0099 的双 head 处理

0099 由 `im-bot-binding-aggregation` 预留且同以 0098 为父。两单先后合入 `yootun` 后 `uv run alembic heads` 出现两个 head（`…_0099` 与 `20261207_0100`）。**后合入者**负责：`uv run alembic merge -m "merge hr_admin and im_bot_binding" <rev1> <rev2>` 生成合并修订（只含 `down_revision = (rev1, rev2)`、空 upgrade / downgrade），并把 `tests/` 中锁定 head 的断言同步；不改任一迁移文件的 `down_revision`。W1 的完成定义里「`uv run alembic heads` 单头」在本单先合入时自然成立，在 0099 先合入时由合并修订达成。

执行记录（2026-12-08，`feat/hr-admin` 合入 `yootun` 时）：0099 已先行合入 `yootun`（IM 绑定登记表），本单为后合入者。按本节执行 `uv run alembic merge -m "merge hr_admin and im_bot_binding" --rev-id 20261207_0101 20261207_0100 20261207_0099`，生成 `alembic/versions/20261207_0101_merge_hr_admin_and_im_bot_binding.py`（`down_revision = ("20261207_0100", "20261207_0099")`，upgrade / downgrade 为空，docstring 注明来源），`uv run alembic heads` 单头 `20261207_0101`。`tests/` 中没有锁定 head 具体值的断言：0100 与 0099 的迁移测试各自升级到显式 revision；`tests/douyin_operation/test_migration_0079_daily.py` 与 `tests/xhs_operation/test_hotboard_migration.py` 的 `get_current_head()` 只要求单 head，合并修订生成后即恢复。

### 4.4 迁移测试 `tests/hr_comp_time/test_migration_0100_hr_admin.py`（写法对照 `test_migration_0097_hr_comp_time.py`）

**W1 实施修订（2026-12-07）**：① 既有 `test_migration_0097_hr_comp_time.py::test_columns_match_orm_models` 以「当前 ORM 全列」比对「0097 时点库列」，0100 给 `HrEmployee` 加两列后必然失败；已做一处最小修订——`hr_employee` 的期望列集合排除 `role_id` / `llm_key` 并注明（其它表、其它断言不动）。下文 §7.4 / §12.1 的「既有测试零改动」据此读作「除该一处外零改动」。② 迁移测试 fixture 的临时库清理 `DROP DATABASE … WITH (FORCE)` 在本机 `dofe` 角色无 `pg_signal_backend` 时偶发 `InsufficientPrivilege`（临时库上挂着别的角色后端，典型 autovacuum worker），是 0097 既有 fixture 模式的环境性 flake；0100 测试抽了 `_drop_temp_database`（对该错误重试 5 次 × 0.4s，仍失败 `warnings.warn` 不抛，不让 teardown 把已通过的用例标红），0097 既有 fixture 保持原样、不在本单范围。

| 用例 | 预期 |
|---|---|
| `upgrade 0098 → 0100` | 新增表恰为 `{"hr_role"}`；`hr_employee` 列集合 = 0098 的 9 列 + `role_id` + `llm_key` |
| 列类型 / 可空 | `hr_role` 8 列与 ORM 一致；`role_id` / `llm_key` 可空 |
| 约束 | `uq_hr_role_code` 唯一；`fk_hr_employee_role_id` 存在且 `ondelete=RESTRICT`；`uq_hr_employee_llm_key` 唯一且带 `llm_key IS NOT NULL` 谓词；`ix_hr_employee_role_id` 存在 |
| 种子 | `hr_role` 恰 1 行：`code='admin'`、`role_id=SEED_ADMIN_ROLE_ID`、`workbenches` 为 5 个 id |
| FK RESTRICT | 插入引用 admin 的员工后 `DELETE FROM hr_role WHERE code='admin'` 抛 `IntegrityError` |
| 部分唯一 | 两行 `llm_key=NULL` 可共存；两行相同非空 Key 第二行抛 `IntegrityError` |
| `downgrade 0100 → 0098` | `hr_role` 消失；`hr_employee` 回到 9 列 |
| 再次 upgrade | 幂等（种子 `ON CONFLICT DO NOTHING`） |

## 5. tools 服务层（`src/tools_dofe/services/hr/admin/`）

### 5.1 模块结构

| 文件 | 职责 |
|---|---|
| `__init__.py` | 包说明（docstring）：HR 域管理子域；与 `comp_time/` 并列、互不调用 |
| `employees.py` | `normalize_llm_key` / `mask_llm_key`、`get_employee_full`、`create_employee`、`update_employee`、`precheck_account_and_key` |
| `roles.py` | `list_roles`（返回 `list[tuple[HrRole, int]]`）、`employee_count`、`create_role`、`update_role`、`delete_role`、`dedupe_workbenches` |
| `access.py` | `resolve_my_workbenches`（本期桩；Phase 2 填充） |
| `integrity.py` | `constraint_violation_code`：按被违反的 DB 约束名把 `IntegrityError` 分类为路径 B 哨兵码（psycopg 走 `diag.constraint_name`，SQLite 走消息里的约束名 / 列路径）；无法识别返回 `None` |

错误约定与 HR 调休一致（W3 修订后的完整口径）：**路径 A 预检函数**（`precheck_account_and_key` / `_require_role` / `get_employee_full`）抛 `BusinessError(message, error_code=…)`，在进入幂等机制前调用，不创建收据、不烧键；**在 `execute` 内运行的写函数**（`create_employee` / `update_employee` / `create_role` / `update_role` / `delete_role`）对可预期拒绝只抛 `ValueError("<CODE>")` 哨兵（路径 B，零副作用、列入 `retriable_rejections`），由 `execute_idempotent_mutation` 删除收据后经 `with_db` 的 `_VALUE_ERROR_ENVELOPE` 翻译——在 `execute` 内抛 `BusinessError` 会走通用异常分支把收据置 `indeterminate`（同键重试得到 `IDEMPOTENCY_OUTCOME_UNKNOWN`），所以写函数内部把预检函数的 `BusinessError` 转成同码 `ValueError`；唯一例外是 `update_employee` 的「员工不存在」仍抛 `BusinessError`（员工行不删除，execute 内不可达，留给直接调用方）。`IntegrityError` 只在能按约束名归类时转哨兵（`uq_hr_employee_account` → `EMPLOYEE_ACCOUNT_CONFLICT`、`uq_hr_employee_llm_key` → `LLM_KEY_CONFLICT`、`fk_hr_employee_role_id` → `ROLE_NOT_FOUND`、`uq_hr_role_code` → `ROLE_CODE_CONFLICT`），其余原样上抛，不猜测。

### 5.2 `employees.py`

```python
"""HR 员工管理（sysmgmt-workbench 实施单 §5.2）：手工建档、管理页更新、全文读取、
Key 归一化与掩码。

与 ``comp_time/employees.py``（导入自动建档，只碰展示字段）并列：本模块由管理页
调用，额外维护 ``role_id`` 与 ``llm_key``；两模块互不调用。``llm_key`` 写入前经
``normalize_llm_key``（NFKC + strip，空白归一为 None），Phase 2 的 ``access.py``
查找共用同一函数；``mask_llm_key`` 是列表掩码的唯一实现。审计只写
``llmKeyChanged: true``，永不写 Key 值。
"""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import uuid4

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from tools_dofe.exceptions import BusinessError
from tools_dofe.models.entities import HrEmployee, HrRole
from tools_dofe.services.hr.admin.integrity import (
    ACCOUNT_UNIQUE,
    LLM_KEY_UNIQUE,
    ROLE_FOREIGN_KEY,
    constraint_violation_code,
)
from tools_dofe.services.hr.comp_time.audit import write_audit
from tools_dofe.services.hr.comp_time.employees import normalize_account

#: 并发下 DB 约束兜底时使用的哨兵码；未知完整性错误原样上抛。
_EMPLOYEE_CONSTRAINT_CODES = {
    ACCOUNT_UNIQUE: "EMPLOYEE_ACCOUNT_CONFLICT",
    LLM_KEY_UNIQUE: "LLM_KEY_CONFLICT",
    ROLE_FOREIGN_KEY: "ROLE_NOT_FOUND",
}


def normalize_llm_key(raw: str | None) -> str | None:
    """LLM Key 归一化（冻结契约）：NFKC + strip；空白 → None。写入与查找共用。"""
    if raw is None:
        return None
    text = unicodedata.normalize("NFKC", raw).strip()
    return text or None


def mask_llm_key(key: str | None) -> str | None:
    """列表掩码：≥12 保留前 3 + 后 4；8–11 保留后 4；更短全掩；None → None。"""
    if key is None:
        return None
    size = len(key)
    if size >= 12:
        return f"{key[:3]}{'•' * 8}{key[-4:]}"
    if size >= 8:
        return f"{'•' * 8}{key[-4:]}"
    return "•" * 8


@dataclass(frozen=True)
class EmployeeCreate:
    """手工建档入参；``account`` 与 ``llm_key`` 分别在写入时归一化。"""

    account: str
    display_name: str
    real_name: str | None = None
    department: str | None = None
    department_path: str | None = None
    role_id: str | None = None
    llm_key: str | None = None


@dataclass(frozen=True)
class EmployeeUpdate:
    """展示字段全量替换；``role_id=None`` 取消分配。

    ``llm_key`` 省略（None）= 不改，``clear_llm_key`` 显式清除。
    """

    display_name: str
    real_name: str | None
    department: str | None
    department_path: str | None
    role_id: str | None
    llm_key: str | None
    clear_llm_key: bool


def _require_role(db: Session, role_id: str | None) -> HrRole | None:
    """角色存在性预检（路径 A）：不存在抛 ``ROLE_NOT_FOUND``。"""
    if role_id is None:
        return None
    role = db.get(HrRole, role_id)
    if role is None:
        raise BusinessError("角色不存在。", error_code="ROLE_NOT_FOUND")
    return role


def precheck_account_and_key(
    db: Session,
    *,
    account: str | None,
    llm_key: str | None,
    exclude_employee_id: str | None = None,
) -> None:
    """账号 / Key 唯一性预检（路径 A）：冲突分别抛对应 ``BusinessError``。"""
    if account is not None:
        exists = db.execute(
            select(HrEmployee.employee_id).where(HrEmployee.account == account)
        ).scalar_one_or_none()
        if exists is not None:
            raise BusinessError("账号已存在。", error_code="EMPLOYEE_ACCOUNT_CONFLICT")
    if llm_key is not None:
        statement = select(HrEmployee.employee_id).where(HrEmployee.llm_key == llm_key)
        if exclude_employee_id is not None:
            statement = statement.where(HrEmployee.employee_id != exclude_employee_id)
        if db.execute(statement).scalar_one_or_none() is not None:
            raise BusinessError("该 Key 已分配给其他员工。", error_code="LLM_KEY_CONFLICT")


def get_employee_full(db: Session, *, employee_id: str) -> HrEmployee:
    """全文读取（含 Key）；不存在抛 ``EMPLOYEE_NOT_FOUND``。"""
    employee = db.get(HrEmployee, employee_id)
    if employee is None:
        raise BusinessError("员工不存在。", error_code="EMPLOYEE_NOT_FOUND")
    return employee


def create_employee(
    db: Session,
    payload: EmployeeCreate,
    *,
    actor_id: str,
) -> HrEmployee:
    """手工建档（调用方事务内）：``account`` 经 ``normalize_account``。

    唯一冲突由 DB 索引兜底后转 ``ValueError`` 哨兵（路径 B）。不提交事务。
    """
    try:
        _require_role(db, payload.role_id)
    except BusinessError as error:
        raise ValueError(error.error_code) from error
    now = datetime.now(UTC)
    row = HrEmployee(
        employee_id=str(uuid4()),
        account=normalize_account(payload.account),
        display_name=payload.display_name,
        real_name=payload.real_name,
        department=payload.department,
        department_path=payload.department_path,
        role_id=payload.role_id,
        llm_key=normalize_llm_key(payload.llm_key),
        first_seen_at=now,
        last_seen_at=now,
        version=0,
    )
    db.add(row)
    try:
        db.flush()
    except IntegrityError as error:
        code = constraint_violation_code(error, _EMPLOYEE_CONSTRAINT_CODES)
        if code is None:
            raise
        raise ValueError(code) from error
    write_audit(
        db,
        entity_type="employee",
        entity_id=row.employee_id,
        action="employee.created",
        actor_id=actor_id,
        after={
            "account": row.account,
            "displayName": row.display_name,
            "realName": row.real_name,
            "department": row.department,
            "roleId": row.role_id,
            "llmKeySet": row.llm_key is not None,
        },
    )
    return row


def update_employee(
    db: Session,
    *,
    employee_id: str,
    expected_version: int,
    payload: EmployeeUpdate,
    actor_id: str,
) -> HrEmployee:
    """管理页更新（调用方事务内，乐观锁）。

    ``version`` 不符转 ``ValueError("CONCURRENT_MODIFICATION")``；审计
    ``employee.updated`` 只含变化字段，Key 只写 ``llmKeyChanged``。无变化时不动行。
    """
    row = db.execute(
        select(HrEmployee).where(HrEmployee.employee_id == employee_id).with_for_update()
    ).scalar_one_or_none()
    if row is None:
        raise BusinessError("员工不存在。", error_code="EMPLOYEE_NOT_FOUND")
    if row.version != expected_version:
        raise ValueError("CONCURRENT_MODIFICATION")
    try:
        _require_role(db, payload.role_id)
    except BusinessError as error:
        raise ValueError(error.error_code) from error
    new_key = (
        None
        if payload.clear_llm_key
        else (normalize_llm_key(payload.llm_key) if payload.llm_key is not None else row.llm_key)
    )
    try:
        precheck_account_and_key(
            db,
            account=None,
            llm_key=new_key if new_key != row.llm_key else None,
            exclude_employee_id=employee_id,
        )
    except BusinessError as error:
        raise ValueError(error.error_code) from error
    before: dict[str, object] = {}
    after: dict[str, object] = {}
    for name, old, new in (
        ("displayName", row.display_name, payload.display_name),
        ("realName", row.real_name, payload.real_name),
        ("department", row.department, payload.department),
        ("departmentPath", row.department_path, payload.department_path),
        ("roleId", row.role_id, payload.role_id),
    ):
        if old != new:
            before[name] = old
            after[name] = new
    if new_key != row.llm_key:
        before["llmKeyChanged"] = False
        after["llmKeyChanged"] = True
    if not after:
        return row
    row.display_name = payload.display_name
    row.real_name = payload.real_name
    row.department = payload.department
    row.department_path = payload.department_path
    row.role_id = payload.role_id
    row.llm_key = new_key
    row.version += 1
    try:
        db.flush()
    except IntegrityError as error:
        code = constraint_violation_code(error, _EMPLOYEE_CONSTRAINT_CODES)
        if code is None:
            raise
        raise ValueError(code) from error
    write_audit(
        db,
        entity_type="employee",
        entity_id=row.employee_id,
        action="employee.updated",
        actor_id=actor_id,
        before=before,
        after=after,
    )
    return row
```

实施修订（上方全文为 as-built）：① `create_employee` 在构造行前调用 `_require_role`（与 `update_employee` 对称）；② `IntegrityError` 按 `integrity.constraint_violation_code` 归类（原伪码 `payload.account is not None` 恒真，会把并发 Key 冲突误报为账号冲突），无法归类原样上抛；③ W3 起两个写函数把 `_require_role` / `precheck_account_and_key` 的 `BusinessError` 转为同码 `ValueError`（见 §5.1），串行场景由工具层路径 A 预检拦截，函数内预检只兜并发。

### 5.3 `roles.py`

```python
"""HR 角色 CRUD（sysmgmt-workbench 实施单 §5.3）。

``code`` 创建后不可改；``workbenches`` 去重后按枚举顺序写回；删除前在
``FOR UPDATE`` 锁下计数员工，> 0 → ``ROLE_IN_USE``（路径 B 哨兵，可重试、
不烧键）；DB 的 FK RESTRICT 是兜底。
"""

from __future__ import annotations

from dataclasses import dataclass
from uuid import uuid4

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from tools_dofe.models.entities import HrEmployee, HrRole
from tools_dofe.services.hr.admin.integrity import ROLE_CODE_UNIQUE, constraint_violation_code
from tools_dofe.services.hr.comp_time.audit import write_audit

#: 并发下 DB 唯一索引兜底时使用的哨兵码；未知完整性错误原样上抛。
_ROLE_CONSTRAINT_CODES = {ROLE_CODE_UNIQUE: "ROLE_CODE_CONFLICT"}

#: 枚举顺序（与侧栏 order 一致）；去重后按此顺序写回，保证 JSONB 数组稳定。
WORKBENCH_ORDER: tuple[str, ...] = ("wx", "xhs", "douyin", "hr", "sysmgmt")


def dedupe_workbenches(items: list[str]) -> list[str]:
    """去重并按枚举顺序排序；元素合法性已由 Pydantic ``HrWorkbenchId`` 保证。"""
    wanted = set(items)
    return [item for item in WORKBENCH_ORDER if item in wanted]


@dataclass(frozen=True)
class RoleWrite:
    """角色新增 / 更新入参；``code`` 只在新增时由调用方提供。"""

    name: str
    workbenches: list[str]
    description: str | None


def employee_count(db: Session, role_id: str) -> int:
    """返回引用指定角色的员工数（``role_update`` 回执使用）。"""
    return int(
        db.execute(
            select(func.count()).select_from(HrEmployee).where(HrEmployee.role_id == role_id)
        ).scalar_one()
    )


def list_roles(db: Session) -> list[tuple[HrRole, int]]:
    """全部角色（按 ``code`` 升序）+ 每角色员工数（一条 ``GROUP BY``）。"""
    counts = dict(
        db.execute(
            select(HrEmployee.role_id, func.count())
            .where(HrEmployee.role_id.is_not(None))
            .group_by(HrEmployee.role_id)
        ).all()
    )
    rows = db.execute(select(HrRole).order_by(HrRole.code)).scalars().all()
    return [(row, int(counts.get(row.role_id, 0))) for row in rows]


def create_role(db: Session, payload: RoleWrite, *, code: str, actor_id: str) -> HrRole:
    """新增角色（调用方事务内）；DB 唯一索引兜底转 ``ValueError`` 哨兵。"""
    exists = db.execute(select(HrRole.role_id).where(HrRole.code == code)).scalar_one_or_none()
    if exists is not None:
        raise ValueError("ROLE_CODE_CONFLICT")
    row = HrRole(
        role_id=str(uuid4()),
        code=code,
        name=payload.name,
        workbenches=dedupe_workbenches(payload.workbenches),
        description=payload.description,
        version=0,
    )
    db.add(row)
    try:
        db.flush()
    except IntegrityError as error:
        code = constraint_violation_code(error, _ROLE_CONSTRAINT_CODES)
        if code is None:
            raise
        raise ValueError(code) from error
    write_audit(
        db,
        entity_type="role",
        entity_id=row.role_id,
        action="role.created",
        actor_id=actor_id,
        after={
            "code": row.code,
            "name": row.name,
            "workbenches": row.workbenches,
            "description": row.description,
        },
    )
    return row


def update_role(
    db: Session,
    *,
    role_id: str,
    expected_version: int,
    payload: RoleWrite,
    actor_id: str,
) -> HrRole:
    """更新角色可变字段（乐观锁）；无变化时不动行、不写审计。"""
    row = db.execute(
        select(HrRole).where(HrRole.role_id == role_id).with_for_update()
    ).scalar_one_or_none()
    if row is None:
        raise ValueError("ROLE_NOT_FOUND")
    if row.version != expected_version:
        raise ValueError("CONCURRENT_MODIFICATION")
    workbenches = dedupe_workbenches(payload.workbenches)
    changes = {
        "name": (row.name, payload.name),
        "workbenches": (list(row.workbenches), workbenches),
        "description": (row.description, payload.description),
    }
    before = {name: old for name, (old, new) in changes.items() if old != new}
    after = {name: new for name, (old, new) in changes.items() if old != new}
    if not after:
        return row
    row.name = payload.name
    row.workbenches = workbenches
    row.description = payload.description
    row.version += 1
    db.flush()
    write_audit(
        db,
        entity_type="role",
        entity_id=row.role_id,
        action="role.updated",
        actor_id=actor_id,
        before=before,
        after=after,
    )
    return row


def delete_role(db: Session, *, role_id: str, expected_version: int, actor_id: str) -> HrRole:
    """删除角色：锁行 → 版本 → 计数员工 → 删除 → 审计 ``role.deleted``。"""
    row = db.execute(
        select(HrRole).where(HrRole.role_id == role_id).with_for_update()
    ).scalar_one_or_none()
    if row is None:
        raise ValueError("ROLE_NOT_FOUND")
    if row.version != expected_version:
        raise ValueError("CONCURRENT_MODIFICATION")
    in_use = employee_count(db, role_id)
    if in_use > 0:
        raise ValueError("ROLE_IN_USE")
    snapshot = {"code": row.code, "name": row.name, "workbenches": list(row.workbenches)}
    db.delete(row)
    db.flush()
    write_audit(
        db,
        entity_type="role",
        entity_id=role_id,
        action="role.deleted",
        actor_id=actor_id,
        before=snapshot,
        after={"deleted": True},
    )
    return row
```

`role.deleted` 的 `after` 必填（审计表 NOT NULL），写 `{"deleted": true}`；`entity_id` 用删除前的 `role_id`。

实施修订（上方全文为 as-built）：`list_roles` 返回 `list[tuple[HrRole, int]]`（§6.2.1），不设 `role_view`；`delete_role` 的员工计数复用新增的 `employee_count(db, role_id)`（`role_update` 回执同用）；`create_role` 的 `IntegrityError` 同样按约束名归类（`uq_hr_role_code` → `ROLE_CODE_CONFLICT`），其余原样上抛；W3 起 `create_role` 的 code 冲突、`update_role` / `delete_role` 的角色不存在改为 `ValueError` 哨兵（见 §5.1）。

### 5.4 `access.py`（as-built，Phase 2 已实现）

```python
"""当前调用方可见工作台解析（sysmgmt-workbench 实施单 §2.1）。

解析链路固定为 ``identity.models_api_key → normalize_llm_key → hr_employee
.llm_key → role_id → hr_role.workbenches``。库内尚无任何 Key 时进入一次性
bootstrap：未命中按 unrestricted 放行；第一把 Key 录入后立即进入严格匹配。
系统管理工具的读写入口统一经 :func:`require_sysmgmt` 做服务端角色校验。
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from tools_dofe.exceptions import BusinessError
from tools_dofe.mcp.core.gateway_identity import current_gateway_identity
from tools_dofe.models.entities import HrEmployee, HrRole
from tools_dofe.services.hr.admin.employees import normalize_llm_key

#: 工作台 id 封闭枚举（与侧栏 order 一致）。
WORKBENCH_IDS: tuple[str, ...] = ("wx", "xhs", "douyin", "hr", "sysmgmt")
SYSMGMT_WORKBENCH_ID = "sysmgmt"
SYSMGMT_FORBIDDEN = "SYSMGMT_FORBIDDEN"


@dataclass(frozen=True)
class AccessResolution:
    """可见性解析结果；``workbenches=None`` 表示 unrestricted。"""

    mode: str
    workbenches: tuple[str, ...] | None
    reason: str
    employee: dict[str, str | None] | None = None
    role: dict[str, str] | None = None


def _valid_workbenches(values: list[str]) -> tuple[str, ...]:
    """只保留封闭枚举值并去重，保持存储顺序。"""
    seen: set[str] = set()
    result: list[str] = []
    for value in values:
        if value in WORKBENCH_IDS and value not in seen:
            seen.add(value)
            result.append(value)
    return tuple(result)


def resolve_my_workbenches(db: Session) -> AccessResolution:
    """按网关身份的 Models Key 解析员工、角色与可见工作台。

    无身份 / 空 Key 返回 ``no_identity``；未命中且库内零 Key 返回
    ``provisioning``（unrestricted），否则返回 ``key_not_found``；命中员工但
    无角色返回 ``no_role``；命中有角色返回角色工作台集合（``ok``）。
    """
    identity = current_gateway_identity()
    key = normalize_llm_key(identity.models_api_key) if identity is not None else None
    if not key:
        return AccessResolution("restricted", (), "no_identity")

    row = db.execute(select(HrEmployee).where(HrEmployee.llm_key == key)).scalar_one_or_none()
    if row is None:
        configured_count = int(
            db.execute(
                select(func.count()).select_from(HrEmployee).where(HrEmployee.llm_key.is_not(None))
            ).scalar_one()
        )
        if configured_count == 0:
            return AccessResolution("unrestricted", None, "provisioning")
        return AccessResolution("restricted", (), "key_not_found")

    employee = {
        "employeeId": row.employee_id,
        "account": row.account,
        "displayName": row.display_name,
    }
    if row.role_id is None:
        return AccessResolution("restricted", (), "no_role", employee=employee, role=None)
    role = db.get(HrRole, row.role_id)
    if role is None:  # FK RESTRICT 保证不会发生；防御
        return AccessResolution("restricted", (), "no_role", employee=employee, role=None)
    return AccessResolution(
        "restricted",
        _valid_workbenches(role.workbenches),
        "ok",
        employee=employee,
        role={"code": role.code, "name": role.name},
    )


def can_manage_sysmgmt(resolution: AccessResolution) -> bool:
    """unrestricted 恒可管理；restricted 仅当角色工作台含 sysmgmt。"""
    if resolution.mode == "unrestricted":
        return True
    return resolution.workbenches is not None and SYSMGMT_WORKBENCH_ID in resolution.workbenches


def require_sysmgmt(db: Session) -> AccessResolution:
    """解析当前身份并校验系统管理权限；无权时抛 ``SYSMGMT_FORBIDDEN``。"""
    resolution = resolve_my_workbenches(db)
    if not can_manage_sysmgmt(resolution):
        raise BusinessError("无权访问系统管理。", error_code=SYSMGMT_FORBIDDEN)
    return resolution
```

W2 实施修订（已按实现回填上方全文）：本期未使用的 import（`func` / `select` / `current_gateway_identity` / `HrEmployee` / `normalize_llm_key`）与常量 `WORKBENCH_IDS` 不落地（ruff F401 / 未使用），Phase 2 伪码完整保留在函数 docstring 内，其中两行按括号续行折到 100 列以内，表达式不变。

Phase 2 实施修订（W10，已按实现回填上方全文）：① `resolve_my_workbenches` 的 `ok` 分支不直接返回 `tuple(role.workbenches)`，而是经 `_valid_workbenches` 只保留封闭枚举 `WORKBENCH_IDS` 并去重、保持存储顺序（写入路径已由 Pydantic 校验，此处的过滤是读侧对库内历史脏值的收敛）；② 新增模块常量 `WORKBENCH_IDS`、`SYSMGMT_WORKBENCH_ID`、`SYSMGMT_FORBIDDEN` 与两个权限函数：`can_manage_sysmgmt(resolution)`（unrestricted 恒 True；restricted 仅当集合含 `sysmgmt`）和 `require_sysmgmt(db)`（解析失败或无权抛 `BusinessError("无权访问系统管理。", error_code=SYSMGMT_FORBIDDEN)`，供 `server.py` 七个工具调用）；③ `current_gateway_identity` 以模块属性形式按名导入，工具层测试通过 monkeypatch 该属性注入身份；④ `access.py` 不依赖 FastMCP / 路由，`identity` 读取经 `mcp/core/gateway_identity.py` 的 ContextVar。

### 5.5 `comp_time/ledger.py` 的 `employee_list` 增键（diff）

`EmployeeBalance` 增 5 个字段（`role_id: str | None`、`role_code: str | None`、`role_name: str | None`、`llm_key_set: bool`、`llm_key_masked: str | None`）；`employee_list` 在查员工后补一条 `select(HrRole).where(HrRole.role_id.in_(ids))` 的角色查询（同账号多行取 `row_no` 最小口径不适用——`role_id` 唯一），组装：

```python
role_ids = {e.role_id for e in employees if e.role_id is not None}
roles = {r.role_id: r for r in db.execute(select(HrRole).where(HrRole.role_id.in_(role_ids))).scalars().all()} if role_ids else {}
...
EmployeeBalance(
    ...,  # 既有 6 字段不变
    role_id=employee.role_id,
    role_code=roles[employee.role_id].code if employee.role_id in roles else None,
    role_name=roles[employee.role_id].name if employee.role_id in roles else None,
    llm_key_set=employee.llm_key is not None,
    llm_key_masked=mask_llm_key(employee.llm_key),
)
```

`mask_llm_key` 从 `services/hr/admin/employees.py` 导入（`comp_time` 依赖 `admin` 的纯函数，不形成循环：`admin/employees.py` 只导入 `comp_time/employees.py` 与 `audit.py`；`comp_time/__init__.py` 不导入子模块）。`ledger.py` 本就不是 ruff-format 干净的既有文件：只加新行，既有行（含 `available_hours=balance.get(…)` 的换行）一律不动。

### 5.6 审计写入点

| action | 写入函数 | before | after |
|---|---|---|---|
| `employee.created` | `admin/employees.create_employee` | — | `{account, displayName, realName, department, roleId, llmKeySet}` |
| `employee.updated` | `admin/employees.update_employee` | 变化字段（Key 为 `llmKeyChanged: false`） | 变化字段（Key 为 `llmKeyChanged: true`） |
| `role.created` | `admin/roles.create_role` | — | `{code, name, workbenches, description}` |
| `role.updated` | `admin/roles.update_role` | 变化字段 | 变化字段 |
| `role.deleted` | `admin/roles.delete_role` | `{code, name, workbenches}` | `{deleted: true}` |

`audit_list` 的 `entityType` 过滤枚举加 `role`，HR 插件（`dsh-hr-workbench`）同步 3 个触点、仅扩展枚举不改逻辑：① `src/route.ts` `ACTION_SCHEMAS['audit.list'].enums.entityType` 加 `'role'`；② `src/client/schema.ts` `AuditRow.entityType` 联合加 `'role'`、`auditRowOf` 的判定列表加 `'role'`；③ `src/client/locales.ts` 增 `audit.entity.role`（zh「角色」/ en「Role」）并在 `format.ts` 的 `auditEntityKey` 映射中接入。tools 侧 `HrAuditListInput.entityType` Literal 同步加 `"role"`。

## 6. tools MCP 层（`src/tools_dofe/mcp/domains/yootun/workbench/`）

### 6.1 `schemas.py` 新增（文件末尾追加；复用既有 `CamelModel` / `HrIdempotencyKey`）

```python
HrWorkbenchId = Literal["wx", "xhs", "douyin", "hr", "sysmgmt"]
HrRoleCode = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_]{1,63}$")]
HrLlmKey = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=512)
]
HrExpectedVersion = Annotated[int, Field(ge=0)]
HrShortText = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)
]
HrOptionalText128 = Annotated[str, Field(max_length=128)]
HrOptionalText256 = Annotated[str, Field(max_length=256)]


class HrEmployeeGetInput(CamelModel):
    """``workbench_hr_employee_get``：员工全文（含 LLM Key）。"""

    employee_id: Annotated[str, Field(min_length=1, max_length=64)]


class HrEmployeeCreateInput(CamelModel):
    """``workbench_hr_employee_create``：手工建档。"""

    account: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)
    ]
    display_name: HrShortText
    real_name: HrOptionalText128 | None = None
    department: HrOptionalText128 | None = None
    department_path: HrOptionalText256 | None = None
    role_id: Annotated[str, Field(min_length=1, max_length=64)] | None = None
    llm_key: HrLlmKey | None = None
    idempotency_key: HrIdempotencyKey
    confirm: Literal[True]


class HrEmployeeUpdateInput(CamelModel):
    """``workbench_hr_employee_update``：展示字段全量替换，管理 Key 更新语义。

    ``role_id`` 为 None 取消分配；``llm_key`` 省略不改、``clear_llm_key`` 显式
    清除。二者互斥由 server 校验。
    """

    employee_id: Annotated[str, Field(min_length=1, max_length=64)]
    expected_version: HrExpectedVersion
    display_name: HrShortText
    real_name: HrOptionalText128 | None
    department: HrOptionalText128 | None
    department_path: HrOptionalText256 | None
    role_id: Annotated[str, Field(min_length=1, max_length=64)] | None
    llm_key: HrLlmKey | None = None
    clear_llm_key: bool = False
    idempotency_key: HrIdempotencyKey
    confirm: Literal[True]


class HrRoleCreateInput(CamelModel):
    """``workbench_hr_role_create``：``code`` 创建后不可改；``workbenches`` 允许空。"""

    code: HrRoleCode
    name: HrShortText
    workbenches: Annotated[list[HrWorkbenchId], Field(max_length=5)]
    description: HrOptionalText256 | None = None
    idempotency_key: HrIdempotencyKey
    confirm: Literal[True]


class HrRoleUpdateInput(CamelModel):
    """``workbench_hr_role_update``。"""

    role_id: Annotated[str, Field(min_length=1, max_length=64)]
    expected_version: HrExpectedVersion
    name: HrShortText
    workbenches: Annotated[list[HrWorkbenchId], Field(max_length=5)]
    description: HrOptionalText256 | None
    idempotency_key: HrIdempotencyKey
    confirm: Literal[True]


class HrRoleDeleteInput(CamelModel):
    """``workbench_hr_role_delete``。"""

    role_id: Annotated[str, Field(min_length=1, max_length=64)]
    expected_version: HrExpectedVersion
    idempotency_key: HrIdempotencyKey
    confirm: Literal[True]


class HrAccessMyWorkbenchesInput(CamelModel):
    """``workbench_hr_access_my_workbenches``：无入参。"""

    pass
```

既有 `HrAuditListInput.entity_type` 的 Literal 加 `"role"`。

### 6.2 `service.py` 新增投影（文件末尾追加；复用 `_datetime_text`）

```python
def _role_ref(role: HrRole | None) -> dict[str, str] | None:
    """员工全文与写回执共用的角色引用投影。"""
    if role is None:
        return None
    return {"roleId": role.role_id, "code": role.code, "name": role.name}


def project_employee_full(
    employee: HrEmployee,
    role: HrRole | None,
) -> dict[str, object]:
    """``employee_get`` 出参：全字段 + LLM Key 全文（唯一全文读取工具）。"""
    return {
        "employeeId": employee.employee_id,
        "account": employee.account,
        "displayName": employee.display_name,
        "realName": employee.real_name,
        "department": employee.department,
        "departmentPath": employee.department_path,
        "roleId": employee.role_id,
        "role": _role_ref(role),
        "llmKey": employee.llm_key,
        "llmKeyMasked": mask_llm_key(employee.llm_key),
        "llmKeySet": employee.llm_key is not None,
        "version": employee.version,
        "firstSeenAt": _datetime_text(employee.first_seen_at),
        "lastSeenAt": _datetime_text(employee.last_seen_at),
    }


def project_employee_written(
    employee: HrEmployee,
    role: HrRole | None,
) -> dict[str, object]:
    """写工具出参（同时是幂等收据）：去掉 ``llmKey``，只留掩码与配置态。"""
    view = project_employee_full(employee, role)
    view.pop("llmKey")
    return view


def project_role(row: HrRole, *, employee_count: int) -> dict[str, object]:
    """角色出参：服务层实体 + 员工数，时刻统一转 Asia/Shanghai 文本。"""
    return {
        "roleId": row.role_id,
        "code": row.code,
        "name": row.name,
        "workbenches": list(row.workbenches),
        "description": row.description,
        "employeeCount": employee_count,
        "version": row.version,
        "createdAt": _datetime_text(row.created_at),
        "updatedAt": _datetime_text(row.updated_at),
    }


def project_roles_list(pairs: list[tuple[HrRole, int]]) -> dict[str, object]:
    """角色列表出参：服务层 ``(角色, 员工数)`` 对直投。"""
    return {
        "items": [project_role(row, employee_count=count) for row, count in pairs]
    }


def project_access(resolution: AccessResolution) -> dict[str, object]:
    """可见性解析出参：服务端决定模式，客户端只执行。"""
    return {
        "mode": resolution.mode,
        "workbenches": list(resolution.workbenches)
        if resolution.workbenches is not None
        else None,
        "reason": resolution.reason,
        "employee": resolution.employee,
        "role": resolution.role,
    }
```

`project_employee_list`（既有）每项追加 5 键：`"roleId": item.role_id, "roleCode": item.role_code, "roleName": item.role_name, "llmKeySet": item.llm_key_set, "llmKeyMasked": item.llm_key_masked`。

#### 6.2.1 `role_list` 的投影口径

`roles.list_roles(db)` 返回 `list[dict]`（§5.3，已含 camelCase 键与 `datetime` 值）。为保持投影层单一入口，改为：`list_roles` 返回 `list[tuple[HrRole, int]]`，`project_roles_list(pairs)` 做 `project_role(row, employee_count=count)`。实施者按此调整 §5.3 的签名（返回类型改为 `list[tuple[HrRole, int]]`，函数体末尾 `return [(row, int(counts.get(row.role_id, 0))) for row in rows]`），`role_view` 可删。

### 6.3 `server.py` 新增（放在 HR 调休 12 工具之后、媒体生成之前；import 区补 `from tools_dofe.services.hr.admin import access as hr_access, employees as hr_admin_employees, roles as hr_admin_roles` 与 6.1 的 7 个 Input 类）

```python
# ---------------------------------------------------------------------------
# HR 域管理（sysmgmt-workbench 实施单 §6.3）：员工 3 / 角色 4 / 可见性 1，
# 仅 Workbench 面。幂等键模板：employee-create:{attempt} /
# employee:{employeeId}:{attempt} / role-create:{attempt} /
# role:{roleId}:{attempt}。
# ---------------------------------------------------------------------------

_HR_ADMIN_EMPLOYEE_CREATE_KEY = "hr:admin:employee-create:{attemptUuid}"
_HR_ADMIN_EMPLOYEE_KEY = "hr:admin:employee:{employeeId}:{attemptUuid}"
_HR_ADMIN_ROLE_CREATE_KEY = "hr:admin:role-create:{attemptUuid}"
_HR_ADMIN_ROLE_KEY = "hr:admin:role:{roleId}:{attemptUuid}"
_HR_ADMIN_ATTEMPT = re.compile(r"^[0-9a-f]{32}$")


def _hr_admin_receipt_exists(db: Session, operation: str, key: str) -> bool:
    """判断 HR 管理写工具的同键收据是否已存在（任意状态）。"""
    return idempotency_receipt_exists(db, operation=operation, idempotency_key=key)


def _require_hr_admin_create_key(
    key: str | None,
    *,
    prefix: str,
    template: str,
) -> str:
    """校验新建类幂等键；attempt 由 Host 每次提交新生成、网络重试复用。"""
    key = (key or "").strip()
    attempt = key[len(prefix) :] if key.startswith(prefix) else ""
    if _HR_ADMIN_ATTEMPT.match(attempt) is None:
        raise _invalid_hr_key(f"幂等键必须符合模板 {template}。")
    return key


def _require_hr_admin_target_key(
    key: str | None,
    *,
    prefix: str,
    target_id: str,
    template: str,
) -> str:
    """校验目标绑定幂等键，防止同一 attempt 被误用于另一个员工或角色。"""
    key = (key or "").strip()
    expected = f"{prefix}{target_id}:"
    attempt = key[len(expected) :] if key.startswith(expected) else ""
    if _HR_ADMIN_ATTEMPT.match(attempt) is None:
        raise _invalid_hr_key(
            f"幂等键必须符合模板 {template}，且目标标识与入参一致。"
        )
    return key


def _hr_role_of(db: Session, employee: HrEmployee) -> HrRole | None:
    return None if employee.role_id is None else db.get(HrRole, employee.role_id)


def workbench_hr_employee_get(employeeId: str) -> dict[str, object]:
    """员工全文（含 LLM Key；仅 Workbench 面）。"""
    payload = HrEmployeeGetInput.model_validate({"employeeId": employeeId})

    def _op(db: Session) -> dict[str, object]:
        employee = hr_admin_employees.get_employee_full(
            db, employee_id=payload.employee_id
        )
        return project_employee_full(employee, _hr_role_of(db, employee))

    return with_db(
        _op,
        domain=YOOTUN_WORKBENCH_DOMAIN,
        tool="workbench_hr_employee_get",
    )


def workbench_hr_employee_create(
    account: str,
    displayName: str,
    idempotencyKey: HrIdempotencyKey,
    confirm: bool,
    realName: str | None = None,
    department: str | None = None,
    departmentPath: str | None = None,
    roleId: str | None = None,
    llmKey: str | None = None,
) -> dict[str, object]:
    """手工建档（写；confirm + 幂等键必填）。路径 A 冲突不进入幂等机制。"""
    def _op(db: Session) -> dict[str, object]:
        if confirm is not True:
            raise ValueError("CONFIRMATION_REQUIRED")
        key = _require_hr_admin_create_key(
            idempotencyKey,
            prefix="hr:admin:employee-create:",
            template=_HR_ADMIN_EMPLOYEE_CREATE_KEY,
        )
        payload = HrEmployeeCreateInput.model_validate(
            {
                "account": account,
                "displayName": displayName,
                "realName": realName,
                "department": department,
                "departmentPath": departmentPath,
                "roleId": roleId,
                "llmKey": llmKey,
                "idempotencyKey": key,
                "confirm": True,
            }
        )
        write = hr_admin_employees.EmployeeCreate(
            account=payload.account,
            display_name=payload.display_name,
            real_name=payload.real_name,
            department=payload.department,
            department_path=payload.department_path,
            role_id=payload.role_id,
            llm_key=hr_admin_employees.normalize_llm_key(payload.llm_key),
        )
        receipt_exists = _hr_admin_receipt_exists(
            db,
            _op_name("workbench_hr_employee_create"),
            payload.idempotency_key,
        )
        # 已有同键收据时跳过会被成功结果推翻的路径 A 预检，交幂等层判定。
        if not receipt_exists:
            hr_admin_employees._require_role(db, write.role_id)
            hr_admin_employees.precheck_account_and_key(
                db,
                account=hr_admin_employees.normalize_account(write.account),
                llm_key=write.llm_key,
            )

        def _execute() -> dict[str, object]:
            row = hr_admin_employees.create_employee(
                db, write, actor_id=current_actor_id()
            )
            view = project_employee_written(row, _hr_role_of(db, row))
            return with_replay(view, replay=False)

        return execute_idempotent_mutation(
            db,
            operation=_op_name("workbench_hr_employee_create"),
            idempotency_key=payload.idempotency_key,
            request=payload.model_dump(by_alias=True),
            execute=_execute,
            replay_transform=_mark_replay,
            retriable_rejections=frozenset(
                {
                    "EMPLOYEE_ACCOUNT_CONFLICT",
                    "LLM_KEY_CONFLICT",
                    "ROLE_NOT_FOUND",
                }
            ),
        )

    return with_db(
        _op,
        domain=YOOTUN_WORKBENCH_DOMAIN,
        tool="workbench_hr_employee_create",
    )


def workbench_hr_employee_update(
    employeeId: str,
    expectedVersion: int,
    displayName: str,
    realName: str | None,
    department: str | None,
    departmentPath: str | None,
    roleId: str | None,
    idempotencyKey: HrIdempotencyKey,
    confirm: bool,
    llmKey: str | None = None,
    clearLlmKey: bool = False,
) -> dict[str, object]:
    """管理页更新（写；乐观锁）。``llmKey`` 与 ``clearLlmKey`` 互斥。"""
    def _op(db: Session) -> dict[str, object]:
        if confirm is not True:
            raise ValueError("CONFIRMATION_REQUIRED")
        if llmKey is not None and clearLlmKey:
            raise BusinessError(
                "llmKey 与 clearLlmKey 不能同时给出。", error_code="VALIDATION_ERROR"
            )
        key = _require_hr_admin_target_key(
            idempotencyKey,
            prefix="hr:admin:employee:",
            target_id=employeeId,
            template=_HR_ADMIN_EMPLOYEE_KEY,
        )
        payload = HrEmployeeUpdateInput.model_validate(
            {
                "employeeId": employeeId,
                "expectedVersion": expectedVersion,
                "displayName": displayName,
                "realName": realName,
                "department": department,
                "departmentPath": departmentPath,
                "roleId": roleId,
                "llmKey": llmKey,
                "clearLlmKey": clearLlmKey,
                "idempotencyKey": key,
                "confirm": True,
            }
        )
        write = hr_admin_employees.EmployeeUpdate(
            display_name=payload.display_name,
            real_name=payload.real_name,
            department=payload.department,
            department_path=payload.department_path,
            role_id=payload.role_id,
            llm_key=hr_admin_employees.normalize_llm_key(payload.llm_key),
            clear_llm_key=payload.clear_llm_key,
        )
        receipt_exists = _hr_admin_receipt_exists(
            db,
            _op_name("workbench_hr_employee_update"),
            payload.idempotency_key,
        )
        # 路径 A：员工 / 角色不存在 / 串行 Key 冲突不创建幂等收据、不烧键。
        if not receipt_exists:
            current = hr_admin_employees.get_employee_full(
                db, employee_id=payload.employee_id
            )
            hr_admin_employees._require_role(db, write.role_id)
            if (
                not write.clear_llm_key
                and write.llm_key is not None
                and write.llm_key != current.llm_key
            ):
                hr_admin_employees.precheck_account_and_key(
                    db,
                    account=None,
                    llm_key=write.llm_key,
                    exclude_employee_id=payload.employee_id,
                )

        def _execute() -> dict[str, object]:
            row = hr_admin_employees.update_employee(
                db,
                employee_id=payload.employee_id,
                expected_version=payload.expected_version,
                payload=write,
                actor_id=current_actor_id(),
            )
            view = project_employee_written(row, _hr_role_of(db, row))
            return with_replay(view, replay=False)

        return execute_idempotent_mutation(
            db,
            operation=_op_name("workbench_hr_employee_update"),
            idempotency_key=payload.idempotency_key,
            request=payload.model_dump(by_alias=True),
            execute=_execute,
            replay_transform=_mark_replay,
            retriable_rejections=frozenset(
                {
                    "CONCURRENT_MODIFICATION",
                    "LLM_KEY_CONFLICT",
                    "ROLE_NOT_FOUND",
                }
            ),
        )

    return with_db(
        _op,
        domain=YOOTUN_WORKBENCH_DOMAIN,
        tool="workbench_hr_employee_update",
    )


def workbench_hr_role_list() -> dict[str, object]:
    """角色列表（读；含员工数）。"""
    return with_db(
        lambda db: project_roles_list(hr_admin_roles.list_roles(db)),
        domain=YOOTUN_WORKBENCH_DOMAIN,
        tool="workbench_hr_role_list",
    )


def workbench_hr_role_create(
    code: str,
    name: str,
    workbenches: list[str],
    idempotencyKey: HrIdempotencyKey,
    confirm: bool,
    description: str | None = None,
) -> dict[str, object]:
    """新建角色（写；``code`` 创建后不可改）。"""
    def _op(db: Session) -> dict[str, object]:
        if confirm is not True:
            raise ValueError("CONFIRMATION_REQUIRED")
        key = _require_hr_admin_create_key(
            idempotencyKey,
            prefix="hr:admin:role-create:",
            template=_HR_ADMIN_ROLE_CREATE_KEY,
        )
        payload = HrRoleCreateInput.model_validate(
            {
                "code": code,
                "name": name,
                "workbenches": workbenches,
                "description": description,
                "idempotencyKey": key,
                "confirm": True,
            }
        )
        write = hr_admin_roles.RoleWrite(
            name=payload.name,
            workbenches=list(payload.workbenches),
            description=payload.description,
        )
        receipt_exists = _hr_admin_receipt_exists(
            db,
            _op_name("workbench_hr_role_create"),
            payload.idempotency_key,
        )
        # 路径 A：串行 code 冲突不创建幂等收据；并发冲突由 DB 兜底转哨兵。
        if not receipt_exists and (
            db.execute(select(HrRole.role_id).where(HrRole.code == payload.code))
            .scalar_one_or_none()
            is not None
        ):
            raise BusinessError("角色代码已存在。", error_code="ROLE_CODE_CONFLICT")

        def _execute() -> dict[str, object]:
            row = hr_admin_roles.create_role(
                db, write, code=payload.code, actor_id=current_actor_id()
            )
            view = project_role(row, employee_count=0)
            return with_replay(view, replay=False)

        return execute_idempotent_mutation(
            db,
            operation=_op_name("workbench_hr_role_create"),
            idempotency_key=payload.idempotency_key,
            request=payload.model_dump(by_alias=True),
            execute=_execute,
            replay_transform=_mark_replay,
            retriable_rejections=frozenset({"ROLE_CODE_CONFLICT"}),
        )

    return with_db(
        _op,
        domain=YOOTUN_WORKBENCH_DOMAIN,
        tool="workbench_hr_role_create",
    )


def workbench_hr_role_update(
    roleId: str,
    expectedVersion: int,
    name: str,
    workbenches: list[str],
    description: str | None,
    idempotencyKey: HrIdempotencyKey,
    confirm: bool,
) -> dict[str, object]:
    """编辑角色（写；``code`` 不可改）。"""
    def _op(db: Session) -> dict[str, object]:
        if confirm is not True:
            raise ValueError("CONFIRMATION_REQUIRED")
        key = _require_hr_admin_target_key(
            idempotencyKey,
            prefix="hr:admin:role:",
            target_id=roleId,
            template=_HR_ADMIN_ROLE_KEY,
        )
        payload = HrRoleUpdateInput.model_validate(
            {
                "roleId": roleId,
                "expectedVersion": expectedVersion,
                "name": name,
                "workbenches": workbenches,
                "description": description,
                "idempotencyKey": key,
                "confirm": True,
            }
        )
        write = hr_admin_roles.RoleWrite(
            name=payload.name,
            workbenches=list(payload.workbenches),
            description=payload.description,
        )
        receipt_exists = _hr_admin_receipt_exists(
            db,
            _op_name("workbench_hr_role_update"),
            payload.idempotency_key,
        )
        if not receipt_exists and db.get(HrRole, payload.role_id) is None:
            raise BusinessError("角色不存在。", error_code="ROLE_NOT_FOUND")

        def _execute() -> dict[str, object]:
            row = hr_admin_roles.update_role(
                db,
                role_id=payload.role_id,
                expected_version=payload.expected_version,
                payload=write,
                actor_id=current_actor_id(),
            )
            count = hr_admin_roles.employee_count(db, payload.role_id)
            view = project_role(row, employee_count=count)
            return with_replay(view, replay=False)

        return execute_idempotent_mutation(
            db,
            operation=_op_name("workbench_hr_role_update"),
            idempotency_key=payload.idempotency_key,
            request=payload.model_dump(by_alias=True),
            execute=_execute,
            replay_transform=_mark_replay,
            retriable_rejections=frozenset(
                {"CONCURRENT_MODIFICATION", "ROLE_NOT_FOUND"}
            ),
        )

    return with_db(
        _op,
        domain=YOOTUN_WORKBENCH_DOMAIN,
        tool="workbench_hr_role_update",
    )


def workbench_hr_role_delete(
    roleId: str,
    expectedVersion: int,
    idempotencyKey: HrIdempotencyKey,
    confirm: bool,
) -> dict[str, object]:
    """删除角色（写；有员工引用时 ``ROLE_IN_USE``，同键可重试）。"""
    def _op(db: Session) -> dict[str, object]:
        if confirm is not True:
            raise ValueError("CONFIRMATION_REQUIRED")
        key = _require_hr_admin_target_key(
            idempotencyKey,
            prefix="hr:admin:role:",
            target_id=roleId,
            template=_HR_ADMIN_ROLE_KEY,
        )
        payload = HrRoleDeleteInput.model_validate(
            {
                "roleId": roleId,
                "expectedVersion": expectedVersion,
                "idempotencyKey": key,
                "confirm": True,
            }
        )
        receipt_exists = _hr_admin_receipt_exists(
            db,
            _op_name("workbench_hr_role_delete"),
            payload.idempotency_key,
        )
        if not receipt_exists and db.get(HrRole, payload.role_id) is None:
            raise BusinessError("角色不存在。", error_code="ROLE_NOT_FOUND")

        def _execute() -> dict[str, object]:
            row = hr_admin_roles.delete_role(
                db,
                role_id=payload.role_id,
                expected_version=payload.expected_version,
                actor_id=current_actor_id(),
            )
            view = {"roleId": row.role_id, "deleted": True}
            return with_replay(view, replay=False)

        return execute_idempotent_mutation(
            db,
            operation=_op_name("workbench_hr_role_delete"),
            idempotency_key=payload.idempotency_key,
            request=payload.model_dump(by_alias=True),
            execute=_execute,
            replay_transform=_mark_replay,
            retriable_rejections=frozenset(
                {"CONCURRENT_MODIFICATION", "ROLE_NOT_FOUND", "ROLE_IN_USE"}
            ),
        )

    return with_db(
        _op,
        domain=YOOTUN_WORKBENCH_DOMAIN,
        tool="workbench_hr_role_delete",
    )


def workbench_hr_access_my_workbenches() -> dict[str, object]:
    """当前调用方可见工作台（读；本期恒 unrestricted）。"""
    HrAccessMyWorkbenchesInput.model_validate({})
    return with_db(
        lambda db: project_access(hr_access.resolve_my_workbenches(db)),
        domain=YOOTUN_WORKBENCH_DOMAIN,
        tool="workbench_hr_access_my_workbenches",
    )
```

`ValueError("CONFIRMATION_REQUIRED")` 与 HR 调休同口径（由 `with_db` 的哨兵表翻译为稳定信封）。

W3+W4 实施修订（上方全文为 as-built；W3 与 W4 合并交付，因为 `server.py` 模块级断言 `set(_IMPLEMENTED_TOOLS) == set(WORKBENCH_TOOLS)` 要求工具与 registry 同一次落地）：

1. **写工具出参与幂等收据不含 Key 全文**：`employee_create` / `employee_update` 的 `_execute` 用 `project_employee_written`（全文投影去掉 `llmKey`），否则 `execute_idempotent_mutation` 会把 `llmKey` 明文持久化进 `mcp_mutation_records.response_json`，违反 §0.3 不变式 6。`employee_get` 仍是唯一返回全文的工具。
2. **同键收据存在时跳过路径 A 预检**：`employee_create` 的账号 / Key / 角色预检、`role_create` 的 code 预检、`role_delete` 的存在性预检都会被**同一请求的成功结果**推翻（账号 / code 已存在、目标已被本次删除），成功后的同键重放若仍预检会误报冲突。统一用 `mcp/core/idempotency.py` 新增的公开函数 `idempotency_receipt_exists(db, operation=…, idempotency_key=…)`（内部复用 `_key_digest` / `_find_record`，不在 server 里复制摘要算法）：有收据 → 直接进 `execute_idempotent_mutation`（按请求哈希判定重放 / `IDEMPOTENCY_CONFLICT` / `IDEMPOTENCY_IN_PROGRESS` / `IDEMPOTENCY_OUTCOME_UNKNOWN`）；无收据 → 预检后再进。`employee_update` / `role_update` 的存在性预检放进同一守卫以保持结构一致。
3. **`employee_update` 补路径 A 的 Key 冲突预检**：`write.llm_key` 非空、未勾选清除且与当前行不同时调 `precheck_account_and_key(exclude_employee_id=…)`，串行冲突不进 execute、不创建收据。
4. **`retriable_rejections`**：employee create = `{EMPLOYEE_ACCOUNT_CONFLICT, LLM_KEY_CONFLICT, ROLE_NOT_FOUND}`；employee update = `{CONCURRENT_MODIFICATION, LLM_KEY_CONFLICT, ROLE_NOT_FOUND}`；role update / delete 各加 `ROLE_NOT_FOUND`。配套把 5 个路径 B 哨兵码登记进 `mcp/domains/common.py` 的 `_VALUE_ERROR_ENVELOPE`（文案与路径 A 的 `BusinessError` 同文，`retryable=True`）——未登记的 `ValueError` 会被 `with_db` 降级成 `VALIDATION_ERROR`。
5. **入参边界**：`HrShortText` 与 `account` 改用 `StringConstraints(strip_whitespace=True, min_length=1, max_length=128)`（纯空白账号 / 花名 / 角色名在 `model_validate` 即 `VALIDATION_ERROR`）；5 个写函数的 `idempotencyKey` 形参注解为 `HrIdempotencyKey`——仓库级契约 `tests/mcp/test_idempotency.py::test_every_domain_idempotency_key_param_rejects_whitespace` 要求每个域的幂等键形参都用 strip_whitespace 别名，纯空格键在入参边界被拒。
6. **`role_update` 携带 `code`**：DTO `extra="forbid"` 抛 `ValidationError`；真实 FastMCP 传输对未声明参数先返回 JSON-RPC `-32602`，到不了 `with_db`。保持现状（不把 `code` 暴露进 inputSchema），Host 路由在上游就以 `SYSMGMT_ROUTE_INVALID_REQUEST` 拒绝未知字段。

注册三处：① `_IMPLEMENTED_TOOLS` 集合加 8 个名字；② `_registered` 字典加 8 行 `"workbench_hr_…": workbench_hr_…`；③ `WORKBENCH_TOOLS`（registry.py，W4）。漂移断言 `set(_registered) == _IMPLEMENTED_TOOLS` 会强制三处同步。`roles.employee_count(db, role_id)` 为新增小函数（`select(func.count())…`）。

Phase 2 实施修订（W10，as-built）：`workbench_hr_employee_get` / `_create` / `_update` 与 `workbench_hr_role_list` / `_create` / `_update` / `_delete` 七个工具的 `_op` **首行**统一调用 `hr_access.require_sysmgmt(db)`（`role_list` 原为 `lambda`，改为具名 `_op`），顺序为 **鉴权 → `confirm` 检查 → 幂等键解析 → DTO `model_validate` → 路径 A 预检 → `execute_idempotent_mutation`**。守卫刻意放在幂等层之外：同键重放不返回历史收据而是重新鉴权（角色被收回 `sysmgmt` 后重放即 `SYSMGMT_FORBIDDEN`）；`employee_get` 的 DTO 校验随之上移到鉴权之后。`workbench_hr_employee_list` 与 `workbench_hr_access_my_workbenches` 是 HR 工作台共用读能力，不加校验。无权时由 `BusinessError(error_code="SYSMGMT_FORBIDDEN")` 经 `with_db` 翻译为不可重试信封，不创建收据、不写审计、不落库。八个工具的 docstring 追加「需调用方角色含系统管理」（`access_my_workbenches` 改为「按网关 Models Key 解析」），因此 yootun 目录快照同步重生成。

### 6.4 `registry.py` 精确 diff

```python
# YOOTUN_MCP_TOOL_CATALOG["yootun-workbench"] 元组末尾追加（保持字典序与文档一致）：
        "workbench_hr_access_my_workbenches",
        "workbench_hr_employee_create",
        "workbench_hr_employee_get",
        "workbench_hr_employee_update",
        "workbench_hr_role_create",
        "workbench_hr_role_delete",
        "workbench_hr_role_list",
        "workbench_hr_role_update",
# WORKBENCH_TOOLS 字典追加（源列空串 = 无源能力）：
    "workbench_hr_access_my_workbenches": "",
    "workbench_hr_employee_create": "",
    "workbench_hr_employee_get": "",
    "workbench_hr_employee_update": "",
    "workbench_hr_role_create": "",
    "workbench_hr_role_delete": "",
    "workbench_hr_role_list": "",
    "workbench_hr_role_update": "",
# YOOTUN_TOOL_MANIFEST 元组追加：
    _read('workbench_hr_access_my_workbenches'),
    _read('workbench_hr_employee_get'),
    _write('workbench_hr_employee_create', risk=CapabilityRisk.medium),
    _write('workbench_hr_employee_update', risk=CapabilityRisk.medium, versioned=True),
    _read('workbench_hr_role_list'),
    _write('workbench_hr_role_create', risk=CapabilityRisk.medium),
    _write('workbench_hr_role_update', risk=CapabilityRisk.medium, versioned=True),
    _write('workbench_hr_role_delete', risk=CapabilityRisk.medium, versioned=True),
# 模块 docstring 与两处注释的计数：Agent 面 46 不变；Workbench 面 138 → 146；总 184 → 192。
```

`versioned=True`（W4 修订）：`ToolManifestEntry.versioned` 的语义是「是否走乐观并发（expectedVersion）」（`mcp/capabilities.py`），`employee_update` / `role_update` / `role_delete` 带显式 `expectedVersion`，清单标记为 true，Catalog 出参 `versionPrecondition` 随之为 true；由 `test_hr_admin_manifest_version_flags_match_expected_version_input` 锁定「8 个工具的 `versioned` 恰好等于 inputSchema 是否含 `expectedVersion`」。

`_write` 默认 `confirm=True, idempotency_key=True`，与工具契约一致；`WORKBENCH_SOURCELESS_TOOLS` 由源列空串自动派生（17 → 25）。

### 6.5 `policies.py` 精确 diff

```python
# _YOOTUN_HR_READ 组元组追加（读；落审计口径同 HR 调休读组）：
            "workbench_hr_employee_get",
            "workbench_hr_role_list",
            "workbench_hr_access_my_workbenches",
# _YOOTUN_MUTATE 组元组追加（同步幂等业务写）：
            "workbench_hr_employee_create",
            "workbench_hr_employee_update",
            "workbench_hr_role_create",
            "workbench_hr_role_update",
            "workbench_hr_role_delete",
# 模块 docstring「两面 184 个工具」→ 192。
```

### 6.6 `service_taxonomy.json` 精确 diff

在 `yootun.hr-comptime` 条目之后、`yootun.media-generation` 之前插入：

```json
    {
      "id": "yootun.hr-admin",
      "categoryId": "yootun",
      "name": "HR 员工与角色管理",
      "tools": [
        "workbench_hr_access_my_workbenches",
        "workbench_hr_employee_create",
        "workbench_hr_employee_get",
        "workbench_hr_employee_update",
        "workbench_hr_role_create",
        "workbench_hr_role_delete",
        "workbench_hr_role_list",
        "workbench_hr_role_update"
      ]
    },
```

### 6.7 计数锁与契约测试更新清单（W4）

| 文件 | 改动 |
|---|---|
| `tests/yootun/test_contract.py` | `== 184` → `== 192`（两处）；`len(WORKBENCH_TOOLS) == 138` → `== 146`；`len(names) == 298 + 184 + 5` → `298 + 192 + 5`；docstring 同步；**新增**断言：`AGENT_TOOLS` 与 8 工具集合无交集、`not any(t.startswith("yootun_hr_") for t in YOOTUN_TOOL_MANIFEST)` |
| `tests/mcp/test_yootun_sdk_probe.py` | W4 实施补充：Catalog `toolCount == 184` → 192、`total == 184` → 192 |
| `tests/mcp/test_douyin_publish_schedule_tools.py` | W4 实施补充：`test_yootun_isolation_unchanged` 的 Workbench 138 → 146、总数 184 → 192，docstring 追加批次说明 |
| `tests/mcp/test_media_generation_walkthrough.py` | W4 实施补充：`test_s51_two_faces_tool_inventory_and_server_info` 的 `(WORKBENCH_FACE, 138)` → 146 |
| `tests/yootun/test_catalog_face.py`、`test_media_generation_workbench.py`、`test_provider_isolation.py`、`test_workbench_wx_tos.py` | W4 实施补充：Catalog / Workbench `tools/list` 数量锁 184 / 138 → 192 / 146；Catalog service id 集合补 `yootun.hr-admin` |
| `tests/yootun/test_workbench_hr_projection.py` | W4 实施补充：`employee_list` 既有键集锁补 5 个新键 |
| `tests/mcp/test_idempotency.py`（不改） | 仓库级契约 `test_every_domain_idempotency_key_param_rejects_whitespace`：幂等键形参必须是 strip_whitespace 别名——由 5 个写工具的形参注解 `HrIdempotencyKey` 满足（§6.3 修订 5） |
| `tests/yootun/test_schema_parity.py` | `len(WORKBENCH_SOURCELESS_TOOLS) == 17` → `== 25` |
| `tests/mcp/test_service_catalog_snapshot.py` | `len(exported) == 184` → `== 192`；yootun 快照文件按生成脚本重生成（`cross_face_ids == {"yootun.media-generation"}` 不变） |
| `src/tools_dofe/mcp/domains/yootun/service_catalog.py` | docstring「133 业务工具」等历史计数若有断言依赖，随快照更新 |
| `docs/1116/yootun-mcp.md` | 新增 §4.10（§6.8）；§5.4 / 开头的 Workbench 面计数同步 |

### 6.8 `docs/1116/yootun-mcp.md` 新增 HR 域管理章节（W3+W4 时为 §4.9；合入 `yootun` 后为 §4.10，见本节末尾合入实施修订；全文）

```markdown
### 4.9 HR 域管理工具（`hr`），8 个（1207 实施单 sysmgmt-workbench）

员工信息与角色管理是 HR 域的**管理子域**（`services/hr/admin/`），仅进 Workbench 面、**不进 Agent 面**（无 `yootun_hr_*` 对应物；Agent 面连接器对 `yootun-workbench` 保持 deny）。员工目录为域共享能力，`employee_*` 命名不带 feature 段。角色决定员工可见的工作台；`workbenches` 是 5 值封闭枚举 `wx / xhs / douyin / hr / sysmgmt` 的去重子集（允许空）。

| 面 | 工具名 | 读/写 | confirm | 幂等键模板 |
|---|---|---|---|---|
| Workbench | `workbench_hr_employee_get` | 读 | — | — |
| Workbench | `workbench_hr_employee_create` | 写 | 是 | `hr:admin:employee-create:{attemptUuid}` |
| Workbench | `workbench_hr_employee_update` | 写（乐观锁 `expectedVersion`；清单 `versioned=true`） | 是 | `hr:admin:employee:{employeeId}:{attemptUuid}` |
| Workbench | `workbench_hr_role_list` | 读 | — | — |
| Workbench | `workbench_hr_role_create` | 写 | 是 | `hr:admin:role-create:{attemptUuid}` |
| Workbench | `workbench_hr_role_update` | 写（乐观锁；清单 `versioned=true`） | 是 | `hr:admin:role:{roleId}:{attemptUuid}` |
| Workbench | `workbench_hr_role_delete` | 写（乐观锁；清单 `versioned=true`；有员工引用 → `ROLE_IN_USE`） | 是 | `hr:admin:role:{roleId}:{attemptUuid}` |
| Workbench | `workbench_hr_access_my_workbenches` | 读 | — | — |

既有 `workbench_hr_employee_list` 出参增 5 键：`roleId`、`roleCode`、`roleName`、`llmKeySet`、`llmKeyMasked`（只增不改）。`llmKey` 全文只由 `workbench_hr_employee_get` 返回；`employee_create` / `employee_update` 的出参与幂等收据不含 `llmKey`（只含 `llmKeyMasked` 与 `llmKeySet`）。列表与审计永不出现 Key 值。同键重放：已有同键收据时，`employee_create` / `role_create` / `role_delete` 跳过会被本次成功结果推翻的路径 A 预检，交幂等层判定重放或同键异参冲突。`access_my_workbenches` 出参 `{mode, workbenches, reason, employee, role}` 由服务端决定模式、客户端只执行；本期恒 `mode=unrestricted`（`reason=not_implemented`），Phase 2 实现「Key → 员工 → 角色」解析（未命中 = `restricted` 空集）。新增错误码：`EMPLOYEE_ACCOUNT_CONFLICT`、`LLM_KEY_CONFLICT`、`ROLE_NOT_FOUND`、`ROLE_CODE_CONFLICT`、`ROLE_IN_USE`；复用 `EMPLOYEE_NOT_FOUND`、`CONCURRENT_MODIFICATION`、`VALIDATION_ERROR`、`INVALID_IDEMPOTENCY_KEY`、`CONFIRMATION_REQUIRED` 与幂等四码。审计 action：`employee.updated`、`role.created / updated / deleted`（`employee.created` 复用）；`audit_list.entityType` 增 `role`。入参 / 出参 / 迁移（0100）逐字见 1207 实施单 sysmgmt-workbench §4–§6。
```

Phase 2 实施修订（W10）：tools 仓 §4.10 已按实现改写——`access_my_workbenches` 段落拆出 `reason` 六值表（`not_implemented` 标为 W1–W4 历史桩、Phase 2 起不再发出）、D7 严格与 bootstrap 说明、七个受保护工具与 `SYSMGMT_FORBIDDEN`（不可重试、重放同样重新鉴权）、错误码清单追加 `SYSMGMT_FORBIDDEN`、上线注意（第一把 Key 录入后其他未录入用户看不到任何工作台；Workbench 面请求须带非委托身份 `identity.models_api_key` 非空）。上方全文为 W3+W4 历史形态，以 tools 仓 `docs/1116/yootun-mcp.md` §4.10 为准，此处不复制第二份。

合入实施修订（2026-12-08，`feat/hr-admin` 合入 `yootun`）：IM 绑定（`feat(yootun): 新增 IM 机器人绑定登记表与 Workbench 两个写工具`）先占 §4.9，本单为后合入者，HR 域管理章节改为 **§4.10**（本文全部 §4.9 引用已同步）；§4.1 演进段与 §8 清单合并两侧描述（Workbench 138 → 140 → 148，总数 184 → 186 → 194）。同批同步：registry / policies / taxonomy / service_catalog / catalog server / workbench server 的计数与工具列表两侧都保留（IM 绑定 2 个在前、HR 域管理 8 个在后），无源能力工具 19 → 27；自动合并文件中的硬编码计数（`test_workbench_im_bot_binding` 的 `tools/list` 数、`test_schema_parity` 的 194 推导、`catalog/server.py` 三处）同步；yootun 目录快照重生成（194 个工具、7 个 service 条目）。alembic 双 head 处理见 §4.3 执行记录。

## 7. tools 测试清单（文件 → 用例 → 预期）

测试底盘：服务层用 `tests/hr_comp_time/conftest.py` 的 `hr_session`（sqlite 内存库、`PRAGMA foreign_keys=ON`、JSONB 编译为 JSON；该 conftest 不作用于 `tests/yootun/`，工具测试文件内按同款自建）；工具层经根 conftest 的 `yootun_client`（真实 FastMCP client）调用，断言 `structuredContent` 键集与错误 envelope。写法参照 `tests/hr_comp_time/test_employees.py`、`tests/yootun/test_workbench_hr_comptime_import.py`。

### 7.1 `tests/hr_comp_time/test_hr_admin_employees.py`

| 用例 | 预期 |
|---|---|
| `normalize_llm_key`：None / 空白 / 全角字符 + 首尾空白 / 普通 | None / None / NFKC 归一后去空白 / 原样 |
| `mask_llm_key` 三档 + None | `sk-live-…` 12+ → `sk-••••••••` + 后 4；8–11 → `••••••••` + 后 4；<8 → 8 个 `•`；None → None |
| `create_employee` 正常 | 行落库、`version=0`、`llm_key` 归一化、审计 `employee.created` 且 `after` 不含 `llmKey` 值（只含 `llmKeySet`） |
| `create_employee` 账号重复 | `IntegrityError` → `ValueError("EMPLOYEE_ACCOUNT_CONFLICT")` |
| `create_employee` Key 重复（不经预检，DB 兜底） | `IntegrityError` → `ValueError("LLM_KEY_CONFLICT")`（不得误报为账号冲突） |
| `create_employee` 角色不存在 | `BusinessError(ROLE_NOT_FOUND)`（预检），`hr_employee` 零新行、零审计行 |
| `constraint_violation_code` | psycopg 形态（`orig.diag.constraint_name`）命中 Key 唯一约束 → `LLM_KEY_CONFLICT`；SQLite 形态：`hr_employee.account` / `hr_employee.llm_key` / `FOREIGN KEY constraint failed` → 账号冲突 / Key 冲突 / `ROLE_NOT_FOUND`；未知约束（如 NOT NULL）→ `None` |
| `precheck_account_and_key` | 同账号 → `BusinessError(EMPLOYEE_ACCOUNT_CONFLICT)`；同 Key（排除自身）→ `BusinessError(LLM_KEY_CONFLICT)`；同 Key 但是自身 → 通过 |
| `update_employee` 字段变化 | 4 个展示字段 + `role_id` 变化写入；`version+1`；审计 before/after 只含变化字段 |
| `update_employee` Key 变化 | `after.llmKeyChanged=True`、`before.llmKeyChanged=False`，**审计 JSON 中不出现任何 Key 字符串** |
| `update_employee` 省略 Key | `llm_key` 不变、不进审计 |
| `update_employee` `clear_llm_key` | `llm_key=None`、`llmKeyChanged` 进审计 |
| `update_employee` 无变化 | 行不动、`version` 不变、无审计行 |
| `update_employee` 版本不符 | `ValueError("CONCURRENT_MODIFICATION")`、零副作用 |
| `update_employee` 角色不存在 | `BusinessError(ROLE_NOT_FOUND)`（预检） |
| 导入不覆盖 | 先 `update_employee` 设 `role_id` / `llm_key`，再跑 `upsert_employees`（同账号、改花名）→ 花名更新、`role_id` / `llm_key` 原样 |
| 归一化闭环 | 带Whitespace的 Key 写入后，`normalize_llm_key(原串)` 可在 `SELECT … WHERE llm_key = :key` 命中 |

### 7.2 `tests/hr_comp_time/test_hr_admin_roles.py`

| 用例 | 预期 |
|---|---|
| `dedupe_workbenches` | `["sysmgmt","wx","wx"]` → `["wx","sysmgmt"]`（按枚举顺序） |
| `create_role` 正常 | 行落库、审计 `role.created` |
| `create_role` code 重复（预检） | `BusinessError(ROLE_CODE_CONFLICT)` |
| `create_role` code 重复（DB 兜底） | `IntegrityError` → `ValueError("ROLE_CODE_CONFLICT")` |
| `constraint_violation_code`（角色映射） | 未知约束 → `None`（不降级为业务码） |
| `update_role` 变化 | 写入 + 审计；无变化 → 不动行 |
| `update_role` 版本不符 | `ValueError("CONCURRENT_MODIFICATION")` |
| `delete_role` 无引用 | 删除 + 审计 `role.deleted`（before 快照、after `{deleted: true}`） |
| `delete_role` 有引用 | `ValueError("ROLE_IN_USE")`、角色仍在 |
| `delete_role` 绕过服务层直接 `db.delete` | sqlite FK（`PRAGMA foreign_keys=ON`）抛 `IntegrityError` |
| `list_roles` | 按 `code` 升序；`employeeCount` 正确；无引用角色计数 0 |
| `resolve_my_workbenches`（本期桩） | 恒 `mode="unrestricted"`、`workbenches=None`、`reason="not_implemented"`，不读库 |

### 7.3 `tests/yootun/test_workbench_hr_admin.py`

| 用例 | 预期 |
|---|---|
| 8 工具 inputSchema / outputSchema | `tools/list` 中 8 工具可见、全部 `domain=yootun-workbench`；inputSchema 顶层 `type=object`（部署闸门口径） |
| `employee_get` 正常 / 不存在 | 出参键集 = §6.2 固定集合（含 `llmKey` 全文、`role` 对象或 null）；不存在 → envelope `EMPLOYEE_NOT_FOUND` |
| `employee_create` 正常 | 出参 = 全文投影**去掉 `llmKey`**（含 `llmKeyMasked`、`llmKeySet`、`role`）；`idempotentReplay=false`；审计行 `employee.created`；`mcp_mutation_records.response_json` 与出参文本均不含入参 Key 串 |
| `employee_create` 键模板三类拒绝 | 前缀不符 / attempt 非 32 位 hex → `INVALID_IDEMPOTENCY_KEY`，不落库、不烧键 |
| `employee_create` 缺 confirm | `CONFIRMATION_REQUIRED` |
| `employee_create` 同键同参重放 | 第二次 `idempotentReplay=true`、库中仍 1 行（已有收据时跳过账号 / Key 路径 A 预检） |
| `employee_create` 同键异参 | `IDEMPOTENCY_CONFLICT` |
| `employee_create` 账号冲突后同键重试 | 第一次 `EMPLOYEE_ACCOUNT_CONFLICT`（可重试、收据删除）；改账号后同键成功 |
| `employee_update` 正常 / 版本不符 / 不存在 | 正常出参；`CONCURRENT_MODIFICATION`；`EMPLOYEE_NOT_FOUND`（预检、不烧键） |
| `employee_update` `llmKey` + `clearLlmKey` 同给 | `VALIDATION_ERROR` |
| `employee_update` 串行 Key 冲突（改成他人已持有的 Key） | envelope `LLM_KEY_CONFLICT`，`mcp_mutation_records` 无该键收据（路径 A，不烧键）；同键改参后重试成功 |
| `role_list` | `items[]` 键集固定；`employeeCount` 正确 |
| `role_create` / `role_update` / `role_delete` 正常 | 出参键集固定；`code` 在 update 中不可改（DTO `extra="forbid"` 抛 `ValidationError`；真实传输层由 FastMCP 以 `-32602` 拒绝未声明参数） |
| `role_create` 同键重放 | 同键同参：首次成功后第二次 `idempotentReplay=true`、库中仍 1 行；同键异参 → `IDEMPOTENCY_CONFLICT`（已有收据时跳过 code 路径 A 预检） |
| `role_delete` 同键重放 | 首次成功后同键再调 → `{deleted: true, idempotentReplay: true}`，不报 `ROLE_NOT_FOUND` |
| `role_delete` 有引用 | `ROLE_IN_USE`，收据删除、同键可重试 |
| `access_my_workbenches` | `{mode:"unrestricted", workbenches:null, reason:"not_implemented", employee:null, role:null}` |
| 审计无 Key | 任意写路径后 `SELECT before, after FROM hr_comp_time_audit_log` 的 JSON 文本 `not contains` 任何入参 Key 串 |
| `employee_list` 增键 | 既有 6 键 + 5 新键；未配置 Key → `llmKeySet=false, llmKeyMasked=null`；有角色 → `roleCode` / `roleName` 正确 |
| 空白入参 | `employee_create` 纯空白账号 / 花名、`role_create` 纯空白名称 → `VALIDATION_ERROR`，不落库、无收据；`employee_create` 纯空格 `idempotencyKey` → `VALIDATION_ERROR`（入参边界），不落库、无收据、无业务审计 |
| 角色不存在（建档） | `employee_create` 的 `roleId` 为随机串 → `ROLE_NOT_FOUND`，不落库、无收据（路径 A） |
| 清单 `versioned` 标记 | 8 个工具的 `YOOTUN_TOOL_MANIFEST[name].versioned` 恰好等于「inputSchema properties 含 `expectedVersion`」 |

### 7.4 W4 计数锁（§6.7）与回归

`test_contract.py` / `test_schema_parity.py` / `test_service_catalog_snapshot.py` 更新后全绿；`tests/hr_comp_time/` 既有测试通过（0097 一处修订见 §4.4；证明 `upsert_employees` 与 `employee_list` 既有键未变）。

### 7.5 Phase 2 可见性解析与角色校验（W10）

`tests/hr_comp_time/test_hr_admin_access.py`（服务层，`hr_session` sqlite；autouse fixture 把网关身份置 `None` 并在 teardown 复位；`_identity(key)` 构造 `McpGatewayIdentity`，`_role` / `_employee` 直接 ORM 落行）：

| 用例 | 预期 |
|---|---|
| `test_no_identity_returns_no_identity` | 无身份 → `("restricted", (), "no_identity")` |
| `test_unknown_key_with_zero_configured_keys_provisions_unrestricted` | 库内零 Key + 未命中 → `("unrestricted", None, "provisioning")` |
| `test_unknown_key_after_first_key_is_strict` | 库内已有 1 个 Key + 未命中 → `("restricted", (), "key_not_found")`（D7） |
| `test_matching_employee_without_role_returns_no_role` | 命中、`role_id` 为空 → `no_role` + `employee` |
| `test_matching_employee_with_role_returns_ok` | 命中、有角色 → `ok` + `("wx","sysmgmt","hr")` + `employee` + `role{code,name}` |
| `test_fullwidth_key_is_normalized_before_lookup` | 全角带空白的 Key 经 NFKC + strip 后命中 |
| `test_unknown_workbench_values_are_filtered_and_deduped` | `["sysmgmt","unknown","wx","sysmgmt","hr"]` → `("sysmgmt","wx","hr")` |
| `test_can_manage_sysmgmt_truth_table` | unrestricted 放行；含 `sysmgmt` 放行；`no_identity` 与 `("wx",)` 拒绝 |
| `test_require_sysmgmt_rejects_forbidden_cases[no_identity / key_not_found / no_role / without_sysmgmt]` | 抛 `BusinessError`，`error_code == "SYSMGMT_FORBIDDEN"`、`message == "无权访问系统管理。"` |
| `test_require_sysmgmt_allows_bootstrap` | 零 Key 库放行，返回 provisioning 解析结果 |
| `test_require_sysmgmt_allows_role_with_sysmgmt` | 含 `sysmgmt` 的角色放行并返回解析结果 |

`tests/hr_comp_time/test_hr_admin_roles.py`：删除 `test_access_resolution_is_stubbed_without_database_read`（断言桩 `not_implemented` 与「不读库」，与 Phase 2 行为冲突），其余用例不动。

`tests/yootun/test_workbench_hr_admin_access.py`（工具层，真实 FastMCP client；autouse fixture 预置 `sysadmin` 角色（5 个工作台）+ 持 `ADMIN_KEY` 的 `SYSADMIN` 员工，并 monkeypatch `hr_access_service.current_gateway_identity` 返回管理员身份；`_counts` 同时取 `hr_employee` / `hr_role` / `hr_comp_time_audit_log` / `mcp_mutation_records` 四表计数）：

| 用例 | 预期 |
|---|---|
| `test_protected_tools_require_sysmgmt[7 工具 × no_sysmgmt / no_identity / key_not_found]` | 21 个参数化用例：`error.code == "SYSMGMT_FORBIDDEN"`、`retryable is False`、四表计数与调用前相等（无落库 / 无收据 / 无审计行） |
| `test_protected_tools_allow_bootstrap[7 工具]` | 删除预置管理员使库内零 Key，换未命中 Key 调用：`error.code != "SYSMGMT_FORBIDDEN"`（各自走正常业务路径） |
| `test_replay_is_reauthorized_after_role_loses_sysmgmt` | 管理员 `employee_create` 成功 → 角色改为 `["wx"]` → 同幂等键重放返回 `SYSMGMT_FORBIDDEN`（不返回历史收据） |
| `test_access_my_workbenches_returns_restricted_ok_for_admin` | `mode=restricted`、五工作台、`reason=ok`、`employee.account=SYSADMIN`、`role.code=sysadmin` |
| `test_access_my_workbenches_without_identity` | 整体等于 `{restricted, [], no_identity, null, null}` |
| `test_employee_list_remains_available_without_sysmgmt` | 角色去掉 `sysmgmt` 后 `employee_list` 仍成功且含预置管理员 |

`tests/yootun/test_workbench_hr_admin.py`：同名 autouse 管理员身份夹具；既有计数断言只排除预置行（`HrEmployee.account != "SYSADMIN"`、`HrRole.code != "sysadmin"`、`account == "E001"`），强度不减弱；`role_list` 期望 `["alpha","sysadmin","zeta"]` / `[2,1,0]`、`employee_list` 期望 3 行并按账号取行；`test_access_my_workbenches_is_current_stub` 改名为 `test_access_my_workbenches_resolves_admin_identity` 并改断言为管理员解析结果。

## 8. yootun-agent：`@yootun/dsh-workbench-access`（W5）

目录 `yootun/plugins/dsh-workbench-access/`。两半：Host（`src/index.ts` + `src/route.ts`）与 client（`src/client/index.ts` + `src/client/service.ts` + `src/client/api.ts`）。client 半**零 Cordis 依赖**（`inject: []`）：服务在 `apply()` 同步 provide，不依赖加载顺序。

### 8.1 `package.json`

```json
{
  "name": "@yootun/dsh-workbench-access",
  "description": "yootun 工作台可见性基础设施：Host 同源路由解析当前 Key 可见的工作台集合，client 以 ctx.yootunWorkbenchAccess 服务把各工作台的注册寿命绑定到该集合（fail-open）",
  "version": "0.2.2-rc.5",
  "type": "module",
  "main": "lib/index.js",
  "types": "lib/types/index.d.ts",
  "exports": {
    ".": { "types": "./lib/types/index.d.ts", "default": "./lib/index.js" },
    "./client": { "types": "./lib/types/client/index.d.ts", "default": "./lib/client.js" },
    "./src/*": "./src/*",
    "./package.json": "./package.json"
  },
  "files": ["lib/index.js", "lib/client.js", "lib/types/**/*.d.ts", "lib/types/**/*.d.ts.map", "lib/**/*.js.map", "src"],
  "scripts": {
    "build": "tsc -p tsconfig.json && tsdown && node ../../scripts/verify-plugin-runtime-bundle.mjs",
    "test": "node --test tests/route.test.ts tests/service.test.ts"
  },
  "license": "MIT",
  "peerDependencies": {
    "@deepseek-ai/cordis": "workspace:~",
    "@yootun/dsh-workbench-host-kit": "workspace:*",
    "@yootun/dsh-workbench-mcp": "workspace:*"
  },
  "dependencies": { "@yootun/dsh-client-ui-kit": "workspace:*" },
  "devDependencies": {
    "@deepseek-ai/cordis": "workspace:~",
    "@deepseek-ai/dsh-host-webserver": "workspace:*",
    "@yootun/dsh-client-ui-kit": "workspace:*",
    "@yootun/dsh-workbench-host-kit": "workspace:*",
    "@yootun/dsh-workbench-mcp": "workspace:*",
    "tsdown": "^0.22.2",
    "typescript": "^5.9.3"
  },
  "dsh": { "client": { "inject": [], "platform": "web" } }
}
```

`tsconfig.json` 与 `tsdown.config.ts` 照抄 `packages/dsh-client-ui-access/`（`extends ../../../tsconfig.base.client.json`，`references` 只保留 `vendor/cordis`、`vendor/schemastery`、`packages/host/webserver`；`tsdown` = `clientBundle(import.meta.dirname, ['lib/types/index.js'])`）。

### 8.2 `src/types.ts`（两半共用，纯类型 + 常量，无运行时状态）

```ts
/** 工作台 id：与 tools `HrWorkbenchId` 字面量逐一对应（契约测试锁定 5 值与顺序）。 */
export type WorkbenchId = 'wx' | 'xhs' | 'douyin' | 'hr' | 'sysmgmt'
export const WORKBENCH_IDS: readonly WorkbenchId[] = Object.freeze(['wx', 'xhs', 'douyin', 'hr', 'sysmgmt'])

export type AccessStatus = 'unknown' | 'unrestricted' | 'restricted' | 'unavailable'
export interface WorkbenchAccessState {
  readonly status: AccessStatus
  /** restricted 时为集合（可为空）；其余 null。 */
  readonly allowed: readonly WorkbenchId[] | null
  readonly reason: string | null
}
/** Host `resolve` 的成功载荷（服务端出参原样透传）。 */
export interface AccessResolution {
  readonly mode: 'unrestricted' | 'restricted' | 'unavailable'
  readonly workbenches: readonly WorkbenchId[] | null
  readonly reason: string
  readonly employee?: { employeeId: string; account: string; displayName: string } | null
  readonly role?: { code: string; name: string } | null
}
```

### 8.3 `src/route.ts`（Host）

```ts
/**
 * `POST /api/desktop/yootun/workbench-access` 单 action `resolve`：调 Workbench MCP 的
 * `workbench_hr_access_my_workbenches`，把服务端出参透传给 client；工具未广播 / 未激活 →
 * unrestricted；传输失败 → unavailable（client 沿用上次 known）。信任判定与体上限复用
 * host-kit。响应恒 200（拒绝按 kit 口径 403 / 405）。
 */
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@yootun/dsh-workbench-mcp'
import { permitted, readJsonBody, sendJson, type RouteRequest, type RouteResponse } from '@yootun/dsh-workbench-host-kit'
import type { AccessResolution } from './types.ts'

export const ROUTE_PATH = '/api/desktop/yootun/workbench-access'
export const ACTION = 'resolve'
export const TOOL = 'workbench_hr_access_my_workbenches'
const MAX_BODY_BYTES = 64 * 1024

export interface AccessFace {
  callTool(caller: 'workbench-access', domain: 'hr', name: string, args: unknown, signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }>
}

/** 连接器错误码 → 载荷（§2.2）。 */
function resolutionOfError(code: unknown): AccessResolution {
  const name = typeof code === 'string' ? code : ''
  if (name === 'workbench_tool_unavailable' || name === 'workbench_not_activated' || name === 'workbench_tool_denied') {
    return { mode: 'unrestricted', workbenches: null, reason: name }
  }
  return { mode: 'unavailable', workbenches: null, reason: name === '' ? 'transport_error' : name }
}

function readResolution(payload: unknown): AccessResolution {
  if (payload === null || typeof payload !== 'object') return resolutionOfError('bad_payload')
  const record = payload as Record<string, unknown>
  const mode = record.mode
  if (mode !== 'unrestricted' && mode !== 'restricted') return resolutionOfError('bad_payload')
  const list = Array.isArray(record.workbenches) ? record.workbenches.filter((v): v is string => typeof v === 'string') : null
  return {
    mode,
    workbenches: list,
    reason: typeof record.reason === 'string' ? record.reason : '',
    employee: record.employee && typeof record.employee === 'object' ? record.employee as AccessResolution['employee'] : null,
    role: record.role && typeof record.role === 'object' ? record.role as AccessResolution['role'] : null,
  }
}

export function createAccessRouteHandler(origin: () => string, face: AccessFace): (req: RouteRequest, res: RouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { status: 'error', reason: 'method_not_allowed' }); return }
    if (!permitted(req, origin())) { sendJson(res, 403, { status: 'error', reason: 'forbidden' }); return }
    const body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES }).catch(() => null)
    if (body === null) { sendJson(res, 400, { status: 'error', reason: 'bad_request' }); return }
    if (body.action !== ACTION) { sendJson(res, 400, { status: 'error', reason: 'unknown_action' }); return }
    let resolution: AccessResolution
    try {
      const outcome = await face.callTool('workbench-access', 'hr', TOOL, {})
      resolution = readResolution(outcome.structuredContent)
    } catch (error: unknown) {
      resolution = resolutionOfError((error as { code?: unknown }).code)
    }
    sendJson(res, 200, { status: 'ready', data: resolution })
  }
}
```

W5 实施修订：`readJsonBody` 用 `.catch(() => null)` 收敛而不是空 `catch`（仓库空 catch 门禁）；`readResolution` 对 `workbenches` 按 `WORKBENCH_IDS` 过滤，保证集合元素属于封闭枚举。

### 8.4 `src/index.ts`（Host 插件入口；与 HR `index.ts` 同构）

```ts
/**
 * yootun 工作台可见性基础设施 Host 半：注册 `POST /api/desktop/yootun/workbench-access`（单 action
 * `resolve`），经共享 Workbench MCP 连接器（caller `workbench-access`、domain `hr`）调
 * `workbench_hr_access_my_workbenches`。不持有业务状态；Cookie / 本地路径 / Key 不进日志。
 * @module @yootun/dsh-workbench-access
 */
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@yootun/dsh-workbench-mcp'
import type { RouteRequest, RouteResponse } from '@yootun/dsh-workbench-host-kit'
import { createAccessRouteHandler, ROUTE_PATH, type AccessFace } from './route.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-workbench-access'
/** Host services required before the route registers. */
export const inject = ['webServer', 'yootunWorkbench']

export interface AccessHostContext {
  webServer: {
    register(input: { kind: 'exact'; path: string; handler: (req: RouteRequest, res: RouteResponse) => Promise<void> }): { dispose(): void }
    getOrigin(): string
  }
  yootunWorkbench: AccessFace
  effect(fn: () => unknown, name?: string): unknown
}

export function apply(ctx: AccessHostContext): void {
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: ROUTE_PATH, handler: createAccessRouteHandler(() => ctx.webServer.getOrigin(), ctx.yootunWorkbench) }),
    'yootun-workbench-access: route',
  )
}

export { ACTION, ROUTE_PATH, TOOL, createAccessRouteHandler, type AccessFace, type AccessResolution } from './route.ts'
export type { WorkbenchAccessState, WorkbenchId } from './types.ts'
export type { WorkbenchAccessService } from './client/service.ts'
```

### 8.5 `src/client/api.ts`

```ts
/** 同源 Host action 调用器（kit 统一实现；30 秒缺省预算足够）。 */
import { createHostAction, type HostResponse } from '@yootun/dsh-client-ui-kit/src/host-action.ts'
export const HOST_PATH = '/api/desktop/yootun/workbench-access'
export type { HostResponse }
export const hostAction = createHostAction(HOST_PATH)
```

### 8.6 `src/client/service.ts`（纯逻辑：状态归约 + `whileAllowed`，无 React / DOM）

```ts
/**
 * 可见性状态机（§2.2）：unknown → unrestricted / restricted / unavailable。
 * `isAllowed` 的 fail-open 口径：unknown / unrestricted / unavailable（无快照）恒 true；
 * restricted 按 allowed 集合；unavailable 沿用上次 known 的 allowed。
 */
import type { AccessResolution, WorkbenchAccessState, WorkbenchId } from '../types.ts'

export const INITIAL_STATE: WorkbenchAccessState = Object.freeze({ status: 'unknown', allowed: null, reason: null })

export function reduce(current: WorkbenchAccessState, next: AccessResolution): WorkbenchAccessState {
  if (next.mode === 'restricted') {
    return { status: 'restricted', allowed: Object.freeze([...next.workbenches ?? []]), reason: next.reason }
  }
  if (next.mode === 'unrestricted') return { status: 'unrestricted', allowed: null, reason: next.reason }
  // unavailable：沿用上次 known（restricted 的集合）；否则无快照 → null（client 视为全部可见）
  return { status: 'unavailable', allowed: current.status === 'restricted' ? current.allowed : current.status === 'unavailable' ? current.allowed : null, reason: next.reason }
}

export function isAllowed(state: WorkbenchAccessState, id: WorkbenchId): boolean {
  if (state.status !== 'restricted' && !(state.status === 'unavailable' && state.allowed !== null)) return true
  return state.allowed?.includes(id) ?? true
}

/** HostObservable 形状（与官方 slots 的 HostObservable 结构兼容，不导入官方包）。 */
export interface AccessObservable { getSnapshot(): WorkbenchAccessState; subscribe(listener: () => void): () => void }

export interface WorkbenchAccessService {
  readonly state: AccessObservable
  refresh(): Promise<void>
  isAllowed(id: WorkbenchId): boolean
  whileAllowed(id: WorkbenchId, register: () => () => void): () => void
}

/**
 * 注册寿命绑定 `isAllowed(id)`（`whileServed` 同构）：允许且未注册 → register()；变禁止 → dispose；
 * 退订时 dispose 在途注册。首次同步执行：unknown 即注册，无闪烁。
 */
export function whileAllowed(state: AccessObservable, allowedOf: (id: WorkbenchId) => boolean, id: WorkbenchId, register: () => () => void): () => void {
  let dispose: (() => void) | undefined
  const sync = (): void => {
    if (allowedOf(id)) {
      if (dispose === undefined) dispose = register()
    } else if (dispose !== undefined) {
      dispose()
      dispose = undefined
    }
  }
  const unsubscribe = state.subscribe(sync)
  sync()
  return () => { unsubscribe(); dispose?.(); dispose = undefined }
}

/** 组装服务（client 半 apply 调用）：store + fetch + 四个方法。 */
export function createAccessService(fetchResolution: () => Promise<AccessResolution>, onUnavailable: (reason: string) => void): WorkbenchAccessService {
  let current: WorkbenchAccessState = INITIAL_STATE
  const listeners = new Set<() => void>()
  const emit = (): void => { for (const listener of listeners) listener() }
  const state: AccessObservable = {
    getSnapshot: () => current,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const allowedOf = (id: WorkbenchId): boolean => isAllowed(current, id)
  return {
    state,
    async refresh(): Promise<void> {
      let next: AccessResolution
      try { next = await fetchResolution() } catch (error: unknown) {
        onUnavailable((error as { code?: unknown }).code === 'host_unreachable' ? 'host_unreachable' : 'transport_error')
        next = { mode: 'unavailable', workbenches: null, reason: 'host_unreachable' }
      }
      const reduced = reduce(current, next)
      if (reduced.status === current.status && reduced.allowed === current.allowed && reduced.reason === current.reason) return
      current = reduced
      emit()
    },
    isAllowed: allowedOf,
    whileAllowed: (id, register) => whileAllowed(state, allowedOf, id, register),
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 工作台可见性服务（本插件 client 半 provide）。 */
    yootunWorkbenchAccess: WorkbenchAccessService
  }
}
```

### 8.7 `src/client/index.ts`

```ts
/** client 半：provide `ctx.yootunWorkbenchAccess` 并启动一次解析。`inject: []` 是刻意的（§8 引言）。 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { hostAction } from './api.ts'
import { createAccessService } from './service.ts'
import type { AccessResolution } from '../types.ts'

export const inject: readonly string[] = []
export const name = 'yootun-workbench-access'

export function apply(ctx: ClientContext): void {
  const service = createAccessService(
    async () => {
      const response = await hostAction('resolve')
      const data = response.data as AccessResolution
      return data.mode === 'unavailable' ? { mode: 'unavailable', workbenches: null, reason: 'unavailable' } : data
    },
    () => undefined,  // 可选：ctx.logger 不在 inject 内，本期不记录
  )
  ctx.effect(() => ctx.reflect.provide('yootunWorkbenchAccess', service), 'yootun-workbench-access: service')
  void service.refresh()
}
export type { AccessResolution, WorkbenchAccessState, WorkbenchId } from '../types.ts'
export type { WorkbenchAccessService } from './service.ts'
export { WORKBENCH_IDS } from '../types.ts'
```

### 8.8 测试清单

`tests/route.test.ts`（`node --test`，假 face + `fakeRes`，写法对照 HR `host.test.ts`）：非 POST → 405；非 loopback / 跨站 → 403；`action` 非 `resolve` → 400；face 返回 unrestricted / restricted（含空集）/ 未广播（`workbench_tool_unavailable`）/ 未激活 / 超时 → 载荷分别为对应 mode；体超 64KB → 400。

`tests/service.test.ts`：`reduce` 四态（含 unavailable 沿用 restricted 集合、首次 unavailable → allowed null）；`isAllowed` fail-open 口径（unknown / unrestricted / unavailable 无快照恒 true；restricted 按集合；unavailable 有快照按快照）；`whileAllowed`：首次同步注册、变禁止 dispose、再变允许重新注册、退订 dispose 在途、重复退订无副作用；`refresh`：失败 → unavailable 且沿用、成功相同状态不通知订阅者、变化通知。

## 9. yootun-agent：`@yootun/dsh-sysmgmt-workbench`（W6–W7）

目录 `yootun/plugins/dsh-sysmgmt-workbench/`。与 `dsh-hr-workbench` 逐文件同构：Host 半纯转发、无本地业务状态；写 action 的 `confirm` 由 Host 固定补 `true`；幂等键由浏览器生成、Host 按模板校验后透传。

### 9.1 包骨架

| 文件 | 内容 |
|---|---|
| `package.json` | 照抄 `dsh-hr-workbench/package.json`，改：`name` → `@yootun/dsh-sysmgmt-workbench`、`description`、`version` `0.1.0`；`dependencies` 加 `@yootun/dsh-workbench-access: workspace:*`；`peerDependencies` 同 HR（cordis / host-kit / workbench-mcp）；`devDependencies` 同 HR（含 `@testing-library/react`、`jsdom`、`react`、`vitest`、`@yootun/dsh-client-ui-kit`）+ `@yootun/dsh-workbench-access`；`dsh.client.inject` 同 HR 五项（locale / ui-layout / ui-renderer / ui-sidebar / ui-slots），`platform: web`；`scripts.test` = `node --test tests/host.test.ts && vitest run`；`scripts.build` 同 HR（含 `verify-bundle-stylesheets.mjs` 与 `verify-plugin-runtime-bundle.mjs`） |
| `tsconfig.json` | 照抄 HR（`extends ../../../tsconfig.base.client.json`，references 同 HR；`@yootun/*` 包经 node_modules symlink 解析 lib/types，不进 references） |
| `tsdown.config.ts` | `clientBundle(import.meta.dirname, ['lib/types/index.js'])` |
| `vitest.config.ts` | 照抄 HR（primitives shim 别名、jsdom、`tests/client/**/*.test.{ts,tsx}`） |
| `tests/primitives-shim.ts` | 照抄 HR 并追加 `export { Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Checkbox.tsx'`、`export { Menu } …`（HR 已有 Menu / Modal / Input / Tag / Button / SegmentedTabs / StateDot / Toast） |
| `src/css-modules.d.ts` | 照抄 HR |
| `tests/client/verify-bundle-stylesheets.mjs` | 照抄 HR（包名改为本包） |

W6 实施修订（Host-only 中间形态）：W6 只落地 Host 半，`tsconfig.json` 继承 `tsconfig.base.json`（references 仅 cordis / schemastery / host-webserver），`tsdown.config.ts` 为单入口 `src/index.ts` 的 node ESM bundle（与 `dsh-workbench-mcp` 同构），`package.json` 不声明 `./client` 导出、`dsh.client`、vitest 与 `@yootun/dsh-workbench-access`，`scripts.test` 只有 `node --test tests/host.test.ts`；W7 再切换为本表的双半形态。

### 9.2 `src/errors.ts`（全文；码表 = §6.8 服务端码 + 本地码）

```ts
/**
 * 稳定错误模型（sysmgmt-workbench 实施单 §6.8 / §9.2）：路由响应只允许出现本表码值。
 * 服务端业务码为 Workbench envelope `error.code` 白名单；连接器传输失败收敛为
 * TIMEOUT / NETWORK，其余收敛为 INTERNAL_ERROR——原始错误与传输细节不透传，
 * 日志与响应不得出现 Authorization、Cookie、本地路径、上游原文、LLM Key。
 * @module
 */

/** 服务端 HR 域管理码（workbench_hr_* envelope）。 */
const SERVER_SYSMGMT_ERROR_CODE_VALUES = [
  'EMPLOYEE_NOT_FOUND', 'EMPLOYEE_ACCOUNT_CONFLICT', 'LLM_KEY_CONFLICT',
  'ROLE_NOT_FOUND', 'ROLE_CODE_CONFLICT', 'ROLE_IN_USE',
  'CONCURRENT_MODIFICATION', 'VALIDATION_ERROR',
  'INVALID_IDEMPOTENCY_KEY', 'IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_IN_PROGRESS', 'IDEMPOTENCY_OUTCOME_UNKNOWN',
  'CONFIRMATION_REQUIRED',
  'INTERNAL_ERROR', 'TIMEOUT', 'NETWORK',
] as const
export const SERVER_SYSMGMT_ERROR_CODES = Object.freeze([...SERVER_SYSMGMT_ERROR_CODE_VALUES])

/** 本域（设备端）稳定码：路由层 + 调用缝拒绝。 */
const LOCAL_ERROR_CODE_VALUES = [
  'SYSMGMT_ROUTE_UNKNOWN_ACTION', 'SYSMGMT_ROUTE_INVALID_REQUEST', 'SYSMGMT_ROUTE_PAYLOAD_TOO_LARGE', 'SYSMGMT_ROUTE_REFUSED',
  'SYSMGMT_TOOL_UNAVAILABLE',
  'host_unreachable',
] as const
export const LOCAL_ERROR_CODES = Object.freeze([...LOCAL_ERROR_CODE_VALUES])
export const STABLE_ERROR_CODES = Object.freeze([...new Set([...SERVER_SYSMGMT_ERROR_CODES, ...LOCAL_ERROR_CODE_VALUES])])
export type StableErrorCode = typeof STABLE_ERROR_CODES[number]
export const SERVER_ERROR_CODES = SERVER_SYSMGMT_ERROR_CODES

export class SysmgmtError extends Error {
  readonly code: StableErrorCode
  declare readonly detail?: string
  constructor(code: StableErrorCode, message: string, detail?: string) {
    super(message); this.name = 'SysmgmtError'; this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

export function serverCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const payload = (error as { payload?: unknown }).payload
  if (typeof payload !== 'object' || payload === null) return undefined
  const nested = (payload as { error?: { code?: unknown } }).error
  const code = typeof nested === 'object' && nested !== null ? nested.code : (payload as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

export function safeCode(error: unknown): StableErrorCode {
  if (error instanceof SysmgmtError) return error.code
  if (error instanceof Error && error.name === 'WorkbenchMcpError') {
    const server = serverCodeOf(error)
    if (server !== undefined) return stableOr(server)
    const code = (error as Error & { code?: unknown }).code
    if (code === 'workbench_call_timeout') return 'TIMEOUT'
    if (code === 'workbench_network_error') return 'NETWORK'
    return 'INTERNAL_ERROR'
  }
  const server = serverCodeOf(error)
  if (server !== undefined) return stableOr(server)
  return 'INTERNAL_ERROR'
}

export function isStableCode(value: string): value is StableErrorCode {
  return (STABLE_ERROR_CODES as readonly string[]).includes(value)
}
export function stableOr(code: string, fallback: StableErrorCode = 'INTERNAL_ERROR'): StableErrorCode {
  return (STABLE_ERROR_CODES as readonly string[]).includes(code) ? code as StableErrorCode : fallback
}
```

### 9.3 `src/workbench.ts`

```ts
/** Workbench 面调用缝：caller 固定 `sysmgmt-workbench`、domain 固定 `hr`。 */
import { SysmgmtError } from './errors.ts'
export interface SysmgmtWorkbenchFace {
  callTool(caller: 'sysmgmt-workbench', domain: 'hr', name: string, args: unknown, signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }>
}
export const SYSMGMT_CALLER = 'sysmgmt-workbench' as const
export function createWorkbenchCaller(face: SysmgmtWorkbenchFace): (tool: string, args: Record<string, unknown>) => Promise<{ structuredContent: unknown; content: unknown }> {
  return async (tool, args) => {
    if (!tool.startsWith('workbench_hr_')) throw new SysmgmtError('SYSMGMT_TOOL_UNAVAILABLE', `tool "${tool}" is outside the hr group`)
    return face.callTool(SYSMGMT_CALLER, 'hr', tool, args)
  }
}
```

### 9.4 `src/route.ts`（全文；相对 HR 的差异：码前缀、`stringList` 字段种类、8 action）

```ts
/** 同源路由：`/api/desktop/yootun/sysmgmt-workbench`，8 action 显式 allowlist（与 workbench_hr_* 工具 1:1）。 */
import { createActionRoute, sendJson, type ActionHandler as KitActionHandler, type HandlerPayload as KitHandlerPayload, type RouteRequest, type RouteResponse } from '@yootun/dsh-workbench-host-kit'
import { STABLE_ERROR_CODES, SysmgmtError, safeCode, type StableErrorCode } from './errors.ts'

export const ROUTE_PATH = '/api/desktop/yootun/sysmgmt-workbench'
/** 本页无文件上传；64KB 足够（llmKey ≤512）。 */
export const MAX_BODY_BYTES = 64 * 1024

export type FieldKind = 'string' | 'boolean' | 'integer' | 'stringList'
export interface ActionSchema {
  fields: Readonly<Record<string, FieldKind>>
  required?: readonly string[]
  limits?: Readonly<Record<string, number>>
  enums?: Readonly<Record<string, readonly string[]>>
  ranges?: Readonly<Record<string, { min?: number; max?: number }>>
}

/** 工作台 id 封闭枚举（与 tools HrWorkbenchId 逐一对应）。 */
export const WORKBENCH_IDS: readonly string[] = Object.freeze(['wx', 'xhs', 'douyin', 'hr', 'sysmgmt'])
export const ROLE_CODE_PATTERN = /^[a-z][a-z0-9_]{1,63}$/u

const EMPLOYEE_WRITE_FIELDS = {
  displayName: 'string', realName: 'string', department: 'string', departmentPath: 'string', roleId: 'string',
} as const
const EMPLOYEE_WRITE_LIMITS = { displayName: 128, realName: 128, department: 128, departmentPath: 256, roleId: 64, llmKey: 512, idempotencyKey: 128 } as const
const ROLE_WRITE_FIELDS = { name: 'string', workbenches: 'stringList', description: 'string' } as const
const ROLE_WRITE_LIMITS = { name: 128, description: 256, idempotencyKey: 128 } as const
const ROLE_WRITE_ENUMS = { workbenches: WORKBENCH_IDS } as const

export const ACTION_SCHEMAS: Readonly<Record<string, ActionSchema>> = Object.freeze({
  'employee.list': { fields: { search: 'string' } },
  'employee.get': { required: ['employeeId'], fields: { employeeId: 'string' }, limits: { employeeId: 64 } },
  'employee.create': {
    required: ['account', 'displayName', 'idempotencyKey'],
    fields: { account: 'string', ...EMPLOYEE_WRITE_FIELDS, llmKey: 'string', idempotencyKey: 'string' },
    limits: { account: 128, ...EMPLOYEE_WRITE_LIMITS },
  },
  'employee.update': {
    required: ['employeeId', 'expectedVersion', 'displayName', 'idempotencyKey'],
    fields: { employeeId: 'string', expectedVersion: 'integer', ...EMPLOYEE_WRITE_FIELDS, llmKey: 'string', clearLlmKey: 'boolean', idempotencyKey: 'string' },
    limits: { employeeId: 64, ...EMPLOYEE_WRITE_LIMITS },
    ranges: { expectedVersion: { min: 0, max: Number.MAX_SAFE_INTEGER } },
  },
  'role.list': { fields: {} },
  'role.create': {
    required: ['code', 'name', 'workbenches', 'idempotencyKey'],
    fields: { code: 'string', ...ROLE_WRITE_FIELDS, idempotencyKey: 'string' },
    limits: { code: 64, ...ROLE_WRITE_LIMITS },
    enums: { ...ROLE_WRITE_ENUMS, code: [] as readonly string[] },  // code 的正则校验在下方 validate 内单独做
    ranges: { workbenches: { max: 5 } },
  },
  'role.update': {
    required: ['roleId', 'expectedVersion', 'name', 'workbenches', 'idempotencyKey'],
    fields: { roleId: 'string', expectedVersion: 'integer', ...ROLE_WRITE_FIELDS, idempotencyKey: 'string' },
    limits: { roleId: 64, ...ROLE_WRITE_LIMITS },
    enums: ROLE_WRITE_ENUMS,
    ranges: { expectedVersion: { min: 0, max: Number.MAX_SAFE_INTEGER }, workbenches: { max: 5 } },
  },
  'role.delete': { required: ['roleId', 'expectedVersion', 'idempotencyKey'], fields: { roleId: 'string', expectedVersion: 'integer', idempotencyKey: 'string' }, limits: { roleId: 64, idempotencyKey: 128 }, ranges: { expectedVersion: { min: 0, max: Number.MAX_SAFE_INTEGER } } },
})

export type ActionArgs = Record<string, string | string[] | boolean | number | undefined>
export type HandlerPayload = KitHandlerPayload<'ready', StableErrorCode>
export type ActionHandler = KitActionHandler<'ready', StableErrorCode, ActionArgs>
export type ActionToolBinding = { kind: 'remote'; domain: 'hr'; tools: readonly [string] }

/** action → 工具（host 测试对账）。 */
export const ACTION_TOOL_MAP: Readonly<Record<string, ActionToolBinding>> = Object.freeze({
  'employee.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_employee_list'] },
  'employee.get': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_employee_get'] },
  'employee.create': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_employee_create'] },
  'employee.update': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_employee_update'] },
  'role.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_role_list'] },
  'role.create': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_role_create'] },
  'role.update': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_role_update'] },
  'role.delete': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_role_delete'] },
})

/** 校验：HR 的 string / boolean / integer 三种照抄，新增 stringList（去重、枚举、上限）；code 正则单独校验。 */
export function validateActionArgs(action: string, body: Record<string, unknown>): ActionArgs {
  const schema = ACTION_SCHEMAS[action]
  if (schema === undefined) throw new SysmgmtError('SYSMGMT_ROUTE_UNKNOWN_ACTION', `unknown action ${action}`)
  for (const key of Object.keys(body)) {
    if (key === 'action') continue
    if (!(key in schema.fields)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `unknown field "${key}" for ${action}`)
  }
  for (const key of schema.required ?? []) {
    const value = body[key]
    const isString = schema.fields[key] === 'string'
    const isList = schema.fields[key] === 'stringList'
    if (value === undefined || value === null || (isString && (typeof value !== 'string' || value.trim() === '')) || (isList && !Array.isArray(value))) {
      throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `missing required field "${key}" for ${action}`)
    }
  }
  const args: ActionArgs = {}
  for (const [key, kind] of Object.entries(schema.fields)) {
    const value = body[key]
    if (value === undefined || value === null) continue
    if (kind === 'boolean') {
      if (typeof value !== 'boolean') throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" must be boolean`)
      args[key] = value; continue
    }
    if (kind === 'integer') {
      const num = typeof value === 'number' ? value : typeof value === 'string' && /^[0-9]+$/u.test(value.trim()) ? Number(value.trim()) : Number.NaN
      if (!Number.isInteger(num)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" must be an integer`)
      const range = schema.ranges?.[key]
      if (num < (range?.min ?? 0) || num > (range?.max ?? Number.MAX_SAFE_INTEGER)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" out of range`)
      args[key] = num; continue
    }
    if (kind === 'stringList') {
      if (!Array.isArray(value)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" must be an array`)
      const allowed = schema.enums?.[key]
      const seen = new Set<string>()
      const out: string[] = []
      for (const item of value) {
        if (typeof item !== 'string') throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" items must be strings`)
        const text = item.trim()
        if (text === '') continue
        if (allowed !== undefined && !allowed.includes(text)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" has a value outside the enum`)
        if (!seen.has(text)) { seen.add(text); out.push(text) }
      }
      const max = schema.ranges?.[key]?.max
      if (max !== undefined && out.length > max) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" has too many items`)
      args[key] = out; continue
    }
    if (typeof value !== 'string') throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" must be a string`)
    const text = value.trim()
    if (text === '') continue
    const limit = schema.limits?.[key] ?? 128
    if (text.length > limit) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" exceeds ${String(limit)} characters`)
    const allowed = schema.enums?.[key]
    if (allowed !== undefined && allowed.length > 0 && !allowed.includes(text)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" is not an allowed value`)
    if (key === 'code' && !ROLE_CODE_PATTERN.test(text)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', 'field "code" must match ^[a-z][a-z0-9_]{1,63}$')
    args[key] = text
  }
  return args
}

function safeMessage(error: unknown): string | undefined {
  if (!(error instanceof SysmgmtError)) return undefined
  const detail = error.detail
  if (typeof detail !== 'string') return undefined
  const text = detail.trim()
  return text === '' ? undefined : text.length > 512 ? text.slice(0, 512) : text
}

export function createRouteHandler(expectedOrigin: () => string, handlers: Readonly<Record<string, ActionHandler>>): (req: RouteRequest, res: RouteResponse) => Promise<void> {
  return createActionRoute<'ready', StableErrorCode, ActionArgs>({
    expectedOrigin, actionSchemas: ACTION_SCHEMAS, validate: validateActionArgs, handlers,
    codes: { invalidRequest: 'SYSMGMT_ROUTE_INVALID_REQUEST', payloadTooLarge: 'SYSMGMT_ROUTE_PAYLOAD_TOO_LARGE', routeCodePrefix: 'SYSMGMT_ROUTE' },
    safeCode, isStableCode: (code): code is StableErrorCode => (STABLE_ERROR_CODES as readonly string[]).includes(code), safeMessage, maxBodyBytes: MAX_BODY_BYTES,
  })
}
export { sendJson, type RouteRequest, type RouteResponse }
```

（`ranges` 的 `min` 缺省取 0，以允许 `expectedVersion=0`。）

### 9.5 `src/handlers.ts`（全文）

```ts
/** Host action 实现：参数校验（route 层）→ Workbench caller → MCP 错误信封收敛为 reason 白名单。5 个写 action 在此补 confirm=true 与幂等键模板校验。 */
import { SysmgmtError, stableOr, SERVER_ERROR_CODES, type StableErrorCode } from './errors.ts'
import { ACTION_TOOL_MAP, type ActionArgs, type ActionHandler, type HandlerPayload } from './route.ts'
import { createWorkbenchCaller, type SysmgmtWorkbenchFace } from './workbench.ts'

export interface SysmgmtHandlerDeps { callTool: (tool: string, args: Record<string, unknown>) => Promise<{ structuredContent: unknown; content: unknown }> }
export function createSysmgmtHostDeps(options: { face: SysmgmtWorkbenchFace }): SysmgmtHandlerDeps { return { callTool: createWorkbenchCaller(options.face) } }

/** 32 位小写 hex attempt（浏览器生成；此处仅常量与校验）。 */
export const ATTEMPT_PATTERN = /^[0-9a-f]{32}$/u
export const employeeCreateKey = (attempt: string): string => `hr:admin:employee-create:${attempt}`
export const employeeUpdateKey = (employeeId: string, attempt: string): string => `hr:admin:employee:${employeeId}:${attempt}`
export const roleCreateKey = (attempt: string): string => `hr:admin:role-create:${attempt}`
export const roleTargetKey = (roleId: string, attempt: string): string => `hr:admin:role:${roleId}:${attempt}`

function matchesCreate(key: string, prefix: string): boolean { return key.startsWith(prefix) && ATTEMPT_PATTERN.test(key.slice(prefix.length)) }
function matchesTarget(key: string, prefix: string, targetId: string): boolean {
  const expected = `${prefix}${targetId}:`
  return key.startsWith(expected) && ATTEMPT_PATTERN.test(key.slice(expected.length))
}
function asString(args: ActionArgs, key: string): string { return typeof args[key] === 'string' ? args[key] as string : '' }

function hrErrorOfEnvelope(envelope: Record<string, unknown>, tool: string): SysmgmtError {
  const code = typeof envelope.code === 'string' ? envelope.code : ''
  const reason = stableOr(code)
  const message = typeof envelope.message === 'string' && envelope.message.trim() !== '' ? envelope.message : undefined
  const detail = (SERVER_ERROR_CODES as readonly string[]).includes(code) ? message : undefined
  return new SysmgmtError(reason, `tool ${tool} failed with an error envelope (${reason})`, detail)
}
function businessFailureOr(error: unknown, tool: string): unknown {
  if (typeof error !== 'object' || error === null) return error
  const shape = error as { name?: unknown; code?: unknown; payload?: unknown }
  if (shape.name !== 'WorkbenchMcpError' || shape.code !== 'workbench_call_failed') return error
  const payload = shape.payload
  if (typeof payload !== 'object' || payload === null) return error
  const record = payload as Record<string, unknown>
  const nested = record.error
  const envelope = nested !== null && typeof nested === 'object' ? nested as Record<string, unknown> : typeof record.code === 'string' ? record : undefined
  return envelope === undefined ? error : hrErrorOfEnvelope(envelope, tool)
}
async function passthrough(deps: SysmgmtHandlerDeps, action: string, args: Record<string, unknown>): Promise<HandlerPayload> {
  const binding = ACTION_TOOL_MAP[action]
  const tool = binding?.tools[0]
  if (tool === undefined) throw new SysmgmtError('SYSMGMT_ROUTE_UNKNOWN_ACTION', `no tool bound for ${action}`)
  let outcome: { structuredContent: unknown; content: unknown }
  try { outcome = await deps.callTool(tool, args) } catch (error: unknown) { throw businessFailureOr(error, tool) }
  const payload = outcome.structuredContent
  const data = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : {}
  const envelope = data.error
  if (envelope !== null && typeof envelope === 'object') throw hrErrorOfEnvelope(envelope as Record<string, unknown>, tool)
  return { status: 'ready', data }
}
function toolArgs(args: ActionArgs): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) if (value !== undefined) out[key] = value
  return out
}
const invalidKey = (template: string): SysmgmtError => new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `idempotencyKey must equal ${template}`)

export function buildRouteHandlers(deps: SysmgmtHandlerDeps): Record<string, ActionHandler> {
  return {
    'employee.list': async args => passthrough(deps, 'employee.list', toolArgs(args)),
    'employee.get': async args => passthrough(deps, 'employee.get', toolArgs(args)),
    'employee.create': async args => {
      const key = asString(args, 'idempotencyKey')
      if (!matchesCreate(key, 'hr:admin:employee-create:')) throw invalidKey('hr:admin:employee-create:{attemptUuid}')
      return passthrough(deps, 'employee.create', { ...toolArgs(args), confirm: true })
    },
    'employee.update': async args => {
      const employeeId = asString(args, 'employeeId')
      const key = asString(args, 'idempotencyKey')
      if (!matchesTarget(key, 'hr:admin:employee:', employeeId)) throw invalidKey('hr:admin:employee:{employeeId}:{attemptUuid}')
      return passthrough(deps, 'employee.update', { ...toolArgs(args), confirm: true })
    },
    'role.list': async args => passthrough(deps, 'role.list', toolArgs(args)),
    'role.create': async args => {
      const key = asString(args, 'idempotencyKey')
      if (!matchesCreate(key, 'hr:admin:role-create:')) throw invalidKey('hr:admin:role-create:{attemptUuid}')
      return passthrough(deps, 'role.create', { ...toolArgs(args), confirm: true })
    },
    'role.update': async args => {
      const roleId = asString(args, 'roleId')
      const key = asString(args, 'idempotencyKey')
      if (!matchesTarget(key, 'hr:admin:role:', roleId)) throw invalidKey('hr:admin:role:{roleId}:{attemptUuid}')
      return passthrough(deps, 'role.update', { ...toolArgs(args), confirm: true })
    },
    'role.delete': async args => {
      const roleId = asString(args, 'roleId')
      const key = asString(args, 'idempotencyKey')
      if (!matchesTarget(key, 'hr:admin:role:', roleId)) throw invalidKey('hr:admin:role:{roleId}:{attemptUuid}')
      return passthrough(deps, 'role.delete', { ...toolArgs(args), confirm: true })
    },
  }
}
export type { StableErrorCode }
```

### 9.6 `src/index.ts`（全文）

```ts
/**
 * 系统管理工作台插件 Host 半：`/api/desktop/yootun/sysmgmt-workbench` 同源路由 + 8 项 action
 * （与 workbench_hr_* 工具 1:1）+ 经 Workbench MCP 的按域放行调用（caller `sysmgmt-workbench`、
 * domain `hr`）。不持有本地业务状态。Cookie / 本地路径 / LLM Key 不进日志。
 * @module @yootun/dsh-sysmgmt-workbench
 */
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@yootun/dsh-workbench-mcp'
import { buildRouteHandlers, createSysmgmtHostDeps } from './handlers.ts'
import { ROUTE_PATH, createRouteHandler, type RouteRequest, type RouteResponse } from './route.ts'
import type { SysmgmtWorkbenchFace } from './workbench.ts'

export const name = 'yootun-sysmgmt-workbench'
export const inject = ['webServer', 'yootunWorkbench']

export interface SysmgmtHostContext {
  webServer: { register(input: { kind: 'exact'; path: string; handler: (req: RouteRequest, res: RouteResponse) => Promise<void> }): { dispose(): void }; getOrigin(): string }
  yootunWorkbench: SysmgmtWorkbenchFace
  effect(fn: () => unknown, name?: string): unknown
}

export function apply(ctx: SysmgmtHostContext): void {
  const deps = createSysmgmtHostDeps({ face: ctx.yootunWorkbench })
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE_PATH, handler: createRouteHandler(() => ctx.webServer.getOrigin(), buildRouteHandlers(deps)) }), 'yootun-sysmgmt-workbench: route')
}

export { ROUTE_PATH, ACTION_SCHEMAS, ACTION_TOOL_MAP, WORKBENCH_IDS, createRouteHandler, validateActionArgs, MAX_BODY_BYTES, type ActionSchema, type ActionArgs, type ActionHandler, type ActionToolBinding, type HandlerPayload, type FieldKind } from './route.ts'
export { SERVER_SYSMGMT_ERROR_CODES, LOCAL_ERROR_CODES, STABLE_ERROR_CODES, SysmgmtError, safeCode, isStableCode, stableOr, type StableErrorCode } from './errors.ts'
export { buildRouteHandlers, createSysmgmtHostDeps, ATTEMPT_PATTERN, employeeCreateKey, employeeUpdateKey, roleCreateKey, roleTargetKey, type SysmgmtHandlerDeps } from './handlers.ts'
export { SYSMGMT_CALLER, createWorkbenchCaller, type SysmgmtWorkbenchFace } from './workbench.ts'
```

### 9.7 `src/client/index.ts`（全文）

```ts
/** client 半：root `main` 中央面板 + `sidebar.panellist` 入口，注册寿命绑定 `whileAllowed('sysmgmt')`。 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@yootun/dsh-workbench-access'   // 仅类型：Context.yootunWorkbenchAccess 增强（W7 修订：包根导入，见本节末）
import { zh, en, NS, type SysmgmtLocaleKey } from './locales.ts'
import './kit-styles.ts'
import { WorkbenchIcon } from './WorkbenchIcon.tsx'
import { WorkbenchPage, type SysmgmtLocale, type WorkbenchPageProps } from './WorkbenchPage.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'yootun.sysmgmtWorkbench': SysmgmtLocaleKey }
}

export const PANEL_ID = 'sysmgmt-workbench' as MainPanelId
export const PANEL_ORDER = 54
/** 本工作台在可见性枚举中的 id（与 PANEL_ID 去掉 `-workbench` 后缀一致）。 */
export const WORKBENCH_ID = 'sysmgmt' as const
export const inject = ['slots', 'locale', 'yootunWorkbenchAccess']

export function createWorkbenchLocaleSeat(face: { subscribe(fn: () => void): () => void; getSnapshot(): { active: string } }): SysmgmtLocale {
  return { subscribe: fn => face.subscribe(fn), getSnapshot: () => face.getSnapshot() }
}

export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yootun-sysmgmt-workbench: dictionaries')
  const locale = createWorkbenchLocaleSeat(ctx.locale)
  const injected = (): WorkbenchPageProps => ({
    locale, access: ctx.yootunWorkbenchAccess,
    t: (key, values) => {
      const text = t(key)
      if (values === undefined) return text
      return text.replace(/\{(\w+)\}/gu, (match, token: string) => { const v = values[token]; return v === undefined ? match : String(v) })
    },
  })
  ctx.effect(() => ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, () => {
    const withdrawMain = ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: injected }, WorkbenchPage))
    const withdrawEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, locale: NS, label: () => t('panel') }, WorkbenchIcon))
    return () => { withdrawEntry(); withdrawMain() }
  }), 'yootun-sysmgmt-workbench: main + panellist')
}
```

`WorkbenchPageProps` 比 HR 多一个 `access: WorkbenchAccessService`（保存成功后调 `refresh()`；`access` 来自 service 注入，不经 slot `inject` 之外的路径）。

W7 实施修订（as-built）：`import type {} from '@yootun/dsh-workbench-access'` 走**包根**而不是 `/client` 子路径——`yootun/scripts/typecheck-tests.mjs` 只为 `@yootun/<包名>` 生成 paths 映射，子路径导入在测试类型门禁报 TS2307；access 包根入口 re-export 了 `WorkbenchAccessService` 类型与 `Context` 增强，仍是纯类型导入，构建产物 `lib/client.js` 不出现该包名。locale 座位类型命名为 `WorkbenchLocale`（`SysmgmtLocale` 为别名）。

### 9.8 `api.ts` / `schema.ts` / `flows.ts` / `workbench-ui.ts` / `idempotency.ts` / `format.ts`

`api.ts`：照抄 HR `client/api.ts`，`HOST_PATH = '/api/desktop/yootun/sysmgmt-workbench'`，无重动作（不设 `actionTimeouts`）。

`schema.ts`：照抄 HR 的 `recordOf / textOf / numberOf / booleanOf / arrayOf / countOf` 六个读取器，类型与读取函数：

```ts
export interface EmployeeRow { employeeId: string | null; account: string | null; displayName: string | null; realName: string | null; department: string | null; roleId: string | null; roleCode: string | null; roleName: string | null; llmKeySet: boolean; llmKeyMasked: string | null }
export interface EmployeeFull extends EmployeeRow { departmentPath: string | null; role: { roleId: string; code: string | null; name: string | null } | null; llmKey: string | null; llmKeyMasked: string | null; version: number | null; firstSeenAt: string | null; lastSeenAt: string | null }
export interface RoleRow { roleId: string | null; code: string | null; name: string | null; workbenches: string[]; description: string | null; employeeCount: number; version: number | null; createdAt: string | null; updatedAt: string | null }
export type EmployeeListData = { items: EmployeeRow[]; total: number; page: number; pageSize: number; assignedCount: number; unassignedCount: number; keySetCount: number }
export type RolesData = { items: RoleRow[] }
export type EmployeeFullData = { employee: EmployeeFull | null }
export type RoleMutationData = { role: RoleRow | null; idempotentReplay: boolean }
export type RoleDeleteData = { roleId: string | null; deleted: boolean; idempotentReplay: boolean }
export function readEmployeeList(payload: Record<string, unknown>): EmployeeListData   // items 经 employeeRowOf；KPI 三值由 items 推导（§9.8.1）
export function readEmployeeFull(payload: Record<string, unknown>): EmployeeFullData
export function readRoles(payload: Record<string, unknown>): RolesData
export function readRoleMutation(payload: Record<string, unknown>): RoleMutationData
export function readRoleDelete(payload: Record<string, unknown>): RoleDeleteData
```

#### 9.8.1 `employee.list` 的分页与计数口径（服务端增键，W3 一并做）

`workbench_hr_employee_list` 本期**不分页**（员工规模为个位到百位；与 HR 调休的员工目录同口径），出参保持 `items[]` 数组（既有键不变）。client 侧 KPI 三值与角色下拉过滤都在本地完成：`assignedCount = items.filter(i => i.roleId !== null).length`、`unassignedCount = items.length - assignedCount`、`keySetCount = items.filter(i => i.llmKeySet).length`；角色下拉过滤 = `items.filter(i => roleId === null || i.roleId === roleId)`。**因此 §3.3 的「分页 Pager」改为 client 分页：`pageSize=20`，`Pager(page, 20, filtered.length, onPage)`；§3.6 角色表不分页。** 服务端 `HrEmployeeListInput` 不加 `roleId`。

`workbench-ui.ts`（纯函数 reducer）：

```ts
export type TabValue = 'employees' | 'roles'
export interface TabItem { value: TabValue; label: string; id: string; panelId: string }
export function tabItems(t: (key: 'tab.employees' | 'tab.roles') => string): readonly [TabItem, ...TabItem[]] {
  return [{ value: 'employees', label: t('tab.employees'), id: 'sysmgmt-tab-employees', panelId: 'sysmgmt-panel-body' },
          { value: 'roles', label: t('tab.roles'), id: 'sysmgmt-tab-roles', panelId: 'sysmgmt-panel-body' }]
}
export type LoadState = 'idle' | 'loading' | 'ready' | 'error'
export interface DialogForm { displayName: string; account: string; realName: string; department: string; departmentPath: string; roleId: string /* '' = 未分配 */; llmKey: string; clearLlmKey: boolean; showKey: boolean }
export const emptyForm: DialogForm = { displayName: '', account: '', realName: '', department: '', departmentPath: '', roleId: '', llmKey: '', clearLlmKey: false, showKey: false }
export interface RoleForm { name: string; code: string; workbenches: string[]; description: string }
export const emptyRoleForm: RoleForm = { name: '', code: '', workbenches: [], description: '' }
export interface WorkbenchUiState {
  tab: TabValue
  employees: EmployeeRow[]; employeesState: LoadState; employeesError: FlowFailure | null; syncedAt: string | null
  roles: RoleRow[]; rolesState: LoadState; rolesError: FlowFailure | null
  employeeSearch: string; employeeRoleFilter: string /* '' = 全部 */; employeePage: number
  rolesSearch: string
  employeeDialog: { open: boolean; mode: 'create' | 'edit'; form: DialogForm; full: EmployeeFull | null; fullState: LoadState; saving: boolean; error: FlowFailure | null } | null
  roleDialog: { open: boolean; mode: 'create' | 'edit'; form: RoleForm; saving: boolean; error: FlowFailure | null } | null
  deleteDialog: { role: RoleRow; saving: boolean; error: FlowFailure | null } | null
  notice: { text: string; tone: 'success' | 'error'; seq: number } | null
}
export type WorkbenchUiAction =
  | { type: 'tab.switch'; tab: TabValue }
  | { type: 'employees.load' } | { type: 'employees.loaded'; rows: EmployeeRow[]; at: string } | { type: 'employees.failed'; failure: FlowFailure }
  | { type: 'employees.search'; value: string } | { type: 'employees.roleFilter'; roleId: string } | { type: 'employees.page'; page: number }
  | { type: 'roles.load' } | { type: 'roles.loaded'; rows: RoleRow[] } | { type: 'roles.failed'; failure: FlowFailure }
  | { type: 'roles.search'; value: string }
  | { type: 'employeeDialog.open'; mode: 'create' | 'edit'; row?: EmployeeRow; roles: RoleRow[] }
  | { type: 'employeeDialog.fullLoading' } | { type: 'employeeDialog.fullFailed'; failure: FlowFailure } | { type: 'employeeDialog.reloaded'; full: EmployeeFull }
  | { type: 'employeeDialog.field'; key: keyof DialogForm; value: string | boolean }
  | { type: 'employeeDialog.saving' } | { type: 'employeeDialog.saved'; row: EmployeeRow } | { type: 'employeeDialog.failed'; failure: FlowFailure } | { type: 'employeeDialog.close' }
  | { type: 'roleDialog.open'; mode: 'create' | 'edit'; row?: RoleRow } | { type: 'roleDialog.field'; key: keyof RoleForm; value: string | string[] }
  | { type: 'roleDialog.saving' } | { type: 'roleDialog.saved'; row: RoleRow } | { type: 'roleDialog.failed'; failure: FlowFailure } | { type: 'roleDialog.close' }
  | { type: 'deleteDialog.open'; role: RoleRow } | { type: 'deleteDialog.saving' } | { type: 'deleteDialog.deleted'; roleId: string } | { type: 'deleteDialog.failed'; failure: FlowFailure } | { type: 'deleteDialog.close' }
  | { type: 'notice.clear'; seq: number }
```

reducer 不变量：`tab.switch` 不清筛选与弹窗状态（弹窗随 tab 隐藏但保留打开态？——**不保留**：切 tab 时若弹窗打开则关闭，避免「保存后 refresh() 把当前面板 dispose」时弹窗悬挂）；搜索 / 角色过滤变化重置 `employeePage=1`；`employeeDialog.open('edit')` 用 `row` 预填展示字段、`llmKey=''`、`clearLlmKey=false`、`showKey=false`，`full` 等待 `fullLoaded`（flows 在 open 后调 `fetchEmployeeFull`）后回填 `llmKey` 与 `expectedVersion`；`saved` → 关闭弹窗、把新行并入 / 替换 `employees`、`syncedAt` 更新、`notice=已保存`。

`idempotency.ts`：照抄 HR 的 `createAttemptLedger` / `newAttemptId`（32 位 hex）与 `usageRegisterKey` 风格，导出 `employeeCreateAttempt()`、`employeeUpdateAttempt(employeeId)`、`roleCreateAttempt()`、`roleTargetAttempt(roleId)`，返回 `{ key, attempt }`；网络重试复用同一 attempt，成功 / 关闭弹窗后丢弃。

`flows.ts`：

```ts
export const PAGE_SIZE = 20
export async function fetchEmployees(): Promise<EmployeeListData>            // employee.list {}
export async function fetchEmployeeFull(employeeId: string): Promise<EmployeeFullData>  // employee.get
export async function fetchRoles(): Promise<RolesData>                        // role.list
export async function saveEmployee(input: { mode: 'create'; form: DialogForm } | { mode: 'edit'; employeeId: string; expectedVersion: number; form: DialogForm }, key: string): Promise<EmployeeFullData>
  // create: { account, displayName, realName, department, departmentPath, roleId: form.roleId || undefined, llmKey: form.llmKey || undefined, idempotencyKey }
  // update: { employeeId, expectedVersion, displayName, realName, department, departmentPath, roleId: form.roleId || null, llmKey: form.clearLlmKey ? undefined : form.llmKey || undefined, clearLlmKey: form.clearLlmKey || undefined, idempotencyKey }
export async function saveRole(input: { mode: 'create'; form: RoleForm } | { mode: 'edit'; roleId: string; expectedVersion: number; form: RoleForm }, key: string): Promise<RoleMutationData>
export async function deleteRole(roleId: string, expectedVersion: number, key: string): Promise<RoleDeleteData>
export function failureOf(error: unknown): FlowFailure   // 照抄 HR
```

空串字段：Host 路由对 string 字段 trim 后空串「按缺失跳过」（不传），服务端 `None` = 清空，与 `employee_update` 的「展示字段全量替换」语义一致。

`format.ts`：`errorKey(code): SysmgmtLocaleKey | null`（映射到 `error.<CODE>`，无词条 → `error.INTERNAL_ERROR`）、`workbenchLabel(t, id)`（`t(`workbench.${id}`)`）、`roleCodeValid(code)`、`maskFallback(key)`（服务端未给掩码时的本地兜底，与 `mask_llm_key` 同规则）。

W7 实施修订（as-built，以实现为准）：① 员工弹窗状态固化 `employeeId`（open 时取自 `row.employeeId`），全文拉取、更新请求、幂等键只用固化值；action 集合为 `open / fullLoading / fullFailed / reloaded / field / saving / saved / failed / close`，`fullState: 'loading' | 'ready' | 'error'`——全文拉取失败进入 `error` 并提供「重新加载」，`reloaded` 用服务端全文**整体重置表单**（并发冲突后重新加载不得只换版本号，否则会用旧字段覆盖他人写入）；② 角色弹窗状态在 open 时固化 `roleId` 与 `expectedVersion`；③ `NoticeState` 持有封闭联合 `kind: 'employee.saved' | 'role.saved' | 'role.deleted'`，页面 `switch` 穷举映射词典；④ `flows.ts` 导出 `employeeSavePayloadOf` / `roleSavePayloadOf`（不含幂等键的请求体单一事实源），`saveEmployee` / `saveRole` 在其上追加 `idempotencyKey`，弹窗台账的载荷键取 `JSON.stringify(…PayloadOf(request))`——`showKey` 等纯 UI 字段不参与，提交超时后切换显隐再保存仍复用同一 attempt；⑤ `KeyCell` 含 `loading`（按钮 `disabled` + `aria-busy`）与请求序号，行对象被列表重拉替换时作废在途响应并回到掩码，全文返回 `employee === null` 或 `llmKey === null` 按失败处理；⑥ tools 写工具出参不含 `llmKey`（§6.3 R-d），`EmployeeFull.llmKey` 仅 `employee.get` 有值；⑦ `saveEmployee` 的 update 分支在 `form.roleId !== ''` 时发送 `roleId`，空串才发 `null`（取消分配）。

### 9.9 页面组件（关键 JSX；样式类名见 §9.11）

`WorkbenchPage.tsx`：

```tsx
export function WorkbenchPage(props: WorkbenchPageProps): ReactNode {
  const { t, locale, access } = props
  const [ui, dispatch] = useReducer(workbenchReducer, undefined, initialWorkbenchUi)
  const localeTag = useSyncExternalStore(locale.subscribe, locale.getSnapshot, locale.getSnapshot).active.startsWith('zh') ? 'zh' : 'en'
  const kitTranslate = createKitTranslate(localeTag)   // 照抄 HR 的 kit 词典座
  use EmployeesLoader(dispatch)   // 首次挂载拉 employee.list + role.list；error → DataState retry
  const status = ui.employeesState === 'loading' ? <span className={css.headerStatus}><StateDot state='ongoing' />{t('header.status.loading')}</span>
    : ui.employeesState === 'error' ? <span className={css.headerStatus}><StateDot state='error' />{t('header.status.failed')}</span>
    : ui.syncedAt === null ? null : <span className={css.headerStatus}><StateDot state='done' />{t('header.status.synced', { time: ui.syncedAt })}</span>
  return (
    <KitLocaleProvider value={kitTranslate}>
      <PluginPageShell label={t('panel')} header={(
        <PluginHeader title={t('panel')} subtitle={t('panel.subtitle')} status={status}
          primaryAction={<Button variant='primary' onClick={() => { void openPrimary(dispatch, ui) }}>{ui.tab === 'employees' ? t('action.addEmployee') : t('action.addRole')}</Button>} />
      )}>
        <div className={css.tabsRow}><SegmentedTabs items={tabItems(t)} value={ui.tab} onChange={tab => { dispatch({ type: 'tab.switch', tab }); scrollAncestorToTop(...) }} label={t('panel')} /></div>
        <DataState state={ui.employeesState} shape='rows' onRetry={() => { void reload() }}>
          <div id='sysmgmt-panel-body' role='tabpanel' aria-labelledby={tabItems(t).find(i => i.value === ui.tab)!.id}>
            {ui.tab === 'employees' ? <EmployeesPage t={t} ui={ui} dispatch={dispatch} /> : <RolesPage t={t} ui={ui} dispatch={dispatch} />}
          </div>
        </DataState>
        <EmployeeDialog t={t} ui={ui} dispatch={dispatch} onSaved={() => { void reload(); void access.refresh() }} />
        <RoleDialog t={t} ui={ui} dispatch={dispatch} onSaved={() => { void reload(); void access.refresh() }} />
        <DeleteRoleDialog t={t} ui={ui} dispatch={dispatch} onDeleted={() => { void reload(); void access.refresh() }} />
        {ui.notice !== null && <Toast … tone={ui.notice.tone} onDismiss={() => dispatch({ type: 'notice.clear', seq: ui.notice!.seq })}>{ui.notice.text}</Toast>}
      </PluginPageShell>
    </KitLocaleProvider>
  )
}
```

`EmployeesPage.tsx` 关键片段（KPI + 卡 + 筛选 + 表 + KeyCell）：

```tsx
const filtered = ui.employees.filter(r => ui.employeeRoleFilter === '' || r.roleId === ui.employeeRoleFilter)
  .filter(r => ui.employeeSearch === '' || (r.displayName ?? '').includes(ui.employeeSearch) || (r.account ?? '').toLowerCase().includes(ui.employeeSearch.toLowerCase()))
const pageRows = filtered.slice((ui.employeePage - 1) * PAGE_SIZE, ui.employeePage * PAGE_SIZE)
<div className={css.page}>
  <div className={css.kpiGrid}>
    <KpiCard label={t('kpi.employees')} value={ui.employees.length} footnote={t('kpi.employees.foot', { count: ui.employees.length })} />
    <KpiCard label={t('kpi.assigned')} value={assigned} footnote={t('kpi.assigned.foot', { count: ui.employees.length - assigned })} />
    <KpiCard label={t('kpi.keys')} value={keys} footnote={t('kpi.keys.foot', { count: ui.employees.length - keys })} />
  </div>
  <DataCard title={t('employees.title')} description={t('employees.desc')}>
    <FilterBar search={{ value: ui.employeeSearch, onChange: v => dispatch({ type: 'employees.search', value: v }), placeholder: t('employees.search'), onClear: () => dispatch({ type: 'employees.search', value: '' }) }}>
      <Menu … trigger={<Button variant='outline' size='sm' icon={chevronDown}>{roleFilterLabel}</Button>} items={[{ label: t('employees.roleFilter.all'), onSelect: () => dispatch({ type: 'employees.roleFilter', roleId: '' }) }, ...ui.roles.map(r => ({ label: r.name ?? '', onSelect: () => dispatch({ type: 'employees.roleFilter', roleId: r.roleId ?? '' }) }))]} />
      <span className={css.countText}>{t('employees.count', { count: filtered.length })}</span>
    </FilterBar>
    <div className={css.tableWrap}><table className={css.dataTable}>
      <thead><tr><th>{t('col.employee')}</th><th>{t('col.realName')}</th><th>{t('col.department')}</th><th>{t('col.role')}</th><th>{t('col.llmKey')}</th><th className={css.rowActionCol}>{t('col.actions')}</th></tr></thead>
      <tbody>{pageRows.map(row => <EmployeeRow key={row.employeeId ?? ''} row={row} … />)}</tbody>
    </table></div>
    {filtered.length === 0 && <DataState state='empty' emptyLabel={t('employees.empty')} />}
    <Pager page={ui.employeePage} pageSize={PAGE_SIZE} total={filtered.length} onPage={p => dispatch({ type: 'employees.page', page: p })} />
  </DataCard>
  <div className={css.footerNote}><span>{t('footer.note')}</span></div>
</div>
```

`KeyCell`（行内组件，§3.4 状态机）：

```tsx
function KeyCell({ row, t }: { row: EmployeeRow; t: Translate }): ReactNode {
  const [revealed, setrevealed] = useState(false)
  const [full, setFull] = useState<string | null>(null)
  const [failure, setFailure] = useState<FlowFailure | null>(null)
  useEffect(() => { setrevealed(false); setFull(null); setFailure(null) }, [row.llmKeyMasked, row.employeeId])  // 列表重拉 → 自动掩码
  if (!row.llmKeySet) return <span className={css.quiet}>{t('key.notSet')}</span>
  const toggle = async (): Promise<void> => {
    if (revealed) { setrevealed(false); setFull(null); return }
    if (full === null) {
      try { const data = await fetchEmployeeFull(row.employeeId ?? ''); setFull(data.employee?.llmKey ?? null); setFailure(null); setrevealed(true) }
      catch (error) { setFailure(failureOf(error)) }
      return
    }
    setrevealed(true)
  }
  return <span className={css.keyCell}>
    {revealed && full !== null ? <span className={css.monoKey}>{full}</span> : <span className={css.monoSecondary}>{row.llmKeyMasked}</span>}
    <Button variant='ghost' size='sm' onClick={() => { void toggle() }} aria-label={revealed ? t('key.hide') : t('key.show')} title={revealed ? t('key.hide') : t('key.show')}>{revealed ? <EyeOffIcon /> : <EyeIcon />}</Button>
    {failure !== null && <span className={css.cellError}>{t('key.loadFailed')}</span>}
  </span>
}
```

`EyeIcon` / `EyeOffIcon` 为页面局部 16px SVG 组件（`WorkbenchIcon.tsx` 同文件导出；官方图标集若无同名图标则自绘线性图标，描边 1.5、`currentColor`）。

`RolesPage.tsx`：KPI 三卡（`roles.length` / `roles.filter(r => r.workbenches.includes('sysmgmt')).length` / 未分配员工数来自 `ui.employees.filter(e => e.roleId === null).length`）→ `DataCard` + `FilterBar(search)` + 表（角色 / 代码 mono / 工作台 Tag 组或 `role.noWorkbench` / 员工数 numCol / 操作「编辑」「删除」）。

### 9.10 对话框

`EmployeeDialog.tsx`（官方 `Modal`）：

```tsx
<Modal open={d.open} onClose={() => dispatch({ type: 'employeeDialog.close' })} title={d.mode === 'create' ? t('dialog.employee.create') : t('dialog.employee.edit')}
  footer={<><Button onClick={close}>{t('action.cancel')}</Button><Button variant='primary' disabled={d.saving || !valid} onClick={() => { void submit() }}>{t('action.save')}</Button></>}>
  <form className={css.formBody} onSubmit={e => { e.preventDefault(); void submit() }}>
    <Field label={t('field.displayName')}><Input value={d.form.displayName} onChange={e => field('displayName', e.target.value)} /></Field>
    <Field label={t('field.account')} hint={t('field.account.hint')}>
      {d.mode === 'create' ? <Input value={d.form.account} onChange={…} /> : <div className={css.formInputReadonly}><span className={css.monoSecondary}>{d.form.account}</span></div>}
    </Field>
    <Field label={t('field.realName')}><Input value={d.form.realName} onChange={…} /></Field>
    <Field label={t('field.department')}><Input value={d.form.department} onChange={…} /></Field>
    <Field label={t('field.departmentPath')}><Input value={d.form.departmentPath} onChange={…} /></Field>
    <Field label={t('field.role')}>
      <Menu trigger={<Button variant='outline' className={css.selectTrigger}>{roleLabel}<ChevronDown /></Button>} items={[{ label: t('role.unassigned'), onSelect: () => field('roleId', '') }, ...ui.roles.map(r => ({ label: r.name ?? '', onSelect: () => field('roleId', r.roleId ?? '') }))]} />
    </Field>
    <Field label={t('field.llmKey')} hint={d.mode === 'edit' && d.fullState === 'loading' ? t('header.status.loading') : undefined}>
      <div className={css.keyInput}>
        <Input type={d.form.showKey ? 'text' : 'password'} value={d.form.llmKey} placeholder={t('field.llmKey.placeholder')} disabled={d.form.clearLlmKey} onChange={e => field('llmKey', e.target.value)} />
        <Button variant='ghost' size='sm' onClick={() => field('showKey', !d.form.showKey)} aria-label={d.form.showKey ? t('action.hide') : t('action.show')}>{d.form.showKey ? <EyeOffIcon /> : <EyeIcon />}</Button>
      </div>
      {d.mode === 'edit' && <Checkbox checked={d.form.clearLlmKey} onChange={v => field('clearLlmKey', v)} label={t('field.llmKey.clear')} />}
    </Field>
    <div className={css.hintBlock}><div className={css.hintText}>{t('dialog.employee.hint')}</div></div>
    {d.error !== null && <div className={css.actionError}>{t(errorKey(d.error.code) ?? 'error.INTERNAL_ERROR')}{d.error.code === 'CONCURRENT_MODIFICATION' && <Button variant='ghost' size='sm' onClick={() => { void reloadFull() }}>{t('action.reload')}</Button>}</div>}
  </form>
</Modal>
```

`valid`（client 预检）：`displayName.trim() !== ''`；create 时 `account.trim() !== ''`；`!(form.llmKey.trim() !== '' && form.clearLlmKey)`。`submit`：取 attempt → `saveEmployee(...)` → `employeeDialog.saved` / `employeeDialog.failed`。编辑态 `llmKey` 留空 = 不改（flows 省略字段）；`clearLlmKey` 勾选 = 清除。

`RoleDialog.tsx`：名称 `Input`、代码 `Input`（edit 只读）、工作台 5 个 `Checkbox`（`WORKBENCH_IDS.map(id => <Checkbox checked={form.workbenches.includes(id)} onChange={v => toggleWorkbench(id, v)} label={t(`workbench.${id}`)} />)`）、说明 `Input`；`form.workbenches.includes('sysmgmt')` 时渲染 `<div className={css.warnBlock}>{t('dialog.role.sysmgmtWarning')}</div>`；`valid` = `name.trim() !== ''` 且（create 时 `roleCodeValid(code)`）。

`DeleteRoleDialog.tsx`：`<Modal open title={t('dialog.delete.title')} footer={取消 + 确认删除(primary, disabled=inUse || saving)}>`，正文 `inUse ? t('dialog.delete.inUse', {count}) : t('dialog.delete.desc', {name})`，`inUse = role.employeeCount > 0`。

`WorkbenchIcon.tsx`：照抄 HR 的 `WorkbenchIcon`（占官方 `sidebar.panellist` 的 icon 座位，接受 `size` / `active`），图标用 16px 线性「盾牌 + 齿轮」或「两人」自绘 SVG，`currentColor`，不引入官方图标集之外的新依赖。

### 9.11 `workbench.module.css`

从 HR `workbench.module.css` 原样复制以下类（值不变）：`.tabsRow`、`.headerStatus`、`.page`（改名自 `.ledgerPage`，gap 16 / padding-top 8）、`.kpiGrid`（改为 `repeat(3, minmax(0,1fr))`）、`.tableWrap`、`.dataTable` / `th` / `td` / `.numCol` / `.rowActionCol` / `.nowrapCell`、`.employeeName`、`.accountMono`、`.footerNote`、`.hintBlock`、`.hintText`、`.actionError`、`.formBody`、`.formField`、`.formLabel`、`.dialogFooter`（如用）、容器断点 `@container yootun-kit-page (max-width: 639px) { .kpiGrid { repeat(2, …) } .formRow { 1fr } }`。新增页面局部类：

```css
.countText { font-size: 12px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; white-space: nowrap; }
.monoSecondary { font-family: var(--ds-font-family-code); font-size: 12px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.monoKey { font-family: var(--ds-font-family-code); font-size: 12px; color: var(--dsw-alias-label-primary); padding: 1px 6px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-module-platform); white-space: nowrap; }
.keyCell { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; }
.cellError { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
.quiet { color: var(--dsw-alias-label-tertiary); }
.tagGroup { display: inline-flex; flex-wrap: wrap; gap: 4px; }
.keyInput { display: flex; align-items: center; gap: 6px; }
.formInputReadonly { display: flex; align-items: center; height: 36px; padding: 0 10px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); }
.selectTrigger { width: 100%; justify-content: space-between; }
.warnBlock { margin: 0; padding: 6px 10px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-state-warn-tertiary); color: var(--dsw-alias-state-warn-label); font-size: 12px; line-height: 18px; }
.checkboxGroup { display: flex; flex-wrap: wrap; gap: 10px 16px; }
.fieldLabelBox { display: grid; gap: 6px; min-width: 0; }   /* 只作用于插件自有的字段 label；不得写成 `.formField > label`，否则会覆盖官方 Checkbox 根 label 的 inline-flex */
.keyInputField { flex: 1 1 auto; min-width: 0; }               /* 官方 Input 的 className 落在根 span，使其在 .keyInput 行内伸展 */
```

`<td>` 一律保持 `table-cell`：块级 / flex 类（`.keyCell` 是 inline-flex）只落在 td 内层或本身为 inline 级，`td.accountMono` 规则照抄 HR（[hr-comptime-ledger 实施单](../1203/features/hr-comptime-ledger.md) §1.5 第十九批教训）。

### 9.12 命名总表（D6）

| 层 | 名称 | 值 | 依据 / 对照 |
|---|---|---|---|
| 工作台产品名 | 侧栏 / 页头 | 系统管理 / System management | locale-owned |
| 工作台 id | `WorkbenchId` / `HrWorkbenchId` | `sysmgmt` | 两仓各一份、契约测试锁定 5 值 `wx / xhs / douyin / hr / sysmgmt` |
| 插件目录 / 包 | | `yootun/plugins/dsh-sysmgmt-workbench/`、`@yootun/dsh-sysmgmt-workbench` | 分区约定 `@yootun/*`、`dsh-*` |
| Cordis 插件 id | bundle insert | `yootun-sysmgmt-workbench` | `yootun-*` 前缀 |
| 中央面板 id | `PANEL_ID` | `sysmgmt-workbench` | `<id>-workbench` |
| 侧栏 order | `PANEL_ORDER` | `54` | hr 53 之后 |
| locale namespace | `NS` | `yootun.sysmgmtWorkbench` | 对照 `yootun.hrWorkbench` |
| Host 路由 | `ROUTE_PATH` | `/api/desktop/yootun/sysmgmt-workbench` | 对照 `…/hr-workbench` |
| MCP caller | `SYSMGMT_CALLER` | `sysmgmt-workbench` | `<thing>-workbench` |
| MCP domain | — | `hr`（复用） | 不新增 `WorkbenchDomain` |
| MCP 工具 | 8 个 | `workbench_hr_employee_{get,create,update}`、`workbench_hr_role_{list,create,update,delete}`、`workbench_hr_access_my_workbenches` | 域共享能力不带 feature 段 |
| 基础设施插件 | | `yootun/plugins/dsh-workbench-access/`、`@yootun/dsh-workbench-access`、id `yootun-workbench-access` | 对照 `dsh-workbench-mcp`、`dsh-workbench-host-kit` |
| access 服务名 | | `ctx.yootunWorkbenchAccess` | 对照 `ctx.yootunWorkbench` |
| access Host 路由 / caller | | `/api/desktop/yootun/workbench-access` / `workbench-access` | 白名单键，`['hr']` |
| tools 服务层 | | `services/hr/admin/{__init__,employees,roles,access}.py` | 对照 `services/hr/comp_time/` |
| taxonomy service id | | `yootun.hr-admin` | 对照 `yootun.hr-comptime` |
| 迁移 | | `20261207_0100_hr_admin.py`（revision `20261207_0100`） | 0099 被预留 |
| 表 / 列 / 索引 | | `hr_role`、`hr_employee.role_id`、`hr_employee.llm_key`、`uq_hr_role_code`、`fk_hr_employee_role_id`、`uq_hr_employee_llm_key`、`ix_hr_employee_role_id` | `hr_` 前缀 |
| 审计 action | | `employee.updated`、`role.{created,updated,deleted}` | 对照 `employee.created` |
| 幂等键前缀 | | `hr:admin:` | 对照 `hr:comptime:` |
| 实施单 | | `docs/1207/features/sysmgmt-workbench.md` | 模板 `<工作台>-<特性>` |
| 测试文件 | | `tests/host.test.ts`、`tests/client/workbench-page.test.tsx`、`tests/client/employees-page.test.tsx`、`tests/client/roles-page.test.tsx`、`tests/client/employee-dialog.test.tsx`、`tests/client/role-dialog.test.tsx`、`tests/client/delete-role-dialog.test.tsx`、`tests/client/flows.test.ts`、`tests/client/locales.test.ts` | 按被测功能命名 |

`sysmgmt` 与备选：`system` 更短但与 `system prompt` / `system settings` 撞词；`admin` 与 DSH 既有「管理」语义重叠。改名 = 上表所有 `sysmgmt` 字面量替换。

### 9.13 测试清单

`tests/host.test.ts`（`node --test`，照抄 HR 的 `fakeFace` / `fakeRes` 底盘）：8 action 放行；未知 action / 未知字段 / 缺必填拒绝；`stringList`：非数组拒绝、非字符串元素拒绝、元素枚举外拒绝、去重、trim 后空串元素跳过（`workbenches` 是 5 值封闭枚举，校验顺序为先枚举后计数，`ranges.workbenches.max = 5` 是防御性校验，合法输入无法触发；测试锁定 6 项含重复收敛为 5 项）；`code` 正则拒绝；`expectedVersion` 负数拒绝、0 放行；`ACTION_TOOL_MAP` 与 `ACTION_SCHEMAS` 键集相等且工具名前缀 `workbench_hr_`、8 个工具名唯一；幂等键模板三类拒绝（前缀 / 目标标识 / attempt 形态）且不调工具；5 个写 action 透传体含 `confirm: true`；`llmKey` + `clearLlmKey` 同给时透传（服务端拒绝，Host 不拦）；MCP 信封收敛：`EMPLOYEE_ACCOUNT_CONFLICT` 原样 + detail 透传、白名单外 → `INTERNAL_ERROR` 且无 detail、`workbench_call_timeout` → `TIMEOUT`；64KB 体上限 → `SYSMGMT_ROUTE_PAYLOAD_TOO_LARGE`；非 loopback → `forbidden`。

`tests/client/flows.test.ts`：`saveEmployee` create / update 的请求体逐键（省略空串、`roleId: null` 取消分配、`clearLlmKey` 时省略 `llmKey`）；`failureOf` 收敛。

`tests/client/workbench-page.test.tsx`：两 tab 切换（`role=tabpanel` 内容切换、主操作文案随之切换）；头部状态三态；`DataState` error → retry 回调；保存成功后调 `access.refresh()`（假 service 断言调用次数）。

`tests/client/employees-page.test.tsx`：KPI 三值；搜索 / 角色过滤 / client 分页（21 行 → 第 2 页 1 行、过滤变化回第 1 页）；KeyCell：未配置无按钮、掩码 → 点显示 → `fetchEmployeeFull` 被调 → 全文 + 「隐藏」→ 点隐藏恢复；请求失败显示 `key.loadFailed`；列表重拉后自动掩码；空态。

`tests/client/roles-page.test.tsx`：KPI 三值；工作台 Tag 组与空集合文案；搜索；删除按钮在有员工时 `disabled` 且 title 提示。

`tests/client/employee-dialog.test.tsx`：新增 / 编辑标题与字段；编辑态账号只读、打开后拉全文回填 `llmKey`；显示 / 隐藏切换 `type`；勾选清除后输入框禁用；client 预检（空花名 / 空账号 / Key 与清除同给 → 保存禁用）；`CONCURRENT_MODIFICATION` 显示重新加载；成功后关闭 + Toast。

`tests/client/role-dialog.test.tsx`：新建 / 编辑；代码只读（编辑）；5 个复选框；含 `sysmgmt` 时警示行出现、取消后消失；client 正则预检。

`tests/client/delete-role-dialog.test.tsx`：无员工 → 可确认；有员工 → 文案 + 禁用；`ROLE_IN_USE` 服务端兜底同样文案。

`tests/client/locales.test.ts`：zh / en 键集相等、无空值、`error.*` 覆盖 `STABLE_ERROR_CODES` 全部码、`workbench.*` 五键齐全。

## 10. 既有工作台接入、白名单、bundle（W5 / W8 精确 diff）

### 10.1 `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts`

```ts
// 类型联合各加一项：
export type WorkbenchCaller = 'wx-workbench' | 'xhs-workbench' | 'douyin-workbench' | 'media-upload' | 'hr-workbench' | 'sysmgmt-workbench' | 'workbench-access'
// CALLER_DOMAINS 各加一行（WorkbenchDomain 不动）：
  'sysmgmt-workbench': ['hr'],
  'workbench-access': ['hr'],
```

`tests/workbench-mcp.test.ts` 既有的 `CALLER_DOMAINS` 键序精确断言需同步追加两项（预期内），再补两条域门用例：`isAllowedFor('sysmgmt-workbench', 'workbench_hr_role_list') === true`、`isAllowedFor('workbench-access', 'workbench_hr_comptime_summary_list') === true`、`isAllowedFor('workbench-access', 'workbench_douyin_accounts_list') === false`；既有「未知 caller 拒绝」用例不变。

### 10.2 四个既有工作台 client 半（每个插件 3 处）

```ts
// src/client/index.ts
import type {} from '@yootun/dsh-workbench-access'          // 新增：仅类型（包根导入，与 §9.7 修订同因）
export const WORKBENCH_ID = 'hr' as const                            // 新增：wx / xhs / douyin / hr 各自的字面量
export const inject = ['slots', 'locale', 'yootunWorkbenchAccess']  // 改：+ 'yootunWorkbenchAccess'
// 原：
//   ctx.effect(() => { const withdrawMain = …; const withdrawEntry = …; return () => { withdrawEntry(); withdrawMain() } }, 'yootun-hr-workbench: main + panellist')
// 改为：
ctx.effect(() => ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, () => {
  const withdrawMain = ctx.slots.inject('main', () => ctx.slots.register({ … }, WorkbenchPage))
  const withdrawEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ … }, WorkbenchIcon))
  return () => { withdrawEntry(); withdrawMain() }
}), 'yootun-hr-workbench: main + panellist')
```

`package.json`：`dependencies` 加 `"@yootun/dsh-workbench-access": "workspace:*"`，`devDependencies` 同步（与既有 `@yootun/dsh-workbench-mcp` 的登记方式一致）。四个包各加一条门禁测试 `tests/client/workbench-gating.test.tsx`：用真实 `new Context()`（`@deepseek-ai/cordis`）+ `ctx.provide('slots' | 'locale' | 'yootunWorkbenchAccess', 替身)` 驱动 `apply`（替身用结构化类型声明，测试里不出现断言压制），断言 `main` 与 `sidebar.panellist` 各恰 1 条注册且 `key` / `id` / `order` / `locale` / `label()` 与改动前相同；假服务变 `restricted` 且不含本工作台并通知订阅时两条注册都被撤回，恢复后重新注册；gating disposer 调用后注册清空且 access 订阅被退订；`WORKBENCH_ID` 与 `PANEL_ID` 去掉 `-workbench` 后缀一致。

W8 实施修订（as-built）：① 两个注册连同清理函数抽成局部函数 `registerPanels`，`ctx.effect(() => ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, registerPanels), '<id>: main + panellist')`——**严格访问**，不加「服务缺席则直接注册」的兜底（`inject` 保证 `apply` 只在服务就绪后被调用，该分支生产不可达，只会掩盖接线错误）；② 类型仍走包根 `import type {} from '@yootun/dsh-workbench-access'`（§9.7 修订同因）；③ 「既有测试零改动」放宽为：三个直造 ctx 调用 `apply` 的既有测试（xhs `xhs-page.test.tsx`、wx `wx-data.test.tsx`、douyin `douyin-client.test.tsx`）各补一个放行的 `yootunWorkbenchAccess` 替身（`whileAllowed: (_id, register) => register()`），断言零改动；④ HR 插件 3 个触点外新增测试：Host `audit.list：entityType=role 放行并透传 Workbench 工具`、client `fetchAudit 保留 role 实体，词典键与 zh / en 文案在位`，`locales.test.ts` 的审计键清单补 `audit.entity.role`。

### 10.3 `yootun/packages/dsh-bundle-yootun/cordis.patch.yml`（insert 块内）

```yaml
    # 工作台可见性基础设施（sysmgmt-workbench 实施单 §8）：Host 路由 + client 服务
    # ctx.yootunWorkbenchAccess；必须排在全部工作台之前（各工作台 inject 它）。
    - id: yootun-workbench-access
      name: '@yootun/dsh-workbench-access'
    # …既有 wx / xhs / douyin / hr 四行保持不动…
    # 系统管理工作台（sysmgmt-workbench 实施单 §9）：员工信息 / 角色管理，内置启用。
    - id: yootun-sysmgmt-workbench
      name: '@yootun/dsh-sysmgmt-workbench'
```

`package.json` `dependencies` 加 `@yootun/dsh-workbench-access` 与 `@yootun/dsh-sysmgmt-workbench`（`workspace:*`）。bundle 契约测试（`tests/`，对照 `hr-bundle.test.ts`）新增两条：patch 中 `yootun-workbench-access` 的 insert 行出现在第一个 `*-workbench` 行之前；五个工作台 + access 的 `name` 都能在 workspace 解析到对应 `package.json`。

### 10.4 客户端接入的自检清单（W8 每个包）

- [ ] `pnpm --filter <pkg> build` 通过（纯度门：`import type {} from '@yootun/dsh-workbench-access'` 被擦除，`lib/client.js` 中不出现该包名）。
- [ ] 既有测试零改动通过。
- [ ] 新增快照测试通过。
- [ ] 手动：`pnpm dsh web` 启动后侧栏入口与改动前一致（本期 access 恒 unrestricted）。

W8 验收记录（2026-12-08，开发侧）：四包 test / build 通过（wx 126、xhs 180、douyin 181、hr 103 用例；sysmgmt 12 + 61），bundle 契约 26 通过，`typecheck-tests` 与 `lint` 通过，五包 `lib/client.js` 均不含 `dsh-workbench-access` 字样（类型导入被擦除）。bundle `im-composition.test.ts` 的 feishu setup 用例在一次运行中出现过一次竞态（`saving` vs `succeeded`），原样重跑通过，不在本次改动面。最后一项手动检查留给 §12.2 真机验收。

## 11. 影响面（三仓逐文件；"不改"也列出）

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `alembic/versions/20261207_0100_hr_admin.py` | 新建 | 是 | §4.1 |
| tools.dofe.ai | `models/entities.py` | `HrRole` 新类；`HrEmployee` +2 列 +2 索引 + FK；import 补 `ForeignKey` / `Index` / `text` | 是 | §4.2 |
| tools.dofe.ai | `services/hr/admin/{__init__,employees,roles,access}.py` | 新建 | 是 | §5 |
| tools.dofe.ai | `services/hr/comp_time/ledger.py` | `EmployeeBalance` +5 字段；`employee_list` 角色联查 + 掩码 | 是 | §5.5 |
| tools.dofe.ai | `mcp/domains/yootun/workbench/schemas.py` | 7 个 Input + `HrAuditListInput.entity_type` +`role` | 是 | §6.1 |
| tools.dofe.ai | `mcp/domains/yootun/workbench/service.py` | `project_employee_full` / `project_role(s)` / `project_access`；`project_employee_list` +5 键 | 是 | §6.2 |
| tools.dofe.ai | `mcp/domains/yootun/workbench/server.py` | 8 工具函数 + 2 个键校验 + `_IMPLEMENTED_TOOLS` / `_registered` 各 +8 | 是 | §6.3 |
| tools.dofe.ai | `mcp/domains/yootun/registry.py` | 三处 +8；计数注释 | 是 | §6.4 |
| tools.dofe.ai | `mcp/domains/yootun/policies.py` | 两组 +3 / +5 | 是 | §6.5 |
| tools.dofe.ai | `mcp/domains/yootun/service_taxonomy.json` | 新 service `yootun.hr-admin` | 是 | §6.6 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md` | 新 §4.10；计数同步 | 是 | §6.8 |
| tools.dofe.ai | `tests/hr_comp_time/test_migration_0100_hr_admin.py`、`test_hr_admin_employees.py`、`test_hr_admin_roles.py`、`tests/yootun/test_workbench_hr_admin.py` | 新建 | 是 | §7 |
| tools.dofe.ai | `tests/yootun/test_contract.py`、`test_schema_parity.py`、`tests/mcp/test_service_catalog_snapshot.py` + yootun 快照文件 | 计数锁 + Agent 排除断言 | 是 | §6.7 |
| tools.dofe.ai（W10） | `services/hr/admin/access.py` | 桩替换为真实解析 + `can_manage_sysmgmt` / `require_sysmgmt` + 三常量 | 是（Phase 2 ①） | §5.4 |
| tools.dofe.ai（W10） | `mcp/domains/yootun/workbench/server.py` | 七工具 `_op` 首行 `require_sysmgmt`；`employee_get` DTO 上移；docstring 追加权限说明 | 是（Phase 2 ②） | §6.3 末尾 |
| tools.dofe.ai（W10） | `docs/1116/yootun-mcp.md` §4.10 + `docs/superpowers/catalogs/yootun-service-catalog-snapshot.json` | reason 六值表 / D7 / 受保护工具 / 上线注意；快照随 docstring 重生成 | 是 | §6.8 末尾 |
| tools.dofe.ai（W10） | `tests/hr_comp_time/test_hr_admin_access.py`、`tests/yootun/test_workbench_hr_admin_access.py`（新）；`test_hr_admin_roles.py`、`test_workbench_hr_admin.py` | 新用例；删过时桩用例；预置管理员身份夹具 | 是 | §7.5 |
| yootun-agent（W10） | 全部 | 不改 | — | Phase 2 范围 |
| docker-helm.dofe.ai | `runtime/mcp-gateway/route-registry.yml` / `nginx/` / `docker-compose.yml` / `jenkins/` | 不改 | — | F7 |
| yootun-agent | `docs/1207/features/sysmgmt-workbench.md`、`docs/1207/00-overview.md` | 本单 + 索引行 | 是（W0） | cross-repo-sync §4 |
| yootun-agent | `plugins/dsh-workbench-access/`（新） | §8 全部文件 + 测试 | 是 | §8 |
| yootun-agent | `plugins/dsh-sysmgmt-workbench/`（新） | §9 全部文件 + 测试 | 是 | §9 |
| yootun-agent | `plugins/dsh-workbench-mcp/src/whitelist.ts` + `tests/workbench-mcp.test.ts` | +2 caller | 是 | §10.1 |
| yootun-agent | `plugins/dsh-wx-channels-workbench`、`dsh-xhs-workbench`、`dsh-douyin-workbench`、`dsh-hr-workbench` 的 `src/client/index.ts` + `package.json` + 新快照测试 | `inject` +1、`whileAllowed` 包裹、`WORKBENCH_ID` | 是 | §10.2 |
| yootun-agent | `plugins/dsh-hr-workbench/src/route.ts`、`src/client/schema.ts`、`src/client/locales.ts` | 审计 `entityType` 枚举 +`role`（3 触点） | 是 | §5.6 |
| yootun-agent | `packages/dsh-bundle-yootun/{cordis.patch.yml,package.json}` + `tests/` | +2 插件；契约测试 | 是 | §10.3 |
| yootun-agent | `plugins/dsh-managed-mcp/` | 不改（F9） | — | §0.3 不变式 2 |
| yootun-agent | `yootun/docs/1110/<分册>.md`、`docs/inline-changes.md` | 不改（官方目录零触碰） | — | §0.3 不变式 1 |

## 12. 验收

### 12.1 开发侧自动验收（命令 + 预期）

tools（`feat/hr-admin`，工作目录 `tools.dofe.ai`）：

| 命令 | 预期 |
|---|---|
| `uv run alembic upgrade head && uv run alembic downgrade -1 && uv run alembic upgrade head` | 无报错；`uv run alembic heads` 单头（与 0099 并存时合并修订已就位，§4.3） |
| `uv run pytest tests/hr_comp_time/test_migration_0100_hr_admin.py -q` | §4.4 全部用例通过 |
| `uv run pytest tests/hr_comp_time/test_hr_admin_employees.py tests/hr_comp_time/test_hr_admin_roles.py -q` | §7.1 / §7.2 全部通过 |
| `uv run pytest tests/yootun/test_workbench_hr_admin.py -q` | §7.3 全部通过 |
| `uv run pytest tests/yootun/test_contract.py tests/yootun/test_schema_parity.py tests/mcp/test_service_catalog_snapshot.py -q` | 计数锁 192 / 146 / 46 / 25 通过；Agent 面排除断言通过 |
| `uv run pytest tests/hr_comp_time -q` | 既有 HR 测试通过（0097 一处修订见 §4.4） |
| `uv run ruff check src tests && uv run ruff format --check src tests` | 通过（按仓库既有 ruff 配置） |
| 本地起 services 后 `tools/list`（curl 或既有脚本） | 8 个新工具可见、全部在 `yootun-workbench` 面、`yootun-agent` 面工具数不变 |

yootun-agent（`feat/sysmgmt-workbench`，工作目录仓库根）：

| 命令 | 预期 |
|---|---|
| `pnpm --filter @yootun/dsh-workbench-access test && pnpm --filter @yootun/dsh-workbench-access build` | §8.8 通过；构建通过（runtime bundle 校验） |
| `pnpm --filter @yootun/dsh-workbench-mcp test` | 域门 +2 caller 用例通过，既有不变 |
| `pnpm --filter @yootun/dsh-sysmgmt-workbench test && pnpm --filter @yootun/dsh-sysmgmt-workbench build` | §9.13 通过；tsc + tsdown + bundle 样式校验通过 |
| `pnpm --filter @yootun/dsh-wx-channels-workbench test && pnpm --filter @yootun/dsh-xhs-workbench test && pnpm --filter @yootun/dsh-douyin-workbench test && pnpm --filter @yootun/dsh-hr-workbench test` | 四包既有测试零改动通过 + 各 1 条快照通过 |
| `pnpm --filter @yootun/dsh-bundle-yootun test && pnpm --filter @yootun/dsh-bundle-yootun build` | bundle 契约（access 与 5 工作台同在、顺序）通过 |
| `node yootun/scripts/typecheck-tests.mjs` | 测试类型门禁通过（新测试文件已登记进各包 `test` 脚本） |
| `pnpm run lint` | 通过 |
| 受影响包 `build`（access / sysmgmt / 4 工作台 / workbench-mcp / bundle） | 全部通过 |
| `pnpm run test:docs` | 文档门禁通过（W0） |

Phase 2 验收（W10，tools `feat/hr-admin`；用例清单见 §7.5）：

| 项 | 覆盖用例 | 结果 |
|---|---|---|
| §2.1 `no_identity` | 服务层 `test_no_identity_returns_no_identity`；工具层 `test_access_my_workbenches_without_identity` | 通过 |
| §2.1 `no_role` | 服务层 `test_matching_employee_without_role_returns_no_role` | 通过 |
| §2.1 `ok` | 服务层 `test_matching_employee_with_role_returns_ok`；工具层 `test_access_my_workbenches_returns_restricted_ok_for_admin` | 通过 |
| D7 未命中 → `restricted, []` | 服务层 `test_unknown_key_after_first_key_is_strict` | 通过 |
| bootstrap 零 Key → unrestricted | 服务层 `test_unknown_key_with_zero_configured_keys_provisions_unrestricted`、`test_require_sysmgmt_allows_bootstrap`；工具层 `test_protected_tools_allow_bootstrap[7 工具]` | 通过 |
| 写工具与 `employee_get` 无 `sysmgmt` 角色 → 拒绝 | 工具层 `test_protected_tools_require_sysmgmt[7 工具 × 3 场景]`（断言错误码、不可重试、四表计数不变）；服务层 `test_require_sysmgmt_rejects_forbidden_cases[4]` | 通过 |
| 同键重放重新鉴权 | 工具层 `test_replay_is_reauthorized_after_role_loses_sysmgmt` | 通过 |
| 归一化与脏值收敛 | 服务层 `test_fullwidth_key_is_normalized_before_lookup`、`test_unknown_workbench_values_are_filtered_and_deduped` | 通过 |
| 共享读不受影响 | 工具层 `test_employee_list_remains_available_without_sysmgmt` | 通过 |
| yootun-agent 不改一行 | `git diff --stat main..feat/sysmgmt-workbench` 不含 W10 改动；本阶段只改 tools 仓 8 个文件 | 通过 |

### 12.2 真机验收（用户执行；每步写明操作与预期）

| # | 操作 | 预期 |
|---|---|---|
| 1 | 激活后启动客户端 | 侧栏按序出现 5 个工作台：视频号 / 小红书 / 抖音 / HR / 系统管理；四个旧工作台逐项回归可用（登录、采集、报表、HR 台账） |
| 2 | 打开「系统管理」 | 页头「系统管理 / 员工信息与角色管理」+ 状态点「已同步 · 时间」+ 主操作「新增员工」；页签「员工信息 / 角色管理」；KPI 三卡与表格渲染；深色主题、三档宽度（640 / 880 / 1120）布局符合 §3.9 |
| 3 | 搜索「周明」、切换角色过滤、翻页 | 列表即时过滤；过滤变化回第 1 页；计数随之变化 |
| 4 | 点某行「显示」 | 调用后该行显示全文 mono 与「隐藏」；再点恢复掩码；切到角色 tab 再切回 → 掩码；未配置行无按钮 |
| 5 | 「新增员工」填全部字段（含 Key）→ 保存 | 弹窗关闭、Toast「已保存」、列表新增一行、Key 掩码显示；重启客户端后数据保持 |
| 6 | 编辑该员工：改角色、改 Key、勾「清除 Key」再取消 → 保存 | 列表更新；勾「清除 Key」时输入框禁用；保存后 Key 列按新状态显示 |
| 7 | 账号重复的新增 / 保存时另一管理员已改同一员工 | 「账号已存在」/ 「数据已被他人修改，请刷新后重试」+「重新加载」 |
| 8 | 角色 tab：新建「访客」不勾任何工作台 → 保存 | 列表新增一行、可见工作台列显示「无（不显示任何工作台）」 |
| 9 | 编辑「系统管理员」取消勾选「系统管理」 | 出现警示行；恢复勾选后消失；保存成功 |
| 10 | 删除有员工的角色 | 弹窗提示「该角色下仍有 N 名员工，请先改派」且确认禁用；删除「访客」成功 |
| 11 | HR 工作台 → 登记使用弹窗的员工选择器 | 员工列表与改动前一致（`employee_list` 增键兼容） |
| 12 | 断开网络后刷新 | 工作台仍全部可见（本期 fail-open）；系统管理页显示同步失败 + 重试 |
| 13 | 普通会话里让模型列出可用工具 | 不出现任何 `workbench_hr_*`（Agent 面 deny 既有不变式） |

Phase 2 修订（2026-12-08）：自 W10 起步骤 1 的「5 个工作台」只在两种情况下成立——调用方 Key 对应员工的角色含全部 5 个工作台，或库内尚无任何 Key（bootstrap）。其余情况侧栏只显示角色集合内的工作台；Key 未命中、未分配角色或无身份时**不显示任何 yootun 工作台**（只有官方面板）。本机真实链路 e2e 已覆盖步骤 1 的侧栏集合判定（5 个场景，§12.4「Phase 2 本机真实链路 e2e 验收记录」）、服务端 `SYSMGMT_FORBIDDEN` 校验，以及步骤 4–10 的页面操作路径（新增 / 编辑角色与员工、Key 显示、改角色即时刷新、删除保护、账号冲突、并发冲突，§12.4「页面操作 e2e 与跨端契约修复」）；Desktop 真机上的视觉与交互手感仍由需求方执行。

### 12.3 完成定义（全部工单）

§12.1 两条命令列全绿 + §12.2 用户逐条通过 + 实施单第 4 节状态回填完整（含分支名与日期）。

### 12.4 开发侧验收记录（W9，2026-12-08；每阶段由开发子智能体自测、主智能体按 §12.1 复跑验收）

tools（`feat/hr-admin`）：

- 全仓 `uv run pytest -q`：6117 passed、17 skipped（W4 终态）。主智能体复跑 `tests/yootun tests/hr_comp_time tests/platform tests/mcp`：1275 passed。
- `tests/yootun/test_workbench_hr_admin.py`：22 passed；`tests/hr_comp_time/test_hr_admin_employees.py` + `test_hr_admin_roles.py`（服务层）：含 `constraint_violation_code` 的 psycopg / SQLite / 未知约束用例。
- `uv run python scripts/export_service_catalog_snapshot.py --scope yootun --check`：snapshot ok；legacy 快照零改动（SHA-256 锁未触发）。
- `ruff check`（mcp / services/hr / 导出脚本 / 本次测试）全绿；新增文件 `ruff format --check` 干净。说明：§12.1 的 `ruff format --check src tests` 全仓在基线上即不干净（`entities.py`、`ledger.py` 等既有文件带历史格式差异），本次只保证新增文件干净、既有文件不整文件重排。
- 真实 HTTP 冒烟：本机 `uv run uvicorn tools_dofe.main:app` 起服务后 `POST /mcp/yootun-workbench` `tools/list` → 200，Workbench 面 146 个工具，8 个管理工具在列，inputSchema 顶层均为 `object`；`workbench_hr_employee_create` required = `account / displayName / idempotencyKey / confirm`，`workbench_hr_role_update` 无 `code` 属性；Agent 面无 `yootun_hr_*`。
- 未执行：对 `.env` 指向的本机开发库跑 `alembic upgrade head`（写操作，留给部署 / 用户决定；§12.1 第 1 条的往返在迁移测试的一次性临时库中覆盖，单头 `20261207_0100`）。

yootun-agent（`feat/sysmgmt-workbench`）：

| 检查 | 结果 |
|---|---|
| `@yootun/dsh-workbench-access` test / build | 13 passed；runtime bundle 校验通过（W5） |
| `@yootun/dsh-workbench-mcp` test | 40 passed（W5，白名单 +2 caller） |
| `@yootun/dsh-sysmgmt-workbench` test / build | host 12 + client 62 passed；样式安装元数据与 runtime bundle 校验通过 |
| 四个既有工作台 test / build | wx 126、xhs 180、douyin 181、hr 103 passed；四包 build 通过 |
| `@yootun/dsh-bundle-yootun` test / build | 26 passed；build 通过 |
| `node yootun/scripts/typecheck-tests.mjs` | 通过（231 个文件，类型错误 0；无游离 / 未接线测试） |
| `pnpm run lint` | 通过 |
| `pnpm run hygiene` | 28 passed、1 failed：`vendor rescope`（`rescope-vendor:check`）——基线既有：`apps/web/tests/input-plugin-extensions.e2e.ts` 与 `docs/upgrade-guide/v0.2.3-alpha.2/apply-patch-default-on/guide{,.zh}.md` 带 pre-rescope 名，均为本次未触碰的官方文件；其余含「no new unknown casts」「client packages」「plugin entry exports」等门全部通过 |
| `node --test yootun/scripts/self-test.mjs` | 26 passed |
| 五包 `lib/client.js` | 均不含 `dsh-workbench-access` 字样（类型导入被擦除，无跨插件运行时导入） |
| `pnpm run test:docs` | 21 passed（文档门禁） |

视觉验收（仓库外渲染 harness，不入库）：用真实的 `WorkbenchPage` 等组件源码 + 真实主题 / kit / 官方原子件 CSS（官方原子件走测试受控桶），以 Vite `resolveId` 把 `src/client/api.ts` 替换为内存假数据，无头 Chrome 截图 14 张（浅 / 深色 × 员工列表 / 编辑员工 / 角色列表 / 编辑角色，另含删除角色、新建角色、1024×768、768×1024、英文两页）。结果：控制台 error 与 pageerror 均为 0，各视口页面级横向溢出为 0；程序化几何核对通过——页头「已同步 · 12-07 14:32」、编辑弹窗部门路径回填、字段 label 在控件上方且控件满宽（332px）、「清除 Key」勾选框与文字同行、Key 输入框行满宽且眼睛按钮在最右、删除保护态文案与禁用、新建角色空表单保存禁用。该轮验收发现并修复 5 处问题（§17「W7 视觉返修」两行）。harness 的局限：不包含宿主壳（侧栏、Cordis 装配、真实路由与激活门禁），保存后的 Toast 与列表刷新只在 jsdom 测试覆盖；浅色模式下 kit 卡片与页面同为白色（`design-platform.css` 浅色把 `bg-base` / `bg-layer-2` 都映射为 `neutral-bluish-00`，HR 等兄弟工作台同样如此），设计稿中的卡片描边来自原型样式。

Phase 2 验收记录（W10，2026-12-08；tools `feat/hr-admin`）：

- 子智能体（glm-5.3-flash / high，不再派生子代理）开发，主智能体按 §12.1「Phase 2 验收」逐行审查与复跑，一次通过、零返修。
- 主智能体复跑 `uv run pytest tests/yootun tests/hr_comp_time tests/mcp tests/platform -q`：1320 passed（W4 终态 1275 → +45）；子智能体全仓 `uv run pytest -q`：6162 passed、17 skipped。
- `uv run python scripts/export_service_catalog_snapshot.py --scope yootun --check`：snapshot ok；legacy 快照零改动。
- `ruff check`（`access.py` / `server.py` / 四份测试）全绿；两份新测试 `ruff format --check` 干净；`server.py` 的 `ruff format --check` 差异为基线既有——HEAD 与工作区在 HR 管理区域（`@@ -53xx`–`-57xx`）的 format diff 逐行一致（21 行，`diff` 为空），本阶段零新增格式差异。
- `git diff --check` 通过；8 个改动文件末尾恰好一个换行。
- 代码审查：七工具守卫位于 `_op` 首行，先于 `confirm` / 幂等键 / DTO / `execute_idempotent_mutation`；`role_list` 由 `lambda` 改具名 `_op`；`employee_get` 的 DTO 上移到鉴权之后；`access_my_workbenches` 与 `employee_list` 无守卫；`src/` 无 `not_implemented` 残留；`access` 的测试消费方全部位于 `tests/hr_comp_time` 与 `tests/yootun`（在复跑目录内）。
- 数据库约束核对：`hr_employee.llm_key` 部分唯一索引 `uq_hr_employee_llm_key`（`scalar_one_or_none` 不会遇多行）；`hr_role.workbenches` JSONB NOT NULL（无 `jsonb_typeof` CHECK，见 §13）。
- yootun-agent 零改动（本阶段 yootun-agent 仓只有本文档提交）。
- 未执行：本地真实链路 e2e（本机 tools 服务 + yootun-agent Web + 真实激活 Key）与不同角色可见工作台截图验收——需先与需求方确认数据库写入（迁移 0100、测试角色 / 员工、Key 登记）与激活 Key 来源，确认后另列执行。

合入验收记录（2026-12-08；两仓本地合入，均未推送）：

- 拉取：yootun-agent `origin/main` 新增 6 个 IM 提交（A1–A5、B3、B4 与两份实施单回填：机器人工作目录派生与迁移、解绑二次确认、绑定上报等）；tools `origin/yootun` 新增 1 个提交（`feat(yootun): 新增 IM 机器人绑定登记表与 Workbench 两个写工具`：0099 迁移、`workbench_im_bot_bind` / `_unbind`、计数锁 +2）。
- yootun-agent：在 `feat/sysmgmt-workbench` 上 `merge main`，冲突 2 个文件（`dsh-workbench-mcp/src/whitelist.ts`、`tests/workbench-mcp.test.ts`：`WorkbenchCaller` 联合与 `CALLER_DOMAINS` 两侧各追加 caller）。解法为两侧都保留，顺序 `im-bots` → `sysmgmt-workbench` → `workbench-access`。验证：`dsh-workbench-mcp` 40、`dsh-workbench-access` 13、`dsh-sysmgmt-workbench` 12 + 62、`dsh-bundle-yootun` 26、`dsh-im-bots` 78 全部通过；`node yootun/scripts/typecheck-tests.mjs` 通过；`pnpm-lock.yaml` 仅新增两个 workspace link，node_modules 已满足。随后 `main` fast-forward 到开发分支。
- tools：在 `feat/hr-admin` 上 `merge yootun`，冲突 17 个文件（计数锁 9 份测试、registry / policies / taxonomy / service_catalog、workbench server、`docs/1116/yootun-mcp.md`、yootun 快照）。解法见 §6.8 合入实施修订与 §4.3 执行记录。验证：全仓 `uv run pytest -q` 首轮 6187 passed、1 failed（`test_workbench_im_bot_binding` 硬编码 `tools/list` 数 140，自动合并文件中漏改的计数）、1 error（`tests/media_generation/test_media_migration_0098.py::test_not_null_columns` teardown，单跑 6 passed，与 §12.4 既有偶发同款）；补修计数后 `tests/yootun tests/hr_comp_time tests/mcp tests/platform tests/media_generation` 1860 passed。`export_service_catalog_snapshot.py --scope yootun --check` snapshot ok，legacy 快照零改动。`ruff check` 对合并触碰的 `.py` 文件全绿；全仓 `ruff check src tests scripts` 的 46 个 error 全部位于 `scripts/` 的 4 个 legacy aiqicha 脚本（基线既有）。`ruff format --check`：`server.py` 与 `test_contract.py` 的差异为基线既有（HEAD 与合并后 hunk 数相同，本次改动行不在 hunk 内）；合并修订 0101 与 `test_schema_parity.py` 干净。随后 `yootun` fast-forward 到开发分支。

Phase 2 本机真实链路 e2e 验收记录（2026-12-08；在上述两仓合入后的 `main` / `yootun` 上执行；证据目录 `.ui-review/sysmgmt-phase2-e2e/`，被 Git 忽略、不入库）：

- 拓扑：隔离 `DSH_HOME` 的 Web 实例（`pnpm dsh --profile sysmgmt --patch apps/web/tests/pin-browse-picker.overlay.yml --no-open --port 18100`；profile 在 `$DSH_HOME/profiles/sysmgmt/` 下声明 bundles = `dsh-base` + `dsh-web-app` + `@yootun/dsh-bundle-yootun`，`node_modules/@yootun/dsh-bundle-yootun` 链接到本地包）+ 无头 Chrome（`playwright-core`）；Workbench / Agent MCP URL 指向本机网关身份代理（127.0.0.1:18002，补 `x-dofe-mcp-gateway-secret` / `x-dofe-auth-verified` / `x-dofe-api-key-id` / `x-dofe-tenant-id` / `x-dofe-sso-team-id` 头后转发到 tools，`Authorization: Bearer` 由客户端凭据库解析的激活 Key 自带，经 tools 既有 `McpGatewayIdentityMiddleware` 解析进 ContextVar）；tools 以 `uvicorn tools_dofe.main:app` 监听 127.0.0.1:18001，`DATABASE_URL` 指向从 `.env` 连接派生的一次性临时库并 `alembic upgrade head` 到 `20261207_0101`（共享开发库停在 0098，全程未动；会话绑定核验库名）。
- 激活：真实流程——UI 密码框输入企业 Key → 「Load available models」（真实 `ixicai.cn` 模型目录）→ 「Verify and enter」；插件把 `setupComplete: true / validationVersion: 1 / modelId` 写回 profile patch，凭据写 `$DSH_HOME/.credentials.yaml`。之后 4 次重启均免激活（`activatedNow: false`）。
- 场景与结果（每张同时截全页与侧栏 nav 元素；侧栏集合按 `nav[aria-label]` 内 `button[aria-label]` 与 5 个工作台的 zh / en label 精确匹配；服务端结果由同一把激活 Key 经代理直接调用 `workbench_hr_access_my_workbenches` 取得）：

| 场景 | 数据（临时库） | 侧栏可见工作台 | 服务端 `access` | 截图 |
|---|---|---|---|---|
| bootstrap | 库内零 Key | wx / xhs / douyin / hr / sysmgmt | `unrestricted` / `provisioning` | `00-bootstrap*.png`（另含激活门禁与激活完成两张） |
| 管理员 | 角色 `e2e_admin`（5 个）+ 员工 `E2E001`（Key = 激活 Key），经真实 MCP 写路径 `role_create` / `employee_create` 建立 | wx / xhs / douyin / hr / sysmgmt | `restricted` / `ok` / 5 个，`employee=E2E001`，`role=e2e_admin` | `01-admin*.png` |
| 仅抖音 + 小红书 | 员工改挂角色 `e2e_douyin_xhs`（douyin, xhs） | xhs / douyin（按侧栏固定 order 显示） | `restricted` / `ok` / `[douyin, xhs]` | `02-douyin-xhs*.png` |
| 未分配角色 | 员工 `role_id = NULL` | 无 yootun 工作台（仅官方面板） | `restricted` / `no_role` / `[]`，带 `employee` | `03-no-role*.png` |
| Key 未命中 | 员工 `llm_key` 改为不存在的值（库内仍有 1 个 Key） | 无 yootun 工作台 | `restricted` / `key_not_found` / `[]` | `04-key-miss*.png` |

  5 个场景控制台 error 与 pageerror 均为 0；侧栏集合与服务端集合逐一吻合。第一把 Key 录入后服务端立即由 `provisioning` 转为严格（D7）。
- 服务端角色校验探针（同一把激活 Key，经代理）：Key 未命中 → `workbench_hr_role_list` 返回 `SYSMGMT_FORBIDDEN`（`retryable=false`）；角色不含 `sysmgmt` → `SYSMGMT_FORBIDDEN`；管理员 → OK（3 个角色）；三种状态下共享读 `workbench_hr_employee_list` 均 OK。
- 分工：Playwright 场景脚本 `run-scene.mjs` 由子智能体（glm-5.3-flash / high，不再派生子代理）编写并做无服务冒烟（非零退出、stderr 仅稳定错误码），主智能体补两处（证据 `url` 只留 origin 不带 token；侧栏可见后等 4 秒再连续三次轮询一致才判稳定）；临时库 / 网关代理 / tools 启动 / 数据预置与切换 / 服务端探针脚本由主智能体编写，全部位于证据目录 `scripts/`。
- 作废运行：首轮误用默认 `--profile web`（不挂 yootun bundle），只看到官方面板、无激活门禁，产物移入 `invalid/`，不计入验收。
- 安全核对：Key 全文只出现在 `$DSH_HOME/.credentials.yaml`（DSH 凭据库，600 权限）；对证据目录全量扫描（日志 / JSON / PNG / 脚本 / patch）Key 与 `Bearer` 零命中；带 token 的 Web 入口 URL 不写入证据（证据 `url` 只保留 origin）；Web / 代理日志不记任何请求头值。
- 清理：停止 Web / 代理 / tools 三个进程，端口释放；临时库 `DROP DATABASE … WITH (FORCE)`，无残留；删除 `dsh-home`（含凭据）与 `__pycache__`；共享开发库仍为 0098；两仓工作区零改动。保留 `manifest.json`（脱敏汇总）、`evidence/*.json`、`screenshots/*.png`、三份服务日志与 `scripts/`（重跑时需重新派生临时库、重建 profile 并重新激活）。
- 未覆盖：步骤 1 的四个旧工作台业务回归（登录 / 采集 / 报表 / 台账）、步骤 2–13 的页面功能与断网 fail-open、经真实网关（而非本机代理）的生产端点、多用户并发的角色变更。

页面操作 e2e 与跨端契约修复（2026-12-08；需求方在 Desktop 真机上发现后补做，同一拓扑）：

- 发现（真实链路，jsdom 与视觉 harness 均未暴露）：① **写响应契约不一致**——client `readRoleMutation` 读 `payload.role`、`readEmployeeFull` 读 `payload.employee`，服务端 `project_role` / `project_employee_full` / `project_employee_written` 返回扁平，新增 / 编辑角色与员工在页面上报「服务暂时不可用，请稍后重试」（`INTERNAL_ERROR`）而服务端已写入，编辑弹窗报「员工不存在」、小眼睛报「Key 获取失败」；② **Update 可选字段省略即拒**——client 留空不发键，tools `HrRoleUpdateInput.description` 与 `HrEmployeeUpdateInput.real_name / department / department_path` 无默认值且 FastMCP 按函数签名把它们列为 required → `VALIDATION_ERROR`「Invalid input」，服务端未写入；**Host 路由丢弃显式 null**——`roleId: null`（取消分配）到不了服务端；③ 官方 Modal 默认 380px，「清除 Key」勾选与提示文案折行。根因是两侧各自用自己以为的形态做 mock 测试且都通过，没有任何跨端契约校验。
- 修复（两侧）：tools——`employee_get` → `{employee}`，`employee_create / update` → `{employee, idempotentReplay}`，`role_create / update` → `{role, idempotentReplay}`（与列表 `{items}`、`access` 的嵌套风格一致）；两个 Update 的可选字段在 DTO 加 `= None` 且函数签名改为 keyword-only 默认值（inputSchema 不再 required）；7 个服务端用例改为嵌套访问并断言外层键集，新增 `test_update_omitted_optional_fields_are_cleared`；契约文档 §4.10 与快照同步；四目录 1347 passed。yootun-agent——`validateActionArgs` 透传显式 null（`ActionArgs` 加 `null`）；Update 留空字段显式发 `null`（Create 仍省略）；员工 / 角色弹窗 `Modal` 加 `className=dialogWide`，css 双类名覆盖为 `min(560px, 100%)`；两条 payload 投影用例同步；包测试 host 12 + client 62、build、yootun 测试类型门禁通过。
- 修复后页面操作 e2e（17 步，每步独立进入页面并核对服务端；`manifest-ui.json`，不入库）：

| 步骤 | UI 现象 | 服务端核对 |
|---|---|---|
| 新增角色（勾抖音 + 小红书） | 弹窗关闭、无错误 | 角色行存在，`workbenches=[xhs, douyin]` |
| 编辑角色改名 | 弹窗关闭；code 只读、名称回填 | 名称已改 |
| 新建空角色 | 列表显示「None (no workbench)」 | 角色存在 |
| 新增员工（选系统管理员 + 填 Key） | 弹窗关闭；弹窗宽 560px | 员工 `roleCode=admin`、`llmKeySet=true`、掩码非空；`access` 由 `provisioning` 转 `restricted/ok/5 个` |
| 列表刷新 | 行显示掩码 | 列表文本不含 Key 全文 |
| 小眼睛「Show key」 | 出现「Hide key」；全文与激活 Key 一致（布尔记录，全文态不截图）→「Hide key」后恢复掩码 | — |
| 打开编辑弹窗 | 全字段回填、Account 只读、Key 以掩码回填、无「员工不存在」、Save 可用 | — |
| 编辑员工改角色为「仅抖音 + 小红书」 | 弹窗关闭；**不重启**侧栏立即变为只剩 XHS + Douyin（`access.refresh()` 生效） | `roleCode` 已改；`access` 返回 `[xhs, douyin]`；本人因此失去 `sysmgmt`，工作台按设计被撤回 |
| 经 SQL 改回 admin 后重新进入 | 侧栏恢复 5 个 | `access` 返回 5 个 |
| 删除有员工的角色 | 行内 Delete 禁用，悬停文案「1 employees still hold this role; reassign them first.」 | 角色仍有 1 名员工 |
| 删除空角色 | 弹窗关闭、列表移除 | 角色不存在 |
| 编辑种子管理员取消勾选系统管理 | 勾选态显示警示，取消后警示消失（未保存） | — |
| 账号重复新增 | 弹窗保持打开，提示「Account already exists」 | 未新增行 |
| 并发冲突（弹窗打开后另一管理员经 MCP 先改部门） | 本地保存被拒，出现「Reload」；点击后表单重置为服务端值（部门为另一管理员的值，本地花名未写入） | 服务端花名仍为旧值 |

  控制台 error 与 pageerror 均为 0。
- 验收缺口与加固项：此前 jsdom 用 client 自以为的嵌套形态 mock、服务端测试只断言服务端自己的扁平投影，两侧都绿但没有对齐。本次以本机真实链路 e2e 作为跨端契约校验；后续加固项：在 client 测试中引入从 tools 真实响应导出的 fixture（或跨仓契约快照），使形态漂移在单测层暴露。
- 作废运行：run2（脚本 `reload` 白屏，改 `goto`）、run3（修复前基线，暴露上述问题）、run4（修复后首轮，脚本把本人角色改成不含系统管理后被按设计踢出，12–17 无法进入）、run6（`--only` 传参格式与 10 / 13 / 17 的定位写法）。有效结果为 run5（01–09、11、12、14–16）+ run7（10、13、17）。

环境既有问题（非本次引入，供参考）：`tests/hr_comp_time/test_migration_0097_hr_comp_time.py` 的 teardown 在本机偶发 `InsufficientPrivilege`（`dofe` 角色无 `pg_signal_backend`，`DROP DATABASE … WITH (FORCE)` 遇他角色后端时；本机 6 次全量运行出现 1 次，单跑 3 次均通过），0100 的 fixture 已带重试；bundle `im-composition.test.ts` 的 feishu setup 用例出现过一次竞态（原样重跑通过）；Node v25.9.0 与 `engines`（`^24.22.3 || >=26.13.1`）不一致只产生 warning。

## 13. 已知限制与 Phase 2 清单

本期接受：侧栏注册是 UI 层，系统管理工具的服务端授权自 Phase 2 起生效（§14）；Key 明文落库；解析只在启动与管理员写后触发（角色变更后需重启客户端或由管理员保存触发刷新，本机 e2e 以重启验证）；管理员可去掉自己角色的 `sysmgmt`（警示 + 种子 admin 兜底；服务端 `require_sysmgmt` 会同步拒绝其管理操作）；未激活 / 首次解析传输失败时 fail-open 全部注册（§12.4 e2e 的门禁截图可见，收紧为 fail-closed 仍为可选项）；`employee.list` 不分页（百人以内）；审计 `role` 行在 HR 审计弹窗查看。迁移 0100 的 `hr_role.workbenches` 为 JSONB NOT NULL 但无 `jsonb_typeof = 'array'` CHECK：经 MCP 写入的值一律经 Pydantic 校验为数组，读侧 `_valid_workbenches` 过滤未知枚举值；只有绕过应用层直接 SQL 写入 JSON `null` 才会在解析时抛 `TypeError` → 500（W1 已验收的 schema，本阶段不改迁移）。

Phase 2（维护者，tools 仓）：① ✅ 已完成（W10）：`services/hr/admin/access.py::resolve_my_workbenches` 实现「Key → 员工 → 角色」（§5.4 as-built），D7 严格 + §2.1.1 bootstrap；② ✅ 已完成（W10）：`role_*` / `employee_*` 写工具与 `employee_get` 加服务端角色校验（调用方角色须含 `sysmgmt`；未解析身份 → 拒绝；§6.3 末尾）；③ 不做：client 订阅凭证变化触发 `refresh()`（可选项，解析仍在启动与管理员写后触发）；④ 不做：把「首次传输失败」收紧为 fail-closed（可选项）。yootun-agent 零改动。

## 14. 安全边界

- 可见性控制（侧栏注册哪些工作台）是 UI 层；服务端授权自 Phase 2（W10）起对七个管理工具生效：`employee_get` / `_create` / `_update` 与 `role_*` 四工具在 `_op` 首行 `require_sysmgmt`，调用方角色须含 `sysmgmt`，否则 `SYSMGMT_FORBIDDEN`（不可重试、不落库、不写收据与审计）；bootstrap 期间（库内零 Key）放行。`employee_list` 仍不校验（HR 工作台共用读，只出掩码）；`access_my_workbenches` 是每个客户端的启动入口，不校验。网关身份 `identity.models_api_key` 由 MCP 网关注入，Workbench 面调用方无法伪造；直连 tools 服务（绕过网关）没有身份，判 `no_identity` → 全部拒绝。
- `llm_key` 以明文落库（页面要维护，无法只存哈希）。缓解：列表掩码、显示是显式动作、审计 / 日志 / 错误信封 / 幂等收据永不出现 Key、Host 路由 `no-store`；静态加密（pgcrypto 或应用层）留后续。
- Agent 面不可达是既有不变式（F9），本期用 `test_contract.py` 的 Agent 排除断言显式锁定。
- Host 路由信任判定复用 host-kit `permitted`（loopback + 同源）；client 不读 Cookie / storage / 本地路径；所有远端调用经 Host 同源路由。

## 15. UI demo 样式来源

| 图 | 内容 |
|---|---|
| [ui-demo-light.png](assets/sysmgmt-workbench/ui-demo-light.png) | 浅色四场景：员工信息 tab（含一行已点「显示」的全文态与两行未配置）、编辑员工弹窗、角色管理 tab（含空集合角色）、编辑角色弹窗（含警示行） |
| [ui-demo-dark.png](assets/sysmgmt-workbench/ui-demo-dark.png) | 深色：员工信息 tab 与编辑员工弹窗 |

demo 的样式来源是仓库 CSS 源文件的原样内联：`packages/client/ui-theme/src/styles/{base,design-platform,corner-shape}.css`（主题 token）、`yootun/packages/dsh-client-ui-kit/src/{page-shell,plugin-header,kpi-card,data-card,filter-bar,pager}.module.css`（kit 复合组件）、`yootun/plugins/dsh-hr-workbench/src/client/workbench.module.css`（表格、账号段、提示块、页脚说明）、`packages/client/ui-primitives/src/client/{Button,Tag,Input,SegmentedTabs,Modal,Checkbox,StateDot}.module.css`（官方原子控件）。交互版 HTML 不入库（分区规则：`features/assets/` 只放 PNG 与脱敏样本）；需要交互预览时按本段的样式来源用仓库 CSS 源文件重建。员工姓名取自 1203 实施单的脱敏样本（E001–E008），Key 为示意值。demo 中 KPI 文案「共 9 人」与词典 `kpi.employees.foot` 一致；demo 第 1 场景的角色过滤显示为静态下拉示意，真实实现用官方 `Menu`。

## 16. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-07 | `main` | 已确认并提交（W0 完成） |
| tools 合入 `yootun` | 2026-12-08 | `feat/hr-admin` → `yootun` | 分支基于 `yootun` @ 2026-12-07；W1–W4、W10 已验收提交；`yootun` 拉取到 IM 绑定登记表提交后合并：17 个冲突两侧保留、HR 域管理改号 §4.10、alembic 合并修订 0101、计数 194 / 148（§12.4 合入验收记录）；本机真实链路 e2e 在合入后的代码上通过（§12.4）；`yootun` 已 fast-forward 到开发分支并**推送到 `origin/yootun`**（2026-12-08）；本地开发分支已删除；页面操作 e2e 发现的跨端契约问题已修复并推送（§12.4「页面操作 e2e 与跨端契约修复」） |
| docker-helm 部署测试环境 | | — | 无改动；随 tools 常规部署 |
| yootun-agent 合入 `main` | 2026-12-08 | `feat/sysmgmt-workbench` → `main` | 分支从 `main` 切出；W5–W8 已验收提交；`main` 拉取到 6 个 IM 提交后合并：`dsh-workbench-mcp` 两处 caller 冲突两侧保留（§12.4 合入验收记录）；不同角色可见工作台的本机 e2e 截图在合入后的代码上通过（§12.4）；`main` 已 fast-forward 到开发分支并**推送到 `origin/main`**（2026-12-08，pre-push 钩子 typecheck 通过）；本地开发分支已删除；弹窗保存修复与宽度调整已推送，**需求方需用最新 `main` 重新打包客户端** |
| 发版 | | | |

## 17. 实施记录（每阶段验收通过后回填；分支栏写特性分支，提交主题用中文 Conventional Commits）

| 阶段 | 日期 | 仓 / 分支 | 提交主题 | 偏差与说明 |
|---|---|---|---|---|
| W0 | 2026-12-07 | yootun-agent `main` | `docs(yootun): 系统管理工作台实施单与 UI demo（W0）` | 无 |
| W1 | 2026-12-07 | tools `feat/hr-admin` | `feat(hr): 迁移 0100 新增 hr_role 与员工角色 / Key 列（W1）` | 0097 迁移测试一处修订、0100 fixture 清理加重试（§4.4）；`entities.py` 既有 ruff format 差异未动 |
| W2 | 2026-12-07 | tools `feat/hr-admin` | `feat(hr): 新增 HR 员工与角色管理服务层并扩展员工目录出参（W2）` | 新增 `admin/integrity.py`：完整性错误按被违反的约束名分类，修正实施单 §5.2 伪码「Key 冲突误报为账号冲突」；`create_employee` 补角色预检；`access.py` 未用 import 不落地、Phase 2 伪码保留并折行；§5.1–§5.5、§7.1、§7.2 已按实现回填 |
| W5 | 2026-12-07 | yootun-agent `feat/sysmgmt-workbench` | `feat(yootun): 新增 dsh-workbench-access 可见性基础设施并接入白名单与 bundle（W5）` | 实施单 §8.1 tsdown 版本笔误、§8.3 空 catch、§8.4 / §8.7 导出位置已按实现回填；§10.1 既有键序断言同步 |
| W6 | 2026-12-07 | yootun-agent `feat/sysmgmt-workbench` | `feat(yootun): 新增 dsh-sysmgmt-workbench Host 半（路由 / 8 action / 错误收敛）（W6）` | 5 个源文件与 §9.2–§9.6 逐字一致；包以 Host-only 中间形态落地（§9.1 实施修订）；§9.13「超 5 项拒绝」对 5 值封闭枚举不可构造，改记为去重收敛 |
| W3+W4 | 2026-12-08 | tools `feat/hr-admin` | `feat(hr): 新增 HR 员工与角色管理 8 个 Workbench 工具并同步 registry / 策略 / 目录 / 计数锁（W3+W4）` | 两单合并交付（server 模块级断言要求工具与 registry 同步）；修订见 §5.1、§6.3（写回执不含 Key、同键收据守卫、`idempotency_receipt_exists`、路径 B 哨兵统一、入参边界、`versioned`）、§6.4、§6.7（补 `tests/mcp/` 计数锁）、§6.8；验收返修两轮；本机真实 HTTP `tools/list` 冒烟：Workbench 面 146 个、8 个管理工具在列、inputSchema 均 `object`；全仓 6117 passed |
| W7 | 2026-12-08 | yootun-agent `feat/sysmgmt-workbench` | `feat(yootun): 新增 dsh-sysmgmt-workbench client 半并接入 bundle（W7）` | client 半 + 双半形态 + bundle 接入；验收返修两轮（编辑员工 `roleId` 恒为 null、KeyCell 竞态与 loading、弹窗目标 / 版本固化、全文失败落点、并发重载整体重置、台账载荷键 = 实际请求体）；偏差见 §3.3、§3.8、§9.7、§9.8 实施修订 |
| W7 视觉返修 | 2026-12-08 | yootun-agent `feat/sysmgmt-workbench` | `fix(yootun): 系统管理工作台视觉验收返修（部门路径回填 / 表单布局 / 同步时间格式）` | 用仓库外渲染 harness（真实组件 + 真实主题 / kit / 原子件 CSS + 模拟 Host API，无头 Chrome）对照设计稿：修复编辑弹窗部门路径丢失（保存会清空库值）、`.formField > label` 破坏官方 Checkbox 布局、Key 输入框不伸展、页头同步时间改为固定 UTC+8 的 `MM-DD HH:mm`；12 张截图控制台 0 错误、页面级横向溢出 0。与设计稿的有意差异：Key 默认密文（§9.8）、角色复选框顺序按 `WORKBENCH_IDS`（§3.7）、角色表不分页（§3.6） |
| W8 | 2026-12-08 | yootun-agent `feat/sysmgmt-workbench` | `feat(yootun): 四个既有工作台接入可见性并扩展 HR 审计枚举（W8）` | 四个工作台严格接入 `whileAllowed`（不加服务缺席兜底，见 §10.2 实施修订）；三个既有测试只补放行替身；HR 审计枚举 3 触点 + 2 测试 |
| W7 视觉返修 2 | 2026-12-08 | yootun-agent `feat/sysmgmt-workbench` | `fix(yootun): 角色弹窗字段 label 改用 fieldLabelBox 恢复纵排满宽布局` | 上一条收窄 `.formField > label` 时漏改 `RoleDialog`，harness 第三轮复核发现并修复 |
| W9 | 2026-12-08 | 三仓 | （文档提交） | 开发侧验收记录见 §12.4；tools 真实 HTTP `tools/list` 冒烟通过；视觉 harness 14 张截图通过；`pnpm run hygiene` 的 `vendor rescope` 为基线既有失败；§12.2 真机 13 步留给用户；两条特性分支未推送、未合入 |
| W10 | 2026-12-08 | tools `feat/hr-admin` | `feat(hr): 实现 Key → 员工 → 角色可见性解析与系统管理工具角色校验（Phase 2）` | 子智能体开发、主智能体验收一次通过、零返修；`access.py` `ok` 分支经 `_valid_workbenches` 收敛枚举（§5.4 Phase 2 实施修订）；七工具守卫在 `_op` 首行、幂等层之外（§6.3 Phase 2 实施修订）；§4.10 改写（§6.8 Phase 2 实施修订）；验收记录见 §12.4 Phase 2 段；本地真实链路 e2e 与不同角色截图验收另列，待与需求方确认数据库与激活 Key 后执行 |
| 合入 · yootun-agent | 2026-12-08 | `feat/sysmgmt-workbench` → `main` | `chore(yootun): 合并 main 最新提交到 feat/sysmgmt-workbench` | 拉取 `origin/main` 6 个 IM 提交后合并；冲突 2 个文件（`WorkbenchCaller` / `CALLER_DOMAINS` 两侧 caller 都保留，`im-bots` 在前）；5 包测试 + 类型门禁通过；`main` fast-forward；未推送 |
| 合入 · tools | 2026-12-08 | `feat/hr-admin` → `yootun` | `chore(yootun): 合并 yootun 最新提交到 feat/hr-admin` | 拉取 `origin/yootun`（IM 绑定登记表）后合并；冲突 17 个文件两侧保留；HR 域管理让路改号 §4.10（§6.8 合入实施修订）；alembic 双 head 加合并修订 0101（§4.3 执行记录）；自动合并文件中漏改的 3 处硬编码计数在首轮全仓测试中暴露并补修（§12.4 合入验收记录）；`yootun` fast-forward；未推送 |
| Phase 2 本机 e2e | 2026-12-08 | 两仓合入后的 `main` / `yootun` | （无代码改动；证据在 `.ui-review/sysmgmt-phase2-e2e/`） | 隔离 Web + 临时库 tools + 网关身份代理 + 真实激活；5 个可见性场景截图与 `access_my_workbenches` 返回逐一吻合，服务端 `SYSMGMT_FORBIDDEN` 三态探针符合预期；Playwright 脚本由子智能体编写；作废一轮（默认 web profile 未挂 yootun bundle）；Key 零泄漏；环境已清理（§12.4） |
| 推送 | 2026-12-08 | `main` → `origin/main`；`yootun` → `origin/yootun` | （推送 13 + 5 个提交，fast-forward） | 需求方确认后推送；推送前重新 fetch 核对远程无新提交、本地主干完整包含远程与开发分支、工作区干净、`.ui-review` 未被跟踪；yootun-agent pre-push 钩子 typecheck 通过；随后删除本地 `feat/sysmgmt-workbench` 与 `feat/hr-admin`（远程从未有过开发分支）；CI 验证由需求方执行（见 §16 备注） |
| 页面操作 e2e 与跨端契约修复 | 2026-12-08 | tools `yootun` + yootun-agent `main`（直接提交，均已推送） | tools `fix(hr): 管理写工具响应改为嵌套信封并放宽 Update 可选字段`；yootun-agent `fix(yootun): 系统管理弹窗保存修复与宽度调整` | 需求方 Desktop 真机发现后补做本机页面操作 e2e；三处跨端不一致（写响应形态、Update 可选字段省略、Host 路由丢 null）+ 弹窗宽度；两侧修复后 17 步全部通过（§12.4）；需求方需用 `main` 最新代码重新打包客户端 |
