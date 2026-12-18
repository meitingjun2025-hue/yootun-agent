# creative-runs-dispose 用例确定性屏障 实施单

状态：本地专项验收通过，待远端打包 ｜ 创建：2026-12-18 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

做：

- 修复 `plugins/dsh-creative-workbench/tests/creative-runs.test.ts` 的「dispose 隔离迟到受理」用例在本地并行负载下出现的不稳定：该用例用 `until`（500 次 `setImmediate` 轮询）等「run 已登记」「创建调用已发出」两个条件，弱时序下轮询先于落盘或耗尽配额即假失败。
- 改用仓内既有确定性屏障：`makeGatedHarness` + `gatedConnector.entered(0)` 进入信号。依据：`submitIntent` 在发起创建调用前先 `await store.registerRun`（写盘成功后才更新快照），故「调用已进入连接器」本身即证明「登记已落盘」，两条轮询等待可一并删除，断言与清理保持不变。

不做：

- 不改生产业务流程、阈值、测试并发、超时、跳过、重试或流水线；
- 不改该用例的任何断言语义（abort、迟到受理不落盘、dispose 后拒绝新提交）；
- 不假设该项是远端唯一失败。

## 2. 契约增量

无（仅测试脚手架用法调整，`gatedConnector` 为测试文件内既有替身）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 不改 | 否 | 零契约变化 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无部署变化 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/tests/creative-runs.test.ts` | 该用例改屏障连接器 | 是 | CI 不稳定复现有据 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-18 | `main` | 建单 |
| yootun-agent 合入 `main` | 2026-12-18 | `main` | 门禁修复随主线 |
| 发版 | 待回填 | | |

## 5. 验收

- [x] `pnpm --filter @yootun/dsh-creative-workbench test`（`node --test tests/creative-runs.test.ts`）通过；
- [x] 该用例在并行负载下重复运行稳定（受控自测）；
- [x] 包 `build` 通过。

独立验收（2026-12-18）：Node 24.22.3，默认并发 3 的行为测试中本包通过。在索引文件重命名前注入 70 毫秒延迟，旧版用例失败，改为等待连接器进入后通过。
