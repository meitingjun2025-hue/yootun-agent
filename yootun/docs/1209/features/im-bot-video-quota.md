# im-机器人视频配额与员工归属 实施单

状态：已合入 `main` 并推送（2026-12-09，两轮）；本地真实数据 e2e 两轮通过（42 / 42、W1–W7）；线上真机待验收 ｜ 创建：2026-12-09 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 验收文档：[im-bot-video-quota-acceptance.md](im-bot-video-quota-acceptance.md) ｜ UI demo：[浅色](assets/im-bot-video-quota/ui-demo-light.png)、[深色](assets/im-bot-video-quota/ui-demo-dark.png) ｜ tools 分支：`feat/im-bot-video-quota` ｜ yootun-agent 分支：`feat/im-bot-video-quota`

本单解决三件事：① MCP 调用的操作者从 `unknown` 改为员工 `account`，并在 `im_bot_binding` 回填员工归属；② `media_generation_tasks` 记录员工 `account` 与微信机器人 `robot_id`；③ 按机器人绑定行长期控制微信视频生成次数，管理台可调整额度，创建任务出参返回剩余次数。全部改动只落在 yootun MCP 三面与 yootun-agent 客户端，legacy 五个 public route 与 REST 老路由零改动。

本文是实施智能体与验收人的唯一技术依据。**本文未覆盖的事实以源码为准**：tools 范式读 `src/tools_dofe/mcp/domains/yootun/` 与 `src/tools_dofe/services/{hr,im,media_generation}/`，客户端范式读 `yootun/plugins/dsh-sysmgmt-workbench/src/client/*` 与 `yootun/plugins/dsh-im-weixin-video/src/*`。实施中发现本文与源码不符，以源码为准并在交付报告「与实施单的偏差」一节列出，不自行发明约定。

## 0. 阅读指引与实施顺序

### 0.1 读者 → 必读

| 读者 | 必读 |
|---|---|
| tools 实施者（B1 / B2 / B3） | §1、§2、§3.1、§6.1–§6.5、§7.1 |
| yootun-agent 客户端实施者（B4 / B5） | §1、§2.3、§2.4、§3.2、§6.6、§6.7、§7.2 |
| 验收人 | §2、§7、§8 全部与验收文档 |

### 0.2 工单顺序（每单独立可交付、可验证；按序推进，前一单先定义完成）

| 工单 | 仓 / 分支 | 产出 | 完成定义 | 验证命令 |
|---|---|---|---|---|
| B0 | yootun-agent `feat/im-bot-video-quota` | 包装工具内部调用 MCP 的 guard / 审批 / 结果透传 spike | 结论明确：包装工具可行或退化 prompt 注入 | 手工 spike + 最小测试 |
| B1 | tools `feat/im-bot-video-quota` | 员工解析服务、15 处 `unknown` 替换 | 定向 pytest 通过；`created_by` / 审计 `actor_id` 为员工 `account` | `uv run pytest tests/hr tests/yootun tests/media_generation -q` |
| B2 | tools 同分支 | 迁移 0102、`employee_id` 回填、配额列、扣减服务、管理工具、列表出参 | 迁移往返通过；配额与归属测试通过 | `uv run pytest tests/im tests/yootun/test_workbench_im_bot_binding.py -q` |
| B3 | tools 同分支 | `robotId` 入参、扣减时机、`robotQuota` 出参、错误码、契约文档 | 两面创建工具 schema 与出参一致；扣减/幂等/回滚测试通过 | `uv run pytest tests/media_generation tests/yootun -q` |
| B4 | yootun-agent 同分支 | `dsh-im-weixin-video` 包装工具、`robotId` 自动附加、persona / policy / approval | 专用链路创建任务携带 `robotId`；普通会话零影响 | `pnpm --filter @yootun/dsh-im-weixin-video test && pnpm --filter @yootun/dsh-im-weixin-video build` |
| B5 | yootun-agent 同分支 | 系统管理台机器人绑定页员工/配额列、调整额度弹窗、媒体任务页机器人 ID / 创建人 | 包 test + build 通过；三档宽度、明暗主题、键盘可达 | `pnpm --filter @yootun/dsh-sysmgmt-workbench test && pnpm --filter @yootun/dsh-sysmgmt-workbench build` |
| B6 | 三仓 | 真实 MCP SDK 探测、本地联调、e2e、文档回填 | 验收文档 §3–§7 全过 | 按验收文档 |

B1–B3 在 tools 内按序推进；B4 依赖 B0 结论；B5 可与 B4 并行（契约以 §2 为准，client 用 fake face 测试）。合入 `yootun` / `main` 与推送在验收通过后由维护者确认，不在工单内。

### 0.3 全局不变式（违反即返工）

1. **只改 yootun 三面**：legacy 五个 public route（`xhs-operation` / `douyin-operation` / `wx-channels-operation` / `viral-video` / `tos-upload`）与 REST `/v1/tools`、`/v1/runs` 零改动；不写 legacy registry / policy / taxonomy / snapshot。
2. **Key 永不落库**：`identity.models_api_key` 只在 `resolve_actor` 内存查询；不写 `created_by`、不写日志、不记哈希、不进错误文案。
3. **`robotId` 是渠道标识不是身份**：只做追踪与配额，不参与鉴权 / 授权；不因为 `robotId` 放开或收紧任何工具权限。
4. **不传 `robotId` 完全兼容**：Workbench / Agent 普通调用行为不变（仅 `created_by` 从 `unknown` 变为 `account`）；出参形状不变。
5. **扣减只对视频且带 `robotId`**：图片任务、不带 `robotId` 的调用不碰配额。
6. **失败不退还**：任务 `failed` / `cancelled` / `expired` / `unknown` 不自动退还配额；管理员手工 `grant`。
7. **历史不回填**：`im_bot_binding.employee_id=NULL`、历史 `created_by=unknown` 保持原样。
8. **解绑即清除配额**：解绑删除绑定行；重新绑定新 `botId` 从 `0/0` 开始。
9. **配额管理仅系统管理**：`workbench_im_bot_quota_grant` / `revoke` 必须 `require_sysmgmt(db)`；`bind` / `unbind` 保持现状不加权限。
10. **文案 locale-owned**：客户端所有新增文案经 `t()`；zh 为键集事实源，en 全量同步。
11. **官方目录零改动**：yootun-agent 不改 `packages/`、`vendor/`、`apps/`、`docs/` 官方目录；内联改动先登记 `docs/inline-changes.md`。
12. **工具数量不写进代码 / 注释 / 测试 / 部署配置**：registry 的计数断言按既有机制更新，不在本仓写死 Workbench 工具总数。

## 1. 范围

### 1.1 已定决策（2026-12-09 与需求方确认）

| # | 决策 |
|---|---|
| 1 | 追踪 / 审计列统一存员工 `account`（直观、唯一、创建后不可改）；`im_bot_binding.employee_id` 保持外键 `employee_id` |
| 2 | 解析不到员工 → 记录 `unknown`，不拒绝调用 |
| 3 | 历史 `employee_id` / `created_by=unknown` 不回填 |
| 4 | `robotId` 可选；不传不扣配额、不校验绑定行，Workbench / Agent 普通调用不受影响 |
| 5 | 配额存 `im_bot_binding`，按绑定行独立，长期累计（不按日重置） |
| 6 | 扣减时机：受理时扣（预算之后、插入之前，与插入同事务）；失败不退还，管理员手工加 |
| 7 | 找不到绑定行 → 拒绝，提示“当前机器人无创建视频资格，请联系相关人员。” |
| 8 | 管理工具做全：`grant`（增加）+ `revoke`（减少），不做 `set` |
| 9 | 解绑保持现状（不加 `require_sysmgmt`）；解绑删除行、配额消失；重新绑定从 `0/0` 开始 |
| 10 | 剩余次数随创建出参返回（`robotQuota`），不做独立查询工具 |
| 11 | 微信链路传 `robotId`；客户端配套改 yootun-agent |
| 12 | 客户端 UI 同步展示员工归属、`bindingId`、配额、媒体任务创建人与机器人 ID |

### 1.2 侦察事实（决定方案形态；实施前无需重读）

| 项 | 现状 | 位置 |
|---|---|---|
| 鉴权链路 | 客户端 `Authorization: Bearer <MODELS_API_KEY>` → ixicai gateway `auth_request` → 注入 `X-Dofe-*`；客户端自报 `X-Dofe-Employee-Id` 等 scrub | `docker-helm.dofe.ai/runtime/mcp-gateway/mcp-context.inc.template`、`src/tools_dofe/mcp/core/gateway_identity.py` |
| 网关身份 | `McpGatewayIdentity` 含 `models_api_key`；`current_actor_id()` 返回 `member_id → principal_id → unknown` | `src/tools_dofe/mcp/core/gateway_identity.py` |
| 员工表 | `hr_employee.account` 唯一且创建后不可改；`llm_key` 部分唯一索引；`employee_id` 主键 | `src/tools_dofe/models/entities.py`、`services/hr/admin/employees.py` |
| 既有 Key 解析先例 | `resolve_my_workbenches`：`identity.models_api_key → normalize_llm_key → hr_employee.llm_key → role_id → hr_role.workbenches` | `services/hr/admin/access.py` |
| 操作者落点 | 约 15 处 `current_actor_id()`：HR 管理 9 处、media 2 处、抖音 3 处 | `mcp/domains/yootun/{workbench,agent}/server.py`、`services/douyin_operation/*` |
| 绑定表 | 13 列；`employee_id` 外键恒 NULL；无配额列 | `models/entities.py` `ImBotBinding`、`alembic/versions/20261207_0099_im_bot_binding.py` |
| 绑定服务 | `upsert_binding` / `delete_binding` / `list_bindings` / `project_binding`；`project_binding` 8 键 | `services/im/bindings.py` |
| 媒体表 | `created_by String(128) NOT NULL`（当前 `unknown`）；`robot_id String(128) NULL`（预留未写） | `models/entities.py` `MediaGenerationTaskRecord` |
| 媒体受理 | `accept_task` 已有 `robot_id` 形参但 handler 未传；流程：校验 → 预算 → 插入 → 返回 | `services/media_generation/acceptance.py` |
| 预算 | `robot_daily_max_requests=0` 未启用；`count_accepted_between` 支持 `robot_id` | `services/media_generation/budget.py`、`repository.py` |
| 媒体出参 | `MediaTaskCreateResult`：`id/channel/kind/status/created_at/idempotentReplay`；无配额字段 | `services/media_generation/results.py`、`mcp/domains/yootun/media_output.py` |
| 微信链路 | 专用 preset `yootun-weixin-video`；工具白名单含 `mcp__yootun-agent__yootun_video_task_create`；persona 无 `robotId` | `yootun/plugins/dsh-im-weixin-video/src/{policy,config,tools}.ts`、`yootun/packages/dsh-bundle-yootun/cordis.patch.yml` |
| 工具可见域 | 2026-12-09 起六个 `im_*` 工具只在专用 preset 可见；根级 `policy` 角色提供策略与自动批准 | `yootun/plugins/dsh-im-weixin-video/src/index.ts` |
| 同一 MCP | 普通会话与微信链路共用 `yootun-agent` endpoint、`serverName`、工具与 key；服务端无法区分 | `yootun/plugins/dsh-managed-mcp/src/{constants,supervisor}.ts` |
| 管理台 | 已有机器人绑定只读页签、媒体任务只读页签（展示 `createdBy`）；`sysmgmt-workbench` 已放行 `hr/im/media` 域 | `yootun/plugins/dsh-sysmgmt-workbench/src/client/{BotBindingsPage,MediaTasksPage}.tsx`、`yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` |
| 审批 guard | `PreToolDecision` 明确不支持改参数：`Input rewriting is excluded because arguments are already logged and presented.` | `packages/core/tools/src/contracts.ts` |

### 1.3 做与不做

**做**：

- tools：员工解析服务；15 处 `unknown` 替换为员工 `account`；`im_bot_binding.employee_id` 回填；迁移 0102 增加 `video_quota_total` / `video_quota_used` + CHECK；`services/im/quota.py` 扣减与管理；`workbench_im_bot_quota_grant` / `revoke`；列表与绑定出参带 `bindingId` / 员工 / 配额；两个视频创建工具增加可选 `robotId`；`accept_task` 受理时扣减；`MediaTaskCreateResult` 增加 `robotQuota`；错误码与契约文档；测试。
- yootun-agent：`dsh-im-weixin-video` 增加包装工具 `im_video_task_create`（自动附加 `robotId`）、policy 白名单、approval 双工具名、persona；`dsh-sysmgmt-workbench` 机器人绑定页增加员工归属 / 配额 / 调整额度，媒体任务页增加机器人 ID 与创建人展示；schema / action / locale / 测试。
- 文档：本实施单、验收文档、UI demo PNG、`docs/1116/yootun-mcp.md` §4.8 / §4.9 / §7、1207 后续实施单、1205 / 1209 实施单回填。

**不做**：

- 不改 legacy 五个 public route 与 REST 老路由。
- 不做按日机器人限额（`robot_daily_max_requests` 保持 `0`）。
- 不做配额自动退还。
- 不做跨重绑配额继承。
- 不做独立配额查询工具。
- 不做 `set`（全量覆盖）管理工具；`grant + revoke` 组合可实现任意调整。
- 不做员工信息页 / 角色页的字段变更（员工表本次无新增列）。
- 不改 `bind` / `unbind` 权限。
- 不改 docker-helm（无新路由 / 队列 / env）。

### 1.4 用户可见变化与回退

**用户可见变化**：

- 系统管理台「机器人绑定」页新增「员工归属」列与「视频配额」列组（总额 / 已用 / 剩余），每行新增「调整额度」操作；点击打开弹窗，可增加或减少额度，减少后总额不得低于已用。
- 系统管理台「媒体任务」页「创建人」从 `unknown` 变为员工 `account`；新增「机器人 ID」列；详情弹窗基本信息新增「创建人」「机器人 ID」。
- 微信机器人专用链路创建视频后，模型可依据出参 `robotQuota.balance` 提示剩余次数。
- 微信机器人配额不足或未绑定时，创建视频被拒绝并提示联系相关人员。

**回退**：

- tools 回退：应用代码回退；迁移 0102 可 `downgrade`（删配额列）；已写入的 `created_by` / `robot_id` / 配额数据需提前导出。
- yootun-agent 回退：`dsh-im-weixin-video` 回退到直接调用 MCP 创建工具（不传 `robotId`），服务端可选参数兼容；管理台回退配额列与调整入口。
- 数据回退：`im_bot_binding` 配额列随 downgrade 删除；`media_generation_tasks` 的 `created_by` / `robot_id` 保留。

## 2. 契约增量

### 2.1 tools 工具变更

| 面 | 工具名 | 读/写 | 入参增量 | 出参增量 | 错误码 | confirm | 幂等 | 权限 |
|---|---|---|---|---|---|---|---|---|
| Workbench | `workbench_im_bot_quota_grant`（新增） | 写 | `installId`、`platform`、`appId`、`amount(1..1_000_000)`、`confirm`、`idempotencyKey` | `{bindingId, videoQuota{total,used,balance}, idempotentReplay}` | `IM_BOT_BINDING_NOT_FOUND` | 是 | 是 | `sysmgmt` |
| Workbench | `workbench_im_bot_quota_revoke`（新增） | 写 | 同上 | 同上 | `IM_BOT_BINDING_NOT_FOUND`、`IM_BOT_QUOTA_BELOW_USED` | 是 | 是 | `sysmgmt` |
| Workbench | `workbench_im_bot_bind`（变更） | 写 | 无 | 行投影增加 `bindingId`、`employeeId`、`employeeAccount`、`employeeDisplayName`、`videoQuotaTotal`、`videoQuotaUsed`、`videoQuotaBalance` | 既有 | 否 | 唯一键 upsert | 既有 |
| Workbench | `workbench_im_bot_bindings_list`（变更） | 读 | 无 | 同上 | 既有 | — | — | `sysmgmt` |
| Agent | `yootun_video_task_create`（变更） | 写 | 可选 `robotId(1..128)` | 可选 `robotQuota{total,used,balance}` | `MEDIA_ROBOT_QUOTA_NOT_FOUND`、`MEDIA_ROBOT_QUOTA_EXHAUSTED` | 是 | 是 | 既有 |
| Workbench | `workbench_video_task_create`（变更） | 写 | 可选 `robotId(1..128)` | 可选 `robotQuota{total,used,balance}` | 同上 | 是 | 是 | 既有 |
| Workbench | `workbench_media_tasks_list`（变更） | 读 | 无 | 列表项增加 `robotId`（可空） | 既有 | — | — | 既有 |
| Workbench | `workbench_media_task_get`（变更） | 读 | 无 | 详情增加 `createdBy`、`robotId`（可空） | 既有 | — | — | 既有 |

工具数量不变（不新增工具，只变更 schema / 出参）；`registry.py` 的 `_write` / `_read` 登记、`policies.py` 分组、`service_taxonomy.json`、snapshot、`docs/1116/yootun-mcp.md` 同步更新。

### 2.2 员工字段口径

| 列类型 | 字段 | 说明 |
|---|---|---|
| 追踪 / 审计列（`media.created_by`、HR `actor_id`、抖音 `created_by` / `updated_by`） | `account` | 员工账号，唯一、创建后不可改、人类可读（如 `E001`） |
| 外键列（`im_bot_binding.employee_id`） | `employee_id` | 主键 UUID，外键约束 |
| 出参展示 | `employeeId` + `employeeAccount` + `employeeDisplayName` | 客户端只展示 `employeeAccount`（2026-12-09 需求方确认不显示姓名）；`displayName` 保留在出参；外键用于关联 |

### 2.3 配额字段口径

| 字段 | 类型 | 语义 |
|---|---|---|
| `video_quota_total` | `INT NOT NULL DEFAULT 0` | 累计分配的视频生成次数 |
| `video_quota_used` | `INT NOT NULL DEFAULT 0` | 累计已消耗次数（视频任务受理成功 +1） |
| `videoQuotaBalance` | 出参计算值 | `total - used`；不落库 |

约束：`CHECK (video_quota_used <= video_quota_total)`；新绑定行默认 `0/0`；重复上报不重置配额；解绑删除行即清除配额。

### 2.4 客户端 Host action 增量

| Action | 工具 | 域 | 入参 | 幂等键模板 |
|---|---|---|---|---|
| `binding.quota.grant`（新增） | `workbench_im_bot_quota_grant` | `im` | `installId`、`platform`、`appId`、`amount` | `im:bot:quota-grant:{installId}:{platform}:{appId}:{attempt}` |
| `binding.quota.revoke`（新增） | `workbench_im_bot_quota_revoke` | `im` | 同上 | `im:bot:quota-revoke:{installId}:{platform}:{appId}:{attempt}` |

`sysmgmt-workbench` caller 已放行 `im` / `media` 域，`dsh-workbench-mcp` 白名单零改动。

### 2.5 错误码

| 错误码 | 触发 | 文案 | 可重试 |
|---|---|---|---|
| `MEDIA_ROBOT_QUOTA_NOT_FOUND` | `robotId` 非空但找不到绑定行 | `This bot is not allowed to create videos; contact an administrator.` | 否 |
| `MEDIA_ROBOT_QUOTA_EXHAUSTED` | 绑定行余额不足 | `This bot has used all video generation requests; contact an administrator.` | 否 |
| `IM_BOT_QUOTA_BELOW_USED` | `revoke` 后总额低于已用 | `The new quota cannot be lower than the used count.` | 否 |
| `IM_BOT_BINDING_NOT_FOUND` | 管理工具找不到绑定行 | `The bot binding was not found.` | 否 |

全部加入 `ACCEPTANCE_RETRIABLE_REJECTIONS`（零副作用、删收据不烧键、同键可重试）。错误文案不泄露 `app_id`、绑定行、SQL、堆栈。文案沿用 media 现有英文静态句子策略，中文由客户端 locale 映射。

### 2.6 幂等与写策略

- 配额管理工具：`confirm + idempotencyKey`，幂等收据 operation 见 §2.4；重放返回同一结果并重新鉴权。
- 视频创建工具：既有 `confirm + idempotencyKey` 不变；同键重放不重复扣减。
- `bind`：既有唯一键 upsert 不变。
- 管理工具扣减 / 增加与审计同事务。

## 3. 影响面

### 3.1 tools.dofe.ai

| 位置 | 改动 | 必改 |
|---|---|---|
| `alembic/versions/20261209_0102_im_bot_video_quota.py` | 配额两列 + CHECK；upgrade / downgrade | 是 |
| `src/tools_dofe/models/entities.py` | `ImBotBinding` 增加配额两列 + CHECK | 是 |
| `src/tools_dofe/services/identity/actor.py`（新） | `resolve_actor` / `resolve_actor_account` / `resolve_actor_employee_id` | 是 |
| `src/tools_dofe/services/hr/admin/employees.py` | 抽出 `find_employee_by_llm_key` | 是 |
| `src/tools_dofe/services/im/bindings.py` | `BindInput.employee_id`；`upsert_binding` 回填；`project_binding` 扩展 | 是 |
| `src/tools_dofe/services/im/quota.py`（新） | `consume_video_quota` / `grant_video_quota` / `revoke_video_quota` | 是 |
| `src/tools_dofe/mcp/domains/yootun/workbench/schemas.py` | 配额管理入参模型；媒体列表 / 详情出参模型 | 是 |
| `src/tools_dofe/mcp/domains/yootun/workbench/server.py` | 两个配额管理工具；`bind` 回填；列表出参；媒体列表 / 详情出参 | 是 |
| `src/tools_dofe/mcp/domains/yootun/agent/server.py` | 视频创建工具 `robotId`；`_media_task_create_op` 透传 | 是 |
| `src/tools_dofe/services/media_generation/acceptance.py` | 扣减时机；`created_by` 口径 | 是 |
| `src/tools_dofe/services/media_generation/results.py` | `RobotQuota`；`MediaTaskCreateResult.robot_quota`；列表 / 详情 `robotId`、`createdBy` | 是 |
| `src/tools_dofe/services/media_generation/projection.py` | 列表 / 详情投影新增字段 | 是 |
| `src/tools_dofe/services/media_generation/errors.py` | 两个配额错误码与文案 | 是 |
| `src/tools_dofe/mcp/domains/yootun/{registry,policies}.py` | 两个新工具登记；既有工具策略不变 | 是 |
| `src/tools_dofe/mcp/domains/yootun/service_taxonomy.json` | 新工具归入 `yootun.im-bot-binding` | 是 |
| `src/tools_dofe/mcp/domains/yootun/service_catalog.py` / snapshot | 同步 | 是 |
| `docs/1116/yootun-mcp.md` | §4.8 / §4.9 / §7 同步 | 是 |
| `docs/1209/im-bot-video-quota.md`（tools 侧实施记录） | 按 `docs/1205/` 先例编写 | 是 |
| `tests/im/`、`tests/media_generation/`、`tests/yootun/` | 单元 / 行为 / 迁移 / MCP 测试 | 是 |

### 3.2 yootun-agent

| 位置 | 改动 | 必改 |
|---|---|---|
| `yootun/plugins/dsh-im-weixin-video/src/tools.ts` | 包装工具 `im_video_task_create`；`currentBotIdOf`；`callMcpCreate` | 是 |
| `yootun/plugins/dsh-im-weixin-video/src/policy.ts` | 白名单：新增包装工具，移除 MCP 创建工具 | 是 |
| `yootun/plugins/dsh-im-weixin-video/src/config.ts` | `ApprovalConfig.innerToolName` | 是 |
| `yootun/plugins/dsh-im-weixin-video/src/approval.ts` | 自动批准匹配包装工具与内部 MCP 工具 | 是 |
| `yootun/plugins/dsh-im-weixin-video/tests/*` | `generation-turn`、`tool-visibility`、`workflow-integration`、`approval` | 是 |
| `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | persona 改为调用 `im_video_task_create` | 是 |
| `yootun/packages/dsh-bundle-yootun/tests/weixin-video-bundle.test.ts` | 断言白名单与 persona | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/schema.ts` | 绑定行员工 / 配额字段；媒体行 / 详情 `robotId`、`createdBy` | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/BotBindingsPage.tsx` | 员工归属列、配额列组、调整额度入口 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/MediaTasksPage.tsx` | 机器人 ID 列；创建人展示 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/MediaTaskDetailDialog.tsx` | 创建人 / 机器人 ID | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/{flows,workbench-ui,locales}.ts` | action / 状态 / 文案 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/{route,handlers}.ts` | 两个 action、幂等键校验、错误码 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/workbench.module.css` | 配额列、弹窗局部样式（token） | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/tests/*` | 绑定页、媒体页、弹窗、flows、host | 是 |
| `yootun/docs/1209/00-overview.md` | 登记本单 | 是 |
| `yootun/docs/1205/features/im-weixin-video.md`、`yootun/docs/1209/features/im-weixin-video-tool-scope.md` | 回填 `robotId` 与白名单变化 | 是 |
| 官方 `packages/**`、`vendor/**`、`apps/**`、`docs/**` | 不改 | 否 |
| docker-helm.dofe.ai | 不改（无新路由 / 队列 / env） | 否 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-09 | `main` | 实施单、验收文档、UI demo |
| tools 开发 | 2026-12-09 | `feat/im-bot-video-quota` | B1–B3 完成：`d0161ff`、`5c933e0`、`8ecfed1`；定向 pytest、迁移往返与 MCP 探测通过 |
| tools 合入 `yootun` | 2026-12-09 | `yootun` | 快进合入并推送 `origin/yootun`；合入后在 `yootun` 复验定向 pytest：670 passed、4 skipped。服务端是否上线以部署为准 |
| docker-helm 部署测试环境 | 待回填 | — | 无增量，按既有部署；部署后用 `curl tools/list` 核对 Agent 46 / Workbench 151，并确认 0102 迁移已执行 |
| yootun-agent 开发 | 2026-12-09 | `feat/im-bot-video-quota` | B4–B5 完成（提交「微信视频链路自动附加机器人 id 并支持管理台配额调整」）；包装工具、管理台 UI、受影响包 test/build/typecheck 与 bundle verifier 通过 |
| yootun-agent 验收修正 | 2026-12-09 | `feat/im-bot-video-quota` | 提交「管理台机器人绑定页按真实实例验收修正配额列与窄屏布局」：员工归属只留账号；配额列改为列头子标签 + 三个等宽子列；去掉列头组标题与「未分配」；操作列粘性可见；<640px 卡片化；调整额度后不再预加载媒体列表。host 24 + client 117 passed，build / typecheck-tests / build:check / lint / i18n / bundle verifier 通过 |
| yootun-agent 依赖归属 | 2026-12-09 | `feat/im-bot-video-quota` | `dsh-im-weixin-video` 按官方插件惯例补 `@deepseek-ai/dsh-llm` 的 `peerDependencies`（保留 `devDependencies`）；lockfile 无变化；72 passed；`hygiene` 的依赖 / publint / 可选依赖导入门通过 |
| B7 本地真实数据 e2e | 2026-12-09 | 两个本地分支 | 本机 tools（18001）+ 身份代理（18002）+ web 实例（18100）+ 本地库：Agent 面 46 工具连接；管理台调整额度、低于已用拦截、媒体任务创建人 / 机器人 ID、详情、筛选全过；UI 增加 3 次后 Agent 面创建扣减 1，出参 `robotQuota=8/6/2` 且任务行 `created_by=E001`、`robot_id=@im.bot`；42/42 通过。详见 §10 |
| B6 本地联调探测 | 2026-12-09 | 两个本地分支 | FastMCP `list_tools()`：Agent 46、Workbench 151；两面视频创建工具可选 `robotId`；新工具与列表 / 详情增量正确；测试库调用 grant / revoke 与带 `robotId` 创建通过。隔离 profile 复测发现 `dsh-im-weixin-video` 构建产物含未降级 `@Remote` 装饰器并启动失败，已用 tsdown `deps.neverBundle` 外置 `@deepseek-ai/dsh-llm` 修复并复测通过；微信真机未执行 |
| yootun-agent 合入 `main` | 2026-12-09 | `main` | 快进合入并推送 `origin/main`（需求方决定先合入，微信真机后补）；合入后在 `main` 复验：`dsh-bundle-yootun` 32、`dsh-im-weixin-video` 72、`dsh-sysmgmt-workbench` host 24 + client 117、`dsh-workbench-mcp` 41 全过，`build:check` 2 / 2；`lint`、`doc-sync`、`test:docs` 在同一棵树上已通过 |
| yootun-agent 额度弹窗修正 | 2026-12-09 | `fix/quota-dialog-captions` | 提交「额度弹窗补可见分组标题并对齐数字，按调整方式给出提示」：加可见标题「当前额度」「调整后」，数字左对齐，按调整方式给提示；client 118 passed，build / typecheck-tests / i18n / lint / `test:docs` 通过，真实实例明暗主题截图确认 |
| yootun-agent 本地微信链路 e2e | 2026-12-09 | `fix/quota-dialog-captions` | 本地实例 + 真实微信 bot 跑通 W1–W7（验收文档 §4.3）；发现并修复 `im_video_task_create` 恒返回 `im_bot_unresolved`（机器人 ID 改从主绑定聊天键解析，提交「微信视频任务创建改从绑定聊天键解析机器人 ID」）；包测试 81 / 81，build / typecheck-tests / oxlint 通过 |
| yootun-agent 第二轮合入 `main` | 2026-12-09 | `main` | 快进合入（额度弹窗修正、机器人 ID 解析缺陷修复两个修复提交，加验收回填）并推送 `origin/main`；合入后在 `main` 复验：`dsh-im-weixin-video` 81、`dsh-sysmgmt-workbench` host 24 + client 118、`verify-client-ui-i18n`、`typecheck-tests`、`build:check` 2 / 2、`doc-sync` 43 / 43、`test:docs` 21 / 21 全过；本地开发分支已删除 |
| 发版 | 待回填 | — | 负责人安排 |

## 5. 验收

- [x] tools：定向 `pytest` + 本地 `tools/list` 核对契约（两个新工具、两面视频创建工具 `robotId`、列表 / 详情出参）；
- [x] tools：迁移 0102 upgrade / downgrade 往返；配额并发与幂等测试；
- [x] yootun-agent：受影响包 `test` / `build`；`typecheck-tests`；
- [x] yootun-agent：本地真实实例三档宽度（1440 / 880 / 640）与明暗主题自动化通过（含 1366 / 1536 横滚、600 / 390 卡片）；键盘可达待真机；
- [x] 微信链路 e2e（本地实例 + 真实微信 bot）：创建视频携带 `robotId`、扣减、失败不退、额度用尽拒绝；线上真机 T4 / T5 / T7 / T9 待执行；
- [x] 管理台 e2e（本地真实数据）：调整额度、减少低于已用拒绝、列表刷新、首次进入媒体页签为最新数据；
- [x] 实施单 §4 回填完整；
- [ ] 逐项按 [验收文档](im-bot-video-quota-acceptance.md) §3–§7 执行。

## 6. 详细设计

### 6.1 数据模型与迁移

迁移 `20261209_0102_im_bot_video_quota.py`：

```python
def upgrade() -> None:
    op.add_column("im_bot_binding", sa.Column("video_quota_total", sa.Integer(), nullable=False, server_default="0"))
    op.add_column("im_bot_binding", sa.Column("video_quota_used", sa.Integer(), nullable=False, server_default="0"))
    op.create_check_constraint("ck_im_bot_binding_video_quota", "im_bot_binding", "video_quota_used <= video_quota_total")

def downgrade() -> None:
    op.drop_constraint("ck_im_bot_binding_video_quota", "im_bot_binding", type_="check")
    op.drop_column("im_bot_binding", "video_quota_used")
    op.drop_column("im_bot_binding", "video_quota_total")
```

实体增加两列与 CHECK；历史行默认 `0/0`。`media_generation_tasks` 无需迁移（`created_by` / `robot_id` 已存在）。

### 6.2 员工解析

`services/identity/actor.py`：

```python
@dataclass(frozen=True)
class Actor:
    employee_id: str
    account: str
    display_name: str

def resolve_actor(db: Session) -> Actor | None:
    identity = current_gateway_identity()
    if identity is None:
        return None
    if identity.member_id or identity.principal_id:
        return None  # 调用方 fallback 到 current_actor_id()
    key = normalize_llm_key(identity.models_api_key)
    if not key:
        return None
    row = find_employee_by_llm_key(db, key)
    if row is None:
        return None
    return Actor(row.employee_id, row.account, row.display_name)
```

`resolve_actor_account(db)`：命中返回 `account`；未命中返回 `current_actor_id()`（`member_id` / `principal_id` / `unknown`）。`resolve_actor_employee_id(db)`：命中返回 `employee_id`；未命中 `None`。Key 只在内存查询，不落库、不进日志、不记哈希。

### 6.3 替换 unknown

源码实际为 16 个调用点，全部改为 `resolve_actor_account(db)`：

- Workbench 11 处：HR 管理 10 处（`import_preview` / `import_commit` / `usage_register` / `usage_revoke` / `export` / `employee_create` / `employee_update` / `role_create` / `role_update` / `role_delete`）+ `_media_task_create_op` 1 处；
- Agent 1 处：`_media_task_create_op`；
- 抖音 4 处：`publish_schedule` 2 处、`ownership` 1 处、`promotion` 1 处。

其中 `import_preview` 与 `export` 的 `actor_id` 原在 `_op(db)` 外，实施时已移入 `_op` 内。历史 `unknown` 不回填。

### 6.4 绑定归属与配额

- `BindInput` 增加 `employee_id: str | None = None`；新行写入，更新行不覆盖既有 `employee_id`；解析不到写 `NULL`，不阻塞绑定。
- `upsert_binding` 不重置配额；`delete_binding` 删除行即清除配额。
- `services/im/quota.py`：
  - `consume_video_quota(db, robot_id)`：按 `platform='weixin' AND app_id=robot_id`、`bound_at ASC` 取第一行并 `with_for_update()`；找不到 → `MEDIA_ROBOT_QUOTA_NOT_FOUND`；原子 `UPDATE used=used+1 WHERE used<total`；`rowcount!=1` → `MEDIA_ROBOT_QUOTA_EXHAUSTED`；返回 `{binding_id,total,used,balance}`。
  - `grant_video_quota` / `revoke_video_quota`：按自然键锁行；`revoke` 校验 `new_total >= used`，否则 `IM_BOT_QUOTA_BELOW_USED`。
- 管理工具 handler：`require_sysmgmt(db)`；`confirm` + `idempotencyKey`；出参 `{bindingId, videoQuota, idempotentReplay}`；结构化审计日志。

### 6.5 媒体任务

- 两个创建工具增加可选 `robotId(1..128)`；`_media_task_create_op` 透传；`accept_task` 在预算之后、插入之前调用 `consume_video_quota`（仅 `kind=video` 且 `robot_id` 非空）。
- `MediaTaskCreateResult` 增加 `robot_quota: RobotQuota | None`；`to_projection` 仅非空时输出 `robotQuota`。
- `MediaTaskListItem` 增加 `robot_id`；`MediaTaskGetResult` 增加 `created_by`、`robot_id`；投影同步。
- 错误码加入 `ACCEPTANCE_RETRIABLE_REJECTIONS`。

### 6.6 微信链路 robotId 传递（已定：包装工具）

源码已确认：包装工具内部调用 MCP 工具时，`ToolExecutionPipeline.prepare` 仍走 `tools/pre-execute` 与审批，但审批请求的 `toolName` 是内部 MCP 工具名，现有 `approval.toolName` 配置正好匹配，专用 preset 下自动批准；包装工具本身不是 MCP 工具，`managed-mcp` 的 sessionGuard 直接放行，不触发审批。实施要点：

- 在 `dsh-im-weixin-video` 的 `tools` 角色注册 `im_video_task_create`，入参 `request/confirm/idempotencyKey`；execute 从 `ImSessionRecord.key`（`${botId}|${chatId}`）解析微信 `botId`，作为 `robotId` 调用 `ctx.tools.execute({ calls: [{ type: 'tool-call', id, name: 'mcp__yootun-agent__yootun_video_task_create', arguments: JSON.stringify({...args, robotId}) }], agent, signal })`（源码契约为 `calls: ToolCallBlock[]` 批量调用，取唯一结果），透传结果。
- `policy.ts` 白名单新增包装工具；MCP 创建工具保留在白名单内供内部调用（模型侧由 persona 明确禁止直接调用；如实测 `root.get` 不受 restriction 影响，可移除）。
- 审批配置保持 `approval.toolName` 为 MCP 创建工具名（内部调用自动批准）；包装工具本身不需要审批。
- persona 第 4 步改为调用 `im_video_task_create`。
- 内部调用的结果（成功投影 / 错误信封）原样透传；错误码不得改写为 `VALIDATION_ERROR`。

### 6.7 客户端 UI（员工信息与机器人 ID 展示）

本节是数据库字段与 MCP 工具变更在客户端的**唯一展示规范**：凡是服务端新增或改变语义的字段，客户端必须在对应页面有明确落点，不允许“服务端有、界面无”。UI 视觉与交互遵循 [plugin-ui-ux-standard.md](../../plugin-ui-ux-standard.md) 与系统管理台既有页面范式；本文只定义字段、落点、空值与状态。

#### 6.7.1 字段来源与展示落点总表

| 服务端字段 | 来源工具 | 客户端落点 | 展示形式 | 空值 / 特殊值 |
|---|---|---|---|---|
| `bindingId` | `workbench_im_bot_bindings_list` / `bind` | 机器人绑定页行 `title`；调整额度弹窗副标题 | mono，不占列宽 | 必有 |
| `employeeId` | 同上 | 不直接展示；用于关联 | — | `null` → 未归属 |
| `employeeAccount` | 同上 | 机器人绑定页「员工归属」列；窄容器卡片同名字段 | mono 次色，只显示账号（如 `E001`），不显示姓名 | `null` → 「未归属」 |
| `employeeDisplayName` | 同上 | 不展示（wire 字段保留，界面不呈现姓名） | — | — |
| `videoQuotaTotal` / `videoQuotaUsed` / `videoQuotaBalance` | 同上 | 机器人绑定页「视频配额」列组 | 三个数字落在与列头子标签重合的三个等宽子列，tabular；列头只显示子标签「总额 / 已用 / 剩余」，列组名「视频配额」仅供读屏 | 非微信行显示「—」（不支持视频配额） |
| `videoQuotaBalance=0` | 计算值 | 同上，「剩余」数字 | 数字标警示色；总额 > 0 时追加 Tag「已用尽」 | 总额与已用均为 0 时只显示 `0 0 0`，不加标签 |
| `createdBy` | `workbench_media_tasks_list` / `workbench_media_task_get` | 媒体任务页「创建人」列；详情弹窗「基本信息」 | mono 主色；`unknown` 显示「未知」 | `null` → 「未知」 |
| `robotId` | 同上 | 媒体任务页「机器人 ID」列；详情弹窗「基本信息」 | mono 次色；空显示 `—` | 非微信任务为 `null` |
| `robotQuota.total/used/balance` | 两个视频创建工具出参 | 微信链路模型回复（聊天文案，不是客户端页面） | 模型据 `balance` 提示「剩余 N 次」 | 仅 `robotId` 非空时存在 |

#### 6.7.2 机器人绑定页

在既有「机器人绑定」页签的表格中新增两组列与一个行内操作，既有列（平台 / 机器人 / App ID / 接入点 / 绑定时间 / 最近上报 / 状态）保持顺序与行为不变：

| 列 | 内容 | 宽度策略 |
|---|---|---|
| 员工归属 | 只显示 `employeeAccount`（mono 次色，单行省略 + `title` 全文）；无归属显示「未归属」次色 | 132–150px |
| 视频配额 | 列头只显示子标签 `总额 / 已用 / 剩余`；三个数字分别落在与子标签重合的三个等宽子列（58px、列间距 6px），表头与各行共用同一套网格模板，跨行逐列对齐；余额为 0 数字标警示色，总额 > 0 且余额为 0 追加 Tag「已用尽」；非微信显示 `—`（居中） | 最小 248px，随标签宽度自适应 |
| 操作 | 「调整额度」按钮（`ghost` + `sm`）；非微信行禁用并 Tooltip「仅微信机器人支持视频配额」；表格横向滚动时本列粘在滚动容器右侧 | 约 88px |

交互要求：

- 点击「调整额度」打开弹窗，带入该行 `bindingId` / 机器人 / App ID / 员工归属 / 当前额度。
- 调整成功后刷新绑定列表并显示成功回执；失败保留弹窗与输入。媒体任务列表只在已加载过时才随之刷新——未打开过的媒体页签保持未加载，首次进入时再拉取最新数据（提前拉取会让首次进入显示旧快照）。
- 列表加载失败显示重试；无权限显示 `SYSMGMT_FORBIDDEN` 文案；空列表显示空态。
- `bindingId` 不单独占列，放在行 `title` 与弹窗副标题，避免表格过宽。

#### 6.7.3 调整额度弹窗

| 区块 | 内容 |
|---|---|
| 标题 | 「调整视频额度」 |
| 副标题 | 机器人名称（平台）· App ID · 员工归属 |
| 当前额度 | 可见标题「当前额度」；总额 / 已用 / 剩余 三个只读数字，标签与数字在各列左对齐 |
| 调整方式 | 分段控件「增加 / 减少」，默认「增加」 |
| 数量 | 正整数输入，1–1,000,000；单位「次」 |
| 调整后预览 | 可见标题「调整后」；实时计算总额 / 已用 / 剩余；减少低于已用时预览显示警示色并禁用确认 |
| 提示 | 数量无效：「请输入 1–1,000,000 的整数。」；增加且有效：「调整后总额 = T + A = R。」；减少且有效：「减少后总额不能低于已使用次数（N）。」；减少后低于已用：警示色「调整后的额度不能低于已使用次数（N）。」 |
| 操作 | 取消在左，确认调整在右（主按钮）；提交中 disabled + `aria-busy` |

幂等键由客户端生成 32 位小写 hex attempt，模板见 §2.4；重复点击不重复提交；网络失败可重试。

#### 6.7.4 媒体任务页

- 「创建人」列从 `unknown` 改为员工 `account`（mono 主色）；`unknown` / `null` 显示「未知」次色。
- 新增「机器人 ID」列，展示 `robotId`（mono 次色）；非微信任务显示 `—`。列位置在「创建人」之后、「创建时间」之前。
- 详情弹窗「基本信息」增加两项：「创建人」「机器人 ID」；与既有字段同一网格，不新开分组。
- 列表与详情均不展示 `channel_request_json`；`robotId` 不进入任何日志或错误文案。

#### 6.7.5 响应式、主题与可访问性

| 容器宽度 | 布局 |
|---|---|
| ≥1120px | 机器人绑定页全列；媒体任务页全列 |
| 880–1119px | 机器人绑定页省略「接入点」列；员工归属与配额保留；媒体任务页省略「模型」列 |
| 640–879px | 机器人绑定页保持表格与单行三数字（子标签在列头，不需要竖排）；媒体任务页机器人 ID 列保留 |
| <640px | 机器人绑定页表格转卡片列表：每行一张卡，依次为平台与状态标签、机器人、安装 ID、App ID、员工归属（仅账号）、视频配额、首绑时间、「调整额度」（触达高度 44px）；容器 <480px 时卡片字段改为标签在上，保证 36 字符安装 ID 单行完整。媒体任务页沿用 [sysmgmt-media-tasks](../../1208/features/sysmgmt-media-tasks.md) 的表格横滚方案，不转卡片 |

其它要求：

- 明暗主题都使用官方 token，不写死色值；配额警示色用 `--dsw-alias-state-error-primary`。
- 所有数字列 `font-variant-numeric: tabular-nums`；表格内长 ID 单行省略并保留 `title` 全文，卡片内长 ID 完整换行（窄容器没有表格可对照）。
- 机器人绑定表在容器放不下全列时只在 `.tableWrap` 内横向滚动，「调整额度」列粘在右侧保持可见（1366 / 1440 / 1536 视口实测横滚 195–273px，按钮位置不变）。
- 键盘可达：调整额度按钮、弹窗分段控件、输入框、确认/取消均可 Tab 到达；Escape 关闭弹窗并把焦点还给触发按钮。
- 加载 / 空 / 错误 / 无权限 / 禁用五态齐全；不用空白或假数据掩盖。
- 文案全部经 `t()`；zh 为键集事实源，en 全量同步；新增键见 §6.7.6。

#### 6.7.6 新增文案键（zh 为事实源）

| 键 | zh | en |
|---|---|---|
| `bots.col.employee` | 员工归属 | Owner |
| `bots.col.videoQuota` | 视频配额 | Video quota |
| `bots.col.installId` | 安装 ID | Install ID |
| `bots.quota.total` | 总额 | Total |
| `bots.quota.used` | 已用 | Used |
| `bots.quota.balance` | 剩余 | Remaining |
| `bots.quota.exhausted` | 已用尽 | Exhausted |
| `bots.quota.unsupported` | 仅微信机器人支持视频配额 | Video quota is only available for WeChat bots |
| `bots.quota.adjust` | 调整额度 | Adjust quota |
| `bots.quota.title` | 调整视频额度 | Adjust video quota |
| `bots.quota.current` | 当前额度 | Current quota |
| `bots.quota.after` | 调整后 | After adjustment |
| `bots.quota.increase` | 增加 | Increase |
| `bots.quota.decrease` | 减少 | Decrease |
| `bots.quota.amount` | 数量（次） | Amount (requests) |
| `bots.quota.belowUsed` | 调整后的额度不能低于已使用次数（{used}）。 | The new total cannot be lower than the used count ({used}). |
| `bots.quota.increasePreview` | 调整后总额 = {total} + {amount} = {result}。 | Total after adjustment = {total} + {amount} = {result}. |
| `bots.quota.amountInvalid` | 请输入 1–1,000,000 的整数。 | Enter a whole number from 1 to 1,000,000. |
| `bots.quota.success` | 额度已更新 | Quota updated |
| `media.col.robotId` | 机器人 ID | Bot ID |
| `media.col.createdBy` | 创建人 | Creator |

### 6.8 数据与契约变更明细（before / after）

#### 6.8.1 `im_bot_binding`

| 项 | before | after |
|---|---|---|
| `employee_id` | 恒 `NULL` | 按上报 Key 解析员工 `employee_id`；未命中 `NULL`；更新行不覆盖 |
| `video_quota_total` | 不存在 | `INT NOT NULL DEFAULT 0`；管理员分配 |
| `video_quota_used` | 不存在 | `INT NOT NULL DEFAULT 0`；视频受理成功 +1 |
| 约束 | 无配额约束 | `CHECK (video_quota_used <= video_quota_total)` |
| 唯一键 | `(install_id, platform, app_id)` | 不变 |
| 索引 | `ix_im_bot_binding_employee`、`ix_im_bot_binding_bot` | 不变（配额按 `binding_id` / `platform+app_id` 查，无需新索引） |
| 解绑 | 删除行 | 不变；配额随行删除 |
| 重新绑定 | 新行 | 不变；配额 `0/0` |

#### 6.8.2 `media_generation_tasks`

| 项 | before | after |
|---|---|---|
| `created_by` | `current_actor_id()` → `unknown` | `resolve_actor_account(db)` → 员工 `account`；未命中 `unknown` |
| `robot_id` | 预留未写，恒 `NULL` | 微信链路 `robotId` → `botId`；不传保持 `NULL` |
| 表结构 | — | 无迁移（两列已存在） |
| 列表 / 详情出参 | 无 `robotId` / `createdBy`（详情） | 列表项增加 `robotId`；详情增加 `createdBy`、`robotId` |

#### 6.8.3 MCP 工具 schema 变更示例

`yootun_video_task_create` / `workbench_video_task_create` 入参增量：

```json
{
  "request": { "channel": "ark", "model": "doubao-seedance-2-0-mini-260615", "content": [] },
  "confirm": true,
  "idempotencyKey": "3f2b…",
  "robotId": "@im.bot"
}
```

出参增量（仅 `robotId` 非空时）：

```json
{
  "id": "ark_video_5a6f…",
  "channel": "ark",
  "kind": "video",
  "status": "queued",
  "createdAt": "2026-12-08T08:50:00Z",
  "idempotentReplay": false,
  "robotQuota": { "total": 60, "used": 8, "balance": 52 }
}
```

`workbench_im_bot_quota_grant` 入参 / 出参：

```json
{
  "installId": "6f1c…",
  "platform": "weixin",
  "appId": "@im.bot",
  "amount": 10,
  "confirm": true,
  "idempotencyKey": "im:bot:quota-grant:6f1c…:weixin:@im.bot:0123456789abcdef0123456789abcdef"
}
```

```json
{
  "bindingId": "b7f3…",
  "videoQuota": { "total": 60, "used": 7, "balance": 53 },
  "idempotentReplay": false
}
```

`workbench_im_bot_bindings_list` 行投影增量：

```json
{
  "bindingId": "b7f3…",
  "employeeId": "e001…",
  "employeeAccount": "E001",
  "employeeDisplayName": "张三",
  "videoQuotaTotal": 50,
  "videoQuotaUsed": 7,
  "videoQuotaBalance": 43
}
```

### 6.9 客户端 UI 状态矩阵

| 状态 | 机器人绑定页 | 调整额度弹窗 | 媒体任务页 |
|---|---|---|---|
| 加载中 | 骨架行 + `aria-busy` | 打开时显示当前额度骨架 | 骨架行 |
| 空数据 | 「暂无机器人绑定」+ 说明 | — | 「暂无媒体任务」 |
| 加载失败 | 错误条 + 重试 | 保留弹窗 + 行内错误 + 重试 | 错误条 + 重试 |
| 无权限 | `SYSMGMT_FORBIDDEN` 文案，不显示数据 | 同左 | 同左 |
| 禁用 | 非微信行「调整额度」disabled + Tooltip | 提交中 disabled + `aria-busy` | — |
| 成功 | 列表刷新 + 成功回执 | 关闭弹窗 + 成功回执 | — |
| 空值 | 未归属 / 已用尽 / 非微信 `—` | 员工归属为空时副标题显示「未归属」 | 创建人 `unknown` → 「未知」；机器人 ID `null` → `—` |

交互细节：

- 调整额度成功后刷新机器人绑定页；媒体任务页已加载过才刷新，未打开过则留到首次进入再拉取；失败不清空输入。
- 弹窗打开时焦点落在「调整方式」分段控件；Escape 关闭并把焦点还给触发按钮。
- 表格行 `title` 提供 `bindingId` / 完整 App ID / 完整接入点；窄容器卡片不显示 `title` 以外的额外提示。
- 配额数字列右对齐、tabular，表头子标签与数字逐列重合；「已用尽」用警示色 Tag，颜色不作为唯一信息（同时有文字）。

## 7. 测试计划

### 7.1 tools

| 模块 | 用例 |
|---|---|
| `resolve_actor` | 命中 / 未命中 / 无身份 / 空 Key / NFKC+strip |
| `find_employee_by_llm_key` | 精确匹配 / 空白不匹配 |
| `consume_video_quota` | 扣减成功 / 找不到行 / 余额不足 / 并发 / 事务回滚 |
| `grant` / `revoke` | 增加 / 减少 / 低于已用 / 不存在 / 幂等重放 |
| `upsert_binding` | 新行写 `employee_id` / 更新行不覆盖 / 配额不重置 |
| `project_binding` | 12 键 / 时间格式 / 配额计算 |
| 迁移 | 0102 upgrade / downgrade 往返 / CHECK / 历史行默认 |
| MCP | 两个创建工具 `robotId` 有无 / 扣减 / 不扣 / 错误码 / 出参 `robotQuota` / 幂等不重复扣 / 插入失败回滚 |
| 管理工具 | 权限 / 幂等 / 错误码 / 审计 |

### 7.2 yootun-agent

| 包 | 用例 |
|---|---|
| `dsh-im-weixin-video` | `generation-turn` 携带 `robotId`；`tool-visibility` 只见包装工具 + 查询工具；`approval` 双工具名自动批准；`workflow-integration` 全链路 |
| `dsh-sysmgmt-workbench` | 绑定页员工 / 配额列；调整额度弹窗增减 / 错误 / 幂等键；媒体页机器人 ID / 创建人；详情弹窗；三档宽度；明暗主题；键盘 |
| `dsh-workbench-mcp` | 域门不变（`im` / `media` 已放行） |

### 7.3 真实 MCP SDK 与 e2e

- `tools/list`：两个新工具 schema；两个创建工具可选 `robotId`；列表 / 详情出参新增字段。
- `tools/call`：成功 / 错误路径；`robotQuota` 出参。
- 微信链路 e2e（opt-in）：发图 → 确认 → 创建视频携带 `robotId` → 扣减 → 剩余次数提示。
- 管理台 e2e：调整额度 → 创建任务扣减 → 列表刷新。

## 8. 风险与回滚

| 风险 | 影响 | 缓解 |
|---|---|---|
| 包装工具内部调用触发 guard / 审批卡住 | 微信链路无法创建视频 | B0 spike 验证；`approval.innerToolName` 双匹配；失败退化 prompt 注入并登记 |
| `robotId` 客户端自报可绕过 | 配额可被规避 | 定位为业务控制而非安全边界；内部系统可接受；后续可网关签名增强 |
| 解绑删除行导致配额丢失 | 重新绑定需重新分配 | 已确认接受；管理台提供 `grant` |
| 同一机器人多行绑定各自独立额度 | 额度不一致 | 已确认按行独立；管理台可按行调整 |
| 错误文案中英文策略不一致 | 客户端 locale 显示异常 | §9 确认；优先静态英文 + 客户端 locale |
| 员工 Key 未录入 | `created_by=unknown` | 已确认接受；管理员在 sysmgmt 录入 |
| 迁移失败 | 部署阻塞 | 迁移可 downgrade；先测试库验证 |

回滚：应用代码回退；迁移 0102 可 downgrade；已写入数据按需导出；客户端回退到不传 `robotId`。

## 9. 已确认决策（2026-12-09）

| # | 决策 | 结论 |
|---|---|---|
| 1 | 错误文案语言 | 沿用 media 现有英文静态句子 + 客户端 locale 映射；中文由客户端提供 |
| 2 | 媒体任务页「机器人 ID」列 | 本期做；列表与详情均展示 `createdBy` 与 `robotId` |
| 3 | 微信链路 `robotId` 传递 | 方案 A（包装工具）定稿：`im_video_task_create` 自动附加 `robotId`；源码确认内部 MCP 调用仍走审批且匹配既有 `approval.toolName`，专用 preset 下自动批准；包装工具本身不触发审批 |
| 4 | `douyin_operation` 服务层 `db` 作用域 | B1 实施时逐一确认；无 `db` 的点保持 `current_actor_id()` 并在交付报告登记 |
| 5 | 员工归属展示（2026-12-09 真实实例验收后需求方确认） | 只显示账号，不显示姓名 |
| 6 | 配额列形态（同上） | 列头不显示「视频配额」组标题，只留「总额 / 已用 / 剩余」；去掉「未分配」标签，只保留「已用尽」 |
| 7 | 表格横向滚动与窄容器（真实实例 e2e 结论） | 「调整额度」列粘性可见；<640px 转卡片；媒体任务页维持表格横滚 |
| 8 | `@deepseek-ai/dsh-llm` 依赖归属（2026-12-09 需求方确认） | 按官方插件惯例声明：`peerDependencies` 与 `devDependencies` 同时为 `workspace:*`。桌面打包只沿 `dependencies` + `peerDependencies` 取闭包并以 `--prod` 安装运行时，运行时值导入的包必须在这两段之内 |

方案 A 的源码依据：`packages/core/tools/src/pipeline.ts` 的 `prepare` 对每次工具调用先走 `tools/pre-execute`，`ask` 时调用 `approval.request({ toolName: exec.name, ... })`；包装工具内部调用 `ctx.tools.execute` 的 `exec.name` 仍是 MCP 创建工具名，因此命中 `dsh-im-weixin-video` 既有自动批准配置；包装工具自身不是 `mcp__` 前缀工具，`managed-mcp` 的 sessionGuard 直接放行。

## 10. 本地真实数据 e2e 记录（2026-12-09）

目的：在真实 tools 服务、真实 PostgreSQL 与真实 web 实例上验证本单全部链路，替代只靠假 MCP server 的集成用例。验证脚本与截图保存在仓库外（`/tmp`），不入库。

### 10.1 拓扑

```text
Playwright（系统 Chrome）
  └─ yootun-agent web 实例 127.0.0.1:18100（隔离 DSH_HOME，已激活态）
      ├─ @yootun/dsh-managed-mcp   → YOOTUN_AGENT_MCP_URL      → 127.0.0.1:18002/mcp/yootun-agent
      ├─ @yootun/dsh-workbench-mcp → YOOTUN_WORKBENCH_MCP_URL  → 127.0.0.1:18002/mcp/yootun-workbench
      └─ 同源 Host 路由 /api/desktop/yootun/{agent-status,workbench-access,sysmgmt-workbench}
身份代理 127.0.0.1:18002（补网关身份头：x-dofe-mcp-gateway-secret / x-dofe-auth-verified / x-dofe-api-key-id / tenant / team）
  └─ 本机 tools 127.0.0.1:18001（uvicorn，MCP_GATEWAY_SECRET）→ 本地 PostgreSQL（alembic 0102）
MCP SDK 直连（诊断）→ 18002 → 18001
```

激活态按激活页提交后的持久化形态直接写入隔离 `DSH_HOME`（`yootun-access.setupComplete=true`、`validationVersion=1`、凭证 `MODELS_API_KEY`），不走真实 ixicai 激活；浏览器侧拦截 `/api/desktop/dofe/**`，全程零触达生产域名（实测页面请求主机仅 `127.0.0.1:18100`）。媒体任务受理阶段零外部调用，本机未启动 worker，任务停留在 `queued`，未调用火山通道。

### 10.2 测试数据（本地库）

- `hr_employee`：`account=E001`、`llm_key` 为本地测试 Key、角色 `admin`（含 `sysmgmt`）。
- `im_bot_binding` 三行：微信 `@im.bot`（员工 `E001`，配额用于扣减验证）；企微 `e2e-wecom-app`（经 `workbench_im_bot_bind` 真实登记，员工 `E001`，验证非微信行显示 `—`）；微信 `legacy@im.bot`（SQL 构造的历史行，`employee_id=NULL`、`0/0`，验证不回填与空值展示）。

### 10.3 结果（42 / 42）

| 组 | 结论 |
|---|---|
| 连接与授权 | 设置页「智能体工具」已连接 46 个工具；侧栏按真实员工角色出现「系统管理」 |
| 机器人绑定页 | 员工归属仅账号；配额三列逐行与列头对齐（数字右缘 `[930, 994, 1058]` 与子标签重合）；`5/5/0` 显示「已用尽」；`0/0/0` 无标签；非微信行 `—` 且按钮禁用；历史行显示「未归属」 |
| 调整额度 | 增加 3 → 数据库 `8/5`、「额度已更新」、标签消失；减少至低于已用 → 行内错误、确认禁用、数据库不变 |
| 两面联动 | UI 增加额度后经 Agent 面 `yootun_video_task_create` 带 `robotId` 受理成功，`robotQuota=8/6/2`，任务行 `created_by=E001`、`robot_id=@im.bot` |
| 媒体任务页 | 首次进入即含最新任务；表头含创建人 / 机器人 ID；无 `robotId` 的任务机器人 ID 为 `—`；详情「基本信息」含创建人与机器人 ID；创建人筛选与空态正确 |
| 布局 | 1366 宽度表格横滚 243px 时「调整额度」位置不变且可见；1440 / 880 / 640 无页面级横向溢出；600 / 390 切换卡片（表格隐藏、按钮 44px、点击可开弹窗）；深色主题正常 |
| 运行面 | 无 pageerror / console.error / 4xx–5xx；仅访问本机 |

### 10.4 e2e 发现与处置

| # | 发现 | 处置 |
|---|---|---|
| 1 | 调整额度时预加载了媒体列表，首次进入媒体页签显示旧快照 | `reloadAfterQuota` 只在媒体列表已加载过时刷新（见 §4「yootun-agent 验收修正」），复测通过 |
| 2 | 1366–1536 视口下机器人绑定表横向溢出，「调整额度」落在可视区外 | 操作列粘性保持在滚动容器右侧（见 §4「yootun-agent 验收修正」） |
| 3 | `<640px` 卡片化未实现（§6.7.5 与 UI demo 第 5 帧的要求） | 补齐卡片列表与 480px 以下标签在上（见 §4「yootun-agent 验收修正」） |
| 4 | 需求方反馈：员工归属不要姓名、配额列未对齐、列头组标题多余、「未分配」含义不清 | 见 §9 决策 5–6（见 §4「yootun-agent 验收修正」） |

未覆盖：模型对话轮次内的工具调用（本机无模型通道，`im_video_task_create` 的自动附加 `robotId` 由 `workflow-integration.test.ts` 覆盖）；微信真机链路（T1–T10）；键盘可达。

### 10.5 demo 与实现的差异

UI demo 第 1 帧的「姓名次行」「列头组标题」「未分配」标签，以及第 2 帧的列宽，已被 §9 决策 5–7 取代；展示规范以 §6.7 为准，demo 仅作视觉基调参考。

### 10.6 第二轮：微信链路（本地实例 + 真实微信 bot）

拓扑在 10.1 基础上增加 media worker（火山通道用假密钥）与真实模型网关，机器人改为真实微信 bot 重新扫码绑定，身份代理补齐网关实际注入的身份头。环境、结果（W1–W7）、发现与未覆盖项见[验收文档 §4.3](im-bot-video-quota-acceptance.md)。
