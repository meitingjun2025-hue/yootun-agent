# xhs-批量采集测试接入 实施单

状态：验收通过，已合入 `main` 并推送 origin（2026-12-04） ｜ 创建：2026-12-04 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md)

## 1. 范围

背景：小红书工作台批量采集功能（[1130 单](../../1130/features/xhs-collect-all.md)）有两个测试文件不在包的 `test` 脚本里，也不在 vitest `include` 里：`tests/handlers-collect-all.test.ts`（6 例：`collectAll.start / status / cancel`、互斥矩阵、dispose 对批次 run 的等待）与 `tests/runner-batch.test.ts`（10 例：批次控制器的单飞互斥、并发与错峰、批内熔断、取消链路、崩溃兜底、幂等键长度上界）。`pnpm --filter @yootun/dsh-xhs-workbench test` 与各实施单的验收命令从不执行这 16 例；仓库 CI 不运行 yootun 插件单元测试，只有测试类型门禁覆盖它们。1130 单的测试矩阵把它们列为 T1 / T9 的证据，实际只在有人手动 `node --test <文件>` 时执行。2026-12-04 手动执行：16 例全过。

做：

- `yootun/plugins/dsh-xhs-workbench/package.json` 的 `test` 脚本追加两段 `node --test`，位置在既有最后一段 `node --test` 之后、`vitest run` 之前。

不做：

- 不改测试内容与被测源码；不把逐文件列举改为通配符（与抖音 / 视频号工作台的既有写法一致，新增文件必须同步脚本）。
- 不重写既有实施单里的历史用例数（各单第 5 节记录的是当日命令输出）。
- 不新增「测试文件未接入 test 脚本」的全仓守卫；不处理其他包的同类问题（视频号工作台 `tests/source-conventions.test.ts` 同样未接入，2026-12-04 手动执行 2 例全过，已由同日 [test-wiring-guard.md](test-wiring-guard.md) 接入）。

## 2. 契约增量

无（只改包内测试脚本，无工具、字段、Host action 变化；`test` 脚本不进构建产物，已上线的小红书工作台不受影响）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/package.json` | `test` 脚本追加两段 `node --test` | 是 | 16 例纳入包测试入口 |
| yootun-agent | `yootun/plugins/dsh-xhs-workbench/src/**`、`tests/**`、`vitest.config.ts` | 不改 | 否 | 只接入既有文件，不动被测代码与 client 测试范围 |
| yootun-agent | `yootun/docs/1130/features/xhs-collect-all.md` | 不改 | 否 | 测试矩阵引用的文件名不变；接入后其 T1 / T9 证据开始被实际执行 |
| yootun-agent | `yootun/docs/1204/00-overview.md`、`yootun/OVERVIEW.md`、`yootun/docs/cross-repo-sync.md` | 建目录索引；目录列表补 `1204/` | 是 | 建单规则 |
| tools.dofe.ai | — | 不改 | 否 | 纯本仓测试脚本 |
| docker-helm.dofe.ai | — | 不改 | 否 | 纯本仓测试脚本 |
| 官方目录 / inline-changes 登记簿 | — | 不改 | 否 | 全部在 yootun 分区 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-04 | `main` | 建单 |
| yootun-agent 合入 `main` | 2026-12-04 | `feat/xhs-batch-collect-tests-wiring` | 开发由 Claude Code 子代理执行（`glm-5.3-flash`，推理强度 high），独立 review 子代理（同一配置）验证通过后 fast-forward 合入；2026-12-04 推送 origin |
| tools 合入 `dev` | — | — | 不适用 |
| docker-helm 部署测试环境 | — | — | 不适用 |
| 发版 | — | — | 不适用（测试脚本不随包发布） |

## 5. 验收

前置：本包的 client 测试从 `@yootun/dsh-client-ui-kit` 根入口解析折线图，根入口指向其构建产物 `lib/index.js`；产物过期会出现与本次改动无关的假失败（2026-12-04 实测：12-01 的产物缺 `emptySlot`，`tests/client/xhs-overview.test.tsx` 2 例失败，重建 kit 后 177 例全过）。执行下列命令前先 `pnpm --filter @yootun/dsh-client-ui-kit build`。

- [x] 改前基线：`pnpm --filter @yootun/dsh-xhs-workbench test` → node --test 15 文件 264 例、vitest 15 文件 177 例，0 失败（2026-12-04 实测，先重建 kit）。
- [x] 改后：同一命令 → node --test 17 文件 280 例（264 + 6 + 10，其中既有 15 段合计仍为 264）、vitest 15 文件 177 例，0 失败；开发子代理连跑 3 次、review 子代理连跑 2 次，5 次结果一致。
- [x] 测试类型门禁：`node yootun/scripts/typecheck-tests.mjs --package dsh-xhs-workbench` 0 条（游离的测试文件：无）。
- [x] `pnpm run lint`、`git diff --check` 干净；改动仅限 `package.json` 的 `test` 脚本一行（新旧值逐字符比对，仅插入两段）。
- [x] 构建链未改动，不跑 `build`；真机 / tools / docker-helm：不适用。
- [x] 实施单第 4 节回填完整。

独立 review（Claude Code 子代理，`glm-5.3-flash`，推理强度 high，只读）：17 段 `node --test` 引用的文件均存在，`tests/` 根目录 18 个 `.test.ts` 中 17 个接入脚本、`collect-default-launcher.test.ts` 由 vitest include 覆盖；`test` 脚本不参与构建、打包、CI 工作流与 lefthook；两测试在并发下无共享资源冲突（临时目录带毫秒时间戳与随机后缀、无端口、无真实计时器）；结论通过，无发现。
