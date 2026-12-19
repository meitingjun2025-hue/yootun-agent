# 2026-12-15 实施单索引

| 实施单 | 范围 | 状态 |
|---|---|---|
| [企业首页标语](features/brand-home-headline.md) | 升级到 0.3.0-rc.2 后保留企业标语，不随官方账号登录状态切换 | 自动化与 Web 验证通过，桌面真机待验 |
| [企业 TypeScript 编译入口](features/typescript-compiler.md) | 企业包构建和测试类型检查统一使用仓库编译器入口 | 构建、测试和仓库检查通过 |
| [三仓可靠性修复：开发实施总单](features/yootun-reliability.md) · [总验收单](features/yootun-reliability-acceptance.md) | 19 项有效发现、六个优先交付单元、生命周期检查、旧功能回归与回退；F06 撤销 | 隔离联调与真机结果已回填，未发布 |
| [媒体任务排队截止](features/media-queue-deadline.md) | F01 · 超期领取拦截、对账与消费恢复 | 本地通过，停机恢复待授权演练 |
| [微信视频编排与回复时延](features/weixin-video-orchestration.md) · [专项验收单](features/weixin-video-orchestration-acceptance.md) | F02、F08、F15 · 保留识图与纠正，收图、确认、生成、回执、重启恢复和固定回复时延单阶段验收 | 十类离线时延与真机分项通过，M08 回放受限 |
| [三平台报表再生成与轮询](features/report-regeneration.md) | F03、F09 · 跟踪实际受理版本，避免慢响应误报和导出错版 | 三平台打开与重新生成通过 |
| [小红书仿写提交恢复与取消](features/xhs-rewrite-recovery.md) | F04、F11 · 复用原请求、按真实终态展示取消结果 | 用户重新提交仿写通过 |
| [IM 机器人登记与解绑顺序](features/im-binding-order.md) | F05 · 同目标顺序上报与结果核对 | 飞书完整真机流程、微信聊天与解绑重绑通过，企微未确认 |
| [工作台连接换代与卸载](features/workbench-connection-lifecycle.md) | F07 · 隔离旧握手、刷新与在途调用 | 本地通过，真实双身份与断网恢复待验 |
| [机器人额度调整键长度](features/quota-key-length.md) | 阶段 7 · F10 | 本地通过，真实网关和管理员真机待验 |
| [激活及更换凭据恢复](features/activation-recovery.md) | 阶段 8 · F12 | 本地通过，双身份真机待验 |
| [报表投递次数与宽限](features/report-dispatch.md) | 阶段 9 · F13 | 本地迁移与 Worker 联调通过，生产队列未验 |
| [抖音成员与成功收据一致性](features/member-receipt.md) | 阶段 10 · F14 | 同库并发、事务回滚及客户端核对本地通过，真机待验 |
| [兼容发布与消费健康核验](features/deployment-readiness.md) | 阶段 11 · F16、F17 | 发布顺序、进程池与分页离线通过；真实消费和混合版本待验 |
| [企业包行为测试与桌面打包门禁](features/desktop-behavior-gate.md) | 阶段 12 · F18 | 隔离候选和失败对照通过，远端矩阵未验 |
| [目录说明、局部映射与共享队列](features/catalog-and-ownership.md) | 阶段 13 · F19、F20、LC06 | 目录和映射本地通过，跨产物共享队列阻断 |
| [创作台 · 图片生成与本地图库](features/creative-workbench.md) · [验收](features/creative-workbench-acceptance.md) | Tools 统一调度 1–4 张，工作台与 Agent 同步支持批量；独立入口、员工权限及本机永久图库 | GPT 与 Seedream 单张生图已通过[部署后验收](../1218/creative-workbench-acceptance.md)，批量另行验收 |
