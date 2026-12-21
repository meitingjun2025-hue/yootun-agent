# 2026-12-21 实施单索引

| 实施单 | 范围 | 状态 |
|---|---|---|
| [创作台参考图安全预处理与 GPT 五张参考](features/creative-reference-preprocess.md) | 参考图原文件 ≤30 MiB、客户端上传前安全预处理、图库原件 Host 侧预处理、GPT 参考图 2→5（Seedream 5 不变、生成数量不变） | 本地独立验收通过，待部署复验 |
| [创作台提示词 @ 引用参考图](features/creative-prompt-reference-tags.md) | 提示词编辑器 @/＠ 浮层与行内参考标签（稳定绑定、失效阻断）、提交时拍平为与有序 references 一致的『图片N』文本；发送面零变化 | 本地独立验收通过，待发布后复验 |
| [创作台提示词拖入图片自动引用参考图](features/creative-prompt-drop-reference.md) | 工作台作品 img 内部拖放标识（自定义 MIME）、拖入提示词按落点插入参考标签并自动入库（图库 ID 引用 / OS 文件既有管线）、URL 形状文本防御；发送面零变化 | 隔离 Web 用户复验完成，待部署复验 |
| [创作台保存阶段行为测试稳定性](features/creative-saving-stage-ci.md) | 隔离历史查询与保存状态，确认预处理启动后再验证重置 | 本地创作台测试通过，待远端打包 |
| [抖音与 IM 机器人行为测试稳定性](features/desktop-behavior-gate-douyin-im-timing.md) | 成员/账号筛选等待明确就绪信号，IM 机器人卸载排空首装配与串行链后再清理；第二轮修分组顺序、fatal 落盘、迁移目录三处两步式竞态 | 8×4 并发压力 32/32 零失败，待远端打包 |
| [创作台进行中批次保持可见并跟随落定](features/creative-inflight-run-stays-reachable.md) | 受理后刷新近史；新建创作放弃的进行中批次转入只读跟随；历史选中的未落定 run 轮询到落定 | 本地行为门禁 30 包通过，待远端打包 |
