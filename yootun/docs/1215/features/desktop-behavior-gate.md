# 企业包行为测试与桌面打包门禁实施单

阶段 12 · F18 ｜ 创建：2026-12-15 ｜ [跨仓流程](../../cross-repo-sync.md) · [开发总单](yootun-reliability.md) §3.9 · [总验收单](yootun-reliability-acceptance.md) CI

## 1. 范围

候选的定制包行为测试成功后才允许打包。核实已有检查，不重复建设。开发步骤和异常处理以总单 §3.9 为准。

## 2. 契约增量

无 MCP 变化。原有品牌、构建、类型、签名和产物检查不变。

## 3. 影响面

| 仓 | 位置与处理 |
|---|---|
| A · yootun-agent | 按[登记簿](../../inline-changes.md)的自有 CI 范围，仅改 `.github/workflows/yootun-desktop-package.yml` 与 `yootun/scripts/self-test.mjs` |
| T · tools.dofe.ai | 不依赖 T 服务 |
| D · docker-helm.dofe.ai | 不借部署机跑桌面测试 |

## 4. 状态回填

2026-12-15 本地核查：仓库中只有 `yootun-desktop-package.yml` 引用企业分区；它在标签或手动触发时直接进入打包矩阵，原有自检、构建与测试类型检查没有对同一候选的企业行为测试结果建立依赖。外部系统是否曾单独运行该测试未验证，不能将其视为此工作流的必需前置条件。按[内联登记簿](../../inline-changes.md)首段，自有工作流属于第 1 层，不增加第 2 层条目。不得触发远程打包。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档 | 2026-12-15 | `feat/yootun-reliability` | 已登记；自测和主线程验收待回填 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

## 5. 验收

### 5.1 开发侧自动验收

- [ ] 核对应跑与实际包，含非 dsh 命名；隔离验证失败、取消、漏包不能打包。记录 CI 适用项的实际命令、结果、失败复验和未覆盖项。

### 5.2 用户真机验收

- [ ] 获准触发打包后核对 Windows、macOS 前置检查和安装；本地不推送或触发远程动作。
