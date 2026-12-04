# 2026-12-03 实施单索引

建单日期：2026-12-03 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-03 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [hr-comptime-ledger.md](features/hr-comptime-ledger.md) | HR 工作台首个模块「调休管理」（RQ-2026-016）：tools 新建 HR 域与 `workbench_hr_comptime_*` 12 个工具（企微 CSV 导入预览 / 确认、员工按「申请人账号」自动建档、逐笔台账、最早到期优先扣减、导出、审计），yootun-agent 新插件 `dsh-hr-workbench` 两页（加班导入 / 调休台账）+ Workbench 域门 `hr`；不做权限判断、不引入 tenant_id；§2 细化到 Pydantic 模型 / 错误码 / 分类算法 / DDL 级表结构 / MCP 信封约束，§3 列三仓逐文件集成点与契约测试更新清单，配 UI 原型三张与脱敏样本 | 草案（待需求方确认后动代码） |
| [xhs-overview-account-filter.md](features/xhs-overview-account-filter.md) | 小红书账号总览页筛选条补「账号」下拉选择：OverviewPage 接收账号列表渲染下拉项，与账号表现表行选中互通，对齐视频号筛选条（账号 → 时间窗 → 排序） | 验收通过（已本地提交，未推送） |
