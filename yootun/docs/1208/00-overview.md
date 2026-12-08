# 2026-12-08 实施单索引

建单日期：2026-12-08 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-08 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [sysmgmt-bot-bindings.md](features/sysmgmt-bot-bindings.md) | 系统管理工作台新增只读「机器人绑定」页签：tools 新增受系统管理权限保护的 Workbench 读工具 `workbench_im_bot_bindings_list`（无入参，返回 `im_bot_binding` 全部行，首绑时间倒序）；yootun-agent 系统管理页新增第三个页签、Host action `binding.list`，caller `sysmgmt-workbench` 可达域扩为 `hr` 与 `im`；不提供新增 / 编辑 / 解绑入口，不改既有两个页签 | 已合入并推送（2026-12-08）：tools → `yootun`，yootun-agent → `main`，本地开发分支已删除；待 CI 部署、真机验收与发版。同期独立修复（可见性解析失败自动重试）随同一批合入，见实施单附录 A |
| [sysmgmt-media-tasks.md](features/sysmgmt-media-tasks.md) | 系统管理工作台新增第 4 个只读「媒体任务」页签：复用 tools 现有 `workbench_media_tasks_list` / `workbench_media_tasks_summary`，详情复用 `workbench_media_task_get` 并做兼容性出参增量（新增 `request` 脱敏留档视图与完整 `prompt`）；列表以状态为第一信息（请求中 / 处理完成 / 处理失败 + 精确七态），请求参数、返回参数、产物与错误信息放详情弹窗；caller `sysmgmt-workbench` 可达域扩为 `hr` / `im` / `media`；不新增工具、不改 docker-helm | B1 / B2 / B3 已验收（2026-12-08）：tools 本地已提交在 `feat/media-task-get-request`，yootun-agent 本地 7 个提交在 `feat/sysmgmt-media-tasks`；隔离实例真实 e2e 通过；未推送、未合入，待用户安排真机验证与 CI 部署 |
| [weixin-video-workflow.md](features/weixin-video-workflow.md) | 微信多图生视频工作流：新包 `@yootun/dsh-im-weixin-video` 提供 5 步收图 → 汇总确认 → 单轮生成 → 微信文件卡片 + 链接兜底；每步本地暂存、确认后一次性上传 TOS；专用 preset `yootun-weixin-video` + 工具白名单 + 自动批准；`dsh-im-bots` 只增加可选策略消费，tools 与 docker-helm 零改动 | 已合入并推送（2026-12-08）：yootun-agent → `main`（2026-12-08 快进合入），本地开发分支已删除；tools 零改动无增量；待 CI 部署、真机验收与发版；验收见 [weixin-video-workflow-acceptance.md](features/weixin-video-workflow-acceptance.md) |

## 推进顺序

`sysmgmt-bot-bindings` 单独立项：tools 从 `yootun` 切特性分支实现读工具并同步计数锁、快照与契约文档；yootun-agent 从 `main` 切特性分支实现页签。契约由实施单第 2 节冻结，两仓在契约冻结后可并行开发。合入目标分支、推送与部署等维护者通知。

`weixin-video-workflow` 单独立项、单仓推进：只动 yootun-agent，tools 复用现有媒体生成三工具，docker-helm 无增量。实施单直接提交 `main`；代码从 `main` 切 `feat/weixin-video-workflow`，按 W1–W5 分阶段本地提交，真机验收通过后合入 `main`，推送与发版由维护者确认。
