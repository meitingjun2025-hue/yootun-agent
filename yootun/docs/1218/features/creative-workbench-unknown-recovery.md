# 创作台未知结果只读核实与找回（跨仓 `workbench_image_task_lookup` 消费）

状态：2026-12-19 用户复验通过，见[部署后验收](../creative-workbench-acceptance.md)。

创建：2026-12-18 ｜ 联动实施单：tools.dofe.ai 仓 `docs/1218/features/workbench-image-task-lookup.md`

## 1. 范围

现场证据：第二次请求已在上游成功（CI 媒体任务在案），但创作台调用结果为结果不明、无远端任务 ID，本机留下未决空白记录。本单让旧和新 unknown 记录按**原意图键**只读核实并找回已有作品；不把不确定当失败/成功，无匹配、旧服务或工具未开放时保留 unknown 且可再查。

- Host：新增同源只读 action `imageTaskLookup`（参数 `runId`），经既有 `CreativeMediaConnector` 只读调用 tools 的 `workbench_image_task_lookup`，幂等键取 `intentIdFromRunId(runId)` 还原的原意图键；新增 store 受控迁移 `submissionUnknown → tracking`（仅 lookup 确认后），确认即写入远端 ID 并复用既有 `tracker.trackRun` → 下载 → 图库链路。
- Client：unknown 态有界自动核实（每 run 每代次至多一次；失败/不可确认不自动重试）+ 手动「找回结果」按钮可再查；命中后匹配校验（`kind=image`、`channel` 与 run.settings 一致、批次收据 `requestedCount` 与 run.requestedCount 一致）后才写入；与移除竞争防护（核实期间移除则放弃写入）；保留移除入口与风险提示。
- 禁止：按时间、提示词或手输 taskId 猜配；自动重发或补投；hidden（已移除）记录被自动核实复活——自动与手动核实均只作用于可见 unknown run。

## 2. 契约增量

| 层 | action / 原语 | 入参 | 出参 | 错误 | 写? | 进会话? |
|---|---|---|---|---|---|---|
| Workbench 同源路由 | `imageTaskLookup` | `runId`（品牌格式） | `{ status:'ok', found: true, run: <找回后的完整 run 投影（含 tracking 相位与已写远端 ID）> }` 或 `{ status:'ok', found: false }`（实际契约以 `schema.ts readLookupRunResponse` 为准） | `CREATIVE_ACCESS_UNAVAILABLE`；工具未开放/旧服务收敛为 `found:false`（不假造失败） | 否（只读） | 否 |
| Host store | `recoverUnknownRun(runId, remoteId)` | 远端 ID 仅来自 lookup 确认 | 迁移 `submissionUnknown → tracking` + `remoteId` 单写 + 触发 `tracker.trackRun` | run 不存在或已 hidden 或条件不满足 → 零变化 | 是 | — |

- 迁移表增量：`submissionUnknown` 增加 `tracking` 一个受控后继（仅本入口可达；其余路径不变，终态仍不回退）。`hidden === true` 的 run 拒绝核实与找回。
- 匹配校验在 Host handlers 层执行：`kind !== 'image'`、`channel !== run.settings.channel`、批次 `requestedCount !== run.requestedCount` 一律按 `found: false` 处理（保留 unknown、可再查），绝不写 ID。
- 竞争：`recoverUnknownRun` 队列内复核 run 仍为可见 unknown（未 hidden、未先被跟踪）才写入；核实与移除并发时以先落定者为准。
- 词典新增（zh/en 成对）：找回入口、找回成功、不可确认提示；诊断码展示沿用既有过滤。
- **查回后的落定刷新（1218 独立验收补强）**：`confirmed` 时客户端直接使用响应中的 run（先核对对象身份 `runId` 一致）——active / unverified 意图立即承接并恢复既有跟踪轮询（全局单飞）；已选历史进入 store 的 watched 快照并按 run 单飞做有界只读轮询，跟随 tracking / 保存中到 saved、失败、暂停等落定自动刷新（立即已保存同样即时呈现），每次落定同步重读最近生成。迟到回调以代次与目标身份核对防抢：换员工 / 卸载一律丢弃；切换预览 / 新提交 / 移除（watched 该 run 即删）后只更新各自键控状态，绝不顶替当前预览；无多次创建、无无限轮询（轮询到落定即停）。unknownHint 文案随之更新（不再写「无法自动核实」）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 |
|---|---|---|---|
| yootun-agent | `src/host/store.ts` | 迁移表增量 + `recoverUnknownRun` | 是 |
| yootun-agent | `src/host/handlers.ts`、`protocol.ts`、`route.ts`、`media.ts`（连接器只读调用） | `imageTaskLookup` action | 是 |
| yootun-agent | `src/client/creative-store.ts`、`WorkbenchPage.tsx`、`GenerationStage.tsx`、`locales.ts` | 自动核实 + 手动找回 + 写入承接 | 是 |
| yootun-agent | `tests/*` | 行为守护（见验收） | 是 |
| tools.dofe.ai | 见联动实施单 | 只读工具 | 是 |
| docker-helm.dofe.ai | — | 不改 | — |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-18 | `main` | |
| yootun-agent 开发自测 | 2026-12-18 | `main` | 自测通过 |
| 主线本地验收 | 2026-12-18 | `main` | [验收报告](../creative-workbench-acceptance.md) |
| tools 合入 | 2026-12-18 | `yootun` | 已推送工作台只读查询工具 |
| 部署后真机复验 | 2026-12-19 | `main` | 用户确认两通道生图正常，本单涉及的已反馈问题已修复。见[部署后验收](../creative-workbench-acceptance.md)。 |

## 5. 验收

- [x] 模拟已受理丢回执：受理后丢失回执的 unknown run，自动核实命中并找回——run 进入 tracking、远端 ID 单写、既有下载链路落图库，创建调用数不增（只读零重复计费）。
- [x] 同提示词两意图不串：两个 unknown run 各按各的意图键核实，命中各自的收据，互不写错。
- [x] 重启找回：重启后 unknown run 首次加载触发有界自动核实，命中找回；第二次加载不再发起（有界）。
- [x] 授权隔离与不可确认：跨员工键、无收据、旧服务（工具未开放）→ 保持 unknown、`found:false`、可手动再查；不假造失败、不重发。
- [x] 匹配校验拒绝：通道不一致、kind 不一致、批次张数不一致 → `found:false`，不写 ID。
- [x] 移除竞争：核实进行中移除 → 移除生效、核实结果被放弃，hidden run 不被写 ID、不复活。
- [x] 手动找回与移除入口并存：unknown 舞台同时呈现「找回结果」与「从最近生成移除」及风险提示。
- [x] 包 `build` 类型门、包测试、`node yootun/scripts/typecheck-tests.mjs` 全过
  （2026-12-18：node --test 497 项 + vitest 210 项 + 类型门 0 错误）。
- [x] 实现落点：store `recoverUnknownRun`（队列内复核 hidden/竞态零变化）与
  迁移表 `submissionUnknown → tracking` 受控后继；handlers `imageTaskLookup`
  （`intentIdFromRunId` 还原原键、只对可见 unknown run 核实、通道/kind/张数
  匹配校验、命中后 `tracker.trackRun` 复用既有下载链路、全程零创建调用）；
  assembly/index 传 connector；client store `lookupRun`（每 run 每代次有界自
  动核实 + 手动可再查）与舞台「找回结果」按钮（unknown 态与移除入口并存，
  不可确认播报可理解提示保持 unknown）。
- [x] Host 测试：gallery-store 受控找回（hidden 与竞态零变化）、creative-handlers
  G9（命中找回零创建、张数不匹配保持 unknown、NOT_FOUND 可再查、hidden 不核
  实不复活）、A1 十二 action 授权探针；creative-route B1/B6/C3 白名单与注入。
- [x] Client 测试：creative-generation-stage 自动核实有界（恰一次）、命中承接
  tracking（零创建）、不可确认保持 unknown 可再查、按钮并存、键集中英成对。
