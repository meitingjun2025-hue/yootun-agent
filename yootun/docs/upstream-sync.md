# 上游同步 SOP 与官方 gate 波及结论

本仓库唯一上游是官方 `deepseek-ai/deepseek-harness`（remote 名 `upstream`）。本文是 `yootun/docs/migration-plan.md` 第三节同步模型的落地执行清单，含官方 CI gate 对 `yootun/` 分区的波及结论与历次同步记录。

业务特性在 `tools.dofe.ai` / `docker-helm.dofe.ai` / 本仓之间的协同是另一条流程，见 [cross-repo-sync.md](cross-repo-sync.md)；两条流程的交汇点只有官方 MCP client API 变化时的连接器适配。

## 一、同步 SOP（每 2–4 周一次，官方 rc 趋稳后跟进；大版本升级先通读 upgrade-guide 全集再排期）

1. `git fetch upstream`，在 `master` 上 fast-forward 官方 `upstream/master`，再回到本地 `main` 执行 `git merge --no-ff master`（同步集成直接停在本地 main，推送仍由维护者确认）；
2. 按第二节冲突预期清单逐处解决；
3. 读官方新增 `docs/upgrade-guide/v<version>/*`，按指南适配第 1 层资产（slot/`dsh.client.inject`/PLATFORM_MODULES 等预稳定面变化）；
4. `pnpm install && pnpm run build`；
5. 跑 yootun 自有测试（各包 `node --test`）+ 受影响面官方测试（插件契约测试、桌面打包 smoke、快照测试），按最小覆盖原则选命令，不跑全量；
6. 同步 PR 合入 `main`（本地 merge，push 由维护者明确指示）；同步提交与功能提交分开。

## 二、冲突预期清单

| 文件 | 冲突取值 |
|---|---|
| `vendor/` | 只接受官方版本，fork 不改 vendor |
| `pnpm-workspace.yaml` | 保留 `yootun/packages/*` 自有行 |
| 第 2 层 8 处内联改动（见 [inline-changes.md](inline-changes.md) 登记簿） | 按登记簿逐处重放；其中品牌面改完跑品牌环境脚本自动生成；上游 rename 时先确认定制是否随迁，再更新登记簿与自检路径 |
| 其余 | 应为空；出现即停下调查 |

上游同步后必须重跑：`pnpm install`（lockfile）与第三节 gate 结论中「是/部分」各行，确认波及结论未因官方 gate 实现变化而漂移；结论变化时修订第三节并记入第四节。

## 三、官方 gate 波及 `yootun/` 分区结论

调查结论（2026-11-13，见 [1110/01-workspace-scaffold.md](1110/01-workspace-scaffold.md) 第 4 节）+ 批次 1 实测核验：

| gate | 是否扫 `yootun/` | 说明 |
|---|---|---|
| `test:coverage` | 否 | vitest include 硬编码 `packages/*/*/src/**`；yootun 源码与测试均不进官方覆盖门禁（也不被官方测试跑——自有测试自带自跑） |
| `hygiene`（publint/package-deps/runtime-closure/node-next 等） | 部分 | 多数 leaf gate 的 glob 只含 `packages/*/*`、`vendor/*`、`apps/*`；全仓清单类 gate 见下一行 |
| `hygiene` 中的全仓清单 gate（`verify-no-unknown-casts`、`verify-cordis-root`） | 是 | 两者经 `listInventorySources` 扫描全仓受跟踪源码，含 `yootun/`：`as unknown` 断言与 Cordis 根上下文读取分别对照 `scripts/no-unknown-casts.baseline.json` 与 `scripts/cordis-root.baseline.json`，只减不增。`verify-cordis-root` 为官方 0.2.2-rc.3 之后新增，2026-11-23 同步复核时补记本行；`verify-client-packages` 的 `/client` 引用拼写规则同样扫到 yootun 源码，仓内引用官方 client 包必须带 `/client`（2026-11-29 同步适配 53 处后补记本行） |
| `doc-sync` | 部分 | md-links/md-wrap 的 pattern 不含 `yootun/docs/**`（yootun 文档不进文档站）；但 `verify-translation-pairing` 把任何路径下名为 README.md 的文件纳入双语配对 scope，`verify-repository-references` 扫全仓文本禁止本仓库裸 commit hash。处置：分区导航命名 OVERVIEW.md、文档引用官方版本用版本号/日期而非 hash |
| `duplication` | 否 | jscpd 只扫 `packages scripts` |
| `constraints` | 部分 | workspace 成员协议检查覆盖所有 pnpm-workspace 成员：@yootun 包依赖官方 workspace 成员时必须写 `workspace:*` 协议。发布类 manifest 规则不扫 yootun |
| `lint`（oxlint） | 是 | 全仓扫描，yootun 下 TS/TSX 会被解析并吃到通用规则——按官方代码质量标准写即可 |
| `pnpm install` | 是 | lockfile 一致性；workspace glob 变更必须同步 lockfile（CI 用 `--frozen-lockfile`） |

若某 gate 出人意料扫到 yootun，处置优先级：满足规则 > 目录排除（找 scripts 对应 glob 白名单）> 登记豁免。

## 四、历次同步记录

| 日期 | 基线（同步前 → 后） | 分支 | 波及结论漂移 | 备注 |
|---|---|---|---|---|
| 2026-11-15 | 官方 0.2.2-rc.2 → 0.2.2-rc.3 | `main`（本地 `--no-ff` 合并官方镜像 `master`） | 无漂移：constraints 仍部分扫描 workspace，lint 仍全仓扫描，install 仍校验 lockfile | Git 无文本冲突；#5 随上游迁移到 `apps/desktop-publisher/src/`，自检路径同步；上游删除 Python PTC 包后本机残留经官方 clean 清理。详见 [1110/07-upstream-rc3-merge.md](1110/07-upstream-rc3-merge.md) |
| 2026-11-23 | 官方 0.2.2-rc.3 → 0.2.2-rc.5 | `main`（本地 `--no-ff` 合并 `master`）；`master` fast-forward 到 `master` 上合入 rc.5 的同步合并，官方 `master` HEAD 已是 0.2.3-alpha.2 | 有漂移：hygiene 聚合新增全仓清单 gate `verify-cordis-root`，第三节补记；`rescope-vendor:check` 在纯上游 `master` 同样失败（`apps/web/tests/client-config-sync.e2e.ts` 残留），属上游既有 | Git 无文本冲突；`@yootun/dsh-managed-mcp` 改用隔离的 `McpClientHost`；上游删除 4 个包，本机残留经官方 clean 清理。详见 [1110/17-upstream-rc5-merge.md](1110/17-upstream-rc5-merge.md) |
| 2026-11-29 | 官方 0.2.2-rc.5 → 0.2.3-alpha.3 | `main`（本地 `--no-ff` 合并与官方一致的 `master`） | 有漂移：hygiene 聚合新增 `verify-client-packages`（强制仓内 `/client` 引用拼写，yootun 53 处适配），第三节补记；官方 0.2.3-alpha.3 自带 `rescope-vendor:check` 残留 3 处（纯上游既有，与 rc5 同类）；unknown-casts 基线发现 main 遗留漂移，登记 #11 修正 | 7 个文本冲突文件全按预演解法落地；P0：`@deepseek-ai/dsh-tool-executor-native` rename 为 `dsh-tool-registry-native`（登记 #10）；预期外发现 `SystemPrompt` 新增 `sessionProjections` 依赖，两个插件测试 boot 先装 `dsh-session-projection`（官方 admission 测试同款装配）；React 19：8 个 client 插件 devDeps 升 ^19.3.1、`act` 改从 `react` 导入、`RefObject` 类型补 `| null`；`hero.brand.mark` 移除 `className`（品牌 mark 改自有类）；桌面更新通道打包缺省切 `stable`（#4/#5/#8/#9 登记改动全部随迁保留） |

## 附录 A：批次 1 gate 实测记录（2026-11-13）

本批在接入 `yootun/packages/*` glob、分区骨架就位后，以真实命令核验第三节结论。实测环境：官方基线 dsh 0.2.2-rc.2（main 分支），分区无包（仅 `.gitkeep` 占位）。

| 命令 | 预期 | 实测结果 |
|---|---|---|
| `pnpm install --frozen-lockfile` | 通过（lockfile 零 diff：分区无包） | 通过：`Lockfile is up to date, resolution step is skipped`，`pnpm-lock.yaml` 零 diff |
| `pnpm run constraints` | 通过（@yootun 无包，无协议检查对象） | 通过（初跑因本机残留报错，见下方意外记录） |
| `pnpm run lint` | 通过（yootun 下暂无 TS/TSX） | 通过：仅官方既有 1 条 warning（`packages/experimental/client-ui-cot-translation/src/index.ts` unused oxlint-disable），与 yootun 无关 |
| `pnpm run verify-translation-pairing`（doc-sync 波及点补充实测） | 通过（yootun 无 README.md 命名文件） | 通过：1262 对全部一致 |
| `pnpm run verify-repository-references`（doc-sync 波及点补充实测） | 通过（yootun 文档无裸 commit hash） | 通过：无违禁引用 |

### 意外记录：constraints 初跑因本机已删包孤儿残留报错

初跑 `pnpm run constraints` 报 3 个错（`packages/api/account-controller`、`packages/credentials/deepseek-account-platform`、`packages/document/office-to-pdf`：「expected a package here (no package.json found)」）。排查结论：

- 三者在 HEAD 中不存在、git 零追踪（官方历史提交已删除这些包），磁盘目录只剩旧基线安装期产生的 `lib/` 与 `node_modules/` 孤儿残留；constraints 对磁盘上无 package.json 的包目录一律报错，不受 git 追踪状态影响；
- 对照实验证实与本批改动无关：暂存本批 diff 后在 main 基线跑，报错完全相同（3 个）；
- 处置：跑官方 `pnpm run clean`（scripts/clean.ts，专门清理已删包孤儿条目 `node_modules`/`lib`/`.typecheck`），移除 395 个路径后 constraints 转绿，未绕过任何检查。

同步启示：每次同步后重跑 gate 前，若出现「无 package.json 的包目录」类报错，先用 `git ls-tree HEAD -- <路径>` 区分仓库内容与本机残留，残留走 `pnpm run clean`，不当作 gate 波及结论漂移。

## 附录 B：IM 附录

适用范围：`feat/yootun-im-feishu-wecom` 接入的飞书 + 企业微信 IM 面（实施单 [1130/features/im-feishu-wecom.md](1130/features/im-feishu-wecom.md)，设计规格与阶段工单同目录）。官方 `im` 内核（`vendor/im/**`、`packages/experimental/im*`）升级时，同步 SOP 第 5 步在本面的展开是 B.1 的十一步；官方企微适配器出现时按 B.2 评估切换；B.3 记录已知加固项与边界。

### B.1 IM 专项升级清单

1. **版本与变更面**：对比升级前后 `vendor/im/{core,adapter-lark}` 与 `packages/experimental/im{,-bundle,-session-commands}` 的版本，读官方 upgrade-guide 中含 `im` 的条目，列出改动的导出面：`ImApi`、`InboundMessage`、`ImOutputRenderer`、`StreamOptions`，以及 `ImSessions` 存储域的 name 与 version。
2. **能力探测**：`@yootun/dsh-im-kit` 的 `probeIm` 五能力（im / sessions / outputs / stream / buttons）在 bundle 组合测试中全 true 是升级通过的前提。缺 `im` → 业务插件不加载并记 error；缺 `outputs` → `yootun-card` 渲染器禁用并 warn、路由 output 回退 core 默认（设计规格第 11 节降级表）。
3. **身份约定**：飞书侧沿用官方约定（`lark:<appId>`，`oc_` / `ou_` 聊天 id 直用），无迁移面；官方若新增企微适配器，进入 B.2 评估切换。
4. **官方测试基线**：跑 `vendor/im/core`、`vendor/im/adapter-lark`、`packages/experimental/im{,-bundle,-session-commands}` 的 vitest，按第 1 步列出的受影响面选文件，不跑全量（与 SOP 第 5 步同口径）。
5. **yootun 测试**：七个 IM 包（`dsh-im-kit`、`cordis-plugin-im-adapter-wecom`、`dsh-im-router`、`dsh-im-output-card`、`dsh-im-bots`、`dsh-client-ui-im`、`dsh-im-feishu-setup`）各自 `build` / `test`；`pnpm --filter @yootun/dsh-bundle-yootun test`（含切换演练用例）连跑 3 次；`node yootun/scripts/typecheck-tests.mjs` 全量。
6. **conformance**：企微适配器 `conformance.test.ts` 的 skip 清单与 goldens 数量须与 M2 验收记录一致（decode 15 / markdown 41 / card 41；markdown 仅 skip `native:title`，card skip 20 个截断语料案）；官方 corpus 增删用例导致数量变化时逐案记录到交付说明，不得静默接受。
7. **持久化域**：kit 镜像声明的 `im_sessions` 域（name / version / 表字段，`dsh-im-kit/src/remap.ts`）对比官方 `packages/experimental/im/src/sessions.ts` 的声明。官方升版（version > 1）时 `remapChatKeys` 以 version-mismatch 失败，属预期的不静默防护；先更新镜像声明并补迁移用例，再放开。
8. **门面而非直调**：业务插件对 `@deepseek-ai/dsh-im*` 的直接引用只允许出现在 `@yootun/dsh-im-kit` 与 `dsh-im-bots/src/catalog.ts`；用 `platform-neutral.test.ts` 加 grep 对账双确认。
9. **真机冒烟**：实施单 5.2 的 S1–S3（飞书绑定与对话）、S5–S7（企微绑定与对话）、S12–S13（重启恢复、扫码创建）升级后必跑；其余真机项按改动面选跑。
10. **内联改动 #13**：核对 [inline-changes.md](inline-changes.md) #13（`parseCommand` 剥前导 `<p>`，adapter-lark 经 Satori normalize 的输出形态）是否已被上游等效修复取代；若上游已修则按登记簿同步策略删除本地改动并注销该行，`yootun/packages/dsh-bundle-yootun/tests/im-composition.test.ts` 的 `<p>` 包裹 `/new` 用例作为等效性守卫（上游修复后该用例仍须过）。
11. **内联改动 #16**：核对 [inline-changes.md](inline-changes.md) #16（`tools.publishFiles`——`readOnly` 下仍注册 `im_send_file`）是否已被上游等效配置取代；若上游已提供则按登记簿同步策略删除本地改动并注销该行，`yootun/packages/dsh-bundle-yootun/tests/im-composition.test.ts` 的 `im_send_file` 工具面用例作为等效性守卫（上游等效配置下该用例仍须过）。

另记本分支引入的两条行为变化，运维升级须知：

- 产品 patch 的 `im.sources` 由空改为预置通配来源 `yootun-all`（`bot: '*'`、`writable: true`、`store: addressed`）：以「sources 为空即不接纳」为前提的运维 patch，升级后默认开始接纳启用 bot 的 @ 消息；准入判定已上移到 `yootun-im-router` 的路由规则（注册表启用 bot 运行时提供）。路由规则按 bot 匹配、不依赖来源 id（注册表派生规则为 `sources: ['*']` + `bots`，见设计规格 7.3）：把该来源改名的运维 patch 同样路由，写死 `sources: ['yootun-all']` 的自定义静态规则行为不变——宿主没有该命名来源时依旧不命中（旧有行为）。
- 新增持久化面 `$DSH_HOME/yootun/im/{bots,state}.json` 与同源路由 / 服务面（`/api/desktop/yootun/im/*`、`yootunImRules`、`yootunImBots`），契约见实施单第 2 节。

### B.2 官方企微适配器切换手册

前置事实（M5 切换演练 `yootun/packages/dsh-bundle-yootun/tests/switch-drill.test.ts` 验证）：`remapChatKeys` 只改写 `im_sessions` 的 `bindings[].chat` 与 meta 里等于旧完整键的字符串，不改写记录键，不触碰 `im_messages` 与 session 日志；远端平台 id（botId / chatid / userid）在迁移中保持不变，改写的只是方案前缀（`wecom:<botId>` → 官方 bot 前缀、`group:` / `user:` → 官方聊天前缀），`report.manualSources` 即需要人工改写的 `im.sources[].bot` 清单，`report.remapped` 是旧键 → 新键对照。同一 `DomainFacility` 上 `im_sessions` 只能打开一次，迁移必须在 IM 宿主打开该域之前运行（维护模式）。官方 KeyScheme 必须带 `parseBot` / `parseChat`，否则迁移入口以 `RemapError`（`YOOTUN_IM_REMAP_INVALID`）拒绝。

| 场景 | 工作量 | 步骤 |
|---|---|---|
| A 官方 ID 约定一致 | 半天 | patch 的 `im-wecom` 行换官方包名；`dsh-im-bots/src/catalog.ts` 企微项换官方导出（配置映射按官方 Config 调整）；跑 B.1 ④–⑥；真机冒烟（5.2 S5–S7） |
| B 官方 ID 约定不一致 | 1 天 | 场景 A 全部步骤，加维护模式迁移：备份 `$DSH_HOME`；停用 `im` 行与 `yootun-im-bots` 行后启动（`im_sessions` 未被宿主打开）；运行 `remapChatKeys({ from: wecomKeyScheme, to: <官方 KeyScheme> })`，核对 `report.remapped` 计数与 `report.manualSources` 清单；按清单改写运维 patch 的 `im.sources[].bot`；恢复两行。旧键记录原样保留（记录键不迁移），旧消息引用回复退化为普通回复，新键对话以新会话开始。注册表派生的路由规则零改动——规则按 bot 平台主键匹配，id 方案差异不参与（切换演练用例钉住该行为） |
| C 自研适配器被上游合入 | 零 | 删自研包，vendor 同步带入；`catalog.ts` 企微项改官方导出，注册表绑定的平台字段按官方 Config 迁移 |

切换注意事项：

- `yootun-im-bots` 的动态挂载与 `im-wecom` 静态行互斥（同指一个 bot 时加载期告警）：切换后若走静态行（env 注入），禁用并清空注册表对应绑定、启用静态行；若继续走注册表动态挂载，只换 `catalog.ts`。两侧只动一半会出现同一 bot 双挂载或无人挂载。
- displaced 的结构化标记：自研适配器以 `IM_DISPLACED_ERROR_CODE`（kit 导出）标记被接管，宿主状态投影按标记识别、不依赖消息措辞。官方适配器若以别的方式表达被踢（错误措辞或独立事件），需在 `catalog.ts` 增非分支成员或扩展 kit 的标记判定——列为切换评估项，切换前核实。

### B.3 已知加固项与边界

- `WecomWsClient.drain()` / `stop()` 的生命周期竞态已在 M5 落地：`stop()` 递增队列代数（epoch），drain 循环与 `admit()` 的每次队列变更前校验代数，过期轮次直接退出且不武装重试定时器；`drain()` 经 core `WsClientBase.track()` 登记，`stop()` 等待在途 admission。用例见 `yootun/packages/dsh-im-adapter-wecom/tests/ws-stop-race.test.ts`。
- 桌面双平台（`windows-latest` / `macos-latest`）构建与测试类型门禁由 `.github/workflows/yootun-desktop-package.yml` 矩阵承担，分支推送后由用户确认执行；本机仅 Linux。
