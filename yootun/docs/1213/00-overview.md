# 2026-12-13 实施单索引

建单日期：2026-12-13 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-13 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [im-bot-sidebar-groups.md](features/im-bot-sidebar-groups.md) | IM 机器人侧栏分组：每个机器人的派生工作目录登记为一个工作区，标题「平台 · 机器人名」（飞书 / 微信 / 企业微信）；该目录下的存量托管会话收编入组，新托管会话创建时入组；工作目录路径、准入、路由、审批与输出渲染不变 | 开发完成、评审两轮通过（2026-12-13）：特性分支 `feat/im-bot-sidebar-groups` 已本地提交，待维护者确认合入 `main`；真机验收待安排 |

## 推进顺序

单仓单独立项：只动 yootun-agent，tools.dofe.ai 与 docker-helm.dofe.ai 无 MCP 工具、路由或部署增量。实施单与代码同在特性分支；验收通过后由维护者确认合入 `main`，推送与发版另行确认。
