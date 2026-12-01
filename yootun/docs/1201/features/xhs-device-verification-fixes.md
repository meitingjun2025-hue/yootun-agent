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
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/client/*`（4 文件）+ `tests/client/*`（3 文件） | 三项 UI 修复与测试更新 | 是 | fd3fb08e77（2026-12-01 本地提交） |
| yootun-agent | `apps/desktop/src/project-manager.ts` + `tests/project-manager.spec.ts` + `docs/inline-changes.md`（#15） | profile bundles 升级传导 | 是 | 官方目录改动，先登记后动工；review 通过后本地提交 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-01 | `main` | |
| yootun-agent 合入 `main` | 2026-12-01 | `main` | xhs 三项修复 fd3fb08e77 已提交；桌面传导待 review 通过后提交 |
| 发版 | 待定 | — | 桌面包重装后真机复测 IM 消息渠道与三项 UI 修复 |

## 5. 验收

- [x] 包测试 99 过（stash 基线对照：改动前 99 全过，12 个失败全由本轮引入且已修）
- [x] `node yootun/scripts/typecheck-tests.mjs` 0 错误
- [x] `pnpm run lint` exit 0；`git diff --check` 干净
- [x] desktop 测试 42 过（含新增升级同步三例：插入位置保序 / 幂等字节不变 / 损坏 manifest 不动）；`npx tsc -p apps/desktop/tsconfig.json --noEmit` 过
- [x] web 实例浏览器实测：Hotboard 四子页顶层 tab 稳定 54px；Works 工具行渲染正确；封面填满单元格无空白
- [x] review 子代理一轮验证通过（xhs 三项）；桌面传导 review 待回
- [ ] 真机复测：重装含本轮修复的安装包后确认消息渠道可选平台、三项 UI 修复生效
