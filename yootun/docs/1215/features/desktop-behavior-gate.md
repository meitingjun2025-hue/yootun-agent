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

按本地 `pnpm -r --filter '@yootun/*' list --depth=-1 --json` 枚举后逐包读取 `scripts.test`，本次基线 29 个匹配包均有行为测试，其中 `@yootun/cordis-plugin-im-adapter-wecom` 及 `@yootun/cordis-plugin-im-adapter-weixin` 不以 `dsh-` 开头。该结果仅作本次对照，工作流按候选实际清单计算，不固定数量。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档及本地验收 | 2026-12-16 | `feat/yootun-reliability` | 本地流程图、隔离候选与失败对照通过；未触发远程作业 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

### 4.1 主线程复验（2026-12-16）

`package` 矩阵依赖同一候选的 `behavior-tests`。本地解析工作流并与基线比较：标签和手动触发条件、权限、矩阵及原打包步骤相同，前置作业没有固定到其他版本、忽略失败或强制继续。仓外必需检查与远端执行情况未核实。

在已提交分支的独立副本中仅叠加两个门禁文件，不含微信在途实现。使用 Linux、Node 25.9.0、pnpm 11.28.5，离线冻结安装、注入品牌变量并显式传入副本来源版本。`node --test yootun/scripts/self-test.mjs` 38 项通过，`pnpm run build` 10 项通过，`pnpm --filter '@yootun/*' run build` 构建成功。Node 不在仓库声明的支持范围内，不能替代工作流指定版本的验证。

| 编号 | 操作与结果 |
|---|---|
| CI01 | 按清单和工作区分别核对，包括两个不以 `dsh-` 开头的适配器。`CI=true pnpm -r --workspace-concurrency=3 --no-bail --filter '@yootun/*' run test` 退出 0，实际 29 个包与门禁两轮各自的应跑、实跑集合一致，逐包恰好一次 |
| CI02 | 仅在副本改错报表数字格式期望值，`node yootun/scripts/typecheck-tests.mjs` 276 个文件通过，`node yootun/scripts/self-test.mjs --behavior-gate` 退出 1，28 包通过，仅报表包失败。小夹具中原先未匹配的包退出 0，改为 `run --fail-if-no-match test` 后阻断；零匹配和 `SIGTERM` 中止均退出 1，分别记在途取消与未调度 |
| CI03 | 恢复报表断言并逐字节比较原文件，再运行同一门禁，29 包全部通过、退出 0。临时断言不进候选；全量合并微信改动后须重新执行 |

首次小夹具借用主工作区依赖目录的软链接，包管理器同步导致主目录部分开发依赖暂时不可用。已移除该链接，在主目录执行 `pnpm install --offline --frozen-lockfile` 并重新构建通过；后续候选独立安装，不共享可写依赖目录。

## 5. 验收

### 5.1 开发侧自动验收

- [x] 核对应跑与实际包，含非 dsh 命名；隔离验证失败、取消、漏包不能打包。记录 CI 适用项的实际命令、结果、失败复验和未覆盖项。

### 5.2 用户真机验收

- [ ] 获准触发打包后核对 Windows、macOS 前置检查和安装；本地不推送或触发远程动作。
