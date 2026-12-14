# 2026-12-14 实施单索引

建单日期：2026-12-14 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-14 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [douyin-account-members.md](features/douyin-account-members.md) | 抖音账号成员：每个账号新增编导（多人，上限 5）、运营、拍摄、剪辑四个角色，取值从员工信息表选择（限「新媒体部」）；总览排行表只增「编导」列，原「负责人」筛选改为单一「成员」筛选（任一角色命中）；账号主理人（原 `owner`）字段与数据保留，本期不展示不可编辑；AI 报表账号表的「账号负责人」列换成「成员」列（显示编导花名，悬停显示四个角色的花名，生成时快照）；排期表本期不动 | 实施中（2026-12-14 起）：需求方审查通过；tools 与 yootun-agent 各在 `feat/douyin-account-members` 上按工单推进，进度见实施单 §0.2 |

## 推进顺序

三仓立项：tools.dofe.ai（契约、数据与筛选）→ docker-helm.dofe.ai（部署测试环境，无路由 / 队列 / env 增量）→ yootun-agent（消费）。实施单与代码的分支策略见 [cross-repo-sync.md §5.1](../cross-repo-sync.md#51-分支)；验收通过后由维护者确认合入，推送与发版另行确认。

建单时的前置事实：tools `yootun` 分支的 `tests/yootun/test_contract.py` 存在与 `registry.py` 不一致的过时计数断言（实测失败），本单 W0 先修基线再叠加增量，见实施单 §0.2 与 §6.3。
