# im-机器人视频配额与员工归属 验收文档

状态：开发侧自动验收与集成验收已通过（2026-12-09），待真机 ｜ 创建：2026-12-09 ｜ 依据：[im-bot-video-quota.md](im-bot-video-quota.md)（实施单）｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) 第四节

## 1. 验收范围与判定

验收对象：

- tools.dofe.ai：员工解析服务、15 处操作者替换、`im_bot_binding` 员工归属与配额、两个配额管理工具、两个视频创建工具的 `robotId` 与 `robotQuota`、媒体列表 / 详情出参增量、迁移 0102。
- yootun-agent：`dsh-im-weixin-video` 包装工具与 `robotId` 自动附加、persona / policy / approval；`dsh-sysmgmt-workbench` 机器人绑定页员工 / 配额列与调整额度弹窗、媒体任务页创建人与机器人 ID。
- 三仓联调：微信链路创建视频扣减与剩余次数提示、管理台调整额度。

判定规则：

- 开发侧自动验收（§3）全过，才进入集成与真机；
- 集成验收（§4）全过，才进入真机；
- 真机验收（§5）T1–T16 全过，且 §6 独立性与回归、§7 健壮性无未处置的阻断项，才算验收通过；
- 任一阻断项未过，按 §10 处置，不带病合入。

验收不覆盖：legacy 五个 public route 与 REST 老路由（零改动）、docker-helm 部署（零改动）、员工信息页 / 角色页字段（员工表本次无新增列）。

## 2. 前置条件

### 2.1 环境

| 项 | 要求 |
|---|---|
| 分支 | tools `feat/im-bot-video-quota`（基于 `yootun`）；yootun-agent `feat/im-bot-video-quota`（基于 `main`） |
| 构建 | tools `uv run alembic upgrade head` 到 0102；yootun-agent `pnpm run build:artifacts` 通过 |
| 数据库 | 测试库已执行 0102；至少 1 名员工已录入 `llm_key` 与 `role_id`；至少 1 条微信绑定行 |
| 微信 | 已绑定微信 bot；设置页把该 bot 的 `agentPreset` 选为 `yootun-weixin-video` |
| tools | Agent 面与 Workbench 面 MCP 已连接；两个创建工具、两个配额管理工具可用 |
| 账号 | 系统管理员 key（角色含 `sysmgmt`）；微信 bot 有主动发送额度 |

### 2.2 测试数据

- 员工：至少 2 名（管理员 + 普通员工），`account` 形如 `E001`；管理员角色含 `sysmgmt`。
- 绑定行：至少 3 条（微信 2 条：一条配额充足、一条配额为 0；企微 1 条：无视频配额）。
- 配额：充足行 `total=50, used=7`；用尽行 `total=20, used=20`；未分配行 `total=0, used=0`。
- 媒体任务：至少 1 条带 `robotId`、1 条不带，便于列表 / 详情对照。

### 2.3 观察点

- tools 台账：`im_bot_binding.video_quota_total/used`、`media_generation_tasks.created_by/robot_id`、审计日志 `actor_id`。
- MCP 审计日志：`api_key_id / tenant_id / principal_* / key_owner_type / delegated`；不含 Key。
- 客户端：机器人绑定页配额列、调整额度弹窗、媒体任务页创建人 / 机器人 ID、详情弹窗。
- 微信聊天：创建成功后的剩余次数提示；配额不足 / 未绑定时的拒绝提示。

## 3. 开发侧自动验收

逐条执行，记录命令、退出码、关键输出。

| # | 状态 | 命令 | 预期 |
|---|---|---|---|
| A1 | [x] | `uv run pytest tests/identity tests/yootun/test_workbench_hr_admin.py tests/yootun/test_workbench_hr_admin_access.py -q` | 通过：66 passed。员工解析与 HR 审计 `actor_id` 为 `account` |
| A2 | [x] | `uv run pytest tests/im tests/yootun/test_workbench_im_bot_binding.py -q` | 通过：46 passed。绑定归属、配额扣减、管理工具、列表出参全过 |
| A3 | [x] | `uv run pytest tests/media_generation tests/yootun/test_media_generation_tools.py tests/yootun/test_media_generation_workbench.py -q` | 通过：558 passed、4 skipped。`robotId`、扣减、`robotQuota`、幂等、回滚全过 |
| A4 | [x] | 一次性 PostgreSQL 测试库执行 `upgrade head` → `downgrade -1` → `upgrade head` | 通过：0102 往返通过；CHECK 存在；历史行默认 `0/0` |
| A5 | [x] | 两个 FastMCP server 调用 `list_tools()` | 通过：Agent 46、Workbench 151；两个新工具 schema；两面视频创建工具可选 `robotId`；列表 / 详情新增字段 |
| A6 | [x] | `pnpm --filter @yootun/dsh-im-weixin-video test` | 通过：72 passed。包装工具自动附加 `robotId`、可见域与自动批准全过 |
| A7 | [x] | `pnpm --filter @yootun/dsh-im-weixin-video build` | 通过：tsc + tsdown + bundle verifier |
| A8 | [x] | `pnpm --filter @yootun/dsh-sysmgmt-workbench test` | 通过：host 24 passed、client 114 passed |
| A9 | [x] | `pnpm --filter @yootun/dsh-sysmgmt-workbench build` | 通过 |
| A10 | [x] | `pnpm --filter @yootun/dsh-workbench-mcp test` | 通过：41 passed，域门不变 |
| A11 | [x] | `pnpm run build:artifacts` | 通过：8/8 gates |
| A12 | [x] | `pnpm run build:check` | 通过：2/2 gates |
| A13 | [x] | `node yootun/scripts/typecheck-tests.mjs --package dsh-im-weixin-video` 与 `--package dsh-sysmgmt-workbench` | 通过：测试类型错误 0 |
| A14 | [x] | `pnpm run lint` | 通过：退出码 0 |
| A15 | [x] | 两个插件目录分别执行 `node ../../scripts/verify-plugin-runtime-bundle.mjs` | 通过：runtime imports and chunks complete |
| A16 | [x] | `DSH_HOME` 指向一次性 profile 后 `pnpm dsh --profile web --patch yootun/packages/dsh-bundle-yootun/cordis.patch.yml --no-open --port 41234` | 通过：`dsh-im-weixin-video` 构建产物已用 `deps.neverBundle` 外置 `@deepseek-ai/dsh-llm`，`lib/index.js` 不再含未降级装饰器；完整启动日志无 `did not activate` / `failed to import` / `SyntaxError` |
| A17 | [x] | 三次 tools 提交的 `src/` / `tests/` / 迁移文件扫描 `models_api_key` 持久化、审计、日志与出参赋值 | 通过：仅既有 TOS 测试的“不得包含 Key”断言命中；Key 仅在 actor 内存查询，迁移无 Key 列 |

## 4. 集成验收

用假 MCP server、假 im media store、测试库跑完整链路；每项记录输入、工具调用序列、输出、断言。

| # | 状态 | 场景 | 覆盖证据 |
|---|---|---|---|
| I1 | 已覆盖 | 普通会话创建视频，不传 `robotId` | `tests/media_generation/test_media_acceptance_robot_quota.py::test_video_without_robot_id_does_not_touch_quota`、Agent 面创建工具测试 |
| I2 | 已覆盖 | Workbench 创建视频，不传 `robotId` | `tests/yootun/test_media_generation_workbench.py::test_video_robot_quota_and_task_projection` 无 `robotId` 分支 |
| I3 | 已覆盖 | 微信链路创建视频，传 `robotId`，配额充足 | `test_video_robot_quota_is_consumed_and_returned`、两面创建工具测试、`workflow-integration.test.ts` 断言自动附加 `robotId` 与 `robotQuota` |
| I4 | 已覆盖 | 微信链路创建视频，配额为 0 | `test_exhausted_robot_quota_rejects_without_side_effects` |
| I5 | 已覆盖 | 微信链路创建视频，绑定行不存在 | `test_missing_robot_binding_rejects_without_side_effects` 与 Agent / Workbench 缺绑定用例 |
| I6 | 已覆盖 | 同键重放 | `test_idempotent_video_replay_does_not_consume_quota_twice` 与幂等回放工具测试 |
| I7 | 已覆盖 | 同键不同参 | `tests/media_generation/test_media_acceptance.py` / 面上工具幂等冲突用例断言 `IDEMPOTENCY_CONFLICT` |
| I8 | 已覆盖 | 插入失败回滚 | `test_insert_failure_rolls_back_quota_consumption` |
| I9 | 已覆盖 | 管理台增加额度 | tools `test_quota_grant_and_replay`；yootun Host `binding.quota.grant` 与 flows 测试 |
| I10 | 已覆盖 | 管理台减少额度 | tools revoke 测试；yootun Host `binding.quota.revoke` 与 flows 测试 |
| I11 | 已覆盖 | 减少低于已用 | tools `test_quota_revoke_rejects_below_used`；Host 稳定码收敛测试 |
| I12 | 已覆盖 | 绑定行不存在 | tools `test_quota_not_found_does_not_burn_key`；Host `IM_BOT_BINDING_NOT_FOUND` 测试 |
| I13 | 已覆盖 | 重复上报绑定 | `test_bind_unbind_lifecycle_and_audit` 与 `test_bind_resolves_employee_on_first_write_only` |
| I14 | 已覆盖 | 解绑后重新绑定 | `test_bind_unbind_lifecycle_and_audit` 的精确删除 / 新行生命周期 |
| I15 | 已覆盖 | 无权限管理 | tools `test_quota_requires_sysmgmt` 与 Host / client 权限和稳定码测试 |
| I16 | 已覆盖 | 媒体列表 / 详情 | `test_video_robot_quota_and_task_projection` 断言列表 `robotId`、详情 `createdBy` / `robotId`，且无 `channel_request_json` |

## 5. 真机验收（待真机）

### 5.1 微信链路

| # | 步骤 | 预期 | 证据 |
|---|---|---|---|
| T1 | 设置页绑定微信 bot，`agentPreset` 选 `yootun-weixin-video` | 下一条消息命中专用 preset | 设置页截图 + 日志 |
| T2 | 管理台给该 bot 分配额度（如 5 次） | 列表显示总额 5 / 已用 0 / 剩余 5 | 管理台截图 |
| T3 | 发图 1–5，回复「确认生成」 | 创建视频携带 `robotId`；扣减 1；剩余 4 | 微信截图 + SQL |
| T4 | 生成成功后检查回复 | 回复含剩余次数提示（如“剩余 4 次”） | 微信截图 |
| T5 | 重复生成至剩余 0 | 每次扣减 1；剩余递减 | SQL + 截图 |
| T6 | 剩余 0 时再生成 | 拒绝；回复“次数已用完，请联系相关人员” | 微信截图 + 日志 |
| T7 | 用未绑定 `robotId` 的链路生成（如临时改配置） | 拒绝“当前机器人无创建视频资格” | 日志 |
| T8 | 生成失败（如通道异常） | 任务 failed；配额不退还；剩余不变 | SQL |
| T9 | 普通会话（非微信）创建视频 | `created_by` 为员工 `account`；`robot_id=NULL`；不扣配额 | SQL |
| T10 | 核对 tools 台账 | `media_generation_tasks.created_by` 非 `unknown`；`robot_id` 正确 | SQL 查询结果 |

### 5.2 管理台

| # | 步骤 | 预期 | 证据 |
|---|---|---|---|
| T11 | 打开「机器人绑定」页 | 新增员工归属列、配额列组、调整额度按钮 | 截图 |
| T12 | 点击「调整额度」→ 增加 10 → 确认 | 总额 +10；列表刷新；成功反馈 | 截图 |
| T13 | 点击「调整额度」→ 减少至低于已用 → 确认 | 行内错误“调整后的额度不能低于已使用次数”；不提交 | 截图 |
| T14 | 打开「媒体任务」页 | 创建人显示 `account`；新增机器人 ID 列 | 截图 |
| T15 | 打开媒体任务详情 | 基本信息含创建人、机器人 ID | 截图 |
| T16 | 三档宽度 + 明暗主题 | ≥1120 / 880–1119 / <640 无横向溢出；明暗主题正常 | 截图 |
| T17 | 空值与特殊值展示 | 未归属显示「未归属」；未分配显示「未分配」；剩余 0 显示「已用尽」；非微信配额显示 `—`；创建人 `unknown` 显示「未知」；机器人 ID 空显示 `—` | 截图 |
| T18 | 文案键 zh / en 同步 | 新增键 zh 为事实源、en 全量同步；`verify-client-ui-i18n` 通过 | 命令输出 |

### 5.3 参数矩阵

| # | 参数组合 | 预期 |
|---|---|---|
| P1 | `robotId` 1 字符 | 允许；按 1 字符匹配 |
| P2 | `robotId` 128 字符 | 允许 |
| P3 | `robotId` 129 字符 | `VALIDATION_ERROR` |
| P4 | `robotId` 空字符串 | `VALIDATION_ERROR`（min_length=1） |
| P5 | `amount=0` | `VALIDATION_ERROR` |
| P6 | `amount=1_000_001` | `VALIDATION_ERROR` |

## 6. 独立性与回归验收

| # | 用例 | 预期 |
|---|---|---|
| R1 | 普通会话（`standard` preset）创建视频 | 不传 `robotId`；行为不变；出参无 `robotQuota` |
| R2 | 旧客户端不传 `robotId` | 服务端可选参数兼容；创建成功 |
| R3 | `standard` / `minimal` preset | 插件列表、工具集、persona 不变；`im_*` 不可见 |
| R4 | 专用 preset 工具可见域 | 只见包装工具 + 查询工具 + 6 个 `im_*`；不见 MCP 创建工具 |
| R5 | 自动批准 | 包装工具与内部 MCP 工具都自动批准（仅专用 preset）；其他 preset `next()` |
| R6 | `dsh-workbench-mcp` 既有 caller | 域门行为不变；`sysmgmt-workbench` 仍到 `hr/im/media` |
| R7 | 员工信息 / 角色页 | 行为、文案键、测试零回归 |
| R8 | 机器人绑定页既有列 | 平台 / 机器人 / App ID / 接入点 / 绑定时间 / 状态不变 |
| R9 | 媒体任务页既有列 | 类型 / 任务 ID / 模型 / 状态 / 创建时间 / 错误码不变 |
| R10 | 官方目录 | `git diff --name-only` 不含 `packages/`、`vendor/`、`apps/`、`docs/` 官方目录 |
| R11 | legacy route | 五个 public route 的 `tools/list` 与行为不变 |
| R12 | 历史数据 | `im_bot_binding.employee_id=NULL`、历史 `created_by=unknown` 不回填 |
| R13 | 文案键完整性 | 无硬编码文案；新增键全部经 `t()`；zh / en 键集一致 |

## 7. 健壮性与故障注入

| # | 场景 | 预期 |
|---|---|---|
| F1 | 并发两次创建视频（同一 bot，余额 1） | 只有一个成功；另一个 `MEDIA_ROBOT_QUOTA_EXHAUSTED`；不超扣 |
| F2 | 并发 `grant` 与创建 | 总额与已用一致；无负数；无超扣 |
| F3 | 扣减后插入失败 | 事务回滚；配额不变 |
| F4 | 管理工具并发 `revoke` | 不出现 `total < used` |
| F5 | 数据库连接中断 | 返回稳定错误；不写半条数据 |
| F6 | `robotId` 含特殊字符 | 按 1–128 字符校验；精确匹配；不注入 |
| F7 | 配额列为负（人为 SQL） | CHECK 拒绝 |
| F8 | 员工 Key 被删除 | 解析不到 → `unknown`；调用不拒绝 |
| F9 | 管理台调整额度时网络失败 | 错误提示；可重试；不重复加（幂等键） |
| F10 | 弹窗重复点击确认 | disabled + `aria-busy`；不重复提交 |

## 8. 性能与资源

| # | 项 | 预期 |
|---|---|---|
| E1 | 创建视频受理耗时 | 扣减增加一次索引查询 + 一次 UPDATE；受理仍在毫秒级 |
| E2 | 列表查询 | 配额列为行内列，无额外 join；分页不变 |
| E3 | 管理台首屏 | 不因配额列显著变慢 |
| E4 | 并发 10 创建 | 无死锁；锁顺序固定（先选中行后 UPDATE） |
| E5 | 日志量 | 仅结构化字段；无敏感值；无高频刷屏 |

## 9. 交付物清单

- tools：迁移 0102、服务层、工具、测试、`docs/1116/yootun-mcp.md` 同步、`docs/1209/im-bot-video-quota.md` 实施记录。
- yootun-agent：`dsh-im-weixin-video` 包装工具与测试、`dsh-sysmgmt-workbench` UI 与测试、bundle patch 与测试。
- 文档：本验收文档、实施单、UI demo PNG（浅色 / 深色）。
- 证据：命令输出、SQL 查询结果、截图（三档宽度 + 明暗主题）、微信聊天截图。

## 10. 处置流程

- 任一阻断项未过：记录现象、复现步骤、日志、SQL 证据；不合入、不推送。
- 开发侧自动验收失败：修复后重跑该项及受影响项；不跳过。
- 集成验收失败：定位 tools / 客户端边界；修复后重跑 §4 全部。
- 真机验收失败：区分环境问题与代码问题；环境问题记录并重试；代码问题修复后重跑 §5。
- 所有阻断项关闭后，回填实施单 §4 与本文状态，提交验收报告。
