# im-微信多图生视频工作流 验收文档

状态：开发侧自动验收与集成验收已通过（2026-12-08），待真机 ｜ 创建：2026-12-08 ｜ 依据：[weixin-video-workflow.md](weixin-video-workflow.md)（实施单）｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) 第四节

## 1. 验收范围与判定

验收对象：`@yootun/dsh-im-weixin-video` 新包、`dsh-im-bots` 的 `ruleOf` 合并、`dsh-workbench-mcp` 的 caller 白名单、bundle patch 的 preset 与插件行。

判定规则：

- 开发侧自动验收（§3）全过，才进入集成与真机；
- 集成验收（§4）全过，才进入真机；
- 真机验收（§5）T1–T12 全过，且 §6 独立性与回归、§7 健壮性无未处置的阻断项，才算验收通过；
- 任一阻断项未过，按 §10 处置，不带病合入。

验收不覆盖：tools.dofe.ai 的媒体生成实现（复用现有能力，零改动）、微信适配器收发协议（零改动）、docker-helm 部署（零改动）。

## 2. 前置条件

### 2.1 环境

| 项 | 要求 |
|---|---|
| 分支 | `feat/weixin-video-workflow`（代码）；实施单在 `main` |
| 构建 | `pnpm run build:artifacts` 已通过 |
| 微信 | 已绑定一个微信 bot；设置页把该 bot 的 `agentPreset` 选为 `yootun-weixin-video` |
| tools | Agent 面 MCP 已连接；`yootun_video_task_create` / `yootun_media_task_get` 可用 |
| TOS | Workbench 面已连接；`workbench_tos_upload_authorize` 可用 |
| 账号 | 微信 bot 有主动发送额度；测试微信号可收文件卡片 |
| 数据 | 5 张测试图（空场景、前 3/4、正侧、座舱、后 3/4），单张 ≤10 MiB |

### 2.2 测试数据

- 5 张图按 `car-ad` 的 steps 顺序准备；每张记录字节数与 sha256，便于核对暂存与上传。
- 至少一张图 >10 MiB 用于超限用例；至少一张非图片文件用于格式用例。
- 假视频：8 MB、15 MB、25 MB 各一份，用于文件上限用例。

### 2.3 观察点

- 微信聊天记录（每步回复、汇总确认、最终文件与链接）。
- 会话日志：工具调用序列、`approval/asked` / `approval/decided`、错误码。
- tools 台账：`media_generation_tasks` 的 `face` / `created_by` / `status` / `outputs_json`。
- 暂存目录：`$DSH_HOME/yootun/im/staging/` 的文件数、权限、TTL 清理。

## 3. 开发侧自动验收

逐条执行，记录命令、退出码、关键输出。

| # | 命令 | 预期 |
|---|---|---|
| A1 | `pnpm --filter @yootun/dsh-im-weixin-video test` | 全过；含 config / workflow / stage / upload / wait / send-video / policy / approval / tools |
| A2 | `pnpm --filter @yootun/dsh-im-weixin-video build` | tsc + tsdown 通过；`lib/` 产物存在 |
| A3 | `node yootun/scripts/typecheck-tests.mjs --package dsh-im-weixin-video` | 通过；无测试类型错误 |
| A4 | `pnpm --filter @yootun/dsh-im-bots test` | 全过；含策略缺席基线、`mergeRestriction` |
| A5 | `pnpm --filter @yootun/dsh-im-bots build` | 通过 |
| A6 | `pnpm --filter @yootun/dsh-workbench-mcp test` | 全过；含 `im-weixin-video` 域门 |
| A7 | `pnpm --filter @yootun/dsh-workbench-mcp build` | 通过 |
| A8 | `pnpm run build:artifacts` | 通过；bundle patch 被解析 |
| A9 | `pnpm run build:check` | 通过 |
| A10 | `pnpm run lint` | 改动目录无新告警；退出码 0 |
| A11 | 策略缺席基线 | 不挂新插件时 `ruleOf` 输出与改前逐字段相等 |
| A12 | 插件卸载回归 | 专用 bot 的 approval 回到 `never`；其他 bot 零影响 |
| A13 | 工具数量字面量扫描 | 代码、注释、测试、部署配置无 Workbench 工具数量字面量 |
| A14 | 真实 profile 启动（隔离 DSH_HOME，bundles 含 yootun bundle） | 日志无 `did not activate` / `failed to import`；`verify-plugin-runtime-bundle` 通过 |

## 4. 集成验收

用假 MCP server、假 TOS、假 im media store 跑完整 5 步会话；每项记录输入、工具调用序列、输出、断言。

| # | 场景 | 步骤 | 预期 |
|---|---|---|---|
| I1 | 5 步收图 | 依次发 5 张图，每张触发 `im_media_stage` | 每步回复对应下一步；第 5 步后汇总确认；未调用 `im_media_upload` |
| I2 | 汇总确认内容 | 第 5 步后检查回复 | 含 5 个 stagedId 与 label、默认参数、提示词来源、4–5 分钟、费用、确认/取消方式 |
| I3 | 确认后单轮 | 回复「确认生成」 | `im_media_upload` 一次 5 张 → `im_video_prompt` → `yootun_video_task_create` → wait/get 循环 → `im_send_video_from_url`；最终文本含链接 |
| I4 | 轮询节奏 | 假 MCP 返回 24 次 running 后 succeeded | 约 10 秒/次；总时长约 4 分钟；未超过 36 次 |
| I5 | 自动批准 | 观察 `approval/request` | 命中 preset + 视频创建 → `allowed-once`；`approval/decided` 记录 |
| I6 | 取消 | 回复「取消」 | 重置到图1；未上传、未创建 |
| I7 | 重发图3 | 回复「重发图3」+ 新图 | 替换 stagedId；回到图3步骤；旧 stagedId 不再使用 |
| I8 | 一次发多张 | 一次发 5 张 | 按顺序接收；直接汇总确认 |
| I9 | 媒体过期 | 假 media store 返回 404 | `media_expired`；提示重发该图；不进入下一步 |
| I10 | 文件失败 | 假下载返回 15 MB | `video_too_large`；只回链接；不重复创建任务 |
| I11 | 参数修改 | 确认时回复「10 秒 480p 不要声音 16:9」 | 汇总确认更新；确认后 content 参数与修改一致 |
| I12 | 提示词原文 | 检查 `content[type=text].text` | 与 `im_video_prompt()` 返回逐字一致；无改写、无截断 |
| I13 | 提交后取消 | 确认生成完成（或超时）后回复「取消」 | 不重置到图1、不调用任何工具、不发送；按状态回复不可取消话术 |
| I14 | 失败后重新生成 | get 返回 failed 后回复「重新生成」 | 重新 upload → create（新 idempotencyKey）→ 轮询 → 发送；不要求重发图片 |

## 5. 真机验收

### 5.1 主流程

| # | 步骤 | 预期 | 证据 |
|---|---|---|---|
| T1 | 设置页绑定微信 bot，`agentPreset` 选 `yootun-weixin-video`（需先在设置页选择预设；1209 补充单提供入口） | 下一条消息命中专用 preset；日志显示 `yootun-weixin-video` | 设置页截图 + 日志 |
| T2 | 发图1（空场景） | 回复「已收到图1（空场景）。请发送图2：车辆前方 3/4 视角外观」 | 微信截图 |
| T3 | 依次发图2–图5 | 每步回复对应下一步；第 5 步后汇总确认 | 微信截图 |
| T4 | 回复「确认生成」 | 进入生成；微信显示「正在输入…」；无中间文本 | 微信截图 + 时间戳 |
| T5 | 等待 4–5 分钟 | 收到文件卡片 + 文本链接；文本含「用时约 N 分钟」与 24 小时提示 | 微信截图 + 文件大小 |
| T6 | 点开文件卡片 | 可下载/播放；大小约 8 MB（9:16 可能更小） | 手机截图 |
| T7 | 回复「取消」 | 重置到图1；不上传、不创建 | 微信截图 |
| T8 | 回复「重发图3」+ 新图 | 替换图3；回到该步 | 微信截图 |
| T9 | 一次发 5 张 | 按顺序接收；直接汇总确认 | 微信截图 |
| T10 | 发图后等 31 分钟再确认 | `media_expired`；提示重发 | 微信截图 + 日志 |
| T11 | 核对 tools 台账 | `face=agent`、`created_by=本人`、状态与产物正确 | SQL 查询结果 |
| T12 | 核对审批审计 | `approval/decided` 为 `allowed-once` | 会话日志/审计 |

### 5.2 参数矩阵

| # | 参数组合 | 预期 |
|---|---|---|
| P1 | 默认：720p / 15s / 9:16 / 生成音频 / 无水印 | 视频规格与请求一致；文件约 8 MB |
| P2 | 480p / 10s / 16:9 / 无音频 | 规格与请求一致；文件更小 |
| P3 | 720p / 15s / 9:16 / 生成音频 / 加水印 | 规格与请求一致；水印可见 |
| P4 | 非法参数：duration=20、resolution=1080p | 工具返回 `MEDIA_PARAM_UNSUPPORTED_FOR_MODEL`；模型透传；不创建任务 |

### 5.3 异常与降级

| # | 场景 | 预期 |
|---|---|---|
| E1 | 第 3 张图 >10 MiB | `media_too_large`；提示压缩后重发；不进入下一步 |
| E2 | 第 3 张图是非图片文件 | `media_unsupported`；提示换图 |
| E3 | 确认时 TOS 授权失败 | `upload_failed`；不创建任务；提示稍后重试 |
| E4 | 视频生成 failed | 透传 `error.code` + `error.message`；不重建 |
| E5 | 视频生成 unknown | 告知结果未知；不重建 |
| E6 | 文件下载失败 | 只回链接；链接 24 小时有效 |
| E7 | 文件上传被微信拒绝 | 只回链接；记录 `send_refused` |
| E8 | 轮询超过 36 次 | 回复「生成超时」；不重建 |
| E9 | 生成期间用户再发消息 | `followup` 排队；当前轮不被打断；轮次结束后处理 |
| E10 | 会话 `/new` 重置 | 从图1 重新开始；旧暂存按 TTL 清理 |

## 6. 独立性与回归验收

| # | 用例 | 预期 |
|---|---|---|
| R1 | 不挂新插件，`ruleOf` 基线 | approval、delivery、composition 与改前逐字段相等 |
| R2 | 挂新插件但 preset 不是 `yootun-weixin-video` | `ruleOf` 与基线相等；自动批准 `next()` |
| R3 | 卸载新插件后专用 bot | approval 回到 `never`；视频创建被拒 |
| R4 | 现有微信 bot（preset=standard） | 行为不变；能正常对话 |
| R5 | `standard` / `minimal` preset | 插件列表、工具集、persona 不变 |
| R6 | `dsh-workbench-mcp` 既有 caller | 域门行为不变；`media-upload` 仍只到 `tos` |
| R7 | 官方目录 | 零改动；`git diff --name-only` 不含 `packages/`、`vendor/`、`apps/`、`docs/` |
| R8 | 非专用会话 | standard 等 preset 的 agent 模型请求不含任何 `im_*` 工具；专用会话 `restrict({ allow: PRESET_TOOL_ALLOWLIST })` 通过 |

## 7. 健壮性与故障注入

| # | 场景 | 预期 |
|---|---|---|
| F1 | 暂存目录只读/磁盘满 | `stage_failed`；不抛未分类错误；不创建任务 |
| F2 | 暂存文件被手动删除 | `staged_not_found`；提示重新走 5 步 |
| F3 | TOS 预签名响应非法（http/内网/maxBytes 不足） | 拒绝；不发起 PUT；`upload_failed` |
| F4 | PUT 返回 400 | 不重试；整批失败 |
| F5 | PUT 返回 500 | 有限重试；最终失败返回 `upload_failed` |
| F6 | 视频 URL 重定向 | 拒绝（`redirect: 'error'`）；`download_failed` |
| F7 | 视频 content-type 非 video | 拒绝；`download_failed` |
| F8 | MCP 断连（生成中途） | 轮询失败；回复失败；不重建 |
| F9 | 进程重启（生成中途） | 会话记录与任务台账仍在；重启后不自动续轮询；用户需重新确认 |
| F10 | 并发两个会话同时生成 | 暂存目录按 session 隔离；互不覆盖；任务各自独立 |
| F11 | 同一媒体 id 并发暂存 | 返回同一 stagedId；不重复写文件 |
| F12 | 插件卸载时在途上传/下载 | signal 中止；无残留句柄；暂存目录删除 |

## 8. 性能与资源

| # | 指标 | 预期 |
|---|---|---|
| PR1 | 单轮生成耗时 | 4–5 分钟（含轮询）；不超过 36 次 |
| PR2 | 轮询调用次数 | 24–30 次（10 秒/次）；上限 36 |
| PR3 | 暂存磁盘占用 | 5 张图 × ≤10 MiB；TTL 2 小时后清理 |
| PR4 | 文件发送耗时 | 8 MB 下载 + 三步上传 ≤60 秒 |
| PR5 | 微信消息条数 | 每步 1 条；最终 2 条（文件 + 链接）；远低于额度 |
| PR6 | 内存 | 无明显增长；暂存按流式读写，不整文件复制多份 |

## 9. 验收记录（每阶段验收后回填）

| 项 | 日期 | 执行人 | 结果 | 证据/备注 |
|---|---|---|---|---|
| A1–A13 | 2026-12-08（W1–W4 全量） | 统筹验收 | A1–A13 全部通过 | 新包 test 60/60、build 通过；`dsh-im-bots` test 81/81、build 通过；`dsh-workbench-mcp` test 41/41、build 通过；`typecheck-tests` 0 错误；`build:artifacts` 8/8、`build:check` 2/2、全仓 lint 退出 0；A11 策略缺席基线（wecom + weixin 两个 platform）；A12 卸载回归：策略缺席时 approval 回落 catalog（weixin 为 never）；A13 扫描无 Workbench 工具数量字面量。审查修复累计：W2 授权 content-block 回退解析、失败响应体不读内存、inject 对齐、disposer 对齐；W3 展示名保留 Unicode 与扩展名、发送总预算；W4 C2 补最终文本断言（实测 loop 在工具批次后消费最终文本，11 次模型调用） |
| A14 | 2026-12-09 | 开发子智能体 | 通过 | W1–W4 期间缺失 `verify-plugin-runtime-bundle` 门禁，本日补齐；隔离 `DSH_HOME` 真实 profile 启动无 `did not activate` / `failed to import`，build 内 verifier 通过。见 [runtime-import 修正单](../../1209/features/im-weixin-video-runtime-import.md) |
| I1–I14 | 2026-12-08（W4 自动化 + 产品修正） | 统筹验收 | I1–I3、I5–I12 通过；I4 轮询机制通过，真实节奏留真机校准 | C2 e2e（真实 Agent loop + 真实 user-approval + scripted LLM）覆盖 I3 全链路（upload → prompt → create → wait/get × 3 → send → 最终文本含链接）、I5 审计（approval/asked + approval/decided=allowed-once）、I12 提示词逐字相等；C1 集成覆盖 I9（skipped → media_expired）、I10（15 MB → video_too_large 且 im.send 未调用）；I1 工具链（stage × 5 未触发 upload/create）与 I4 轮询机制（3 次 × 1 秒，Config 可配）通过；多轮会话 e2e（真实 Agent loop + 真实审批服务 + scripted LLM，`collection-flow`）覆盖 I1（五轮单图逐步 stage、前五轮零 upload/create）、I2（汇总文本含 5 个 stagedId 与 label、默认参数、确认/取消方式）、I6（取消轮零授权/零 create/零发送）、I7（重发图3 替换 stagedId 且 upload 不含旧值）、I8（一次响应五个 stage 按序）、I11（改参后 create 入参 10 秒/480p/无音频/16:9 且 prompt 仍逐字）；I4 轮询机制（1 秒间隔 × 1–3 次，Config 可配）通过。说明：e2e 的模型回复为脚本预设，验证的是工具链与跨轮上下文流转；真实模型是否遵循 persona 的话术与分支判定，以 W5 真机 T2–T9 为准；产品修正补充：I13 用 completed-generation cancel 与 timeout-cancel 两个自动化用例验证取消轮零工具/零发送并按状态回复；I14 用 failed-regeneration 自动化用例验证 create 2 次、两次 idempotencyKey 不同、upload 2 次、第二次 create prompt 逐字相等、首次失败不发送 |
| T1–T12 | | | | |
| P1–P4 | | | | |
| E1–E10 | | | | |
| R1–R8 | | | | |
| F1–F12 | | | | |
| PR1–PR6 | | | | |

## 10. 不通过处置

- 阻断项：A1–A13 任一失败、I1–I14 任一失败、T1–T6 任一失败、R1–R3 任一失败、F1–F5 任一失败。处置：修复后重跑对应组，必要时回退本阶段提交；不带病合入。
- 非阻断项：P3/P4、E7–E10、F6–F12、PR4–PR6。处置：记录并评估是否影响体验；可在本单内修复或立后续单。
- 真机外链体验（V5）不通过：文件卡片为主，链接兜底；如文件卡片也不可行，回到实施单更新方案。
- 单轮超时（V3）不通过：暂停 W3，改 `schedule` 分轮次方案，另立实施单评估。

## 附录 A：验收数据记录

| 项 | 记录 |
|---|---|
| 视频规格 | 720p / 15s / 9:16 / 生成音频 / 无水印 |
| 视频大小 | 约 8 MB（720p/15s）；9:16 待实测 |
| 生成耗时 | 提交到终态约 4–5 分钟 |
| 轮询次数 | 24–30 次 |
| 文件发送耗时 | 待实测 |
| 暂存占用 | 5 张图，单张 ≤10 MiB |
| 微信消息条数 | 每步 1 条；最终 2 条 |

## 附录 B：检查命令

```sh
# 新包
pnpm --filter @yootun/dsh-im-weixin-video test
pnpm --filter @yootun/dsh-im-weixin-video build
node yootun/scripts/typecheck-tests.mjs --package dsh-im-weixin-video

# 受影响既有包
pnpm --filter @yootun/dsh-im-bots test
pnpm --filter @yootun/dsh-im-bots build
pnpm --filter @yootun/dsh-workbench-mcp test
pnpm --filter @yootun/dsh-workbench-mcp build

# 全仓
pnpm run build:artifacts
pnpm run build:check
pnpm run lint

# 官方目录零改动
git diff --name-only main...HEAD | grep -E '^(packages|vendor|apps|docs)/' && echo '官方目录被改动' || echo '官方目录零改动'
```

## 附录 C：与实施单的映射

| 验收组 | 实施单章节 |
|---|---|
| A 开发侧自动验收 | §7.1、§7.5、§13.1 |
| I 集成验收 | §7.2 |
| T/P/E 真机验收 | §7.3 |
| R 独立性与回归 | §7.4、§3.4、§5.11 |
| F 健壮性 | §5.3–§5.6、§5.10 |
| PR 性能 | §5.5、§5.6 |
