# hr-workbench-调休管理 实施单

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-12-03 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

背景：RQ-2026-016「员工调休时长精细化管理」（人事部提出，需求文档 v1.2，2026-12-03）。人事每月从企业微信导出加班审批表后手工核算调休，看不到每笔额度的来源审批单与失效日，过期规则调整后无法逐笔算到天。本单新建 HR 工作台的首个模块「调休管理」（加班导入 / 调休台账两页）；tools 侧新建 HR 域（`services/hr/` 伞包），调休时长为其首个功能。

### 1.1 已定决策（2026-12-03 与需求方确认）

| # | 事项 | 结论 |
|---|---|---|
| 1 | 访问控制 | 不做权限判断，同 xhs / wx / douyin 工作台口径；仅 Workbench 域门放行 |
| 2 | 员工主键 | 以企微导出的「申请人账号」（英文）为唯一主键与跨系统比对键，导入时自动建档；花名（「申请人」原文）/ 真名 / 部门仅展示，随最新审批单更新 |
| 3 | 离职 | 本期不做；后期提供「清空 / 删除」 |
| 4 | 撤销 | 任意时间允许，恢复到原额度（可能已过期）如实显示 |
| 5 | 历史数据 | 首个批次即附件历史文件（提交周期 2026-11，加班日期 2026-10-06 ~ 11-29）；额度有效性按 `usageDate` 判定，补登不被「今天已过期」误拦 |
| 6 | 周期 | 提交周期与加班日期范围分列展示与导出 |
| 7 | 文件格式 | xlsx 与 CSV（2026-12-04 需求方更正：企业微信审批导出的原件是 xlsx，首版「仅 CSV」系误判；xlsx 直接上传，CSV 作为转换件继续兼容）；xls 及其它格式拒绝并提示改选企业微信导出的 xlsx |
| 8 | 精度 | 时长 ≥ 0.5 小时且非 0.5 整数倍的行向下取整到 0.5 刻度后正常导入（0.6→0.5、1.6→1.5、1.9→1.5），预览标注原值与导入值；不足 0.5 小时或无法识别的行进异常、不写入；上传卡常驻「导入前提醒」（2026-12-07 需求方更正，原「非 0.5 小时整数倍进异常、不四舍五入」作废） |
| 9 | 图卡 | 到期分布图卡待 ≥2 个批次 / 到期日再接；v1 以 KPI + 表格为准 |
| 10 | Agent 面 | 不开放，所有操作在工作台内完成 |
| 补 | HR 域 | tools 新建 `services/hr/` 伞包，调休为首个功能；Workbench 面域 `hr`，后续功能各用自己的 feature 段 `workbench_hr_<feature>_*` |
| 补 | 租户 | 不引入 `tenant_id`：表与唯一键同 xhs / 抖音域（`entities.py`「不保存 api_key_id / tenant_id」）；操作者记 `actor_id`（`current_actor_id()`：member_id → principal_id → unknown） |
| 补 | 样本入库 | 原件含员工真实姓名 / 账号 / 部门，不入任何仓库；`yootun-agent` 为公开仓库，只入脱敏副本（见 §1.2） |

### 1.2 样本事实

样本为企业微信审批导出 `【审批】加班2026.11.01-2026.11.30.xlsx`：16 列 / 13 数据行（`A1:P14`，1 行表头）；已通过 11 / 已驳回 2；通过合计 120.5h / 8 个账号；全部为字符串单元格；提交周期 11 月但加班日期跨 10-06 ~ 11-29；含跨天单（脱敏编号 `202611030111`，10-06 09:00 ~ 10-07 09:30，16.5h）与多周汇总单（脱敏编号 `202611230106`，21h 落在 11-15）；全部加班日 ≤ 2026-11-30 → 全部 2026-12-31 到期。列集：审批编号、审批详情、提交时间、完成时间、申请人、申请人部门、申请人账号、加班事由、加班类型、开始时间、结束时间、加班时长、加班明细、当前审批状态、审批流程、备注。

入库形态：本单资产目录 [assets/hr-comptime-ledger/](assets/hr-comptime-ledger/) 放两份脱敏副本——`【审批】加班2026.11.01-2026.11.30.desensitized.xlsx`（与原件同构：工作表「加班」、16 列、13 数据行、全部字符串单元格）与 `【审批】加班2026.11.01-2026.11.30.desensitized.csv`（同内容的 CSV，文件名可被 §2.3 `periodLabel` 正则识别，供 CSV 兼容路径验证）。两份保留原件的结构与业务数值：加班时长、开始 / 结束时间、提交 / 完成日期、审批状态、加班类型、加班明细与原件一致，员工间余额关系不变（§5.2 的 37.5h 员工仍是 16.5h + 21h 两笔）。已泛化的字段：账号改为 `E001`–`E008`，与姓名不构成拼音对应；姓名全部换为虚构姓名；部门换为虚构的「示例公司/<职能部>」；审批编号保留「提交日期 + 序号」的 12 位格式但序号重编；审批时间统一为 `09:00:00`；审批流程换为合成文本（审批人A / B / C）；`审批流程` 按原件逐节点同构（每节点一行，节点数、状态词、日期、时刻与原件一致；审批人显示名换为「审批人A / B / …」；2026-12-04 重写，此前被泛化为单行且无行尾日期时刻），驳回意见换为「信息有误，请修改」；加班事由换为通用描述；审批详情列置空。原件含员工真实姓名 / 账号 / 部门，不入任何仓库。tools 的测试 fixture（utf-8 / BOM / gb18030 / `;` 分隔、缺列、标题行偏移、空文件等变体）由本资产目录的脱敏 xlsx 生成。

### 1.3 做与不做

做：

- tools.dofe.ai：`services/hr/`（伞包）与 `services/hr/comp_time/`（`parser.py` / `expiry.py` / `employees.py` / `import_service.py` / `ledger.py` / `usage_service.py` / `export.py` / `audit.py`）；`models/entities.py` 增 7 张表；alembic `0097_hr_comp_time`；`core/config/hr_comp_time.py` + `config/modules/hr_comp_time.toml`；`mcp/domains/yootun/workbench/` 增 12 个工具（`schemas.py` / `service.py` / `server.py`）；`registry.py` / `policies.py` / `service_taxonomy.json` / 目录快照 / 契约测试同步；`mcp/core/gateway_identity.py` 上移 `current_actor_id()`，`services/douyin_operation/ownership.py` 改为转导出；`docs/1116/yootun-mcp.md` 增 HR 域章节；`tests/hr_comp_time/` 与 `tests/yootun/test_workbench_hr_*.py`。
- yootun-agent：新插件 `yootun/plugins/dsh-hr-workbench/`（§3.4）；`dsh-workbench-mcp/src/whitelist.ts` 四处；`dsh-bundle-yootun/cordis.patch.yml` 登记 `yootun-hr-workbench`。

不做：

- 权限判断 / allowlist；Agent 面（`yootun_*`）与 Catalog 面工具。
- `.xls`（旧二进制格式）导入；离职折算、员工清空 / 删除；异常行人工补录；到期提醒；企业微信审批 API 对接；到期分布图卡；模块层导航（第二个 HR 模块落地时再加）；TOS / REST 上传旁路。
- 官方目录零改动（`pnpm-workspace.yaml` 的 `yootun/plugins/*` 已覆盖新插件，inline-changes 登记簿不动）；docker-helm 旧插件 `plugins/dsh-yootun-*` 不动。

### 1.4 设计决策与自创准入（[plugin-ui-ux-standard.md](../../plugin-ui-ux-standard.md) §8.2）

| # | 决策 | 选择 | 否决的备选 |
|---|---|---|---|
| D1 | 文件通道 | MCP 工具参数 base64（解码后 ≤16MB、≤10k 行，超限 `PAYLOAD_TOO_LARGE`） | TOS 预签名（敏感数据落桶）；REST 直传（新路由 + Host 持 key） |
| D2 | 预览→确认 | 解析结果落 staging 表，`previewToken` 24h 有效；确认写入的即预览所见 | 前端暂存重传（确认时重解析会漂移） |
| D3 | 到期状态 | 读时派生（Asia/Shanghai 当天） | 每日 beat 物化（多一个会失败的任务，导出与页面可能不一致） |
| D4 | FIFO 有效性 | `usageDate ≤ expiryDate` 即可用；不约束 `usageDate ≥ overtimeDate`（多周汇总单的加班日只是范围代表日，登记日早于它属正常） | 按登记当天判（补登历史调休被误拦）；要求登记日不早于加班日（汇总单会被误拦） |
| D5 | 冲销冲突 | 额度 `voided`，`hours_voided = hours_granted − hours_used`；usage 保留、allocation 标 `orphaned`；撤销该 usage 时跳过 orphaned 分配，不向已作废额度回加 | 删除 usage（破坏可追溯）；把已用小时回加到已作废额度（剩余出现无意义值） |
| D6 | 规则 | TOML 版本化规则表，写入时固化 `ruleCode` 与 `expiry_date` 到每笔；同单内容更正（覆盖）时随加班日重新固化（§2.7） | 读时重算（规则配置调整会追溯改历史到期日） |
| D7 | 员工 | 按 `account` 自动 upsert；花名 / 部门变更写审计 | 人工维护花名册（决策 2 否决） |
| D8 | CSV 解码 | BOM → utf-8 → gb18030；分隔符在 `,` `\t` `;` 内嗅探 | 仅 utf-8（Windows 导出 GBK 会失败） |
| D9 | 操作者 | `actor_id = current_actor_id()`，表不带 tenant | supply_chain 的多租户约定（该域是跨团队共享库，场景不同） |
| D10 | 并发写 | `select(…).with_for_update()`（PostgreSQL 取行锁，sqlite 忽略）+ `version` 条件更新双保险，写法同 `services/supply_chain/` | 仅行锁（sqlite 测试无法覆盖行锁语义） |

自创组件（插件场景层）：

| 组件 | 任务问题 | 官方盘点 | 归属 / 上移触发 | 状态与主题 |
|---|---|---|---|---|
| `Dropzone` | 一次一个 CSV 的拖放选择 + 提交周期 / 加班日期范围元信息 | 官方有 file input 原子，无「拖放区 + 元信息」复合形态 | 插件局部；第二个需要文件上传的工作台出现时上移 kit 为 `FileDrop` | hover / dragover / disabled（>16MB）/ loading / error；dashed `border-l2` → `business-primary`，零字面色 |
| `AllocationPlan` | 登记前展示服务端 `dryRun` 返回的逐笔扣减计划 | `OperationReceipts` 是操作后回执且已暂缓 | 插件局部；离职折算预览等第二个消费者出现时上移 kit 为 `PlanList` | ready / disabled；行样式对照 receipts（32px、`border-l2`、R12） |
| 三步导入编排 | 上传 → 预览 → 确认的强顺序流程 | 官方无 Stepper | `ImportPage` 内 reducer，不抽象 | 步骤互斥；取消回到上传 |

模块层导航：v1 单模块，header 下只渲染页签行；第二个 HR 模块落地时在 header 与页签之间加一行 `SegmentedTabs sm` 模块切换，层级仍 ≤3。

### 1.5 UI 原型（低保真）

渲染口径：面板宽 880px、2× DPR（图中像素为 CSS 像素的 2 倍；弹窗图 760px 宽即 380 CSS px）、DSH 浅色 token 实值（`--dsw-alias-*` 取自 `packages/client/ui-theme/src/styles/design-platform.css`）；数据取自 §1.2 脱敏样本；深色主题以实现后的真机截图为准。

原型要点：台账页五张 KPI 对应 `summary_list.kpi`；页级筛选只有搜索与排序，状态 / 到期区间 chip 位于「逐笔明细」卡内且只作用于该表；台账页三张卡依次为余额概览 / 逐笔明细 / 使用记录，撤销入口在使用记录行内；页面主操作只有 header 的「登记使用」；逐笔明细的「规则」列显示 `ruleCode` 对应的规则短名（`rule.*.short`，如「规则 A」）；作废但有使用的额度以「已作废 · 有使用」标出（样本无此类记录，图中不出现）。

![加班导入页](assets/hr-comptime-ledger/import.png)

![调休台账页](assets/hr-comptime-ledger/ledger.png)

![登记调休使用弹窗](assets/hr-comptime-ledger/ledger-register-dialog.png)

| 区域 | 组件归属 | 规格 |
|---|---|---|
| 页面壳 | kit `PluginPageShell` | 容器查询 `yootun-kit-page`；content `gap 20px` |
| 头部 | kit `PluginHeader` + 官方 `StateDot` | 标题 16/500；副标题 12 tertiary；主操作每页唯一（导入页在步骤③、台账页在 header） |
| 页签 | 官方 `SegmentedTabs` md | `fit-content`；选中 layer-3 + 0.5px 内描边 |
| 规则说明 / 导入前提醒 | 页面局部 quiet 行 / `bg-module-platform` 块 | 12px secondary |
| 错误呈现 | 页面局部 | 词典文案为主（`error.*`）；服务端说明文字（`HostActionError.detail`）为辅，secondary 色、可换行，有则单独一行显示 |
| 卡片 | kit `DataCard` | R20、`bg-layer-2`、16px padding、标题 13/500 + 描述 12 tertiary |
| 指标 | kit `KpiCard`（导入 6 / 台账 5） | 台账五项 = 可用余额合计 / 30 天内到期 / 已过期未用 / 本月新增额度 / 累计已登记使用，全部取自 `summary_list.kpi`；22/500 tabular-nums；即将到期值用 `warn-label` 色，footnote 同时说明 |
| 筛选 | kit `FilterBar` + `SegmentedTabs sm` | 页级 FilterBar 只有搜索与排序（搜索匹配花名 / 账号，同时作用于 KPI、余额概览、逐笔明细、使用记录与导出）；状态与到期区间 chip 放在「逐笔明细」卡内，只筛该表与其导出；搜索 220px；chip 28px 带计数；「清除全部」 |
| 表格 | 页面局部（官方无 Table 原子） | 表头 32 / 12-500；行 36 / 13；首列左、数字右 tabular；横滚只在表内；员工列「花名 + mono 账号」；逐笔明细含「规则」列（outline Tag 显示规则 A / B，title 为规则全文）与「状态」列，固定按失效日升序、不提供列排序（表头 `aria-sort="none"`）；使用记录行内露出「撤销」一个高频按钮；使用记录表、导入记录表与操作记录弹窗均不显示操作人列（`actorId` 仍随出参与导出返回，仅界面隐藏；2026-12-05 第二十批补使用记录表、第二十一批补另两处；原型图未重渲染，其使用记录表仍画出登记人列，以本行为准）；逐笔明细表列宽模型——除事由列外的十一列为各自内容宽且内容不换行（员工花名、日期、类型、规则与状态标签），事由列占据剩余宽度、超长时列内省略号截断（`title` 全文），单元格左右内边距 8px（2026-12-05 第二十一批补）；`<td>` 一律保持 table-cell——块级 / flex 显示的类不直接落在 td 上（`td.accountMono` 声明 `display: table-cell`，弹窗对象列的 flex 容器放在 td 内层；2026-12-05 第十九批补——块级类直接落在 td 上时该格被包进匿名单元格，相邻的同类 td 并入同一格、行内格数少于表头、后续列串位） |
| 状态标签 | 官方 `Tag` | 已驳回 `danger`；即将到期 `warning`；有效 `success`；已过期 / 已作废 / 已撤销 `outline`；作废且有使用的额度为「已作废 · 有使用」；已用完 `neutral` |
| 按钮 | 官方 `Button` | `primary` md/sm 唯一主操作；其余 `ghost` / `outline` sm |
| 弹窗 | 官方 `Modal` 380px + 场景层 `AllocationPlan` | 登记弹窗：字段 `Input` 36px，确认在 precision / insufficient 时 disabled；撤销弹窗：原因必填（1–512 字），确认按钮「确认撤销」 |
| 操作记录 | 官方 `Modal`（宽度 `min(720px, 100%)`、`max-height: 100%`，内容区 `overflow-y: auto`；2026-12-05 第十八批补——首版沿用 380px 默认宽度且未限高，5 列被挤压、「操作」列竖排，20 行把弹窗撑出视口、标题与关闭按钮被裁）+ 页面局部表格 | 页面底部「操作记录」入口；列：时间 / 操作（均不换行）/ 对象（实体类型不换行 + 标识 mono，列内省略号截断、`title` 为完整标识；对象列占据剩余宽度、其余三列为各自内容宽，标识的完整宽度不参与对象列的列宽下限——2026-12-05 第十九批补；操作人列于第二十一批隐藏）；行展开显示变更前 / 变更后（审计 JSON 键值原样，mono、次级色）；分页 20 条 |
| 分页 / 状态 | kit `Pager` / `DataState` | 骨架形状匹配（KPI `value`、表格 `rows`） |
| 助手 Dock / 回执 / 撤销 | — | 不落地（规范 §六 2026-11-26 暂缓）；导入成功用页面级一次性通知 |

## 2. 契约增量

### 2.1 命名与面

按 tools.dofe.ai `docs/1116/yootun-mcp.md` 的命名规范：Workbench 面 `workbench_hr_<feature>_<capability>`，本单 feature 固定为 `comptime`；员工目录为域共享能力，命名 `workbench_hr_employee_list`。无独立源 route：工具直接调用 `services/hr/comp_time/` 服务层，不新建 public MCP route，不进入 schema parity 的源能力映射。MCP 边界字段 camelCase、枚举值 snake_case（同既有 `ai_draft` / `hot_count` 口径），Python 内 snake_case。

### 2.2 工具清单

| 面 | 工具名 | 读/写 | confirm | 幂等键模板 | 进普通会话 |
|---|---|---|---|---|---|
| Workbench | `workbench_hr_comptime_import_preview` | 写（staging） | 否 | — | 否 |
| Workbench | `workbench_hr_comptime_import_commit` | 写 | 是 | `hr:comptime:import:{previewToken}` | 否 |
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

幂等键的 attempt 标识由浏览器持有、Host 校验模板后透传、服务端再校验（写法同抖音域 `require_*_idempotency_key`）：前缀必须匹配，键内嵌的目标标识（`previewToken` / `employeeId` / `usageId`）必须与入参一致，否则 `INVALID_IDEMPOTENCY_KEY`；`import_commit` 的键由 `previewToken` 派生并由 Host 生成（浏览器只传 `previewToken`），每次预览对应一个键，同一文件重新预览后可再次提交；`usage_register` / `usage_revoke` 的 `{attemptUuid}` 由浏览器在每次用户提交时新生成并随请求传入，网络重试复用同一个，提交成功或用户放弃后丢弃——attempt 的边界只有浏览器知道，Host 逐请求生成的键无法让重试命中同一收据，响应丢失后的重试会重复登记。Host 对浏览器传入的键按模板校验（前缀、UUID 形态、目标标识与入参一致），不符 → `HR_ROUTE_INVALID_REQUEST`；`dryRun=true` 的请求不带也不接受 `idempotencyKey`。各工具入参 / 出参 / 错误码见 §2.3–§2.5。

### 2.3 入参模型（`mcp/domains/yootun/workbench/schemas.py`）

```python
HrDate = Annotated[str, Field(pattern=r"^\d{4}-\d{2}-\d{2}$")]
HrIdempotencyKey = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]
HrPage = Annotated[int, Field(ge=1, le=10000)]
HrPageSize = Annotated[int, Field(ge=1, le=200)]

class HrImportPreviewInput(BaseModel):
    fileBase64: str              # 解码后 ≤ import.max_file_bytes（16MB）
    fileName: str                # 1..255，小写扩展名须为 .xlsx 或 .csv（解析规则见 §2.6）
    periodLabel: str | None      # 提交周期，1..64 字，如 "2026-11-01 ~ 2026-11-30"；缺省从 fileName 解析 (\d{4}\.\d{2}\.\d{2})-(\d{4}\.\d{2}\.\d{2})，解析不出为 null

class HrImportCommitInput(BaseModel):
    previewToken: str            # uuid4 文本
    idempotencyKey: HrIdempotencyKey   # 必须等于 hr:comptime:import:{previewToken}
    confirm: Literal[True]

class HrImportBatchesListInput(BaseModel):
    page: HrPage = 1
    pageSize: HrPageSize = 20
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
    idempotencyKey: HrIdempotencyKey | None = None   # dryRun=false 时必填：hr:comptime:usage:{employeeId}:{attemptUuid}
    confirm: Literal[True] | None = None   # dryRun=false 时必须为 True
class HrUsageRevokeInput(BaseModel):
    usageId: str
    reason: str = Field(min_length=1, max_length=512)
    idempotencyKey: HrIdempotencyKey   # hr:comptime:revoke:{usageId}:{attemptUuid}
    confirm: Literal[True]
class HrUsageListInput(BaseModel):
    employeeId: str | None = None
    search: str | None = None
    dateFrom: HrDate | None = None
    dateTo: HrDate | None = None
    page: HrPage = 1
    pageSize: HrPageSize = 50
class HrExportInput(BaseModel):
    kind: Literal["summary", "ledger"]
    # kind=summary 可带 search / asOf；kind=ledger 可带 employeeId / search / status / expiryFrom / expiryTo / asOf
    # 字段与对应列表工具的同名字段同约束，不含分页与排序
class HrAuditListInput(BaseModel):
    employeeId: str | None = None
    entityType: Literal["employee", "credit", "usage", "batch", "export"] | None = None
    page: HrPage = 1
    pageSize: HrPageSize = 50
```

约束：所有模型 `extra="forbid"`；日期经 `date.fromisoformat` 二次校验；`hours` 以 `Decimal(str(value))` 参与运算并 `quantize(Decimal("0.1"))`；`dryRun=true` 时不要求 `confirm` 与 `idempotencyKey`，handler 走只读路径（不调 `_require_confirmation` 与 `execute_idempotent_mutation`）。工具形参层的 `idempotencyKey` 同样使用全域别名 `IdempotencyKey` / `OptionalIdempotencyKey`（去首尾空白、1–128 字符）：纯空白与超长键在入参校验阶段即以 `VALIDATION_ERROR` 拒绝、不落审计行；带首尾空白的合法键去空白后再做模板校验。

### 2.4 出参投影（camelCase；小时一位小数；日期 `YYYY-MM-DD`，日期时间 `YYYY-MM-DD HH:mm:ss` Asia/Shanghai；可为空的字段显式返回 `null`，不省略键）

| 工具 | 出参键 |
|---|---|
| `import_preview` | `previewToken`、`format{encoding, delimiter, headerRow}`（xlsx：`encoding="xlsx"`、`delimiter=""`、`headerRow` 为工作表行号；CSV：编码名、分隔符、记录序号）、`periodLabel`、`overtimeDateRange{from, to}`（无候选时 null）、`counts{total, new, updated, reversed, skipped, duplicate, anomaly, rounded}`、`newHoursTotal`、`updatedHoursDelta`、`employees{toCreate, toRename}`、`ruleHits{TRANSITION_2026, ROLLING_3M}`、`expiryRules{transitionCutoff, transitionFixedDate, rollingMonths, expiringWindowDays}`、`skippedRows[]`、`anomalyRows[]`、`roundedRows[]`（三项各 ≤200 条）、`skippedTruncated` / `anomalyTruncated` / `roundedTruncated`（对应列表超 200 条被截断时为 true）、`warnings[]` |
| `skippedRows[]` 项 | `rowNo`（逻辑记录号，定义见 §2.6 引言）、`approvalNo`、`applicantAccount`、`applicantName`、`overtimeDate`、`hoursRaw`、`statusRaw`、`opinion`（审批流程中最后一个 `已驳回` 段的分隔符后原文，规则见 §2.6 步骤 8；无则 null） |
| `anomalyRows[]` 项 | `rowNo`、`reasonCode`、`approvalNo`、`applicantAccount`、`hoursRaw`、`statusRaw`、`detail`（英文短句） |
| `roundedRows[]` 项 | `rowNo`、`approvalNo`、`applicantAccount`、`applicantName`、`overtimeDate`、`hoursOriginal`（取整前原时长，一位小数）、`hours`（取整后导入时长，§2.6 步骤 6 的取整值）、`classification`（`new` / `updated`）；仅时长 ≥ 0.5 小时且非 0.5 整数倍的 `new` / `updated` 行（`duplicate` 取整行不列入），按 `rowNo` 升序（2026-12-07 第二十三批新增；旧版出参无 `counts.rounded` / `roundedRows[]` / `roundedTruncated`，前端按缺失收敛为 0 / 空列表 / false，页面表现不变） |
| `import_commit` | `batchId`、`committed{creditsCreated, creditsUpdated, creditsVoided, employeesCreated, employeesRenamed}`、`conflicts[]`（`creditId`、`approvalNo`、`employeeId`、`hoursUsed`）、`idempotentReplay` |
| `import_batches_list` | `items[]{batchId, fileName, periodLabel, overtimeDateRange, counts, actorId, committedAt}`（仅列已确认导入的批次，按 `committedAt` 降序；仅预览未确认的批次不出现在列表，`total` 同口径，但仍可经 `import_batch_get` 读取）、`total`、`page`、`pageSize` |
| `import_batch_get` | 批次字段 + `rows[]{rowNo, approvalNo, applicantAccount, applicantName, classification, reasonCode, overtimeDate, hoursRaw, statusRaw}` |
| `employee_list` | `items[]{employeeId, account, displayName, realName, department, availableHours}`（`realName` 审批单无括号时为 null；按 `displayName` 升序） |
| `summary_list` | `items[]{employee{employeeId, account, displayName, realName, department}, availableHours, expiring30dHours, expiredUnusedHours, nearestExpiry, nearestDays}`、`kpi{availableHours, expiring30dHours, expiredUnusedHours, monthNewHours, monthNewCredits, registeredHours, registeredCount, revokedCount}`（口径见 §2.9，`search` 非空时各项只统计匹配员工）、`asOf`、`expiryRules{transitionCutoff, transitionFixedDate, rollingMonths, expiringWindowDays}` |
| `ledger_list` | `items[]{creditId, employee{employeeId, account, displayName}, approvalNo, applicantNameSnapshot, reason, overtimeType, overtimeDate, hoursGranted, hoursUsed, hoursVoided, hoursRemaining, expiryDate, daysRemaining, status, ruleCode, conflict}`、`total`、`page`、`pageSize`、`asOf` |
| `usage_register` | `usageId`、`dryRun`、`allocations[]{creditId, approvalNo, overtimeDate, expiryDate, hours, remainingAfter}`、`balanceAfter`、`idempotentReplay` |
| `usage_revoke` | `usageId`、`restored[]{creditId, approvalNo, hours, remainingAfter, skipped, reason}`（`skipped=true` 表示该分配的额度已作废、未回加：`hours=0`、`reason="credit_voided"`；正常回加时 `skipped=false`、`reason=null`）、`balanceAfter`、`idempotentReplay` |
| `usage_list` | `items[]{usageId, employee{employeeId, account, displayName}, usageDate, hours, note, status, revokedAt, actorId, createdAt（`YYYY-MM-DD HH:mm:ss` Asia/Shanghai）, allocations[]{creditId, approvalNo, hours, orphaned}}`（按 `created_at` 降序）、`total`、`page`、`pageSize` |
| `export` | `fileName`、`mimeType`（`application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`）、`blobBase64`、`rowCount`、`filters`（回显） |
| `audit_list` | `items[]{entityType, entityId, action, actorId, before, after, createdAt, batchId}`、`total` |

`expiryRules` 取自配置 `[expiry]`（§2.8）：日期为 `YYYY-MM-DD`，`rollingMonths` / `expiringWindowDays` 为整数；前端据此填充规则全文（§3.4 `rule.*.full`）与到期窗口文案，不在前端硬编码配置值。

不返回：`content_hash`（内部比对用）、任何 `details` 字典；`applicant_name_snapshot` 只在 `ledger_list` 与台账导出出现。键名避开 `safe_mcp_projection` 的敏感键（`error` / `errorMessage` / `token` 等）。

### 2.5 错误码

信封统一为 `{"error": {"code", "message", "retryable", "requestId"}}`，由 `with_db` 收敛；`BusinessError.details` 不进信封。抛出方式分两条路径，实现时不得混用：

- 路径 A，直抛 `BusinessError(message, error_code=…)`：读路径、入参预检（在进入 `execute_idempotent_mutation` 之前）与 `dryRun=true`。`message` 可携带结构化数据（缺失列名、行号、实际大小），不含敏感信息；面向用户，以中文书写，经 Host 受控透传到页面（§3.4 的 `safeMessage`）。
- 路径 B，幂等 `execute` 内的零副作用拒绝：`raise ValueError("<CODE>")`，并同时满足两个条件——该码登记在 `mcp/domains/common.py::_VALUE_ERROR_ENVELOPE`（未登记的 `ValueError` 会被降级为 `VALIDATION_ERROR`），且登记在该工具调用的 `retriable_rejections`（未登记的异常会把收据置为 `indeterminate`，同键重试得到 `IDEMPOTENCY_OUTCOME_UNKNOWN`）。`message` 取哨兵表的静态安全文案，不携带动态数值；前端需要的数值取自 `dryRun` 响应或列表数据。

除标注外 `retryable=false`。

| 错误码 | 路径 | 触发 | message 要点 |
|---|---|---|---|
| `IMPORT_FILE_UNSUPPORTED` | A | 扩展名非 `.csv`；或字节流按 `utf-8` / `gb18030` 均无法解码 | 提示「请在企业微信审批导出时选择 CSV」；后一种附「文件内容不是 CSV 文本」 |
| `PAYLOAD_TOO_LARGE` | A | 解码后 >16MB 或数据行数 >10,000（沿用既有通用稳定码，不另造 `IMPORT_*` 同义码） | 给出实际大小 / 行数 |
| `IMPORT_EMPTY` | A | 无表头或无数据行 | — |
| `IMPORT_HEADER_MISSING` | A | 必需列缺失 | 逐列列出缺失的列名 |
| `IMPORT_PARSE_FAILED` | A | 数据行字段数与表头不符 | 给出 `rowNo`（逻辑记录号）与两侧字段数 |
| `PREVIEW_NOT_FOUND` | B | token 不存在，或对应批次已不是 `preview` 状态 | — |
| `PREVIEW_EXPIRED` | B | token 已过 `expires_at` | 提示重新上传 |
| `EMPLOYEE_NOT_FOUND` | A | `employeeId` 不存在（`usage_register` 在进入幂等前预检；员工行不删除，无竞态） | — |
| `BATCH_NOT_FOUND` | A | `import_batch_get` 的 `batchId` 不存在 | 提示刷新导入记录 |
| `HOURS_PRECISION_INVALID` | A | `hours` 非 0.5 整数倍（进入幂等前预检） | — |
| `INSUFFICIENT_BALANCE` | A（`dryRun`）/ B（提交） | `usageDate` 当日可用不足 | `dryRun` 的 message 给出可用与请求时长；提交路径为静态文案并提示刷新后重试 |
| `USAGE_NOT_FOUND` / `USAGE_ALREADY_REVOKED` | B | 撤销目标不存在 / 已撤销 | — |
| `CONCURRENT_MODIFICATION` | B | 额度 `version` 条件更新失败，事务已回滚 | retryable=true |
| `EXPORT_TOO_LARGE` | A | 行数 >5,000 或序列化后超 `mcp_max_response_bytes` | 提示缩小筛选 |
| `INVALID_IDEMPOTENCY_KEY` | A | 幂等键前缀不符，或键内目标标识与入参不一致（既有哨兵） | 给出期望模板 |
| `IDEMPOTENCY_CONFLICT` / `IDEMPOTENCY_IN_PROGRESS` / `IDEMPOTENCY_OUTCOME_UNKNOWN` | 核心 | `execute_idempotent_mutation` 既有语义，不新增 | `IN_PROGRESS` 为 retryable=true |
| `CONFIRMATION_REQUIRED` | 核心 | 写工具 `confirm` 非 true（`_require_confirmation` 既有哨兵） | — |
| `VALIDATION_ERROR` | 核心 | 入参模型校验失败由核心收敛（未登记的 `ValueError` 同码）；服务层对越界时长的兜底同码，正常链路被入参模型的 `le=1000` 先拦 | — |

行级 `reasonCode`（`APPROVAL_NO_EMPTY` / `ACCOUNT_EMPTY` / `HOURS_UNPARSABLE` / `HOURS_PRECISION` / `DATETIME_UNPARSABLE` / `STATUS_UNKNOWN` / `APPROVAL_NO_CONFLICT` / `HOURS_REDUCED_BELOW_USED` / `APPROVAL_NO_REVIVED`）是预览结果里 `anomalyRows[]` 的分类值，不是错误码：出现时文件级不报错，对应行不进入额度写入，由 `anomalyRows[]` 逐行返回。`HOURS_PRECISION` 自 2026-12-07 起仅表示加班时长不足 0.5 小时；时长 ≥ 0.5 小时且非 0.5 整数倍的行不进异常，向下取整到 0.5 刻度后正常导入并以 `roundedRows[]` 标注（§2.4、§2.6 步骤 6）。

### 2.6 导入文件解析规则（xlsx / CSV；`services/hr/comp_time/parser.py`）

`rowNo` 是逻辑记录号，表头行为 `headerRow`，其后每条记录递增；全空行占号但不进入数据行。xlsx 取工作表行号（自 1 起），CSV 取 `csv.reader` 产出的记录序号（引号内含换行的单元格算一条记录）——两者都与在 Excel 中打开同一文件时看到的行号一致。所有行级输出（`skippedRows` / `anomalyRows` / `rows`）与错误 message 里的行号都用它。

1. 解码与分派：`base64.b64decode(validate=True)`；扩展名（大小写不敏感）`.xlsx` 走步骤 2a，`.csv` 走步骤 2b，其余（含 `.xls`）→ `IMPORT_FILE_UNSUPPORTED`；字节数 > `import.max_file_bytes` → `PAYLOAD_TOO_LARGE`。
2a. xlsx 读取：`openpyxl` 自内存以只读模式打开工作簿，取第一张工作表；打不开（非 xlsx 字节、文本或旧 `.xls` 改名等）→ `IMPORT_FILE_UNSUPPORTED`。每行转成字符串列表后进入步骤 4：字符串单元格原样，空单元格 → 空字符串，`datetime` → `YYYY-MM-DD HH:MM:SS`（秒为 0 时省略秒）、`date` → `YYYY-MM-DD`，整数值的数值单元格去掉小数部分（`16.0` → `16`）、其余数值原样（`7.5`），其它类型 `str()`；企微导出全部为字符串单元格，以上规则仅为兜底。工作表各行等长，尾部空行占号但不进入数据行。
2b. CSV 文本解码：UTF-8 BOM → `utf-8-sig`；否则 `utf-8` 严格；失败回退 `gb18030`。均失败，或解码后文本含 `\x00` 及除 `\t` `\r` `\n` 外的 C0 控制字符（二进制文件伪装扩展名的特征，`gb18030` 对这类字节常能解码成乱码）→ `IMPORT_FILE_UNSUPPORTED`。
3. 分隔符（仅 CSV）：对前 4KB 用 `csv.Sniffer().sniff(sample, delimiters=",\t;")`，失败取 `,`；`csv.reader` 默认引号处理。
4. 表头定位（xlsx 与 CSV 共用）：前 5 条记录内，首个「每个单元格 NFKC + 去空白 + `帐`→`账` 后的集合覆盖全部必需列名（精确相等）」的记录为表头（`headerRow` = 其 `rowNo`）。必需列（10）：审批编号、申请人、申请人账号、申请人部门、加班事由、加班类型、开始时间、结束时间、加班时长、当前审批状态。可选列（有则读取）：加班明细（步骤 7）、审批流程（步骤 8）、提交时间、完成时间、备注；审批详情列忽略不存。找不到表头 → `IMPORT_HEADER_MISSING`，message 以首个非空记录的单元格集合比对并列出缺失列名；全部记录为空 → `IMPORT_EMPTY`。
5. 数据行：跳过全空记录；字段数 ≠ 表头字段数 → `IMPORT_PARSE_FAILED`，message 给出 `rowNo` 与两侧字段数，整文件拒绝（企微导出不应出现，出现即文件损坏）。
6. 单元格：全部 `strip`；审批编号去空白后为空 → `APPROVAL_NO_EMPTY`；账号为空 → `ACCOUNT_EMPTY`；时长匹配 `^(\d+(?:\.\d+)?)\s*(小时|h|H)?$`，不匹配或数值超出 `Numeric(6,1)` 范围（> 9999.9）→ `HOURS_UNPARSABLE`，匹配值 < 0.5 → `HOURS_PRECISION`；匹配值 ≥ 0.5 且非 0.5 整数倍 → 向下取整到 0.5 刻度（`hours = floor(value × 2) / 2`，一位小数，如 0.6 → 0.5、1.6 → 1.5、1.9 → 1.5），取整后的数值作为该行时长参与后续分类与写入，原值随预览出参 `roundedRows[].hoursOriginal` 返回（2026-12-07 第二十三批更正，原「匹配值非 0.5 整数倍或 ≤ 0 → HOURS_PRECISION、不四舍五入」）；开始 / 结束时间匹配 `^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$`，不匹配或不是合法日期时间 → `DATETIME_UNPARSABLE`；`start_at` / `end_at` 按 Asia/Shanghai 解释，`overtime_date = start_at.date()`；状态精确匹配 `已通过 / 已驳回 / 审批中 / 已撤销`，其余 → `STATUS_UNKNOWN`；`加班类型` 去空白后原样保存，不枚举约束。
7. 软校验：`加班明细` 按 `(\d{4})/(\d{1,2})/(\d{1,2})\s+(\d+(?:\.\d+)?)小时` 求和，≠ 时长 → `warnings` 追加 `{rowNo, detailSum, hours}`，不阻断。
8. 驳回意见：只对非通过行计算。`审批流程` 每个审批节点一行，形如 `<状态词>|<文本> <状态词> <月/日> <时刻>`——2026-12-04 以需求方提供的真实导出核对：日期不带年份（如 `11/21`），驳回节点行为 `已驳回|<审批人显示名><意见> 已驳回 <月/日> <时刻>`，审批人与意见之间无分隔。按行切分，取最后一个匹配 `^已驳回[|｜](.*)$` 的审批节点行；其捕获组内以行尾固定三段「`已驳回` 日期 时刻」（正则 `已驳回\s+(?:\d{4}[/-])?\d{1,2}[/-]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?$`，年份可选）为界，`opinion` = 界前原文（去首尾空白、保留内部空白与审批人显示名，不做姓名剥离）；界后剥除为空 → null；捕获组内无固定三段时取分隔符后全部（不截断）。单元格无换行时回退为按空白切分、取最后一个匹配 `^已驳回[|｜](.+)$` 的段——该回退只适用于无行尾日期时刻的单行形态（意见含空格时会被截断），真实导出不走此分支。
9. `content_hash = sha256("|".join([approval_no, account, start_at.isoformat(), end_at.isoformat(), hours, status_raw, reason, overtime_type]))`。

### 2.7 预览分类与确认写入（`import_service.py`）

预览（`preview`，单事务）：

1. 执行 §2.6，得到归一化行列表；任何文件级错误在落 staging 前抛出，不产生批次。
2. 同文件编号分组：同编号多行且 `content_hash` 全等 → 首行进入后续判定、其余 `duplicate`（`reason_code="same_in_file"`）；不全等 → 全部 `anomaly`（`APPROVAL_NO_CONFLICT`）。
3. 行内异常优先：任一 `*_EMPTY / *_UNPARSABLE / HOURS_PRECISION / STATUS_UNKNOWN` → `anomaly`，不再进入状态判定（`HOURS_PRECISION` 自 2026-12-07 起仅表示时长 < 0.5 小时；≥ 0.5 小时的非整数倍时长已在 §2.6 步骤 6 取整，进入分类的行携带取整后数值）。
4. 状态：`已通过` 为候选；`已驳回 / 审批中 / 已撤销` 为非通过。
5. 按 `approval_no` 批量查既有 credit（一条 `IN` 查询）。非通过行：存在 `status='active'` 的 credit → `reversed`；credit 已 `voided` → `skipped`（`reason_code="already_voided"`）；无 credit → `skipped`（`reason_code` 按状态映射：`status_rejected` / `status_pending` / `status_cancelled`）。
6. 候选行：无 credit → `new`；有、`active` 且 `content_hash` 相同 → `duplicate`（`reason_code="unchanged"`）；有、`active` 且不同 → `updated`，若新 `hours_granted < hours_used` → `anomaly`（`HOURS_REDUCED_BELOW_USED`），原 credit 不动；有且已 `voided` → `anomaly`（`APPROVAL_NO_REVIVED`，已冲销的审批单不应重新通过，需人工核对）。
7. 员工：`new / updated / duplicate` 行（`content_hash` 不含申请人与部门，只改花名 / 部门的重导行必为 `duplicate`，故纳入）的账号集合去重后一条 `IN` 查询 `hr_employee`：不存在计入 `toCreate`；存在且 `display_name / real_name / department / department_path` 任一不同计入 `toRename`；同账号多行取 `row_no` 最小行的展示字段（同一导出内申请人字段一致，取最小行只为确定性）。预览阶段不写员工表。
8. 统计：`counts.rounded` 为取整行数（§2.6 步骤 6 取整、`hoursOriginal ≠ hours` 的 `new` / `updated` 行；`duplicate` / `skipped` / `anomaly` / `reversed` 行不计），`roundedRows[]` 按 `rowNo` 升序、超 `preview_list_cap` 截断并置 `roundedTruncated`（2026-12-07 第二十三批新增）；`newHoursTotal = Σ new.hours`；`updatedHoursDelta = Σ (updated.hours − 旧 granted)`（两值均按取整后时长）；`ruleHits` 按 `new / updated` 的加班日期套 §2.8 计数；`overtimeDateRange` 取候选行（`new / updated / duplicate`）最小 / 最大加班日，无候选行为 null。
9. 落库：`hr_comp_time_import_batch(file_name, file_sha256=sha256(解码后的文件字节), file_size=解码后的文件字节数, encoding, delimiter, header_row, period_label, overtime_date_min, overtime_date_max, status='preview', preview_token=uuid4, expires_at=now()+staging_ttl_hours, counts, rule_hits, actor_id=current_actor_id())` + 全部行写 `hr_comp_time_import_row(batch_id, row_no, classification, reason_code, employee_id=null)`；提交由调用方（handler 的 `with_db` 事务）完成，服务层只写不提交；返回 §2.4。过期 preview 行保留不清理（每月一批，量可忽略）。

确认写入（`commit`，在 `execute_idempotent_mutation` 的 `execute` 内，单事务；`request=` 入参模型的别名字典（含 `previewToken` / `idempotencyKey` / `confirm`；键由 token 派生，同键必同 token），`retriable_rejections={PREVIEW_NOT_FOUND, PREVIEW_EXPIRED}`）：

1. 锁 batch 行（`with_for_update`）；不存在或 `status != 'preview'` → `PREVIEW_NOT_FOUND`；`expires_at < now()` → `PREVIEW_EXPIRED`。
2. 员工：按 §2.11 对 `new / updated / duplicate` 行的账号 upsert（与预览步骤 7 同一行集；花名原文与部门原文取暂存行的 `applicant_name_raw` / `applicant_department_raw`，同账号多行取 `row_no` 最小行）。
3. 逐行写入：`new` → 插入 credit（`status='active'`，`rule_code` / `expiry_date` 在此按 §2.8 固化）并审计 `credit.created`；`updated` → 更新 credit 的 `hours_granted / reason / overtime_type / overtime_date / expiry_date / rule_code / content_hash / applicant_name_snapshot`（起止时间只存暂存行，credit 不存；`expiry_date` 与 `rule_code` 随加班日按当前规则重算，保证到期日与加班日一致；不动 `hours_used`、`hours_voided`、`created_at`，既有 allocation 不重算）并审计 `credit.updated`；`updated` / `reversed` 涉写的 credit 行先 `with_for_update` 读回，写动作递增 `version`，但不做 `version` 条件拒绝：同编号并发导入为 last-writer-wins，与「随最新审批单更新」一致且审计齐全；`reversed` → credit `status='voided'`、`hours_voided = hours_granted − hours_used`、`void_reason='approval_revoked'`、`voided_at=now()`、`had_usage = hours_used > 0`，其 allocation 标 `orphaned=true`，审计 `credit.voided`；`skipped / duplicate / anomaly` 不写。
4. 回填 `hr_comp_time_import_row.employee_id`（`new / updated / reversed` 行）。
5. batch `status='committed'`、`committed_at=now()`，审计 `batch.committed`（after: `committed` 计数与 `periodLabel`）。
6. 返回 §2.4 的 `import_commit` 出参；`conflicts[]` 即 `reversed` 中 `had_usage=true` 的额度。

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

汇总口径（下表除 `registered*` / `revokedCount` 外全部限定 `status='active'`，并叠加 `search` 命中的员工集合；未传 `search` 时不限）：

| 指标 | 定义 |
|---|---|
| `availableHours` | `Σ remaining WHERE expiry_date >= :as_of` |
| `expiring30dHours` | `Σ remaining WHERE expiry_date >= :as_of AND expiry_date <= :as_of_30` |
| `expiredUnusedHours` | `Σ remaining WHERE expiry_date < :as_of` |
| `nearestExpiry` / `nearestDays` | 员工粒度：`MIN(expiry_date) WHERE remaining > 0 AND expiry_date >= :as_of` 及其与 `as_of` 的天数差；无匹配额度时均为 null |
| `monthNewHours` / `monthNewCredits` | `Σ hours_granted` / `COUNT(*)` `WHERE created_at >= :month_start AND created_at < :next_month_start`（Asia/Shanghai 自然月，`as_of` 所在月；`created_at` 是额度行首次写入时间，覆盖与冲销不改变它） |
| `registeredHours` / `registeredCount` | `Σ hours` / `COUNT(*)` `WHERE usage.status='active'`（累计，不含已撤销） |
| `revokedCount` | `COUNT(*) WHERE usage.status='revoked'`（累计） |

`summary_list` 的 KPI 行取 `kpi` 对象，余额概览每行取同口径的员工粒度值，两处合计一致；两者都只随 `search` 变化，状态 / 到期区间不作用于它们。`daysRemaining = (expiry_date − as_of).days`。`conflict = had_usage AND status='voided'`。搜索同时匹配 `display_name` 与 `account`（PostgreSQL `ilike`，sqlite `lower() like`），匹配任一即命中；`employeeId` 非空时与 `search` 取交集。排序：summary 按 `sortBy / sortOrder`（`balance` 比 `availableHours`，`nearest_expiry` 比 `nearestExpiry`，null 视为最晚，次序键 `account` 升序）；ledger 固定 `expiry_date, overtime_date, credit_id` 升序，不提供列排序；usage 固定 `created_at` 降序，次序键 `usage_id`。

### 2.10 登记与撤销（`usage_service.py`）

登记分两条路径。`dryRun=true`：在 `with_db` 内直接执行下列 1–2 与内存分配，不取锁、不写库；余额不足抛 `BusinessError(INSUFFICIENT_BALANCE)`，message 给出可用与请求时长（路径 A；页面以「可用余额」标签为锚点从 message 取可用时长，措辞由服务层测试锁定）。`dryRun=false`：进入幂等前预检 `employeeId`（`EMPLOYEE_NOT_FOUND`）与精度（`HOURS_PRECISION_INVALID`），再在 `execute_idempotent_mutation` 的 `execute` 内执行（`request=` 入参模型的别名字典，`retriable_rejections={INSUFFICIENT_BALANCE, CONCURRENT_MODIFICATION}`）：

1. `select(HrCompTimeCredit).where(employee_id = :id, status='active', expiry_date >= :usageDate, hours_granted − hours_used − hours_voided > 0).with_for_update()`，按 `expiry_date, overtime_date, credit_id` 升序。不约束 `overtime_date <= :usageDate`（D4）。
2. 可用 = Σ 剩余；`hours > 可用` → `raise ValueError("INSUFFICIENT_BALANCE")`（路径 B，零副作用）。
3. 贪心分配：逐笔 `take = min(剩余, 待扣)`，写 `hr_comp_time_allocation`，并 `UPDATE hr_comp_time_credit SET hours_used = hours_used + :take, version = version + 1 WHERE credit_id = :id AND version = :v`；rowcount ≠ 1 → `raise ValueError("CONCURRENT_MODIFICATION")`（路径 B）。
4. 写 `hr_comp_time_usage(status='active', actor_id=current_actor_id())` 与审计 `usage.registered`（before: 各额度剩余；after: 分配列表）。
5. `execute` 返回后由 `execute_idempotent_mutation` 提交事务并落收据；同键重放返回收据并标 `idempotentReplay=true`。`balanceAfter` = 分配后该员工在 `usageDate` 口径下的可用余额（与 `summary_list` 的 `asOf = usageDate` 口径一致）。

撤销在 `execute` 内执行（`request=` 入参模型的别名字典，`retriable_rejections={USAGE_NOT_FOUND, USAGE_ALREADY_REVOKED, CONCURRENT_MODIFICATION}`）：锁 usage 行；不存在 → `USAGE_NOT_FOUND`；`status != 'active'` → `USAGE_ALREADY_REVOKED`；逐条 allocation 处理——`orphaned=false` 的回滚 `hours_used -= hours`（带 `version` 条件，失败同上），记入 `restored[]`（`skipped=false`）；`orphaned=true` 的跳过，记入 `restored[]` 并标 `skipped=true, reason="credit_voided", hours=0`（D5）；最后 `usage.status='revoked'`、`revoked_at=now()`、`revoke_reason=:reason`，审计 `usage.revoked`（before: `{status}`；after: `{status, restored}`）。不做日期限制（决策 4）；撤销后额度若已过期，余额如实回到过期口径。`balanceAfter` 取 `as_of` 为当天。

### 2.11 员工自动建档（`employees.py`）

`account = NFKC + strip`，精确区分大小写，是唯一键。`display_name`（花名）= 「申请人」原文去首尾空白；`real_name` = 「申请人」含 `（…）` 或 `(…)` 时取第一对括号内的文本，否则 null（页面员工列显示 `displayName` 全文 + 账号，`realName` 供导出真名列）；`department` = `申请人部门` 按 `/` 切分末段，`department_path` = 原文。确认导入事务内：`select(HrEmployee).where(account IN (…)).with_for_update()`，缺失者插入并审计 `employee.created`（after: `{account, displayName, realName, department}`）；任一展示字段（`display_name / real_name / department / department_path`）变化者更新并审计 `employee.profile_updated`（before / after 只含变化字段）；建档与更新均刷新 `last_seen_at`，无变化不动行。额度行写 `applicant_name_snapshot = display_name`（审计用，不作比对键）。预览阶段不写员工表；员工行不删除（决策 3）。

### 2.12 导出（`export.py`）

openpyxl 内存工作簿 → `BytesIO` → base64。余额表列：`账号 / 花名 / 真名 / 部门 / 可用余额(h) / 30 天内到期(h) / 已过期未用(h) / 最近到期日`；台账列：`账号 / 花名 / 审批编号 / 加班日 / 事由 / 类型 / 获得(h) / 已用(h) / 剩余(h) / 失效日 / 剩余天 / 状态 / 适用规则 / 来源批次提交周期 / 申请人(审批单)`。文件名 `调休余额表_{asOf}.xlsx` / `调休台账_{asOf}.xlsx`；筛选与 `summary_list / ledger_list` 同参（余额表只接受 `search` / `asOf`；台账接受 `employeeId / search / status / expiryFrom / expiryTo / asOf`），不加分页与排序；行数 > `export.max_rows` 或 `len(json.dumps(payload)) > settings.mcp_max_response_bytes` → `EXPORT_TOO_LARGE`。导出动作写审计 `export.generated(kind, filters, rowCount)`。

### 2.13 数据表（迁移 `0097_hr_comp_time`，`models/entities.py`；均不带 `tenant_id`）

| 表 | 列（类型 / 约束） | 索引 |
|---|---|---|
| `hr_employee` | `employee_id String(64) PK`（uuid4）、`account String(128) NOT NULL`、`display_name String(128) NOT NULL`、`real_name String(128)`、`department String(128)`、`department_path String(256)`、`first_seen_at timestamptz NOT NULL`、`last_seen_at timestamptz NOT NULL`、`version Integer NOT NULL DEFAULT 0` | `UNIQUE(account)` |
| `hr_comp_time_import_batch` | `batch_id String(64) PK`、`file_name String(255) NOT NULL`、`file_sha256 String(64) NOT NULL`、`file_size Integer NOT NULL`、`encoding String(16) NOT NULL`、`delimiter String(1) NOT NULL`、`header_row Integer NOT NULL`、`period_label String(64)`、`overtime_date_min Date`、`overtime_date_max Date`、`status String(16) NOT NULL CHECK IN ('preview','committed')`（过期由 `expires_at` 判定，不是状态）、`preview_token String(64) NOT NULL`、`counts JSONB NOT NULL`、`rule_hits JSONB NOT NULL`、`actor_id String(128) NOT NULL`、`expires_at timestamptz NOT NULL`、`committed_at timestamptz`、`created_at timestamptz NOT NULL DEFAULT now()` | `UNIQUE(preview_token)`、`(status, expires_at)` |
| `hr_comp_time_import_row` | `row_id BigInt PK`、`batch_id FK→batch NOT NULL ON DELETE CASCADE`、`row_no Integer NOT NULL`、`approval_no String(64)`、`applicant_account String(128)`、`applicant_name_raw String(128)`、`applicant_department_raw String(256)`、`reason String(512)`、`overtime_type String(64)`、`start_at timestamptz`、`end_at timestamptz`、`overtime_date Date`、`hours_raw String(64)`、`hours_parsed Numeric(6,1)`、`status_raw String(32)`、`detail_raw Text`、`content_hash String(64)`、`classification String(16) NOT NULL CHECK IN ('new','updated','reversed','skipped','duplicate','anomaly')`、`reason_code String(64)`、`employee_id FK→employee` | `(batch_id, classification)` |
| `hr_comp_time_credit` | `credit_id String(64) PK`、`employee_id FK→employee NOT NULL`、`approval_no String(64) NOT NULL`、`batch_id FK→batch NOT NULL`、`applicant_name_snapshot String(128) NOT NULL`、`reason String(512)`、`overtime_type String(64)`、`overtime_date Date NOT NULL`、`hours_granted Numeric(6,1) NOT NULL CHECK (> 0)`、`hours_used Numeric(6,1) NOT NULL DEFAULT 0 CHECK (>= 0)`、`hours_voided Numeric(6,1) NOT NULL DEFAULT 0 CHECK (>= 0)`、`expiry_date Date NOT NULL`、`rule_code String(32) NOT NULL`、`status String(16) NOT NULL CHECK IN ('active','voided')`、`void_reason String(64)`、`voided_at timestamptz`、`had_usage Boolean NOT NULL DEFAULT false`、`content_hash String(64) NOT NULL`、`version Integer NOT NULL DEFAULT 0`、`created_at / updated_at timestamptz NOT NULL DEFAULT now()`；表级 `CHECK (hours_used + hours_voided <= hours_granted)` | `UNIQUE(approval_no)`、`(employee_id, expiry_date)` |
| `hr_comp_time_usage` | `usage_id String(64) PK`、`employee_id FK→employee NOT NULL`、`usage_date Date NOT NULL`、`hours Numeric(6,1) NOT NULL CHECK (> 0)`、`note String(512)`、`status String(16) NOT NULL CHECK IN ('active','revoked')`、`revoked_at timestamptz`、`revoke_reason String(512)`、`actor_id String(128) NOT NULL`、`created_at timestamptz NOT NULL DEFAULT now()` | `(employee_id, usage_date)`（原始幂等键不落业务表：去重由 `execute_idempotent_mutation` 的收据表承担，同核心「只存摘要」约定） |
| `hr_comp_time_allocation` | `allocation_id BigInt PK`、`usage_id FK→usage NOT NULL ON DELETE CASCADE`、`credit_id FK→credit NOT NULL`、`hours Numeric(6,1) NOT NULL`、`orphaned Boolean NOT NULL DEFAULT false` | `(credit_id)` |
| `hr_comp_time_audit_log` | `audit_id BigInt PK`、`entity_type String(16) NOT NULL`、`entity_id String(64) NOT NULL`、`action String(64) NOT NULL`、`actor_id String(128) NOT NULL`、`before JSONB`、`after JSONB NOT NULL`、`batch_id String(64)`、`created_at timestamptz NOT NULL DEFAULT now()` | `(entity_type, entity_id, created_at)` |

`JSONB` 沿用 `entities.py` 的 `sqlalchemy.dialects.postgresql.JSONB`（sqlite 测试库由 SQLAlchemy 按通用 JSON 处理）；`Numeric(6,1)` 在 sqlite 下按 NUMERIC 存储，服务层读出后统一 `Decimal(str(value))` 再运算。

审计 `action` 枚举（写入 `hr_comp_time_audit_log.action`，词典键见 §3.4）：

| action | 触发 | entity_type / entity_id | before → after |
|---|---|---|---|
| `batch.committed` | 确认导入 | `batch` / batchId | null → `{committed 各计数, periodLabel}` |
| `credit.created` | `new` 行写入 | `credit` / creditId | null → `{approvalNo, overtimeDate, hoursGranted, expiryDate, ruleCode}` |
| `credit.updated` | `updated` 行覆盖 | `credit` / creditId | 变化字段 → 变化字段 |
| `credit.voided` | `reversed` 行冲销 | `credit` / creditId | `{status, hoursUsed, remaining}` → `{status, hoursVoided, hadUsage}` |
| `employee.created` | 首次见到账号 | `employee` / employeeId | null → `{account, displayName, realName, department}` |
| `employee.profile_updated` | 展示字段变化 | `employee` / employeeId | 变化字段 → 变化字段 |
| `usage.registered` | 登记使用 | `usage` / usageId | 各额度剩余 → 分配列表 |
| `usage.revoked` | 撤销登记 | `usage` / usageId | `{status}` → `{status, restored}` |
| `export.generated` | 导出 | `export` / 文件名 | null → `{kind, filters, rowCount}` |

迁移文件 `alembic/versions/20261204_0097_hr_comp_time.py`（文件名日期取实施当日，序号按 `alembic/versions/` 现有序号递增），`down_revision` 取 `uv run alembic heads` 的当前值（建单时为 `20261202_0096`，0097 空闲；实施时若已被占用则顺延并回填本单），`downgrade` 按逆序 `drop_table`。

### 2.14 MCP 信封与体积约束

- 请求：`mcp_max_request_bytes` 25MB（两层 nginx `client_max_body_size 25m`）；文件解码上限 16MB，base64 后约 21MB，含 JSON 开销不超过 25MB。
- 响应：`mcp_max_response_bytes` 2MB；`import_preview` 的两张列表各 ≤200 条；`ledger_list` 每页 ≤200；`export` 按 §2.12 自检。
- 错误：`BusinessError.details` 不进信封；路径 A 的结构化信息写 `message`，路径 B 的 `ValueError` 哨兵取 `_VALUE_ERROR_ENVELOPE` 的静态文案（§2.5）。
- 审计：`with_db(…, domain="yootun-workbench", tool=<工具名>)`；幂等收据 `operation = "yootun_workbench.hr_comptime_<action>"`。

tools 契约文档对齐：`docs/1116/yootun-mcp.md` §Workbench 工具清单（待同步，随本单实现，2026-12-03）。

## 3. 影响面

### 3.1 三仓影响表

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `src/tools_dofe/services/hr/…`、`models/entities.py`、`alembic/versions/…_0097_…`、`core/config/hr_comp_time.py`、`config/modules/hr_comp_time.toml` | 新建（§1.3、§2.13、§2.8） | 是 | 契约增量 |
| tools.dofe.ai | `mcp/domains/yootun/registry.py` / `policies.py` / `service_taxonomy.json` / `workbench/schemas.py` / `workbench/service.py` / `workbench/server.py`；`mcp/domains/common.py` | 12 个工具与精确计数契约（§3.2）；`_VALUE_ERROR_ENVELOPE` 追加 6 个 HR 哨兵 | 是 | registry 不变式；哨兵表是 `ValueError` 收敛为稳定码的唯一来源 |
| tools.dofe.ai | `mcp/core/gateway_identity.py`；`services/douyin_operation/ownership.py` | 上移 `current_actor_id()`，抖音改转导出 | 是 | 第二个消费者触发抽取，行为不变 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md`、`docs/superpowers/catalogs/yootun-service-catalog-snapshot.json` | 增 HR 域章节；快照再生成 | 是 | 工具清单唯一来源；快照由 registry 生成 |
| tools.dofe.ai | `tests/hr_comp_time/**`、`tests/yootun/test_workbench_hr_*.py`、既有契约测试（§3.3） | 新增与更新 | 是 | 行为覆盖与计数锁定 |
| docker-helm.dofe.ai | `runtime/mcp-gateway/route-registry.yml`（workbench 路由的 `notes`） | `notes` 补记 hr 域一句；`nginx/` 与 `docker-compose.yml` 不改 | 是（仅 notes） | 网关路由按面注册，HR 工具走既有 `/mcp/tools/yootun/v1/workbench`，无新路由 / 队列 / env，`notes` 逐域记录面的组成（wx 域先例），hr 域同批补记；两层 nginx `client_max_body_size 25m` 与 MCP `proxy_read_timeout 3600s` 已核实（2026-12-04）；`config/` 由 tools 仓检出只读挂载进 `tools-api` / `tools-worker`，`tools-api` 启动即执行 `alembic upgrade head`，新 TOML 与迁移 0097 随部署生效 |
| yootun-agent | `yootun/plugins/dsh-hr-workbench/` | 新插件（§3.4） | 是 | 消费面 |
| yootun-agent | `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` | 新域 `hr` 四处 | 是 | 域级放行 |
| yootun-agent | `yootun/packages/dsh-workbench-host-kit/src/route.ts` | `createActionRoute` 增加可选注入 `safeMessage`：把抛出的错误投影为可展示的说明文字，错误响应随之带可选字段 `detail`；未注入时响应与现状一致 | 是 | §5.2 步骤 4 / 7 的结构化说明（缺失列名、可用余额）只存在于服务端 message，而 Host 错误响应默认只带稳定码 |
| yootun-agent | `yootun/packages/dsh-client-ui-kit/src/host-action.ts` | `HostActionError` 增加可选字段 `detail`（响应 `detail` 为非空字符串时才有） | 是 | 页面展示说明文字 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/cordis.patch.yml`、`package.json`（dependencies）、`pnpm-lock.yaml` | 登记 `yootun-hr-workbench`；dependencies 登记 `"@yootun/dsh-hr-workbench": "workspace:*"` | 是 | 进 desktop profile；profile 加载器经 bundle 的 `node_modules` 解析插件，未登记则启动时无法导入 |
| yootun-agent | `yootun/docs/1203/00-overview.md`、`yootun/OVERVIEW.md` | 索引行；`docs/` 目录表补资产规则 | 是 | 建单规则；首批配图 |
| yootun-agent | `yootun/docs/1110/<分册>.md` / inline-changes 登记簿 | 不改 | 否 | 全部为新增文件，workspace glob 已覆盖 |

### 3.2 tools 集成点（逐文件）

| 文件 | 改动 |
|---|---|
| `mcp/domains/yootun/registry.py` | `YOOTUN_MCP_TOOL_CATALOG["yootun-workbench"]` 追加 12 名；`YOOTUN_TOOL_MANIFEST` 条目列表追加：读工具 `_read(name)`，`import_preview` `_write(name, confirm=False, idempotency=False)`，`import_commit` / `usage_register` / `usage_revoke` `_write(name, confirm=True, idempotency=True)`；模块 docstring 的计数同步 |
| `mcp/domains/yootun/policies.py` | `_GROUPS` 追加 HR 组：读工具 `YootunDiscoveryPolicy(operationKind="query", externalCallPolicy="never", costPolicy="none", modelUsage="never", businessPersistence="none", controlPersistence="audit", dataSourcePolicy="database", executionMode="sync", policyReview="reviewed")`；`import_preview` `operationKind="mutate", businessPersistence="write", dataSourcePolicy="caller_input"`；其余写工具 `operationKind="mutate", businessPersistence="write", controlPersistence="receipt", dataSourcePolicy="database"` |
| `mcp/domains/yootun/service_taxonomy.json` | `services` 追加 `{"id":"yootun.hr-comptime","categoryId":"yootun","name":"HR 调休管理","tools":[12 名]}`；`description` 计数同步 |
| `mcp/domains/yootun/workbench/schemas.py` | §2.3 的 12 个 Input 模型 |
| `mcp/domains/yootun/workbench/server.py` | 12 个 handler，写法同 `workbench_xhs_account_remove`：签名 camelCase + `Annotated` 约束、docstring 即工具描述、读走 `with_db(_op, domain=YOOTUN_WORKBENCH_DOMAIN, tool=<name>)`；写 handler 在 `_op` 内先做键校验（`BusinessError(INVALID_IDEMPOTENCY_KEY)`）与入参预检（路径 A），再 `execute_idempotent_mutation(db, operation=_op_name(<name>), request=payload.model_dump(by_alias=True), execute=…, retriable_rejections=frozenset({§2.5 路径 B 的码}))`；`usage_register` 的 `dryRun=true` 不进幂等；`_IMPLEMENTED_TOOLS` 与 `_registered` 字典各追加 12 项（两处集合不等即 `RuntimeError("workbench implemented tool registry drift")`） |
| `mcp/domains/common.py` | `_VALUE_ERROR_ENVELOPE` 追加 6 项：`PREVIEW_NOT_FOUND` / `PREVIEW_EXPIRED` / `INSUFFICIENT_BALANCE` / `CONCURRENT_MODIFICATION`(retryable=True) / `USAGE_NOT_FOUND` / `USAGE_ALREADY_REVOKED`，message 为不含动态数值的英文安全文案 |
| `mcp/domains/yootun/workbench/service.py` | handler → `services/hr/comp_time/*` 的薄投影（camelCase 出参，§2.4） |
| `services/hr/comp_time/audit.py` | 追加 `audit_list` 的只读查询 `list_audit`（`employeeId` 经额度 / 使用记录归属子查询） |
| `mcp/core/gateway_identity.py` | 新增 `current_actor_id()`（原 `douyin_operation/ownership.py` 实现原样迁入） |
| `services/douyin_operation/ownership.py` | 删除本地实现，改为 `from tools_dofe.mcp.core.gateway_identity import current_actor_id  # noqa: F401 - 转导出，既有导入方不变` |
| `docs/superpowers/catalogs/yootun-service-catalog-snapshot.json` | `PYTHONPATH=src .venv/bin/python scripts/export_service_catalog_snapshot.py --scope yootun` 再生成，随后 `--check` |
| `docs/1116/yootun-mcp.md` | 新增「HR 域（`hr`）」小节：面、工具表（本单 §2.2）、字段口径引用本单 |

### 3.3 tools 契约测试更新清单

| 测试 | 现断言 | 改为 |
|---|---|---|
| `tests/yootun/test_contract.py` 第 42–43、50、55 行 | `test_yootun_registry_is_exactly_2_domains_155_tools`：总数 164；`test_workbench_face_has_exactly_114_tools`：121 | 176；133（函数名中的历史数字不改） |
| `tests/yootun/test_contract.py` 第 118 行 | `assert len(names) == 298 + 164 + 5`（注释「legacy 298 + yootun 业务 164 + catalog 5」） | `298 + 176 + 5`，注释同步 |
| `tests/mcp/test_douyin_publish_schedule_tools.py` 第 316–319 行 | 43 / 121 / 164 | 43 / 133 / 176 |
| `tests/mcp/test_service_catalog_snapshot.py` 第 95 行 | `len(exported) == 164` | 176 |
| `tests/mcp/test_yootun_sdk_probe.py` 第 126、143 行 | `== 164` | 176 |
| `tests/yootun/test_provider_isolation.py` 第 74 行 | `toolCount == 164` | 176 |
| `tests/yootun/test_catalog_face.py` 第 79 行 | `payload["total"] == 164` | 176 |
| `tests/yootun/test_catalog_face.py` 第 124 行 | `payload["toolCount"] == 164` | 176 |
| `tests/yootun/test_catalog_face.py` 第 135 行 | `all_search["total"] == 164` | 176 |
| `tests/yootun/test_catalog_face.py` 第 152 行 | `by_domain["total"] == 121`（入参 `domain=yootun-workbench`） | 133 |
| `tests/yootun/test_schema_parity.py` | 逐项比较 Workbench 与源能力 | HR 12 工具无源能力：按该测试既有方式登记为「无源」排除，断言其不在源映射中 |
| `tests/yootun/test_workbench_coverage.py` | `cases` 矩阵 | 追加 12 工具空库用例（读工具稳定成功、写工具 `confirm=false` → `CONFIRMATION_REQUIRED`、审计 domain=`yootun-workbench`） |
| `tests/yootun/test_dev_baseline_parity.py` | legacy 基线 | 不改（本单不触碰 legacy 五域） |

计数口径：164 → 176 是 yootun 两面工具总数（Workbench 121 → 133，Agent 43 不变）；298 是 legacy 五域工具总数，本单不变；1201 单记录的「`tests/mcp` 计数文件 48 过」是测试用例数，随新增断言变化，不是工具计数。

### 3.4 yootun-agent 插件结构与集成点

```text
yootun/plugins/dsh-hr-workbench/
├─ package.json            # name @yootun/dsh-hr-workbench；peer: cordis、dsh-workbench-mcp、dsh-workbench-host-kit；deps: schemastery
│                          # build = tsc -p tsconfig.json && tsdown && node tests/client/verify-bundle-stylesheets.mjs && node ../../scripts/verify-plugin-runtime-bundle.mjs
│                          # test = node --test tests/host.test.ts && node --test tests/workbench-ui.test.ts && vitest run（逐文件显式列举，不用 glob；新增 node --test 文件必须同步此脚本）
├─ vitest.config.ts        # 同 dsh-xhs-workbench：jsdom；include = ['tests/client/**/*.test.{ts,tsx}']；primitives 别名指向 tests/primitives-shim.ts
├─ src/index.ts            # Host 半入口：注册同源路由（POST）与 action allowlist
├─ src/route.ts            # ROUTE_PATH='/api/desktop/yootun/hr-workbench'（client 侧 api.ts 的 HOST_PATH 取同值，分工同 xhs / douyin）；MAX_BODY_BYTES=32MiB（import.preview 携带 base64 文件，xlsx 或 CSV）；ACTION_SCHEMAS 12 项（显式字段、必填、封闭枚举）；ACTION_TOOL_MAP 冻结 action→tool；未知 action → HR_ROUTE_UNKNOWN_ACTION，未知字段 / 缺必填 → HR_ROUTE_INVALID_REQUEST；safeMessage 注入仅取 HrError.detail（截断至 512 字符），其余错误不带说明文字
├─ src/handlers.ts         # 12 个 action 处理器：参数校验 → workbench caller → MCP 错误信封收敛为 reason 白名单；工具返回体的错误信封与连接器抛出的 `workbench_call_failed`（`payload` 带信封）两条路径都从信封取 message 作为 HrError.detail（稳定码命中白名单才带）；`import.commit` 的 idempotencyKey 在此由 previewToken 派生，`usage.register`（非 dryRun）/ `usage.revoke` 的 idempotencyKey 由浏览器传入并在此按 §2.2 模板校验
├─ src/workbench.ts        # createWorkbenchCaller(face)：caller 'hr-workbench'、domain 'hr'、前缀校验 workbench_hr_，投 ctx.yootunWorkbench.callTool
├─ src/errors.ts           # HrError（带可选 detail）+ STABLE_ERROR_CODES（reason 白名单 = §2.5 全部错误码 ∪ {VALIDATION_ERROR, INTERNAL_ERROR, TIMEOUT, NETWORK} ∪ 设备端本地码 {HR_ROUTE_UNKNOWN_ACTION, HR_ROUTE_INVALID_REQUEST, HR_ROUTE_PAYLOAD_TOO_LARGE, HR_ROUTE_REFUSED, HR_TOOL_UNAVAILABLE, host_unreachable}）
├─ src/client/index.ts     # NS='yootun.hrWorkbench'；PANEL_ID='hr-workbench' as MainPanelId；PANEL_ORDER=53；inject=['slots','locale']；
│                          # apply(ctx)：ctx.locale.register(NS,{zh,en})；slots main(key=PANEL_ID) + sidebar.panellist(id, order, label)
├─ src/client/WorkbenchPage.tsx   # PluginPageShell + PluginHeader + SegmentedTabs（加班导入 / 调休台账）+ useReducer(workbenchReducer)
├─ src/client/ImportPage.tsx      # 三步 + 导入记录 + Pager；DataState 四态
├─ src/client/LedgerPage.tsx      # FilterBar（搜索 + 排序）+ KpiCard×5 + 余额概览卡 + 逐笔明细卡（卡内状态 / 到期 chip）+ 使用记录卡 + Pager
├─ src/client/RegisterDialog.tsx  # 官方 Modal + 表单 + AllocationPlan（dryRun 取计划）
├─ src/client/RevokeDialog.tsx   # 官方 Modal + 原因 Input（必填 1–512 字）+「确认撤销」
├─ src/client/Dropzone.tsx / AllocationPlan.tsx   # 场景层（§1.4）；选择器接受 `.xlsx` / `.csv`，发前校验（`flows.ts` 的 `checkImportFile`：扩展名大小写不敏感 `.xlsx` / `.csv`、16MB）拒绝时不发起请求
├─ src/client/AuditDialog.tsx     # 官方 Modal + 操作记录表（audit.list，分页 20）+ 行展开变更前 / 变更后
├─ src/client/workbench-ui.ts     # reducer：tab / import{file, preview, committing, notice} / search / summarySort{sortBy,sortOrder} / detailFilters{status,expiryFrom,expiryTo,page} / usageFilters{page} / register{open, form, plan, error} / revoke{open, usageId, reason, busy, error}
├─ src/client/flows.ts / schema.ts / format.ts   # Host 调用与响应读取器（含 HostActionError.detail 的读取）、locale 格式化；flows 先取 kit hostAction 响应信封的 data 再交读取器（信封不是载荷）
├─ src/client/idempotency.ts     # attempt 标识（32 位小写 hex）与 §2.2 幂等键模板：usage.register / usage.revoke 的键由浏览器生成，一次用户提交一个、网络重试复用
├─ src/client/locales.ts          # zh 为键集事实源，en 全量同步（键清单见下）
├─ src/client/kit-styles.ts       # 装载 page-shell / plugin-header / filter-bar / filter-menu / data-card / data-state / kpi-card / pager 样式表
├─ src/client/api.ts              # hostAction = createHostAction(HOST_PATH, { actionTimeouts: { 'import.preview': 90_000, 'export': 90_000 } })
└─ tests/
   ├─ host.test.ts                # node --test：allowlist / schema / ACTION_TOOL_MAP↔工具名 / 32MiB 体上限
   ├─ workbench-ui.test.ts        # node --test：reducer 纯函数
   ├─ primitives-shim.ts          # 受控 primitives 桶（同 xhs）
   └─ client/                     # vitest：workbench-page.test.tsx、import-page.test.tsx、ledger-page.test.tsx、register-dialog.test.tsx、revoke-dialog.test.tsx、usage-panel.test.tsx、audit-dialog.test.tsx、flows.test.ts（不 mock api.ts，经真实 createHostAction 核对响应信封）、locales.test.ts、hr-bundle.test.ts、verify-bundle-stylesheets.mjs

```

Host action（12，与工具 1:1）：`import.preview{fileBase64, fileName, periodLabel?}`、`import.commit{previewToken, idempotencyKey}`、`import.batches.list{page?, pageSize?}`、`import.batch.get{batchId}`、`employee.list{search?}`、`summary.list{…}`、`ledger.list{…}`、`usage.register{employeeId, usageDate, hours, note?, dryRun?, idempotencyKey?}`、`usage.revoke{usageId, reason, idempotencyKey}`、`usage.list{search?, employeeId?, dateFrom?, dateTo?, page?, pageSize?}`、`export{kind, …filters}`、`audit.list{…}`。`confirm` 由 Host 固定补 `true`，不暴露给浏览器；`dryRun=true` 时浏览器不传 `idempotencyKey`。

词典键（zh / en 成对；`tests/client/locales.test.ts` 以本清单为断言源，键集或占位符多一项少一项都失败；规则码、审计 action、错误码三组按对应契约表机械展开）：

- 外壳：`panel`、`tab.import`、`tab.ledger`、`header.subtitle`、`header.status.imported{period}`、`header.status.updated{time}`、`action.refresh`、`action.export`、`action.export.summary`、`action.export.ledger`、`action.register`、`action.cancel`、`action.revoke`、`action.audit`、`action.close`、`action.registerRow`
- 导入页：`rule.note`、`import.step.upload`、`import.step.preview`、`import.step.commit`、`import.step.upload.desc`、`import.step.preview.desc`、`import.hint.title`、`import.hint.approvedOnly`、`import.hint.precision`、`import.hint.accountKey`、`import.drop.empty`、`import.drop.rows{count}`、`import.drop.meta{period, range, encoding, headerRow}`、`import.drop.rechoose`、`import.drop.metaAuto`（提交周期后缀「自文件名识别」：页面不提供手填，周期恒由服务端自文件名识别）、`import.kpi.new` / `import.kpi.updated` / `import.kpi.reversed` / `import.kpi.skipped` / `import.kpi.duplicate` / `import.kpi.anomaly`（及各自 `.foot`）、`import.skipped.title`、`import.skipped.truncated{count}`（对应列表被截断时显示，`count` 取返回列表长度）、`import.anomaly.title`、`import.anomaly.truncated{count}`、`import.anomaly.empty`、`import.anomaly.emptyHint`、`import.rounded.title`、`import.rounded.note`、`import.rounded.hours`、`import.rounded.truncated{count}`、`import.anomaly.reason.<CODE>`（§2.5 的 9 个行级 reasonCode 逐字展开：`APPROVAL_NO_EMPTY` / `ACCOUNT_EMPTY` / `HOURS_UNPARSABLE` / `HOURS_PRECISION` / `DATETIME_UNPARSABLE` / `STATUS_UNKNOWN` / `APPROVAL_NO_CONFLICT` / `HOURS_REDUCED_BELOW_USED` / `APPROVAL_NO_REVIVED`；异常行的主文案，未登记的码显示码原文；`detail` 的英文诊断短句不在页面渲染）、`import.commit.note{count, rule, created, renamed}`、`import.commit.rounded{count}`、`action.confirmImport{count}`、`import.batches.title`、`import.batches.desc`、`import.batches.empty`
- 台账页：`filter.search`、`filter.clear`、`filter.clearAll`、`filter.status`、`filter.expiry`、`sort.balance`、`sort.nearestExpiry`、`kpi.available` / `kpi.expiring` / `kpi.expired` / `kpi.monthNew` / `kpi.used`（及各自 `.foot`；`kpi.available.foot{headcount, asOf}`、`kpi.expiring.foot{ratio}`、`kpi.monthNew.foot{credits}`、`kpi.used.foot{count, revoked}`）、`ledger.summary.title` / `ledger.summary.desc`、`ledger.detail.title` / `ledger.detail.desc`、`ledger.usage.title` / `ledger.usage.desc` / `ledger.usage.empty`、`ledger.auditNote`、`filter.all`、`ledger.footerNote`、`ledger.totalRow{headcount}`、`ledger.nearestDays{days}`、`ledger.detail.days`
- 列名：`column.employee`、`column.department`、`column.approvalNo`、`column.overtimeDate`、`column.reason`、`column.overtimeType`、`column.granted`、`column.used`、`column.remaining`、`column.expiryDate`、`column.rule`、`column.status`、`column.usageDate`、`column.hours`、`column.note`、`column.action`、`column.opinion`、`column.total`、`column.batchTime`、`column.batchFile`、`column.batchPeriod`、`column.batchRange`、`column.batchRead`、`column.batchWritten`、`column.batchSkipped`、`column.registeredAt`（使用记录「登记时间」列头）
- 规则：`rule.TRANSITION_2026.short`（「规则 A」）、`rule.TRANSITION_2026.full{cutoff, fixedDate}`、`rule.ROLLING_3M.short`（「规则 B」）、`rule.ROLLING_3M.full{cutoff, months}`（「加班日在 {cutoff} 之后 → 加班日 + {months} 个自然月同日」）；未登记的 `ruleCode` 显示码原文
- 状态标签：`tag.active` / `tag.expiring` / `tag.expired` / `tag.usedUp` / `tag.voided` / `tag.voidedWithUsage` / `tag.usageActive` / `tag.usageRevoked` / `tag.batchCommitted`
- 分页：`pager.info{total, page, pages}`
- 登记弹窗：`register.title`、`register.employee`、`register.date`、`register.hours`、`register.note`、`register.plan.title`、`register.plan.deduct{hours, remaining}`、`register.plan.untouched{remaining}`、`register.footer{balance}`（脚注「登记后余额 … · 可撤销」；原清单与备注键 `register.note` 同名，已改名）、`register.available{hours}`、`register.plan.expiry{date}`、`register.error.precision`、`register.error.insufficient{available}`、`action.confirmRegister`
- 撤销弹窗：`revoke.title`、`revoke.desc{employee, date, hours}`、`revoke.reason`、`revoke.confirm`
- 通知：`notice.imported{count}`、`notice.registered{hours, balance}`、`notice.revoked{hours, balance}`、`notice.exported{fileName, rows}`
- 操作记录：`audit.title`、`audit.entity.employee` / `audit.entity.credit` / `audit.entity.usage` / `audit.entity.batch` / `audit.entity.export`、`audit.action.<§2.13 的 9 个 action，逐字为键，如 audit.action.credit.voided>`、`audit.object`、`audit.before`、`audit.after`、`audit.empty`
- 错误：`error.IMPORT_FILE_UNSUPPORTED`、`error.PAYLOAD_TOO_LARGE`、`error.IMPORT_EMPTY`、`error.IMPORT_HEADER_MISSING`、`error.IMPORT_PARSE_FAILED`、`error.PREVIEW_NOT_FOUND`、`error.PREVIEW_EXPIRED`、`error.EMPLOYEE_NOT_FOUND`、`error.BATCH_NOT_FOUND`、`error.HOURS_PRECISION_INVALID`、`error.INSUFFICIENT_BALANCE`、`error.USAGE_NOT_FOUND`、`error.USAGE_ALREADY_REVOKED`、`error.CONCURRENT_MODIFICATION`、`error.EXPORT_TOO_LARGE`、`error.INVALID_IDEMPOTENCY_KEY`、`error.IDEMPOTENCY_CONFLICT`、`error.IDEMPOTENCY_IN_PROGRESS`、`error.IDEMPOTENCY_OUTCOME_UNKNOWN`、`error.CONFIRMATION_REQUIRED`、`error.VALIDATION_ERROR`、`error.INTERNAL_ERROR`、`error.TIMEOUT`、`error.NETWORK`；设备端与 kit 层稳定码同前缀、以码的逐字为键：`error.HR_ROUTE_INVALID_REQUEST`、`error.HR_ROUTE_PAYLOAD_TOO_LARGE`、`error.HR_ROUTE_REFUSED`、`error.HR_TOOL_UNAVAILABLE`、`error.method_not_allowed`、`error.forbidden`、`error.unknown_action`、`error.host_unreachable`（`HR_ROUTE_UNKNOWN_ACTION` 在完整链路被 kit 分发层先拦、不可达，不设键）
- 文案（2026-12-04 第十四批，键集不变）：`import.step.upload.desc` / `import.drop.empty` 改为「企业微信审批导出的 xlsx 或 CSV 文件」口径，`error.IMPORT_FILE_UNSUPPORTED` 改为「文件格式不支持，请改选企业微信导出的 xlsx 文件」，`import.drop.meta` 的「编码 {encoding}」改为「格式 {encoding}」（xlsx 不是编码），`import.anomaly.emptyHint` 不再引导导出 CSV（改为「重新导出 xlsx 导入」）。
- 文案与键（2026-12-07 第二十三批）：`import.hint.precision` 改为「非 0.5 整数倍向下取整导入（如 0.6 → 0.5）、不足 0.5 小时或无法识别进异常」口径；`import.anomaly.reason.HOURS_PRECISION` 改为「加班时长不足 0.5 小时」；`import.anomaly.emptyHint` 的「非 0.5 小时精度」改为「不足 0.5 小时」；新增取整行区块键 `import.rounded.title` / `import.rounded.note` / `import.rounded.hours`（时长列「原时长 → 导入时长」）/ `import.rounded.truncated{count}`（`count` 取返回列表长度，同跳过 / 异常截断口径）与确认区追加键 `import.commit.rounded{count}`（`counts.rounded > 0` 时追加一句）。

[whitelist.ts](../../../plugins/dsh-workbench-mcp/src/whitelist.ts) 四处：`WorkbenchDomain` 与 `DOMAINS` 加 `'hr'`；`WorkbenchCaller` 加 `'hr-workbench'`；`CALLER_DOMAINS['hr-workbench'] = ['hr']`。[cordis.patch.yml](../../../packages/dsh-bundle-yootun/cordis.patch.yml) 在 `yootun-douyin-workbench` 之后追加 `- id: yootun-hr-workbench / name: '@yootun/dsh-hr-workbench'`（内置启用）。[package.json](../../../packages/dsh-bundle-yootun/package.json) 的 `dependencies` 登记 `"@yootun/dsh-hr-workbench": "workspace:*"`：profile 加载器经 bundle 的 `node_modules` 解析插件；`verify-cordis-config` 的 bundle 依赖校验只扫官方 `packages/`，不覆盖 yootun 分区，新增插件时需人工核对。

### 3.5 实施顺序与提交切分

| 序 | 仓 / 分支 | 提交单元 | 前置 |
|---|---|---|---|
| 1 | tools `feat/hr-comptime-ledger`（自 `dev`） | 迁移 + 模型 + 配置加载 + 由本单资产目录脱敏 xlsx 生成 `tests/hr_comp_time/fixtures/` 各变体 | 本单确认 |
| 2 | 同上 | parser / expiry / employees 与单元测试（脱敏 fixture 由原始样本本机生成） | 1 |
| 3 | 同上 | import_service / ledger / usage_service / export / audit + 服务层测试 | 2 |
| 4 | 同上 | 12 个工具 + registry / policies / taxonomy / server 注册 + 快照再生成 + 契约测试更新 + `docs/1116` 章节 + `current_actor_id` 上移 | 3 |
| 5 | yootun-agent `feat/hr-comptime-ledger`（自 `main`） | whitelist 四处 + 插件骨架（Host 路由 / handlers / client 壳）+ 测试 | 契约（§2）冻结；本地联调通过为验收收尾，依赖 4 |
| 6 | 同上 | ImportPage / LedgerPage（含使用记录）/ RegisterDialog / RevokeDialog + 词典 + 截图矩阵 | 5 |
| 7 | docker-helm `feat/hr-comptime-ledger`（自 `master`） | workbench 路由 `notes` 补记 hr 域（已本地提交）；不改 nginx / compose 配置；部署 tools 到测试环境并 `curl tools/list`（需推送与 Jenkins，另行确认） | 4 合入 `dev` |
| 8 | 三仓 | 发版：先 tools 后桌面；§4 回填 | 5–7 |

yootun-agent 单元 5–6 与 tools 单元 1–4 并行开发（分属两仓，写集不相交）：插件按 §2 契约编码并以 mock 验收，不依赖 tools 代码；本地联调在 4 与 6 均完成后进行（[cross-repo-sync.md](../../cross-repo-sync.md) 第五节：`../tools.dofe.ai` 与其 `.env` 指向的数据库）。tools 实施中契约如需调整，先修订本单 §2，再同步插件。

每个代码提交单元：review 子代理一轮 → 修复 → 本地提交；推送与合入另行确认。单元 3 分两步提交：3a 为 `audit` + `import_service`，3b 为 `ledger` / `usage_service` / `export` 及各自测试；单元 6 分两步提交：6a 为 ImportPage（含 `flows` / `schema` / `format` 与导入词典），6b 为 LedgerPage / RegisterDialog / RevokeDialog 与词典全量对账。kit 错误说明通道（§3.1）作为单元 5 之后的独立提交。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-03 | `main` | 建单；2026-12-04 细化为可实施版并配 UI 原型与脱敏样本；2026-12-04 按文档审查意见修订（契约缺口 5 项、契约细节 8 项、原型 6 项、样本进一步泛化）；2026-12-04 需求方确认审查遗留的三项口径：样本按进一步泛化方案入库、实施单保留工具计数（带日期的快照，工具清单与计数的唯一来源仍是 tools 契约文档）、已冲销审批单再次通过按异常处理且驳回意见保留审批人名；2026-12-04 样本加班事由补齐泛化（对照原件逐格比对：姓名、账号、部门、审批流程均已泛化；事由 1 行逐字相同、5 行近似，已全部改为通用描述并重渲染台账原型）；草案待需求方放行后动代码；2026-12-04 需求方放行，tools 与 yootun-agent 两条特性分支并行开发；2026-12-04 首轮开发与独立 review 后修订（§2.7 落库字段写全、§2.13 补 19 列 NOT NULL、§3.4 常量名与设备端错误码的词典键、§5.1 迁移测试与 ruff 口径、docker-helm 路由 notes 补记；暂存行补部门原文列；kit 增加受控的错误说明通道，需求方确认向后兼容、不影响既有工作台）；2026-12-04 第四批修订（§2.4 截断键名、§2.6 驳回意见按审批节点行提取与时长上限、§2.7 员工比对行集三类与提交归属、§2.11 展示口径、§3.4 两条信封路径、§3.5 分步提交、§5.1 迁移测试库名每进程唯一与 `detail` 键口径）；2026-12-04 第五批修订（§2.7 覆盖字段去掉 credit 表不存的起止时间；§5.1 补 updated 成功写入用例）；2026-12-04 第六批修订（§2.5 补 `import_batch_get` 批次不存在的 `BATCH_NOT_FOUND`，§3.4 词典键同步）；2026-12-04 第七批修订（§2.2 usage_register / usage_revoke 的幂等 attempt 标识改由浏览器持有，Host 只做模板校验，保证响应丢失后的重试命中同一收据；§3.4 / §5.1 同步）；2026-12-04 第八批修订（§3.4 导入页词典补卡片描述、截断提示、行级异常原因、文件行数与周期识别注记——导入页独立 review 对照原型发现的键清单缺口；§2.5 补 `VALIDATION_ERROR` 归属）；2026-12-04 第九批修订（§3.4 / §5.1 补操作记录弹窗、幂等键生成模块与审计弹窗的词典键；§1.5 规格表补操作记录行）；2026-12-04 第十批修订（单元 4 与 6 第二步开发、独立 review 后：§2.4 扣减计划行补加班日、使用记录补登记时间、「不返回」一句改正；§2.7 / §2.10 幂等 request 措辞；§3.1 / §3.2 补投影测试与 audit 查询；§3.4 词典补 9 个清单外必需键并消解 `register.note` 同名冲突；§1.5 规则列措辞）；2026-12-04 第十一批修订（台账页独立 review 后：§3.4 `rule.ROLLING_3M.full` 占位符补 cutoff、词典补「登记时间」列头；页面以「可用余额」标签为锚点从 message 取可用时长，措辞由服务层测试锁定）；2026-12-04 第十二批修订（§4 回填两仓本地提交状态，§5.1 勾选开发侧已执行项）；2026-12-04 第十三批修订（本机真实链路联调后：§2.4 导入记录仅列已确认导入的批次；§3.1 / §3.4 补 bundle 的 dependencies 登记与页面按 kit 响应信封解包载荷、`flows.test.ts`；§5.1 补对应验收项；§4 回填本机迁移与联调结果，§5 记录 5.2 代跑情况）；2026-12-04 第十四批修订（需求方更正企业微信审批导出原件为 xlsx：§1.1 第 7 条改为 xlsx 与 CSV、§1.3 不做项去掉 xlsx、§2.3 / §2.4 / §2.6 补 xlsx 读取与单元格字符串化规则、§3.4 选择器与文案、§5.1 / §5.2 验收同步）；2026-12-04 第十五批修订（xlsx 开发与两轮 review 后：§3.4 词典文案补 `import.anomaly.emptyHint`，§5.1 parser 用例行按实现更新并勾选 xlsx 验收项，§4 回填两仓提交，§5 记录 xlsx 本机联调）；2026-12-04 第十六批修订（用需求方提供的真实导出核对后：§2.6 步骤 8 的尾部剥离正则改为年份可选并写明真实节点格式，§1.2 记录脱敏样本审批流程列的同构重写，§5.1 用例行同步）；第十七批修订（真实导出的本机链路预览结果回填 §5，§5.2 步骤 7 的真实导出核对标记完成，§4 回填 tools 第 12 个提交）；2026-12-05 第十八批修订（需求方看截图发现操作记录弹窗超出视口、列被挤压：§1.5 补弹窗宽度 / 限高 / 内容滚动与列不换行的规格，§5.1 补对应验收项）；2026-12-05 第十九批修订（需求方看截图发现操作记录弹窗行内单元格上下错位：根因是块级 / flex 类直接落在 td 上，§1.5 表格行补 td 保持 table-cell、操作记录行补列宽模型，§5.1 补源码层静态断言验收项并勾选操作记录弹窗用例、§5.2 补操作记录弹窗核对步骤，§4 回填 yootun-agent 第 10 个提交，§5 记录本机只读核对）；2026-12-05 第二十批修订（需求方看截图要求使用记录表的操作人列仅前端隐藏、服务端不变：§1.5 表格行补规格，§5.1 补使用记录用例的列口径，§4 回填 yootun-agent 第 11 个提交）；2026-12-05 第二十一批修订（需求方决定另两处操作人列同样隐藏、逐笔明细表按列宽模型修：§1.5 表格行与操作记录行同步，§3.4 词典去掉 `column.actor`，§5.1 / §5.2 同步，§4 回填 yootun-agent 第 13 个提交）；2026-12-05 第二十二批修订（三仓快进合入并推送后回填 §4；§2.3 补工具形参层的幂等键别名口径——推送前复核发现 HR 三个写工具的形参未用全域别名，已修正并补锁定用例；yootun-agent 自检脚本的指令计数断言随夹具修正）；2026-12-07 第二十三批修订（需求方更正精度规则：时长 ≥ 0.5 小时且非 0.5 整数倍的行向下取整到 0.5 刻度后正常导入、不足 0.5 小时仍进异常——§1.1 第 8 条改为取整口径；§2.4 `import_preview` 出参补 `counts.rounded` / `roundedRows[]` 项 / `roundedTruncated`（旧版出参无这三个字段，前端按缺失收敛为 0 / 空列表 / false）；§2.5 `HOURS_PRECISION` 收窄为「不足 0.5 小时」；§2.6 步骤 6 写入取整规则；§2.7 步骤 3 / 8 的分类与统计口径；§3.4 导入页词典改三键（`import.hint.precision` / `import.anomaly.reason.HOURS_PRECISION` / `import.anomaly.emptyHint`）增五键（`import.rounded.*` 四键与 `import.commit.rounded{count}`）；§5.1 parser 与导入页用例按新行为更新；tools 侧解析为并行任务开发，出参契约以本批修订为准，tools 侧测试与落库随其实现同步） |
| tools 合入 `dev` | 2026-12-05 已合入 `dev` 并推送 | `feat/hr-comptime-ledger`（自 `dev` 7f867f3） | 开发完成，13 个提交（数据底座与迁移 0097、暂存行部门列、CSV 解析、导入编排、台账 / 登记撤销 / 导出、入参与投影、12 个工具注册、出参小补、文案锚点测试、导入记录只列已确认导入的批次、导入解析支持 xlsx、驳回意见尾部剥离按真实导出形态修正、写工具的幂等键形参改用 IdempotencyKey 别名），每单元经独立 review 通过；迁移在一次性 PostgreSQL 实例上验证，12 个工具在 PostgreSQL 上经 handler 全链路冒烟通过；2026-12-04 已对本机 `.env` 指向的库应用迁移 0091 → 0097（0092–0096 为 `dev` 已合入的其它域迁移；迁移前做 schema-only 备份；7 张 hr 表的列集合与唯一 / 外键 / CHECK 约束核对一致），联调写入的测试数据其后已清空，库内现为需求方 2026-12-05 自行导入的真实数据；2026-12-05 快进合入 `dev` 并推送，推送前复核：调休相关 135 条、yootun 契约 474 条、全域幂等键守卫 12 条通过，迁移在一次性 PostgreSQL 实例上通过；部署与 `curl tools/list` 核对由需求方按 Jenkins 流程执行；2026-12-07 第二十三批（导入时长向下取整到 0.5、预览标注取整行）另开分支 `feat/hr-hours-rounding` 合入 `dev` 并推送，1 个提交（解析层取整与预览出参新增 `counts.rounded` / `roundedRows[]` / `roundedTruncated`、历史批次计数兼容；独立 review 通过，本机 MCP 层联调通过） |
| docker-helm 部署测试环境 | 2026-12-05 已合入 `master` 并推送 | `feat/hr-comptime-ledger` → `master` | workbench 路由 `notes` 补记 hr 域，nginx / compose 不改；推送前本地守卫脚本 5 项与路由登记 YAML 解析通过（`verify-routes.sh` 需 Models Key 访问真实入口，未执行）；部署 tools 后 `curl tools/list` 核对新工具已广播；2026-12-07 需求方确认已通过 CI 部署 |
| yootun-agent 合入 `main` | 2026-12-05 已合入 `main` 并推送 | `feat/hr-comptime-ledger`（自 `main`） | 开发完成，14 个功能分支提交（kit 错误说明通道、域门与插件骨架、错误说明接入、幂等 attempt 改由浏览器持有、导入页、台账页、页面按 kit 响应信封解包载荷、bundle 登记 HR 插件依赖、导入页接受 xlsx、操作记录弹窗限宽限高与表格单元格保持 table-cell、使用记录表隐藏操作人列、操作记录弹窗与导入记录表隐藏操作人列、逐笔明细表列宽模型、自检脚本指令计数跟随夹具），每单元经独立 review 通过；本机联调与 5.2 由开发方在本机代跑通过（见 §5）；2026-12-05 连同 `main` 上的实施单与规范提交快进合入并推送，推送前复核：5 个包的 test 与 build、cordis 配置、测试类型门禁、自检、doc-sync、typecheck 全过；2026-12-07 第二十三批另开分支 `feat/hr-hours-rounding` 合入 `main` 并推送，1 个提交（导入页取整行区块、须知文案与本文修订；独立 review 修订后通过，本机真实浏览器联调通过） |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见 5.2 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本）；tools 部署见上方两行 |
| ruff 基线清理 | 2026-12-06 已清理，已合入 `dev` 并推送 | tools.dofe.ai `dev`（未另开分支，随媒体生成功能的提交序列入库） | 2026-12-04 需求方决定：不在 HR 分支修，HR 功能全部合入后另开分支处理并提醒需求方；范围是 `uv run ruff check src tests` 的 29 个既有错误（行超长 16、import 不在文件顶部 7、import 排序 4、未用导入 2；分布在 viral_video 系列、`src/tools_dofe/cli.py`、`tests/mcp/test_mcp_observability.py`；6 项可 `ruff --fix`）；2026-12-06 由提交「chore: 清理全仓既有 ruff 告警（纯 lint，零行为变化）」完成：清除 lint 门禁 `ruff check src/ tests/ alembic` 在 `dev` 上的 40 条既有告警（E501 ×22、I001 ×5、F401 ×3、E402 ×7，含 alembic 0088、0089），11 个文件经 AST 比对确认零行为变化；2026-12-07 在 `dev` 复跑 `ruff check src tests alembic` 为 All checks passed |

## 5. 验收

2026-12-04 开发侧执行记录：5.1 各项已勾选，由开发方与独立 review 方各执行一遍（PostgreSQL 相关项在一次性实例上执行）；2026-12-04 本机联调（开发方代跑 5.2）：tools 服务与 `pnpm dsh web` 运行于本机，数据库为 `.env` 指向的库（已应用迁移 0097），页面经 Host 路由 → 连接器 → 本机 tools MCP 的真实链路执行，步骤 1–8 的结果与预期一致；步骤 3 重导同一文件时页面因写入 0 笔禁用确认按钮（防呆），余额与本月新增额度保持不变；步骤 7 的真实导出核对当时因无可用文件未执行（后于 2026-12-04 用需求方提供的原件完成，见下文）。联调发现的 3 处集成缺陷已修复并回归（bundle 依赖登记、页面按 kit 响应信封解包载荷、导入记录只列已确认导入的批次）。步骤 8 的控制台统计覆盖进入工作台之后的全部操作：17 个 HR 路由请求均 200 / `ready`，`console.error`、`console.warn`、`window.error`、`unhandledrejection` 合计 0；明暗 × 1333 / 1024 / 768 六组合均无页面级横向溢出。2026-12-04 导入格式更正后的本机联调（开发方代跑）：上传与原件同构的脱敏 xlsx → 预览 13 行 / 新增 11（120.5h）/ 跳过 2，`format.encoding="xlsx"`，提交周期自文件名识别；确认导入 11 笔 / 8 名员工，库内批次留痕 `encoding='xlsx'` / `delimiter=''` / `header_row=1`，台账 KPI 与余额一致；`.xls` 被页面发前拒绝且不发起请求；xlsx 字节改名 `.csv`、文本改名 `.xlsx`、部件 XML 损坏的 xlsx 均由服务端以 `IMPORT_FILE_UNSUPPORTED` 拒绝；缺列 xlsx → `IMPORT_HEADER_MISSING` 并列出缺失列名；CSV 兼容路径预览正常；控制台 0 错误。2026-12-04 需求方提供真实企业微信导出（含真实姓名 / 账号，不入库，仅本机只读核对）：`审批流程` 为多行单元格、行尾日期不带年份，暴露出驳回意见尾部未被剥离的缺陷，修复并回归后（第十六批）用该真实文件在本机链路预览（未确认导入）——13 行 / 新增 11（120.5h）/ 跳过 2，两条审批意见不含尾部，提交周期自文件名识别，控制台 0 错误；预览写入的暂存数据随即清理。测试文件与脚本未入库；联调后库内测试数据已再次清空。2026-12-05 操作记录弹窗与表格单元格修复后的本机核对（开发方代跑；库为需求方当日自行导入的真实数据，核对全程只读）：1333×900 下弹窗 720×852、行高 45、5 格均为 table-cell 且与表头逐列对齐，内容区自滚；表格 640 = 容器、无横滚，展开按钮完整；中文列宽 99 / 56 / 72 / 367 / 46、标识全部完整，English 列宽 99 / 48 / 125 / 322 / 46、Employee 行标识 236 / 259 省略号截断、其余行完整（列宽模型修正前 English 表格 663 横滚、展开按钮被裁）；1024×768 弹窗 720×720、768 宽 720×852；600 宽弹窗 552、表格 472 = 容器、对象列 154、标识省略号截断；各宽度页面级均无横向溢出；明暗主题各截一张；控制台 0 错误。2026-12-05 另两处操作人列隐藏与逐笔明细表列宽模型修正后的本机核对（开发方代跑，只读）：逐笔明细表中文列宽 124 / 102 / 83 / 188 / 81 / 41 / 40 / 41 / 83 / 65 / 52 / 76、English 列宽 124 / 102 / 91 / 91 / 81 / 59 / 44 / 73 / 83 / 65 / 63 / 99，两种语言下表格 976 = 容器、行高 45、状态标签完整；1024×768 下表格 942 在表内横滚、行高仍 45；操作记录弹窗 4 列，中文 99 / 72 / 423 / 46、English 99 / 125 / 370 / 46，标识两种语言下均完整；导入记录表表头恰 8 列；页面不再出现操作人列；控制台 0 错误。插件 `test` 在逐笔明细表列宽模型提交后的一次运行中失败过 1 次（输出未留存，未能定位用例），其后连续 12 次通过（含满核 CPU 负载下 3 次、源码变更触发 dev 重建的同时 3 次），未复现；该套件多处依赖 `vi.waitFor` 默认 1 秒超时，疑似负载下的时序敏感，待再次出现时定位。

### 5.1 开发侧自动验收

tools（命令在 `tools.dofe.ai` 根目录执行）：

- [x] `uv run pytest tests/hr_comp_time`：

| 文件 | 用例 | 断言要点 |
|---|---|---|
| `test_config.py` | 合法配置加载；`test_invalid_config_fails_loud`（非法 TOML 拒绝） | 四个分区的字段值与 §2.8 一致；非法日期、`rolling_months=0`、未知字段、文件缺失在加载期抛异常 |
| `test_fixtures.py` | fixture 自检 | 四份变体（utf-8 / BOM / gb18030 / `;`）解码后逐格一致，13 数据行 / 16 列，账号为 `E001`–`E008` |
| `test_migration_0097_hr_comp_time.py` | 8 例 | 真实 PostgreSQL 独立临时库（库名每进程唯一，避免并发消费者互删库；同既有迁移测试族，运行账号需可建库；账号无此权限时以 `DATABASE_URL` 环境变量指向一次性临时实例，环境变量优先于 `.env`）：0096 → 0097 新增恰 7 张表、列集合与 ORM 一致、表级余额 CHECK 等约束落库（断言取 PostgreSQL 实际还原的约束文本，不凭预期书写）、0097 → 0096 表集合还原、再次 upgrade 幂等 |
| `test_parser.py` | `test_utf8_bom_gbk_and_semicolon_variants_parse_identically` | 四份 fixture（utf-8 / BOM / gb18030 / `;`）归一化行与 `rowNo` 完全一致 |
| | `test_header_is_located_within_first_five_rows` | 标题行偏移 2 行仍定位 `header_row=3`，首条数据 `rowNo=4` |
| | `test_missing_required_columns_lists_names` | 缺 `申请人账号,加班时长` → `IMPORT_HEADER_MISSING`，message 含两列名 |
| | `test_column_order_and_extra_columns_are_tolerated` | 列序打乱 + 多两列 → 正常 |
| | `test_non_supported_extension_is_rejected` | 扩展名 `.xls` / `.txt` / 无扩展名 → `IMPORT_FILE_UNSUPPORTED` |
| | `test_invalid_xlsx_payload_is_unsupported` | 12 个打不开的样本（非 zip 载荷 / zip 结构缺损 / 部件 XML 损坏，含 `xml.etree` 与 lxml 两种后端）先断言 openpyxl 的原始异常属于预期分支，再断言收敛为 `IMPORT_FILE_UNSUPPORTED` |
| | `test_xlsx_export_parses_identically_to_csv` | 运行时由 utf-8 CSV 生成全部为字符串单元格的 xlsx（含多行单元格）→ 归一化行、`rowNo`、`headerRow` 与 CSV 完全一致；`format` 为 `encoding="xlsx"` / `delimiter=""` / `headerRow` = 工作表行号 |
| | `test_xlsx_cell_values_are_stringified` | 空单元格 → 空；整数与小数值 → `16` / `7.5`；日期时间 → `YYYY-MM-DD HH:MM[:SS]` |
| | `test_xlsx_first_sheet_is_used` | 多张工作表时取第一张 |
| | `test_binary_payload_renamed_to_csv_is_unsupported` | xlsx 二进制字节改名 `.csv` → `IMPORT_FILE_UNSUPPORTED`（控制字符判定优先于表头比对） |
| | `test_hours_and_datetime_formats` | `"7.5小时"`→7.5；`"约 3 小时"`→`HOURS_UNPARSABLE`；`10000`→`HOURS_UNPARSABLE`；`7.3`→7.0、`1.9`→1.5（≥ 0.5 非整数倍向下取整写入，`roundedRows[]` 记原值）；`0.3` / `0`→`HOURS_PRECISION`；`2026/11/29 14:00`→`2026-11-29 14:00`；`2026/13/01`→`DATETIME_UNPARSABLE`（2026-12-07 第二十三批按取整规则更新） |
| | `test_quoted_multiline_cell_counts_as_one_record` | 脱敏样本 `202611030111` 的多行「加班明细」只占一个 `rowNo` |
| | `test_row_count_mismatch_fails_whole_file` | 字段数不符 → `IMPORT_PARSE_FAILED`，message 含逻辑 `rowNo` 与两侧字段数 |
| | `test_empty_and_header_only_files` | `IMPORT_EMPTY` |
| | `test_reject_opinion_extraction` | 半角 `|` 与全角 `｜` 均提取末个 `已驳回` 段；多个驳回段取最后一个；无驳回段 → null |
| | `test_reject_opinion_multiline_nodes` | 多行审批节点：以行尾「已驳回 日期 时刻」为界、意见内部空白保留、无固定三段不截断、多个驳回节点取最后一个；行尾日期为不带年份的「月/日」（真实导出形态）与带年份两种均剥离；意见含空格时完整保留 |
| `test_expiry.py` | `test_expiry_boundaries` | 11-30→12-31；12-01→03-01；12-05→03-05；01-31→04-30；2027-11-30→2028-02-29；`rule_code` 对应 |
| `test_employees.py` | 花名 / 真名 / 部门 / 账号解析；sqlite 内存库 upsert | 「花名（真名）」「花名(真名)」取括号内文本，无括号 / 未闭合 / 空括号 → null；部门按 `/` 取末段并保留原文；账号 NFKC + strip；upsert 的建档与更新审计、`last_seen_at` 刷新、无变化不动行 |
| `test_import_classification.py` | `test_sample_file_yields_eleven_new_two_skipped` | 脱敏样本：`new=11`、`skipped=2`、`newHoursTotal=120.5`、`employees.toCreate=8`、`ruleHits.TRANSITION_2026=11` |
| | `test_skipped_rows_carry_status_reason_and_opinion` | 两条已驳回 `reason_code="status_rejected"`，`opinion` 为「审批人B信息有误，请修改」（样本的驳回节点行带行尾「已驳回 月/日 时刻」，剥离后不含尾部） |
| | `test_reimport_marks_all_duplicate_and_balance_unchanged` | 二次预览（新 token）`duplicate=11, new=0`；commit 后余额不变 |
| | `test_reimport_after_status_flip_is_reversed` | 首导后把样本一行改为已驳回再导 → `reversed=1`；commit 后 credit `voided`、`hours_voided=原剩余`（同文件二次导入是重新判定，不是幂等重放） |
| | `test_reversed_with_usage_keeps_usage_and_flags_conflict` | `conflicts` 含该 credit；usage 保留；allocation `orphaned=true` |
| | `test_voided_credit_reappearing_as_approved_is_anomaly` | 已冲销编号再以「已通过」出现 → `APPROVAL_NO_REVIVED`，credit 保持 `voided` |
| | `test_changed_hours_below_used_is_anomaly` | `HOURS_REDUCED_BELOW_USED`，原 credit 不动 |
| | `test_duplicate_approval_in_file` | 内容同 → `duplicate`；内容异 → 两行 `APPROVAL_NO_CONFLICT` |
| | `test_employee_created_and_renamed_with_audit` | 首导建 8 员工；「耶娜（赵芳）」→ 花名同原文、真名「赵芳」，「李强」→ 真名 null；改花名再导 → `toRename=1`，审计 `employee.profile_updated` before/after |
| | `test_commit_idempotency_is_bound_to_preview_token` | 同 token 同键二次 commit → `idempotentReplay=true` 且无重复写入；同 token 新键 → `PREVIEW_NOT_FOUND`；键内 token ≠ 入参 → `INVALID_IDEMPOTENCY_KEY` |
| | `test_preview_expires` | 过期 token → `PREVIEW_EXPIRED` |
| | `test_updated_row_overwrites_credit_fields_with_audit` | 改时长 / 事由再导 → `updated=1`、`updatedHoursDelta` 为差值；确认后 credit 字段覆盖、`hours_used` / `created_at` / 来源批次不变、审计 `credit.updated` 只含变化键；加班日跨规则边界时 `rule_code` 与 `expiry_date` 重算 |
| `test_usage_fifo.py` | `test_allocates_earliest_expiry_first_and_splits_across_credits` | 37.5h 员工扣 20h：16.5 全扣 `202611020113` + 3.5 扣 `202611230106` |
| | `test_rejects_precision_and_insufficient` | 4.3 → `HOURS_PRECISION_INVALID`；超出 → `INSUFFICIENT_BALANCE`，`dryRun` 的 message 含可用 37.5 |
| | `test_dry_run_writes_nothing` | `dry_run=True` 后三表行数不变 |
| | `test_usage_date_governs_eligibility` | `usageDate=2026-12-28` 于 2027-01-05 登记：12-31 到期额度可用 |
| | `test_usage_date_before_overtime_date_is_allowed` | `usageDate=2026-11-10` 登记 20h：3.5h 落到加班日 11-15 的 `202611230106`（D4） |
| | `test_revoke_restores_and_is_allowed_after_expiry` | 撤销后剩余恢复；过期后撤销仍成功 |
| | `test_revoke_skips_orphaned_allocations` | 登记 4h → 该额度被冲销 → 撤销：`restored[0].skipped=true, reason="credit_voided", hours=0`；表级 `hours_used + hours_voided <= hours_granted` 成立 |
| | `test_idempotent_replay_and_conflict` | 同键同载荷 → `idempotentReplay=true`；异载荷 → `IDEMPOTENCY_CONFLICT` |
| | `test_concurrent_version_guard` | 伪造 `version` 过期 → `CONCURRENT_MODIFICATION` |
| | `test_retriable_rejection_does_not_burn_key` | `INSUFFICIENT_BALANCE` 后同键重试（余额已恢复）→ 正常执行，不是 `IDEMPOTENCY_OUTCOME_UNKNOWN` |
| `test_export.py` | `test_export_matches_queries_and_caps` | 行列与 `summary_list` / `ledger_list` 同筛选一致，首列 `账号`；余额表忽略 `status` / `expiry*`；5001 行 → `EXPORT_TOO_LARGE` |
| `test_ledger_status.py` | `test_status_and_balance_on_boundaries` | 失效日当天 `expiring` 且计入可用；次日 `expired` 不计入；剩余 0 → `used_up`；合计 = 各员工之和 = KPI |
| | `test_import_batches_list_and_batch_get` | 列表仅含已确认导入的批次（仅预览未确认的不出现，`total` 同口径）；越界页 `items` 为空、`total` 不变；预览批次仍可经 `import_batch_get` 读取且 `committedAt` 为 null；不存在的批次 → `BATCH_NOT_FOUND` |
| | `test_kpi_month_and_registered_metrics` | `monthNewHours` 只含 `as_of` 所在月写入的额度（上月写入的不计）；`registeredHours` 不含已撤销；`search` 命中 1 人时 KPI 各项只统计该员工；无可用额度时 `nearestExpiry` / `nearestDays` 为 null |

- [x] xlsx 全链路：xlsx 字节经 `workbench_hr_comptime_import_preview` 的六计数、`format`、`periodLabel` 与同一内容的 CSV 一致（`tests/yootun/test_workbench_hr_comptime_import.py`）。
- [x] `uv run pytest tests/yootun tests/mcp/test_service_catalog_snapshot.py tests/mcp/test_yootun_sdk_probe.py tests/mcp/test_douyin_publish_schedule_tools.py`（含新增 `test_workbench_hr_comptime_import.py` / `…_ledger_usage.py`：经 `yootun_client` 真实 JSON-RPC 调 12 工具，`_assert_audit(yootun_audit, <tool>)` 为 `yootun-workbench`；写工具 `confirm=false` → `CONFIRMATION_REQUIRED`；`confirm=true` 全链路 preview→commit→register→revoke→export；`import_preview` 与 `summary_list` 的 `expiryRules` 与 TOML 一致；§2.5 路径 B 的 6 个码逐一触发并断言信封 `error.code` 等于该码，防漏登记哨兵表被降级为 `VALIDATION_ERROR`）。
- [x] 抖音域既有测试全过（`current_actor_id` 转导出后行为不变）：`uv run pytest tests/douyin_operation tests/yootun/test_workbench_douyin_publish_schedule.py`。
- [x] `PYTHONPATH=src .venv/bin/python scripts/export_service_catalog_snapshot.py --scope yootun --check`；`uv run ruff check src tests`。ruff 口径为不新增：`dev` 基线在 `src tests` 全量下有既有错误（2026-12-04 核实为 29 个，位于 viral_video 系列、`tests/mcp/test_mcp_observability.py`、`src/tools_dofe/cli.py`，均在本单写集之外），本单要求写集文件全过且全量报错文件集合与本单写集交集为空；基线清理不在本单范围，处理安排见 §4。

yootun-agent：

前置：先执行 `pnpm --filter @yootun/dsh-client-ui-kit build`（client 测试从 kit 构建产物解析，产物过期会假失败）。

- [x] `pnpm --filter @yootun/dsh-hr-workbench test`：`tests/host.test.ts`（12 action 全部放行、未知 action 拒绝、未知字段 / 缺必填拒绝、`ACTION_TOOL_MAP` 与工具名前缀 `workbench_hr_` 对账、32MiB 体上限、写 action 的幂等键模板与 §2.2 一致、浏览器传入的幂等键与前缀 / UUID 形态 / 目标标识不符 → `HR_ROUTE_INVALID_REQUEST`、`dryRun=true` 带 idempotencyKey → `HR_ROUTE_INVALID_REQUEST`）、`tests/workbench-ui.test.ts`（`search` 同时进入 summary / ledger / usage 请求；状态 / 到期 chip 只进入 ledger 请求；筛选变化重置对应分页；切页签保留筛选与导入草稿；三步互斥）、`tests/client/workbench-page.test.tsx`（页签与筛选保留）、`tests/client/import-page.test.tsx`（六计数、跳过明细含审批意见、确认 busy、通知、取整行表与确认区追加句 / 截断提示、旧版出参缺取整字段的兼容表现；2026-12-07 第二十三批）、`tests/client/ledger-page.test.tsx`（KPI 五项取自 `kpi`、余额概览合计 = KPI、逐笔明细含规则列、逐笔明细表带列宽模型的类名、使用记录空态与行内「撤销」）、`tests/client/register-dialog.test.tsx`（三态：precision / insufficient / ready；`dryRun` 请求不带 `idempotencyKey`）、`tests/client/usage-panel.test.tsx`（行呈现：员工 / 使用日 / 时长 / 备注 / 登记时间 / 状态，表头与表内均不出现操作人；分页与搜索重置）、`tests/client/revoke-dialog.test.tsx`（原因为空禁用确认；成功后通知与列表刷新）、`tests/client/audit-dialog.test.tsx`（列取自 `audit.list`、空态、行展开变更前后）、`tests/client/locales.test.ts`（zh / en 键集一致、占位符一致、键集与 §3.4 清单一致）、`tests/client/hr-bundle.test.ts`（kit-styles import 集合 ↔ 实际消费一致）。
- [x] `pnpm --filter @yootun/dsh-workbench-mcp test`（whitelist：`'hr-workbench'` 放行 `workbench_hr_*`、拒绝 `workbench_xhs_*`；其余 caller 拒绝 `workbench_hr_*`）。
- [x] `pnpm --filter @yootun/dsh-hr-workbench build`；`node yootun/scripts/typecheck-tests.mjs --package dsh-hr-workbench`；`pnpm run lint`；`git diff --check`。
- [x] `tests/client/audit-dialog.test.tsx`：Modal 收到弹窗限宽 / 限高的类名与内容区滚动的 `contentClassName`；时间 / 操作列带不换行类；表头与表内均不出现操作人；对象列 td 自身不带 flex 类、内层容器带，实体类型带不换行类，标识带省略号类且 `title` 为完整标识；表格与对象列带列宽模型的类名（布局本身由 §5.2 的截图核对）。
- [x] `tests/client/table-cell.test.ts`（源码层静态断言：vitest 下 CSS module 是 mock、jsdom 无布局引擎）：`td.accountMono` 规则声明 `display: table-cell`；直接写成 `<td className={css.X}>` 的类若声明了非 table-cell 的 display，样式表必须有 `td.X { display: table-cell }` 补偿规则（去掉补偿行后该文件用例失败）；操作记录表列宽模型的声明（除对象列外的表头 `width: 1%`、对象列 `max-width: 0` 与 `overflow: hidden`、标识 `text-overflow: ellipsis`）；逐笔明细表列宽模型的声明（除事由列外的表头 `width: 1%`、单元格左右内边距 8px、事由格 `max-width: 0`、员工花名 / 规则标签 / 日期类型状态格的不换行）。
- [x] `tests/client/flows.test.ts`（不 mock `api.ts`，`vi.stubGlobal('fetch')` 经真实 `createHostAction`）：12 个 flow 从响应信封的 `data` 读取载荷并断言 action 名 / POST / 同源路径；12 个 flow 的错误信封断言 `code` 与 `detail`；响应无 `data` 键时落空投影不抛错。组件测试的 `api` mock 一律返回 `{ status: 'ready', data }` 信封。
- [x] `tests/client/import-page.test.tsx`：上传 `.xlsx` 放行并发起 `import.preview`；上传 `.xls` 被发前校验拒绝（词典文案就地呈现）且不发起请求；`checkImportFile` 对 `.XLSX` 大小写不敏感（`tests/client/flows.test.ts`）；导入记录表表头恰为 8 列且不含操作人。
- [x] kit 错误说明通道（向后兼容）：`pnpm --filter @yootun/dsh-workbench-host-kit test`（未注入 `safeMessage` 时错误响应只含 `status` 与 `reason`；注入后仅白名单稳定码带 `detail`，kit 负责首尾 trim、超长截断由插件投影承担）、`pnpm --filter @yootun/dsh-client-ui-kit test`（`HostActionError.detail` 有则带、无则键不存在）；既有工作台 `@yootun/dsh-wx-channels-workbench`、`@yootun/dsh-xhs-workbench`、`@yootun/dsh-douyin-workbench`、`@yootun/dsh-media-upload` 的 `test` 与 `build` 全过（响应形态不变）。
- [x] docker-helm：不改，不适用。

### 5.2 真机验收（用户执行，使用本机 `.env` 指向的数据库）

时间窗：步骤 2–6 的数值以验收日在 2026-12-04 ~ 2026-12-31 之间为准（全部额度 12-31 到期 → 全部「即将到期」且计入可用）。2027-01-01 起同一批数据全部变为「已过期」、可用余额合计 0h：步骤 2 的预期改为「30 天内到期 0h / 已过期未用 120.5h」，步骤 4–5 仍可执行（使用日填 2026-12-10，D4 允许补登），步骤 6 余额表可用列为 0。

验收记录：2026-12-07 用户确认真机验证通过（版本 `0.2.3-alpha.3.4`），导入时长向下取整规则（第二十三批）同版本验收通过。

1. 上传本单资产目录的 `【审批】加班2026.11.01-2026.11.30.desensitized.xlsx` → 预览六计数：新增 11 / 覆盖 0 / 冲销 0 / 跳过 2 / 重复 0 / 异常 0，新增 120.5h；跳过明细列出两条已驳回（`202611210108` 刘洋 E005、`202611020112` 阿辰 E008）及审批意见；元信息分列「提交周期 2026-11-01 ~ 11-30」（自文件名识别，未手填）与「加班日期范围 2026-10-06 ~ 11-29」。
2. 确认导入 → 通知「已导入 11 笔」；台账 KPI：可用余额合计 120.5h（8 人）/ 30 天内到期 120.5h / 已过期未用 0h / 本月新增额度 120.5h（11 笔）/ 累计已登记使用 0h；余额概览 8 行 + 合计 120.5h；逐笔明细 11 行全部「即将到期」、失效日 2026-12-31、规则 A；使用记录为空态。
3. 再次上传同一文件 → 预览重复 11、新增 0（新 previewToken）；确认后余额不变，本月新增额度仍为 120.5h（没有新额度行）。
4. 登记使用：余额概览点周明 E004 行「登记」→ 使用日 2026-12-10、4.0h → 扣减计划列 `202611020113` −4.0h → 12.5h、`202611230106` 不动 21.0h；确认后余额 33.5h，使用记录新增一行；输入 4.3 → 精度错误且确认禁用；输入 40 → 超出可用余额（文案含可用 37.5h，取自 dryRun）。
5. 使用记录行点「撤销」→ 填原因 → 确认 → 额度 `202611020113` 恢复 16.5h，余额 37.5h，该记录状态「已撤销」。
6. 导出余额表 / 台账 → xlsx 首列账号，列集与 §2.12 一致，行数与页面一致；选中状态 chip「已过期」后余额表导出不变、台账导出为 0 行。
7. 上传 `.xls`、把 xlsx 直接改名为 `.csv` 的文件、缺列的 xlsx、GBK 编码 CSV → 分别得到「格式不支持」/「格式不支持」（CSV 路径的控制字符判定）/ 缺失列名列表 / 正常预览（CSV 兼容路径）。另用一份真实企业微信导出的 xlsx（审批流程为每节点一行；只预览、不确认导入）核对：跳过明细的审批意见与审批单原文逐字一致（脱敏样本的 `审批流程` 列已按原件逐节点同构重写；2026-12-04 已用真实原件核对通过）。
8. 明暗主题 × 1333 / 1024 / 768 截图无横向溢出、控制台 0 错误；键盘：页签方向键、chip 清除、Modal Escape 关闭后焦点回触发按钮（「登记使用」或行内「撤销」）。
9. 页面底部「操作记录」：弹窗宽 720、限高、内容区自滚，标题与关闭按钮始终可见；每行时间 / 操作 / 对象逐列对齐、行高 45，表格不横滚、展开按钮完整；标识在空间充足时完整显示，空间不足（如 English 文案、窄窗口）时在列内省略号截断、悬停为完整标识；行展开显示变更前 / 变更后。台账页「使用记录」的状态标签在「状态」列、撤销按钮在行末动作列。
10. 台账页「逐笔明细」：每行除员工格（花名 + 账号两行）外均为单行，日期与类型不折行，事由超长时列内省略号截断（悬停为全文），状态标签完整；1333 宽下表格不横滚。使用记录表、导入记录表与操作记录弹窗均不出现操作人列。
- [x] 实施单第 4 节回填完整。
