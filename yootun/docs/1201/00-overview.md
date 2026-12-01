# 2026-12-01 实施单索引

建单日期：2026-12-01 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-01 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [xhs-device-verification-fixes.md](features/xhs-device-verification-fixes.md) | P3 小红书工作台与 IM 接入合入 main 后的首轮真机验证修复轮：顶层 tab 收缩裁剪、作品页工具行对齐视频号、封面填充列宽、桌面 profile bundles 升级传导（IM 404 根因）；另两项反馈为结论性答复（趋势快照未积累、采集侧移交） | 开发完成（xhs 三项已本地提交 fd3fb08e77；桌面传导 review 中） |
