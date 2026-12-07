# 2026-12-01 实施单索引

建单日期：2026-12-01 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-01 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [xhs-device-verification-fixes.md](features/xhs-device-verification-fixes.md) | P3 小红书工作台与 IM 接入合入 main 后的首轮真机验证修复轮：顶层 tab 收缩裁剪、作品页工具行对齐视频号、封面填充列宽、桌面 profile bundles 升级传导（IM 404 根因）；另两项反馈为结论性答复（趋势快照未积累、采集侧移交）；第二轮（12-02）：作品页采集入口完全对齐视频号、删除账号两步流程（清业务表 + 墓碑 + 重新登录复位，tools 新增 `account_remove` 工具与门面）、总览趋势按筛选窗口裁剪（选昨日单点）；第三轮（12-03）：会话探测改无头、短窗口趋势点靠右与单点整数刻度、粉丝「最新至 {day}」回退（tools 新增 `summary.fansLatest`）、「可用度」改名「数据覆盖」、通知条样式、作品表封面 48×48 左右填满并补行分隔线 | 已发版（`0.2.3-alpha.3.4`），真机验收通过；三轮代码与作品表封面、分隔线修复均已合入 `main` 并推送 origin |
| [im-settings-ui.md](features/im-settings-ui.md) | IM 消息渠道设置页：真机列表不刷新修复（轮询器随 section 生命周期 + 主动刷新 + revision）、按平台重构（平台 tab / 设置卡 / 空态）、机器人常用配置（工作区 / 模型覆写与跟随 DSH 默认模型） | 已发版（`0.2.3-alpha.3.4`），真机验收通过 |
| [xhs-work-detail-ingest.md](features/xhs-work-detail-ingest.md) | 小红书作品详情采集：逐篇 `note/base`（KPI 累计值 + 粉丝占比 + 观看按天）、观看来源、观众画像；四张新表（含详情批次账本）、三个新工具、Host 两个新 action。承接真机反馈「趋势仅 1 个点」与「采集侧移交」 | 已发版（`0.2.3-alpha.3.4`），真机验收通过；开发完成（tools 合入 `dev`、yootun-agent 合入 `main`；本地 e2e 通过；tools 已通过 CI 部署） |
| [xhs-work-detail-ui.md](features/xhs-work-detail-ui.md) | 小红书作品详情弹层重做（单 B）：消费 `work.detail` / `work.viewTrend`，KPI 卡 + 近 7 天观看趋势 + 观看来源圆环 + 观众画像，结构对齐抖音 / 视频号 | 已发版（`0.2.3-alpha.3.4`），真机验收通过；开发完成（已合入 main；独立 review 通过；截图矩阵与用户样式确认通过） |
| [xhs-account-overview-dashboard.md](features/xhs-account-overview-dashboard.md) | 小红书账号总览看板补齐（单 C）：账号级观看来源 / 观看时段快照入库与读取（迁移 0096、`ingest_daily` 新段）、设备端采集、顶部趋势图「观看 / 粉丝」切换（随筛选变化、含合计观看逐日 `viewDaily`）、下钻观看来源圆环、观看时段小时档图与粉丝画像重画 | 已发版（`0.2.3-alpha.3.4`），真机验收通过；开发完成（tools 合入 `dev`、yootun-agent 合入 `main`；本地 e2e、截图矩阵与独立 review 通过；tools 已通过 CI 部署） |
