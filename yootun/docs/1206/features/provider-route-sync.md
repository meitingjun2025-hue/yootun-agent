# infra-provider-route-sync 实施单

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过（自动升级实测通过）｜ 创建：2026-12-06 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

做：

- `@yootun/dsh-client-ui-access` host 半新增启动对账：装配完成后读 `configEditor.configuration()` 的 `llm-pi-ai` 行，把用户 profile patch 里的 `providers` 中 bundle 声明的提供方条目对齐为 bundle 层组合值（仅保留用户自有的 `models` 列表），有差异才经 `editRow` 写回；无差异零写入。
- 纯函数对账计划模块 `src/provider-route-sync.ts`（无副作用，供 host 半与测试共用）。
- 纯函数单测 + 经真实 `config-editor` 与真实 patch 文件的集成用例 + 必败对照。
- README 三件套（EN / ZH / i18n.yaml）——该包此前没有 README，新建。

不做：

- 不改任何 `cordis.patch.yml`（bundle 层、base 层、官方层）。
- 不新建包、不新增 bundle 行、不改官方目录。
- 不做迁移：一次性对账直接覆盖旧快照，无版本协商（用户层只拥有 models，其余字段本就归属 bundle，对齐无信息损失）。
- 不改 tools.dofe.ai、docker-helm.dofe.ai。

## 2. 契约增量

无新增工具；`yootun_*` 工具清单不变（以 tools.dofe.ai `docs/1116/yootun-mcp.md` 为准）。

行为契约增量（本仓内部）：

- 读面：`configEditor.configuration()` 行级 `{ entry, inherited, override }`（官方既有）。
- 写面：`configEditor.editRow(entry, change)`（官方既有，行未激活也能写，内部文件锁 + Loader 对账 + 失败回滚）。
- 新口径：启动装配完成后，用户层对 `llm-pi-ai` 行 `providers` 中 bundle 声明条目的自有非 models 字段不再长期漂移——启动时自动对齐 bundle；用户层的 `models` 列表与用户自建提供方不被触碰。

tools 契约文档对齐：无工具增量，无需同步。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/packages/dsh-client-ui-access/src/index.ts` | host 半第三项职责：启动对账接线 | 是 | 本单 |
| yootun-agent | `yootun/packages/dsh-client-ui-access/src/provider-route-sync.ts` | 新增纯函数对账计划 | 是 | 本单 |
| yootun-agent | `yootun/packages/dsh-client-ui-access/tests/`、`package.json`、`tsconfig.json` | 测试与测试脚本接线、类型依赖 | 是 | 本单 |
| yootun-agent | `yootun/packages/dsh-client-ui-access/README.md` / `README.zh.md` / `README.i18n.yaml` | 新建三件套 | 是 | 分区文档规则 |
| tools.dofe.ai | — | 不改 | 否 | 无工具/契约增量 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无路由/部署面变化 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-06 | `feat/yootun-im-weixin` | |
| tools 合入 `dev` | — | — | 无增量 |
| docker-helm 部署测试环境 | — | — | 无增量 |
| yootun-agent 合入 `main` | 2026-12-06 | `feat/yootun-im-weixin` → `main` | 随微信接入分支的合并提交「微信 ClawBot 接入（M0–M4、真机验收修复与模型路由启动对账）合入 main」并入 `main`，已推送 |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`）：用户确认自动升级后模型路由实测无问题，记录见第 5 节 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本） |

## 5. 验收

- [x] 纯函数单测：无用户行 / 无 providers / providers 非对象 → 不写；已一致 → 不写；缺 `defaultInput` → 补上；用户 models 保留；用户自建提供方不动；bundle 未声明字段丢弃。
- [x] 集成用例（真实 config-editor + 真实 patch 文件）：旧快照（缺 `defaultInput`、models 不同、多余字段、用户自建提供方）装配后对齐；运行中行吃到对齐后配置；重复装配零写入。
- [x] 必败对照：去掉对账调用后集成用例失败，还原后通过。
- [x] 门禁：包 build / test、`build:artifacts` → `build:check` → `typecheck`、`typecheck-tests.mjs`、`lint`、`verify-translation-pairing`、`verify-no-unknown-casts`、`verify-cordis-root`、`self-test.mjs`、`git diff --check`。
- [x] 实施单第 4 节回填完整。

验收记录（验收人，2026-12-06）：

- 复跑：本包 `test` 31 例（node --test）与 5 例（vitest）全过；`pnpm run test:docs` 21 项全过；本包 oxlint 通过；`verify-translation-pairing` 1511 对一致。
- 真实装配实测（独立 `DSH_HOME` 的临时实例，预置「升级前激活」的旧快照，不触碰真机验收实例）：对账插件停用时启动后旧快照原样保留；启用后启动就绪 0.5 秒内用户 patch 的 `providers.yootun` 补上 `defaultInput: [text, image]`，用户 `models` 与其余行不变，日志零 error / warn；再次启动 patch 文件逐字节不变。
- 审查修订：模块头去掉讨论期的方案编号、`apply` 的 JSDoc 改为纯英文、中文 README 的小节标题改为中文、本单流程依据的相对链接修正。
- 未覆盖：真实 `llm-pi-ai` 路由的模型 `input` 未在实例上直接读取——写入成功要求该行重载后仍活跃，且对齐后的配置内容与 bundle 配置一致；以用户自动升级后的实际识图结果为准。2026-12-07 用户确认自动升级后模型路由实测无问题（版本 `0.2.3-alpha.3.4`）。
