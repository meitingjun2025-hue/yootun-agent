# wx-登录晚 resolve 用例时序竞态修复 实施单

状态：草案 ｜ 创建：2026-12-04 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md)

## 1. 范围

背景：视频号工作台 `tests/p0-fixes.test.ts` 的用例「loginWithQrCode abort 后 factory 晚 resolve：close + 二次清理，无 pending-* 残留」偶发失败，断言「factory 应在 abort 后晚 resolve」实际为 false。[1204 守卫单](test-wiring-guard.md) 的独立 review 在与 lint、doc-sync 并发满载时观察到 1 次；2026-12-04 在 10 核机器上以 3 倍核数的忙循环压满 CPU，该用例 30 次运行失败 18 次，失败运行耗时约 3.2 秒（3 秒轮询到期）。

根因（测试的时序假设错误，产品行为正确）：用例在 `controller.abort()` 之前只固定等待 10 毫秒，默认此时 `loginWithQrCode` 已调用 `chromeFactory` 并进入等待循环。产品侧（`src/session.ts` 的 `loginWithQrCode`）先 `await ensureProfileDir(...)` 异步建目录，再 `checkAbort()`，之后才调用 factory。CPU 满载时 10 毫秒不够，abort 赶在目录准备完成之前到达，`checkAbort()` 抛出、函数以 `login_aborted` 返回，factory 从未被调用，`lateResolved` 永远为 false。确定性复现：abort 前不等待时 factory 未被调用；等到 factory 被调用再 abort 时，factory 晚 resolve、context 被 close、无残留。

做（只改该用例）：

- 屏障取代固定等待：factory 入口放行一个 deferred，用例等到它才 `abort()`；`launchWithTimeout` 经微任务调用 factory，而 abort 监听在此之前已同步注册，所以「factory 已被调用」即保证 abort 必然赢得 launch 的 race。abort 前断言 factory 尚未 resolve，固定「晚 resolve」场景。
- 完成信号取代轮询：把 `trackCleanup` 登记的 promise 收集起来，登录结果返回后等待它们落定（5 秒超时只兜底挂起），再直接断言 `lateResolved`、`closeCalled` 与 profiles 目录无 `pending-*` 残留；删除两段带 3 秒期限的轮询。

不做：

- 不改产品源码（行为正确）；不改同文件其它用例；文件名按分区约定沿用（既有带批次号的文件名保持不动）。
- 不以提高超时、重试、放宽断言或加睡眠的方式处理。

## 2. 契约增量

无（纯测试改动；用例数不变，文件已在 `test` 脚本内，接线守卫不受影响）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/plugins/dsh-wx-channels-workbench/tests/p0-fixes.test.ts` | 一个用例的同步方式 | 是 | 根因所在 |
| yootun-agent | `yootun/plugins/dsh-wx-channels-workbench/src/**` | 不改 | 否 | 产品行为正确 |
| yootun-agent | 同包 `package.json`、`vitest.config.ts` | 不改 | 否 | 文件集与脚本未变 |
| yootun-agent | `yootun/scripts/test-wiring.mjs`、`typecheck-tests.mjs`、`self-test.mjs` | 不改 | 否 | 守卫口径不受影响 |
| tools.dofe.ai / docker-helm.dofe.ai | — | 不改 | 否 | 纯本仓测试 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-04 | `main` | 建单 |
| yootun-agent 合入 `main` | | `feat/wx-late-resolve-test-race` | 开发由 Claude Code 子代理执行（`glm-5.3-flash`，推理强度 high），独立 review 子代理（同一配置）验证后合入 |
| tools 合入 `dev` | — | — | 不适用 |
| docker-helm 部署测试环境 | — | — | 不适用 |
| 发版 | — | — | 不适用（测试不随包发布） |

## 5. 验收

- [x] 改前（2026-12-04 实测）：CPU 满载下该用例 30 次失败 18 次，失败日志为「factory 应在 abort 后晚 resolve」；abort 先于目录准备时 factory 未被调用（确定性复现）。
- [ ] 改后正常负载：该用例通过，用例内不再有固定睡眠。
- [ ] 改后压力（同一负载配方：3 倍核数忙循环，压满期间顺序运行该用例 30 次）：0 失败。
- [ ] 视频号包测试全过：node --test 8 文件 130 例、vitest 3 文件 123 例（用例数不变）。
- [ ] 测试类型门禁 `--package dsh-wx-channels-workbench` 0 条；self-test 26 过。
- [ ] `pnpm run lint`、`git diff --check` 干净；改动仅限该文件该用例。
- [ ] 实施单第 4 节回填完整。
