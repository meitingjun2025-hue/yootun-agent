# creative-workbench-窄视口近史栏与未知结果状态 实施单

状态：2026-12-19 用户复验通过 ｜ 创建：2026-12-18 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

背景（用户截图两例）：

1. 容器净宽约 970 CSS px（命中 ≤1119 断点）时左侧「最近生成」栏整体消失，只余
   预览标题旁的「生成历史」按钮；预览处于自由缩放时画面在容器边缘裁切，视觉上
   「预览有裁切」。
2. 提交后 run 相位为 `submissionUnknown`：顶部警示「结果未确定，可能已受理，请核
   实」的同时，中央以大块白底呈现槽位「生成中」文本、左侧近史瓦片也显示「生成
   中」——三处互相矛盾且中央大片空白；且这条无作品的空白记录无法移除，重启后仍
   在。

做：

- 客户端响应式（`workbench.module.css`）：≤1119 保留紧凑可点的左侧近史栏（单列缩
  略图），≤879 堆叠布局继续收起近史栏并以「生成历史」按钮 + 浮层保持历史可达；
  检查该区间表单与画布工具条不溢出。适窗（fit）呈现完整、自由缩放与拖拽行为不改。
- 中央未知/未受理呈现（`GenerationStage` 扩展 `unknown` / `rejected` 相位）：沿用
  棋盘格台面与信息栏配方，标题按相位词典（rejected 按稳定码映射原因），新增
  「诊断码」行——只显示匹配 `[A-Za-z][A-Za-z0-9_]{0,63}` 的稳定码（如
  `workbench_call_failed`、`CREATIVE_PROTOCOL_INVALID`），绝不显示任意上游消息或
  自由文本；unknown 附「无法自动核实远端，请以媒体生成记录/额度消耗为准」的可理
  解提示。正常 `submitting`/`generating`/`saving` 呈现不变。
- 左侧一致性（`RecentRuns`）：run 相位为 `submissionUnknown` / `rejected` 时，未落
  定槽位的瓦片状态文本改按 run 级状态（`result.slotUnknown` / `result.slotRejected`），
  不再显示「生成中」。
- 空记录移除（Host + client）：仅 `phase ∈ {rejected, submissionUnknown}` 且
  `remoteId === null` 且全部槽位无作品登记（`assetId === null`）的本机 run 可移除——
  这类记录没有远端任务号、无法核查，移除不销毁任何幂等或核查所需数据；有远端 ID、
  未终态（submitting/tracking/paused/settled）或有作品的 run 一律拒绝。移除是本机
  持久化写且为**可见性隐藏而非物理删除**（run 保留在 `index.json`、置 `hidden`
  标记）：意图键凭据保留，同 intentId 重放仍按既有记录幂等收敛、绝不重新发出创
  建（防移除→重启→同请求重复计费，2026-12-18 主线验收反例修复）；hidden run 不
  进 bootstrap/recent 可见列表，重启不再出现，也不因重放、恢复或核实自动回到可见
  列表；重复移除已隐藏或不存在的 run 幂
  等收敛为成功。不取消、不重发任何远端任务。
- 移除交互（client）：中央舞台给「从最近生成移除」入口 → 页面级确认层（说明仅移
  除本机记录、不取消或重发远端、远端若已受理其消耗不受影响、移除后不可恢复）→
  成功后清理中央与左侧：预览定位承接下一张或空态，焦点移入预览区标题；草稿与参
  考草稿不动；失败播报可重试。

不做：

- 不改 MCP 工具契约、白名单与 tools.dofe.ai / docker-helm（同源 action 是插件内
  部协议）。
- 不改付费、权限、Host 装配与 Tools 面；不自动重提、不自动核实。
- 不动 `pruneRunIfCleared`（全槽已删批次的既有清理）与 `beginDelete/completeDelete`
  作品删除事务。
- 不改画布视口状态机（`use-canvas-viewport.ts`）与 fit 缩放呈现。

## 2. 契约增量

无新增 MCP 工具；tools 契约文档对齐：`docs/1116/yootun-mcp.md`（无需同步）。

插件同源 action 面从十项扩到十一项（事实源 `src/host/protocol.ts`，client `api.ts`
同源消费）：

| 面 | action | 入参 | 出参 | 错误码 | 读/写 | 进普通会话 |
|---|---|---|---|---|---|---|
| Workbench 同源路由 | `removeRun` | `runId`（品牌格式）、`confirm: true` | `{ status:'ok', runId, removed: true }` | `CREATIVE_STORE_STATE_INVALID`（run 存在但不满足移除条件）、`CREATIVE_ACCESS_UNAVAILABLE` | 写（本机索引） | 否（同源路由不进会话） |

词典新增键（中英成对，`locales.ts` / `result-locales.ts`）：
`preview.unknownHint`、`stage.diagnosticCode`、`result.slotRejected`、
`action.removeRun`、`action.removeFailed`、`confirm.removeRunTitle`、
`confirm.removeRunBody`、`confirm.removeRunAccept`。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/host/store.ts` | 新增 `removeRunIfDisposable`（条件裁决 + 置 `hidden` 原子写 + 幂等）；`model.ts` 的 `GalleryRun` 增可选 `hidden`（旧索引缺省未隐藏） | 是 | 移除的唯一写入口 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/host/protocol.ts`、`handlers.ts`、`route.ts` | 新 action `removeRun` 白名单、args、handler、分发；bootstrap/recent 可见列表过滤 hidden | 是 | 同源契约事实源 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/schema.ts`、`api.ts` | `readRemoveRunResponse` 校验、`removeCreativeRun` 调用 | 是 | 响应形状校验在读层 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/creative-store.ts` | `removeRun` 动作（清理 submit 态 + 重读近史） | 是 | 注册周期状态唯一归属 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/WorkbenchPage.tsx`、`GenerationStage.tsx`、`RecentRuns.tsx`、`workbench.module.css`、`locales.ts`、`result-locales.ts` | 舞台扩展、瓦片状态一致性、移除入口与确认层、断点样式 | 是 | 呈现层 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/tests/*` | store/handler/route/client 用例 | 是 | 行为守护 |
| tools.dofe.ai | — | 不改 | — | 无新工具 |
| docker-helm.dofe.ai | — | 不改 | — | 无新路由/队列/env |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-18 | `main` | |
| tools 合入 `yootun` | — | — | 不涉及 |
| docker-helm 部署测试环境 | — | — | 不涉及 |
| 主线本地验收 | 2026-12-18 | `main` | [验收报告](../creative-workbench-acceptance.md) |
| 部署后真机复验 | 2026-12-19 | `main` | 用户确认两通道生图正常，本单涉及的已反馈问题已修复。见[部署后验收](../creative-workbench-acceptance.md)。 |

## 5. 验收

- [x] Host：`pnpm --filter @yootun/dsh-creative-workbench test` 全过（495 项，含
  gallery-store 移除条件/幂等/拒绝路径、creative-handlers G7/G8 契约与换人、
  creative-route B1/B6/B8/C3 白名单与注入）+ 包 `build` 类型门通过（2026-12-18）。
- [x] Client：creative-generation-stage 11 项全过（unknown/rejected 中央舞台、
  诊断码过滤、瓦片状态一致、移除确认与承接、移除失败可重试、键集中英成对）；
  新增 creative-narrow-viewport 3 项（≤1119 紧凑近史栏、≤879 历史入口、≥1120
  历史按钮退出 a11y 树）。
- [x] `node yootun/scripts/typecheck-tests.mjs` 通过（344 文件、0 错误、无游离
  与未接入测试文件）。
- [x] 离线真实渲染：合成数据走查 970（unknown 与 rejected）、860（≤879 堆叠）
  三场景，浅色/暗色两主题——紧凑单列近史栏、棋盘格舞台、诊断码行、移除入口
  与历史按钮均如实呈现，无「生成中」残留（2026-12-18）。
- [x] 主线验收反例（移除后同 intentId 重放重复创建）：已修复为可见性隐藏——
  仓外反例 `node /tmp/creative-resume-x0ytac/remove-replay.mjs` 复跑输出
  `creationsAfterSameIntent: 1`、`replay: "replayed"`、凭据 hidden 保留；对外
  bootstrap/recent 不含 hidden run 由 creative-handlers G7 断言（2026-12-18）。
- [x] 实施单第 4 节回填完整（本文档节点）。
- [x] 主线完成浏览器和整包验收，详见[验收报告](../creative-workbench-acceptance.md)。
