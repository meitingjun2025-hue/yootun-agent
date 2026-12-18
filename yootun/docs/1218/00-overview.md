# 2026-12-18 实施单索引

建单日期：2026-12-18 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-18 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [creative-workbench-openai-channel.md](features/creative-workbench-openai-channel.md) | 创作台接入 GPT Image 2.5 Sunburst（`channel=openai`）：模型选择、GPT 尺寸/参数约束、参考图上限 2、单张输出、投影与下载兼容；Tools 侧零改动，隔离环境已开放单张输出 | 隔离环境自动化验收通过，真实双图生成待用户验证 |
