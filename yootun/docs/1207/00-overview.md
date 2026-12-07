# 2026-12-07 实施单索引

建单日期：2026-12-07 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-07 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [infra-agent-media-generation.md](features/infra-agent-media-generation.md) | Agent 面媒体生成三工具审批入表：两个创建工具入 `TASK_WRITE_TOOLS`（复用任务写审批文案），`yootun_media_task_get` 入 `READ_TOOLS` 免审批，模型自主轮询不再弹「尚未归类」审批卡 | 开发侧验收通过，已合入 `main` 并推送（2026-12-07）；待真机验收与发版 |
