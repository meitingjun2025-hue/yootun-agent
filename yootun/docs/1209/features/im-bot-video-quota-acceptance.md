# im-机器人视频配额与员工归属 验收文档

状态：已合入并推送（2026-12-09；tools → `yootun`、yootun-agent → `main`）；自动验收、集成验收、本地真实数据 e2e 两轮通过——管理台 42 / 42（§4.2）、微信链路 W1–W7（§4.3，本地实例 + 真实微信 bot，火山通道假密钥）；线上真机剩 T4 / T5 / T7 / T9 ｜ 创建：2026-12-09 ｜ 依据：[im-bot-video-quota.md](im-bot-video-quota.md)（实施单）｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) 第四节

## 1. 验收范围与判定

验收对象：

- tools.dofe.ai：员工解析服务、15 处操作者替换、`im_bot_binding` 员工归属与配额、两个配额管理工具、两个视频创建工具的 `robotId` 与 `robotQuota`、媒体列表 / 详情出参增量、迁移 0102。
- yootun-agent：`dsh-im-weixin-video` 包装工具与 `robotId` 自动附加、persona / policy / approval；`dsh-sysmgmt-workbench` 机器人绑定页员工 / 配额列与调整额度弹窗、媒体任务页创建人与机器人 ID；本地真实数据 e2e（§4.2）及其验收修正（见实施单 §4）。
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
| A8 | [x] | `pnpm --filter @yootun/dsh-sysmgmt-workbench test` | 通过：host 24 passed、client 117 passed（验收修正后重跑） |
| A9 | [x] | `pnpm --filter @yootun/dsh-sysmgmt-workbench build` | 通过 |
| A10 | [x] | `pnpm --filter @yootun/dsh-workbench-mcp test` | 通过：41 passed，域门不变 |
| A11 | [x] | `pnpm run build:artifacts` | 通过：8/8 gates |
| A12 | [x] | `pnpm run build:check` | 通过：2/2 gates |
| A13 | [x] | `node yootun/scripts/typecheck-tests.mjs --package dsh-im-weixin-video` 与 `--package dsh-sysmgmt-workbench` | 通过：测试类型错误 0 |
| A14 | [x] | `pnpm run lint` | 通过：退出码 0 |
| A15 | [x] | 两个插件目录分别执行 `node ../../scripts/verify-plugin-runtime-bundle.mjs` | 通过：runtime imports and chunks complete |
| A16 | [x] | `DSH_HOME` 指向一次性 profile 后 `pnpm dsh --profile web --patch yootun/packages/dsh-bundle-yootun/cordis.patch.yml --no-open --port 41234` | 通过：`dsh-im-weixin-video` 构建产物已用 `deps.neverBundle` 外置 `@deepseek-ai/dsh-llm`，`lib/index.js` 不再含未降级装饰器；完整启动日志无 `did not activate` / `failed to import` / `SyntaxError` |
| A17 | [x] | 三次 tools 提交的 `src/` / `tests/` / 迁移文件扫描 `models_api_key` 持久化、审计、日志与出参赋值 | 通过：仅既有 TOS 测试的“不得包含 Key”断言命中；Key 仅在 actor 内存查询，迁移无 Key 列 |
| A18 | [x] | 验收修正后 `pnpm --filter @yootun/dsh-sysmgmt-workbench build`、`verify-plugin-runtime-bundle.mjs`、`typecheck-tests --package dsh-sysmgmt-workbench` | 通过：tsc + tsdown + stylesheet / runtime bundle 校验；测试类型错误 0 |
| A19 | [x] | 验收修正后 `pnpm run build:check`、`pnpm run lint`、`pnpm exec tsx scripts/verify-client-ui-i18n.ts`、`git diff --check` | 通过：2 / 2 gates；lint 退出码 0；1509 个 Client UI 源文件文案合规；无空白错误 |
| A20 | [x] | `tests/client/workbench-page.test.tsx` 两条媒体新鲜度用例 | 通过：媒体页签未打开过时配额保存不预加载、首次进入请求一次；已加载过时保存后仍刷新 |
| A21 | [x] | `tests/client/bot-bindings-page.test.tsx` 卡片与空值用例 | 通过：卡片逐字段渲染、卡片动作与表格同一 action、非微信禁用；`0/0/0` 无「已用尽」、分配过且余额 0 有「已用尽」；员工列不含姓名 |
| A22 | [x] | `@deepseek-ai/dsh-llm` 补 `peerDependencies` 后：`pnpm install`、`pnpm --filter @yootun/dsh-im-weixin-video test`、同包 `build`、`pnpm run hygiene` | 通过：lockfile 无变化；72 passed；tsc + tsdown + bundle verifier；hygiene 28 / 29，唯一失败的 `vendor rescope` 是基线问题（残留文件本分支未改动），`package dependencies` / `publint` / `optional dependency imports` 均通过 |

## 4. 集成验收

### 4.1 测试库 + 假 MCP server 集成用例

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

### 4.2 本地真实数据 e2e（2026-12-09，42 / 42）

环境：本机 tools `127.0.0.1:18001` + 身份代理 `18002` + web 实例 `18100`（隔离 `DSH_HOME`、已激活态）+ 本地 PostgreSQL（alembic 0102）。浏览器侧拦截激活路由，全程只访问 `127.0.0.1:18100`；媒体任务受理阶段零外部调用，未启动 worker，不触达火山通道。脚本与截图不入库。

| # | 状态 | 场景 | 结果 |
|---|---|---|---|
| L1 | [x] | web 实例启动与激活态 | 无激活门禁；设置页「智能体工具」已连接，共 46 个工具 |
| L2 | [x] | Workbench 面授权 | 侧栏按真实员工角色（`admin`）出现「系统管理」 |
| L3 | [x] | 机器人绑定页表头与员工归属 | 表头含员工归属、总额 / 已用 / 剩余、调整额度；员工归属仅显示 `E001`；历史 `employee_id=NULL` 行显示「未归属」 |
| L4 | [x] | 配额列对齐 | 三列数字右缘 `[930, 994, 1058]` 与列头子标签重合，各行一致 |
| L5 | [x] | 配额状态 | `5/5/0` 显示「已用尽」；`0/0/0` 仅显示数字；非微信行 `—` 且按钮禁用 |
| L6 | [x] | 调整额度弹窗 | 副标题为机器人 · App ID · `E001`；当前额度与数据库一致；输入 3 后「调整后」预览 `8/5/3` |
| L7 | [x] | 增加额度 | 「额度已更新」；数据库 `total=8, used=5`；列表刷新、「已用尽」消失 |
| L8 | [x] | 减少至低于已用 | 行内错误「调整后的额度不能低于已使用次数（5）。」；确认禁用；数据库不变 |
| L9 | [x] | Agent 面扣减（与 UI 联动） | `yootun_video_task_create` 带 `robotId` 受理成功，`robotQuota=8/6/2`；数据库 `8/6`；任务行 `created_by=E001`、`robot_id=@im.bot` |
| L10 | [x] | 媒体页签首次进入 | 包含 L9 刚创建的任务，无需手动刷新（修正前为旧快照） |
| L11 | [x] | 媒体任务列表 | 表头含创建人 / 机器人 ID；新任务行 `E001` + `@im.bot`；无 `robotId` 的任务机器人 ID 为 `—`；计数与 MCP 一致 |
| L12 | [x] | 媒体任务详情 | 「基本信息」含创建人 `E001`、机器人 ID `@im.bot` |
| L13 | [x] | 创建人筛选与空态 | 按 `E001` 筛选行数与 MCP 一致；无结果空态 |
| L14 | [x] | 横向滚动下的动作可达 | 1366 视口表格横滚 243px，「调整额度」滚动前后位置不变且始终在容器内 |
| L15 | [x] | 三档宽度 | 1440 / 880 / 640 机器人绑定页与媒体任务页均无页面级横向溢出 |
| L16 | [x] | 窄容器卡片 | 600 / 390：表格隐藏、卡片显示；「调整额度」高度 44px；点击打开弹窗；安装 ID 单行完整 |
| L17 | [x] | 深色主题 | 机器人绑定页、调整额度弹窗、媒体任务页、卡片均可渲染 |
| L18 | [x] | 运行面 | 无 pageerror / console.error / 4xx–5xx / 请求失败；仅访问本机 |

e2e 发现与处置：① 调整额度时预加载媒体列表导致首次进入为旧快照；② 1366–1536 视口「调整额度」被挤出可视区；③ `<640px` 卡片化未实现；④ 需求方 UI 反馈（去掉姓名、配额列对齐、去掉列头组标题、去掉「未分配」）。四项均已在验收修正提交中修复并经 L3–L17 复测通过。

未覆盖：模型对话轮次内的工具调用（本机无模型通道，由 `workflow-integration.test.ts` 覆盖 `robotId` 自动附加）；微信真机链路（T1–T10）；键盘可达。

### 4.3 本地真实数据 e2e · 微信链路（2026-12-09，W1–W7）

环境：本机 tools `127.0.0.1:18001`（员工解析按 Key 匹配的修复版）+ 身份代理 `18002`（补齐网关实际注入的 principal / member / key-owner 头）+ web 实例 `18100`（隔离 `DSH_HOME`，profile 组合与产品一致：`dsh-base` → `dsh-web-app` → `dsh-im-bundle` → `dsh-bundle-yootun`）+ 本地 PostgreSQL + media worker；模型走真实网关（员工 Key 已激活）；机器人是真实微信 bot `kevin-test`（`404d169f6ab1@im.bot`，重新扫码绑定）。

火山通道用假密钥：uvicorn 与 worker 均以 `VOLCENGINE_ARK_API_KEY=fake-key-for-e2e` 启动，并断言 `settings.volcengine_ark_api_key` 读到假值；worker 日志中火山响应全部 `401 Unauthorized`，零 2xx，不产生通道费用。`im_media_upload` 上传 5 张图走真实 TOS 凭据。验证脚本、截图与假密钥均不入库。

| # | 状态 | 场景 | 结果 |
|---|---|---|---|
| W1 | [x] | 产物完整加载 | 重建全部 yootun 包后重启实例：机器人卡片出现「智能体预设」行，下拉含「微信多图生视频机器人」；`session/modelCatalog` 返回 `yootun` 的 23 个模型 |
| W2 | [x] | 重新绑定（T1） | 微信扫码绑定 kevin-test，预设选「微信多图生视频机器人」；绑定行写入本地员工，投影 `employeeAccount=E001`；配额 `0/0`（重新绑定从 0 开始）；机器人 Online |
| W3 | [x] | 管理台分配额度（T2） | 调整额度 +3：数据库 `total=3, used=0`；审计 `workbench_im_bot_quota_grant` 记录 `actorAccount=E001`、`quotaTotalBefore=0`、`quotaTotalAfter=3` |
| W4 | [x] | 微信对话创建（T3、T10） | 发图 1–5 回「确认生成」：`im_media_stage` × 5 → `im_media_upload` → `im_video_task_create` 自动附加 `robotId=404d169f6ab1@im.bot`；任务行 `created_by=E001`、`robot_id=404d169f6ab1@im.bot`、`face=agent`，请求含 5 张图；配额受理扣减为 `3/1`；微信收到「视频生成中，约 5–8 分钟」 |
| W5 | [x] | 通道失败不退还（T8） | worker 以假密钥提交：任务 `failed / MEDIA_REQUEST_REJECTED`（`AuthenticationError`）；配额保持 `3/1` |
| W6 | [x] | 管理台台账（T14、T15、T17） | 媒体任务列表该行创建人 `E001`、机器人 ID `404d169f6ab1@im.bot`、状态 Failed；机器人绑定页 `1/1/0` 显示「已用尽」 |
| W7 | [x] | 额度用尽拒绝（T6） | 减少额度至余额 0 后在微信回「确认生成」：审计 `yootun_video_task_create` 的 `result_code=MEDIA_ROBOT_QUOTA_EXHAUSTED`；任务数与配额均不变；微信回复「本机器人的视频生成额度已用尽，需要联系管理员恢复额度后才能再次生成。你的 5 张图片已保留，额度恢复后回复「确认生成」即可重新提交。」 |

e2e 发现与处置：

| # | 发现 | 修复 | 复测 |
|---|---|---|---|
| 1 | 微信 hosted session 内 `im_video_task_create` 恒返回 `im_bot_unresolved`：机器人 ID 从宿主记录的 `key` 解析，而该键是路由器会话键（`conversation:` / `oneshot:` 前缀），不以 `weixin:` 开头；机器人身份只在绑定聊天键 `weixin:<botId>\|<chatId>` 的 bot 段。L9 经 MCP 直调带 `robotId`，未覆盖包装工具 | 改从主绑定聊天键解析（`home` 标记优先），与 `homeChatOf` 共用主绑定选择；测试夹具对齐路由器真实写入的键格式；新增 3 个单测 | 包测试 81 / 81；W4、W7 |
| 2 | 本地实例加载了前一日构建的 yootun 产物：`build:artifacts` 不覆盖 `yootun/` 各包，「智能体预设」行整行缺失、模型目录读不到 | 重建全部 yootun 包后重启实例；本地环境项，产品代码无改动 | W1 |

未覆盖（线上真机）：T4 成功回复是否带剩余次数（本次回复为生成中提示）、T5 连续生成至剩余 0（以减少额度至 0 代替）、T7 未绑定 `robotId` 链路的拒绝文案、T9 非微信会话 `robot_id=NULL` 的真实创建。

## 5. 真机验收（待真机）

管理台部分（T11–T17）已在 4.2 用本地真实实例自动化覆盖；微信链路的 T1、T2、T3、T6、T8、T10 已在 4.3 用本地实例 + 真实微信 bot 覆盖。线上真机剩 T4、T5、T7、T9，以及管理台的交互手感与键盘路径。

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
| T17 | 空值与特殊值展示 | 未归属显示「未归属」；分配过且剩余 0 显示「已用尽」，`0/0/0` 不加标签；非微信配额显示 `—`；创建人 `unknown` 显示「未知」；机器人 ID 空显示 `—` | 截图 |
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
| R8 | 机器人绑定页既有列 | 平台 / 机器人 / App ID / 接入点 / 绑定时间 / 状态不变（表格横向滚动时「调整额度」列粘性可见，不改既有列顺序与内容） |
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
- 文档：本验收文档、实施单（含 §10 本地真实数据 e2e 记录）、UI demo PNG（浅色 / 深色；与实现的差异见实施单 §10.5）。
- 证据：命令输出、SQL 查询结果、本地真实实例截图（1440 / 1366 / 600 / 390、明暗主题，保存在仓库外）、微信聊天截图（待真机）。

## 10. 处置流程

- 任一阻断项未过：记录现象、复现步骤、日志、SQL 证据；不合入、不推送。
- 开发侧自动验收失败：修复后重跑该项及受影响项；不跳过。
- 集成验收失败：定位 tools / 客户端边界；修复后重跑 §4 全部。
- 真机验收失败：区分环境问题与代码问题；环境问题记录并重试；代码问题修复后重跑 §5。
- 所有阻断项关闭后，回填实施单 §4 与本文状态，提交验收报告。

## 11. 验收结论与遗留（2026-12-09）

结论：开发侧自动验收（A1–A21）、集成验收（I1–I16）、本地真实数据 e2e 两轮全部通过——管理台 L1–L18（对应脚本 42 项断言）与微信链路 W1–W7（本地实例 + 真实微信 bot）。tools 与 yootun-agent 已于 2026-12-09 快进合入各自目标分支（`yootun` / `main`）并推送，本地开发分支已删除，合入后复验见实施单 §4。第二轮 e2e 发现并关闭了微信链路的阻断缺陷（发现 8）；微信真机首轮未执行即合入是需求方的明确决定，线上真机剩 T4 / T5 / T7 / T9 未关闭；docker-helm 无增量，服务端上线以部署为准。

已关闭的验收发现：

| # | 发现 | 修复 | 复测 |
|---|---|---|---|
| 1 | 调整额度后首次进入媒体页签为旧快照 | `reloadAfterQuota` 仅在媒体列表已加载过时刷新 | A20、L10 |
| 2 | 1366–1536 视口「调整额度」在可视区外 | 机器人绑定表操作列粘性保持在右侧 | L14 |
| 3 | `<640px` 卡片化未实现 | 卡片列表 + 480px 以下标签在上 | A21、L16 |
| 4 | 员工归属显示姓名；配额三列不对齐；列头组标题突出；「未分配」含义不清 | 只留账号；列头子标签 + 三个等宽子列；去组标题与「未分配」 | L3–L5 |
| 5 | `dsh-im-weixin-video` 运行时值导入 `@deepseek-ai/dsh-llm`，但只声明在 `devDependencies`；桌面打包按 `dependencies` + `peerDependencies` 取闭包并以 `--prod` 安装运行时，该导入只能依赖虚拟 store 的提升兜底 | 按官方插件惯例补 `peerDependencies: workspace:*`（保留 `devDependencies`），与 `tool-bash`、`tool-goal` 等一致 | A22 |
| 6 | 线上首验：绑定微信 / 飞书机器人后员工归属为「未归属」，媒体任务 `created_by` 不是员工账号（tools 侧缺陷） | tools 只按网关 Models Key 解析员工，`member_id` / `principal_id` 不再短路；本地身份代理补齐网关实际注入的身份头后复验 | tools 1209 实施记录 §5.2；修复前已写入的绑定行需解绑重绑 |
| 7 | 额度弹窗两组数字没有可见标题、数字与标签错位、增加模式的提示写成「减少后…」 | 加可见标题「当前额度」「调整后」，数字左对齐，按调整方式给提示 | 单测 118 passed；真实实例明暗主题截图 |
| 8 | 微信 hosted session 内 `im_video_task_create` 恒返回 `im_bot_unresolved`，微信链路无法创建任务（详见 §4.3 发现 1） | 机器人 ID 改从主绑定聊天键解析；夹具对齐路由器真实键格式；新增单测 | 包测试 81 / 81；W4、W7 |
| 9 | 本地实例加载前一日构建的 yootun 产物，设置页缺「智能体预设」行（详见 §4.3 发现 2） | 重建全部 yootun 包后重启实例；本地环境项 | W1 |

遗留与风险：

| # | 项 | 说明 | 处置 |
|---|---|---|---|
| 1 | 微信线上真机 | 本地实例 + 真实微信 bot 已覆盖 T1 / T2 / T3 / T6 / T8 / T10（§4.3）；线上部署后剩 T4（成功回复是否带剩余次数）、T5（连续生成至 0）、T7（未绑定 `robotId` 的拒绝文案）、T9（非微信会话 `robot_id=NULL`） | 需求方线上真机执行 |
| 2 | 键盘可达 | 调整额度按钮、分段控件、输入、确认 / 取消的 Tab 与 Escape 路径未在真实实例自动化 | 真机复看 |
| 3 | 本地库状态 | 本地库已升级到 0102 并留有 e2e 数据：6 条绑定行（含 1 条 SQL 构造的历史行、真实微信 bot `kevin-test` 配额 `1/1`）、19 条 `failed` 任务（18 条首轮遗留 + 1 条本轮，均因火山假密钥 `401`）、测试员工 `E001` | 需要时手工清理 |
| 4 | 媒体任务页窄容器 | 沿用 1208 实施单的表格横滚方案，未转卡片；1280 视口以下「详情」需在表内横向滚动 | 如需卡片化另行提出 |
| 5 | 配额扣减口径 | 受理即扣、失败不退，按需求方确认实现（W4、W5 实证）；人工补额度走管理台 | 无 |
