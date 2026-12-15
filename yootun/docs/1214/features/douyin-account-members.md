# douyin-账号成员 实施单

状态：真机验收通过（2026-12-15，需求方确认；验收见 §5，确认记录见 §9）｜ 创建：2026-12-14 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ UI demo：整体预览 [浅色](assets/douyin-account-members/ui-demo-light.png)、[深色](assets/douyin-account-members/ui-demo-dark.png)；分画板小图（明暗各一张）见 §6 各界面小节 ｜ tools 分支：`feat/douyin-account-members`（基于 `yootun`）｜ yootun-agent 分支：`feat/douyin-account-members`（基于 `main`）

## 0. 阅读指引与实施顺序

### 0.1 读者 → 必读

本单的读者是按工单实施的开发者与评审者。只读与自己工单相关的章节，不必通读。

| 读者 | 必读 | 工单 |
|---|---|---|
| tools.dofe.ai 开发者 | §1.1、§2 全部、§6.1–§6.3、§7.1 | W0、W1、W2 |
| yootun-agent Host 开发者 | §1.1、§2.4–§2.7、§6.4、§6.5、§7.2 | W3 |
| yootun-agent client 开发者 | §1.1、§6.6–§6.13、§6 各节引用的分画板 demo 小图、§7.2 | W4a、W4b、W4c |
| `@yootun/dsh-client-report` 开发者 | §6.10、§7.2 | W5 |
| 联调与评审 | §0.3、§1 全部、§7.3、§8、§9 | W6 |

### 0.2 工单顺序（每单独立可交付、可验证；按序推进，前一单先定义完成）

| 工单 | 仓 | 内容 | 完成定义 |
|---|---|---|---|
| W0 | tools | 修契约测试过时计数断言（建单时基线已红，见 F12）；并入本单的 tools 特性分支，不单独提交（2026-12-14 确认） | `uv run pytest tests/yootun/test_contract.py tests/yootun/test_schema_parity.py -q` 全绿，且不改任何工具 |
| W1 | tools | 迁移、`douyin_account` 增列、成员服务层、写工具 `workbench_douyin_account_member_set`、注册与计数 | §7.1「写工具」组用例通过；`tools/list` 能看到新工具 |
| W2 | tools | 读工具增键 `members`、`employee_list` 增参 `department`、总览筛选参数 `memberEmployeeId`、报表账号行 `members` 花名快照、契约文档 | §7.1「读与筛选」与「报表成员快照」两组用例通过；契约文档 §4.2 与 §4.10 同步 |
| W3 | yootun-agent | 域门放行 `hr`、domain 类型、两个 Host action、`overview.get` 增参、稳定码登记 | `pnpm --filter @yootun/dsh-workbench-mcp test`、`pnpm --filter @yootun/dsh-douyin-workbench test` 的 host 组通过 |
| W4a | yootun-agent | client 数据层：四个投影类型增 `members`、读取器、`client/members.ts` 纯函数、词典只增不删、`PromotionModal` 换自有词典键 | `pnpm --filter @yootun/dsh-douyin-workbench build` 与 `test` 通过，既有用例全绿 |
| W4b | yootun-agent | 账号成员弹层（替换负责人弹层）、工具栏入口、员工目录加载与保存流程 | client 组测试通过 |
| W4c | yootun-agent | 总览「成员」筛选与编导列、分析页成员行、保存后总览重查与筛选校准、删 `ownerName` 与旧词典键 | client 组测试通过；明暗主题与三档宽度目检通过 |
| W5 | yootun-agent | 报表共享包：「账号负责人」列换成「成员」列（编导花名加悬浮完整成员），HTML 导出同步；四处测试垫片补 `HoverCard` | `pnpm --filter @yootun/dsh-client-report test` 与三个工作台的 client 测试通过 |
| R1 | 两仓 | 独立 review 后的修复：成员写入的乐观锁补行锁并加确定性并发用例（tools）；账号名列省略、总览筛选挂载行为锁定（yootun-agent） | tools 三组 pytest 与 yootun-agent 抖音包五条命令通过；并发写入经真实 MCP 链路验证 |
| R2 | yootun-agent | 端到端联调发现并修复：工具业务错误码经路由未透出（`safeCode` 先看错误自身的通用码）；测试夹具改为连接器两类真实抛点，并用连接器真实错误类加契约锁 | 抖音包五条命令与 workbench-mcp 测试通过；两窗口并发保存在真实链路复验，后保存者见冲突提示并可重新加载 |
| W6 | 三仓 | 本地联调、测试类型门禁、lint、打包闭包校验、真机验收 | §5 两张清单全部勾选，§4 回填完整 |

W3 依赖 W2 部署到测试环境或本地 tools 实例可达；W0 与 W1、W2 同在 tools 特性分支上按序提交。

W4 原为一个工单，2026-12-14 按主控排程拆为 W4a、W4b、W4c 三个串行子工单，每个的规模与 W3、W5 相当；W4a 只做加法（保留 `ownerName`、不删词典键），结束时编译与既有测试全绿，`ownerName` 与旧词典键在 W4c 随最后一个消费方一并删除。

实施进度（每个工单验收通过后更新；提交只记分支与日期，不记提交标识）：

| 工单 | 状态 | 验收日期 | 提交 |
|---|---|---|---|
| W0 | 已验收 | 2026-12-14 | tools `feat/douyin-account-members`，2026-12-14 |
| W1 | 已验收 | 2026-12-14 | tools `feat/douyin-account-members`，2026-12-14 |
| W2 | 已验收 | 2026-12-14 | tools `feat/douyin-account-members`，2026-12-14 |
| W3 | 已验收 | 2026-12-14 | yootun-agent `feat/douyin-account-members`，2026-12-14 |
| W4a | 已验收 | 2026-12-14 | yootun-agent `feat/douyin-account-members`，2026-12-14 |
| W4b | 已验收 | 2026-12-14 | yootun-agent `feat/douyin-account-members`，2026-12-14 |
| W4c | 已验收（含明暗主题与三档宽度目检） | 2026-12-14 | yootun-agent `feat/douyin-account-members`，2026-12-14 |
| W5 | 已验收 | 2026-12-14 | yootun-agent `feat/douyin-account-members`，2026-12-14 |
| R1 | 已验收 | 2026-12-14 | tools 与 yootun-agent 的 `feat/douyin-account-members`，2026-12-14 |
| R2 | 已验收 | 2026-12-14 | yootun-agent 的 `feat/douyin-account-members`，2026-12-14 |
| W6 | 开发侧联调完成，需求方真机验收通过；部署核对与发版记录见 §4、§5.1 | 2026-12-15 | tools `yootun`、yootun-agent `main` |

### 0.3 全局不变式（违反即返工）

1. 官方目录（`packages/` `vendor/` `apps/` `docs/` `scripts/` 等）零改动；本仓全部改动落在 `yootun/` 分区。
2. tools.dofe.ai 是契约唯一来源：工具名、入参、出参、错误码以 §2 为准；本仓代码、注释、测试中不出现 Workbench 工具总数量的字面量。
3. 成员一律存 `employeeId`；任何位置不把花名当作成员标识存储。花名只出现在读投影（展示）与选择器选项中。
4. 账号主理人（原 `owner`）零改动：`owner_name` / `owner_updated_by` / `owner_updated_at` 三列、索引 `ix_douyin_account_owner`、工具 `workbench_douyin_account_owner_set`、`account_payload.owner_name`、总览的 `ownerName` 入参与出参全部原样保留。
5. 发布排期表零改动：`schedule.*` 四个 action、`shootingOwner` / `editingOwner` 两个行级文本控件、排期 4 个工具及其出参不动。
6. Agent 面零改动：`dsh-managed-mcp` 的三张策略表与 `FORBIDDEN_SERVER_NAMES` 不动；本单不新增任何 `yootun_*` 工具，新工具不进普通会话。既有工具的可选参数向后兼容扩展按 parity 契约同源镜像到源域与 Agent 面，并在 tools 的 dev 基线可选参数扩展名单登记（2026-12-14 需求方确认，§9 第 14 条）。
7. 浏览器侧不持有凭证、不直连 MCP 网关；员工目录与成员写入都经本插件 Host 的同源路由。
8. 文案 locale-owned：`zh` 为键集事实源，`en` 全量同步；组件内不写死中文。
9. 不新增 `as unknown`、`any`、`@ts-ignore`、`@ts-nocheck`；`node yootun/scripts/typecheck-tests.mjs` 对改动包通过。
10. 新增测试文件按被测功能命名，并同步加入包 `test` 脚本（`node --test` 路径或 vitest `include`）。
11. 文档不写裸 commit hash，用日期或版本号。
12. 成员写操作必须带幂等键与 `expectedVersion`；幂等键经 Host 路由模板校验后才发出。
13. 实施单固定五章（§1–§5）的标题与顺序不变；本单在其前后扩展 §0 与 §6–§9，先例见 [1209 实施单](../../1209/features/im-bot-video-quota.md)。

## 1. 范围

### 1.1 已定决策（2026-12-14 与需求方确认）

| # | 事项 | 结论 |
|---|---|---|
| D1 | 账号主理人（原 `owner`） | 字段、数据、工具原样保留并定名「账号主理人」；本期界面不展示、不提供编辑；旧值不迁移到新角色 |
| D2 | 四个角色的形态 | 编导、运营、拍摄、剪辑作为账号上的四个独立新字段，不改 `owner`；值取自员工信息表，存 `employeeId` |
| D3 | 人数约束 | 编导多选，上限 5 人（当前实际 2 人）；运营、拍摄、剪辑各单选；四项均可清空；同一员工可同时担任多个角色 |
| D4 | 写入语义 | 一次提交全量替换四个角色；带乐观锁 `expectedVersion` |
| D5 | 发布排期表 | 本期不动，保持现状（行级「拍摄负责人」「剪辑负责人」仍是文本输入） |
| D6 | 报表页 | 账号表「账号负责人」列换成「成员」列：单元格显示编导花名，鼠标悬停显示编导、运营、拍摄、剪辑的花名，只做鼠标悬停、不做键盘聚焦（2026-12-14 确认）；上线前生成的旧版本报表既不显示成员列也不显示账号负责人列（2026-12-14 确认）；数据是报表生成时的快照，重新生成读取新值（2026-12-14 第二轮确认，取代最初的「隐藏该列」） |
| D7 | 可选人员范围 | 员工表 `department` 精确等于「新媒体部」；在读侧过滤；写侧不校验部门 |
| D8 | 总览排行表 | 「负责人」列换成「编导」列；悬停查看四个角色，不新增其他列 |
| D9 | 总览筛选 | 原「负责人」筛选换成一个「成员」下拉；选中某人，筛出其担任任一角色的账号 |
| D10 | 存储形态 | 账号表分列存储（编导为 JSONB 数组，其余三列为字符串），不建关联表；出现按成员挂元数据的需求时再升级（2026-12-14 确认） |
| D11 | 多选控件 | 直接用官方 `Menu` 的 `selectedIds` 多选，四个角色均不提供搜索，不新建 kit 组件；弹层内的选择复合件是插件局部场景层 |
| D12 | 幂等键 | `douyin:account_member_set:{uuid}`，键内不嵌账号；同键异参由幂等层的请求哈希判冲突 |
| D13 | 「成员」筛选的选项 | 只显示花名，不标注角色（2026-12-14 确认） |
| D14 | 英文角色名 | Director / Operator / Videographer / Editor，只用于英文界面（2026-12-14 确认） |

D7 写侧不校验部门的理由：部门是会变动的组织属性，全量替换提交会把账号上已有的调岗员工一并重提，写侧强校验会让用户改动其他角色时保存失败；调岗员工保留在账号上，只是不再出现在新增选项里。

### 1.2 侦察事实（决定方案形态；实施前无需重读）

行号为建单时位置，实施时以符号名为准。

| # | 事实 | 出处 |
|---|---|---|
| F1 | 抖音账号表 `douyin_account`（`DouyinAccountRecord`）：已有 `owner_name` / `owner_updated_by` / `owner_updated_at` 与部分索引 `ix_douyin_account_owner`；没有版本列 | tools `src/tools_dofe/models/entities.py` |
| F2 | `owner` 的读出口有三处：`account_payload.owner_name`（账号列表）、总览的账号行与目录项 `ownerName`；总览入参 `ownerName` 是叠加过滤 | tools `services/douyin_operation/{serializers,overview}.py`、`workbench/server.py` 的 `workbench_douyin_account_overview` |
| F3 | 写工具模板：工具函数 → `CamelModel` 入参 → `require_*_idempotency_key` → `execute_idempotent_mutation(operation=_op_name(…), request=payload.model_dump(by_alias=True), execute=…)` → `with_db`；服务层保持纯业务 | tools `workbench/server.py` 的 `workbench_douyin_account_owner_set`、`services/douyin_operation/ownership.py` |
| F4 | 员工表 `hr_employee`：`employee_id`（主键）、`account`（唯一）、`display_name`（必填）、`real_name`、`department`（可空自由文本）、`department_path`；没有删除工具 | tools `models/entities.py`、契约文档 §4.10 |
| F5 | `workbench_hr_employee_list(search)`：不受角色保护；不分页一次拉全量，按花名升序；出参另含角色、Key 掩码与当日可用余额 | tools `services/hr/comp_time/ledger.py` 的 `employee_list`、契约文档 §4.10 |
| F6 | 抖音 caller 的放行域是 `['douyin', 'viral']`；本插件 `WorkbenchFace.callTool` 与 `ActionToolBinding` 的 `domain` 都是 `'douyin' \| 'viral'` | `plugins/dsh-workbench-mcp/src/whitelist.ts`、`plugins/dsh-douyin-workbench/src/{workbench,route}.ts` |
| F7 | 官方 `Menu` 原生支持 `selectedIds`（多选勾选态）、`selection`、受控 `search`（过滤由调用方做）、`maxVisibleRows`、`footer`；`onSelect` 不自动关闭，关闭由调用方控制 `open`；官方先例 `packages/client/ui-plugin-market/src/client/DiscoverSection.tsx` | `packages/client/ui-primitives/src/client/Menu.tsx` |
| F8 | 路由校验器：string 缺省上限 128、trim 后空串被丢弃；integer 缺省下限 1（版本号需显式 `min: 0`）；stringArray 无 `normalizeOrder` 时不去重、空串项跳过、空数组保留为 `[]`；幂等键模板用前缀加后缀白名单校验 | `plugins/dsh-douyin-workbench/src/route.ts` 的 `validateActionArgs` |
| F9 | `passthrough` 的载荷形态是嵌套 `{ status: 'ready', data }`；`accounts.list` 是平铺 `{ status, accounts, remoteError }` | `plugins/dsh-douyin-workbench/src/handlers.ts` |
| F10 | `ACTION_SCHEMAS` 与 `ACTION_TOOL_MAP` 各 57 项，`handlers` 键顺序被测试精确锁定 | `tests/route.test.ts`、`tests/host.test.ts` |
| F11 | `REASON_KEYS: Record<StableErrorCode, DouyinLocaleKey>` 缺键即类型报错；`errors.ts` 有抖音、viral、公共三张服务端码白名单 | `src/client/format.ts`、`src/errors.ts` |
| F12 | tools 计数锁：`registry.py` 断言 Agent 46、Workbench 151；`tests/yootun/test_contract.py` 仍断言总数 195 与 Workbench 149，建单时实测失败（实际 197）；`tests/yootun/test_schema_parity.py` 断言 parity 对 164、无源能力工具 28（后者也是过时断言，派生值为 30，差额是 1209 单的两个配额工具）。W0 已于 2026-12-14 把两份测试的断言修到与 `registry.py` 一致 | tools `registry.py` 与两份测试 |
| F13 | alembic 目录内最新迁移是 `20261209_0102`（其父为 `20261207_0101`）；目录内另有一份历史合并迁移 | tools `alembic/versions/` |
| F14 | 报表共享包：详情表按 `hasOwnerColumn` 决定是否渲染负责人列，HTML 导出无条件输出该列，词典键 `report.col.owner`；测试有 4 处相关断言 | `packages/dsh-client-report/src/{report-detail,report-export}.tsx`、`tests/report-client.test.tsx` |
| F15 | 投流弹层的取消、保存中、保存三个按钮复用了 `owner.cancel` / `owner.saving` / `owner.save` 词典键 | `src/client/PromotionModal.tsx` |
| F16 | `projectAccounts` 先建本地行，再用远端行逐字段校验后覆盖；Host 侧没有引用 `client/` 目录的先例 | `src/handlers.ts` |
| F17 | 本插件 client 测试把官方 primitives 桶指向受控文件，已含 `Button` `Checkbox` `Input` `Menu` `Modal` `Tag` `Tooltip` | `tests/primitives-shim.ts`、`vitest.config.ts` |
| F18 | AI 报表账号行的「账号负责人」不是报表自己的业务字段：报表生成时把抖音账号表的 `owner_name`（账号主理人）复制进账号明细行，写进 `douyin_operation_report.result_json`，此后不随主理人变更回写；「重新生成」产生新版本时才读取当时值；该键加入之前生成的旧版本报表没有它。报表详情读取的是存储结果，不重新组装 | tools `services/douyin_operation/reports.py` 的 `build_report_data` 与 `get_report` |
| F19 | 报表详情 `get_report` 原样返回存储的 `resultJson`，不投影、不排序；抖音日报与周报的账号明细行都由 `build_report_data` 这一个函数组装（小红书、视频号各有自己的同构函数）；报表提示词模板不引用负责人字段 | tools `services/reporting/versions.py`、`services/douyin_operation/reports.py`、`config/modules/douyin_operation_report_prompt.md` |
| F20 | 官方 `HoverCard` 紧凑模式由指针进入触发（默认延迟 500ms）、移开关闭；聚焦打开只在 `inline` 模式生效，键盘聚焦不会打开。共享包与三个工作台的测试垫片都没有导出 `HoverCard`，yootun 内没有使用先例 | `packages/client/ui-primitives/src/client/HoverCard.tsx`、四个 `tests/primitives-shim.ts` |

### 1.3 做与不做

做：

- tools：`douyin_account` 增四个角色列、版本列与审计两列；新增写工具 `workbench_douyin_account_member_set`；三个读工具增 `members` 键；`workbench_hr_employee_list` 增可选入参 `department`；`workbench_douyin_account_overview` 增可选入参 `memberEmployeeId`；报表生成的账号明细行增 `members` 花名快照。
- yootun-agent Host：Workbench 域门给抖音 caller 放行 `hr` 域；新增 action `employee.list` 与 `account.member.set`；`overview.get` 增参 `memberEmployeeId`；账号列表投影带出 `members`。
- yootun-agent client：账号成员弹层（编导多选、三个单选、人员目录加载与重试、冲突重载）；总览排行表「编导」列；总览「成员」筛选与联动；分析页头部成员行；作品页工具栏入口改为「成员」。
- yootun-agent 报表共享包：账号表「账号负责人」列换成「成员」列，单元格显示编导花名，悬停显示四个角色的花名；HTML 导出同步。
- 文档：tools 契约文档 §4.2 与 §4.10 同步；本实施单 §4 回填。

不做：

- 不展示、不编辑账号主理人；不把旧 `owner_name` 迁移或匹配到任何新角色；不下线 `workbench_douyin_account_owner_set` 与 `ownerName` 相关读键与筛选参数。
- 不改发布排期表的任何字段、控件、工具与出参。
- 不给运营、拍摄、剪辑增加总览表格列；不做四角色组合筛选。
- 不新增成员变更审计记录（与主理人写入一致，只记 `members_updated_by` / `members_updated_at`；2026-12-14 确认）。
- 不在写侧强制「必须是新媒体部」；不改系统管理页、HR 工作台与角色权限模型。
- 不为本单上线前生成的旧版本报表补成员快照，也不改 `ownerName` 快照的写入；不改小红书与视频号的报表。
- 不新建 kit 组件；不改 `@yootun/dsh-client-ui-kit` 与 `@yootun/dsh-client-workbench-machines`。
- 不新增 Agent 面工具，不改 `dsh-managed-mcp`。
- 不为成员筛选建数据库索引（账号量级受导出上限约束，见 §6.2）。
- 弹层不做「有未保存修改时关闭需确认」（与现有负责人弹层一致）。

### 1.4 用户可见变化与回退

| 位置 | 改动前 | 改动后 |
|---|---|---|
| 账号作品页工具栏 | 「未设置 · 新增负责人」或「负责人名 · 编辑负责人」 | 「未设置 · 设置成员」或「已设置 · 编辑成员」 |
| 点击上述按钮 | 「账号负责人」弹层，一个文本输入 | 「账号成员」弹层，编导多选与三个单选，选项限新媒体部 |
| 账号总览排行表 | 「负责人」列 | 「编导」列（多人全部列出） |
| 账号总览筛选 | 「负责人」下拉，按主理人姓名筛 | 「成员」下拉，按担任任一角色筛 |
| 分析页头部 | 「负责人 {姓名}」一行 | 「编导 … · 运营 … · 拍摄 … · 剪辑 …」一行，只列已设置的角色 |
| AI 报表详情账号表 | 「账号负责人」列 | 「成员」列：显示编导花名，悬停显示四个角色的花名；重新生成前的旧版本报表没有该列 |
| AI 报表 HTML 导出 | 有「账号负责人」列 | 「成员」列显示四个角色的花名（导出没有悬浮） |

回退：成员数据是纯增量列，回退客户端版本后数据仍在但不显示；回退 tools 迁移会删除四个角色列与版本列（成员数据丢失），回退前须确认无人在用。客户端与 tools 可独立回退：旧客户端不调用新工具，新客户端在 tools 未升级时表现为成员弹层保存失败、总览不显示成员，不影响其余功能。

## 2. 契约增量

本章是 tools.dofe.ai 实现与 yootun-agent 消费的唯一依据。字段名、类型、上下限、错误码逐字为准；本章未写的键一律不传不收。

### 2.1 工具变更总表

| 面 | 工具名 | 变更 | 入参 | 出参 | 错误码 | 读/写 | 进普通会话 |
|---|---|---|---|---|---|---|---|
| Workbench | `workbench_douyin_account_member_set` | 新增 | `accountId`、`expectedVersion`、`directors`、`idempotencyKey` 必填；`operator`、`shooter`、`editor` 可选 | `{accountId, members}` | `ACCOUNT_NOT_FOUND` `EMPLOYEE_NOT_FOUND` `MEMBER_DUPLICATE` `MEMBER_LIMIT_EXCEEDED` `CONCURRENT_MODIFICATION` 与幂等公共码 | 写 | 否 |
| Workbench | `workbench_douyin_account_list` | 增键 | 不变 | 每个账号行增 `members` | 不变 | 读 | 否 |
| Workbench | `workbench_douyin_account_overview` | 增键增参 | 增可选 `memberEmployeeId` | `accounts[]` 每行与 `accountOptions[]` 每项增 `members` | 不变 | 读 | 否 |
| Workbench | `workbench_douyin_account_analysis` | 增键 | 不变 | `account` 增 `members`（随总览账号行投影） | 不变 | 读 | 否 |
| Workbench | `workbench_douyin_report_get` | 增键 | 不变 | 账号明细行 `accounts[]` 增 `members`（生成时的花名快照） | 不变 | 读 | 否 |
| Workbench | `workbench_hr_employee_list` | 增参 | 增可选 `department` | 不变 | 不变 | 读 | 否 |
| Workbench | `workbench_douyin_account_owner_set` | 不动 | 不变 | 不变 | 不变 | 写 | 否 |

工具命名遵循 `workbench_douyin_<source_suffix>`（契约文档 §0.1 与 §4 开头）；本工具没有 legacy 源域对应物，按 HR 无源能力批次的同款方式登记（源列为空串，自动进入 `WORKBENCH_SOURCELESS_TOOLS`）。

tools 契约文档对齐：`docs/1116/yootun-mcp.md` §4.2（抖音数据域清单与逐字定义、报表账号行 `members` 快照）、§4.10（`employee_list` 增参）、§0.1 之后的历史叙述段（待同步，W2 完成）。

### 2.2 数据模型与迁移

表 `douyin_account` 增 7 列，纯增量，不迁移既有业务数据，不动 `owner_*` 三列。

| 列 | 类型 | 可空 | 缺省 | 含义 |
|---|---|---|---|---|
| `director_employee_ids` | `JSONB` | 否 | `'[]'::jsonb` | 编导的 `employeeId` 有序列表，最多 5 项，无重复 |
| `operator_employee_id` | `VARCHAR(64)` | 是 | — | 运营的 `employeeId` |
| `shooter_employee_id` | `VARCHAR(64)` | 是 | — | 拍摄的 `employeeId` |
| `editor_employee_id` | `VARCHAR(64)` | 是 | — | 剪辑的 `employeeId` |
| `members_version` | `INTEGER` | 否 | `0` | 成员乐观锁版本，每次成功写入加 1 |
| `members_updated_by` | `VARCHAR(128)` | 是 | — | 最后修改人（沿用 `resolve_actor_account` 口径） |
| `members_updated_at` | `TIMESTAMPTZ` | 是 | — | 最后修改时间 |

迁移文件 `alembic/versions/20261214_0103_douyin_account_members.py`：`revision = "20261214_0103"`；`down_revision = "20261209_0102"`（W0 验收时 `uv run alembic heads` 输出为单一 head `20261209_0102`；W1 动手前再跑一次确认仍是单 head，变了则以实际为准）。编号若与并行分支冲突，以合入顺序靠后者改号并重定父节点。

```python
def upgrade() -> None:
    op.add_column("douyin_account", sa.Column("director_employee_ids", postgresql.JSONB(), nullable=False, server_default=sa.text("'[]'::jsonb")))
    op.add_column("douyin_account", sa.Column("operator_employee_id", sa.String(64), nullable=True))
    op.add_column("douyin_account", sa.Column("shooter_employee_id", sa.String(64), nullable=True))
    op.add_column("douyin_account", sa.Column("editor_employee_id", sa.String(64), nullable=True))
    op.add_column("douyin_account", sa.Column("members_version", sa.Integer(), nullable=False, server_default="0"))
    op.add_column("douyin_account", sa.Column("members_updated_by", sa.String(128), nullable=True))
    op.add_column("douyin_account", sa.Column("members_updated_at", sa.DateTime(timezone=True), nullable=True))
    op.create_check_constraint(
        "ck_douyin_account_director_ids",
        "douyin_account",
        "jsonb_typeof(director_employee_ids) = 'array' AND jsonb_array_length(director_employee_ids) <= 5",
    )
```

`downgrade` 只删除本约束与 7 列。实体 `DouyinAccountRecord` 同步增对应属性；CHECK 约束只在迁移里创建，`__table_args__` 不声明：表达式用 `jsonb_*` 函数，sqlite 测试基建从元数据 `create_all` 建表时无法解析，且本仓 SQLAlchemy 2.0 的 `CheckConstraint` 没有按方言分流的参数。应用层由入参模型 `maxItems` 与服务层兜底双重承担，数据库层约束由迁移在 PostgreSQL 上生效（迁移测试在临时库验证）。

四个角色列都不声明外键：数组列无法声明外键，为保持四个并行角色的对称，存在性统一由服务层的一次查询校验（§2.3 第 5 步）；员工没有删除工具，不存在悬空引用的写入路径。

不建索引：账号量级受 `TOO_MANY_ACCOUNTS` 导出上限与总览 `accountIds ≤ 200` 约束，成员筛选在小表上完成；出现可度量的性能问题再加表达式索引。

### 2.3 `workbench_douyin_account_member_set` 逐字定义

工具函数签名（沿用既有类型别名；`DouyinAccountId` 与 `DouyinIdempotencyKey` 取既有定义；`accountId` 上限随别名为 80）：

```python
def workbench_douyin_account_member_set(
    accountId: DouyinAccountId,
    expectedVersion: Annotated[int, Field(ge=0, le=2**31 - 1)],
    directors: Annotated[list[Annotated[str, Field(min_length=1, max_length=64)]], Field(max_length=5)],
    idempotencyKey: DouyinIdempotencyKey,
    operator: Annotated[str | None, Field(min_length=1, max_length=64)] = None,
    shooter: Annotated[str | None, Field(min_length=1, max_length=64)] = None,
    editor: Annotated[str | None, Field(min_length=1, max_length=64)] = None,
) -> dict[str, object]:
```

入参约束（`tools/list` 的 inputSchema 由工具签名生成；入参模型继承既有 `CamelModel`）：

- 必填：`accountId`（1–80 字符）、`expectedVersion`（0 到 2147483647 的整数）、`directors`（字符串数组，最多 5 项，每项 1–64 字符）、`idempotencyKey`（1–128 字符）。
- 可选：`operator` / `shooter` / `editor`（各为 1–64 字符串或 `null`，缺省 `null`，表示清空）。
- 四个角色位的 `employeeId` 先去首尾空白再校验长度（入参模型 `strip_whitespace`）；`tools/list` 的 inputSchema 只体现长度约束。
- 未声明的键一律拒绝：MCP 协议层按工具签名拒绝未知参数（`Unknown arguments for tool`），入参模型 `extra='forbid'` 二次兜底。schema 文本不输出 `additionalProperties`，可选参数呈 `anyOf`（字符串或 `null`）形态；本地实例 `tools/list` 已核对（§7.3）。

语义：

- 全量替换。`directors` 必填且允许空数组；三个单值角色省略或为 `null` 都表示清空。一次调用后账号的四个角色与入参完全相等。
- `expectedVersion` 必须等于账号当前的 `members_version`，从 0 起。
- 同一 `employeeId` 可以同时出现在多个角色里。
- 不校验员工部门（D7）。

服务层 `services/douyin_operation/members.py` 的 `set_account_members(db, *, input)` 按固定顺序校验，顺序即测试断言的优先级：

| 步 | 条件 | 错误码 |
|---|---|---|
| 1 | 账号不存在，或 `delete_state != 'none'` | `ACCOUNT_NOT_FOUND` |
| 2 | `directors` 去重后长度小于原长度 | `MEMBER_DUPLICATE` |
| 3 | `directors` 长度大于 5（服务层兜底；正常请求已被入参模型拦下） | `MEMBER_LIMIT_EXCEEDED` |
| 4 | 汇总四角色的全部 `employeeId`，一次 `SELECT … WHERE employee_id IN (…)`；任一缺失 | `EMPLOYEE_NOT_FOUND` |
| 5 | `record.members_version != input.expected_version` | `CONCURRENT_MODIFICATION` |

全部通过后写入四列、`members_version + 1`、`members_updated_by = resolve_actor_account(db)`、`members_updated_at = now_utc()`，提交。错误消息用英文（模型可见），不在消息里回显员工姓名。

出参：

```json
{
  "accountId": "douyin-acc-1",
  "members": {
    "version": 1,
    "directors": [{ "employeeId": "e-director-1", "displayName": "花名甲" }],
    "operator": { "employeeId": "e-operator-1", "displayName": "花名乙" },
    "shooter": null,
    "editor": null
  }
}
```

`members` 与 §2.4 的投影同形，`version` 是写入后的新版本。同键重放返回首次成功的同形结果。

### 2.4 成员投影 `members`（读工具增键）

三个读工具里的账号行统一带一个 `members` 子对象，子对象内部用驼峰键。`account_list` 的其余键保持数据库列名的下划线风格不变；`members` 作为跨工具共享的投影单元单独成对象，由同一个投影函数产出，三处不各写一遍。

```ts
// 读工具出参中的成员投影（JSON）
{
  "version": number,            // 等于 members_version，非负整数
  "directors": MemberRef[],     // 顺序等于存储顺序
  "operator": MemberRef | null,
  "shooter": MemberRef | null,
  "editor": MemberRef | null
}
// MemberRef
{ "employeeId": string, "displayName": string | null }
```

规则：

- 一律带 `members` 键，不省略。从未设置过成员的账号返回 `{"version": 0, "directors": [], "operator": null, "shooter": null, "editor": null}`。
- `displayName` 取员工表 `display_name`（花名），由读侧按 `employeeId` 批量联查；员工行缺失时为 `null`，客户端显示「未知成员」。
- 花名只是展示快照，不是标识；员工改名后下一次读取自动生效。

增键位置：

| 工具 | 位置 | 改动 |
|---|---|---|
| `workbench_douyin_account_list` | `services/douyin_operation/serializers.py` 的 `account_payload` | 增 `"members"`；花名映射由调用方批量查询后以关键字参数传入。`account_payload` 另有三处单账号调用（账号保存、会话状态上报的两个返回分支），这些响应同样带 `members` |
| `workbench_douyin_account_overview` | `services/douyin_operation/overview.py` 的账号行投影与目录项查询 | 账号行增 `members`；目录的聚合查询与 `GROUP BY` 不改，拿到账号 ID 集合后批量投影，目录项增 `members`（§6.2） |
| `workbench_douyin_account_analysis` | 复用总览账号行投影 | 自动获得；若该工具对行做了白名单式复制（建单时 `overview.py` 内有一处按 `row.get("ownerName")` 取值），同位置增 `members` |

实施时以 `grep -n "owner_name" src/tools_dofe/services/douyin_operation` 的全部命中为清单，逐处判断是否输出账号行；`reports.py` 的 `build_report_data`（AI 报表）本期不增键。

### 2.5 `workbench_hr_employee_list` 增参 `department`

```python
def workbench_hr_employee_list(
    search: str | None = None,
    department: Annotated[str | None, Field(min_length=1, max_length=128)] = None,
) -> dict[str, object]:
```

- `department` trim 后与 `HrEmployee.department` 精确相等才算命中；与 `search` 取交集。
- 不传或为 `null` 时行为与现在完全一致（HR 调休登记、系统管理页不受影响）。
- 出参不变；调用方自行做白名单投影（§6.5）。
- 抖音工作台固定传「新媒体部」。该字面量只出现在 yootun-agent 抖音插件的一个常量里（§6.4），tools 不硬编码部门名。

### 2.6 `workbench_douyin_account_overview` 增参 `memberEmployeeId`

```python
memberEmployeeId: Annotated[str | None, Field(min_length=1, max_length=64)] = None
```

- 与 `ownerName` 同为叠加过滤：显式点名的 `accountIds` 仍先做账号解析，再叠加成员条件。
- 命中条件四选一：`director_employee_ids` 包含该 ID，或 `operator_employee_id` / `shooter_employee_id` / `editor_employee_id` 等于该 ID（SQLAlchemy 对 JSONB 列用 `.contains([id])`，生成 `@>`）。
- 目录项 `accountOptions[]` 与账号排行用同一口径过滤。
- 不校验员工是否存在；员工不存在或无人挂此 ID 时返回空集。
- `workbench_douyin_hot_work_list` 与 `workbench_douyin_overview_export` 不收该参数（与它们不收 `ownerName` 的现状一致）。该入参按 parity 契约三面镜像：源域 `douyin_account_overview` 与 Agent 面 `yootun_douyin_account_overview_get` 同步增同款可选入参（做法与 `ownerName` 相同），并在 `tests/yootun/test_dev_baseline_parity.py` 的可选参数扩展名单登记。

### 2.7 错误码

| 错误码 | 新增/复用 | 触发 | 客户端处置 |
|---|---|---|---|
| `ACCOUNT_NOT_FOUND` | 复用 | 账号不存在或已墓碑 | 弹层内提示「云端还没有该账号的数据，请先完成一次采集」 |
| `EMPLOYEE_NOT_FOUND` | 复用（HR 域已有） | 任一 `employeeId` 在员工表不存在 | 提示「所选人员不存在，请重新选择」，并重载人员目录 |
| `MEMBER_DUPLICATE` | 新增 | `directors` 含重复 ID | 提示「编导中有重复人员」；正常界面不会产生 |
| `MEMBER_LIMIT_EXCEEDED` | 新增 | 编导超过 5 人 | 提示「编导最多 5 人」；正常界面不会产生 |
| `CONCURRENT_MODIFICATION` | 复用（HR 域员工、角色与调休更新已有；抖音域此前无抛出点，排期行版本失配抛 `SCHEDULE_ROW_CONFLICT`） | `expectedVersion` 与当前版本不一致；取行带行锁，版本比对与写入在同一把行锁下完成，并发保存只有先提交者成功 | 提示已被他人修改，提供「重新加载」 |
| `INVALID_IDEMPOTENCY_KEY` `IDEMPOTENCY_KEY_REQUIRED` `IDEMPOTENCY_CONFLICT` `IDEMPOTENCY_IN_PROGRESS` `IDEMPOTENCY_OUTCOME_UNKNOWN` | 复用 | 幂等层 | 沿用通用保存失败文案 |
| `VALIDATION_ERROR` | 复用 | 其他入参非法 | 通用保存失败文案 |

新增的两个码登记进 tools 契约文档的「账号成员」小节（`docs/1116/yootun-mcp.md` §4.2.1，该文档没有独立的错误码总表）与 yootun-agent 抖音插件的三张白名单（§6.5）。

### 2.8 幂等与写策略

- 幂等键模板 `douyin:account_member_set:{uuid}`。服务端校验前缀与非空后缀（`require_member_set_idempotency_key`，仿 `require_owner_set_idempotency_key`，常量 `MEMBER_SET_KEY_PREFIX` 进 `constants.py`）；Host 路由校验后缀形态（32 位小写 hex 或小写 UUID）。
- 键内不嵌账号：目标账号与全部入参进入 `execute_idempotent_mutation` 的 `request`，由请求哈希保证同键异参判 `IDEMPOTENCY_CONFLICT`。
- 风险登记为低风险同步写、不要求 `confirm`（与 `workbench_douyin_account_owner_set` 一致）；不产生模型费用，不派发 Worker。
- 不写审计表。

### 2.9 兼容与并存

- 旧客户端不调用新工具，继续读写 `owner_name`；新旧客户端并存期间 `owner_name` 与 `members` 互不影响。
- 新客户端在 tools 未升级时：成员弹层保存返回工具不可用，总览不显示成员，其余功能不受影响。
- 三个读工具只增键，旧客户端忽略未知键。

### 2.10 报表账号行的 `members` 快照

`workbench_douyin_report_get` 的出参只增键：`data.report.resultJson.data.accounts[]` 每行在 `ownerName` 旁新增 `members`。它是生成时刻的展示快照，只存花名文本，不含员工 ID 与版本号（报表只读，不用于编辑）。

```json
"members": {
  "directors": ["花名甲", "花名乙"],
  "operator": "花名丙",
  "shooter": null,
  "editor": null
}
```

| 项 | 规则 |
|---|---|
| 来源 | 报表生成时对全部有效账号做一次批量成员投影，取每个角色的花名 |
| 未设置成员的账号 | `directors` 为空数组，三个单值为 `null` |
| 花名取不到 | 该位置为 `null`（`directors` 数组里允许 `null` 元素），客户端显示「未知成员」 |
| 生命周期 | 写入后不随账号成员变更回写；「重新生成」产生的新版本读取生成当时值；每个报表版本各自一份快照 |
| 读取 | `get_report` 原样返回 `resultJson`，不投影、不排序 |
| `ownerName` | 继续按原逻辑写入，不动 |
| 旧版本报表 | 本单上线前生成的版本没有 `members` 键，不补数据；客户端对这类版本不渲染成员列 |
| 模型输入 | 账号行如进入模型输入则随之带 `members`；提示词模板不引用负责人字段，不改提示词 |

## 3. 影响面

速查表对应行：「新增 `workbench_<domain>_*` 工具」「工具兼容变更（加可选参数、加返回字段）」「纯 UI / 本地设备能力」；新域不需要（`hr` 域已存在，只是给抖音 caller 放行）。"不改"也列出并给依据。

### 3.1 tools.dofe.ai（分支 `feat/douyin-account-members`）

| 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|
| `tests/yootun/test_contract.py`、`tests/yootun/test_schema_parity.py` | W0：把过时计数断言修到与 `registry.py` 一致（已完成，2026-12-14）；W1：新增写工具后按 §6.3 的表同步 | 是 | F12；不修基线则本单的测试无法验证 |
| `tests/yootun/` 另 5 个含工具计数的测试文件 | W1：把过时计数同步到实际值（建单时已红） | 是 | 全目录全绿是 W1 的完成定义 |
| `tests/douyin_operation/test_report_member_snapshot.py`（新） | 报表账号行 `members` 快照 | 是 | §7.1 |
| `alembic/versions/20261214_0103_douyin_account_members.py`（新） | §2.2 迁移 | 是 | 纯增量列 |
| `src/tools_dofe/models/entities.py` | `DouyinAccountRecord` 增 7 个属性与 `CheckConstraint` | 是 | 与迁移一致 |
| `src/tools_dofe/services/douyin_operation/constants.py` | 增 `MEMBER_DIRECTOR_MAX = 5`、`MEMBER_SET_KEY_PREFIX` | 是 | 上限与键模板单一来源 |
| `src/tools_dofe/services/douyin_operation/schemas.py` | 增 `DouyinAccountMemberSetInput` | 是 | §2.3 |
| `src/tools_dofe/mcp/domains/douyin_operation/schemas.py`、`server.py` | `DouyinAccountOverviewInput` 增 `member_employee_id`；源域 `douyin_account_overview` 签名同步增 `memberEmployeeId`（parity 镜像） | 是 | §2.6 |
| `src/tools_dofe/mcp/domains/yootun/agent/server.py` | Agent 面 `yootun_douyin_account_overview_get` 同步增 `memberEmployeeId`（parity 镜像） | 是 | §2.6 |
| `src/tools_dofe/services/douyin_operation/common.py` | 增 `require_member_set_idempotency_key` | 是 | §2.8 |
| `src/tools_dofe/services/douyin_operation/members.py`（新） | `set_account_members`、`project_members`、批量花名查询、成员筛选条件 | 是 | 业务逻辑独立成模块，便于单测 |
| `src/tools_dofe/services/douyin_operation/serializers.py` | `account_payload` 增 `members`，调用点同步 | 是 | §2.4 |
| `src/tools_dofe/services/douyin_operation/overview.py` | 账号解析、账号行、目录项增成员 | 是 | §2.4、§2.6 |
| `src/tools_dofe/services/douyin_operation/reports.py` | `build_report_data` 的账号明细行增 `members` 花名快照（循环外一次批量投影） | 是 | §2.10、§6.10 |
| `src/tools_dofe/services/hr/comp_time/ledger.py` | `employee_list` 增 `department` 条件 | 是 | §2.5 |
| `HrEmployeeListInput` 定义处（实施时 `grep -rn "class HrEmployeeListInput"`） | 增 `department` 可选字段 | 是 | §2.5 |
| `src/tools_dofe/mcp/domains/yootun/workbench/server.py` | 写工具函数、注册与导出映射；总览与员工目录两个工具增参 | 是 | 工具入口 |
| `tests/yootun/test_dev_baseline_parity.py` | 可选参数扩展名单登记 `douyin_account_overview` 的 `memberEmployeeId` | 是 | dev 基线红线对既有工具新增可选参数的登记通道 |
| `src/tools_dofe/mcp/domains/yootun/registry.py` | `WORKBENCH_TOOLS` 增一项（紧跟 `workbench_douyin_account_owner_set`，源为空串）；风险表增一行；末尾断言 151 → 152 | 是 | 注册与计数 |
| `src/tools_dofe/mcp/domains/yootun/policies.py` | 写工具策略清单增一行 | 是 | 写策略 |
| `docs/1116/yootun-mcp.md` | §0.1 之后的历史叙述、§4.2（含报表账号行 `members`）、§4.10、§6.4 | 是 | 契约文档同步 |
| `tests/yootun/test_workbench_douyin_account_members.py`（新） | 写工具、读投影、筛选、员工目录部门过滤、报表成员快照 | 是 | §7.1 |
| `src/tools_dofe/services/douyin_operation/ownership.py`、排期相关模块、`services/hr/admin/`、小红书与视频号的 `reports.py` | 不改 | 否 | D1、D5、D6 |
| docker-helm.dofe.ai `runtime/mcp-gateway/route-registry.yml`、`nginx/`、`docker-compose.yml` | 不改 | 否 | 同 URL、同域，无新队列 / env / 路由 |

### 3.2 yootun-agent（分支 `feat/douyin-account-members`）

| 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|
| `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` | `CALLER_DOMAINS['douyin-workbench']` 改为 `['douyin', 'viral', 'hr']` | 是 | §2.5 的 `workbench_hr_*` 需经抖音 caller 可达 |
| `yootun/plugins/dsh-workbench-mcp/tests/workbench-mcp.test.ts` | 更新抖音 caller 的域断言；补「可达员工目录、hr 域放行的是域不是工具」的说明性断言 | 是 | 域门变更需要测试 |
| `yootun/docs/cross-repo-sync.md` | §2.1 的 `CALLER_DOMAINS` 示例中抖音 caller 的域同步为 `['douyin', 'viral', 'hr']` | 是 | 域门变更的文档伴随更新 |
| `yootun/plugins/dsh-douyin-workbench/src/workbench.ts` | `WorkbenchFace.callTool` 的 `domain` 增 `'hr'` | 是 | F6 |
| `yootun/plugins/dsh-douyin-workbench/src/route.ts` | `ActionToolBinding` 的 `domain` 增 `'hr'`；`ACTION_SCHEMAS` 与 `ACTION_TOOL_MAP` 各增 2 项；`overview.get` 增 `memberEmployeeId` | 是 | §6.5 |
| `yootun/plugins/dsh-douyin-workbench/src/members.ts`（新） | `MEMBER_DEPARTMENT` 常量、Host 侧成员与员工目录的读取校验 | 是 | wire 边界校验；部门字面量唯一出现处 |
| `yootun/plugins/dsh-douyin-workbench/src/handlers.ts` | `projectAccounts` 增 `members`；新增 `employee.list` 与 `account.member.set` 两个 handler；`overview.get` 的键表增 `memberEmployeeId` | 是 | §6.5 |
| `yootun/plugins/dsh-douyin-workbench/src/errors.ts` | 抖音码白名单增 `EMPLOYEE_NOT_FOUND` `MEMBER_DUPLICATE` `MEMBER_LIMIT_EXCEEDED`；公共码白名单增 `CONCURRENT_MODIFICATION` | 是 | §2.7 |
| `yootun/plugins/dsh-douyin-workbench/src/errors.ts`（`safeCode`） | 先读错误 `payload` 里的服务端业务码，再看错误自身的码：连接器对工具业务失败抛出的 `WorkbenchMcpError` 自身码是通用码 `workbench_call_failed`，业务码在 `payload.error.code`；此前先看自身码，业务码永远透不出（既有缺陷，界面联调发现） | 是（联调修复） | §6.13 第 11 条 |
| `yootun/plugins/dsh-douyin-workbench/src/client/format.ts` | `REASON_KEYS` 增四个新码的词条键 | 是 | F11 缺键即类型报错 |
| `yootun/plugins/dsh-douyin-workbench/src/client/schema.ts` | 成员与员工选项类型、读取器；`AccountRow` `CatalogEntry` `OverviewAccountRow` `AnalysisData.account` 增 `members`、删 `ownerName` | 是 | §6.6 |
| `yootun/plugins/dsh-douyin-workbench/src/client/members.ts`（新） | 纯函数：成员工具、筛选选项、成员行文案的拼接 | 是 | 可单测、无 React 依赖 |
| `yootun/plugins/dsh-douyin-workbench/src/client/workbench-ui.ts`、`OverviewPage.tsx` | `OverviewFilters.ownerName` 改为 `memberEmployeeId`；筛选、联动、编导列 | 是 | §6.7、§6.9 |
| `yootun/plugins/dsh-douyin-workbench/src/client/MembersModal.tsx`（新） | 账号成员弹层（含编导多选复合件） | 是 | §6.8 |
| `yootun/plugins/dsh-douyin-workbench/src/client/OwnerModal.tsx` | 删除 | 是 | 被 `MembersModal` 取代 |
| `yootun/plugins/dsh-douyin-workbench/src/client/use-workbench-modals.ts` | 负责人弹层状态与保存流程替换为成员弹层；员工目录加载；保存后筛选校准 | 是 | §6.8 |
| `yootun/plugins/dsh-douyin-workbench/src/client/flows.ts`、`use-workbench-page.tsx` | `refreshAccounts` 改为返回最新目录行（刷新后同步读取，不依赖渲染提交时机）；flows 的 deps 类型随之放宽 | 是 | 冲突重载与 §6.7 第 4 步都要读刷新后的目录 |
| `yootun/plugins/dsh-douyin-workbench/src/client/WorkbenchPage.tsx`、`WorksPanel.tsx`、`AnalysisPage.tsx` | 入口改为「成员」；分析页成员行 | 是 | §6.9 |
| `yootun/plugins/dsh-douyin-workbench/src/client/PromotionModal.tsx` | 三处借用 `owner.*` 的词典键换成投流弹层自有键 | 是 | F15；`owner.*` 键随旧弹层删除 |
| `yootun/plugins/dsh-douyin-workbench/src/client/locales.ts` | §6.11 的增、改、删 | 是 | 文案 locale-owned |
| `yootun/plugins/dsh-douyin-workbench/src/client/workbench.module.css` | 编导列单元格、成员复合件的局部样式 | 是 | 只用官方 token 与 kit 语义变量 |
| `yootun/plugins/dsh-douyin-workbench/tests/route.test.ts`、`tests/host.test.ts`、`tests/d2.test.ts` | 数量与顺序断言 57 → 59；成员投影；新 action 校验 | 是 | §7.2 |
| `yootun/plugins/dsh-douyin-workbench/tests/members.test.ts`（新）、`tests/client/members.test.tsx`（新） | handler 透传与目录白名单投影；弹层、筛选、展示的组件测试 | 是 | §7.2 |
| `yootun/plugins/dsh-douyin-workbench/tests/client/douyin-client.test.tsx`、`tests/client/douyin-parity.test.tsx` | 负责人相关断言随行为变更；修正 parity 文件头注释里不存在的「owner 组」描述 | 是 | 行为变更需同步测试 |
| `yootun/plugins/dsh-xhs-workbench/tests/client/xhs-report.test.tsx` | 一行注释同步（无成员快照的报表不渲染成员列） | 是 | 共享包列规则变更的注释伴随更新 |
| `yootun/plugins/dsh-douyin-workbench/package.json` | `test` 脚本增 `node --test tests/members.test.ts` | 是 | 测试接线门禁 |
| `yootun/packages/dsh-client-report/src/report-detail.tsx`、`report-export.ts`、`schema.ts`、`locales.ts`、`report-page.tsx`、`report.module.css` | 「账号负责人」列换成「成员」列：类型与读取器、单元格与悬浮卡、HTML 导出、词典键；`report-page.tsx` 同步注释，`report.module.css` 增成员浮层的两列样式 | 是 | §6.10 |
| `yootun/packages/dsh-client-report/tests/primitives-shim.ts`、三个工作台的 `tests/primitives-shim.ts` | 各增一行，转导出官方 `HoverCard` | 是 | 共享包引入 `HoverCard` 后测试解析需要（F20） |
| `yootun/packages/dsh-client-report/tests/report-client.test.tsx` | 负责人列相关 4 处断言改为成员列的渲染、悬浮内容、旧版本不渲染与导出 | 是 | 行为变更需同步测试 |
| `yootun/packages/dsh-client-ui-kit`、`yootun/packages/dsh-client-workbench-machines` | 不改 | 否 | D11：官方 `Menu` 已支持多选 |
| `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | 不改 | 否 | 无新插件、无依赖变化 |
| `yootun/plugins/dsh-douyin-workbench/src/route.ts` 的 `schedule.*`、`src/client/SchedulePage.tsx` | 不改 | 否 | D5 |
| `yootun/plugins/dsh-managed-mcp/**` | 不改 | 否 | 全局不变式 6 |

## 4. 状态回填

「分支」列：文档节点填目标分支（`main`），代码节点填特性分支名（规则见 [cross-repo-sync.md §5.1](../../cross-repo-sync.md#51-分支)）。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-14 | `main` | 实施单、当日索引与 UI demo 截图在需求方审查通过后提交并推送 |
| tools 合入 `yootun` | 2026-12-14 | `feat/douyin-account-members` | 含 W0 基线修复、W1、W2、R1（乐观锁补行锁）与契约文档两次补充 |
| docker-helm 部署测试环境 | 待回填 | 不涉及代码改动 | 部署日期与 `curl tools/list` 独立核对结果未记录 |
| yootun-agent 合入 `main` | 2026-12-14 | `feat/douyin-account-members` | 含 W3、W5、W4a–W4c、R1、R2（业务错误码经路由透出） |
| Windows 安装包真机验收 | 2026-12-15 | — | 需求方确认通过，清单见 §5.2 |
| 发版 | 待回填 | — | 未记录正式发版信息 |

## 5. 验收

### 5.1 开发侧自动验收

- [x] tools W0：`uv run pytest tests/yootun/test_contract.py tests/yootun/test_schema_parity.py -q` 全绿，且 diff 不含任何工具或业务代码。
- [x] tools W1/W2：`uv run pytest tests/yootun/test_workbench_douyin_account_members.py tests/yootun/test_contract.py tests/yootun/test_schema_parity.py tests/yootun/test_workbench_hr_projection.py -q` 全绿；`uv run alembic upgrade head` 与 `downgrade -1` 各走通一次。
- [x] tools 本地实例 `tools/list`：`workbench_douyin_account_member_set` 可见，入参约束与 §2.3 一致（schema 文本形态见 §2.3）；`workbench_hr_employee_list` 入参含 `department`。
- [ ] docker-helm：测试环境 `curl tools/list`，路由可达。
- [x] `pnpm --filter @yootun/dsh-workbench-mcp test`。
- [x] `pnpm --filter @yootun/dsh-douyin-workbench test` 与 `build`。
- [x] `pnpm --filter @yootun/dsh-client-report test` 与 `build`。
- [x] `node yootun/scripts/typecheck-tests.mjs --package dsh-douyin-workbench`、`--package dsh-client-report`、`--package dsh-workbench-mcp`。
- [x] `node yootun/scripts/self-test.mjs`、`node yootun/scripts/verify-plugin-runtime-bundle.mjs`、`pnpm run lint`（闭包校验在 19 个 yootun 插件包目录下逐包运行）。
- [x] 不 mock `api.ts` 的契约测试通过（§7.2 最后一条）。
- [x] 明暗主题与 640 / 880 / 1120 三档宽度目检；键盘路径（Tab 进弹层、菜单多选不关闭、Esc 关闭并回到触发按钮）。
- [ ] 实施单第 4 节回填完整。

2026-12-15 浮层补充验证：Chrome 加载总览与 AI 报表的实际页面组件，使用模拟账号数据，在 390、640、1280、1920px 窗口下检查明暗主题、短花名、长名单和「—」。两处浮层文字均与列表正文一致；1280、1920px 下距锚点右边缘均为 8px，窄屏空间不足时自动避让，未越出视口。无成员时不弹出浮层。

### 5.2 真机验收（Windows 安装包，用户执行）

2026-12-15，需求方确认 Windows 安装包真机验收通过。两处浮层字体与定位的补充验证见 §5.1，不计入本次真机结果。

前置：测试环境已部署 tools 新版本；员工表中「新媒体部」至少有 3 人（含 2 名编导人选）；抖音工作台至少有 2 个已完成过采集的账号。

- [x] 账号作品页选中账号后，工具栏按钮显示「未设置 · 设置成员」；点击打开「账号成员」弹层。
- [x] 四个角色分行显示，下拉列表不提供搜索，窗口较矮时仍可滚动选人并保存。可选项只有新媒体部员工，显示花名；其他部门与未填部门的员工不出现。
- [x] 编导选 2 人后仍可继续选；选到第 5 人后其余选项置灰，已选的可移除。
- [x] 运营、拍摄、剪辑各选 1 人，保存；弹层关闭，出现「账号成员已保存」。
- [x] 重新打开弹层，四个角色回填正确；把运营清空后保存，再打开运营为未设置。
- [x] 账号总览排行表显示「编导」列；悬停查看四个角色。只有其他成员时悬停「—」也能查看；没有成员时不显示浮层。
- [x] 总览筛选下拉为「成员」，选项只出现实际挂在账号上的人；选中某人后只剩其参与的账号，账号下拉联动收窄；清除后恢复。
- [x] 保存成员后，若当前筛选的成员已不在任何账号上，筛选自动清空并只发一次查询。
- [x] 分析页头部显示「编导 … · 运营 … · 拍摄 … · 剪辑 …」，只列已设置的角色。
- [x] AI 报表详情账号表显示「成员」列：有编导的账号显示编导花名，鼠标停在花名上出现浮层，列出编导、运营、拍摄、剪辑；没有成员的账号显示「—」。
- [x] 修改某账号的运营后，已生成的报表不变；点「重新生成」后，新版本的浮层显示新运营。
- [x] 本功能上线前生成的旧版本报表没有「成员」列，也不再显示「账号负责人」。
- [x] AI 报表 HTML 导出的「成员」列显示四个角色的花名。
- [x] 发布排期看板的拍摄负责人、剪辑负责人仍是文本输入，行为与升级前一致。
- [x] 两个窗口同时编辑同一账号的成员：后保存的窗口提示已被他人修改，点「重新加载」后看到最新成员并可再次保存。
- [x] 断网或在 tools 未升级时保存成员：弹层保持打开并提示失败，其余功能正常。
- [x] 明暗主题、窗口缩放到最窄，弹层与表格不溢出。

## 6. 详细设计

本节各界面小节的「参考 demo」链接到按画板拆出的小图（明暗各一张）。画板共五个：A 账号成员弹层、B 账号总览、C 分析页头部、D 作品页工具栏入口、E 报表成员列；文档头部的两张长图是同样五个画板的整体预览。

### 6.1 tools：成员服务层

新模块 `src/tools_dofe/services/douyin_operation/members.py`，与 `ownership.py` 并列；主理人模块零改动。骨架如下，错误消息用英文且不回显员工姓名：

```python
def set_account_members(db: Session, *, input: DouyinAccountMemberSetInput) -> dict[str, object]:
    # 行锁先于版本比对：版本检查与成员写入必须在同一把行锁下完成，
    # 否则并发请求会同时读到同一版本、双双通过检查后互相覆盖。
    record = db.scalar(
        select(DouyinAccountRecord)
        .where(DouyinAccountRecord.account_id == input.account_id)
        .with_for_update()
    )
    if record is None or record.delete_state != c.DELETE_STATE_NONE:
        raise BusinessError("The douyin account was not found.", error_code="ACCOUNT_NOT_FOUND")
    directors = list(input.directors)
    if len(set(directors)) != len(directors):
        raise BusinessError("Directors contain duplicate employees.", error_code="MEMBER_DUPLICATE")
    if len(directors) > c.MEMBER_DIRECTOR_MAX:
        raise BusinessError(
            f"Directors must contain at most {c.MEMBER_DIRECTOR_MAX} employees.",
            error_code="MEMBER_LIMIT_EXCEEDED",
        )
    employee_ids = _collect_employee_ids(directors, input.operator, input.shooter, input.editor)
    names = _display_names(db, employee_ids)
    if any(employee_id not in names for employee_id in employee_ids):
        raise BusinessError("One or more employees were not found.", error_code="EMPLOYEE_NOT_FOUND")
    if record.members_version != input.expected_version:
        raise BusinessError(
            "The account members were modified by someone else; reload and retry.",
            error_code="CONCURRENT_MODIFICATION",
        )
    record.director_employee_ids = directors
    record.operator_employee_id = input.operator
    record.shooter_employee_id = input.shooter
    record.editor_employee_id = input.editor
    record.members_version = record.members_version + 1
    record.members_updated_by = resolve_actor_account(db)
    record.members_updated_at = now_utc()
    db.commit()
    return {"accountId": record.account_id, "members": project_members_of(record, names)}
```

同模块另提供三个被读侧复用的函数：

| 函数 | 职责 |
|---|---|
| `_display_names(db, employee_ids) -> dict[str, str]` | 一次 `SELECT employee_id, display_name … WHERE employee_id IN (…)`；空集合直接返回空字典，不发查询 |
| `project_members_of(record, names) -> dict` | 单账号投影，产出 §2.4 的结构 |
| `project_members_for(db, account_ids) -> dict[str, dict]` | 按账号 ID 集合批量：查账号行与花名，返回 `account_id → members`；供总览账号行与目录项复用 |
| `member_condition(employee_id)` | 返回 §2.6 的四选一布尔条件，供账号解析与目录过滤复用 |

工具函数放在 `workbench/server.py`，紧跟 `workbench_douyin_account_owner_set`，结构逐项对齐该函数：入参模型校验 → `require_member_set_idempotency_key` → `execute_idempotent_mutation(db, operation=_op_name("workbench_douyin_account_member_set"), idempotency_key=…, request=payload.model_dump(by_alias=True), execute=lambda: members_service.set_account_members(db, input=payload))` → `with_db(...)`。`_op_name` 沿用既有函数，不为无源工具另造规则；实施时核对既有 HR 无源工具的 operation 名生成方式并保持一致。

### 6.2 tools：读投影与筛选

- `serializers.account_payload(record, *, member_names)`：增必填关键字参数 `member_names`，输出增 `"members": project_members_of(record, member_names)`。设为必填是为了让遗漏映射在类型检查暴露，而不是静默输出一堆 `displayName: null`。调用点共四处：账号列表先取记录集合，用 `member_names_for_records` 一次批量取花名后逐条序列化；账号保存与会话状态上报的两个返回分支用 `member_names_for` 取单账号花名映射。
- 总览账号行：在现有投影处增 `"members"`，花名来自同一批量查询。
- 总览目录项 `accountOptions[]`：既有聚合查询（含 `GROUP BY`）不改；拿到账号 ID 集合后用 `project_members_for` 批量投影，避免把 JSONB 列放进聚合查询。
- `_resolve_accounts(db, account_ids, *, owner_name=None, member_employee_id=None)`：增关键字参数；`member_employee_id` 非空时叠加 `stmt.where(member_condition(member_employee_id))`。
- 目录在 Python 侧的过滤：现有按 `owner_name` 过滤的位置，同时按 `project_members_for` 的结果应用成员条件，保证目录与排行口径一致。
- 分析页：该工具复用总览账号行投影，自动带 `members`；若存在按 `row.get("ownerName")` 逐键复制行的代码，同位置增 `members`。
- `employee_list(db, *, search=None, department=None)`：`department` 非空时追加 `HrEmployee.department == department`，与其余条件是 `AND`。

### 6.3 tools：注册、计数锁与契约文档

注册六处，缺一处 `tools/list` 就看不到工具或测试失败：

| 位置 | 改动 |
|---|---|
| `registry.py` 的 `WORKBENCH_TOOLS` | 在 `workbench_douyin_account_owner_set` 之后增 `"workbench_douyin_account_member_set": ""` |
| `registry.py` 风险表 | 增 `_write('workbench_douyin_account_member_set', risk=CapabilityRisk.low, confirm=False)` |
| `registry.py` 末尾断言 | `len(WORKBENCH_TOOLS) == 151` 改为 `152` |
| `registry.py` 的 `YOOTUN_MCP_TOOL_CATALOG` | `yootun-workbench` 清单紧跟 `workbench_douyin_account_owner_set` 增一行 |
| `policies.py` 写工具清单 | 紧跟 `workbench_douyin_account_owner_set` 增一行 |
| `workbench/server.py` 工具清单与导出映射 | 各增一行，位置同上 |
| `workbench/server.py` 工具函数 | §6.1 |
| `service_taxonomy.json` | `yootun.workbench-face` 的工具清单紧跟 `workbench_douyin_account_owner_set` 增一行（`test_yootun_taxonomy_assigns_every_tool_exactly_once` 要求每个工具恰归一类） |

计数锁。W0 已于 2026-12-14 完成基线修复（`uv run pytest tests/yootun/test_contract.py tests/yootun/test_schema_parity.py -q` 194 项全绿）。下表「当前」一列是 W0 之后、本单增量之前的实际值，W1 按「本单增量后」一列修改；以实际断言为准逐处核对，不凭本表数字改：

| 断言 | 当前（W0 后） | 本单增量后 | 由哪个工单改 |
|---|---|---|---|
| `registry.py` `len(WORKBENCH_TOOLS)` | 151 | 152 | W1 |
| `registry.py` `len(AGENT_TOOLS)` | 46 | 不变 | — |
| `test_contract.py` 工具总数（函数名 W0 已改为含 `197`） | 197 | 198 | W1 |
| `test_contract.py` Workbench 工具数（函数名 W0 已改为含 `151`） | 151 | 152 | W1 |
| `test_contract.py` `len(names) == 298 + 197 + 5` | `298 + 197 + 5` | `298 + 198 + 5` | W1 |
| `test_contract.py` 读写工具计数 `39 + 76` | 未红，按实际不动 | 新增的是写工具，读计数不变 | W1 核对 |
| `test_schema_parity.py` `len(WORKBENCH_SOURCELESS_TOOLS)` | 30（建单时记的 28 是过时断言） | 31 | W1 |
| `test_schema_parity.py` parity 对数 | 164 | 不变（无源工具不进 parity 对） | — |
| `test_schema_parity.py` 无源分解注释「197 = 164 + 33」 | 33（Agent 3 + Workbench 30） | 34（Agent 3 + Workbench 31），总数同步改 198 | W1 |

含数字的测试函数名随断言一起改（W0 已改过一轮：`_197_tools`、`_151_tools`、`_46_tools`），W1 再改总数与 Workbench 两处。`registry.py` 内部还有几处与工具计数相关的过时注释（Workbench 149、总数 195 之类），W1 改同文件断言时一并校正到增量后的实际值。`test_contract.py` 里有一处把无源工具集合减去 HR 工具后做集合断言的用例，W1 核对新工具是否落入该集合并同步（新工具不属媒体生成，已从该集合排除并归 `workbench-face`）。`tests/yootun/` 全目录另有 5 个文件含工具总数或 Workbench 工具数的过时断言（建单时已红），W1 一并同步到实际值。

契约文档 `docs/1116/yootun-mcp.md`：

- §0.1 之后的历史叙述段补一句：2026-12-14 起补入抖音账号成员 1 工具（Workbench 152），`workbench_hr_employee_list` 增可选入参 `department`（1214 实施单）。
- §4.2 标题的「33 个」改「34 个」，工具清单增一行，并新增「账号成员（1214 实施单）」小节，逐字照搬 §2.3、§2.4、§2.6、§2.7；入参按 `tools/list` 的实际形态描述（§2.3）。
- §4.10 的 `workbench_hr_employee_list` 行补 `department` 入参说明。
- §6.4 错误模型增 `MEMBER_DUPLICATE`、`MEMBER_LIMIT_EXCEEDED`。

### 6.4 yootun-agent：域门与类型

`yootun/plugins/dsh-workbench-mcp/src/whitelist.ts`：

```ts
'douyin-workbench': ['douyin', 'viral', 'hr'],
```

域级放行意味着抖音 Host 在连接器层可以调用所有 `workbench_hr_*`，但只有登记了 handler 的工具才可达（浏览器无法构造工具名，跨仓流程第二节）。本单只登记 `workbench_hr_employee_list` 一个 handler；员工读详情与写操作在服务端另有 `sysmgmt` 角色保护。测试里补一条注释说明这一点，并断言 `isAllowedFor('douyin-workbench', 'workbench_hr_employee_list') === true`、`isAllowedFor('douyin-workbench', 'workbench_wx_account_list') === false`（其他域仍不可达）。

类型扩展两处：`src/workbench.ts` 的 `WorkbenchFace.callTool` 的 `domain` 改为 `'douyin' | 'viral' | 'hr'`；`src/route.ts` 的 `ActionToolBinding` 的 `domain` 同改。

部门常量在逻辑代码中只出现一次，放在新模块 `src/members.ts`（词典 `member.notInDirectory` 与 `member.directoryEmpty` 两条用户可见文案含部门名，属 locale-owned 文案事实源，不参与该对账；`tests/source-conventions.test.ts` 据此排除 `client/locales.ts`）：

```ts
/** 账号成员可选人员的部门：与员工表 department 精确相等（需求方 2026-12-14 确认）。 */
export const MEMBER_DEPARTMENT = '新媒体部'
```

### 6.5 Host action 增量

三张表（`ACTION_SCHEMAS`、`ACTION_TOOL_MAP`、`handlers`）的新增项都紧跟 `account.owner.set`，顺序固定为先 `employee.list` 后 `account.member.set`；`host.test.ts` 按键顺序精确比对。

`ACTION_SCHEMAS`：

```ts
'employee.list': { fields: {} },
'account.member.set': {
  required: ['accountId', 'expectedVersion', 'directors', 'idempotencyKey'],
  idempotency: { idempotencyKey: { segment: 'douyin:account_member_set' } },
  fields: { accountId: 'string', expectedVersion: 'integer', directors: 'stringArray', operator: 'string', shooter: 'string', editor: 'string', idempotencyKey: 'string' },
  limits: { accountId: 128, operator: 64, shooter: 64, editor: 64 },
  arrays: { directors: { maxItems: 5, itemMax: 64 } },
  ranges: { expectedVersion: { min: 0, max: Number.MAX_SAFE_INTEGER } },
},
```

要点：`expectedVersion` 必须显式 `min: 0`（校验器对 integer 的缺省下限是 1，F8）；`directors` 允许空数组（校验器保留 `[]`）；三个单值角色传空串时被校验器丢弃，等价于清空，与全量替换语义一致；`directors` 的重复项校验器不去重，由服务层判 `MEMBER_DUPLICATE`，界面不会产生重复。

`ACTION_TOOL_MAP`：

```ts
'employee.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_employee_list'] },
'account.member.set': { kind: 'remote', domain: 'douyin', tools: ['workbench_douyin_account_member_set'] },
```

`overview.get` 的 schema 增 `memberEmployeeId: 'string'`，`limits` 增 `memberEmployeeId: 64`；handler 的 `definedArgs` 键表增 `'memberEmployeeId'`。

`src/members.ts` 的读取函数（Host 侧 wire 校验，无 React 与 Node 依赖）：

```ts
export interface HostMemberRef { employeeId: string; displayName: string | null }
export interface HostMembers {
  version: number
  directors: HostMemberRef[]
  operator: HostMemberRef | null
  shooter: HostMemberRef | null
  editor: HostMemberRef | null
}
/** 校验并投影一个 members 对象；结构不符返回 null（读路径降级为「无成员数据」，不抛错）。 */
export function readMembersPayload(value: unknown): HostMembers | null
/** 员工目录白名单投影：只保留 employeeId / displayName / account / department，缺 employeeId 的行丢弃。 */
export function readEmployeeOptions(payload: unknown): EmployeeOption[]
```

`readMembersPayload` 的规则：`version` 是非负安全整数；`directors` 是数组且每项满足 `employeeId` 为非空字符串、`displayName` 为字符串或 `null`；三个单值项满足同形或为 `null`；任一不符整体返回 `null`。`readEmployeeOptions` 只读 `payload.items`，保持服务端顺序，角色、Key 掩码、可用余额、实名、部门路径等键一律不进入返回值。

handlers：

```ts
'employee.list': async (_args, signal) => {
  const outcome = await deps.callTool('workbench_hr_employee_list', { department: MEMBER_DEPARTMENT }, signal)
  return { status: 'ready', employees: readEmployeeOptions(outcome.structuredContent) }
},

'account.member.set': async (args, signal) => passthrough('workbench_douyin_account_member_set', {
  accountId: await resolveAccountAlias(asString(args, 'accountId'), deps.root),
  expectedVersion: args.expectedVersion as number,
  directors: Array.isArray(args.directors) ? args.directors : [],
  ...(args.operator !== undefined ? { operator: args.operator } : {}),
  ...(args.shooter !== undefined ? { shooter: args.shooter } : {}),
  ...(args.editor !== undefined ? { editor: args.editor } : {}),
  idempotencyKey: asString(args, 'idempotencyKey'),
}, signal),
```

成功响应形态（Host 与页面读取器按同一约定实现，见 [plugin-ui-ux-standard.md](../../plugin-ui-ux-standard.md) 8.5）：

| action | 形态 |
|---|---|
| `employee.list` | 平铺：`{ status: 'ready', employees: EmployeeOption[] }`（与 `accounts.list` 同款） |
| `account.member.set` | 嵌套：`{ status: 'ready', data: { accountId, members } }`（经 `passthrough`） |
| `accounts.list` | 不变，账号行多一个 `members: HostMembers \| null` |
| `overview.get` | 不变，`overview.accounts[]` 与 `overview.accountOptions[]` 每项多 `members` |

`projectAccounts` 增 `members`：本地行初始化为 `null`；远端行取 `readMembersPayload(row.members)`；合并时远端覆盖本地，与 `ownerName` 同口径。`ownerName` 的投影保留不动。

### 6.6 client：类型与读取器

`src/client/schema.ts`（client 不信任 wire，读取规则与 Host 侧一致但各自实现；Host 没有引用 `client/` 目录的先例，F16）：

```ts
export interface MemberRef { employeeId: string; displayName: string | null }
export interface AccountMembers {
  version: number
  directors: MemberRef[]
  operator: MemberRef | null
  shooter: MemberRef | null
  editor: MemberRef | null
}
export interface EmployeeOption { employeeId: string; displayName: string; account: string | null; department: string | null }

/** 与 Host 侧 readMembersPayload 同规则；结构不符返回 null。 */
export function readMembers(value: unknown): AccountMembers | null
/** 读 employee.list 响应的 employees 数组。 */
export function readEmployeeOptions(payload: Record<string, unknown>): EmployeeOption[]
```

四个投影类型同步改：`AccountRow`、`CatalogEntry`、`OverviewAccountRow`、`AnalysisData.account` 删除 `ownerName`、新增 `members: AccountMembers | null`；对应读取器在原 `ownerName: textOf(record.ownerName)` 的位置改为 `members: readMembers(record.members)`。`ownerName` 在 client 侧不再有任何消费者。

`src/client/members.ts`（新，纯函数，无 React 与 DOM 依赖，`node --test` 可测）：

| 函数 | 行为 |
|---|---|
| `DIRECTOR_MAX = 5` | 与 tools `MEMBER_DIRECTOR_MAX`、路由 `maxItems` 同值；测试断言三者一致（见 §7.2） |
| `hasAnyMember(members)` | 四个角色任一非空 |
| `memberIdsOf(members)` | 四个角色全部 `employeeId` 去重后的列表 |
| `accountInMemberScope(members, employeeId)` | `memberIdsOf` 是否包含该 ID |
| `memberOptionsOf(catalog)` | 目录中全部账号的成员去重，按花名排序（沿用现有负责人选项的中文排序口径），花名为空的排最后并以 `employeeId` 作标签 |
| `draftOf(members)` | 转弹层草稿 `{ directors: string[], operator, shooter, editor }`；`members` 为 `null` 时四项皆空 |
| `isSameDraft(a, b)` | 忽略键顺序的相等比较；`directors` 按顺序比较 |
| `roleLinesOf(members)` | 返回已设置的角色列表 `[{ role, names: string[] }]`，顺序固定为编导、运营、拍摄、剪辑；花名为空的位置由调用方替换为「未知成员」 |

### 6.7 client：总览筛选与联动

参考 demo：[画板 B 账号总览 · 浅色](assets/douyin-account-members/demo-b-overview-light.png) / [深色](assets/douyin-account-members/demo-b-overview-dark.png)（「成员」下拉及其展开菜单、筛选 chips、排行表「编导」列）。

- `OverviewFilters.ownerName: string` 改为 `memberEmployeeId: string`，`DEFAULT_OVERVIEW_FILTERS` 同步改键。`workbench-ui.ts` 的 action 类型引用 `OverviewFilters`，无需改结构。
- `buildArgs`：`memberEmployeeId` 非空且出现在当前成员选项里时才传；否则不传（等同「全部」）。服务端对未知 ID 返回空集，直接透传会让页面空白。
- 成员选项来自总览响应的目录：`memberOptionsOf(data?.catalog ?? [])`。不额外请求员工目录：选项只出现实际挂在账号上的人，调离新媒体部的人仍可被筛到。选项只显示花名，不标注角色（D13）。
- 目录作用域：`filters.memberEmployeeId !== ''` 时，账号下拉只列 `accountInMemberScope(item.members, filters.memberEmployeeId)` 为真的账号。
- 下拉用 kit `FilterMenu`，可访问名称 `overview.filter.member`，关闭态文字为「全部」或所选花名，「全部」恒首。
- 切换成员时的联动：当前选中账号仍在新成员范围内则保留，否则清空账号选择；清除成员 chip 同时清空账号选择。与现有负责人联动同构，只换判定函数。
- chip：`overview.chip.member`。
- 目录不完整时筛选禁用，规则不变。

保存成员成功后的处理顺序固定：

1. 关闭弹层，toast「账号成员已保存」。
2. `await refreshAccounts()` 刷新账号列表（作品页入口文案依赖它）。该函数返回刷新得到的目录行，失败返回 `null`；刷新后的目录以这个同步返回值为准，不读 state 或 ref——渲染提交时机由调度器决定，`await` 之后读到的可能是旧目录。
3. 让账号总览重查一次：新增 reducer 字段 `overviewRefreshSeq` 与 action `overviewInvalidate`，`saveMembers` 成功后派发；`OverviewPage` 的加载 effect 依赖该序号。原因：编导列直接显示在总览表里，而总览数据来自 `overview.get`，不随账号列表刷新；现有负责人保存流程只在筛选被校准改写时才间接触发重查，编导列会停留在旧值。
4. 筛选校准：用第 2 步返回的目录行判断——当前筛选成员已无人挂载则清空；已选账号不在目录或不在该成员范围则清空账号选择；本次保存的账号在新成员包含当前筛选成员时保留。返回 `null`（刷新失败）时跳过校准，避免基于陈旧目录误清空用户的筛选；第 3 步的总览重查照常触发。校准规则写成 `client/members.ts` 的纯函数 `calibrateMemberFilters(previous, accounts)`，便于单测；只收保存前的筛选态与刷新后的目录行两个入参——已选账号是否保留只取决于刷新后该账号行自身的成员，不需要再传本次保存的账号 ID。

### 6.8 client：账号成员弹层

参考 demo：[画板 A 账号成员弹层 · 浅色](assets/douyin-account-members/demo-a-members-modal-light.png) / [深色](assets/douyin-account-members/demo-a-members-modal-dark.png)（自上而下：弹层主图、「添加编导」多选菜单、已满 5 人、已选但已调离新媒体部、三个异常状态卡）。

新文件 `src/client/MembersModal.tsx`，删除 `OwnerModal.tsx`。`use-workbench-modals.ts` 里 `ownerModal` / `ownerSaving` / `saveOwner` 整体替换，接口如下：

```ts
export type MemberSaveFailure =
  kind: 'conflict'
} | {
  kind: 'error'
  code: string
}

export interface MembersModalProps {
  t: Translate
  modal: { accountId: string; accountName: string; members: AccountMembers | null }
  employees: EmployeeOption[]
  employeesState: 'loading' | 'ready' | 'error'
  onRetryEmployees(): void
  saving: boolean
  onConfirm: (input: { draft: MemberDraft; expectedVersion: number }) => Promise<MemberSaveFailure | null>
  /** 冲突后由页面重拉账号列表并更新 modal.members；失败返回 false。 */
  onReload: () => Promise<boolean>
  onClose(): void
}
```

组件结构（自上而下；2026-12-15 需求方确认改版，见 §9 第 18 条）：

```text
Modal（标题「账号成员」，宽度上限 680px，小屏收窄，内容区可滚动，页脚始终可见）
├─ 账号名称：只读 Input
├─ 编导行：label + hint「最多 5 人」
│    ├─ 选择框：outline 按钮内已选花名「、」连接（空时「未设置」）+ 尾部下拉箭头
│    │    （aria-haspopup="menu"；官方 Menu portal 渲染不被弹层裁切；桌面收半宽
│    │     316px 左对齐、窄屏 min(316px, 100%) 占满行；展开菜单经局部 listClassName
│    │     严格与选择框同宽，长花名由菜单行省略号承接，最多 9 行可视、长列表滚动；
│    │     无搜索）
│    ├─ 已选区：每个已选一个官方 Tag，内含「移除 {花名}」按钮；不在目录中的已选项带提示
│    └─ 菜单为 selectedIds 多选（勾选态、选中不关闭）
├─ 运营行：选择框（官方 Menu 单选，首项「未设置」；同款箭头、portal、无搜索）
├─ 拍摄行：同上
├─ 剪辑行：同上
├─ 目录状态区：加载中文案 / 失败时 DataState error + 重试 / 空目录提示
└─ 错误区：role="alert"（保存失败；冲突时另带「重新加载」按钮）
页脚：取消（ghost sm，左，`member.cancel`） · 保存（primary sm，右，`member.save`；保存中 disabled + aria-busy + 「保存中…」，`member.saving`）
```

行为规则：

- 打开弹层时拉一次员工目录（`employee.list`），带序号守卫，迟到响应丢弃；每次打开都重新拉取，不缓存，保证新入职与调岗即时可见。
- 草稿初值 `draftOf(modal.members)`，`expectedVersion` 取 `modal.members?.version ?? 0`。
- 编导达到 5 人：菜单首行显示一条说明「已达上限 5 人，移除后可再添加」，未选项置灰；已选项仍可移除。编导选择框保持可点，让用户能看到为什么选不了。
- 单选的当前值不在目录中（调岗）：关闭态仍显示该花名并带「不在新媒体部人员目录中」提示；选其他项即替换，「未设置」即清空。
- 保存按钮禁用条件：保存中、目录未就绪、草稿与初值相同、冲突重载后仍读不到当前成员。
- 提交：`onConfirm({ draft, expectedVersion })`。返回 `null` 由页面关闭弹层；返回 `{ kind: 'error', code }` 就地显示文案并保留草稿；返回 `{ kind: 'conflict' }` 显示冲突提示与「重新加载」。
- 「重新加载」调 `onReload`：成功则用最新 `members` 重置草稿与版本；失败显示「重新加载失败，请稍后重试」；账号已不在列表时提示并关闭弹层。
- Esc 与遮罩在保存中不关闭；关闭后焦点回到触发按钮（官方 Modal 承担）。打开时员工目录必在加载，编导选择框禁用而不可聚焦，初始焦点交给官方 Modal 的默认行为（弹层内第一个可聚焦元素）；不在目录就绪后抢焦点。
- 四个选择框以角色名作可访问名称（`aria-label`），按钮内文字为当前值；重载失败时冲突文案与「重新加载失败…」同屏，「重新加载」可再试。页面挂载带 `key={accountId}`，切换账号必重挂载。
- 不做未保存修改的关闭确认（§1.3）。

`saveMembers`（`use-workbench-modals.ts`）：

```ts
await hostAction('account.member.set', {
  accountId,
  expectedVersion,
  directors: draft.directors,
  ...(draft.operator !== null ? { operator: draft.operator } : {}),
  ...(draft.shooter !== null ? { shooter: draft.shooter } : {}),
  ...(draft.editor !== null ? { editor: draft.editor } : {}),
  idempotencyKey: `douyin:account_member_set:${attemptId()}`,
})
```

`catch` 里把 `error.message` 为 `CONCURRENT_MODIFICATION` 的归一为 `{ kind: 'conflict' }`，其余为 `{ kind: 'error', code }`。成功后按 §6.7 的四步收尾。

### 6.9 client：展示位

参考 demo：[画板 B 账号总览 · 浅色](assets/douyin-account-members/demo-b-overview-light.png) / [深色](assets/douyin-account-members/demo-b-overview-dark.png)（总览排行表「编导」列）；[画板 C 分析页头部 · 浅色](assets/douyin-account-members/demo-c-analysis-head-light.png) / [深色](assets/douyin-account-members/demo-c-analysis-head-dark.png)（分析页头部成员行）；[画板 D 工具栏入口 · 浅色](assets/douyin-account-members/demo-d-toolbar-entry-light.png) / [深色](assets/douyin-account-members/demo-d-toolbar-entry-dark.png)（作品页工具栏入口的改动前后对比）。

| 位置 | 改动 |
|---|---|
| 总览排行表 | 删「负责人」列，原位置放「编导」列：`directors` 的花名用「、」连接；为空显示「—」；单元格最大宽度 160px，超出省略（`.directorCell` 声明 `display: inline-block` 与 `white-space: nowrap`，`tests/source-conventions.test.ts` 以源文本断言守住）。悬浮卡与 AI 报表成员列同构（2026-12-15 需求方确认，§9 第 19 条）：编导花名文本外包官方 `HoverCard`（`surface="theme"`，非截断也可悬停），浮层固定编导/运营/拍摄/剪辑四行、未设置的角色显示「未设置」；无编导但有其他角色时锚文本「—」仍可悬停查看；四个角色全部为空或无成员数据（null）不挂浮层。原有表格交互不变 |
| 分析页头部 | 原「负责人 {姓名}」一行改为成员行：`roleLinesOf` 的结果按「编导 张三、李四 · 运营 王五」拼接，只列已设置的角色；四项全空时不渲染该行 |
| 作品页工具栏入口 | 文案：`hasAnyMember(selectedAccount.members)` 为真显示「编辑成员」，否则「未设置 · 设置成员」；未选中账号时禁用，规则不变 |
| 账号侧栏 | 不改 |

`WorksPanel` 的 props 把 `account: AccountRow` 原样传入即可，不新增 props。

### 6.10 报表账号表：「账号负责人」列换成「成员」列

参考 demo：[画板 E 报表成员列 · 浅色](assets/douyin-account-members/demo-e-report-members-light.png) / [深色](assets/douyin-account-members/demo-e-report-members-dark.png)（自上而下：新版本报表与悬浮卡、旧版本报表、HTML 导出）。

数据来源（F18）：现有「账号负责人」是抖音账号表 `owner_name`（账号主理人）在报表生成时刻的快照，写进 `douyin_operation_report.result_json`，此后不随主理人变更回写；「重新生成」产生新版本时才读取当时值。成员列沿用同一套快照机制，契约见 §2.10：生成时存四个角色的花名，重新生成读取新值；`ownerName` 键继续写入，不动。

#### 6.10.1 服务端（tools）

`services/douyin_operation/reports.py` 的 `build_report_data`：在账号循环之前对全部有效账号做一次批量投影，循环内只搬运字段，不在循环里查库。

```python
members_by_account = members_service.project_members_for(
    db, [account.account_id for account in accounts]
)
...
for account in accounts:
    ...
    snapshot = members_by_account.get(account_id) or {}
    account_rows.append(
        {
            "accountId": account_id,
            "nickname": account.nickname,
            "ownerName": account.owner_name,
            "members": {
                "directors": [item.get("displayName") for item in snapshot.get("directors", [])],
                "operator": _member_display_name(snapshot.get("operator")),
                "shooter": _member_display_name(snapshot.get("shooter")),
                "editor": _member_display_name(snapshot.get("editor")),
            },
            ...
        }
    )
```

`_member_display_name(item)`：`item` 为 `None` 时返回 `None`，否则返回 `item.get("displayName")`（可能为 `None`）。只改抖音的 `build_report_data`；小红书与视频号的同构函数不动。

#### 6.10.2 共享包读取（`@yootun/dsh-client-report`）

```ts
export interface ReportMembers {
  directors: (string | null)[]
  operator: string | null
  shooter: string | null
  editor: string | null
}
```

- `ReportAccountRow` 删除 `ownerName`，新增 `members: ReportMembers | null`。读取器 `readReportMembers(value)`：`directors` 是数组且每项为字符串或 `null`，三个单值为字符串或 `null`；任一不符整体返回 `null`。
- 读取路径不变：`payload.data.report.resultJson.data.accounts[]`。
- 列的渲染规则：任一账号行 `members !== null` 才渲染「成员」列；该开关由共享包的 `hasMemberSnapshot(accounts)` 单点定义，页面表与 HTML 导出共用。全部账号行都没有 `members`（本单上线前生成的旧版本报表）时不渲染该列，旧版本的 `ownerName` 也不再显示。小红书与视频号的报表没有该键，账号表不变。
- 单元格文本：`directors` 的花名用「、」连接，`null` 位置显示「未知成员」；编导为空显示「—」。

#### 6.10.3 悬浮卡

单元格文本外包官方 `HoverCard`：`anchor` 为编导文本，`content` 为四行成员，`surface="theme"` 跟随应用明暗，其余取默认（悬停约 500ms 后出现，移开关闭）。四个角色全部为空的账号不挂悬浮卡。

账号总览「编导」列和 AI 报表「成员」列的浮层与各自列表正文使用相同的字号（12px）、行高（18px）和等宽数字。浮层以可见花名或「—」为锚点，默认在文字右侧留 8px 间距，不随单元格留白增大；空间不足时由 `HoverCard` 自动避让。

浮层固定四行，顺序为编导、运营、拍摄、剪辑；未设置的角色显示「未设置」：

```text
编导  导演甲、导演乙
运营  运营甲
拍摄  未设置
剪辑  剪辑甲
```

交互范围（2026-12-14 确认）：只做鼠标悬停展示，不做键盘聚焦与读屏补偿。锚点是普通文本，不设 `tabIndex`，不挂 `aria-label`。官方 `HoverCard` 紧凑模式由鼠标悬停触发，移开关闭（F20）；触屏点按不打开浮层。已知限制：只用键盘的用户无法主动打开浮层，完整成员另有账号成员弹层与分析页头部两个可见入口。

#### 6.10.4 HTML 导出

导出是静态文件，没有悬浮。「成员」列显示四个角色的花名，未设置的角色写「—」，角色之间用「；」分隔（§9 第 10 条已确认）：

```text
编导 导演甲、导演乙；运营 运营甲；拍摄 —；剪辑 剪辑甲
```

#### 6.10.5 测试垫片

共享包引入 `HoverCard` 后，共享包自己的测试垫片与三个工作台的测试垫片都要导出它：抖音的 vitest 把官方 primitives 桶整体指向垫片，共享包源码里的同一导入也会被解析到垫片。四处各增一行，从 `@deepseek-ai/dsh-client-ui-primitives/src/client/HoverCard.tsx` 转导出：`packages/dsh-client-report/tests/primitives-shim.ts`、`plugins/dsh-douyin-workbench/tests/primitives-shim.ts`、`plugins/dsh-xhs-workbench/tests/primitives-shim.ts`、`plugins/dsh-wx-channels-workbench/tests/primitives-shim.ts`。

#### 6.10.6 共享包文案键（zh 为事实源）

| 键 | zh | en |
|---|---|---|
| `report.col.member` | 成员 | Member |
| `report.member.role.director` | 编导 | Director |
| `report.member.role.operator` | 运营 | Operator |
| `report.member.role.shooter` | 拍摄 | Videographer |
| `report.member.role.editor` | 剪辑 | Editor |
| `report.member.unset` | 未设置 | Not set |
| `report.member.unknown` | 未知成员 | Unknown member |

删除 `report.col.owner`（zh 与 en）。`report.col.*` 也是共享包注入列的取词规则，新增键不与任何列键冲突。

### 6.11 文案键表（zh 为事实源，en 全量同步）

新增：

| 键 | zh | en |
|---|---|---|
| `member.modalTitle` | 账号成员 | Account members |
| `member.account` | 账号名称 | Account name |
| `member.role.director` | 编导 | Director |
| `member.role.operator` | 运营 | Operator |
| `member.role.shooter` | 拍摄 | Videographer |
| `member.role.editor` | 剪辑 | Editor |
| `member.directorHint` | 最多 5 人，可多选 | Up to 5 people |
| `member.directorFull` | 已达上限 5 人，移除后可再添加 | Limit of 5 reached; remove one to add another |
| `member.remove` | 移除{name} | Remove {name} |
| `member.none` | 未设置 | Not set |
| `member.notInDirectory` | 不在新媒体部人员目录中 | Not in the New Media department directory |
| `member.unknown` | 未知成员 | Unknown member |
| `member.directoryLoading` | 正在加载人员目录… | Loading people… |
| `member.directoryEmpty` | 新媒体部暂无人员，请先在系统管理页录入 | No people in the New Media department yet; add them in System management first |
| `member.saved` | 账号成员已保存 | Account members saved |
| `member.error.employeeNotFound` | 所选人员不存在，请重新选择 | A selected person no longer exists; choose again |
| `member.error.accountNotFound` | 云端还没有该账号的数据，请先完成一次采集 | The cloud has no data for this account; complete a collection first |
| `member.error.conflict` | 账号成员已被他人修改，请重新加载后再保存 | Account members were changed by someone else; reload before saving |
| `member.reload` | 重新加载 | Reload |
| `member.reloadFailed` | 重新加载失败，请稍后重试 | Reload failed; retry later |
| `member.error.saveFailed` | 保存失败，请稍后重试 | Save failed; retry later |
| `member.error.unreadable` | 读不到当前成员，暂不能保存，请联系管理员 | Current members cannot be read; saving is unavailable, contact an administrator |
| `member.save` | 保存 | Save |
| `member.cancel` | 取消 | Cancel |
| `member.saving` | 保存中… | Saving… |
| `reason.EMPLOYEE_NOT_FOUND` | 所选人员不存在 | Selected person not found |
| `reason.MEMBER_DUPLICATE` | 编导中有重复人员 | Directors contain duplicates |
| `reason.MEMBER_LIMIT_EXCEEDED` | 编导最多 5 人 | Up to 5 directors |
| `reason.CONCURRENT_MODIFICATION` | 数据已被他人修改，请重新加载 | Data was changed by someone else; reload |
| `overview.filter.member` | 成员 | Member |
| `overview.member.all` | 全部 | All |
| `overview.chip.member` | 成员：{value} | Member: {value} |
| `overview.col.director` | 编导 | Director |
| `works.membersUnset` | 未设置 | not set |
| `works.membersAdd` | 设置成员 | Set members |
| `works.membersEdit` | 编辑成员 | Edit members |
| `promotion.cancel` | 取消 | Cancel |
| `promotion.saving` | 保存中… | Saving… |
| `promotion.save` | 保存 | Save |

修改：无既有键改文案。

删除：`owner.modalTitle` `owner.account` `owner.field` `owner.save` `owner.cancel` `owner.saving` `owner.saved` `owner.error.required` `owner.error.invalid` `owner.error.accountNotFound` `owner.error.saveFailed`、`overview.filter.owner` `overview.owner.all` `overview.chip.owner` `overview.col.owner`、`works.ownerLabel` `works.ownerNotSet` `works.ownerAdd` `works.ownerEdit`、`analysis.owner`；2026-12-15 选择框改版后另删 `member.directorAdd`（zh 与 en，编导行不再有「添加编导」按钮）。删除前逐键 grep 使用处，确认无引用。

保留：`reason.OWNER_NAME_REQUIRED` 与 `reason.OWNER_NAME_INVALID`。对应稳定码仍在 `errors.ts` 白名单内（主理人工具未下线），`REASON_KEYS` 缺键即类型报错。`schedule.col.assetLinkSub`（「编导和账号主理人确认」）文案不变。

### 6.12 UI 状态矩阵

参考 demo：[画板 A 账号成员弹层 · 浅色](assets/douyin-account-members/demo-a-members-modal-light.png) / [深色](assets/douyin-account-members/demo-a-members-modal-dark.png)，看底部三个异常状态卡（目录加载失败、保存冲突、空目录）。

| 状态 | 编导区 | 三个单选 | 目录状态区 | 保存按钮 | 错误区 |
|---|---|---|---|---|---|
| 目录加载中 | 已选可移除，不可添加 | 可清空或保留当前值 | 「正在加载人员目录…」 | 禁用 | 空 |
| 目录加载失败 | 同上 | 可清空或保留当前值 | 错误态 + 重试 | 禁用 | 空 |
| 目录为空 | 可移除，编导选择框打开后只有「暂无人员」说明 | 可清空或保留当前值 | 「新媒体部暂无人员…」 | 草稿有改动时可用 | 空 |
| 目录就绪，草稿未改动 | 正常 | 正常 | 不显示 | 禁用 | 空 |
| 目录就绪，草稿有改动 | 正常 | 正常 | 不显示 | 可用 | 空 |
| 编导已满 5 人 | 未选项置灰，菜单首行说明上限；可移除 | 正常 | 不显示 | 有改动时可用 | 空 |
| 保存中 | 全部禁用 | 禁用 | 不显示 | 禁用 + `aria-busy` | 空 |
| 保存失败（业务码） | 可编辑 | 可编辑 | 按需 | 有改动时可用 | 对应文案 |
| 保存冲突 | 可编辑 | 可编辑 | 不显示 | 禁用（须先重载） | 冲突文案 + 「重新加载」 |
| 冲突重载成功 | 按最新成员重置 | 同左 | 不显示 | 禁用（草稿回到初值） | 清空 |
| 冲突重载失败 | 保持 | 保持 | 不显示 | 禁用 | 「重新加载失败…」 |
| 重载后成员仍不可读 | 可编辑但无意义 | 同左 | 不显示 | 禁用 | 「读不到当前成员…」 |

### 6.13 竞态与健壮性要点

1. 员工目录请求带序号守卫；弹层关闭或切换账号后迟到的响应一律丢弃。
2. 保存期间禁止重复提交、禁止关闭；幂等键每次点击保存新生成。
3. `readMembers` 返回 `null` 时一律按「无成员数据」展示：编导列显示「—」、入口显示未设置，不报错。tools 未升级时正是这种情况。
4. 冲突重载后 `members` 仍为 `null`：说明服务端有数据但读不出，禁用保存并提示联系管理员，避免「保存 → 冲突 → 重载」循环。
5. 总览筛选值不在当前成员选项里：请求不带该参数，校准时清空，不让页面空白。
6. `refreshAccounts()` 失败时跳过筛选校准（§6.7）。
7. 编导顺序在添加、提交、存储、展示四处保持一致，不做重排。
8. Host 侧 `employee.list` 的响应只保留四个键，角色、Key 掩码、余额不进入浏览器。
9. 域门放行的是 `hr` 域；本插件只登记一个 `hr` 工具的 handler，其余 `workbench_hr_*` 没有入口。
10. 成员相关的所有纯逻辑放在 `members.ts`，组件只负责渲染与事件，便于 `node --test` 覆盖边界（空、满、重复、调离、花名为空）。
11. 服务端业务错误码要经路由透出，`safeCode` 必须先读错误 `payload` 里的业务码、再看错误自身的码：连接器对工具业务失败抛出的 `WorkbenchMcpError` 自身码是通用码 `workbench_call_failed`，业务码在 `payload.error.code`；测试夹具按连接器两类真实抛点构造（传输类无 `payload`，业务失败带 `payload`）。

### 6.14 自创组件准入：编导多选复合件（插件局部）

参考 demo：[画板 A 账号成员弹层 · 浅色](assets/douyin-account-members/demo-a-members-modal-light.png) / [深色](assets/douyin-account-members/demo-a-members-modal-dark.png)，看「添加编导」多选菜单的两个状态（已选 2 / 5、已满 5 人）。

按 [plugin-ui-ux-standard.md](../../plugin-ui-ux-standard.md) 8.2 记录：

1. 用户任务：在表单弹层里从一个限定目录选 1 到 5 个编导，随时可见已选名单并能移除（2026-12-15 改版：编导与其余三个角色同为「角色行 + 带下拉箭头的选择框」形态，四个角色都不带搜索）。
2. 官方盘点：官方 `Menu` 已提供多选勾选态、置灰、portal 渲染与 `maxVisibleRows` 滚动视口，但没有「选择框按钮 + 已选标签 + 上限」的表单复合形态；kit `FilterMenu` 是单选筛选件，不满足多选。
3. 归属判断：抖音插件局部场景层（`MembersModal` 内部）；上移触发条件是第二个插件需要同款「表单内多选」，届时移入 kit。
4. 组合边界：`Menu` `Button` `Tag` `Tooltip` 必须是官方原子件；布局与间距用 CSS Modules，颜色只用官方 token 或 kit 的 `--yt-*` 语义变量。
5. 状态契约：见 §6.12。
6. 主题契约：不出现字面色值；Tag 用 `outline` 色调。
7. 可达与适配：选择框带 `aria-haspopup="menu"` 与 `aria-expanded`，以角色名为可访问名称；移除按钮的可访问名称为「移除 {花名}」；Tab 进入选择框，Enter 打开菜单，方向键切换选项，Esc 关闭菜单并回到选择框；菜单经 `portal` 渲染不被弹层裁切、展开菜单严格与选择框同宽（桌面 316px，窄屏随选择框收窄）、最多 9 行可视，640 / 880 / 1120 三档下已选标签自动换行；动效由官方 `Menu` 与 `Modal` 承担并自带 reduced-motion 守卫。
8. 测试证据：§7.2 的纯函数单测与组件测试，加明暗主题目检。

## 7. 测试计划

### 7.1 tools

新文件 `tests/yootun/test_workbench_douyin_account_members.py`，用例按行为分组命名。运行：

```sh
uv run pytest tests/yootun/test_workbench_douyin_account_members.py -q
uv run pytest tests/yootun/test_contract.py tests/yootun/test_schema_parity.py tests/yootun/test_workbench_hr_projection.py -q
```

写工具组（经 MCP 工具函数调用，断言稳定码与落库结果）：

- 首次设置：`expectedVersion=0`，四角色各填一人；版本变 1，四个角色列、`members_updated_by`、`members_updated_at` 都被写入；出参形状与 §2.3 一致。
- 全量替换：再次提交时省略三个单值角色，三列被清空；`directors=[]` 清空编导。
- 同一 `employeeId` 同时担任编导与运营：允许。
- 账号不存在与墓碑账号：`ACCOUNT_NOT_FOUND`，不落库。
- `directors` 含重复：`MEMBER_DUPLICATE`，不落库。
- `directors` 6 项：经工具调用被入参模型拒绝且不落库；直接调用服务层返回 `MEMBER_LIMIT_EXCEEDED`。
- 任一 `employeeId` 不存在：`EMPLOYEE_NOT_FOUND`，不落库。
- `expectedVersion` 落后一位：`CONCURRENT_MODIFICATION`，不落库。
- 并发保存（独立临时库，确定性编排）：连接 A 持账号行锁不提交时，另一会话的保存必须阻塞；A 把版本加 1 并提交后，被阻塞的保存返回 `CONCURRENT_MODIFICATION` 且成员列不被覆盖。去掉行锁本用例即红。
- 校验顺序：账号不存在且版本不符时先报 `ACCOUNT_NOT_FOUND`；重复且员工不存在时先报 `MEMBER_DUPLICATE`。
- 幂等：同键同参重放返回同形结果且版本只加 1；同键异参返回 `IDEMPOTENCY_CONFLICT`；键前缀错误返回 `INVALID_IDEMPOTENCY_KEY`。
- 请求未声明字段被拒绝（`additionalProperties=false`）。

读与筛选组：

- `workbench_douyin_account_list`：已设置与未设置的账号都带 `members`；未设置时是 `version` 为 0 的空结构；员工改名后下一次读取花名随之变化。
- `workbench_douyin_account_overview`：`accounts[]` 与 `accountOptions[]` 每项带 `members`；`memberEmployeeId` 分别按编导、运营、拍摄、剪辑四个角色命中；不存在的 ID 返回空集；与 `accountIds` 叠加时取交集；目录与排行口径一致。
- `workbench_douyin_account_analysis`：`account.members` 存在且与列表一致。
- `workbench_hr_employee_list`：`department` 精确匹配（大小写与首尾空格的处理按 §2.5）；与 `search` 取交集；不传时结果与改动前逐项相等；`department=null` 等同不传。
- 迁移：`upgrade` 后 7 列存在，`CHECK` 生效（写入 6 项数组被拒）；`downgrade` 后列与约束消失；`uv run alembic heads` 只有一个 head；迁移前后 `owner_name` / `owner_updated_by` / `owner_updated_at` 三列逐行不变。

报表成员快照组：

- 生成报表后账号行带 `members`，花名与当时的账号成员一致；未设置成员的账号是空结构。
- 生成后修改账号成员，旧报表的 `members` 不变；`regenerate` 产生的新版本 `members` 反映新值。
- 账号行仍带 `ownerName`。
- 小红书与视频号的报表账号行不出现 `members`。

### 7.2 yootun-agent

运行：

```sh
pnpm --filter @yootun/dsh-workbench-mcp test
pnpm --filter @yootun/dsh-douyin-workbench test
pnpm --filter @yootun/dsh-douyin-workbench build
pnpm --filter @yootun/dsh-client-report test
node yootun/scripts/typecheck-tests.mjs --package dsh-workbench-mcp
node yootun/scripts/typecheck-tests.mjs --package dsh-douyin-workbench
node yootun/scripts/typecheck-tests.mjs --package dsh-client-report
node yootun/scripts/self-test.mjs
node yootun/scripts/verify-plugin-runtime-bundle.mjs
pnpm run lint
```

`@yootun/dsh-workbench-mcp`：更新 `tests/workbench-mcp.test.ts` 的抖音 caller 域断言为 `['douyin', 'viral', 'hr']`；新增断言 `isAllowedFor('douyin-workbench', 'workbench_hr_employee_list')` 为真、`isAllowedFor('douyin-workbench', 'workbench_wx_account_list')` 仍为假。

抖音插件 host 组（`node --test`）：

| 文件 | 用例 |
|---|---|
| `tests/route.test.ts` | 契约规模从 57 改为 59 且两表键一致；`employee.list` 带任何字段都被拒；`account.member.set` 缺任一必填被拒、未知字段被拒、`expectedVersion` 为 0 通过而负数与小数被拒、`directors` 6 项被拒而空数组通过、空串项被丢弃、`operator` 64 字符通过而 65 字符被拒、幂等键模板非法与合法两种后缀形态；`overview.get` 接受 `memberEmployeeId`，超过 64 字符被拒 |
| `tests/host.test.ts` | handler 清单精确 59 项且新两项紧跟 `account.owner.set`；`ACTION_TOOL_MAP` 全部远端绑定工具通过抖音 caller 域门 |
| `tests/members.test.ts`（新，加入 `package.json` 的 `test` 脚本） | `employee.list` 恰以 `{ department: '新媒体部' }` 调用，响应只含四个键、不含 `roleId` `llmKeyMasked` `availableHours`；`readMembersPayload` 的合法与畸形矩阵（缺键、类型错、`version` 负数、`directors` 非数组、单值项为字符串）；`readEmployeeOptions` 丢弃缺 `employeeId` 的行并保持顺序；`account.member.set` 全量透传（含占位 ID 的别名解析、空 `directors`、被省略的单值不出现在载荷里）；`overview.get` 透传 `memberEmployeeId`，不传时该键不出现 |
| `tests/d2.test.ts` | `projectAccounts` 的 `members`：远端覆盖本地、本地行与缺键时为 `null`、畸形远端值为 `null`；`ownerName` 投影与改前逐字相等 |
| `tests/source-conventions.test.ts` | `MEMBER_DEPARTMENT` 在 `src/` 中只出现一次；client 的 `DIRECTOR_MAX` 与路由 `arrays.directors.maxItems` 相等 |
| 不 mock `api.ts` 的契约测试（放 `tests/members.test.ts`） | 以 `buildRouteHandlers` 的真实返回形态驱动 `readEmployeeOptions` 与 `readMembers`，断言载荷读得到，并覆盖错误响应的码 |
| 连接器真实错误形态的契约锁（放 `tests/members.test.ts`） | 用连接器包导出的真实 `WorkbenchMcpError` 构造业务失败、白名单外内部码、传输类三种形态，断言 `safeCode` 分别返回业务码、`workbench_call_failed`、传输码；路由级用例经夹具的真实形态断言 `account.member.set` 的冲突响应码 |

抖音插件 client 组（vitest，`tests/client/`，新文件 `members.test.tsx`）：

- 弹层：工具栏入口两种文案；打开后拉目录恰一次；编导选两人、选满后未选项置灰且菜单首行出现上限说明、移除后可再选；三个单选的选择与清空；草稿未改动时保存禁用；保存成功的载荷断言（`directors` 顺序、`expectedVersion`、被清空的角色不出现在载荷、幂等键前缀）；保存成功后弹层关闭、出现 toast、账号列表被刷新、总览被重查一次；保存失败保留草稿并显示对应文案；冲突时显示「重新加载」，重载成功后草稿重置；目录加载失败显示重试并在重试成功后恢复可用；弹层关闭后迟到的目录响应被丢弃；已选但不在目录的项带提示且可移除。
- 总览：编导列多人连接显示、为空显示「—」；筛选下拉的选项与排序，「全部」恒首；选中成员后请求带 `memberEmployeeId`；账号下拉随之收窄；筛选值不在选项中时请求不带该参数；保存成员后当前筛选成员失联时被清空且只发一次查询。
- 分析页成员行只列已设置的角色；四项全空时不渲染。
- 词典：zh 与 en 键集一致；被删除的键不存在；`member.*` 的占位符在两种语言一致。
- `douyin-client.test.tsx` 与 `douyin-parity.test.tsx`：原负责人相关断言随行为变更；parity 文件头注释里「owner 组」的描述按实际覆盖改写。

`@yootun/dsh-client-report`：`tests/report-client.test.tsx` 改为覆盖成员列：有 `members` 时渲染该列并显示编导花名，编导为空显示「—」，花名为 `null` 显示「未知成员」；全部账号行没有 `members` 时不渲染该列且不显示负责人；悬浮卡内容为四行且未设置的角色显示「未设置」；导出表头与单元格按 §6.10.4；测试垫片导出 `HoverCard`。抖音的 `tests/client/douyin-client.test.tsx` 里报表相关断言随行为变更；小红书与视频号工作台的 client 测试各跑一次，确认共享包改动没有破坏它们的报表页，并给两处测试垫片补 `HoverCard` 导出。

### 7.3 本地联调与测试数据

拓扑：本机 tools 实例加本地库，yootun-agent 桌面或 Web 指向本地实例。tools 按仓库规定的方式启动（`uv run app`，即 `pyproject.toml` 的 `[project.scripts]`）；本地库允许执行迁移与造数（§9 第 13 条）。数据库与实例的连接方式、凭据一律不写入文档。

员工测试数据（最小集，全部为化名；经系统管理页「员工信息」新增，或由需求方把 CI 员工表备份到测试机）：

| `employeeId` | `account` | 花名 | `department` | 用途 |
|---|---|---|---|---|
| `e-dir-a` | `director.a` | 导演甲 | 新媒体部 | 编导 |
| `e-dir-b` | `director.b` | 导演乙 | 新媒体部 | 编导（第二人） |
| `e-ops-a` | `ops.a` | 运营甲 | 新媒体部 | 运营，兼编导（验证兼任） |
| `e-shoot-a` | `shoot.a` | 拍摄甲 | 新媒体部 | 拍摄 |
| `e-edit-a` | `edit.a` | 剪辑甲 | 新媒体部 | 剪辑 |
| `e-other-1` | `finance.a` | 财务甲 | 财务部 | 应被部门过滤排除 |
| `e-none-1` | `nodept.a` | 无部门甲 | （空） | 应被排除 |

抖音账号：至少 2 个已完成过采集的账号。

联调步骤：

1. `workbench_hr_employee_list(department="新媒体部")` 返回的行部门全为新媒体部，包含 5 个化名，不含财务部与无部门的化名（本机库另有真实的新媒体部员工，不断言总数）。
2. 抖音工作台打开成员弹层，可选人员恰为前 5 人。
3. 账号甲设置：编导两人、运营一人；账号乙设置：拍摄、剪辑各一人，运营与账号甲同一人。
4. 总览编导列显示正确；成员筛选选运营甲，只剩账号甲与账号乙。
5. 用第二个窗口改账号甲的编导，回第一个窗口保存，出现冲突并能重载后保存。
6. 报表详情与 HTML 导出无负责人列；排期表文本输入行为不变。

联调记录（2026-12-14，tools 侧）：本机库 `0102 → 0103 → 0102 → 0103` 迁移往返走通，每一步既有 20 行账号的 owner 三列等逐行不变；`uv run app` 起本地实例后经 MCP Streamable HTTP 核对 `tools/list`（成员写工具必填集与各上限、员工目录含 `department`、总览三面入参镜像一致），并完成 25 项冒烟（部门过滤、写成员与同键重放、读回花名、四角色成员筛选含 `@>` 路径、分析页、六条错误路径、全量替换清空）。化名数据（员工 7 行、账号 1 行）在界面联调结束后一并清理。

联调记录（2026-12-14，界面侧）：隔离 `DSH_HOME` 的 Web 实例（自定义 profile 组合 `dsh-base`、`dsh-web-app`、`dsh-im-bundle` 与 yootun bundle，中文界面），Workbench MCP 指向本机 tools，中间经一个只注入网关身份头的本地转发；操作者为化名员工「导演乙」（临时挂联调 Key 与新媒体部角色，可见视频号、小红书、抖音三个工作台）。另造化名账号乙与两个化名账号各 3 行窗口内作品，使总览表格有可渲染的行。逐步结果：

1. 弹层可选人员与 `workbench_hr_employee_list(department="新媒体部")` 的返回逐项一致：含 5 个化名，不含财务部与无部门的化名。
2. 账号甲设编导两人（含兼任）与运营一人，账号乙设拍摄与剪辑各一人且运营同账号甲：保存后出现「账号成员已保存」、弹层关闭、入口变为「编辑成员」；重新打开回填一致；取消不落库；编导满 5 人后其余选项置灰。
3. 总览表头为「排名、账号、编导…」，无「负责人」列；账号甲显示「导演甲、运营甲」，无编导的账号显示「—」。成员筛选选项为「全部」加四个花名；选运营甲后表格只剩账号甲与账号乙，账号下拉随之收窄；切到导演甲只剩账号甲；清除 chip 恢复全部。
4. 分析页头部成员行：账号甲「编导 导演甲、运营甲 · 运营 运营甲」；账号乙无编导，从「运营」起。
5. 两窗口同时编辑：后保存者提示「账号成员已被他人修改，请重新加载后再保存」并可「重新加载」，重载后回填最新成员，再次保存成功。此场景暴露了工具业务错误码经路由未透出的既有缺陷，即工单 R2；修复后复验通过。
6. 保存后筛选成员失联（筛选拍摄甲后清掉其唯一挂载）：筛选自动清空，切回总览只发一次不带参的查询。筛选仍有效时切回总览为首查不带参、目录到达后补一次带参查询（§6.13 第 5 条的已知代价，有用例锁定）。
7. 键盘路径：Enter 打开弹层；Tab 16 次焦点始终在弹层内；菜单里连续选择不关闭；Esc 先关菜单并回到「添加编导」，再按关闭弹层并回到「编辑成员」。
8. 旧版本报表的详情与 HTML 导出：账号明细表只有「账号、现有粉丝、播放增量、净增粉丝、发布、点赞、评论、分享」，无「成员」列也无「账号负责人」列。重新生成报表需要真实模型，新版本报表的成员列快照由 tools 与报表共享包的用例覆盖，端到端结果见 §5.2。
9. 排期表新增行后「拍摄负责人」「剪辑负责人」仍是文本输入；「新增行」会立即落一行草稿，联调产生的草稿已清理。
10. 视觉矩阵：明暗 × 1120 / 880 / 640 × 五个视图（成员弹层、编导菜单、总览、成员菜单、分析页）共 30 张，文档与弹层均无横向溢出，控制台错误 0。最窄档侧栏折叠为图标栏，工作台入口按可访问名可达；工具栏「采集全部」按钮在该宽度被拉伸为通栏，是原有样式，不在本单范围。

证据目录 `.ui-review/douyin-account-members/e2e/`（被 Git 忽略，不入库）。本次本地联调未覆盖真实模型下的报表重新生成、扫码登录与采集、Windows 安装包；需求方真机验收另见 §5.2。化名数据（员工 7 行、账号两行、作品 6 行、排期草稿 1 行）与联调身份已全部清理，本机库回到联调前（账号 20、员工 17、迁移 `0103`）。

### 7.4 UI demo 与实现的差异

demo 是静态 HTML 的近似还原，用来确认布局、层级与文案；真实实现的间距、圆角、焦点与动效以官方 primitive 与 kit 为准。demo 中的人名与数据为示意，不代表真实员工。

入库的截图共十二张：两张整体预览长图（`ui-demo-light.png`、`ui-demo-dark.png`），以及按画板 A–E 拆出的十张小图（`demo-<画板>-<名称>-<light|dark>.png`，明暗各一套）。demo 源文件按分区规范不入库（HTML 不入库），在产出它的那台机器上位于仓库根的 `.ui-review/douyin-account-members/index.html`（被 `.gitignore` 忽略）；能读到它时，可以直接看 DOM 结构与样式取间距、字号和文案，换机器后只有截图可参考。

## 8. 风险与回滚

| 风险 | 对策 |
|---|---|
| 部门数据不规范，选不到人 | 需求方已确认 CI 数据维护精准；上线前在系统管理页核对「新媒体部」人数；空目录时弹层给出明确提示 |
| 域级放行 `hr` 扩大了抖音 Host 的理论可达面 | 只有登记 handler 的工具才可达，本单只登记员工目录读；员工管理类工具在服务端另有 `sysmgmt` 角色保护 |
| tools 契约测试基线已红 | W0 先修（并入本单 tools 分支），再叠加本单增量 |
| alembic 出现多个 head 或编号与并行分支冲突 | 动手前 `uv run alembic heads`；冲突时后合入者改号并重定父节点 |
| 两人同时编辑同一账号的成员 | 乐观锁加冲突重载 |
| 编导列挤压总览表格 | 单元格最大宽度 160px 加省略与悬浮全文；三档宽度目检 |
| 员工改名或调岗 | 花名读侧联查自动生效；调岗员工保留在账号上，只是不再出现在新增选项 |
| 计数锁漏改导致 tools 测试红 | §6.3 的表逐处核对，跑完整契约测试 |
| 旧版本报表没有成员列，用户以为数据丢失 | 列按数据有无渲染；真机验收写明「重新生成后出现」 |
| 悬浮卡键盘打不开 | 需求方确认只做鼠标悬停；完整成员另有成员弹层与分析页两个可见入口 |
| 共享包改动波及小红书与视频号的报表页 | 成员列按数据有无渲染，两平台没有该键；两包的 client 测试纳入 §7.2 |
| 回滚迁移丢失成员数据 | 回退 tools 前确认无人在用；客户端可独立回退 |

## 9. 确认记录（2026-12-14 至 2026-12-15）

| # | 事项 | 结论 |
|---|---|---|
| 1 | 英文角色名 | 认可 Director / Operator / Videographer / Editor，只用于英文界面 |
| 2 | 「成员」筛选的选项 | 只显示花名，不标注角色 |
| 3 | 成员变更审计 | 不记审计，与主理人写入一致 |
| 4 | W0 基线修复的归属 | 并入本单的 tools 特性分支 |
| 5 | 存储形态 | 已确认：维持分列，不建关联表（D10） |
| 6 | AI 报表「账号负责人」的来源 | 已核实：抖音账号表 `owner_name` 在报表生成时刻的快照（F18） |
| 7 | 报表账号表改为「成员」列（第二轮提出） | 已并入本单：单元格显示编导花名，悬停显示四个角色的花名；快照与重新生成的口径同原负责人列（D6、§2.10、§6.10） |
| 8 | 旧版本报表的显示 | 已确认：既不显示成员列也不显示账号负责人列，重新生成后出现成员列 |
| 9 | 主理人（`owner`）的保留范围 | 数据库三列与索引、写工具 `workbench_douyin_account_owner_set`、各读出参的 `owner_name` / `ownerName`、总览的 `ownerName` 筛选入参、报表的 `ownerName` 快照、Host 的 `account.owner.set` 通道全部保留；本期只拿掉客户端的界面入口、展示与对应词典键。后续启用只需客户端加回界面，不需要迁移数据或改 tools 契约。主理人仍是自由文本，不是员工 ID |
| 10 | HTML 导出的成员列 | 已确认：四个角色的花名都写出来，未设置的角色写「—」 |
| 11 | 上线是否清空现有 `owner_name` | 不会。迁移只加列、不碰 `owner_*` 三列；新写工具只写成员列；本期界面没有编辑主理人的入口。迁移测试锁定三列逐行不变（§7.1） |
| 12 | 报表快照里的 `ownerName` 数据 | 保留。上线不重写任何已生成报表的存储结果，旧版本报表的账号行仍带生成当时的 `ownerName`；`workbench_douyin_report_get` 仍原样返回；上线后新生成或重新生成的版本也继续写入 `ownerName`。三层口径一致：存储里有、接口返回里有、界面不显示 |
| 13 | 本地联调环境 | 已确认：tools 按仓库规定的方式启动（`uv run app`）；本地库允许执行迁移与造数 |
| 14 | 总览入参的镜像范围 | 已确认：按方案 A，旧接口同源处理——`memberEmployeeId` 经 parity 契约同步到源域 `douyin_account_overview` 与 Agent 面 `yootun_douyin_account_overview_get`，并在 dev 基线的可选参数扩展名单登记；全局不变式 6 据此澄清 |
| 15 | 账号名列的省略（独立 review 后追加） | 已确认：账号名列 `.accountNameCell` 与编导列是同一种不省略的写法，一并修复为 `display: inline-block` 加 `white-space: nowrap`；源文本守卫同时约束两个类 |
| 16 | 界面联调的环境 | 已确认：在本机用隔离 `DSH_HOME` 的 Web 实例做；验证代码（profile 声明、overlay、playwright 脚本）与截图不进仓库，放 `/tmp` 与被 Git 忽略的 `.ui-review/`；Workbench MCP 指向本机 tools 实例，不连线上 |
| 17 | 工具业务错误码经路由未透出（界面联调发现） | 主控决定修复并告知：抖音工作台的 `safeCode` 先看错误自身的通用码，连接器带回的服务端业务码在真实链路上一直被归为「服务调用失败」（自 2026-11-24 起）；修复后所有经直通处理器的工具业务码开始按设计经路由透出（每个码都有对应文案，由类型门保证），成员保存的冲突提示与「重新加载」随之生效。工单 R2 |
| 18 | 成员弹层选择形态（2026-12-15 需求方确认） | 弹层加宽到约 680px 并适配小屏；编导、运营、拍摄、剪辑各一行「带下拉箭头的选择框」（官方 Menu portal 渲染不被弹层或视口裁切，与选择框同宽、最多 9 行可视、长列表滚动）；四个角色都不带搜索（含去掉编导多选的内置搜索），总览筛选等其他搜索不动；`member.directorAdd` 键随之删除。编导上限 5、单选、清空、兼任、保存与异常处理等业务规则不变 |
| 19 | 总览编导列悬浮卡（2026-12-15 需求方确认） | 排行表仍只有编导列，单元格改与 AI 报表成员列同构的官方 `HoverCard`：非截断也可悬停，浮层显示编导、运营、拍摄、剪辑全部角色、缺项显示「未设置」；无编导但有其他角色时悬停「—」也能看；全部为空或无成员数据不显示浮层。长名省略与原有表格交互保留，报表与服务端不动 |
| 20 | 成员弹层选择框宽度（2026-12-15 需求方确认） | 四个角色选择框桌面从内容区整宽（约 632px）收半宽 316px 并保持左对齐，窄屏按 `min(316px, 100%)` 自适应；展开菜单跟随选择框宽度，超长花名显示省略号。680px 弹框、账号名称、已选标签区、四行布局、9 行可视滚动、键盘与保存行为不变，总览与服务端不动 |
| 21 | 成员浮层（2026-12-15 需求方确认） | 总览和 AI 报表的浮层字体对齐列表正文，按花名定位，避免宽屏下浮层远离文字，详见 §6.10.3 |

本单无待确认事项。
