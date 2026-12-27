# DeepSeek Harness 0.4.0-rc.1 企业集成

2026-12-27（北京时间）核对。主责及唯一开发仓 `yootun-agent`，Tools、Token、Deploy 无协议或配置改动。按[需求](requirements.md) → [方案](implementation-plan.md) → [开发指南](development-guide.md) → [验收与交接](acceptance.md)阅读。

- `chore/sync-upstream-0.4.0-rc.1` 从当日核实的 `origin/main` 建立。调查基线为官方 0.3.0-rc.4，升级目标为已核实与 `origin/master` 一致的 0.4.0-rc.1 镜像。
- 完整 SHA 由集成提交的父链记录，不在正文中硬编码。仓库根目录执行 `git log -1 --format=%P --diff-filter=A -- yootun/docs/2026-12-27/sync-upstream-0.4.0-rc.1/OVERVIEW.md` 读取建分支起点；`git log -1 --merges --first-parent --format=%P --grep='^chore: 合并官方 0.4.0-rc.1'` 的第二列为本次合入的官方镜像。固定起点与目标另见交接提交正文。
- 先核对分支、上次交接记录和工作树，再继续首个未完成项。未授权合入企业主线、推送或发布。
