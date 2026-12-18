# wx-video 标准直发回复加固 实施单

状态：开发与自测完成 ｜ 创建：2026-12-18 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

真机验收暴露的五项微信视频工作流缺陷，一次性修复：

做：

1. **动作分件隔离键去内存序号化**：冷启动后草稿恢复保留 `draftId`/`revision`，动作分件归属键（`draft:<sessionId>:<revision>|<draftId>|<action>`）与重启前相同，而分件账本的尝试号 `#attempts` 是进程内存——重启后从 1 重取，与持久微信旧回执同键，被发送层持久去重吞掉，新进度/指引不再发送且被误投影为已发。动作分件归属键改用本轮唯一真实入站身份（当前入站段触发消息的 relay id）+ 动作分段 + 载荷摘要构造，尝试号固定 1：同入站同文本的重放（同运行时重入或重启后重放）拼出同一键同尝试，按分件账本与持久回执幂等不重发；载荷变化（如同入站内先后两份不同的缺口清单）派生新键各自发送；用户发新消息即新入站身份，重试可用。无入站身份证据时不发送动作分件。direct 固定回复未确认送达时按回执类别返回实际状态说明——明确失败才说发送失败，不明与部分送达只说无法确认是否送达（不让模型误判无记录，也不把不明说成失败），continue 路径保持把原文交回模型。
2. **成功用时以首次可靠终态时间冻结**：进度/收尾文案的用时按 `now - wait.acceptedAt` 实时增长，受理 3 分钟成功、11 分钟查询会报 9 分钟。`WaitState` 增加可选 `terminalAt`（轮询首次写入终态落盘时刻），用时代码在已终态时改按 `terminalAt - acceptedAt` 冻结；`terminalAt` 缺席（旧记录、外部结算）时省略时长。查询、重启与补发不再增加已成功任务的用时。
3. **/new 后无任务的答复明确当前会话局限**：`/new` 换代后旧任务按身份隔离查不到，进度/补发/链接的零记录固定答复（`RESEND_EMPTY_TEXT`、`LINK_EMPTY_TEXT`、会话级进度投影、空任务列表）明确「本次对话」范围，不引导用户提供服务端编号做跨会话查询，不泄露其他身份下旧任务存在；`im_video_reply` 工具描述与 persona 同步同口径（[1215 §3.12](../1215/features/weixin-video-orchestration.md)），bundle 测试同步。
4. **齐图核对单不受 reply 模式影响**：`stage_batch` 文字选择候选/替换图后已齐图时，即使 `reply: continue` 也由程序发送标准完整核对单（正文 + 独立确认行），两件回执正确才授展示资格与确认授权；真正复合意图保留模型补答（note 指示不重复核对单内容）；混批/丢证/有正文/**有独占批次但无可核实的真实入站**时不发送不授权，事实交回模型并指示稍后单独调用，防重复与混批误授权；自动核对单后无重复，用户另发新消息请求 current 可主动重发（重显入口）。
5. **用户可见提醒中的媒体 id 替换为发送序号**：正式汇总与缺口清单的提醒（notices）与未用图说明（looksLike）里，模型写的媒体 id（`#66.1`、`66.1` 等已知 id）替换为「您发的第 N 张」；仅替换草稿序号账内已知 id，带数字边界防小数/车型误替换，未知引用不替换；模型可见快照保留原始 id。

不做：

- 不改任何视频模板生成提示词、参数、参考顺序、图片预处理。
- 不改 tools.dofe.ai 工具名、入参出参 schema 与错误码（无契约增量）。
- 不做跨会话按服务端编号查询的能力；不在固定答复中承诺该能力。
- 不改操作分件（ownerKey = `operationId`，持久意图 id）与汇总草稿分件（`summaryOwnerKeyOf`）的键构造——它们跨重启稳定，不属于本次故障面。
- 不改收图窗口、判图归类与展示授权的门逻辑本身（问题 4 只改发送编排对 reply 模式的取舍）。

## 2. 契约增量

工具名与错误码不变。出参 schema 两处增量，均为可选字段、向后兼容：

| 面 | 工具名 | 出参增量 | 兼容性 |
|---|---|---|---|
| Agent | `im_media_stage_batch` | 成功输出新增可选 `note`（string）：发送编排交给模型的补答说明（核对单已发/未确认送达/混批未发），缺席表示无编排事实 | 可选字段，旧消费者不受影响 |
| Agent | （操作记录持久化行） | `WaitState` 新增可选 `terminalAt`（number）：首次可靠终态的落盘时刻 | 可选字段，zod 缺席的旧行照常加载；不进 MCP 出参 |

`im_video_reply`/`im_video_generate` 工具描述文案补「仅覆盖当前对话任务」限定，与 persona 保持一致。

tools 契约文档对齐：`docs/1116/yootun-mcp.md` 待同步（note 字段为模型面出参，随下一轮 tools 契约对齐一并登记）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/tools.ts` | 动作分件键入站身份化、sendDirect 实际状态投影、齐图核对单 reply 无关化、零记录答复文案 | 是 | 五项全部触及 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/operation-store.ts` | `WaitState.terminalAt` 可选字段与 zod schema | 是 | 问题 2 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/polling.ts` | 终态落盘时写入 `terminalAt` | 是 | 问题 2 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/generation.ts` | 用时冻结（进度投影、受理回执、文件收尾） | 是 | 问题 2 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/replies.ts` | 媒体 id 序号化纯函数、零记录答复文案 | 是 | 问题 3、5 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/draft.ts` | `renderSummaryOf` 渲染出口应用序号化 | 是 | 问题 5 |
| yootun-agent | `yootun/docs/1215/features/weixin-video-orchestration.md` | §3.12 persona 文本补当前会话局限 | 是 | 问题 3（逐字来源） |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/` | cordis.patch.yml persona.prefix 同步、bundle 测试同步 | 是 | 问题 3 |
| tools.dofe.ai | — | 不改 | 否 | 无契约面变化 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无路由/配置变化 |
| yootun-agent 官方目录 | — | 不改 | 否 | 分区红线，全部改动在 `yootun/` 内 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-18 | 工作区 | 随实现轮与返修轮维护 |
| 实现与自测 | 2026-12-18 | 工作区 | 实现子代理轮完成，未提交；主线程验收退回后返修轮完成，验证结论见第 5 节 |
| 独立 review 验证 | 待执行 | 工作区 | 主线程安排 |
| 用户真机验证 | 待执行 | — | 五项逐条真机复核 |
| yootun-agent 合入 `main` | 待定 | — | 未合入 |

## 5. 验收

- [x] 问题 1：动作分件键不再含内存序号（`action:<sessionId>:<入站 relay id>:<动作>:<载荷摘要前 16 位>`，尝试号固定 1）；重启恢复后新入站的进度直发不被旧回执去重吞掉（`action-part-key.test.ts` 冷启动回归，并经回退实现的防假绿验证）；同入站同文本重放（同运行时不同工具调用、重启后重放）同键幂等不重发，真实发送次数有断言；同入站内载荷变化（先后两份不同缺口清单）派生新键各自发送；不同入站各自送达；用户发新消息重试真实可用；显式重发核对单（`publishReviewSummary` 尝试号计划）与分件内部重试不受影响；direct 未确认送达按回执类别返回实际状态（`uncertain`/`partial` → 「暂时无法确认是否送达」，`failed` → 「发送失败」，各有测试反例）；continue 保持原文交回；全部动作调用点（sendDirect、reset_notice、workflow guide、missing 清单、generate 说明）同类排查改造，无入站身份一律不发送。
- [x] 问题 2：`WaitState.terminalAt` 与终态同拍落盘（polling 测试断言 `terminalAt === clock.now()`）；成功后查询/补发的用时冻结为终态时刻用时（`progress-timing.test.ts`：受理 0 分钟、终态 3 分钟、9 分钟查询仍报约 3 分钟）；`terminalAt` 缺席省略时长；`elapsedMinutesOf` 统一四处用时投影。
- [x] 问题 3：/new 后进度/补发/链接零记录答复明确「本次对话」且不引导跨会话查询（`PROGRESS_SESSION_EMPTY_TEXT`、`RESEND_EMPTY_TEXT`、`LINK_EMPTY_TEXT`、任务列表空文案）；persona §3.12、`cordis.patch.yml`、bundle 测试三处同口径；`im_video_reply`/`im_video_generate` 工具描述同步英文限定。
- [x] 问题 4：齐图核对单与 reply 模式解耦（`orchestratedPostlude` 重构：continue 也发正文 + 独立确认行，回执正确才 `markShown` + 展示授权；混批与「有独占批次但无可核实真实入站」都不发送不授权并交回各自的补答说明；缺口清单保持 direct 独占）；文字选候选（items+override 同一候选）回归用例覆盖真机 revision=6 ready=true shownRevision 缺失场景；三个模板（car-ad、car-ad-10s、car-film-15s 分组）的文字选候选与换图 continue 链路参数化覆盖（候选未决不发送 → 选择后程序发送两件并授权 → 换图递增版本重新发送授权）；`MediaStageBatchSuccess` 新增可选 `note`（见契约增量）。
- [x] 问题 5：`ordinalizeMediaRefs`（`replies.ts`）双 pass：带「第」/`#` 前缀的强引用直接替换为「您发的第 N 张」；裸 id 只在非数值语境替换——后随字母（`62.1T`、`62.1L`）、`%`/`°`、空格接计量单位（`66.1 米`）一律保护，前置字母（`P66.1`）与数字边界（`166.1`、`66.12`）不动；验收反例「对比 #66.1 和 62.1，车长 66.1 米，车型 62.1T。」真实执行通过；正式汇总（`renderSummaryOf`）与缺口清单（两处 `missingListText` 构造）的 notices 与未用图说明出口替换；模型可见快照保留原始 id。
- [x] 验证命令（返修轮）：`pnpm --filter @yootun/dsh-im-weixin-video test` 全量（含真实 orchestration-turn 48 项，主线程重建跨包产物后可运行）见最终报告；包 `build` 通过；`node yootun/scripts/typecheck-tests.mjs` 通过；`pnpm run lint` 通过；weixin-video-bundle persona 逐字比对全绿。
