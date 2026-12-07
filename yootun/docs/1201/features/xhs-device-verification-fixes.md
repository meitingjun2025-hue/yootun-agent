# xhs-真机验证修复轮 实施单

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过；三轮代码与作品表封面、分隔线修复均已合入 `main` 并推送 origin（2026-12-03） ｜ 创建：2026-12-01 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md)

## 1. 范围

P3 小红书工作台与 IM 接入合入 main 后的首轮真机验证反馈（Windows 真机，`0.2.3-alpha.3` 构建号不随 CI 递增，User-Agent 版本号不可用于判断构建时间）。五项反馈，两项结论性答复、三项代码修复：

做：

- 车衣爆款看板页顶层 tab 消失：`.tabsRow` 钉 `flex-shrink: 0`（根因：`overflow-x: auto` 使 flex item 的 automatic minimum size 失效，内容超长子页触发 flex 收缩把 tab 行压到 0 高；本地 web 实例浏览器复现并验证修复）。
- 账号作品页顶部对齐视频号：`WorksPanel` 顶部补工具行（采集本账号 / 刷新按钮 + 最近同步时间文本 + 采集进度状态行），状态取账号 machine 单例（与 `AccountSidebar` 同一实例），新增 `works.refresh` / `works.refreshing` 词条（zh/en 成对）。
- 作品封面列空白：封面列 `.colCover` 84px 最小内容宽，缩略图随单元格填满（`aspect-ratio: 1/1`）。
- 桌面 profile bundles 升级传导（内联改动 [#15](../inline-changes.md)：`apps/desktop` 的 `applyRelease` 增 `syncProfileBundles`）——IM 消息渠道 404 的根因修复。
- 问题结论（无代码）：单作品趋势仅 1 个数据点 = 服务端按采集 run 存每日快照、账号当日首采数据未积累，显示正常（schema 注释「首采当天与当前值相同」）；采集侧由他人跟进。

不做：

- 「默认采集单个作品 7 天」口径核实（用户安排他人处理采集侧）。
- works 页表格区固定 60vh 的矮视口溢出（修复前既有、视频号同构设计，真机窗口 1108px 高不受影响；已知项）。
- 构建号随 CI 递增（版本号无法区分构建时间，放大了本轮排障成本，另行立项）。

## 2. 契约增量

无（全部为既有 action / 路由的消费面与桌面装配修复，无新增工具、无字段变化）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 不改 | — | 三项 UI 修复纯客户端；作品趋势数据在服务端但本轮不改服务端行为 |
| docker-helm.dofe.ai | — | 不改 | — | 无新路由 / 队列 / env |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/*`（4 文件）+ `tests/client/*`（3 文件） | 三项 UI 修复与测试更新 | 是 | 2026-12-01 提交，随 `main` 推送（见第 4 节） |
| yootun-agent | `apps/desktop/src/project-manager.ts` + `tests/project-manager.spec.ts` + `docs/inline-changes.md`（#15） | profile bundles 升级传导 | 是 | 官方目录改动，先登记后动工；review 通过后提交，随 `main` 推送（内联改动 #15 已落实） |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-01 | `main` | |
| yootun-agent 合入 `main` | 2026-12-01 至 12-03 | `main` | 三轮修复均已合入 `main` 并推送 origin（第一轮三项 UI 修复与桌面传导见第 5 节，第二轮、第三轮见第 6、7 节） |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`）；第 5 节与 7.5、7.6 的真机项已回勾 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本）；此前 `yootun-v0.2.3-alpha.3` 出包未上传 feed（见 7.4） |

## 5. 验收

- [x] 包测试 99 过（stash 基线对照：改动前 99 全过，12 个失败全由本轮引入且已修）
- [x] `node yootun/scripts/typecheck-tests.mjs` 0 错误
- [x] `pnpm run lint` exit 0；`git diff --check` 干净
- [x] desktop 测试 42 过（含新增升级同步三例：插入位置保序 / 幂等字节不变 / 损坏 manifest 不动）；`npx tsc -p apps/desktop/tsconfig.json --noEmit` 过
- [x] web 实例浏览器实测：Hotboard 四子页顶层 tab 稳定 54px；Works 工具行渲染正确；封面填满单元格无空白
- [x] review 子代理一轮验证通过（xhs 三项）；桌面传导（内联改动 #15）另经 review 子代理一轮验证通过，无阻塞与应修项
- [x] 真机复测：重装含本轮修复的安装包后确认消息渠道可选平台、三项 UI 修复生效（2026-12-07 通过，版本 `0.2.3-alpha.3.4`）

## 6. 第二轮（2026-12-02 真机反馈）

### 6.1 范围

三项反馈，均为代码修复：

- 作品数据页采集入口对齐视频号：右栏表头「采集本账号全部」（运行中「采集中…」+ 状态行「取消采集」）与「最近采集时间：{time}」，表头下方一行终态提示（采集完成 / 部分完成 / 失败的入库作品数；详情中途停止另起一行）；左栏账号卡不再有采集按钮，状态行采集中追加「● 采集中」，左栏底部不再显示单账号采集进度与结果摘要。视频号作品表头下方补同款终态提示行（completed / partial / failed 显示，cancelled 不显示），保留到下一次 `collect.start`。
- 删除账号两步流程（对照抖音 / 视频号）：确认弹层 → 本机清理（profile / storage_state 任一未清理干净即短路）→ 远端删除（清该账号九张业务表、账号行保留为墓碑、重新扫码登录复位、业务数据需重新采集）；「移除本地」改「删除账号」。该账号有进行中且租约未过期的采集 run 时拒绝 `RUN_STILL_ACTIVE`，清理事务失败回滚并返回 `DELETE_CLEANUP_FAILED`，两者均零写入、同键可重试。
- 账号总览趋势按筛选窗口裁剪：服务端趋势行按 `max(窗口天数, 7)` 给出，页面按筛选窗口裁剪观看 / 粉丝两条序列并同步标题；选昨日只画窗口内的日（单点 + 单日标题），近 7 天 / 近 30 天渲染不变。

### 6.2 契约增量

tools.dofe.ai `dev`：新增源工具 `xhs_operation_account_remove` 与 Workbench 门面 `workbench_xhs_account_remove`（入参 `accountId` / `confirm` / `localCleared` / `idempotencyKey`；幂等键模板 `xhs:account_remove:{accountId}:{stamp}`，设备端每次删除换时间戳，账号复位后的再次删除不得复用首删的键）；`save_account` 对墓碑账号由拒绝 `ACCOUNT_DELETED` 改为携带新 `sessionRef` 时复位为 `none`。工具计数 298 / 164 / 121 / 48，目录快照已重生成。

### 6.3 影响面

| 仓 | 位置 | 改动 |
|---|---|---|
| tools.dofe.ai | `services/xhs_operation/collect_accounts.py`、`collect_common.py`、`collect_constants.py`、`mcp/domains/xhs_operation/*`、`mcp/domains/yootun/workbench/server.py`、registry / policies / taxonomy / capabilities、`docs/1116/yootun-mcp.md`、两份目录快照 | 远端删除服务层、工具与门面、登记与计数、契约文档 |
| yootun-agent | `dsh-xhs-workbench` 的 `handlers.ts` / `route.ts` / `errors.ts` / `idempotency.ts`、`client/accounts-machine.ts` / `AccountSidebar.tsx` / `WorksPanel.tsx` / `locales.ts` / `workbench.module.css` | 两步删除、采集入口对齐、词条 |
| yootun-agent | `dsh-xhs-workbench` 的 `client/OverviewPage.tsx` | 趋势按筛选窗口裁剪 |
| yootun-agent | `dsh-wx-channels-workbench` 的 `client/use-workbench-page.tsx` / `WorksPanel.tsx` / `workbench-ui.ts` / `flows.ts` / `locales.ts` / `workbench.module.css` | 终态提示行与 `collectRecord` 三级派生 |

### 6.4 状态回填

| 仓 | 分支 | 提交内容 |
|---|---|---|
| tools.dofe.ai | `dev`（已合入） | 远端删除服务层 / 工具 / 门面 / 登记（feat）、用例与计数同步（test）、契约文档（docs）、幂等键时间戳尾段修复（fix）、键模板与跨面收据用例（test） |
| yootun-agent | `main`（已合入） | 采集入口对齐（refactor + test）、视频号终态提示行（feat）、趋势按窗口裁剪（fix）、测试盲区补充（test）、删除账号两步流程（feat + test）、本机清理未干净短路（fix）、本文 |

### 6.5 验收

- [x] tools：`tests/xhs_operation` 774 过、`tests/yootun` 397 过、`tests/mcp` 计数文件 48 过；ruff 改动文件 0 问题；目录快照 `--check` 双过
- [x] yootun-agent：`dsh-xhs-workbench` node 段全过 + vitest 158 过；`dsh-wx-channels-workbench` 123 过；两包类型门 / build / `pnpm run lint` / `pnpm run test:docs` 过
- [x] 三路独立 review（tools 服务端、采集入口对齐、删除账号客户端 + 趋势裁剪）结论均为可合入；发现已全部修复：幂等键缺时间戳导致「删除 → 复位 → 再删」重放首删收据（P0）、本机清理未干净仍进入远端删除（P2）、四处测试盲区
- [x] 本地 web 实例截图矩阵 12 张（明暗双主题）：作品页表头与卡片操作区文案、删除确认弹层、总览近 7 天 7 点 / 近 30 天 30 点 / 昨日 1 点、视频号作品页表头；横向溢出 0、console error 0

已知项：

- 视频号批量采集结束后，选中账号的表头回落显示上一次手动采集的终态（`collectRecord` 为 machine 记录语义重用；小红书为显式 `lastCollect` 槽，两侧不对称）。
- 终态提示为进程内状态，应用重载后不显示（两插件既有口径）。
- 墓碑账号不出现在账号列表（抖音口径）；重新登录复位后业务数据为空，需重新采集。
- 单点趋势的 y 轴五档刻度显示同一数值：第三轮已消除（见 7.1「趋势 y 轴标签」）。
- 设备端 `account.removeRemote` 依赖新门面，发版顺序为先部署 tools 再发 app。

## 7. 第三轮（2026-12-03 真机反馈）

### 7.1 范围

五项反馈，均为代码修复：

- 会话探测改无头：`probeSession` 以无头方式复用账号持久 Profile，账号卡「检测」、采集前探测、登录后检测不再弹出浏览器窗口；扫码登录与发布流程保持有头。
- 趋势短窗口靠右：时间窗不足 7 天（昨日 / 自定义 1–6 天）时固定 7 槽、窗口日靠右、左侧补空位（kit `LineTrendChart` 新增可选 `emptySlot` 行：无点、无热区、无 x 轴标签）；近 7 天 / 近 30 天逐日一行与纵轴范围（数据最小值–最大值）不变。纵轴仅在全部值相等（单点 / 持平）时取 5 档整数刻度。
- 趋势 y 轴标签：万级及以上仅在紧凑标签能精确区分相邻刻度时使用 locale compact，否则 5 档改用分组完整数字；标签列宽按最长标签加宽。粉丝趋势 5 档同为「14.3万」、长标签首位被裁切两处问题随之消除，第 6 节已知项「单点趋势的 y 轴五档刻度显示同一数值」关闭。
- 粉丝「最新至 {day}」回退：净增粉 / 粉丝总数两卡窗口值为 null 时显示 summary `fansLatest` 的值，并以 KPI 脚注小字标注「最新至 {day}」；粉丝趋势窗口内无点且 `fansLatest` 至少带一个非 null 值时，空态文案为「粉丝数据最新至 {day}」；旧服务端不返回该键时按 null 处理，显示与原先一致。
- 「可用度」列更名「数据覆盖」（单元格口径不变：全有数据显示「完整」，部分为「有数据天数 / 应有天数 天」，全无显示「未采集」）。
- 通知条样式：补回 `.accountsNoticeOk/Warn/Error`（13px、状态色文字、10% 背景 + 边框）与 `.hbError`；新增 `css-class-refs` 守卫，`src/client` 引用的每个 `css.<name>` 必须在样式表中有定义。
- 附带：视频号 `wx-data.test.tsx`「自定义越界纠偏」用例硬编码起始日，自 2026-12-02 起必失败，改为相对日期。

### 7.2 契约增量

tools.dofe.ai `dev`：`workbench_xhs_accounts_overview` 的 summary 新增 `fansLatest`（对象或 null）。各账号取「day ≤ 窗口末日」的最新一行：`day` 为各账号最新日的最大值，`fansCount` / `netRiseFansCount` 为各账号该行非空值之和；无行的账号不参与，全部无行或账号集合为空时为 null。取行范围不限窗口起点，与 `followerTotalCount`（限窗口内；窗口内无值时回退账号记录的粉丝数）不同。工具计数与目录快照不变。

### 7.3 影响面

| 仓 | 位置 | 改动 |
|---|---|---|
| tools.dofe.ai | `services/xhs_operation/collect_overview.py`、`tests/xhs_operation/test_collect_overview.py`、`tests/yootun/test_workbench_xhs.py`、`docs/1116/yootun-mcp.md` | fansLatest 服务实现、用例、契约文档 |
| yootun-agent | `dsh-client-ui-kit` 的 `line-trend.tsx` 及测试 | 空位行、单点整数刻度、标签回退与列宽（抖音 / 视频号同用该组件，多点纵轴不变） |
| yootun-agent | `dsh-xhs-workbench` 的 `session.ts`、`client/OverviewPage.tsx`、`client/schema.ts`、`client/locales.ts`、`client/workbench.module.css` 及测试 | 无头探测、槽位、fansLatest 回退、列名、通知条样式、css 引用守卫、作品表封面尺寸 |
| yootun-agent | `dsh-wx-channels-workbench` 的 `tests/client/wx-data.test.tsx` | 用例相对日期 |

### 7.4 状态回填

| 仓 | 分支 | 提交内容 |
|---|---|---|
| tools.dofe.ai | `dev`（2026-12-03 合入 origin 与 upstream） | fansLatest 服务实现（feat）、用例与审查补充的 null 合计 / 未来日行排除用例（test）、契约文档（docs） |
| yootun-agent | `main`（2026-12-03 合入 origin） | 无头探测（fix）、通知条样式与样式引用守卫（fix）、列名（feat）、趋势槽位与刻度（feat + fix ×4）、fansLatest 回退（feat + fix）、视频号用例相对日期（test）、作品表封面（fix ×3：54×72、48×64，最终 48×48 左右填满并补行分隔线）、主题变量引用守卫（test）、品牌 `baseVersion` 跟到官方 0.2.3-alpha.3（chore）、本文（docs） |

发版：标签 `yootun-v0.2.3-alpha.3` 于 2026-12-03 推送 origin 并完成双平台出包（Windows 19 分钟、macOS 48 分钟），包内作品表封面为 48×64 方案，不上传 feed；作品表封面与分隔线修复后，由维护者在 Actions 页手动触发 `Yootun Desktop Package` 出包，包版本取 workspace 版本 `0.2.3-alpha.3`，或在 `build_version` 填其追加形态（如 `0.2.3-alpha.3.1`）。安装包与 feed 清单按 [feed-upload-runbook.md](../../feed-upload-runbook.md) 上传，执行记录见该文第七节。2026-12-07：`0.2.3-alpha.3.4` 出包并上传 feed stable 通道（win-x64、mac-arm64 清单均为该版本），真机复测通过。

### 7.5 验收

- [x] tools：`tests/xhs_operation/test_collect_overview.py` + `tests/yootun/test_workbench_xhs.py` 66 过；改动文件 ruff 0 问题；目录快照 `--scope yootun --check` 通过
- [x] yootun-agent：kit 121 过；小红书 170 过；抖音 178 过；视频号 123 过；四包测试类型门、kit 与三插件 build、`pnpm run lint`、`pnpm run test:docs` 通过
- [x] 本地 web 实例截图 15 张（明暗双主题）：通知条；近 7 天 / 近 30 天观看趋势；近 7 天粉丝趋势；昨日 KPI「最新至」脚注与粉丝趋势空态；自定义单日 / 三日窗口。单点位于最右槽（热区 `left` 98.7%），单点刻度 10,898–10,902 全整数；全部场景无标签裁切、数据点均在网格范围内；横向溢出 0、console error 0
- [x] 合入：tools `dev` 推送 origin 与 upstream，yootun-agent `main` rebase 后推送 origin（推送前完整 `pnpm run doc-sync` 43 过、pre-push 类型检查 5 过）
- [x] 真机：打包验证无头探测、昨日趋势点靠右与粉丝「最新至」、「数据覆盖」、通知条；发版前先部署 tools（2026-12-07 通过，版本 `0.2.3-alpha.3.4`）
- [x] 独立 review（只读）结论「修复后可合入」，无 P0；P1 为本文缺第三轮记录（已补）；P2 五条全部修复——粉丝趋势滞后文案的回退判定、刻度格式器缓存、长标签列宽估算、类型断言、注释里的过程叙述；另补短窗口 2–6 天与 30 天补位、单点负值与非整数、槽位兜底分支三类盲区用例

已知项：

- 粉丝「最新至」为只读回退展示：窗口内无粉丝数据时，净增粉显示的是 fansLatest 那一天的单日净涨粉，不是窗口累计值。
- 「粉丝总数」卡不显示「最新至」脚注：服务端 `followerTotalCount` 在窗口内无值时回退到账号记录的当前粉丝数，窗口值非 null，客户端无从区分取值来源；是否由服务端下发取值来源标志待讨论。
- kit 改动需各开发环境与 CI 自行 build kit 后插件产物才包含（`lib/` 不入库）。
- 视频号自有 `charts.tsx` 的大数值小跨度序列仍可能 5 档同为「14.3万」（既有，未纳入本轮）。
- 客户端 fansLatest 回退依赖新服务端字段：先部署 tools 再发 app。
- 无头探测的真实风控与页面表现只能在真机上复核（单测锁定到启动参数）；账号卡「检测」与采集前探测随下一轮真机验证确认。2026-12-07 真机验收（版本 `0.2.3-alpha.3.4`）未发现问题。
- 小红书样式表其余区域有 16 处主题变量引用失效（品牌主色 14、警告底色 1、链接色 1），未修复；主题变量引用守卫将其登记为基线，只允许减少，待另立任务处理。
- 小红书作品表行悬停背景没有 `@media (hover: hover)` 守卫（视频号有），触屏设备可能悬停粘滞；既有差异，待对齐。

### 7.6 打包验证补充（2026-12-03）

真机反馈两项：封面偏高、列内左右有留白；作品行之间没有分隔线、挤在一起。

- 作品表封面：48×48 方形缩略图，左右撑满列宽（单元格左右无内边距），上下内边距与其余列一致，行高 65px；图与「封面」表头齐表格左缘，图右缘紧贴标题列；详情弹层的封面尺寸不变。
- 作品表分隔线：该表 7 处样式引用了主题层不存在的变量且没写兜底值（行分隔线、表头底线、行悬停背景、三处键盘焦点轮廓、封面占位底色），声明整条失效，此前没有分隔线。逐处换成视频号同名规则使用的变量（`--dsw-alias-border-l2`、`--dsw-alias-border-selected`、`--dsw-alias-bg-multi-select`、`--dsw-alias-bg-layer-2`）。封面占位底色与详情弹层共用基座，弹层内无图占位由透明变为有底色，与视频号一致。
- 主题变量引用守卫 `tests/client/css-var-refs.test.ts`：样式表中无兜底值的 `var(--dsw-*)` 引用必须在 `packages/client/ui-theme/src/styles` 有定义；其余区域已存在的 16 处失效引用登记为基线，只允许减少。
- [x] 本地 web 实例 1024 / 1280 / 1333 / 1900 四档宽度实测，结果一致：封面 48×48，行高 65px，单元格内边距 `8px 0 8px 0`，行与表头分隔线 `1px solid rgba(0,0,0,0.1)`（深色 `rgba(255,255,255,0.12)`），图与单元格左右缘重合，表头与图左缘对齐，图右缘到标题文字 10px；悬停行背景与键盘 Tab 聚焦作品行的 2px 轮廓均已生效；横向溢出 0、console error 0。
- [x] 小红书 172 过（含守卫 2 项）、测试类型门 0 错误、插件 build 通过；推送前 `pnpm run doc-sync` 43 过。
- [x] 独立 review（只读）结论「可合入」，无 P0 / P1；P2 三条均为既有差异或盲区提示（行悬停缺 `(hover: hover)` 守卫、空兜底形态不在守卫内、守卫只覆盖单文件），未改动。
- [x] 真机：安装含本节修复的新包复验作品表封面与分隔线（2026-12-07 通过，版本 `0.2.3-alpha.3.4`）。
