# 2026-12-09 实施单索引

建单日期：2026-12-09 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-09 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [im-bot-preset-picker.md](features/im-bot-preset-picker.md) | IM 设置页机器人常用配置新增「智能体预设」行：选择列表读取 `agentPresets.list()`，保存具体 preset 写 `composition.agentPreset`，选择「跟随默认」清除该键；服务端 `dsh-im-bots` 与跨仓部署零改动 | 已合入并推送（2026-12-09）：yootun-agent → `main`，本地开发分支已删除；设计评审待安排 |
| [im-weixin-video-runtime-import.md](features/im-weixin-video-runtime-import.md) | IM 微信视频插件改从 `dsh-media-upload` 包根导入类型与实现，build 接入 runtime bundle verifier，并用纯 Node 导入与真实 profile 启动阻断产物面回归 | 已合入并推送（2026-12-09）：yootun-agent → `main`，本地开发分支已删除 |
| [im-weixin-video-tool-scope.md](features/im-weixin-video-tool-scope.md) | 微信视频插件拆为根级 policy 角色与专用 preset tools 角色：六个 `im_*` 工具只挂 `yootun-weixin-video`，standard 等会话模型请求不可见 | 已合入并推送（2026-12-09）：yootun-agent → `main`，本地开发分支已删除 |
| [im-bot-video-quota.md](features/im-bot-video-quota.md) | 微信机器人视频配额与员工归属：MCP 操作者从 `unknown` 改为员工 `account`、`im_bot_binding` 回填员工与长期视频配额、`media_generation_tasks` 记录创建人与机器人 ID、微信链路自动附加 `robotId` 并扣减、管理台调整额度与展示归属；配套 [验收文档](features/im-bot-video-quota-acceptance.md) 与 [UI demo 浅色](features/assets/im-bot-video-quota/ui-demo-light.png) / [深色](features/assets/im-bot-video-quota/ui-demo-dark.png) | 首轮已合入并推送（2026-12-09）：tools → `yootun`、yootun-agent → `main`；微信链路本地 e2e 通过，yootun-agent 第二轮待合入；线上真机待验收 |
