# hr-workbench-调休管理 实施单

状态：草案 ｜ 创建：2026-12-03 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

背景：RQ-2026-016「员工调休时长精细化管理」（人事部提出，需求文档 v1.2，2026-12-03）。人事每月从企业微信导出加班审批表后手工核算调休，看不到每笔额度的来源审批单与失效日，过期规则调整后无法逐笔算到天。本单新建 HR 工作台的首个模块「调休管理」（加班导入 / 调休台账两页）；tools 侧新建 HR 域（`services/hr/` 伞包），调休时长为其首个功能。

### 1.1 已定决策（2026-12-03 与需求方确认）

| # | 事项 | 结论 |
|---|---|---|
| 1 | 访问控制 | 不做权限判断，同 xhs / wx / douyin 工作台口径；仅 Workbench 域门放行 |
| 2 | 员工主键 | 以企微导出的「申请人账号」（英文）为唯一主键与跨系统比对键，导入时自动建档；花名 / 真名 / 部门仅展示，随最新审批单更新 |
| 3 | 离职 | 本期不做；后期提供「清空 / 删除」 |
| 4 | 撤销 | 任意时间允许，恢复到原额度（可能已过期）如实显示 |
| 5 | 历史数据 | 首个批次即附件历史文件（提交周期 2026-11，加班日期 2026-10-06 ~ 11-29）；额度有效性按 `usageDate` 判定，补登不被「今天已过期」误拦 |
| 6 | 周期 | 提交周期与加班日期范围分列展示与导出 |
| 7 | 文件格式 | 仅 CSV（企微导出）；xlsx / xls 拒绝并提示改选 CSV 导出 |
| 8 | 精度 | 非 0.5 小时整数倍进异常、不四舍五入；上传卡常驻「导入前提醒」 |
| 9 | 图卡 | 到期分布图卡待 ≥2 个批次 / 到期日再接；v1 以 KPI + 表格为准 |
| 10 | Agent 面 | 不开放，所有操作在工作台内完成 |
| 补 | HR 域 | tools 新建 `services/hr/` 伞包，调休为首个功能；Workbench 面域 `hr`，后续功能各用自己的 feature 段 `workbench_hr_<feature>_*` |
| 补 | 租户 | 不引入 `tenant_id`：表与唯一键同 xhs / 抖音域（`entities.py`「不保存 api_key_id / tenant_id」）；操作者记 `actor_id`（`current_actor_id()`：member_id → principal_id → unknown） |
| 补 | 样本入库 | 原件含员工真实姓名 / 账号 / 部门，不入任何仓库；`yootun-agent` 为公开仓库，只入脱敏副本（见 §1.2） |

### 1.2 样本事实

样本为企业微信审批导出 `【审批】加班2026.11.01-2026.11.30.xlsx`：16 列 / 13 行；已通过 11 / 已驳回 2；通过合计 120.5h / 8 个账号；全部为字符串单元格；提交周期 11 月但加班日期跨 10-06 ~ 11-29；含跨天单（`202611030035`，10-06 09:00 ~ 10-07 09:30，16.5h）与多周汇总单（`202611230036`，21h 落在 11-15）；全部加班日 ≤ 2026-11-30 → 全部 2026-12-31 到期。列集：审批编号、审批详情、提交时间、完成时间、申请人、申请人部门、申请人账号、加班事由、加班类型、开始时间、结束时间、加班时长、加班明细、当前审批状态、审批流程、备注。

入库形态：本单资产目录 [assets/hr-comptime-ledger/](assets/hr-comptime-ledger/) 放两份脱敏副本——`【审批】加班2026.11.01-2026.11.30.desensitized.xlsx`（与原件同构：工作表「加班」、16 列、13 行、全部字符串单元格）与 `overtime-2026-11.desensitized.csv`（同内容的 CSV，供 §5.2 真机上传）。两份的数值、日期、审批编号、部门与原件一致；姓名、账号、审批人、加班事由已替换，审批详情列置空，原件含员工真实姓名 / 账号，不入任何仓库。tools 的测试 fixture（utf-8 / BOM / gb18030 / `;` 分隔、缺列、标题行偏移、空文件等变体）由本资产目录的脱敏 xlsx 生成。

### 1.3 做与不做

做：

- tools.dofe.ai：`services/hr/`（伞包）与 `services/hr/comp_time/`（`parser.py` / `expiry.py` / `employees.py` / `import_service.py` / `ledger.py` / `usage_service.py` / `export.py` / `audit.py`）；`models/entities.py` 增 7 张表；alembic `0097_hr_comp_time`；`core/config/hr_comp_time.py` + `config/modules/hr_comp_time.toml`；`mcp/domains/yootun/workbench/` 增 12 个工具（`schemas.py` / `service.py` / `server.py`）；`registry.py` / `policies.py` / `service_taxonomy.json` / 目录快照 / 契约测试同步；`mcp/core/gateway_identity.py` 上移 `current_actor_id()`，`services/douyin_operation/ownership.py` 改为转导出；`docs/1116/yootun-mcp.md` 增 HR 域章节；`tests/hr_comp_time/` 与 `tests/yootun/test_workbench_hr_comptime*.py`。
- yootun-agent：新插件 `yootun/plugins/dsh-hr-workbench/`（§3.4）；`dsh-workbench-mcp/src/whitelist.ts` 四处；`dsh-bundle-yootun/cordis.patch.yml` 登记 `yootun-hr-workbench`。

不做：

- 权限判断 / allowlist；Agent 面（`yootun_*`）与 Catalog 面工具。
- `.xlsx` / `.xls` 导入；离职折算、员工清空 / 删除；异常行人工补录；到期提醒；企业微信审批 API 对接；到期分布图卡；模块层导航（第二个 HR 模块落地时再加）；TOS / REST 上传旁路。
- 官方目录零改动（`pnpm-workspace.yaml` 的 `yootun/plugins/*` 已覆盖新插件，inline-changes 登记簿不动）；docker-helm 旧插件 `plugins/dsh-yootun-*` 不动。

### 1.4 设计决策与自创准入（[plugin-ui-ux-standard.md](../../plugin-ui-ux-standard.md) §8.2）

| # | 决策 | 选择 | 否决的备选 |
|---|---|---|---|
| D1 | 文件通道 | MCP 工具参数 base64（解码后 ≤16MB、≤10k 行，超限 `IMPORT_TOO_LARGE`） | TOS 预签名（敏感数据落桶）；REST 直传（新路由 + Host 持 key） |
| D2 | 预览→确认 | 解析结果落 staging 表，`previewToken` 24h 有效；确认写入的即预览所见 | 前端暂存重传（确认时重解析会漂移） |
| D3 | 到期状态 | 读时派生（Asia/Shanghai 当天） | 每日 beat 物化（多一个会失败的任务，导出与页面可能不一致） |
| D4 | FIFO 有效性 | `usageDate ≤ expiryDate` 即可用 | 按登记当天判（补登历史调休被误拦） |
| D5 | 冲销冲突 | 额度 `voided` + `hours_voided`；usage 保留、allocation 标 `orphaned` | 删除 usage（破坏可追溯） |
| D6 | 规则 | TOML 版本化规则表，写入时固化 `ruleCode` 到每笔 | 读时重算（规则调整会追溯改历史到期日） |
| D7 | 员工 | 按 `account` 自动 upsert；花名 / 部门变更写审计 | 人工维护花名册（决策 2 否决） |
| D8 | CSV 解码 | BOM → utf-8 → gb18030；分隔符在 `,` `\t` `;` 内嗅探 | 仅 utf-8（Windows 导出 GBK 会失败） |
| D9 | 操作者 | `actor_id = current_actor_id()`，表不带 tenant | supply_chain 的多租户约定（该域是跨团队共享库，场景不同） |
| D10 | 并发写 | `SELECT … FOR UPDATE` + `version` 条件更新双保险 | 仅行锁（sqlite 测试无法覆盖行锁语义） |

自创组件（插件场景层）：

| 组件 | 任务问题 | 官方盘点 | 归属 / 上移触发 | 状态与主题 |
|---|---|---|---|---|
| `Dropzone` | 一次一个 CSV 的拖放选择 + 提交周期 / 加班日期范围元信息 | 官方有 file input 原子，无「拖放区 + 元信息」复合形态 | 插件局部；第二个需要文件上传的工作台出现时上移 kit 为 `FileDrop` | hover / dragover / disabled（>16MB）/ loading / error；dashed `border-l2` → `business-primary`，零字面色 |
| `AllocationPlan` | 登记前展示服务端 `dryRun` 返回的逐笔扣减计划 | `OperationReceipts` 是操作后回执且已暂缓 | 插件局部；离职折算预览等第二个消费者出现时上移 kit 为 `PlanList` | ready / disabled；行样式对照 receipts（32px、`border-l2`、R12） |
| 三步导入编排 | 上传 → 预览 → 确认的强顺序流程 | 官方无 Stepper | `ImportPage` 内 reducer，不抽象 | 步骤互斥；取消回到上传 |

模块层导航：v1 单模块，header 下只渲染页签行；第二个 HR 模块落地时在 header 与页签之间加一行 `SegmentedTabs sm` 模块切换，层级仍 ≤3。

### 1.5 UI 原型（低保真）

渲染口径：面板宽 880px、2× DPR、DSH 浅色 token 实值（`--dsw-alias-*` 取自 `packages/client/ui-theme/src/styles/design-platform.css`）；数据取自 §1.2 脱敏样本；深色主题以实现后的真机截图为准。

![加班导入页](assets/hr-comptime-ledger/import.png)

![调休台账页](assets/hr-comptime-ledger/ledger.png)

![登记调休使用弹窗](assets/hr-comptime-ledger/ledger-register-dialog.png)

| 区域 | 组件归属 | 规格 |
|---|---|---|
| 页面壳 | kit `PluginPageShell` | 容器查询 `yootun-kit-page`；content `gap 20px` |
| 头部 | kit `PluginHeader` + 官方 `StateDot` | 标题 16/500；副标题 12 tertiary；主操作每页唯一（导入页在步骤③、台账页在 header） |
| 页签 | 官方 `SegmentedTabs` md | `fit-content`；选中 layer-3 + 0.5px 内描边 |
| 规则说明 / 导入前提醒 | 页面局部 quiet 行 / `bg-module-platform` 块 | 12px secondary |
| 卡片 | kit `DataCard` | R20、`bg-layer-2`、16px padding、标题 13/500 + 描述 12 tertiary |
| 指标 | kit `KpiCard`（导入 6 / 台账 5） | 22/500 tabular-nums；即将到期值用 `warn-label` 色，footnote 同时说明 |
| 筛选 | kit `FilterBar` + `SegmentedTabs sm` | 搜索 220px；chip 28px 带计数；「清除全部」 |
| 表格 | 页面局部（官方无 Table 原子） | 表头 32 / 12-500；行 36 / 13；首列左、数字右 tabular；横滚只在表内；员工列「花名 + mono 账号」 |
| 状态标签 | 官方 `Tag` | 已驳回 `danger`；即将到期 `warning`；有效 `success`；已过期 / 已作废 `outline`；已用完 `neutral` |
| 按钮 | 官方 `Button` | `primary` md/sm 唯一主操作；其余 `ghost` / `outline` sm |
| 弹窗 | 官方 `Modal` 380px + 场景层 `AllocationPlan` | 字段 `Input` 36px；确认在 precision / insufficient 时 disabled |
| 分页 / 状态 | kit `Pager` / `DataState` | 骨架形状匹配（KPI `value`、表格 `rows`） |
| 助手 Dock / 回执 / 撤销 | — | 不落地（规范 §六 2026-11-26 暂缓）；导入成功用页面级一次性通知 |

## 2. 契约增量

### 2.1 命名与面

按 tools.dofe.ai `docs/1116/yootun-mcp.md` 的命名规范：Workbench 面 `workbench_hr_<feature>_<capability>`，本单 feature 固定为 `comptime`；员工目录为域共享能力，命名 `workbench_hr_employee_list`。无独立源 route：工具直接调用 `services/hr/comp_time/` 服务层，不新建 public MCP route，不进入 schema parity 的源能力映射。MCP 边界字段 camelCase，Python 内 snake_case。

### 2.2 工具清单

| 面 | 工具名 | 读/写 | confirm | 幂等键模板 | 进普通会话 |
|---|---|---|---|---|---|
| Workbench | `workbench_hr_comptime_import_preview` | 写（staging） | 否 | — | 否 |
| Workbench | `workbench_hr_comptime_import_commit` | 写 | 是 | `hr:comptime:import:{fileSha256}` | 否 |
| Workbench | `workbench_hr_comptime_import_batches_list` | 读 | — | — | 否 |
| Workbench | `workbench_hr_comptime_import_batch_get` | 读 | — | — | 否 |
| Workbench | `workbench_hr_employee_list` | 读 | — | — | 否 |
| Workbench | `workbench_hr_comptime_summary_list` | 读 | — | — | 否 |
| Workbench | `workbench_hr_comptime_ledger_list` | 读 | — | — | 否 |
| Workbench | `workbench_hr_comptime_usage_register` | 写 | 是 | `hr:comptime:usage:{employeeId}:{attemptUuid}` | 否 |
| Workbench | `workbench_hr_comptime_usage_revoke` | 写 | 是 | `hr:comptime:revoke:{usageId}:{attemptUuid}` | 否 |
| Workbench | `workbench_hr_comptime_usage_list` | 读 | — | — | 否 |
| Workbench | `workbench_hr_comptime_export` | 读 | — | — | 否 |
| Workbench | `workbench_hr_comptime_audit_list` | 读 | — | — | 否 |

### 2.3 入参模型（`mcp/domains/yootun/workbench/schemas.py`）

```python
HrDate = Annotated[str, Field(pattern=r"^\d{4}-\d{2}-\d{2}$")]
HrIdempotencyKey = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]
HrPage = Annotated[int, Field(ge=1, le=10000)]
HrPageSize = Annotated[int, Field(ge=1, le=200)]

class HrImportPreviewInput(BaseModel):
    fileBase64: str              # 解码后 ≤ import.max_file_bytes（16MB）
    fileName: str                # 1..255，小写扩展名须为 .csv
    periodLabel: str | None      # 提交周期，如 "2026-11-01 ~ 2026-11-30"；缺省从 fileName 解析 (\d{4}\.\d{2}\.\d{2})-(\d{4}\.\d{2}\.\d{2})

class HrImportCommitInput(BaseModel):
    previewToken: str            # uuid4 文本
    idempotencyKey: HrIdempotencyKey   # 服务端校验模板 hr:comptime:import:{fileSha256}
    confirm: Literal[True]

class HrImportBatchGetInput(BaseModel): batchId: str
class HrEmployeeListInput(BaseModel): search: str | None = None
class HrSummaryListInput(BaseModel):
    search: str | None = None
    sortBy: Literal["balance", "nearest_expiry"] = "balance"
    sortOrder: Literal["asc", "desc"] = "desc"
    asOf: HrDate | None = None
class HrLedgerListInput(BaseModel):
    employeeId: str | None = None
    search: str | None = None
    status: Literal["active", "expiring", "expired", "used_up", "voided"] | None = None
    expiryFrom: HrDate | None = None
    expiryTo: HrDate | None = None
    page: HrPage = 1
    pageSize: HrPageSize = 50
    asOf: HrDate | None = None
class HrUsageRegisterInput(BaseModel):
    employeeId: str
    usageDate: HrDate
    hours: Annotated[float, Field(gt=0, le=1000)]   # 服务端 Decimal(str(hours)) % 0.5 == 0
    note: str | None = Field(default=None, max_length=512)
    dryRun: bool = False
    idempotencyKey: HrIdempotencyKey
    confirm: Literal[True] | None = None   # dryRun=false 时必须为 True
class HrUsageRevokeInput(BaseModel):
    usageId: str
    reason: str = Field(min_length=1, max_length=512)
    idempotencyKey: HrIdempotencyKey
    confirm: Literal[True]
class HrUsageListInput(BaseModel):
    employeeId: str | None = None
    dateFrom: HrDate | None = None
    dateTo: HrDate | None = None
class HrExportInput(BaseModel):
    kind: Literal["summary", "ledger"]
    # 其余字段与 HrSummaryListInput / HrLedgerListInput 的筛选字段同名同约束，不含分页
class HrAuditListInput(BaseModel):
    employeeId: str | None = None
    entityType: Literal["employee", "credit", "usage", "batch", "export"] | None = None
    page: HrPage = 1
    pageSize: HrPageSize = 50
```

约束：所有模型 `extra="forbid"`；日期经 `date.fromisoformat` 二次校验；`hours` 以 `Decimal(str(value))` 参与运算并 `quantize(Decimal("0.1"))`。

### 2.4 出参投影（camelCase；小时一位小数；日期 `YYYY-MM-DD`）

| 工具 | 出参键 |
|---|---|
| `import_preview` | `previewToken`、`format{encoding, delimiter, headerRow}`、`periodLabel`、`overtimeDateRange{from, to}`（无候选时 null）、`counts{total, new, updated, reversed, skipped, duplicate, anomaly}`、`newHoursTotal`、`updatedHoursDelta`、`employees{toCreate, toRename}`、`ruleHits{TRANSITION_2026, ROLLING_3M}`、`skippedRows[]`、`anomalyRows[]`（各 ≤200 条，`truncated` 标记）、`warnings[]` |
| `skippedRows[]` 项 | `rowNo`、`approvalNo`、`applicantAccount`、`applicantName`、`overtimeDate`、`hoursRaw`、`statusRaw`、`opinion`（审批流程末段「已驳回｜<意见>」提取，无则 null） |
| `anomalyRows[]` 项 | `rowNo`、`reasonCode`、`approvalNo`、`applicantAccount`、`hoursRaw`、`statusRaw`、`detail`（英文短句） |
| `import_commit` | `batchId`、`committed{creditsCreated, creditsUpdated, creditsVoided, employeesCreated, employeesRenamed}`、`conflicts[]`（`creditId`、`approvalNo`、`employeeId`、`hoursUsed`）、`idempotentReplay` |
| `import_batches_list` | `items[]{batchId, fileName, periodLabel, overtimeDateRange, counts, actorId, committedAt}`、`total` |
| `import_batch_get` | 批次字段 + `rows[]{rowNo, approvalNo, applicantAccount, applicantName, classification, reasonCode, overtimeDate, hoursRaw, statusRaw}` |
| `employee_list` | `items[]{employeeId, account, displayName, realName, department, availableHours}` |
| `summary_list` | `items[]{employee{employeeId, account, displayName, department}, availableHours, expiring30dHours, expiredUnusedHours, nearestExpiry}`、`totals{availableHours, expiring30dHours, expiredUnusedHours}`、`asOf` |
| `ledger_list` | `items[]{creditId, employee{employeeId, account, displayName}, approvalNo, applicantNameSnapshot, reason, overtimeType, overtimeDate, hoursGranted, hoursUsed, hoursVoided, hoursRemaining, expiryDate, daysRemaining, status, ruleCode, conflict}`、`total`、`page`、`pageSize`、`asOf` |
| `usage_register` | `usageId`、`dryRun`、`allocations[]{creditId, approvalNo, expiryDate, hours, remainingAfter}`、`balanceAfter`、`idempotentReplay` |
| `usage_revoke` | `usageId`、`restored[]{creditId, hours, remainingAfter}`、`balanceAfter`、`idempotentReplay` |
| `usage_list` | `items[]{usageId, employee{employeeId, account, displayName}, usageDate, hours, note, status, revokedAt, actorId, allocations[]{creditId, approvalNo, hours, orphaned}}` |
| `export` | `fileName`、`mimeType`（`application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`）、`blobBase64`、`rowCount`、`filters`（回显） |
| `audit_list` | `items[]{entityType, entityId, action, actorId, before, after, createdAt, batchId}`、`total` |

不返回：`source_url`（企微审批详情链接含凭据片段）、`content_hash`、任何 `details` 字典。键名避开 `safe_mcp_projection` 的敏感键（`error` / `errorMessage` / `token` 等）。

### 2.5 错误码

全部经 `BusinessError(message, error_code=…)` 抛出，由 `with_db` 收敛为 `{"error": {"code", "message", "retryable", "requestId"}}`；`details` 不进信封，结构化信息写入 `message`（列名 / 行号为数据而非文案）。除标注外 `retryable=false`。

| 错误码 | 触发 | message 要点 |
|---|---|---|
| `IMPORT_FILE_UNSUPPORTED` | 扩展名非 `.csv`，或解码后非文本 | 提示「请在企业微信审批导出时选择 CSV」 |
| `IMPORT_TOO_LARGE` | 解码后 >20MB 或行数 >10,000 | 给出实际大小 / 行数 |
| `IMPORT_EMPTY` | 无表头或无数据行 | — |
| `IMPORT_HEADER_MISSING` | 必需列缺失 | 逐列列出缺失的列名 |
| `IMPORT_PARSE_FAILED` | 编码不可解码 / 行列数与表头不符 | 给出行号 |
| `PREVIEW_NOT_FOUND` / `PREVIEW_EXPIRED` | token 不存在 / 已过期或已提交 | — |
| `EMPLOYEE_NOT_FOUND` | `employeeId` 不存在 | — |
| `HOURS_PRECISION_INVALID` | `hours` 非 0.5 整数倍 | — |
| `INSUFFICIENT_BALANCE` | `usageDate` 当日可用不足 | 给出可用与请求时长 |
| `USAGE_NOT_FOUND` / `USAGE_ALREADY_REVOKED` | 撤销目标不存在 / 已撤销 | — |
| `EXPORT_TOO_LARGE` | 行数 >5,000 或序列化后超 `mcp_max_response_bytes` | 提示缩小筛选 |
| `INVALID_IDEMPOTENCY_KEY` | 幂等键不符合模板（沿用既有哨兵） | — |
| `IDEMPOTENCY_CONFLICT` | 同键不同载荷（`execute_idempotent_mutation` 既有语义） | — |
| `CONFIRMATION_REQUIRED` | 写工具 `confirm` 非 true（`_require_confirmation` 既有哨兵） | — |
| `CONCURRENT_MODIFICATION` | 额度 `version` 条件更新失败 | retryable=true |

### 2.6 CSV 解析规则（`services/hr/comp_time/parser.py`）

1. 解码：`base64.b64decode(validate=True)`；非 `.csv` 扩展名 → `IMPORT_FILE_UNSUPPORTED`；字节数 > `import.max_file_bytes` → `IMPORT_TOO_LARGE`。
2. 文本解码：UTF-8 BOM → `utf-8-sig`；否则 `utf-8` 严格；失败回退 `gb18030`；均失败 → `IMPORT_PARSE_FAILED("undecodable")`。
3. 分隔符：对前 4KB 用 `csv.Sniffer().sniff(sample, delimiters=",\t;")`，失败取 `,`；`csv.reader` 默认引号处理。
4. 表头定位：前 5 行内首个「NFKC + 去空白后包含全部必需列名」的行为表头（`headerRow` 从 1 计），别名只容忍 `帐号 / 账号`；找不到 → `IMPORT_HEADER_MISSING`（缺失列名取首个非空行比对）；全部为空 → `IMPORT_EMPTY`。
5. 数据行：跳过全空行；列数 ≠ 表头列数 → 该行 `IMPORT_PARSE_FAILED` 整文件拒绝（企微导出不应出现，出现即文件损坏）。
6. 单元格：全部 `strip`；审批编号去空白后为空 → `APPROVAL_NO_EMPTY`；账号为空 → `ACCOUNT_EMPTY`；时长匹配 `^(\d+(?:\.\d+)?)\s*(小时|h|H)?$`，不匹配 → `HOURS_UNPARSABLE`，匹配值非 0.5 整数倍 → `HOURS_PRECISION`；开始 / 结束时间匹配 `^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$`，不匹配 → `DATETIME_UNPARSABLE`；`overtime_date = start_at.date()`（Asia/Shanghai）；状态精确匹配 `已通过 / 已驳回 / 审批中 / 已撤销`，其余 → `STATUS_UNKNOWN`。
7. 软校验：`加班明细` 按 `(\d{4})/(\d{1,2})/(\d{1,2})\s+(\d+(?:\.\d+)?)小时` 求和，≠ 时长 → `warnings` 追加（行号、两值），不阻断。
8. `content_hash = sha256("|".join([approval_no, account, start_at.isoformat(), end_at.isoformat(), hours, status_raw, reason, overtime_type]))`。

### 2.7 预览分类算法（`import_service.py::preview`，单事务）

1. 执行 §2.6，得到归一化行列表；任何文件级错误在落 staging 前抛出，不产生批次。
2. 同文件编号分组：同编号多行且 `content_hash` 全等 → 首行进入后续判定、其余 `duplicate`；不全等 → 全部 `APPROVAL_NO_CONFLICT`。
3. 行内异常优先：任一 `*_EMPTY / *_UNPARSABLE / HOURS_PRECISION / STATUS_UNKNOWN` → `anomaly`，不再进入状态判定。
4. 状态：`已通过` 为候选；`已驳回 / 审批中 / 已撤销` 为非通过。
5. 按 `approval_no` 批量查既有 credit（一条 `IN` 查询）：非通过行且存在 `status='active'` 的 credit → `reversed`；非通过且无 credit → `skipped`。
6. 候选行：无 credit → `new`；有且 `content_hash` 相同 → `duplicate`；有且不同 → `updated`，若新 `hours_granted < hours_used` → `HOURS_REDUCED_BELOW_USED` 异常，原 credit 不动。
7. 员工：`new / updated` 行账号集合去重后一条 `IN` 查询 `hr_employee`：不存在计入 `toCreate`；存在且 `display_name / real_name / department` 任一不同计入 `toRename`。
8. 统计：`newHoursTotal = Σ new.hours`；`updatedHoursDelta = Σ (updated.hours − 旧 granted)`；`ruleHits` 按 `new / updated` 的加班日期套 §2.8 计数；`overtimeDateRange` 取候选行最小 / 最大加班日。
9. 落库：`hr_comp_time_import_batch(status='preview', preview_token=uuid4, expires_at=now+24h, counts, rule_hits, actor_id)` + 全部行写 `hr_comp_time_import_row(classification, reason_code, employee_id=null)`；提交；返回 §2.4。

### 2.8 有效期规则（`expiry.py` + `config/modules/hr_comp_time.toml`）

```toml
[expiry]
transition_cutoff = "2026-11-30"      # 加班日 ≤ 此日
transition_fixed_date = "2026-12-31"
rolling_months = 3                    # 加班日 ≥ 次日：加班日 + N 个自然月同日
expiring_window_days = 30
[import]
max_file_bytes = 16777216
max_rows = 10000
staging_ttl_hours = 24
preview_list_cap = 200
[usage]
min_unit_hours = 0.5
[export]
max_rows = 5000
```

`core/config/hr_comp_time.py` 用 `tomllib` 读取并以 pydantic 模型校验（非法值启动即失败，模式同 `core/config/wx_channels_operation.py`）。`expiry_for(overtime_date) -> (date, rule_code)`：`overtime_date ≤ transition_cutoff` → `(transition_fixed_date, "TRANSITION_2026")`；否则目标月 = 加班日 + `rolling_months` 个自然月，日取 `min(加班日, monthrange)`，`(目标日, "ROLLING_3M")`。边界用例：2026-11-30 → 2026-12-31；2026-12-01 → 2027-03-01；2026-12-05 → 2027-03-05；2027-01-31 → 2027-04-30；2027-11-30 → 2028-02-29。写入时固化 `rule_code`；配置变更不追溯已写入额度。

### 2.9 读时状态与余额口径（`ledger.py`）

`as_of` 缺省为 Asia/Shanghai 当天；`as_of_30 = as_of + expiring_window_days`。剩余 = `hours_granted − hours_used − hours_voided`。

| status | 条件（SQL 可表达，日期参数由 Python 计算，PostgreSQL / sqlite 均可） |
|---|---|
| `voided` | `status='voided'` |
| `used_up` | `status='active' AND remaining = 0` |
| `expired` | `status='active' AND remaining > 0 AND expiry_date < :as_of` |
| `expiring` | `status='active' AND remaining > 0 AND expiry_date >= :as_of AND expiry_date <= :as_of_30` |
| `active` | `status='active' AND remaining > 0 AND expiry_date > :as_of_30` |

余额：`available = Σ remaining WHERE status='active' AND expiry_date >= :as_of`；`expiring30d = Σ remaining WHERE … AND expiry_date <= :as_of_30`；`expiredUnused = Σ remaining WHERE status='active' AND expiry_date < :as_of`；`nearestExpiry = MIN(expiry_date) WHERE remaining > 0 AND expiry_date >= :as_of`。`daysRemaining = (expiry_date − as_of).days`。`conflict = had_usage AND status='voided'`。搜索同时匹配 `display_name` 与 `account`（`ilike`，sqlite 下 `lower()`）。排序：summary 按 `sortBy / sortOrder`；ledger 固定 `expiry_date, overtime_date, credit_id` 升序。

### 2.10 登记与撤销（`usage_service.py`）

登记（`dry_run=False`）在 `execute_idempotent_mutation` 的 `execute` 内执行，`request={"employeeId","usageDate","hours","note"}`：

1. `SELECT … FOR UPDATE` 该员工 `status='active' AND expiry_date >= :usageDate AND remaining > 0` 的额度，按 `expiry_date, overtime_date, credit_id` 升序。
2. 可用 = Σ 剩余；`hours > 可用` → `INSUFFICIENT_BALANCE(可用)`；`hours % 0.5 ≠ 0` → `HOURS_PRECISION_INVALID`。
3. 贪心分配：逐笔 `take = min(剩余, 待扣)`，写 `hr_comp_time_allocation`，并 `UPDATE hr_comp_time_credit SET hours_used = hours_used + :take, version = version + 1 WHERE credit_id = :id AND version = :v`；rowcount ≠ 1 → 回滚并抛 `CONCURRENT_MODIFICATION(retryable=True)`。
4. 写 `hr_comp_time_usage(status='active', actor_id)` 与审计 `usage.registered`（before: 各额度剩余；after: 分配列表）。
5. `dry_run=True` 只做 1–2 与内存分配，不写库，返回同一 `allocations` 结构。
6. 服务层按既有写 handler 做法 `db.commit()`（参考 `services/douyin_operation/ownership.py::set_account_owner`）；同键重放返回收据并标 `idempotentReplay=true`。

撤销：`usage.status` 非 `active` → `USAGE_ALREADY_REVOKED`；逐条 allocation 回滚 `hours_used -= hours`（同样带 `version` 条件），`usage.status='revoked'`，审计 `usage.revoked`；不做日期限制（决策 4）。

### 2.11 员工自动建档（`employees.py`）

`account = NFKC + strip`，精确区分大小写；`display_name` = 原始「申请人」；`nickname / real_name`：含 `（…）` 或 `(…)` 时取括号外 / 括号内，否则两者同 `display_name`；`department` = `申请人部门` 按 `/` 切分末段，`department_path` = 原文。确认导入事务内：`SELECT … FOR UPDATE WHERE account IN (…)`，缺失者插入并审计 `employee.created`；任一展示字段变化者更新并审计 `employee.profile_updated(before, after)`；两者均刷新 `last_seen_at`。额度行写 `applicant_name_snapshot = display_name`（审计用，不作比对键）。预览阶段不写员工表。

### 2.12 导出（`export.py`）

openpyxl 内存工作簿 → `BytesIO` → base64。余额表列：`账号 / 花名 / 真名 / 部门 / 可用余额(h) / 30 天内到期(h) / 已过期未用(h) / 最近到期日`；台账列：`账号 / 花名 / 审批编号 / 加班日 / 事由 / 类型 / 获得(h) / 已用(h) / 剩余(h) / 失效日 / 剩余天 / 状态 / 适用规则 / 来源批次提交周期 / 申请人(审批单)`。文件名 `调休余额表_{asOf}.xlsx` / `调休台账_{asOf}.xlsx`；筛选与 `summary_list / ledger_list` 同参，不加分页；行数 > `export.max_rows` 或 `len(json.dumps(payload)) > settings.mcp_max_response_bytes` → `EXPORT_TOO_LARGE`。导出动作写审计 `export.generated(kind, filters, rowCount)`。

### 2.13 数据表（迁移 `0097_hr_comp_time`，`models/entities.py`；均不带 `tenant_id`）

| 表 | 列（类型 / 约束） | 索引 |
|---|---|---|
| `hr_employee` | `employee_id String(64) PK`（uuid4）、`account String(128) NOT NULL`、`display_name String(128) NOT NULL`、`nickname String(128)`、`real_name String(128)`、`department String(128)`、`department_path String(256)`、`first_seen_at timestamptz NOT NULL`、`last_seen_at timestamptz NOT NULL`、`version Integer NOT NULL DEFAULT 0` | `UNIQUE(account)` |
| `hr_comp_time_import_batch` | `batch_id String(64) PK`、`file_name String(255)`、`file_sha256 String(64)`、`file_size Integer`、`encoding String(16)`、`delimiter String(1)`、`header_row Integer`、`period_label String(64)`、`overtime_date_min Date`、`overtime_date_max Date`、`status String(16) CHECK IN ('preview','committed','cancelled','expired')`、`preview_token String(64) NOT NULL`、`counts JSONB NOT NULL`、`rule_hits JSONB NOT NULL`、`actor_id String(128) NOT NULL`、`expires_at timestamptz NOT NULL`、`committed_at timestamptz`、`created_at timestamptz NOT NULL DEFAULT now()` | `UNIQUE(preview_token)`、`(status, expires_at)` |
| `hr_comp_time_import_row` | `row_id BigInt PK`、`batch_id FK→batch ON DELETE CASCADE`、`row_no Integer`、`approval_no String(64)`、`applicant_account String(128)`、`applicant_name_raw String(128)`、`reason String(512)`、`overtime_type String(64)`、`start_at timestamptz`、`end_at timestamptz`、`overtime_date Date`、`hours_raw String(64)`、`hours_parsed Numeric(6,1)`、`status_raw String(32)`、`detail_raw Text`、`source_url Text`、`content_hash String(64)`、`classification String(16) CHECK IN ('new','updated','reversed','skipped','duplicate','anomaly')`、`reason_code String(64)`、`employee_id FK→employee` | `(batch_id, classification)` |
| `hr_comp_time_credit` | `credit_id String(64) PK`、`employee_id FK→employee NOT NULL`、`approval_no String(64) NOT NULL`、`batch_id FK→batch NOT NULL`、`applicant_name_snapshot String(128)`、`reason String(512)`、`overtime_type String(64)`、`overtime_date Date NOT NULL`、`hours_granted Numeric(6,1) NOT NULL CHECK (> 0)`、`hours_used Numeric(6,1) NOT NULL DEFAULT 0 CHECK (>= 0)`、`hours_voided Numeric(6,1) NOT NULL DEFAULT 0`、`expiry_date Date NOT NULL`、`rule_code String(32) NOT NULL`、`status String(16) NOT NULL CHECK IN ('active','voided')`、`void_reason String(64)`、`voided_at timestamptz`、`had_usage Boolean NOT NULL DEFAULT false`、`content_hash String(64)`、`version Integer NOT NULL DEFAULT 0`、`created_at / updated_at timestamptz NOT NULL DEFAULT now()` | `UNIQUE(approval_no)`、`(employee_id, expiry_date)` |
| `hr_comp_time_usage` | `usage_id String(64) PK`、`employee_id FK→employee NOT NULL`、`usage_date Date NOT NULL`、`hours Numeric(6,1) NOT NULL CHECK (> 0)`、`note String(512)`、`status String(16) NOT NULL CHECK IN ('active','revoked')`、`revoked_at timestamptz`、`revoke_reason String(512)`、`idempotency_key String(128) NOT NULL`、`actor_id String(128) NOT NULL`、`created_at timestamptz NOT NULL DEFAULT now()` | `UNIQUE(idempotency_key)`、`(employee_id, usage_date)` |
| `hr_comp_time_allocation` | `allocation_id BigInt PK`、`usage_id FK→usage ON DELETE CASCADE`、`credit_id FK→credit`、`hours Numeric(6,1) NOT NULL`、`orphaned Boolean NOT NULL DEFAULT false` | `(credit_id)` |
| `hr_comp_time_audit_log` | `audit_id BigInt PK`、`entity_type String(16)`、`entity_id String(64)`、`action String(64)`、`actor_id String(128)`、`before JSONB`、`after JSONB`、`batch_id String(64)`、`created_at timestamptz NOT NULL DEFAULT now()` | `(entity_type, entity_id, created_at)` |

迁移文件 `alembic/versions/2026MMDD_0097_hr_comp_time.py`，`down_revision` 取 `uv run alembic heads` 的当前值（预期 `20261202_0096`），`downgrade` 按逆序 `drop_table`。

### 2.14 MCP 信封与体积约束

- 请求：`mcp_max_request_bytes` 25MB（两层 nginx `client_max_body_size 25m`）；文件解码上限 16MB，base64 后约 21MB，含 JSON 开销不超过 25MB。
- 响应：`mcp_max_response_bytes` 2MB；`import_preview` 的两张列表各 ≤200 条；`ledger_list` 每页 ≤200；`export` 按 §2.12 自检。
- 错误：`BusinessError.details` 不进信封，结构化信息写 `message`。
- 审计：`with_db(…, domain="yootun-workbench", tool=<工具名>)`；幂等收据 `operation = "yootun_workbench.hr_comptime_<action>"`。

tools 契约文档对齐：`docs/1116/yootun-mcp.md` §Workbench 工具清单（待同步，随本单实现，2026-12-03）。

## 3. 影响面

### 3.1 三仓影响表

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `src/tools_dofe/services/hr/…`、`models/entities.py`、`alembic/versions/…_0097_…`、`core/config/hr_comp_time.py`、`config/modules/hr_comp_time.toml` | 新建（§1.3、§2.13、§2.8） | 是 | 契约增量 |
| tools.dofe.ai | `mcp/domains/yootun/registry.py` / `policies.py` / `service_taxonomy.json` / `workbench/schemas.py` / `workbench/service.py` / `workbench/server.py` | 12 个工具与精确计数契约（§3.2） | 是 | registry 不变式 |
| tools.dofe.ai | `mcp/core/gateway_identity.py`；`services/douyin_operation/ownership.py` | 上移 `current_actor_id()`，抖音改转导出 | 是 | 第二个消费者触发抽取，行为不变 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md`、`docs/superpowers/catalogs/yootun-service-catalog-snapshot.json` | 增 HR 域章节；快照再生成 | 是 | 工具清单唯一来源；快照由 registry 生成 |
| tools.dofe.ai | `tests/hr_comp_time/**`、`tests/yootun/test_workbench_hr_comptime*.py`、既有契约测试（§3.3） | 新增与更新 | 是 | 行为覆盖与计数锁定 |
| docker-helm.dofe.ai | `runtime/mcp-gateway/route-registry.yml` / `nginx/` / `docker-compose.yml` | 不改 | 否 | 无新路由 / 队列 / env；两层 nginx `client_max_body_size 25m` 与 MCP `proxy_read_timeout 3600s` 已核实 |
| yootun-agent | `yootun/plugins/dsh-hr-workbench/` | 新插件（§3.4） | 是 | 消费面 |
| yootun-agent | `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` | 新域 `hr` 四处 | 是 | 域级放行 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | 登记 `yootun-hr-workbench` | 是 | 进 desktop profile |
| yootun-agent | `yootun/docs/1203/00-overview.md`、`yootun/OVERVIEW.md` | 索引行；`docs/` 目录表补资产规则 | 是 | 建单规则；首批配图 |
| yootun-agent | `yootun/docs/1110/<分册>.md` / inline-changes 登记簿 | 不改 | 否 | 全部为新增文件，workspace glob 已覆盖 |

### 3.2 tools 集成点（逐文件）

| 文件 | 改动 |
|---|---|
| `mcp/domains/yootun/registry.py` | `YOOTUN_MCP_TOOL_CATALOG["yootun-workbench"]` 追加 12 名；`YOOTUN_TOOL_MANIFEST` 条目列表追加：读工具 `_read(name)`，`import_preview` `_write(name, confirm=False, idempotency=False)`，`import_commit` / `usage_register` / `usage_revoke` `_write(name, confirm=True, idempotency=True)`；模块 docstring 的计数同步 |
| `mcp/domains/yootun/policies.py` | `_GROUPS` 追加 HR 组：读工具 `YootunDiscoveryPolicy(operationKind="query", externalCallPolicy="never", costPolicy="none", modelUsage="never", businessPersistence="none", controlPersistence="audit", dataSourcePolicy="database", executionMode="sync", policyReview="reviewed")`；`import_preview` `operationKind="mutate", businessPersistence="write", dataSourcePolicy="caller_input"`；其余写工具 `operationKind="mutate", businessPersistence="write", controlPersistence="receipt", dataSourcePolicy="database"` |
| `mcp/domains/yootun/service_taxonomy.json` | `services` 追加 `{"id":"yootun.hr-comptime","categoryId":"yootun","name":"HR 调休管理","tools":[12 名]}`；`description` 计数同步 |
| `mcp/domains/yootun/workbench/schemas.py` | §2.3 的 12 个 Input 模型 |
| `mcp/domains/yootun/workbench/server.py` | 12 个 handler：签名 camelCase + `Annotated` 约束、docstring 即工具描述、读走 `with_db(_op, domain=YOOTUN_WORKBENCH_DOMAIN, tool=<name>)`，写走 `_require_confirmation(confirm)` + `execute_idempotent_mutation(db, operation=_op_name(<name>), …)`；`_IMPLEMENTED_TOOLS` 与 `_registered` 字典各追加 12 项（两处集合不等即 `RuntimeError("workbench implemented tool registry drift")`） |
| `mcp/domains/yootun/workbench/service.py` | handler → `services/hr/comp_time/*` 的薄投影（camelCase 出参，§2.4） |
| `mcp/core/gateway_identity.py` | 新增 `current_actor_id()`（原 `douyin_operation/ownership.py` 实现原样迁入） |
| `services/douyin_operation/ownership.py` | 删除本地实现，改为 `from tools_dofe.mcp.core.gateway_identity import current_actor_id  # noqa: F401 - 转导出，既有导入方不变` |
| `docs/superpowers/catalogs/yootun-service-catalog-snapshot.json` | `PYTHONPATH=src .venv/bin/python scripts/export_service_catalog_snapshot.py --scope yootun` 再生成，随后 `--check` |
| `docs/1116/yootun-mcp.md` | 新增「HR 域（`hr`）」小节：面、工具表（本单 §2.2）、字段口径引用本单 |

### 3.3 tools 契约测试更新清单

| 测试 | 现断言 | 改为 |
|---|---|---|
| `tests/yootun/test_contract.py` | `test_yootun_registry_is_exactly_2_domains_155_tools`：总数 164；`test_workbench_face_has_exactly_114_tools`：121 | 176；133（函数名中的历史数字不改） |
| `tests/mcp/test_douyin_publish_schedule_tools.py` 第 316–319 行 | 43 / 121 / 164 | 43 / 133 / 176 |
| `tests/mcp/test_service_catalog_snapshot.py` 第 95 行 | `len(exported) == 164` | 176 |
| `tests/mcp/test_yootun_sdk_probe.py` 第 126、143 行 | `== 164` | 176 |
| `tests/yootun/test_provider_isolation.py` 第 74 行 | `toolCount == 164` | 176 |
| `tests/yootun/test_catalog_face.py` 第 79 行 | `payload["total"] == 164` | 176 |
| `tests/yootun/test_schema_parity.py` | 逐项比较 Workbench 与源能力 | HR 12 工具无源能力：按该测试既有方式登记为「无源」排除，断言其不在源映射中 |
| `tests/yootun/test_workbench_coverage.py` | `cases` 矩阵 | 追加 12 工具空库用例（读工具稳定成功、写工具 `confirm=false` → `CONFIRMATION_REQUIRED`、审计 domain=`yootun-workbench`） |
| `tests/yootun/test_dev_baseline_parity.py` | legacy 基线 | 不改（本单不触碰 legacy 五域） |

### 3.4 yootun-agent 插件结构与集成点

```text
yootun/plugins/dsh-hr-workbench/
├─ package.json            # name @yootun/dsh-hr-workbench；peer: cordis、dsh-workbench-mcp、dsh-workbench-host-kit；deps: schemastery
│                          # build = tsc -p tsconfig.json && tsdown && node tests/client/verify-bundle-stylesheets.mjs && node ../../scripts/verify-plugin-runtime-bundle.mjs
│                          # test  = node --test tests/*.test.ts && vitest run
├─ src/index.ts            # Host 半入口：注册同源路由（POST）与 action allowlist
├─ src/route.ts            # HOST_PATH='/api/desktop/yootun/hr-workbench'；MAX_BODY_BYTES=32MiB（import.preview 携带 base64 CSV）；ACTION_SCHEMAS 12 项（显式字段、必填、封闭枚举）；ACTION_TOOL_MAP 冻结 action→tool；未知 action → HR_ROUTE_UNKNOWN_ACTION，未知字段 / 缺必填 → HR_ROUTE_INVALID_REQUEST
├─ src/handlers.ts         # 12 个 action 处理器：参数校验 → workbench caller → MCP 错误信封收敛为 reason 白名单
├─ src/workbench.ts        # createWorkbenchCaller(face)：caller 'hr-workbench'、domain 'hr'、前缀校验 workbench_hr_，投 ctx.yootunWorkbench.callTool
├─ src/errors.ts           # HrError + STABLE_ERROR_CODES（reason 白名单）
├─ src/client/index.ts     # NS='yootun.hrWorkbench'；PANEL_ID='hr-workbench' as MainPanelId；PANEL_ORDER=53；inject=['slots','locale']；
│                          # apply(ctx)：ctx.locale.register(NS,{zh,en})；slots main(key=PANEL_ID) + sidebar.panellist(id, order, label)
├─ src/client/WorkbenchPage.tsx   # PluginPageShell + PluginHeader + SegmentedTabs（加班导入 / 调休台账）+ workbenchReducer
├─ src/client/ImportPage.tsx      # 三步 + 导入记录 + Pager；DataState 四态
├─ src/client/LedgerPage.tsx      # FilterBar + KpiCard×5 + 余额概览 + 逐笔明细 + Pager
├─ src/client/RegisterDialog.tsx  # 官方 Modal + 表单 + AllocationPlan（dryRun 取计划）
├─ src/client/Dropzone.tsx / AllocationPlan.tsx   # 场景层（§1.4）
├─ src/client/workbench-ui.ts     # reducer：tab / import{file, preview, committing, notice} / ledgerFilters{search,status,expiryFrom,expiryTo,sortBy,sortOrder,page} / register{open, form, plan, error}
├─ src/client/flows.ts / schema.ts / format.ts   # Host 调用与响应读取器、locale 格式化
├─ src/client/locales.ts          # zh 为键集事实源，en 全量同步（键清单见下）
├─ src/client/kit-styles.ts       # 装载 page-shell / plugin-header / filter-bar / filter-menu / data-card / data-state / kpi-card / pager 样式表
├─ src/client/api.ts              # hostAction = createHostAction(HOST_PATH, { actionTimeouts: { 'import.preview': 90_000, 'export': 90_000 } })
└─ tests/                         # host.test.ts（allowlist / schema / ACTION_TOOL_MAP↔工具名）、workbench-ui.test.ts、client/*.test.tsx、locales.test.ts、hr-bundle.test.ts（对照 xhs-bundle.test.ts 守护 kit-styles 集合）
```

Host action（12，与工具 1:1）：`import.preview{fileBase64, fileName, periodLabel?}`、`import.commit{previewToken, idempotencyKey}`、`import.batches.list{page?, pageSize?}`、`import.batch.get{batchId}`、`employee.list{search?}`、`summary.list{…}`、`ledger.list{…}`、`usage.register{employeeId, usageDate, hours, note?, dryRun?, idempotencyKey}`、`usage.revoke{usageId, reason, idempotencyKey}`、`usage.list{…}`、`export{kind, …filters}`、`audit.list{…}`。`confirm` 由 Host 固定补 `true`，不暴露给浏览器。

词典键（zh / en 成对）：`panel`、`tab.import`、`tab.ledger`、`header.subtitle`、`header.status.imported{period}`、`header.status.updated{time}`、`action.refresh`、`action.export`、`action.export.summary`、`action.export.ledger`、`action.register`、`action.cancel`、`action.confirmImport{count}`、`action.confirmRegister`、`rule.note`、`import.step.upload` / `import.step.preview` / `import.step.commit`、`import.hint.title`、`import.hint.approvedOnly`、`import.hint.precision`、`import.hint.accountKey`、`import.drop.empty`、`import.drop.meta{period, range, encoding, headerRow}`、`import.drop.rechoose`、`kpi.new` / `kpi.updated` / `kpi.reversed` / `kpi.skipped` / `kpi.duplicate` / `kpi.anomaly`（及各自 footnote）、`import.skipped.title`、`import.anomaly.title`、`import.anomaly.empty`、`import.anomaly.emptyHint`、`import.commit.note{count, rule, created, renamed}`、`import.batches.title`、`filter.search`、`filter.clear`、`filter.clearAll`、`sort.balance`、`sort.nearestExpiry`、`kpi.available` / `kpi.expiring` / `kpi.expired` / `kpi.monthNew` / `kpi.used`（及 footnote）、`ledger.summary.title` / `.desc`、`ledger.detail.title` / `.desc`、`column.*`、`tag.active` / `tag.expiring` / `tag.expired` / `tag.usedUp` / `tag.voided`、`pager.info{total, page, pages}`、`register.title`、`register.employee` / `.date` / `.hours` / `.note`、`register.plan.title`、`register.plan.deduct{hours, remaining}`、`register.plan.untouched{remaining}`、`register.note{balance}`、`register.error.precision`、`register.error.insufficient{available}`、`notice.imported{count}`、`notice.registered{hours, balance}`、`notice.revoked{hours, balance}`、`notice.exported{fileName, rows}`、`error.*`（按 §2.5 错误码一一对应）。

[whitelist.ts](../../../plugins/dsh-workbench-mcp/src/whitelist.ts) 四处：`WorkbenchDomain` 与 `DOMAINS` 加 `'hr'`；`WorkbenchCaller` 加 `'hr-workbench'`；`CALLER_DOMAINS['hr-workbench'] = ['hr']`。[cordis.patch.yml](../../../packages/dsh-bundle-yootun/cordis.patch.yml) 在 `yootun-douyin-workbench` 之后追加 `- id: yootun-hr-workbench / name: '@yootun/dsh-hr-workbench'`（内置启用）。

### 3.5 实施顺序与提交切分

| 序 | 仓 / 分支 | 提交单元 | 前置 |
|---|---|---|---|
| 1 | tools `feat/hr-comptime-ledger`（自 `dev`） | 迁移 + 模型 + 配置加载 + 由本单资产目录脱敏 xlsx 生成 `tests/hr_comp_time/fixtures/` 各变体 | 本单确认 |
| 2 | 同上 | parser / expiry / employees 与单元测试（脱敏 fixture 由原始样本本机生成） | 1 |
| 3 | 同上 | import_service / ledger / usage_service / export / audit + 服务层测试 | 2 |
| 4 | 同上 | 12 个工具 + registry / policies / taxonomy / server 注册 + 快照再生成 + 契约测试更新 + `docs/1116` 章节 + `current_actor_id` 上移 | 3 |
| 5 | yootun-agent `feat/hr-comptime-ledger`（自 `main`） | whitelist 四处 + 插件骨架（Host 路由 / handlers / client 壳）+ 测试 | 4 本地联调通过 |
| 6 | 同上 | ImportPage / LedgerPage / RegisterDialog + 词典 + 截图矩阵 | 5 |
| 7 | docker-helm `master` | 不改配置；部署 tools 到测试环境并 `curl tools/list`（需推送与 Jenkins，另行确认） | 4 合入 `dev` |
| 8 | 三仓 | 发版：先 tools 后桌面；§4 回填 | 5–7 |

每个代码提交单元：review 子代理一轮 → 修复 → 本地提交；推送与合入另行确认。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-03 | `main` | 建单；2026-12-04 细化为可实施版并配 UI 原型与脱敏样本；草案待需求方确认后动代码 |
| tools 合入 `dev` | | `feat/hr-comptime-ledger` | |
| docker-helm 部署测试环境 | | `master` | 不改配置；部署 tools 后 `curl tools/list` 核对新工具已广播 |
| yootun-agent 合入 `main` | | `feat/hr-comptime-ledger` | |
| 发版 | | — | 先部署 tools，再发桌面 |

## 5. 验收

### 5.1 开发侧自动验收

tools（命令在 `tools.dofe.ai` 根目录执行）：

- [ ] `uv run pytest tests/hr_comp_time`：

| 文件 | 用例 | 断言要点 |
|---|---|---|
| `test_parser.py` | `test_utf8_bom_gbk_and_semicolon_variants_parse_identically` | 四份 fixture（utf-8 / BOM / gb18030 / `;`）归一化行完全一致 |
| | `test_header_is_located_within_first_five_rows` | 标题行偏移 2 行仍定位 `header_row=3` |
| | `test_missing_required_columns_lists_names` | 缺 `申请人账号,加班时长` → `IMPORT_HEADER_MISSING`，message 含两列名 |
| | `test_column_order_and_extra_columns_are_tolerated` | 列序打乱 + 多两列 → 正常 |
| | `test_non_csv_extension_is_rejected` | `.xlsx` 伪扩展名 → `IMPORT_FILE_UNSUPPORTED` |
| | `test_hours_and_datetime_formats` | `"7.5小时"`→7.5；`"约 3 小时"`→`HOURS_UNPARSABLE`；`7.3`→`HOURS_PRECISION`；`2026/11/29 14:00`→`2026-11-29 14:00` |
| | `test_row_count_mismatch_fails_whole_file` | 列数不符 → `IMPORT_PARSE_FAILED` 带行号 |
| | `test_empty_and_header_only_files` | `IMPORT_EMPTY` |
| `test_expiry.py` | `test_expiry_boundaries` | 11-30→12-31；12-01→03-01；12-05→03-05；01-31→04-30；2027-11-30→2028-02-29；`rule_code` 对应 |
| | `test_invalid_config_fails_loud` | 非法 TOML → 启动期异常 |
| `test_import_classification.py` | `test_sample_file_yields_eleven_new_two_skipped` | 脱敏样本：`new=11`、`skipped=2`、`newHoursTotal=120.5`、`employees.toCreate=8`、`ruleHits.TRANSITION_2026=11` |
| | `test_reimport_marks_all_duplicate_and_balance_unchanged` | 二次预览 `duplicate=11, new=0`；commit 后余额不变 |
| | `test_status_flip_to_rejected_is_reversed` | 已通过单改为已驳回 → `reversed=1`；commit 后 credit `voided`、`hours_voided=原剩余` |
| | `test_reversed_with_usage_keeps_usage_and_flags_conflict` | `conflicts` 含该 credit；usage 保留；allocation `orphaned=true` |
| | `test_changed_hours_below_used_is_anomaly` | `HOURS_REDUCED_BELOW_USED`，原 credit 不动 |
| | `test_duplicate_approval_in_file` | 内容同 → `duplicate`；内容异 → 两行 `APPROVAL_NO_CONFLICT` |
| | `test_employee_created_and_renamed_with_audit` | 首导建 8 员工；改花名再导 → `toRename=1`，审计 `employee.profile_updated` before/after |
| | `test_preview_expires_and_token_is_single_use` | 过期 → `PREVIEW_EXPIRED`；二次 commit → `PREVIEW_NOT_FOUND`（或幂等重放） |
| `test_usage_fifo.py` | `test_allocates_earliest_expiry_first_and_splits_across_credits` | 37.5h 员工扣 20h：16.5 全扣 + 3.5 扣第二笔 |
| | `test_rejects_precision_and_insufficient` | 4.3 → `HOURS_PRECISION_INVALID`；超出 → `INSUFFICIENT_BALANCE(37.5)` |
| | `test_dry_run_writes_nothing` | `dry_run=True` 后三表行数不变 |
| | `test_usage_date_governs_eligibility` | `usageDate=2026-12-28` 于 2027-01-05 登记：12-31 到期额度可用 |
| | `test_revoke_restores_and_is_allowed_after_expiry` | 撤销后剩余恢复；过期后撤销仍成功 |
| | `test_idempotent_replay_and_conflict` | 同键同载荷 → `idempotentReplay=true`；异载荷 → `IDEMPOTENCY_CONFLICT` |
| | `test_concurrent_version_guard` | 伪造 `version` 过期 → `CONCURRENT_MODIFICATION` |
| `test_export.py` | `test_export_matches_queries_and_caps` | 行列与 `summary_list` / `ledger_list` 同筛选一致，首列 `账号`；5001 行 → `EXPORT_TOO_LARGE` |
| `test_ledger_status.py` | `test_status_and_balance_on_boundaries` | 失效日当天 `expiring` 且计入可用；次日 `expired` 不计入；剩余 0 → `used_up`；合计 = 各员工之和 |

- [ ] `uv run pytest tests/yootun tests/mcp/test_service_catalog_snapshot.py tests/mcp/test_yootun_sdk_probe.py tests/mcp/test_douyin_publish_schedule_tools.py`（含新增 `test_workbench_hr_comptime_import.py` / `…_ledger_usage.py`：经 `yootun_client` 真实 JSON-RPC 调 12 工具，`_assert_audit(yootun_audit, <tool>)` 为 `yootun-workbench`；写工具 `confirm=false` → `CONFIRMATION_REQUIRED`；`confirm=true` 全链路 preview→commit→register→revoke→export）。
- [ ] 抖音域既有测试全过（`current_actor_id` 转导出后行为不变）：`uv run pytest tests/douyin_operation tests/yootun/test_workbench_douyin_publish_schedule.py`。
- [ ] `PYTHONPATH=src .venv/bin/python scripts/export_service_catalog_snapshot.py --scope yootun --check`；`uv run ruff check src tests`。

yootun-agent：

- [ ] `pnpm --filter @yootun/dsh-hr-workbench test`：`tests/host.test.ts`（12 action 全部放行、未知 action 拒绝、未知字段 / 缺必填拒绝、`ACTION_TOOL_MAP` 与工具名前缀 `workbench_hr_` 对账、32MiB 体上限）、`tests/client/workbench-ui.test.ts`（切页签保留筛选与导入草稿、筛选变化重置分页、三步互斥）、`tests/client/import-page.test.tsx`（六计数渲染、确认 busy、通知）、`tests/client/ledger-page.test.tsx`（请求参数随筛选、登记弹窗三态：precision / insufficient / ready）、`tests/client/locales.test.ts`（zh / en 键集一致、占位符一致）、`tests/client/hr-bundle.test.ts`（kit-styles import 集合 ↔ 实际消费一致）。
- [ ] `pnpm --filter @yootun/dsh-workbench-mcp test`（whitelist：`'hr-workbench'` 放行 `workbench_hr_*`、拒绝 `workbench_xhs_*`；其余 caller 拒绝 `workbench_hr_*`）。
- [ ] `pnpm --filter @yootun/dsh-hr-workbench build`；`node yootun/scripts/typecheck-tests.mjs --package dsh-hr-workbench`；`pnpm run lint`；`git diff --check`。
- [ ] docker-helm：不改，不适用。

### 5.2 真机验收（用户执行，使用本机 `.env` 指向的数据库）

1. 上传本单资产目录的脱敏 CSV → 预览六计数：新增 11 / 覆盖 0 / 冲销 0 / 跳过 2 / 重复 0 / 异常 0，新增 120.5h；跳过明细列出两条已驳回及审批意见；元信息分列「提交周期 2026-11-01 ~ 11-30」与「加班日期范围 2026-10-06 ~ 11-29」。
2. 确认导入 → 通知「已导入 11 笔」；台账 KPI：可用余额合计 120.5h / 8 人，30 天内到期 120.5h；余额概览 8 行 + 合计 120.5h；逐笔明细 11 行全部「即将到期」、失效日 2026-12-31。
3. 再次上传同一文件 → 预览重复 11、新增 0；确认后余额不变。
4. 登记使用：余额 37.5h 的员工、4.0h、使用日 2026-12-10 → 扣减计划列 `202611020010` −4.0h → 12.5h；确认后余额 33.5h；输入 4.3 → 精度错误且确认禁用；输入 40 → 超出可用余额。
5. 撤销该登记 → 额度恢复 16.5h，余额 37.5h，使用记录状态「已撤销」。
6. 导出余额表 / 台账 → xlsx 首列账号，列集与 §2.12 一致，行数与页面一致。
7. 上传 xlsx 伪扩展名 / 缺列表 / GBK 编码 CSV → 分别得到「格式不支持，请改选 CSV 导出」/ 缺失列名列表 / 正常预览。
8. 明暗主题 × 1333 / 1024 / 768 截图无横向溢出、控制台 0 错误；键盘：页签方向键、chip 清除、Modal Escape 关闭后焦点回「登记使用」。
- [ ] 实施单第 4 节回填完整。
