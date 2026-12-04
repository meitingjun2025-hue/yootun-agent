# yootun-测试入口接线守卫 实施单

状态：验收通过，已合入 `main` 并推送 origin（2026-12-04） ｜ 创建：2026-12-04 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md)

## 1. 范围

背景：yootun 各包的测试入口靠手工维护——`package.json` 的 `test` 脚本逐文件列举 `node --test` 路径，vitest 在 `vitest.config.ts` 的 `include` 里列模式。新增测试文件时漏掉入口，文件仍在、类型门禁也过，却没有任何命令执行它。[1204 小红书接入单](xhs-batch-collect-tests-wiring.md) 清出 16 例；2026-12-04 全分区盘点（22 个包、21 个有测试文件）只剩一处：视频号工作台 `tests/source-conventions.test.ts`（2 例，手动执行全过）。现有门禁不覆盖这一点：`typecheck-tests.mjs` 的「游离的测试文件」查的是文件是否在 `tests/` 目录，与是否被执行无关；仓库 CI 与 lefthook 都不运行 yootun 插件单元测试。

做：

- 新增 `yootun/scripts/test-wiring.mjs`：判定「包内文件名像测试的文件是否会被该包 `test` 脚本执行」，只导出纯函数，无命令行入口。
- `yootun/scripts/typecheck-tests.mjs`：`run()` 增一项文本检查并并入通过条件，输出行「未接入测试入口的测试文件：无 / N 个」；`TEST_FILE_NAME` 改为从新模块导入（同一口径，单一来源）；头注释「覆盖范围」段同步。
- `yootun/scripts/self-test.mjs`：按既有表驱动模式为新模块的纯函数加用例，另加一条对真实仓库的断言（零未接入）。
- 视频号工作台 `package.json` 的 `test` 脚本追加 `node --test tests/source-conventions.test.ts`（守卫上线时分区已合规）。
- 文档同步：[test-type-safety-standard.md](../../test-type-safety-standard.md)、`yootun/AGENTS.md`「构建与测试」、`yootun/OVERVIEW.md` 规范条目、`.github/workflows/yootun-desktop-package.yml` 的门禁步骤注释。

不做：

- 不改 lefthook（官方文件）、不改根 `package.json`、不改各包除视频号 `test` 脚本外的任何脚本与配置；不把逐文件列举改成通配。
- 不处理 `yootun/plugins`、`yootun/packages` 之外的测试文件（如 `yootun/scripts/self-test.mjs` 自身）。
- 不为其他形态的测试入口做识别（见 §2 边界）；出现时按失败处理并扩展本模块。

## 2. 契约增量

无新增 MCP 工具、字段、Host action（纯本仓脚本与文档）。守卫规则：

| 项 | 规则 |
|---|---|
| 范围 | `yootun/plugins/*`、`yootun/packages/*` 下含 `package.json` 的目录；遍历跳过 `node_modules`、`lib`、`dist` |
| 测试文件 | 文件名匹配 `/\.(test\|spec)\.[cm]?[jt]sx?$/u`（与类型门禁同一正则，从新模块导入） |
| 已接入 | 被 `scripts.test` 任一 `node --test` 段的路径参数覆盖；或脚本运行 vitest 且文件在其 `include` 里、不在其 `exclude` 里 |
| 脚本解析 | 按 `&&` 切段；`node --test` 段取其后的记号为路径（去掉 `--` 开头的旗标与首尾引号）；以 `vitest`、`pnpm exec vitest`、`pnpm vitest`、`npx vitest` 开头的段视为运行 vitest；其余段不识别 |
| vitest 模式 | 依次找 `vitest.config.{ts,mts,js,mjs}`、`vite.config.{ts,mts,js,mjs}`；取 `include` / `exclude` 的字符串数组字面量；没有 `include` 键或没有配置文件时取 vitest 默认 `**/*.{test,spec}.?(c|m)[jt]s?(x)` |
| 匹配 | `node:path` 的 `matchesGlob`（仓库引擎 `^24.22.3` 起可用，`**` 可匹配零层目录） |
| 结果 | `{ package, path, reason }`：`package` 为包目录名，`path` 为相对仓库根的 posix 路径，按 `package`、`path` 排序 |

模块导出与语义：

| 导出 | 语义 |
|---|---|
| `TEST_FILE_NAME` | 测试文件名正则（类型门禁改为从这里导入） |
| `parseTestScript(script)` | 入参为 `scripts.test` 字符串或 `undefined`；返回 `{ hasTestScript, nodePatterns, runsVitest }` |
| `parseVitestConfig(text)` | 入参为配置文件文本；返回 `{ include, exclude, unparseable }`，`include` 为 `null` 表示没有 `include` 键；`include` 或 `exclude` 有键但取不到方括号里的字符串字面量时 `unparseable=true` |
| `testEntryOf(packageDir)` | 读包的 `package.json` 与 vitest 配置，返回 `{ hasTestScript, nodePatterns, runsVitest, vitestInclude, vitestExclude, vitestUnparseable }`，`vitestInclude` 已落为默认值 |
| `unwiredTestFiles(testFiles, entry)` | 纯函数：返回未接入的 `{ path, reason }` 列表，`testFiles` 为相对包目录的 posix 路径 |
| `testWiringViolations()` | 扫描全分区包，返回未接入的 `{ package, path, reason }` 列表 |

未接入的 `reason` 有三种：包没有 `test` 脚本时为「包没有 test 脚本」（该包全部测试文件报出）；`vitestUnparseable` 时为「vitest 的 include / exclude 不是字符串数组字面量，无法判定」（只认 `node --test` 路径，其余报出）；其余为「test 脚本不会执行它（node --test 路径与 vitest include 均未覆盖）」。

边界（出现即失败，不静默放过）：`test` 脚本用 `&&` 以外的方式串联、经 `pnpm run <其它脚本>` 间接执行、`node --test` 不带路径靠默认发现、vitest `include` / `exclude` 不是字面量——这些形态下测试文件会被判为未接入，处理方式是扩展本模块而不是绕过检查。类型层断言文件按 `.test-d.ts` 命名时不匹配测试文件名正则，不受本检查约束。已知边界：解析取配置文件文本里第一个 `include:` / `exclude:` 键，不校验它是否在 `test` 段内；现有 8 个 vitest 配置各只有一处 `include`、没有 `exclude`。若日后在 `test` 段之前出现别的对象的同名键，会取错对象——取到较窄的模式为误报、较宽的为漏报——届时扩展本模块。

`typecheck-tests.mjs` 的 `run()` 不论是否指定 `--package` 都检查全部分区包（与「游离的测试文件」同口径）；该项计入通过条件，失败时退出码 1。self-test 在 CI 的构建之前运行，真实仓库断言使未接入在打包流程更早失败。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/scripts/test-wiring.mjs` | 新增 | 是 | 守卫逻辑 |
| yootun-agent | `yootun/scripts/typecheck-tests.mjs` | `run()` 增检查项；`TEST_FILE_NAME` 改为导入；头注释同步 | 是 | 提交前按包运行的门禁，最早的拦截点 |
| yootun-agent | `yootun/scripts/self-test.mjs` | 表驱动用例 + 真实仓库断言；头注释同步 | 是 | 门禁文本检查由自检覆盖的既有模式 |
| yootun-agent | `yootun/plugins/dsh-wx-channels-workbench/package.json` | `test` 脚本追加一段 | 是 | 盘点出的唯一未接入文件 |
| yootun-agent | `yootun/docs/test-type-safety-standard.md`、`yootun/AGENTS.md`、`yootun/OVERVIEW.md` | 规则与职责描述同步 | 是 | 文档随代码 |
| yootun-agent | `.github/workflows/yootun-desktop-package.yml` | 门禁步骤注释同步（自有 CI 文件，登记簿排除项） | 是 | 注释列举的文本检查项数 |
| yootun-agent | `yootun/docs/1204/00-overview.md` | 索引行 | 是 | 建单规则 |
| tools.dofe.ai / docker-helm.dofe.ai | — | 不改 | 否 | 纯本仓脚本 |
| 官方目录（lefthook.yml、根 package.json、官方 workflow） | — | 不改 | 否 | 零改动 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-04 | `main` | 建单 |
| yootun-agent 合入 `main` | 2026-12-04 | `feat/test-wiring-guard` | 开发由 Claude Code 子代理执行（`glm-5.3-flash`，推理强度 high），独立 review 子代理（同一配置）验证通过后 fast-forward 合入；两个提交单元：视频号接入、守卫；2026-12-04 推送 origin |
| tools 合入 `dev` | — | — | 不适用 |
| docker-helm 部署测试环境 | — | — | 不适用 |
| 发版 | — | — | 不适用（脚本不随包发布） |

## 5. 验收

- [x] 改前基线（2026-12-04 实测）：`node --test yootun/scripts/self-test.mjs` 22 例全过；`pnpm --filter @yootun/dsh-wx-channels-workbench test` node --test 7 文件 128 例、vitest 3 文件 123 例全过；`node yootun/scripts/typecheck-tests.mjs --package dsh-wx-channels-workbench` 通过（尚无该检查项）。
- [x] 视频号接入后：同一命令 → node --test 8 文件 130 例（128 + 2）、vitest 3 文件 123 例，0 失败；开发子代理 2 次、review 子代理单独 2 次结果一致（单次约 160 秒；另有一次并发满载下的既有用例偶发失败，见验收观察）。
- [x] self-test：新增 4 个用例（脚本解析、必须报出、不得误报、真实仓库零未接入）全过，总数 26，0 失败。
- [x] 类型门禁：`--package dsh-wx-channels-workbench` 与不带 `--package` 的全量运行均输出「未接入测试入口的测试文件：无」并通过。
- [x] 反例证明（真实仓库）：`node --test` 型包（视频号 `tests/zz-unwired-proof.test.ts`）与纯 vitest 型包（`dsh-client-ui-kit` 的 `tests/zz-proof-b.spec.tsx`）各放一个未接入文件 → self-test（`# fail 1`，失败项点名路径）与类型门禁（「未接入测试入口的测试文件：1 个」、未通过、exit 1）均拦下；删除后两者恢复通过；`git status --short` 无残留。
- [x] `pnpm run lint`、`git diff --check` 干净；`pnpm run doc-sync` 43 过；改动文件限于 §3 所列。
- [ ] 构建链未改动，不跑 `build`；真机 / tools / docker-helm：不适用。
- [x] 实施单第 4 节回填完整。

独立 review（Claude Code 子代理，`glm-5.3-flash`，推理强度 high，只读）：逐条对照第二节核对实现；打印 22 个包的入口解析结果并人工核对 8 个 vitest 配置，取到的 `include` 字面量与配置一致；另用独立方法盘点 130 个测试文件，结论与守卫一致（零未接入）；文档逐句核对无过度承诺；结论通过，无阻断项，建议项为第二节的口径对齐与已知边界。

验收观察（均非本次改动引入）：视频号 `tests/p0-fixes.test.ts:107`「factory 晚 resolve」用例依赖时序窗口，review 子代理在与 lint、doc-sync 并发满载 CPU 时失败 1 次，单独重跑 2 次通过——既有用例的偶发失败，待另议是否加时序容差。本机 Node 为 25.9，不在仓库 engines 声明的 `^24.22.3 || >=26.13.1` 内（pnpm 仅告警）；`matchesGlob` 自 22.5 起可用，在声明范围内不受影响。
