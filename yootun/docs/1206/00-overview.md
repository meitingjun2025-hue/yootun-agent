# 2026-12-06 实施单索引

建单日期：2026-12-06 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-06 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [provider-route-sync.md](features/provider-route-sync.md) | yootun 接入层 host 半启动对账：装配完成后把用户 profile patch 里 `llm-pi-ai` 行 `providers` 中 bundle 声明条目的非 models 字段对齐到 bundle 层组合值（修复升级前激活安装的整行快照漂移），有差异才写回，无差异零写入 | 已验收（待用户自动升级实测）；分支 `feat/yootun-im-weixin` |
