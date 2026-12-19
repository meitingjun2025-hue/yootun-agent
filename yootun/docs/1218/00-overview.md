# 2026-12-18 实施单索引

建单日期：2026-12-18 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-18 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [wx-video-response-speed.md](features/wx-video-response-speed.md) | 微信视频快捷查询、标准回复收尾及历史图片按需加载 | [Windows 真机验收通过](../1219/features/weixin-video-review.md) |
| [creative-workbench-unknown-recovery.md](features/creative-workbench-unknown-recovery.md) | 创作台未知结果按原意图键只读核实与找回（消费 tools 的 `workbench_image_task_lookup`）：Host 只读 action + 受控迁移 submissionUnknown→tracking + 客户端有界自动核实与手动找回；绝不猜配、重发或复活已移除记录 | [2026-12-19 部署后复验通过](creative-workbench-acceptance.md) |
| [creative-workbench-narrow-viewport-unknown-states.md](features/creative-workbench-narrow-viewport-unknown-states.md) | 创作台窄视口（约 970）保留紧凑近史栏、unknown/rejected 中央改棋盘格舞台并显示过滤后的稳定诊断码、无远端 ID 空记录确认后从最近生成本机隐藏移除（保留幂等凭据防同键重发） | [2026-12-19 部署后复验通过](creative-workbench-acceptance.md) |
| [creative-workbench-openai-channel.md](features/creative-workbench-openai-channel.md) | 创作台接入 GPT Image 2.5 Sunburst（`channel=openai`）：模型选择、GPT 尺寸/参数约束、参考图上限 2、单张输出、投影与下载兼容；已开放单张输出 | [2026-12-19 部署后复验通过](creative-workbench-acceptance.md) |
| [creative-workbench-formal-downloads.md](features/creative-workbench-formal-downloads.md) | 企业桌面组合配置 Ark 和 GPT 的成品下载来源，覆盖无本地补丁时的模型可见性和生成开关 | [2026-12-19 部署后复验通过](creative-workbench-acceptance.md) |
| [creative-workbench-generation-stage.md](features/creative-workbench-generation-stage.md) | 工作台本次生成态舞台：修复提交后中央闪旧图再空白（提交在途不回退近史），中央改为棋盘格+星光+单一状态文本+本次提示词/参数的生成态呈现；纯客户端呈现层，Host/Tools 零改动 | [2026-12-19 部署后复验通过](creative-workbench-acceptance.md) |
| [creative-workbench-canvas-actions.md](features/creative-workbench-canvas-actions.md) | 创作台预览操作栏按中栏宽度单行排列 | [2026-12-19 部署后复验通过](creative-workbench-acceptance.md) |
| [creative-workbench-canvas-pan.md](features/creative-workbench-canvas-pan.md) | 创作台图片直接拖动、按适窗尺寸缩小 | [2026-12-19 部署后复验通过](creative-workbench-acceptance.md) |
| [im-platform-neutral-facade.md](features/im-platform-neutral-facade.md) | 门禁平台中立扫描回归：净化缺省与 `/new` 欢迎平台约定下沉 `dsh-im-kit`，业务插件源码零平台字面量 | 本地专项验收通过，待远端打包 |
| [creative-runs-dispose-determinism.md](features/creative-runs-dispose-determinism.md) | 创作台 dispose 迟到受理用例改 `gatedConnector.entered` 确定性屏障，去掉 500 次轮询脆弱等待 | 本地专项验收通过，待远端打包 |
| [hr-ledger-render-ready.md](features/hr-ledger-render-ready.md) | 调休台账等待搜索结果实际渲染 | 本地专项验收通过，待远端打包 |
| [im-bots-workspace-cleanup.md](features/im-bots-workspace-cleanup.md) | IM 机器人测试等待挂载后再清理工作目录 | 本地通过，待远端打包 |
| [wx-video-standard-reply-hardening.md](features/wx-video-standard-reply-hardening.md) | 微信视频五项真机缺陷修复：动作分件键入站身份化防冷启动回执冲突、成功用时按终态时刻冻结、/new 后零记录答复明确当前会话局限、齐图核对单不受 reply 模式影响、用户可见提醒媒体 id 替换为发送序号 | 开发与自测完成，待 review 验证 |
