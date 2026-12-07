# xhs-workbench-账号总览账号筛选下拉 实施单

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-12-03 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

背景：视频号账号总览页筛选条为「账号 → 时间窗 → 排序 → 会话状态」，小红书账号总览页筛选条只有「时间窗 → 排序」，缺「账号」下拉。小红书单账号数据链路（`OverviewFilters.accountId`、`requestArgsOf` 透传、Host `overviewAccounts` 过滤、账号 chip、账号表行选中）均已存在，缺的只是组件拿不到账号列表、渲染不了下拉项。

做：

- `yootun/plugins/dsh-xhs-workbench/src/client/OverviewPage.tsx`：`OverviewPageProps` 的 `accountsKey: string` 改为 `accounts: AccountRow[]`（账号集合签名在组件内由账号 id 串接计算，缓存失效逻辑保持不变）；筛选条第一个控件补「账号」`FilterMenu`（顺序：账号 → 时间窗 →（custom 时两个 date input）→ 排序，与视频号一致）；下拉项为「全部账号」+ 各账号（`nickname ?? accountId`）；当前项文案为「全部账号」或选中账号昵称；账号 chip 的昵称取自 `accounts`（数据未回包也能显示昵称）。
- `yootun/plugins/dsh-xhs-workbench/src/client/WorkbenchPage.tsx`：向 `OverviewPage` 传 `accounts={accountsSnap.accounts}`。
- `yootun/plugins/dsh-xhs-workbench/src/client/locales.ts`：新增 `overview.filter.account` / `overview.filter.account.all`，zh / en 成对。
- 测试 `tests/client/xhs-overview.test.tsx`：harness 改传账号列表；新增账号下拉用例（按钮与默认文案、菜单项、选中请求参数与 chip、清除 chip、清除全部、行选中与下拉互通）。

不做：

- Host / 服务端（`src/handlers.ts` 等）与 tools 契约（`accountId` 透传已存在）。
- 视频号插件（只读参照）；「会话状态」筛选（小红书无此筛选）。
- kit 组件（`FilterMenu` / `FilterBar` 现有 API 已覆盖）；CSS。

## 2. 契约增量

无。`overview.accounts` 的 `accountId` 入参与 `accounts.list` 出参均为既有契约，本次不改 tools。

tools 契约文档对齐：不涉及（无契约变化）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 不改 | 否 | `accountId` 已是 `account_overview` / `accounts_overview` 既有入参 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无新路由 / 队列 / env |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/OverviewPage.tsx` | props 改账号列表 + 筛选条补账号下拉 + chip 昵称来源 | 是 | 纯 client 渲染层 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/WorkbenchPage.tsx` | 传 `accounts` | 是 | 页面壳接线 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/locales.ts` | 两个新词条（zh / en） | 是 | 文案 locale-owned |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/tests/client/xhs-overview.test.tsx` | harness 与新增用例 | 是 | 行为覆盖 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-03 | `main` | 建单；验收结果回填 |
| yootun-agent | 2026-12-03 | `main` | 开发、测试与验收通过，已推送 origin/main |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见 5.2 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本） |

## 5. 验收

- [x] yootun-agent：`pnpm --filter @yootun/dsh-xhs-workbench test`（node --test 264 用例 + vitest 15 文件 177 用例全过，含新增 5 例）。
- [x] yootun-agent：`pnpm --filter @yootun/dsh-xhs-workbench build`（tsc + tsdown + bundle 校验过）。
- [x] yootun-agent：`node yootun/scripts/typecheck-tests.mjs --package dsh-xhs-workbench`（0 条）。
- [x] yootun-agent：`pnpm run lint`、`git diff --check` 过。
- [x] docker-helm：不改，不适用。
- [x] 真机 web 端（playwright，隔离运行态 + 已登录账号）：明暗主题 × 1333 / 1024 / 768 六组截图无横向溢出、控制台错误 0；筛选条 21 项断言全过——默认态顺序「账号 → 时间窗 → 排序」且账号为「全部账号」、菜单项为「全部账号」+ 账号列表、选中后 `overview.accounts` 请求体带 `accountId` 且出现账号 chip 与表格行选中、切回全部 / 清账号 chip / 清除全部后请求体回缺省、表格行选中后下拉同步显示该账号。
- [x] desktop 入口：自动验收未单独起（与 web 共用同一 `lib/client.js`）；桌面端随 2026-12-07 真机验收通过（版本 `0.2.3-alpha.3.4`）。
- [x] 真机（Windows 桌面端，2026-12-07）：用户确认真机验收通过（版本 `0.2.3-alpha.3.4`）。
- [x] 实施单第 4 节回填完整。

验收观察（均非本次改动引入，不在本单范围）：

- 「数据汇总」卡副标题取账号总数，单账号模式下仍显示「共 N 个账号」（视频号该位置为单账号专用文案）。
- 选中账号后若该账号被删除，`overviewFilters.accountId` 仍指向已删账号，下拉按钮回退显示账号 id（表格行选中同样触发；reducer 无账号删除时重置筛选的逻辑）。
