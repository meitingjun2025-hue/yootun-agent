# hr-workbench-调休管理 实施单

状态：草案 ｜ 创建：2026-12-03 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

背景：RQ-2026-016「员工调休时长精细化管理」（人事部提出，需求文档 v1.2，2026-12-03）。人事每月从企业微信导出加班审批表后手工核算调休，看不到每笔额度的来源审批单与失效日，过期规则调整后无法逐笔算到天。本单新建 HR 工作台的首个模块「调休管理」（加班导入 / 调休台账两页）；tools 侧新建 HR 域（`services/hr/` 伞包），调休时长为其首个功能。

已定决策（2026-12-03 与需求方确认）：

| # | 事项 | 结论 |
|---|---|---|
| 1 | 访问控制 | 不做权限判断，同 xhs / wx / douyin 工作台口径；仅 Workbench 域门放行 |
| 2 | 员工主键 | 以企微导出的「申请人账号」（英文）为唯一主键与跨系统比对键，导入时自动建档；花名 / 真名 / 部门仅展示，随最新审批单更新 |
| 3 | 离职 | 本期不做；后期提供「清空 / 删除」 |
| 4 | 撤销 | 任意时间允许，恢复到原额度（可能已过期）如实显示 |
| 5 | 历史数据 | 首个批次即附件历史文件（提交周期 2026-11，加班日期 2026-10-06 ~ 11-29）；额度有效性按 `usage_date` 判定，补登不被「今天已过期」误拦 |
| 6 | 周期 | 提交周期与加班日期范围分列展示与导出 |
| 7 | 文件格式 | 仅 CSV（企微导出）；xlsx / xls 拒绝并提示改选 CSV 导出 |
| 8 | 精度 | 非 0.5 小时整数倍进异常、不四舍五入；上传卡常驻「导入前提醒」 |
| 9 | 图卡 | 到期分布图卡待 ≥2 个批次 / 到期日再接；v1 以 KPI + 表格为准 |
| 10 | Agent 面 | 不开放，所有操作在工作台内完成 |
| 补 | HR 域 | tools 新建 `services/hr/` 伞包，调休为首个功能；Workbench 面域 `hr`，后续功能各用自己的 feature 段 `workbench_hr_<feature>_*` |
| 补 | 租户 | 不引入 `tenant_id`：表与唯一键同 xhs / 抖音域（`entities.py`「不保存 api_key_id / tenant_id」）；操作者记 `actor_id`（`current_actor_id()`：member_id → principal_id → unknown） |

样本事实（附件 `【审批】加班2026.11.01-2026.11.30.xlsx`，实施时转 CSV 作脱敏 fixture）：16 列 / 13 行；已通过 11 / 已驳回 2；通过合计 120.5h / 8 个账号；全部为字符串单元格；提交周期 11 月但加班日期跨 10-06 ~ 11-29；含跨天单（`202611030035`）与多周汇总单（`202611230036`）；全部加班日 ≤ 2026-11-30 → 全部 2026-12-31 到期。

做：

- tools.dofe.ai：`services/hr/`（伞包）与 `services/hr/comp_time/`（`parser.py` / `expiry.py` / `import_service.py` / `ledger.py` / `usage_service.py` / `export.py`）；`models/entities.py` 增 7 张表；alembic `0097_hr_comp_time`；`config/modules/hr_comp_time.toml`；`mcp/domains/yootun/workbench/` 增 12 个工具（`schemas.py` / `service.py`）；`registry.py` / `policies.py` / `service_taxonomy.json` / 目录快照 / 契约测试同步；`mcp/core/gateway_identity.py` 上移 `current_actor_id()`，`services/douyin_operation/ownership.py` 改为转导出（行为不变）；`docs/1116/yootun-mcp.md` 增 HR 域章节。
- yootun-agent：新插件 `yootun/plugins/dsh-hr-workbench/`（Host 半：同源路由信任 + 12 个 action 分发；client 半：`WorkbenchPage` / `ImportPage` / `LedgerPage` / `RegisterDialog` / `Dropzone` / `AllocationPlan` / `locales.ts` / `kit-styles.ts` / `schema.ts`）；`dsh-workbench-mcp/src/whitelist.ts` 四处（`WorkbenchDomain` / `DOMAINS` 加 `'hr'`，`WorkbenchCaller` / `CALLER_DOMAINS` 加 `'hr-workbench': ['hr']`）；`dsh-bundle-yootun/cordis.patch.yml` 登记 `yootun-hr-workbench`。

不做：

- 权限判断 / allowlist；Agent 面（`yootun_*`）与 Catalog 面工具。
- `.xlsx` / `.xls` 导入；离职折算、员工清空 / 删除；异常行人工补录；到期提醒；企业微信审批 API 对接；到期分布图卡；模块层导航（第二个 HR 模块落地时再加）；TOS / REST 上传旁路。
- 官方目录零改动（`pnpm-workspace.yaml` 的 `yootun/plugins/*` 已覆盖新插件，inline-changes 登记簿不动）；docker-helm 旧插件 `plugins/dsh-yootun-*` 不动。

### 设计决策与自创准入（[plugin-ui-ux-standard.md](../../plugin-ui-ux-standard.md) §8.2）

| # | 决策 | 选择 | 否决的备选 |
|---|---|---|---|
| D1 | 文件通道 | MCP 工具参数 base64（≤25MB、≤10k 行，超限 `IMPORT_TOO_LARGE`） | TOS 预签名（敏感数据落桶）；REST 直传（新路由 + Host 持 key） |
| D2 | 预览→确认 | 解析结果落 staging，`previewToken` 24h 有效；确认写入的即预览所见 | 前端暂存重传（确认时重解析会漂移） |
| D3 | 到期状态 | 读时派生（Asia/Shanghai 今天） | 每日 beat 物化（多一个会失败的任务，导出与页面可能不一致） |
| D4 | FIFO 有效性 | `usage_date ≤ expiry_date` 即可用 | 按登记当天判（补登历史调休被误拦） |
| D5 | 冲销冲突 | 额度 `voided` + `hours_voided`；usage 保留、allocation 标 `orphaned` | 删除 usage（破坏可追溯） |
| D6 | 规则 | TOML 版本化规则表，写入时固化 `ruleCode` 到每笔 | 读时重算（规则调整会追溯改历史到期日） |
| D7 | 员工 | 按 `account` 自动 upsert；花名 / 部门变更写审计 | 人工维护花名册（决策 2 否决） |
| D8 | CSV 解码 | BOM → utf-8 → gb18030；分隔符在 `,` `\t` `;` 内嗅探 | 仅 utf-8（Windows 导出 GBK 会失败） |
| D9 | 操作者 | `actor_id = current_actor_id()`，表不带 tenant | supply_chain 的多租户约定（该域是跨团队共享库，场景不同） |

自创组件（插件场景层）：

| 组件 | 任务问题 | 官方盘点 | 归属 / 上移触发 | 状态与主题 |
|---|---|---|---|---|
| `Dropzone` | 一次一个 CSV 的拖放选择 + 提交周期 / 加班日期范围元信息 | 官方有 file input 原子，无「拖放区 + 元信息」复合形态 | 插件局部；第二个需要文件上传的工作台出现时上移 kit 为 `FileDrop` | hover / dragover / disabled（>25MB）/ loading / error；dashed `border-l2` → `business-primary`，零字面色 |
| `AllocationPlan` | 登记前展示服务端 `dryRun` 返回的逐笔扣减计划 | `OperationReceipts` 是操作后回执且已暂缓 | 插件局部；离职折算预览等第二个消费者出现时上移 kit 为 `PlanList` | ready / disabled；行样式对照 receipts（32px、`border-l2`、R12） |
| 三步导入编排 | 上传 → 预览 → 确认的强顺序流程 | 官方无 Stepper | `ImportPage` 内 reducer，不抽象 | 步骤互斥；取消回到上传 |

模块层导航：v1 单模块，header 下只渲染页签行；第二个 HR 模块落地时在 header 与页签之间加一行 `SegmentedTabs sm` 模块切换，层级仍 ≤3。

## 2. 契约增量

按 tools.dofe.ai `docs/1116/yootun-mcp.md` 的命名规范：Workbench 面 `workbench_hr_<feature>_<capability>`，本单 feature 固定为 `comptime`。无独立源 route：工具直接调用 `services/hr/comp_time/` 服务层，不新建 public MCP route。

| 面 | 工具名 | 入参 | 出参 | 错误码 | 读/写 | 进普通会话 |
|---|---|---|---|---|---|---|
| Workbench | `workbench_hr_comptime_import_preview` | `fileBase64`、`fileName`（须 `.csv`）、`periodLabel?` | `{ previewToken, format: { encoding, delimiter, headerRow }, periodLabel, overtimeDateRange, counts: { new, updated, reversed, skipped, duplicate, anomaly }, newHoursTotal, employees: { toCreate, toRename }, skippedRows[], anomalyRows[], ruleHits, warnings[] }` | `IMPORT_FILE_UNSUPPORTED(format, hint)`、`IMPORT_EMPTY`、`IMPORT_HEADER_MISSING(missingColumns[])`、`IMPORT_TOO_LARGE`、`IMPORT_PARSE_FAILED(rowNo, reason)` | 写（staging） | 否 |
| Workbench | `workbench_hr_comptime_import_commit` | `previewToken`、`idempotencyKey`（模板 `hr:comptime:import:{fileSha256}`） | `{ batchId, committed[], conflicts[], employees: { created, renamed } }` | `PREVIEW_NOT_FOUND`、`PREVIEW_EXPIRED`、`IDEMPOTENCY_CONFLICT` | 写 | 否 |
| Workbench | `workbench_hr_comptime_import_batches_list` | `page?`、`pageSize?` | `{ items: [{ batchId, fileName, periodLabel, overtimeDateRange, counts, actorId, committedAt }], total }` | — | 读 | 否 |
| Workbench | `workbench_hr_comptime_import_batch_get` | `batchId` | 批次 + `rows[]`（`rowNo`、`approvalNo`、`applicantAccount`、`classification`、`reasonCode`、原始字段） | `BATCH_NOT_FOUND` | 读 | 否 |
| Workbench | `workbench_hr_employee_list` | `search?`（匹配账号与花名） | `{ items: [{ employeeId, account, displayName, realName, department, availableHours }] }` | — | 读 | 否 |
| Workbench | `workbench_hr_comptime_summary_list` | `search?`、`sortBy?`（`balance` / `nearest_expiry`）、`sortOrder?`、`asOf?` | `{ items: [{ employee: { employeeId, account, displayName, department }, availableHours, expiring30dHours, expiredUnusedHours, nearestExpiry }], totals }` | — | 读 | 否 |
| Workbench | `workbench_hr_comptime_ledger_list` | `employeeId?`、`search?`、`status?`、`expiryFrom?`、`expiryTo?`、`page?`、`pageSize?` | `{ items: [{ creditId, employee: { account, displayName }, approvalNo, applicantNameSnapshot, reason, overtimeType, overtimeDate, hoursGranted, hoursUsed, hoursRemaining, expiryDate, daysRemaining, status, ruleCode }], total }` | — | 读 | 否 |
| Workbench | `workbench_hr_comptime_usage_register` | `employeeId`、`usageDate`、`hours`（0.5 整数倍）、`note?`、`dryRun?`、`idempotencyKey` | `{ usageId, allocations: [{ creditId, approvalNo, hours, remainingAfter }], balanceAfter }` | `EMPLOYEE_NOT_FOUND`、`HOURS_PRECISION_INVALID`、`INSUFFICIENT_BALANCE(availableHours)`、`IDEMPOTENCY_CONFLICT` | 写 | 否 |
| Workbench | `workbench_hr_comptime_usage_revoke` | `usageId`、`reason`、`idempotencyKey` | `{ restored: [{ creditId, hours }], balanceAfter }` | `USAGE_NOT_FOUND`、`USAGE_ALREADY_REVOKED` | 写 | 否 |
| Workbench | `workbench_hr_comptime_usage_list` | `employeeId?`、`dateFrom?`、`dateTo?` | `{ items: [{ usageId, employee, usageDate, hours, note, status, allocations[] }] }` | — | 读 | 否 |
| Workbench | `workbench_hr_comptime_export` | `kind`（`summary` / `ledger`）+ 与 summary / ledger 相同的筛选 | `{ fileName, mimeType, blobBase64, rowCount, filters }` | — | 读 | 否 |
| Workbench | `workbench_hr_comptime_audit_list` | `employeeId?`、`entityType?`、`page?` | `{ items: [{ entityType, entityId, action, actorId, before, after, createdAt, batchId? }] }` | — | 读 | 否 |

字段口径：

- 预览分类：`new` / `updated`（同审批编号、内容有变，按最新覆盖）/ `reversed`（原已通过、现为驳回或撤销，冲销额度）/ `skipped`（已驳回 / 审批中 / 已撤销，从未计入）/ `duplicate`（同审批编号且内容一致，不叠加）/ `anomaly`（`ACCOUNT_EMPTY` / `HOURS_UNPARSABLE` / `HOURS_PRECISION` / `STATUS_UNKNOWN` / `APPROVAL_NO_CONFLICT` / `HOURS_REDUCED_BELOW_USED`）。异常行不计入、不补录，需在企微修正后重新导出。
- 表头：必需 10 列「审批编号、申请人、申请人账号、申请人部门、加班事由、加班类型、开始时间、结束时间、加班时长、当前审批状态」，NFKC + 去空白后精确匹配企微导出名，仅容忍 `帐号 / 账号`；其余列为可选留存；前 5 行内定位表头行。
- 时长与日期：`"7.5小时"` 正则解析为小时；`overtimeDate` 取「开始时间」所在日期（Asia/Shanghai），跨天不拆、按审批单总时长计。
- 有效期（`config/modules/hr_comp_time.toml`，写入时固化 `ruleCode`）：`TRANSITION_2026`——加班日 ≤ 2026-11-30 → 2026-12-31；`ROLLING_3M`——加班日 ≥ 2026-12-01 → 加班日 + 3 个自然月同日，无该日取当月末日。
- 状态（读时派生，按序判定）：`voided` → `voided`；剩余 0 → `used_up`；`asOf > expiryDate` → `expired`；`expiryDate − asOf ≤ 30` → `expiring`；否则 `active`。
- FIFO：`usage_date ≤ expiry_date` 的 `active` 额度按 `expiryDate, overtimeDate, creditId` 升序贪心分配，单事务行锁；可用不足拒绝并返回 `availableHours`；撤销任意时间允许并逐条回滚 allocation。
- 导出列：余额表 `账号 / 花名 / 真名 / 部门 / 可用余额 / 30 天内到期 / 已过期 / 最近到期日`；台账 `账号 / 花名 / 审批编号 / 加班日 / 事由 / 类型 / 获得 / 已用 / 剩余 / 失效日 / 剩余天 / 状态 / 适用规则 / 来源批次提交周期`。时长 `numeric(6,1)`，0.5 精度，页面与导出同筛选逐行一致。

数据表（迁移 `0097`，7 张，均不带 `tenant_id`）：

- `hr_employee`：`account` 全局唯一、`display_name`（原始「申请人」）、`nickname`、`real_name`（括号内，无则同 nickname）、`department`（末段）、`department_path`（原始）、`first_seen_at`、`last_seen_at`、`version`。
- `hr_comp_time_import_batch`：`file_name`、`file_sha256`、`file_size`、`encoding`、`delimiter`、`header_row`、`period_label`（提交周期）、`overtime_date_min` / `max`、`status`（`preview` / `committed` / `cancelled` / `expired`）、`preview_token` 全局唯一、`counts JSONB`、`rule_hits JSONB`、`actor_id`、`expires_at`、`committed_at`。
- `hr_comp_time_import_row`：`batch_id`、`row_no`、`approval_no`、`applicant_account`、`applicant_name_raw`、归一化字段、`hours_raw`、`hours_parsed`、`overtime_date`、`status_raw`、`detail_raw`、`source_url`、`content_hash`、`classification`、`reason_code`、`employee_id`。
- `hr_comp_time_credit`：`employee_id`、`approval_no` 全局唯一、`batch_id`、`applicant_name_snapshot`（审计用，不作比对键）、`reason`、`overtime_type`、`overtime_date`、`hours_granted` / `hours_used` / `hours_voided`、`expiry_date`、`rule_code`、`status`（`active` / `voided`）、`void_reason`、`had_usage`、`content_hash`、`version`。
- `hr_comp_time_usage`：`employee_id`、`usage_date`、`hours`、`note`、`status`（`active` / `revoked`）、`revoked_at`、`revoke_reason`、`idempotency_key` 全局唯一、`actor_id`。
- `hr_comp_time_allocation`：`usage_id`、`credit_id`、`hours`、`orphaned`。
- `hr_comp_time_audit_log`：`entity_type`、`entity_id`、`action`、`actor_id`、`before JSONB`、`after JSONB`、`batch_id`。

索引：`hr_comp_time_credit(employee_id, expiry_date)`、`hr_comp_time_credit(approval_no)` 唯一、`hr_comp_time_usage(employee_id, usage_date)`、`hr_comp_time_import_row(batch_id, classification)`。

tools 契约文档对齐：`docs/1116/yootun-mcp.md` §Workbench 工具清单（待同步，随本单实现，2026-12-03）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `src/tools_dofe/services/hr/comp_time/…` | 新建伞包与功能模块 | 是 | 契约增量 §2 |
| tools.dofe.ai | `src/tools_dofe/models/entities.py` + `alembic/versions/…_0097_hr_comp_time.py` | 7 张表与迁移 | 是 | §2 数据表 |
| tools.dofe.ai | `config/modules/hr_comp_time.toml` | 有效期规则、即将到期窗口 | 是 | 规则配置化（D6） |
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/registry.py` / `policies.py` / `service_taxonomy.json` / `workbench/schemas.py` / `workbench/service.py` / 目录快照 | 12 个工具与精确计数契约 | 是 | registry 不变式 |
| tools.dofe.ai | `src/tools_dofe/mcp/core/gateway_identity.py`；`services/douyin_operation/ownership.py` | 上移 `current_actor_id()`，抖音改转导出 | 是 | 第二个消费者触发抽取，行为不变 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md` | 增 HR 域章节 | 是 | 工具清单唯一来源 |
| docker-helm.dofe.ai | `runtime/mcp-gateway/route-registry.yml` / `nginx/` / `docker-compose.yml` | 不改 | 否 | 无新路由 / 队列 / env；两层 nginx `client_max_body_size 25m` 与 MCP `proxy_read_timeout 3600s` 已核实满足同步导入 |
| yootun-agent | `yootun/plugins/dsh-hr-workbench/` | 新插件（Host 半 + client 半 + 测试） | 是 | 消费面 |
| yootun-agent | `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` | 新域 `hr` 四处 | 是 | 域级放行 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | 登记 `yootun-hr-workbench` | 是 | 进 desktop profile |
| yootun-agent | `yootun/docs/1203/00-overview.md` | 登记索引行 | 是 | 建单规则 |
| yootun-agent | `yootun/docs/1110/<分册>.md` / inline-changes 登记簿 | 不改 | 否 | 全部为新增文件，workspace glob 已覆盖 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-03 | `main` | 建单；草案待需求方确认后动代码 |
| tools 合入 `dev` | | `feat/hr-comptime-ledger` | |
| docker-helm 部署测试环境 | | `master` | 不改配置；部署 tools 后 `curl tools/list` 核对新工具已广播 |
| yootun-agent 合入 `main` | | `feat/hr-comptime-ledger` | |
| 发版 | | — | 先部署 tools，再发桌面 |

## 5. 验收

### 5.1 开发侧自动验收

- [ ] tools：`uv run pytest tests/hr_comp_time`——CSV 三编码（utf-8 / utf-8 BOM / gb18030）× 分隔符（`,` / `;`）、标题行偏移、引号内逗号、缺列 / 多列 / 列序变化、空文件、xlsx 伪扩展名拒绝；有效期表驱动（11-30→12-31、12-01→03-01、12-05→03-05、01-31→04-30、2027-11-30→2028-02-29）；导入六类分类、同文件重复编号、员工新建 / 花名更新审计；FIFO 顺序、跨两笔分配、精度拒绝、余额不足、幂等冲突、并发两次登记、任意时间撤销恢复；导出与查询同筛选逐行一致且首列账号。
- [ ] tools：registry 契约测试（精确计数与快照同步）、抖音域既有测试（`current_actor_id` 转导出后行为不变）、`uv run ruff check`。
- [ ] yootun-agent：`pnpm --filter @yootun/dsh-hr-workbench test`、`build`；`node yootun/scripts/typecheck-tests.mjs --package dsh-hr-workbench`；`pnpm run lint`、`git diff --check`。
- [ ] yootun-agent：whitelist 测试覆盖 `'hr-workbench'` 放行 `workbench_hr_*`、拒绝其他域；kit-styles import 集合守护（xhs-bundle.test.ts 同款）；i18n 键集 zh / en 完整。
- [ ] docker-helm：不改，不适用。

### 5.2 真机验收（用户执行）

1. 上传附件转出的 CSV → 预览六计数：新增 11 / 覆盖 0 / 冲销 0 / 跳过 2 / 重复 0 / 异常 0，新增 120.5h；跳过明细列出两条已驳回及审批意见；元信息分列「提交周期 2026-11-01 ~ 11-30」与「加班日期范围 2026-10-06 ~ 11-29」。
2. 确认导入 → 页面通知「已导入 11 笔」；台账 KPI：可用余额合计 120.5h / 8 人，30 天内到期 120.5h；余额概览 8 行 + 合计 120.5h；逐笔明细 11 行全部「即将到期」、失效日 2026-12-31。
3. 再次上传同一文件 → 预览重复 11、新增 0；确认后余额不变。
4. 登记使用：扎克 4.0h、使用日 2026-12-10 → 扣减计划列 `202611020010` −4.0h → 剩余 12.5h；确认后余额 33.5h；输入 4.3 → 提示精度错误且确认禁用；输入 40 → 提示超出可用余额。
5. 撤销该登记 → 额度恢复 16.5h，余额 37.5h，使用记录状态「已撤销」。
6. 导出余额表 / 台账 → xlsx 首列账号，列集与 §2 导出列一致，行数与页面一致。
7. 上传 xlsx 伪扩展名 / 缺列表 / GBK 编码 CSV → 分别得到「格式不支持，请改选 CSV 导出」/ 缺失列名列表 / 正常预览。
8. 明暗主题 × 1333 / 1024 / 768 截图无横向溢出、控制台 0 错误；键盘：页签方向键、chip 清除、Modal Escape 关闭后焦点回「登记使用」。
- [ ] 实施单第 4 节回填完整。
