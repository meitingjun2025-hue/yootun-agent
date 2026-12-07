# infra-agent-media-generation 实施单

状态：开发侧验收通过并合入 `main`，待真机验收 ｜ 创建：2026-12-07 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

做：

- `@yootun/dsh-managed-mcp` 的 `src/guard.ts` 会话策略表更新：`yootun_image_task_create`、`yootun_video_task_create` 两个创建工具加入 `TASK_WRITE_TOOLS`（会话固定 ask，复用既有「会启动或变更远端任务，可能产生模型费用」审批文案，不改 `src/locales.ts`）；`yootun_media_task_get` 加入 `READ_TOOLS`（免审批，模型按任务 id 轮询不被审批卡打断）。
- `tests/managed-mcp.test.ts` 补分类断言与会话守卫行为用例（创建 ask 且审批前不到达假 server、查询直达）。

不做：

- Workbench 面接入（`dsh-workbench-mcp` 不动，用户另行设计）。
- 客户端复合工具 / 客户端轮询封装（产品决策：不做）。
- 审批文案（`src/locales.ts` 不改，复用现有 `task-write` 文案）。
- tools.dofe.ai 服务端工具实现与 docker-helm 部署面（见第 3 节：tools 侧仅同日另一工单做工具描述补充，无契约增量）。

## 2. 契约增量

无新增或变更工具；`yootun_*` 工具清单不变（媒体生成三工具已由 tools.dofe.ai `docs/1116/yootun-mcp.md` 2026-12-06 起登记，见其 §4.8 与 1205 实施单）。

行为契约增量（本仓内部，会话 guard 分类）：

| 面 | 工具名 | 原会话行为 | 新会话行为 |
|---|---|---|---|
| Agent | `yootun_image_task_create` | 未分类 → ask（「尚未归类，使用前请确认」文案） | `task-write` → ask（「会启动或变更远端任务，可能产生模型费用」文案） |
| Agent | `yootun_video_task_create` | 未分类 → ask（同上） | `task-write` → ask（同上） |
| Agent | `yootun_media_task_get` | 未分类 → ask（每次轮询都弹审批卡） | `read` → 直接放行（免审批） |

语义依据：创建受理即可能产生模型费用（每次创建都确认），查询是纯读库轮询。工具清单以 tools.dofe.ai `docs/1116/yootun-mcp.md` 为准。

tools 契约文档对齐：`docs/1116/yootun-mcp.md` 三工具已登记（2026-12-06）；工具描述补充随同日另一工单（分支 `feat/1207-agent-media-tool-guidance`）同步，无本单独立增量。

## 3. 影响面

从 [速查表](../../cross-repo-sync.md#三速查表改-x-要动哪几个仓)「新增 `yootun_*` Agent 工具」行复制（该行 tools 实现 + 契约文档、docker-helm 不动、yootun-agent 可选入表——本单选择入表取得准确审批文案）：

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/agent/server.py` | 三工具描述补充（可用 model、轮询指引、终态即停、不重复创建、成功后的展示方式） | 是（同日另一工单，已验收合入 `dev` 并推送） | 速查表行 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md` | 三工具已登记（2026-12-06）；描述补充同日随上述工单同步 | 是（随上述工单） | 速查表行 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无新队列 / 路由 / env |
| yootun-agent | `yootun/plugins/dsh-managed-mcp/src/guard.ts` | 两个创建工具入 `TASK_WRITE_TOOLS`、`yootun_media_task_get` 入 `READ_TOOLS` | 是 | 本单 §1 |
| yootun-agent | `yootun/plugins/dsh-managed-mcp/tests/managed-mcp.test.ts` | 分类断言 + 会话守卫行为用例 | 是 | 本单 §5.1 |

`yootun/AGENTS.md` / `CLAUDE.md` 不改：现有描述是通用规则（策略表不是准入闸门、清单以 tools 契约文档为准），无需调整。

## 4. 状态回填

「分支」列：文档节点填目标分支（`main`），代码节点填特性分支名（规则见 [cross-repo-sync.md §5.1](../../cross-repo-sync.md#51-分支)）。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-07 | `main` | |
| tools 合入 `dev` | 2026-12-07 | `dev` | 描述补充已验收、快进合入并推送；重新部署由负责人安排 |
| docker-helm 部署测试环境 | — | — | 无增量 |
| yootun-agent 合入 `main` | 2026-12-07 | `main` | 快进合入并推送（开发侧验收通过；本地特性分支已删除） |
| 发版 | — | — | 待发版（负责人安排） |

## 5. 验收

### 5.1 开发侧自动验收清单

- [x] `pnpm --filter @yootun/dsh-managed-mcp test` 全过（验收人复跑 25/25）（含媒体生成新用例：创建 ask 且审批前假 server 零调用、查询免审批直达）；
- [x] `pnpm --filter @yootun/dsh-managed-mcp build` 通过（合入后复跑）（tsc + tsdown + `verify-plugin-runtime-bundle.mjs`）；
- [x] oxlint 对改动目录无新告警（退出码 0）；
- [x] `node yootun/scripts/typecheck-tests.mjs --package dsh-managed-mcp` 通过（合入后复跑）；
- [x] 代码、注释、测试不出现工具数量字面量（分区红线，验收人核对 diff）。

### 5.2 真机验收清单（用户执行；计费约 2 张图 + 1 条视频）

前置：设置页「智能体工具」为已连接；CI 的 `tools-worker-media-generation` 在运行（否则任务 600 秒后 `MEDIA_QUEUE_TIMEOUT`，不计费）。

服务端链路已由验收人在本机真实出图验证（2026-12-07，12.3 秒出图，台账与记账逐项核对，见 tools.dofe.ai `docs/1205/media/开发实施方案.md` §20.8）；以下清单验证的是客户端真实对话表现。

1. 「帮我生成一张…的图片」→ 弹审批卡（文案含「可能产生模型费用」）→ 同意 → 模型自动多次查询 → 回复中直接出现图片。
2. 查询阶段不再弹审批卡。
3. 再生成一张 → 再次弹审批（每次创建都确认）。
4. 「生成一个…的视频」→ 审批 → 模型持续查询直到终态 → 回复给出视频链接（分钟级；期间界面会连续出现多次查询调用，属预期）。
5. 拒绝审批 → 不发请求、无任务。
6. 用不存在的模型名让模型创建 → 明确报错、不计费。
7. 核对 tools 库 `media_generation_tasks`：`face=agent`、`created_by=本人`、状态与产物。
