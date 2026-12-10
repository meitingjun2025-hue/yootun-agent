# 2026-12-10 实施单索引

建单日期：2026-12-10 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-10 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [weixin-video-smart-collect.md](features/weixin-video-smart-collect.md) | 微信视频智能收图：用户一次发任意数量、任意顺序的图片，模型按配置的角度定义逐张归类；router 投递前钩子裁决，图片以 inject 静默入会话，2.5 s 静默窗口把连续多张合并成一次判定 turn；`im_media_stage_batch` 在服务端维护角度与暂存项的映射并返回缺口、候选、读取失败与未处理项，`im_media_reset` 在取消时清空；配套 [验收文档](features/weixin-video-smart-collect-acceptance.md) | 草案（2026-12-10）：待开发 |
| [sidebar-employee-name.md](features/sidebar-employee-name.md) | 侧边栏品牌名显示当前激活 key 解析出的员工显示名：复用 `workbench_hr_access_my_workbenches` 的 `employee` 出参，未解析时不显示（纯 mark），key 变化后自动重解析；不改 tools / docker-helm | 已合入并推送（2026-12-10）：yootun-agent → `main`；真机验收待需求方执行 |
