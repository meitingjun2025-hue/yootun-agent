
# 2026-11-30 实施单索引

建单日期：2026-11-30 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-11-30 建单的业务特性实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），模板见 [feature-template.md](../feature-template.md)。1124 至 1128 的实施单留在各自目录，不迁移。

## 实施单索引

| 实施单 | 内容 | 状态 |
|---|---|---|
| [im-feishu-wecom.md](features/im-feishu-wecom.md) | 飞书 + 企业微信（智能机器人）接入：路线 A（原生 `ctx.im` 之上接入）；飞书复用官方 `im-bundle`，企微新写 Satori 适配器；yootun 自有路由 / 渲染 / 监管 / 设置页；内核升级兼容与官方适配器切换手册。配套：[设计规格](features/im-feishu-wecom-design.md)、[阶段工单](features/im-feishu-wecom-work-orders.md) | M0–M5 已验收（自动），待真机验收（推送经用户确认） |

## 对现有功能的影响

用户可见的行为变化：

| 单 | 变化 | 谁会感受到 | 回退方式 |
|---|---|---|---|
| [飞书 + 企业微信接入](features/im-feishu-wecom.md) | 设置页新增「消息渠道」分区（绑定 / 解绑 / 状态灯）；绑定后飞书 / 企微聊天可驱动 yootun 会话并收到流式回答；产品 patch 预置通配来源 `yootun-all`，准入由路由规则按注册表启用 bot 判定，未绑定机器人时不接纳任何消息 | 绑定了机器人的用户 | 从 `@yootun/dsh-bundle-yootun` patch 移除 IM 行并回退 #12 |

## 验收分工

本单按阶段工单 M0–M5 推进，每阶段由验收人核对工单「完成定义」通过后进入下一阶段；M0–M4 全部集成后在 M5 统一测试，不分阶段上线。各单第 5 节分两张清单：5.1 开发侧自动验收，5.2 真机验收由用户执行。
