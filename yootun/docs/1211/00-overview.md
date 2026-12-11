# 2026-12-11 实施单索引

建单日期：2026-12-11 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-11 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [weixin-video-second-template.md](features/weixin-video-second-template.md) | 微信视频第二个广告模板：`versions[]` 增加 `car-ad-10s`（前脸 / 正侧 / 车尾 / 内饰 / 场地，10 秒）；新增会话级模板选择与宿主工具 `im_workflow_select`，`im_workflow_spec` 出参增加版本列表；开场提示列出全部模板供用户选择，直接发图仍按默认模板走现有流程；切换模板清空该会话已整理图片 | 开发完成、评审两轮通过（2026-12-11）：特性分支 `feat/weixin-video-second-template` 已本地提交，待维护者确认合入 `main`；真机验收与发版待安排 |
| [weixin-video-experience-refinement.md](features/weixin-video-experience-refinement.md) | 微信视频机器人体验优化：模板 1 提示词通用化、两个模板加车牌约束、汇总确认分两条消息、确认词放宽为带「确认」、生成中文案、微信扫码绑定默认视频预设并发欢迎语、模板示例图、模板 1 角度名称对齐示例图；验收文档见 [weixin-video-experience-refinement-acceptance.md](features/weixin-video-experience-refinement-acceptance.md) | 开发侧与本地集成验收通过（2026-12-11）：特性分支 `feat/weixin-video-experience-refinement`；欢迎语按真机事实改为绑定人第一条文字消息时作答，失败回复改为固定中文话术，汇总正文精简；已合入 `main`（2026-12-11）；真机验收进行中（T9、T10、T12 已确认），发版另行确认 |

## 推进顺序

单仓单独立项：只动 yootun-agent，tools.dofe.ai 与 docker-helm.dofe.ai 无 MCP 工具、路由或部署增量。实施单与代码同在特性分支；验收通过后由维护者确认合入 `main`，推送与发版另行确认。
