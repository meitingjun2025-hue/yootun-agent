# 上游同步 SOP 与官方 gate 波及结论

本仓库唯一上游是官方 `deepseek-ai/deepseek-harness`（remote 名 `upstream`）。本文是 `yootun/docs/migration-plan.md` 第三节同步模型的落地执行清单，含官方 CI gate 对 `yootun/` 分区的波及结论与历次同步记录。

企业业务开发按[四仓协作规则](cross-repo-sync.md)选择 Agent、Tools、Token、Deploy 的主责与消费者。本文的官方镜像同步流程不用于业务开发；官方 API 变化先在 Agent 适配，影响外部契约时再按四仓规则确认联动范围。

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
| 第 2 层内联改动（见 [inline-changes.md](inline-changes.md) 登记簿） | 按登记簿逐处重放；其中品牌面改完跑品牌环境脚本自动生成；上游 rename 时先确认定制是否随迁，再更新登记簿与自检路径 |
| 其余 | 应为空；出现即停下调查 |

上游同步后必须重跑：`pnpm install`（lockfile）与第三节 gate 结论中「是/部分」各行，确认波及结论未因官方 gate 实现变化而漂移；结论变化时修订第三节并记入第四节。

## 三、官方 gate 波及 `yootun/` 分区结论

调查结论（2026-11-13，见 [1110/01-workspace-scaffold.md](1110/01-workspace-scaffold.md) 第 4 节）+ 批次 1 实测核验：

| gate | 是否扫 `yootun/` | 说明 |
|---|---|---|
| `test:coverage` | 否 | vitest include 硬编码 `packages/*/*/src/**`；yootun 源码与测试均不进官方覆盖门禁（也不被官方测试跑——自有测试自带自跑） |
| `hygiene`（publint/package-deps/runtime-closure/node-next 等） | 部分 | 多数 leaf gate 的 glob 只含 `packages/*/*`、`vendor/*`、`apps/*`；全仓清单类 gate 见下一行 |
| `hygiene` 中的全仓清单 gate（`verify-no-unknown-casts`、`verify-cordis-root`） | 是 | 两者经 `listInventorySources` 扫描全仓受跟踪源码，含 `yootun/`：`as unknown` 断言与 Cordis 根上下文读取分别对照 `scripts/no-unknown-casts.baseline.json` 与 `scripts/cordis-root.baseline.json`，只减不增。`verify-cordis-root` 为官方 0.2.2-rc.3 之后新增，2026-11-23 同步复核时补记本行；`verify-client-packages` 的 `/client` 引用拼写规则同样扫到 yootun 源码，仓内引用官方 client 包必须带 `/client`（2026-11-29 同步适配 53 处后补记本行） |
| `hygiene` 中的 `verify-typescript-compiler` | 是 | 企业包构建使用 `tsc-compat`，测试类型门禁从 `scripts/typescript-compiler.ts` 选择并启动编译器。该检查验证调用入口，不替代类型检查。 |
| `doc-sync` | 部分 | `verify-doc-budgets` 校验全部受跟踪的 `AGENTS.md`，企业分区预算见[内联改动登记簿](inline-changes.md)第 20 项。md-links/md-wrap 的 pattern 不含 `yootun/docs/**`（yootun 文档不进文档站）；但 `verify-translation-pairing` 把任何路径下名为 README.md 的文件纳入双语配对 scope，`verify-repository-references` 扫全仓文本禁止本仓库裸 commit hash。处置：分区导航命名 OVERVIEW.md、文档引用官方版本用版本号/日期而非 hash |
| `duplication` | 否 | jscpd 只扫 `packages scripts` |
| `constraints` | 部分 | workspace 成员协议检查覆盖所有 pnpm-workspace 成员：@yootun 包依赖官方 workspace 成员时必须写 `workspace:*` 协议。发布类 manifest 规则不扫 yootun |
| `lint`（oxlint） | 是 | 全仓扫描，yootun 下 TS/TSX 会被解析并吃到通用规则——按官方代码质量标准写即可 |
| `pnpm install` | 是 | lockfile 一致性；workspace glob 变更必须同步 lockfile（CI 用 `--frozen-lockfile`） |
| `verify-typed-errors` / `verify-no-nested-ternary` / `verify-no-new-deprecated-api-uses`（上游 0.3.0 新增的清单门禁） | 部分 | 三者经 `listInventorySources` 发现源码。`verify-typed-errors` 的 scan 只取 `packages/*/*/src` 与 `apps/*/src`，不扫 `yootun/`——但官方目录里的内联改动（#9 的 macOS 手动更新器）会被扫，14 处按官方机制加行内 `/* plain-error: reason */` 豁免（登记簿 #18）。另两道扫全仓：`verify-no-nested-ternary` 会扫到 `yootun/`（304 处既有嵌套三元），`verify-no-new-deprecated-api-uses` 要求生产源码属于某个 compiler face（`yootun/` 不在任何 face 内，直接拒绝）；两处按登记簿 #17 排除 `yootun/`（分区自有门禁：各包 `build` + `typecheck-tests.mjs`）。2026-12-13 上游 0.3.0-rc.1 同步时补记 |
| `verify-cordis-service-keys` | 是 | 0.4.0-rc.1 的 `inject` 关联服务键使用 `:`，如 `remote:credentials`；属性访问仍用 `ctx.remote.credentials`。 |

若某 gate 出人意料扫到 yootun，处置优先级：满足规则 > 目录排除（找 scripts 对应 glob 白名单）> 登记豁免。

## 四、历次同步记录

| 日期 | 基线（同步前 → 后） | 分支 | 波及结论漂移 | 备注 |
|---|---|---|---|---|
| 2026-11-15 | 官方 0.2.2-rc.2 → 0.2.2-rc.3 | `main`（本地 `--no-ff` 合并官方镜像 `master`） | 无漂移：constraints 仍部分扫描 workspace，lint 仍全仓扫描，install 仍校验 lockfile | Git 无文本冲突；#5 随上游迁移到 `apps/desktop-publisher/src/`，自检路径同步；上游删除 Python PTC 包后本机残留经官方 clean 清理。详见 [1110/07-upstream-rc3-merge.md](1110/07-upstream-rc3-merge.md) |
| 2026-11-23 | 官方 0.2.2-rc.3 → 0.2.2-rc.5 | `main`（本地 `--no-ff` 合并 `master`）；`master` fast-forward 到 `master` 上合入 rc.5 的同步合并，官方 `master` HEAD 已是 0.2.3-alpha.2 | 有漂移：hygiene 聚合新增全仓清单 gate `verify-cordis-root`，第三节补记；`rescope-vendor:check` 在纯上游 `master` 同样失败（`apps/web/tests/client-config-sync.e2e.ts` 残留），属上游既有 | Git 无文本冲突；`@yootun/dsh-managed-mcp` 改用隔离的 `McpClientHost`；上游删除 4 个包，本机残留经官方 clean 清理。详见 [1110/17-upstream-rc5-merge.md](1110/17-upstream-rc5-merge.md) |
| 2026-11-29 | 官方 0.2.2-rc.5 → 0.2.3-alpha.3 | `main`（本地 `--no-ff` 合并与官方一致的 `master`） | 有漂移：hygiene 聚合新增 `verify-client-packages`（强制仓内 `/client` 引用拼写，yootun 53 处适配），第三节补记；官方 0.2.3-alpha.3 自带 `rescope-vendor:check` 残留 3 处（纯上游既有，与 rc5 同类）；unknown-casts 基线发现 main 遗留漂移，登记 #11 修正 | 7 个文本冲突文件全按预演解法落地；P0：`@deepseek-ai/dsh-tool-executor-native` rename 为 `dsh-tool-registry-native`（登记 #10）；预期外发现 `SystemPrompt` 新增 `sessionProjections` 依赖，两个插件测试 boot 先装 `dsh-session-projection`（官方 admission 测试同款装配）；React 19：8 个 client 插件 devDeps 升 ^19.3.1、`act` 改从 `react` 导入、`RefObject` 类型补 `| null`；`hero.brand.mark` 移除 `className`（品牌 mark 改自有类）；桌面更新通道打包缺省切 `stable`（#4/#5/#8/#9 登记改动全部随迁保留） |
| 2026-12-13 | 官方 0.2.3-alpha.3 → 0.3.0-rc.1 | `chore/sync-upstream-0.3.0-rc.1`（本地 `--no-ff` 合并 `master`；`main` 未动，待维护者确认合入） | 有漂移：hygiene 新增 `verify-typed-errors` / `verify-no-nested-ternary` / `verify-no-new-deprecated-api-uses` 三道清单门禁，第三节补记；登记簿增补 #17（两道门禁排除 `yootun/`）与 #18（#9 的 14 处行内豁免 + #7 的 2 处嵌套三元语句化） | 13 个文本冲突文件全按预演解法落地。三处 P0 适配：① 官方 `dsh-im` 移除 `Config.sources`（准入规则改 `ctx.im.sources.provide`）、`im-bundle` 删除静态 `im-feishu` 行并新增 `im-connector*` 四行——产品 patch 删 `im.sources`、通配来源 `yootun-all` 改由 `yootun-im-bots` 加载时经 effect 注册、`im-feishu` 覆盖行改 insert 行、官方连接器四行整组 disabled；② `ctx.remote.session.modelCatalog()` → `ctx.remote.models.catalog()`；③ `SessionStore` 拆包至 `dsh-session-store`、`Session.create` / `ctx.sessions.create` 移除——6 个 IM 夹具改 `dsh-session-store` + `dsh-session-data-persisted` + `createLiveSession`（另 `managed-mcp` / `media-upload` 共 8 个包补 `dsh-session-data-persisted`），`AgentLoop` 去掉已移除的 `{agents:[]}`。测试夹具的三处时序/装配修正：准入规则必须在适配器投递前注册（上游在 inspect 阶段丢弃无规则消息，不进入等待队列）；`PersistedSessionDataService` 必须先于 `SessionProjectionRegistry`（0.3.0 起硬依赖 `ctx.sessionData`，缺失会让 tools 连锁不可用）。设置页「消息渠道」改名「IM机器人」（用户需求）。`vendor/im/README` 的自有 adapter-lark 补丁条目因上游占用 I15/I16 重编号为 I17。设置页改名与两处行为变更用例改写见提交说明 |
| 2026-12-15 | 官方 0.3.0-rc.1 → 0.3.0-rc.2 | `chore/sync-upstream-0.3.0-rc.2`（本地，不合回 `main`） | `verify-doc-budgets` 新增全仓 `AGENTS.md` 预算要求，见登记簿 #20；补记已有编译入口检查 | 3 个桌面打包冲突文件：采用 pi-ai 1.10.0 和 Web 组合的电脑操作依赖，保留 IM 与企业包、两项 Markdown 共享补丁。Windows 编译参数随 `app-cast` 迁移（#19）。[企业首页标语](1215/features/brand-home-headline.md)保持不变。图片请求和电脑操作开关沿用上游默认设置。 |
| 2026-12-27 | 官方 0.3.0-rc.4 → 0.4.0-rc.1 | `chore/sync-upstream-0.4.0-rc.1`（本地集成） | 新增服务键检查，激活、IM 客户端使用冒号；纯上游同样报告 LiveShare 预设的重命名检查失败 | 14 个冲突文件。保留品牌、手动安装、IM 共享补丁；适配工作区环境，辅助任务跟随主模型，停用官方会话日志上传。见[验收记录](2026-12-27/sync-upstream-0.4.0-rc.1/acceptance.md)。 |

0.3.0-rc.2 在 Linux x64 上完成冻结安装、官方构建、29 个企业包构建及测试、企业测试类型检查、文档检查、lint 和 Linux 桌面打包预检。企业组合测试连续三次通过。同步时，`main` 和同步分支均报告 31 处相同的编译入口问题；同步分支[统一企业编译入口](1215/features/typescript-compiler.md)后，`hygiene` 的 34 项检查全部通过。Windows 和 macOS 打包预检分别要求对应系统的构建机，仍需在目标平台验证安装升级和真实业务链路。

<a id="rc4-windows"></a>

### 2026-12-19 · 0.3.0-rc.4 Windows 验收

官方更新经独立集成分支验证后合入 `main`。桌面端保留企业品牌和更新配置；IM 适配默认聊天与发送授权，旧会话仅在主聊天归属明确时恢复默认目标。打包前的行为测试按包输出开始、完成、耗时及退出结果。

Windows 覆盖安装后，桌面启动和模型对话正常，原有机器人绑定保留。用户确认抖音、小红书等工作台采集正常。飞书旧会话可继续查询数据、生成 HTML 报表并将文件发回原聊天，手机端预览正常。微信三个模板的收图、选图、编号和历史图片卸载见[微信视频验收记录](1219/features/weixin-video-review.md)。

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

适用范围：`feat/yootun-im-feishu-wecom` 接入的飞书 + 企业微信 IM 面与 `feat/yootun-im-weixin` 接入的微信 IM 面（实施单 [1130/features/im-feishu-wecom.md](1130/features/im-feishu-wecom.md) 与 [1205/features/im-weixin.md](1205/features/im-weixin.md)，设计规格与阶段工单同目录）。官方 `im` 内核（`vendor/im/**`、`packages/experimental/im*`）升级时，同步 SOP 第 5 步在本面的展开是 B.1 的十一步；官方企微适配器出现时按 B.2 评估切换；官方微信适配器出现时按 B.4 评估切换；B.3 记录已知加固项与边界。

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
- 桌面双平台（`windows-latest` / `macos-latest`）构建与测试类型门禁由 `.github/workflows/yootun-desktop-package.yml` 矩阵承担。推送分支后需手动触发打包，本机仅 Linux。
- 升级时先区分 macOS 排队与编译失败。托管 ARM64 runner 曾因容量不足未接单；若持续排队，可参考官方 `apps/desktop/scripts/start-macos-packaging-runner.sh` 接入自托管机。2026-12-27 试用 `macos-15` 时，Xcode 16.4 编译 Computer Use helper 报 Swift `Sendable` 错误。恢复 `macos-latest` 后，须以新运行的实际工具链和 `build:native-cua` 结果确认兼容性。

### B.4 微信协议跟随与官方适配器切换

适配器 `@yootun/cordis-plugin-im-adapter-weixin` 的协议依据是 [1205/features/im-weixin-design.md](1205/features/im-weixin-design.md) 第 4 节；本节是它的升级核对点、跟随来源与切换要点（设计规格第 13 节的落地）。

跟随来源（两份，先后顺序即权威顺序）：

1. **dsh-im 参考实现**（本机检出，只读）：`/home/ubuntu/personal/projects/dsh-im/src/channels/weixin/*.mjs`（2026-12-04 检出 v5.11.0 之后 10 个提交的 main）。协议字段以它的实现与真机记录为准；主动消息额度等平台事实见其 `docs/方案/Issue-151-微信主动投递复现与修复记录.md`。
2. **官方开源仓库** `Tencent/openclaw-weixin`（MIT）：协议文档 `docs/protocol.md`（中文版 `protocol_zh_CN.md`），源码 `src/api/api.ts`、`src/api/types.ts`、`src/auth/login-qr.ts`、`src/cdn/*`。取数记录：2026-12-06 `git clone --depth 1`，HEAD 为 2026-11-20 的 `3.0.0-beta-0` 合入提交（版本 3.0.0-beta-0）。

升级核对点（任一变化先在适配器假平台的 fixtures 里落一份新样本，再改实现与 goldens）：

- `base_info.channel_version` 与 `iLink-App-ClientVersion` 的取值（见下文差异第 1 条）；
- 端点名与路径（`getupdates` / `sendmessage` / `getuploadurl` / `getconfig` / `sendtyping` / `msg/notifystart` / `msg/notifystop` / `get_bot_qrcode` / `get_qrcode_status`）；
- 请求头（`iLink-App-Id`、`iLink-App-ClientVersion`、`AuthorizationType`、`X-WECHAT-UIN` 的生成算法——官方为随机 uint32 → 十进制文本 → base64）；
- `item_list` 的 `type` 取值（1 文本 / 2 图片 / 3 语音 / 4 文件 / 5 视频；官方类型面另有 11、12 的工具调用项）；
- 错误码（已知 `-14` 凭据失效、`-2` 消息被拒）；
- CDN 地址（上传 `https://novac2c.cdn.weixin.qq.com/c2c/upload`、下载 `…/c2c/download?encrypted_query_param=…`）与 `x-encrypted-param` 响应头。

2026-12-06 对照官方协议文档与设计规格第 4 节的差异清单（逐项核对结果；**实现均未改动**，裁决与处置由验收人定）：

| # | 项 | 设计规格 / 本仓实现 | 官方文档 / 源码 | 影响 |
|---|---|---|---|---|
| 1 | `channel_version` 与 `iLink-App-ClientVersion` 的取值来源 | 固定 `'2.4.6'` / `(2<<16)\|(4<<8)\|6`（dsh-im 自身版本，真机可用） | 官方发送插件自身包版本（当前 3.0.0-beta-0 → `3<<16\|…`）；文档写明服务端识别插件版本、有最低版本语义（不可识别存 `0.0.0`、低于下限按不支持） | 编码算法一致（`major<<16\|minor<<8\|patch`）；取值来源不同。若服务端抬高插件版本下限，本仓固定 2.4.6 可能被判不支持——列入真机核实（与 T10 同批），必要时把两者改为 Config 字段 |
| 2 | 配对码状态匹配 | 精确匹配 `'need_verifycode'`（setup 状态机与协议常量封闭清单） | 「any status containing `need_verifycode`」，含 `confirmed_but_need_verifycode` | 服务端若返回带前缀的变体，本仓按未识别状态报 `invalid_response`。是否放宽为包含匹配由真机核实（与 T1 同批）裁决 |
| 3 | `-14` 的处置 | `fatal`：停止长轮询，提示解绑重扫 | 官方客户端对 `getupdates` 的 `-14` 暂停账号会话 1 小时（可恢复） | 产品决策差异：本仓更保守（不自动恢复）。官方行为说明服务端可能预期临时暂停；保留现状，真机核实 T13 时复核 |
| 4 | 上传后缺 `x-encrypted-param` | 确定性拒绝、不重试 | 官方与 5xx、传输失败同列，最多 3 次尝试 | 本仓更保守：200 但缺头意味着上传可能已成功，重试可能重复上传。保留现状 |
| 5 | 入站媒体密钥缺失 | 统一替换 `[媒体解密失败]` 占位 | 图片无密钥按明文回退；语音 / 文件 / 视频无 `media.aes_key` 跳过 | 产品决策差异：本仓不猜测明文、不静默丢项。保留现状 |
| 6 | 视频发送 | 以文件发送（`media_type: 3`，保留 `.mp4` 文件名） | 官方上传管线支持原生视频（`media_type: 2`） | 本仓沿用 dsh-im 的做法；原生视频上传不在本期范围 |
| 7 | `getupdates` 响应可选 `longpolling_timeout_ms` | 不读取 | 服务端建议的长轮询超时（毫秒） | 可选字段，忽略无影响；未来可作超时自适应的输入 |
| 8 | `MessageItem` type 11 / 12 | 未知类型 → `[不支持的消息类型 <type>]` 占位 | `tool_call_start_item` / `tool_call_result_item`（工具调用流式项，客户端类型面） | 已被未知类型占位兜住，无影响 |
| 9 | `message_id` 的类型面 | 64 位整数的字符串形式（dsh-im 实测） | 官方 TS 类型为 `number`（文档声明类型面不等于服务端契约） | 字段形态以 dsh-im 实测为准（与 T14 同批真机核实） |
| 10 | 实名授权与 verify PIN 可选路径 | 未采用（`get_bot_qrcode` 只带 `local_token_list`） | `bot_spam_ticket`（其他绑定人需实名 CGI）、`bot_spam_business_data`（强制配对码开关）、刷新计数 > 3 停止 | 官方可选路径；本期绑定流程不需要。`local_token_list` 官方确认「最多 10 个最近 token，可为空数组」 |
| 11 | 二维码刷新策略 | 客户端 5 分钟兜底（`WEIXIN_QR_TTL_MS`），过期由用户重新开始 | 官方自动刷新二维码，刷新计数 > 3 停止 | 产品决策差异：本仓设置页由用户重新生成。保留现状 |
| 12 | `notifystart` 失败 | 可重试错误重试、耗尽 → `retryable`（拒绝启动） | 官方只记 warning、不阻塞启动 | 产品决策差异：本仓让启动失败可见（设置页「离线」+ 原因）。保留现状 |

一致项（逐项核对过，无需动作）：默认接入点与 CDN 基址、超时三档（35s / 15s / 10s，官方 `api.ts` 常量逐字吻合）、请求头全集与 `X-WECHAT-UIN` 算法、二维码轮询不鉴权而申请请求带部分鉴权头、`base_info` 结构与 `bot_agent` 格式、`get_bot_qrcode?bot_type=3` 固定默认接入点、状态表（`wait` / `scaned` / `confirmed` / `expired` / `verify_code_blocked` / `scaned_but_redirect` + `redirect_host` / `binded_redirect`）、`confirmed` 响应四字段、`getupdates` 请求响应字段（`get_updates_buf` 游标语义）、出站消息体外层与三种 `item_list` 项（含 `file_item.len` 为十进制字符串）、`getuploadurl` 体字段、CDN 上传三步与下载地址构造、三种密钥编码、typing 两端点与 `status` 1/2、刷新节奏（官方 `keepaliveIntervalMs: 5000` 与本仓 `typing.keepaliveMs` 5000 一致）。


验收裁决（2026-12-06）：12 项差异全部保留本仓现状，实现未改。第 2 项（`need_verifycode` 的匹配语义）：dsh-im 参考实现同为精确匹配（`weixin-controller.mjs`），本仓与其一致；带前缀的状态变体是否会在服务端出现未核实，列入设计规格第 12 节 T18 随真机验收确认。第 1、3、4、5、6、10、11、12 项是产品决策差异（不自动恢复、不重试结果不确定的上传、不猜测明文、不做客户端自动刷新等），第 7、8、9 项无影响或已被现有占位兜住。
官方微信适配器出现时的切换要点：

1. 目录条目（`yootun/plugins/dsh-im-bots/src/catalog.ts`）`weixin` 项换官方 `impl` 与 `config` 映射；`rule` / `setup` / `manual` 按官方能力重填（官方适配器是否有扫码 setup 面、`startTyping` 能力对决定 `dsh-im-reactions` 是否生效）。
2. bot id 方案若不同，用 `remapChatKeys({ from: weixinKeyScheme, to: <官方 KeyScheme> })` 迁移（前置事实与维护模式同 B.2：迁移必须在 IM 宿主打开 `im_sessions` 域之前运行；官方 KeyScheme 必须带 `parseBot` / `parseChat`）。
3. 运行态文件（`$DSH_HOME/yootun/im/weixin/<digest>.json`）是本仓适配器私有格式：切换后官方适配器不读它，首启按全新接入处理（服务端重放未确认窗口内的消息，宿主 `<bot>|<msgid>` 幂等吸收重复）；`tokenDigest` 变化即清游标的语义与官方无交互。
4. `dsh-im-output-text` 渲染器、`dsh-im-weixin-setup` 扫码插件与官方适配器是否兼容取决于官方 Config 面与状态投影；切换评估时按 B.1 第 2 步的能力探测清单跑 bundle 组合测试。
5. 每次上游同步核对本文的差异清单：官方仓库出现新提交时，重新对照设计规格第 4 节六张表并把增量记入本节（不写裸 commit hash，用日期与版本号）。
