# 创作台-本次生成态舞台与提交闪旧图修复 实施单

状态：2026-12-19 用户复验通过 ｜ 创建：2026-12-18 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 上游依据：用户真机反馈三张截图（2026-12-18，既有实施单 [creative-workbench-openai-channel.md](creative-workbench-openai-channel.md) 交付后的工作台体验整改）

## 1. 范围

做：

- 修复用户真机反馈：点击「生成」后中央会短暂显示近史上一张旧图、随后空白的反例。根因是提交在途（`pending`/`verifying`，延迟受理）期间 `active` run 尚不存在，预览目标回退到近史最新一条。修复为提交在途且用户未主动选历史时预览不回退近史——从提交开始中央只呈现本次生成态（含延迟受理、受理后生成、过渡到保存、加载完成全程），主动选历史与错误恢复（明确未受理、失败槽、结果未确认）行为不变。
- 新增工作台中央「本次生成态舞台」组件（仅客户端呈现层）：棋盘格台面铺满预览区可用宽高（与完成态画布同一明暗配方、同样随容器自动伸缩，不按请求比例或固定宽高出小卡片）、正中蓝色星光图标与柔和浅蓝晕、单一状态文本（提交中「正在提交生成请求…」/ 受理后「正在生成…」/ 保存中沿用「生成成功，保存中…」）与本次模型可读显示名（不重复直出 modelId）；通栏底部信息栏（与完成态底栏同位）承载「本次提示词」与「本次参数」（画面比例、分辨率、数量、输出格式）。生成期间中央无可操作的上一张作品按钮、无重复状态文本、无假进度（不显示耗时/百分比/队列位置，沿用 §1.3.3 约束）；未受理不显示任何「已生成」「已保存」字样。
- 快照绑定本次而非可变草稿：store 的提交状态 `pending`/`verifying`/`unverified` 携带点击时冻结的意图快照（`CreativeIntentSnapshot`），延迟受理期间的舞台显示冻结快照；受理后舞台绑定 run 投影（`run.prompt`/`run.settings`/`requestedCount`）。生成期间编辑草稿不影响舞台显示。
- 已验收完成态（单图画布、底栏元信息与右下角按钮布局）、左右栏结构与交互零改动；比例逻辑零改动（舞台台面尺寸只由容器决定，比例仅作为底部参数行文案呈现，不影响任何发送参数）。
- 舞台覆盖暗色（alias/static token）、窄屏（容器断点 ≤639 收紧）、减少动效（`prefers-reduced-motion` 下停用脉动）、国际化（zh/en 成对键）与可访问性（`role='status'`、图标装饰性 `aria-hidden`）。
- 回归测试新增受控异步用例（延迟受理不闪旧图、快照绑定、受理后生成态与参数、过渡到保存与加载完成、主动选历史保留、错误恢复不假称生成）；追加到新测试文件，不改既有用例行为。

不做：

- 不改 Host、Tools、MCP 工具、路由、错误码与持久化结构；不发送任何新参数。
- 不改左右栏（近史栏、表单栏）布局与交互、不改已完成态画布与底栏按钮布局、不改比例/分辨率等发送逻辑。
- 不做假进度（无进度条、无倒计时、无队列位置）；不在未受理时呈现任何生成完成表述。

## 2. 契约增量

无新增 MCP 工具、错误码与部署配置。插件内部客户端契约增量（向后兼容）：

| 面 | 位置 | 增量 |
|---|---|---|
| 客户端 store | `CreativeSubmitState` | `pending` 携带 `snapshot: CreativeIntentSnapshot`；`verifying`/`unverified` 增携带 `snapshot`（核查路径透传）；`idle`/`failed`/`run` 不变 |
| 客户端页面 | 预览目标派生 | `previewTarget === 'active'` 且提交在途（`pending`/`verifying`）时 `targetId` 不回退近史最新一条，落 `null` → 中央渲染舞台 |
| 客户端页面 | 中央生成态派生 | 受理 run 无已保存槽且相位为进行中/保存中时，中央由舞台替代状态行+空态（单一状态文本）；部分完成的批次退回画布视图 |

tools 契约文档对齐：无（纯客户端呈现层）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 不改 | 否 | 纯客户端呈现层，零 wire 变化 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无新路由/队列/env |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/creative-store.ts` | 提交状态携带冻结快照 | 是 | 本单 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/{WorkbenchPage,GenerationStage,locales}.tsx/ts` | 预览目标派生修复；舞台组件与样式；zh/en 键成对 | 是 | 本单 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/workbench.module.css` | 舞台样式（棋盘格、星晕、断点、减少动效） | 是 | 本单 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/tests/client/creative-generation-stage.test.tsx` | 受控异步回归 | 是 | 本单 |
| yootun-agent | `yootun/docs/1218/` | 本实施单与索引 | 是 | 分区流程 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-18 | `feat/creative-workbench` | 契约增量先于代码 |
| 开发自测（第一轮） | 2026-12-18 | `feat/creative-workbench` | vitest 198 通过、包 build、typecheck-tests、根 lint、git diff --check 通过；整包 node --test 复跑通过（既有 flake `dispose 隔离迟到受理` 仅并行偶发、单跑稳定，与既有登记结论一致） |
| 真机反馈修正（第二轮） | 2026-12-18 | `feat/creative-workbench` | 按用户截图整改：台面取消比例/max-width 小卡片，铺满预览区可用宽高（与完成态画布同伸缩）；模型行只留显示名；棋盘格改用完成态画布同一配方（原 layer-1/layer-3 组合在浅色下同色无效）；底部信息栏通栏并与完成态底栏同位 |
| 部署后真机复验 | 2026-12-19 | `main` | 用户确认两通道生图正常，本单涉及的已反馈问题已修复。见[部署后验收](../creative-workbench-acceptance.md)。 |

## 5. 验收

- [x] yootun-agent：`pnpm --filter @yootun/dsh-creative-workbench test`；包 `build`；`node yootun/scripts/typecheck-tests.mjs --package dsh-creative-workbench`；创作台分区 `oxlint`；`git diff --check`。
- [x] 受控异步回归：延迟受理期间中央无旧图、无可操作上一张作品按钮；快照绑定冻结提示词；受理后生成态单一状态文本与真实模型信息；保存过渡与加载完成；主动选历史可看旧图；明确失败不假称生成。
- [x] 2026-12-19 用户确认重新部署后生图正常，此前反馈的显示问题已修复。
- [ ] 明暗主题、三档宽度、减少动效和中英文的完整真机组合仍需按项记录。

独立离线验收（2026-12-18）：在 2000、1440、1200 和 390 像素宽度下回放真实组件的延迟受理、生成和完成过程，并在生成中调整窗口。4:3、9:16 和自动比例均按中栏可用空间铺满，浅色与深色截图的相邻棋盘格有亮度差，底栏紧贴画布。提交时旧作品和操作组退出，修改草稿不改变本次信息。窄屏开启减少动效时星光保持静止。
