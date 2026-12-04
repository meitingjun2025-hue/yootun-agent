# 2026-12-04 实施单索引

建单日期：2026-12-04 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-04 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [wx-late-resolve-test-race.md](features/wx-late-resolve-test-race.md) | 视频号「factory 晚 resolve」用例偶发失败：abort 前固定等 10 毫秒在 CPU 满载下不够，abort 早于目录准备、factory 从未被调用（产品行为正确）；改为 factory 被调用的屏障 + 晚清理 promise 完成信号，只改该用例 | 验收通过（已合入 main，2026-12-04 推送 origin） |
| [test-wiring-guard.md](features/test-wiring-guard.md) | yootun 测试入口接线守卫：文件名像测试的文件必须被包的 `test` 脚本执行（`node --test` 路径或 vitest `include`），否则测试类型门禁与 self-test 失败；新模块 `test-wiring.mjs` + 表驱动用例 + 真实仓库断言；顺手接入盘点出的唯一遗留（视频号 `source-conventions` 2 例） | 验收通过（已合入 main，2026-12-04 推送 origin） |
| [xhs-batch-collect-tests-wiring.md](features/xhs-batch-collect-tests-wiring.md) | 小红书工作台批量采集的两个测试文件（16 例）从未接入包的 `test` 脚本：把 `handlers-collect-all` 与 `runner-batch` 追加进脚本，使既有验收命令真正执行它们；不改测试与被测代码 | 验收通过（已合入 main，2026-12-04 推送 origin） |
