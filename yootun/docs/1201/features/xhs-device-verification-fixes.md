# xhs-真机验证修复轮 实施单

状态：开发完成（本地提交，未 push） ｜ 创建：2026-12-01 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md)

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
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/*`（4 文件）+ `tests/client/*`（3 文件） | 三项 UI 修复与测试更新 | 是 | 2026-12-01 本地提交（见该单状态回填） |
| yootun-agent | `apps/desktop/src/project-manager.ts` + `tests/project-manager.spec.ts` + `docs/inline-changes.md`（#15） | profile bundles 升级传导 | 是 | 官方目录改动，先登记后动工；review 通过后本地提交 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-01 | `main` | |
| yootun-agent 合入 `main` | 2026-12-01 | `main` | xhs 三项修复已提交；桌面传导待 review 通过后提交 |
| 发版 | 待定 | — | 桌面包重装后真机复测 IM 消息渠道与三项 UI 修复 |

## 5. 验收

- [x] 包测试 99 过（stash 基线对照：改动前 99 全过，12 个失败全由本轮引入且已修）
- [x] `node yootun/scripts/typecheck-tests.mjs` 0 错误
- [x] `pnpm run lint` exit 0；`git diff --check` 干净
- [x] desktop 测试 42 过（含新增升级同步三例：插入位置保序 / 幂等字节不变 / 损坏 manifest 不动）；`npx tsc -p apps/desktop/tsconfig.json --noEmit` 过
- [x] web 实例浏览器实测：Hotboard 四子页顶层 tab 稳定 54px；Works 工具行渲染正确；封面填满单元格无空白
- [x] review 子代理一轮验证通过（xhs 三项）；桌面传导 review 待回
- [ ] 真机复测：重装含本轮修复的安装包后确认消息渠道可选平台、三项 UI 修复生效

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
| tools.dofe.ai | `dev`（本地提交，未 push） | 远端删除服务层 / 工具 / 门面 / 登记（feat）、用例与计数同步（test）、契约文档（docs）、幂等键时间戳尾段修复（fix）、键模板与跨面收据用例（test） |
| yootun-agent | `main`（本地提交，未 push） | 采集入口对齐（refactor + test）、视频号终态提示行（feat）、趋势按窗口裁剪（fix）、测试盲区补充（test）、删除账号两步流程（feat + test）、本机清理未干净短路（fix）、本文 |

### 6.5 验收

- [x] tools：`tests/xhs_operation` 774 过、`tests/yootun` 397 过、`tests/mcp` 计数文件 48 过；ruff 改动文件 0 问题；目录快照 `--check` 双过
- [x] yootun-agent：`dsh-xhs-workbench` node 段全过 + vitest 158 过；`dsh-wx-channels-workbench` 123 过；两包类型门 / build / `pnpm run lint` / `pnpm run test:docs` 过
- [x] 三路独立 review（tools 服务端、采集入口对齐、删除账号客户端 + 趋势裁剪）结论均为可合入；发现已全部修复：幂等键缺时间戳导致「删除 → 复位 → 再删」重放首删收据（P0）、本机清理未干净仍进入远端删除（P2）、四处测试盲区
- [x] 本地 web 实例截图矩阵 12 张（明暗双主题）：作品页表头与卡片操作区文案、删除确认弹层、总览近 7 天 7 点 / 近 30 天 30 点 / 昨日 1 点、视频号作品页表头；横向溢出 0、console error 0

已知项：

- 视频号批量采集结束后，选中账号的表头回落显示上一次手动采集的终态（`collectRecord` 为 machine 记录语义重用；小红书为显式 `lastCollect` 槽，两侧不对称）。
- 终态提示为进程内状态，应用重载后不显示（两插件既有口径）。
- 墓碑账号不出现在账号列表（抖音口径）；重新登录复位后业务数据为空，需重新采集。
- 单点趋势的 y 轴五档刻度显示同一数值（kit 折线图对单点的既有处理）。
- 设备端 `account.removeRemote` 依赖新门面，发版顺序为先部署 tools 再发 app。
