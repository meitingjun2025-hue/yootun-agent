
# 飞书 + 企业微信接入 阶段工单

状态：执行中（2026-11-30）｜ 设计依据：[im-feishu-wecom-design.md](im-feishu-wecom-design.md) ｜ 实施单：[im-feishu-wecom.md](im-feishu-wecom.md)

每个工单交给一个实施智能体在 `feat/yootun-im-feishu-wecom` 分支上执行；工单结束由验收人按「完成定义」逐条核对，通过后才派发下一工单。所有工单共同遵守第 0 节。

## 0. 共同约束

- 工作目录 `/home/ubuntu/projects/yootun-agent`，分支 `feat/yootun-im-feishu-wecom`，起点为 `main` 最新提交；只在该分支提交，不推送，不改 `vendor/**`，不启动子智能体。
- 开工前通读设计规格全文与根目录 `AGENTS.md`、`packages/AGENTS.md`、`yootun/docs/upstream-sync.md`、`yootun/docs/inline-changes.md`；需要核对宿主行为时读 `packages/experimental/im/src/*.ts`，需要核对适配器范式时读 `vendor/im/adapter-lark/src/*.ts`。
- 仓库已执行 `pnpm run build:artifacts`；若新增或修改了被其他包引用的源码，用 `pnpm run build:artifacts` 增量重建后再跑测试。
- 每个新包：`package.json` 遵照 `yootun/plugins/dsh-managed-mcp/package.json` 的字段与脚本（`build` = `tsc -p tsconfig.json && tsdown`，`test` = `node --test tests/*.test.ts`），`tsconfig.json` 继承 `../../../tsconfig.base.json` 并列出 `references`，`tsdown.config.ts` 参照同包；`@yootun` 包版本 `0.2.2-rc.5`。
- 完成定义里的命令必须真实运行并通过；无法通过的项在交付报告里写明原因与已尝试的办法，不得改测试、放宽断言或跳过用例来凑绿。
- 调试脚本不进入仓库：排障期间的临时脚本（`dbg-*`、`scratch-*`、`tmp-*` 等一次性复现文件）只在本地使用，提交前删除；有复现价值的场景必须落成正式用例（`tests/*.test.ts`）而不是保留脚本。「提交后 `git status` 干净」是每个工单完成定义的一部分，验收时发现残留调试脚本按不通过处理。
- 提交节奏：每个工单结束都必须有对应提交。实施智能体完成实现后提交一到三个，前缀 `feat(yootun): IM M<n> <摘要>`（测试与文档可用 `test(yootun): IM M<n> …` / `docs(yootun): IM M<n> …`）；验收不通过时，修复轮次的提交前缀 `fix(yootun): IM M<n> <摘要>`；验收通过后由验收人提交验收记录，前缀 `docs(yootun): IM M<n> 验收记录`，内容为实施单第 4 节该阶段的状态与 5.3 该阶段的一行。分支历史上每个阶段对应一组可识别的提交，阶段以验收记录提交为完成标志，之后才派发下一工单。
- 文档随阶段提交：每个工单的提交必须同时包含与本次改动相关的文档更新，缺文档的阶段不算完成。范围固定为：本阶段新增或改动包的 `README.md` 与配对的 `README.zh.md`（职责、配置、运行与测试命令，`verify-translation-pairing` 校验配对）；改动导出的 JSDoc；实施单第 3 节影响面与第 4 节该阶段状态、当日索引状态行；涉及内联改动时更新 `yootun/docs/inline-changes.md`，涉及 gate 波及结论或升级清单时更新 `yootun/docs/upstream-sync.md`；本次改动使其过时的其他文档一并修正（一处事实一个家）。若某阶段破坏了既有的外部可感知面（profile 配置键、持久化数据、SDK 或 wire API），按 `dsh-create-upgrade-guide` 的要求在交付报告里单列，由验收人与维护者决定升级指南落点（yootun 不直接改官方 `docs/`）。
- 交付报告固定四段：改动清单（文件路径）、已运行命令与结果、与设计规格的偏差及原因、遗留问题。

## M0 脚手架与门禁基线

目标：六个包骨架可构建、可测试、可被 Loader 组合；门面库完整；假企微平台可用；内联改动 #12 登记完成；路线决策写入 Agent Note。

范围：

- 创建设计规格第 2 节六个包的 `package.json`、`tsconfig.json`、`tsdown.config.ts`、`src/index.ts`（含 `name`、`inject`、`Config` schema 与最小 `apply`）、`tests/smoke.test.ts`；`@yootun/dsh-bundle-yootun/package.json` 的 `dependencies` 加入六个包。
- 文档：六个包各一份 `README.md` + `README.zh.md`（职责、配置、`build` / `test` 命令、所属阶段），实施单第 3 节影响面补齐实际文件路径，当日索引状态行同步。
- `@yootun/dsh-im-kit`：第 6 节全部导出 + 测试（`probeIm` 五种能力有无、`ImCompatError` 错误码、门面每个方法转发、`remapChatKeys` 用内存存储域重写 bindings 并产出 sources 清单、幂等）。
- `@yootun/cordis-plugin-im-adapter-wecom`：`tests/support/fake-wecom-platform.ts`、`tests/support/wecom-crypto.ts` 与一条冒烟用例（占位 socket 完成订阅、收到 ping 回执、`push` 一条文本回调被记录、`kick` 后 socket 关闭）；`tests/conformance.test.ts` 与其余用例文件先建骨架并 `{ skip: 'M2' }`。
- 内联改动 #12：`apps/desktop/src/project-manager.ts` 的 `DESKTOP_BUNDLES` 插入 `@deepseek-ai/dsh-im-bundle`；核对 `apps/desktop/scripts/prepare-package-set.ts`、`pack-local-packages.ts` 的打包闭包，必要时一并改动并更新其测试夹具；`yootun/docs/inline-changes.md` 新增 #12 行（文件、改动、状态、落实、同步策略）。
- Agent Note：按 `.agents/notes/README.md` 的格式在 `.agents/notes/proposed/architecture/` 新建「yootun IM 接入路线决策：原生 ctx.im 之上接入，不采用 dsh-im 作运行时基座」，内容为决策与理由、备选路线、退出预案。

完成定义：

- `pnpm install` 成功且 `pnpm-lock.yaml` 变更仅限新增 workspace 链接；六个包各自 `pnpm --filter <pkg> build` 与 `test` 通过。
- `pnpm run lint`、`pnpm run constraints`、`pnpm run typecheck`、`pnpm run verify-no-unknown-casts`、`pnpm run verify-cordis-root`、`pnpm run verify-client-packages`、`pnpm run verify-translation-pairing`、`pnpm run verify-repository-references`、`pnpm run verify-cordis-config`、`git diff --check` 通过（命令名以根 `package.json` 为准，不存在的按 `scripts/` 目录找对应脚本并以 `tsx scripts/<name>.ts` 运行）。
- 对账命令 `git diff main --stat -- packages vendor apps docs scripts .github native benchmarks website python ':(exclude).github/workflows/yootun-*.yml'` 的输出只含 `inline-changes.md` #12 登记的文件。

## M1 飞书最小闭环

目标：飞书经官方 `im-bundle` + `adapter-lark` 接入桌面 profile；路由与渲染插件在真实 `@deepseek-ai/dsh-im` 上跑通「消息 → 每聊天会话 → 流式回复」。

范围：

- `@yootun/dsh-im-router` 与 `@yootun/dsh-im-output-card` 按设计规格 7.1 / 7.2 完整实现 + 测试：路由（规则匹配、`next()` 透传、每聊天会话键、`oneshot`、幂等重派、`composition` 失效时回复错误并抛出、Config 校验拒绝）、渲染器（占位、工具行、文本增量、`done` / `cancelled` / `error` 终态、`close` 失败补发、注册随 effect 释放）。测试用 `@deepseek-ai/cordis-plugin-im-core/src/testing.ts` 的 `FakeAdapter` + 真实 `@deepseek-ai/dsh-im`（装配参照 `packages/experimental/im/tests/support/`）。
- `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` 加入设计规格第 8 节的 `im`、`im-feishu`、`yootun-im-router`、`yootun-im-output` 行（其余行留到后续工单）。
- `yootun/packages/dsh-bundle-yootun/tests/im-composition.test.ts`：真实 Loader 启动官方 `im-bundle` patch + yootun patch，飞书模块替换为 `FakeAdapter`，装配参照 `packages/experimental/im-bundle/tests/loader-composition.spec.ts` 第二个用例（真实 `dsh-im`、`session-commands`、agent 栈、假模型），断言：一条群消息经路由进入 `conversation:` 会话、模型收到带 `<im-chat>` 头的用户消息、渲染器通过 `FakeAdapter` 发出流式部件、`/stop` 由 `session-commands` 处理。
- `platform-neutral.test.ts` 开始生效（路由与渲染器源码无平台字面量）。
- 文档：更新两个包的 README（配置项与行为表）、实施单第 2 节契约表（router / output-card Config 的最终字段）。

完成定义：两个包 `build` / `test` 通过；`pnpm --filter @yootun/dsh-bundle-yootun test` 通过；M0 列出的仓库级门禁全部通过；对账命令输出仍只含 #12 登记文件。

## M2 企业微信适配器

目标：`@yootun/cordis-plugin-im-adapter-wecom` 按设计规格第 5 节完整实现，conformance 全绿，并在真实 Loader 组合里用假平台跑通端到端。

范围：设计规格 5.3–5.11 全部模块与用例；去掉 M0 骨架里的 `{ skip: 'M2' }`；`cordis.patch.yml` 加入 `im-wecom` 行；`im-composition.test.ts` 新增企微用例：真实 `WecomBot` 经 `http/websocket` 钩子接到假平台，假平台推送一条群聊文本 → 路由建会话 → 渲染器流式 → 假平台记录到 `aibot_respond_msg` 流式帧且 `finish=true` 终态；再覆盖图片消息（解密进附件）与 24 小时后主动推送路径。

文档：更新适配器 README（Config 字段表、错误分类表、流式换卡与 displaced 行为、测试清单）与 `@yootun/dsh-bundle-yootun` 的 README（新增行说明），实施单第 2 节适配器 Config 以最终实现为准。

完成定义：适配器包 `build` / `test` 通过且 `conformance.test.ts` 无跳过；`pnpm --filter @yootun/dsh-bundle-yootun test` 通过；仓库级门禁通过；交付报告附 goldens 文件清单与 conformance 输出摘要。

M0 验收留给 M2 的两项：① `ws.ts` 的 intake 重试定时器要单例跟踪并在 `stop()` 清除（M0 允许叠加）；② 回调队列在"不丢帧"策略下只告警不设上限，M2 增加 `ws.maxQueueBytes` 硬上限并写明超限策略（关闭连接让平台重投，或拒绝入队并记错误），默认值与理由写进 README。

## M3 产品化

目标：桌面内完成「绑定凭据 → 对话 → 异常告警」全流程，凭据只存 credentials。

范围：`@yootun/dsh-im-bots`（设计规格 7.3：注册表、凭据、动态挂载两种适配器、重载、状态路由随 `webServer` 可用性注册、`displaced` / `fatal` 状态）+ 测试（假 credentials 服务、假 webServer、动态挂载后 `ctx.satori.bots` 出现对应 bot、禁用与重载销毁旧 bot、注册表原子写与回滚）；`@yootun/dsh-client-ui-im`（设计规格 7.4）+ 组件测试 + i18n 字典；`cordis.patch.yml` 加入两行；`im-composition.test.ts` 覆盖 bots 行启动。

sources 动态化（设计规格第 8 节）：产品 patch 的 `im.sources` 改为通配来源 `yootun-all`（`bot: '*'`、`writable: true`、`store: 'addressed'`）；`dsh-im-bots` 注册规则提供者服务（每个启用的 bot 一条规则：`sources: ['yootun-all']`、composition 来自注册表/设置、`output: 'yootun-card'`），`dsh-im-router` 先问提供者再回退静态 `rules`，并补"提供者存在 / 缺席 / 变更后下一条消息即生效"三例。

M3 契约细则（实施以此为准，偏离写进交付报告）：

- 凭据：`secretRef = credentialRef('YOOTUN_IM_SECRET_' + platform.toUpperCase() + '_' + sha256(appId 或 botId).hex.slice(0, 12))`，经 `@deepseek-ai/dsh-credentials` 的 `set / resolve / unset / describe`；注册表只存 `secretRef`，GET 路由永不回传 secret。
- 规则提供者：服务名 `yootunImRules`（`ctx.provide`），接口 `{ list(): RouterRule[] }`；`dsh-im-router` 每条消息先 `ctx.get('yootunImRules')`，存在则与其静态 `rules` 合并（提供者在前）后匹配，缺席时只看静态规则。`RouterRule` 类型从 `@yootun/dsh-im-router` 导出，提供者按该类型构造规则。
- 每个启用 bot 一条规则：`{ id: 'bot:<botId 或 appId>', sources: ['yootun-all'], chats: [], users: [], scope: 'both', groupPolicy: 'mention', composition: 注册表的 composition（agentPreset / provider / model / cwd，可经写路由修改）， output: 'yootun-card', delivery: 'steer', sessionKey: 'conversation' }`；禁用的 bot 不出规则。
- 适配器目录：`dsh-im-bots/src/catalog.ts` 是唯一允许出现适配器包名与平台 id 的业务插件文件，纯表 `platform → { impl, config(bot, secret) }`（飞书 → `LarkBot` + `{ platform: 'feishu', appId, appSecret, cardStreaming: true, callbacks: true }`，企微 → `WecomBot` + `{ botId, secret }`）。`tests/platform-neutral.test.ts` 对该文件豁免字面量扫描，但断言其不含 `if (` 与 `switch (`；`dsh-client-ui-im/src/client/locales.ts` 同样豁免（文案字典）。其余 `src/**` 零容忍。状态路由的响应类型（`ImPlatform`、`ImPlatformCatalogEntry`、`ImBotStatus`、`ImStatusResponse`）放 `@yootun/dsh-im-kit` 导出，bots 产出、UI 作类型消费。
- 路由（同源，经 `dsh-workbench-host-kit` 信任判定，随 `webServer` 可用性注册）：`GET /api/desktop/yootun/im/status` → `{ schemaVersion: 1, platforms: [{ id, fields: [{ key, secret }] }], bots: [{ id, platform, label, enabled, state, reason?, lastErrorAt? }] }`（`platforms` 是目录的 UI 投影：飞书 `appId` / `secret`，企微 `botId` / `secret`），`state ∈ online | connecting | offline | displaced | fatal`；`POST /api/desktop/yootun/im/bots`（upsert，body `{ id?, platform, appId | botId, secret, label, enabled, composition }`，先写凭据再写注册表，注册表写失败回滚凭据）；`POST /api/desktop/yootun/im/bots/delete`（body `{ id }`，unset 凭据并移除记录）。请求体上限与错误码沿用 `dsh-managed-mcp` 状态路由的做法。
- 设置页（`@yootun/dsh-client-ui-im`）：`settings.section` 挂载方式照 `yootun/packages/dsh-client-ui-access/src/client/index.ts`；绑定表单的平台下拉与字段按 `platforms` 数据驱动渲染（组件代码不含平台字面量），提交到上述写路由；状态轮询 5 秒；文案全部走 `locales.ts` 字典（zh / en），`pnpm run verify-client-ui-i18n` 通过。
- 实施提示（M2 交付）：`WecomBot` 以完整插件形态动态挂载时依赖完整 agent 栈（LlmRuntime / Storage / agentPresets 等），缺栈时 `inject 'im'` 不会 resolve——组合测试沿用 `im-composition.test.ts` 的 `bootComposition()` 全栈装配；env 门控的静态 `im-wecom` / `im-feishu` 行与 `yootun-im-bots` 的动态挂载互斥，测试里静态行一律停用。`ctx.credentials` 的抽象方法为 `resolve(ref)` / `describe(ref)` / `set(ref, value)` / `unset(ref)`（`packages/credentials/credentials/src/index.ts`），`credentialRef(value)` 要求引用名匹配 `[A-Za-z_][A-Za-z0-9_]*`；注册表原子写用 `dsh-workbench-host-kit` 的 `atomicWriteJson(file, value)`（`yootun/packages/dsh-workbench-host-kit/src/state-store.ts`）。与上述签名不一致时在交付报告写明。
- 组合测试：`im-composition.test.ts` 增加"bots 行启动后注册表里的 bot 被动态挂载、规则提供者被路由消费"一例（用假 credentials 服务与假 webServer）。

文档：更新两个包的 README、实施单第 2 节状态路由响应字段与 `bots.json` 结构（以最终实现为准）、设置页文案清单。

完成定义：两个包 `build` / `test` 通过；`pnpm --filter @yootun/dsh-client-ui-im test` 通过；`pnpm run verify-client-ui-i18n`（命令名以根 `package.json` 为准）通过；仓库级门禁通过。

## M4 飞书接入体验（扫码建应用与权限修复）

目标：降低企业客户接入飞书的手工步骤。

范围：先做可行性核对——阅读 `/home/ubuntu/repo/dsh-im/src/channels/feishu/{registration-manager,repair-manager,plugin-controller}.mjs`，列出扫码建应用与增量补权限实际调用的开放平台端点、所需资质与返回结构，写入交付报告第一节。可行则新建 `@yootun/dsh-im-feishu-setup`（`yootun/plugins/`）：扫码建应用状态机（idle → starting → qr_ready → polling → saving → succeeded | expired | cancelled | error）、手动绑定校验（`tenant_access_token/internal` + `bot/v3/info`）、权限清单核对与 `/repair` 增量补权限；所有平台请求经 `http/fetch` 钩子可测；凭据写 credentials。不可行（端点需 ISV 资质或非公开）则只实现手动绑定校验 + 权限清单核对 + 设置页指引文案，并在实施单记录结论。

文档：新包 README；实施单第 1 节「做」与第 3 节影响面按可行性结论修订；设置页指引文案同步到 `dsh-client-ui-im` 的 locale 字典。

完成定义：新包 `build` / `test` 通过；设置页接入绑定表单；仓库级门禁通过；交付报告写明可行性结论与依据。

## M5 兼容门禁与统一测试

目标：M0–M4 全部集成后统一测试；升级清单与切换手册落地。

范围：`yootun/docs/upstream-sync.md` 新增「IM 附录」（升级清单九步 + 官方企微适配器切换手册）；切换演练测试：用 chat id 方案不同的占位「官方适配器」替换 `im-wecom` 模块跑同一套组合测试，`remapChatKeys` 迁移 bindings 后业务插件零改动通过；实施单第 4 节状态回填、第 5 节验收清单（5.1 自动验收、5.2 真机验收步骤与预期、5.3 本地联调记录）全部填写；最终统一测试：六个包 `build` / `test`、`pnpm --filter @yootun/dsh-bundle-yootun test`、`pnpm run build:check`、M0 列出的仓库级门禁、对账命令。

M2 遗留加固（随 M5 落地并配用例）：`WecomWsClient.drain()` 与 `stop()` 的生命周期竞态。`stop()` 清空队列并复位 `draining` 时不等待在途 `admit()`；恢复后按位置 `shift()` 可能挤掉同一实例新连接推入的帧，失败分支还会在 `stop()` 之后重新武装重试定时器。当前生命周期里该路径几乎不可达（`bot.start()` 有 `isActive` 守卫、普通重连不经 `stop()`），但 M3 设置页引入显式重连后窗口变宽。修法：`stop()` 递增 epoch，drain 循环与 `admit()` 的每次队列变更前校验 epoch，过期循环直接退出且不武装定时器；`drain()` 交 `track()`，让 core 的 `stop()` 等待在途 admission（对照官方 `adapter-lark` 对 `receiveFrame` 的 `track()`）。用例：在途 admission 期间 `stop()` 后再 `start()` 推入新帧，断言新帧恰好被处理一次、无重复、`stop()` 后无遗留定时器。

文档：`upstream-sync.md` IM 附录；`@yootun/dsh-bundle-yootun` README 完整行清单与配置样例；全部包 README 复核为当前状态。

完成定义：全部命令通过；实施单 5.1 全部勾选；5.2 真机清单交用户执行；交付报告附统一测试输出摘要。

平台矩阵：运行时代码平台无关（纯 TypeScript，WebSocket 经 `ctx.http.ws`，加解密用 `node:crypto`，状态文件经 `dsh-workbench-host-kit` 原子写），不分 Windows / macOS 两套实现。本机是 Linux，两个桌面平台的验证由 `.github/workflows/yootun-desktop-package.yml` 的 `windows-latest` / `macos-latest` 矩阵承担（构建 `@yootun/*`、自检、测试类型门禁、打包 `--check`）；M5 统一测试把"分支推送后该工作流两个平台均通过"列入 5.1，推送由用户确认后执行。`pnpm run check:windows-wine` 只在排查已知 Windows 失败时使用。
