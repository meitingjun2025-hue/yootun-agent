# 2026-12-04 实施单索引

建单日期：2026-12-04 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-04 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [xhs-batch-collect-tests-wiring.md](features/xhs-batch-collect-tests-wiring.md) | 小红书工作台批量采集的两个测试文件（16 例）从未接入包的 `test` 脚本：把 `handlers-collect-all` 与 `runner-batch` 追加进脚本，使既有验收命令真正执行它们；不改测试与被测代码 | 验收通过（已合入 main，未推送） |
