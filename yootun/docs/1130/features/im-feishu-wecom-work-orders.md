
# 飞书 + 企业微信接入 阶段工单

状态：执行完毕（M0–M5 验收通过，已合入 `main` 并发版 `0.2.3-alpha.3.4`，真机验收通过）｜ 设计依据：[im-feishu-wecom-design.md](im-feishu-wecom-design.md) ｜ 实施单：[im-feishu-wecom.md](im-feishu-wecom.md)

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

可行性结论（验收人预调研，2026-11-30；依据：`@larksuiteoapi/node-sdk` 1.64.0 / 1.73.0 / 1.77.0 的 `lib/index.js` 与 README「一键创建应用」节、`/home/ubuntu/repo/dsh-im/src/channels/feishu/{registration-manager,repair-manager,plugin-controller,feishu-app}.mjs`）：

- 扫码建应用可行，不需要 ISV 资质。官方 SDK 自 1.61–1.64（2026-04/05）起公开导出 `registerApp(options)`，README 写明基于 OAuth 2.0 Device Authorization Grant（RFC 8628）：返回验证链接，用户在飞书 / Lark 打开完成授权后，应用创建在扫码人自己企业的租户下并回传凭据；用户拒绝返回 `access_denied`。扫码人需有其企业的自建应用创建权限（企业策略，非 ISV 资质）。
- 线协议（三个版本核心字段一致；1.64 → 1.77 只追加可选 URL 参数与轮询簿记修复）：`POST https://accounts.feishu.cn/oauth/v1/app/registration`，`application/x-www-form-urlencoded`。`action=begin&archetype=PersonalAgent&auth_method=client_secret&request_user_info=open_id` → `{ verification_uri_complete, device_code, expires_in（默认 600）, interval（默认 5） }`；`action=poll&device_code=<code>` → 成功 `{ client_id, client_secret, user_info?: { open_id?, tenant_brand?: 'feishu' | 'lark' } }`，未授权为 HTTP 400 + `{ error: 'authorization_pending' | 'slow_down' | 'access_denied' | 'expired_token', error_description? }`，`user_info.tenant_brand === 'lark'` 时后续 poll 改打 `https://accounts.larksuite.com`（只切一次）。
- 验证链接 = `verification_uri_complete` + `from=sdk` + `source=node-sdk/<source>` + `tp=sdk` + 可选 `addons`（`JSON → gzip → base64 → URL-safe（+ → -、/ → _、去 =）` 编码的 `{ preset?: boolean, scopes?: { tenant?: string[], user?: string[] }, events?: { items?: { tenant?: string[], user?: string[] } }, callbacks?: { items?: string[] } }`；全部为空且 `preset !== false` 时非法）+ `createOnly=true`（落地页隐藏「选择已有应用」）+ `clientID=<cli_xxx>`（更新已有应用；与 `createOnly` 同传时 `createOnly` 优先）+ `avatar` / `name` / `desc`（应用预设，支持 `{user}` 占位）。链接主机 `open.feishu.cn/page/launcher`（Lark 为 `open.larksuite.com`）。
- 增量补权限可行：同一协议带 `clientID=<appId>` 与 `addons`、不带 `createOnly`；扫码人须为该应用的所有者或开发者；`addons` 只能增量叠加，不能删减。
- 手动绑定校验走公开 API：`POST /open-apis/auth/v3/tenant_access_token/internal`（JSON `{ app_id, app_secret }` → `{ code, msg, tenant_access_token, expire }`）与 `GET /open-apis/bot/v3/info/`（Bearer → `{ code, bot: { app_name?, bot_name?, open_id?, activate_status? } }`）。
- 远端读取应用已授权的权限清单没有公开 API（参考仓库也只提供修复链接）：权限核对以「本地清单 + 连接期 `permission` 类错误 + 修复链接」实现。

定案：直连协议，不引入 `@larksuiteoapi/node-sdk`。(1) 工单要求所有平台请求经 `http` 钩子可测，SDK 用模块级 axios 实例 `defaultHttpInstance`，无法注入 `ctx.http`；(2) 绕过 `ctx.http` 就绕过了宿主的超时、代理与网络策略，企业代理环境下的行为会与其它平台请求不一致；(3) SDK 的运行时依赖是 axios / ws / protobufjs / lodash.* / qs，而 `registerApp` 本身不含状态机（参考仓库仍自写 349 行 `RegistrationManager`），引入它并不减少自有代码与测试；(4) 核心线协议自 1.64 起未变。风险与缓解写入新包 README「升级」节：端点属 SDK 内部协议而非开放平台 API 文档页；升级核对步骤为对比新版 SDK `registerApp` 区段；未知响应统一映射为 `registration_failed`，设置页保留手动绑定兜底。

范围：

- `@yootun/dsh-im-bots` 新增进程内服务 `yootunImBots`（`ctx.provide`，`declare module` 增强 Context）：`{ upsert(request: UpsertRequest): Promise<{ id }>; remove(id): Promise<void> }`，即三条路由里 upsert / delete action 的同一实现（路由与服务共用，不复制写序）；`UpsertRequest` 类型从包入口导出。设置页仍走 HTTP 路由，`dsh-im-feishu-setup` 走该服务。
- 新建 `@yootun/dsh-im-feishu-setup`（`yootun/plugins/dsh-im-feishu-setup`），Host 插件，`inject = ['http', 'yootunImBots']`，随 `webServer` 可用性注册四条同源路由（信任判定、64 KiB 体上限、错误码沿用 `dsh-im-bots` 路由口径；`dsh-workbench-host-kit` 的 `permitted`）：
  - `src/protocol.ts`：`beginRegistration` / `pollRegistration` 经 `ctx.http(url, config)` 可调用形态发 form 请求（`ctx.http.post` 便捷方法对 ≥400 抛 `STATUS_ERROR`，而 `authorization_pending` 是 HTTP 400，必须自行解码响应体；用 `Http.Error.is` 捕获后读 `error.response.json()` 或直接用可调用形态）；响应做 JSON 校验（未知字段忽略，缺字段抛 `SetupError('protocol')`，响应文本不进日志）；`encodeAddons(addons)` 复刻 SDK 白名单校验与编码管线；`buildVerificationUrl(begin, options)`；`assertLauncherUrl(url, { appId?, domain })`（https、主机为 `open.feishu.cn` / `open.larksuite.com`、无端口与凭据、`tp` 恰一个且为 `sdk`、repair 时 `clientID` 恰一个且等于目标 appId、无 `createOnly`、`addons` 恰一个且非空、无 `{{` / `}}` 占位）。协议常量（端点路径、`begin` 四字段、URL 参数名、默认 `expires_in` / `interval`）集中在本文件并注明观察版本。
  - `src/scopes.ts`：创建与修复共用一份清单（`preset: false` + tenant scopes + `events.items.tenant: ['im.message.receive_v1']` + `callbacks.items: ['card.action.trigger']`）。清单以官方 `adapter-lark` 实际调用的 API 推导（`vendor/im/adapter-lark/src/api/client.ts`：`/im/v1/messages` 创建 / reply / PATCH / PUT / DELETE / 列表、`/im/v1/chats/{id}` 与 `/members`、`/im/v1/images`、`/im/v1/files`、`/im/v1/messages/{id}/resources/{key}`、`/im/v1/images/{key}`、reactions 增删查、`/bot/v3/info`），README 列出「API → scope」对照与文档链接；**不申请** `im:message.group_msg`（全群消息，敏感权限；设计只接纳 @ 消息——若 `GET /im/v1/messages`（`im_history` 工具）在群聊需要它，则做成 Config 可选项 `extraTenantScopes` 的默认空，README 记录代价：群聊历史工具不可用）、slash command 的 `application:app_slash_command:*`（原生 Slash 面板列为不做）、`cardkit:card:write`（官方适配器的卡片是 `interactive` 消息走 `PATCH /im/v1/messages`，不是 CardKit 实体）。每个 scope 名称须对照开放平台文档核实；核实不了的写进交付报告偏差节。
  - `src/state-machine.ts`：`RegistrationMachine`，状态 `idle | starting | qr_ready | polling | saving | succeeded | expired | cancelled | error`；`slow_down` → 间隔 +5000 ms、`domain_switched` → 切换 accounts 域并保持 `polling`；`start({ platform, mode, appId? })` 先 abort 上一次尝试再开新 attempt，不阻塞；`status()` 返回快照 `{ platform, mode, appId?, state, qrUrl?, expiresAt?, remainingSeconds?, pollIntervalSeconds?, error?: { code, message } }`，凭据永不进入快照；到期定时器（`expires_in`）→ `expired` 并 abort；取消 → `cancelled`；成功 → 先清 `qrUrl` 再进 `saving` 并 `await onCredentials` → `succeeded`，回调失败 → `error{ code: 'credentials_callback_failed' }`；`settled` 守卫：取消 / 过期后到达的在途 poll 响应不得推进状态、不得再武装定时器（SDK 1.77.0 修复的 issue #211 同类问题）；`now` / `setTimeout` / `clearTimeout` 可注入；定时器 `unref()` 并在终态清除；`dispose` 时 abort 并清定时器。公共错误只带 `code` 与固定文案（`access_denied` / `expired_token` / `registration_failed` / `credentials_callback_failed` / `app_mismatch` / `invalid_credentials`），SDK / 网络错误原文不进状态响应。
  - `src/verify.ts`：`verifyFeishuApp(http, { appId, secret, domain, timeoutMs })` → `{ appId, name, openId, activated }`；`code !== 0` 抛 `SetupError('verify')`（带平台 code，不带 token）。
  - `src/routes.ts`：
    - `GET /api/desktop/yootun/im/setup` → `{ schemaVersion: 1, platforms: [{ id: 'lark', modes: ['create', 'repair'] }], attempt: <status() 或 null> }`（路由按平台键设计，后续平台可加入；永不携带 secret）；
    - `POST .../im/setup/start`（body `{ platform, mode: 'create' } | { platform, mode: 'repair', appId }`；未知平台 / 不支持的模式 → 400 `invalid_request`；repair 的 `appId` 须匹配 `^cli_[A-Za-z0-9]+$`；重复 start 取代前一次）→ 返回 GET 体；
    - `POST .../im/setup/cancel` → 返回 GET 体；
    - `POST .../im/setup/verify`（body `{ platform, appId, secret }` → `{ valid: true, name?, openId?, activated? } | { valid: false, reason }`，不写凭据；`reason` 为固定码：`invalid_credentials` / `bot_unavailable` / `verify_failed`）。
  - 成功落盘：`onCredentials` 调 `yootunImBots.upsert({ platform: 'lark', principal: { key: 'appId', value: client_id }, secret: client_secret, label: verify 返回的 name 或 appId, enabled: true })`（创建与修复都写：修复时平台可能轮换了 secret；同主键同引用 → 就地更新）；repair 模式下 poll 返回的 `client_id` 必须等于目标 `appId`，否则 `error{ code: 'app_mismatch' }` 且不落盘；成功后再调一次 `verifyFeishuApp` 取应用名作 label（verify 失败不阻断：label 回落 appId，记 warn）。
  - `Config`（全部带 description）：`accountsDomain`（默认 `accounts.feishu.cn`）、`larkAccountsDomain`（默认 `accounts.larksuite.com`）、`requestTimeoutMs`（默认 15000）、`source`（验证链接 `source` 参数的后缀，默认 `yootun-agent`）、`appName` / `appDesc`（应用预设，默认值含 `{user}` 占位，如 `{user} 的 yootun 助手`）、`extraTenantScopes`（默认空数组，运维追加）。
- `@yootun/dsh-client-ui-im`（保持平台中立——组件不含平台字面量，`platform-neutral.test.ts` 继续通过）：新增「扫码接入」区块，平台下拉来自 `GET …/im/setup` 的 `platforms`（只列支持扫码的平台，显示名走 `platformName`）；「扫码创建并绑定」按钮 → `start({ platform, mode: 'create' })`；进行中每 1 秒轮询 GET（终态停止；页面隐藏即停，复用 M3 轮询器的可见性机制），渲染二维码（`qrcode.react` 的 `QRCodeSVG`，版本 `^4.2.0` 与 `packages/client/remote-connection` 一致；**禁止**把验证链接发给任何第三方二维码服务）+ 链接 + 剩余秒数 + 状态文案；取消按钮；`succeeded` → 提示成功并触发机器人列表立即刷新（给 M3 轮询器加 `refresh()`）；`expired` / `error` → 文案 + 重试。每个已绑定且平台支持 repair 的 bot 行新增「补权限」按钮 → `start({ platform, mode: 'repair', appId })` 复用同一二维码区块。手动绑定表单提交前先调 `verify`，`valid: false` 就地显示 `reason` 对应文案且不保存。所有文案进 `locales.ts`（zh / en），`verify-client-ui-i18n` 通过。
- 组合：`cordis.patch.yml` 加 `{ id: yootun-im-feishu-setup, name: '@yootun/dsh-im-feishu-setup' }` 行；bundle `package.json` dependencies 加新包（打包闭包按 #12 口径核对，不改 `pack-local-packages.ts`）；`im-composition.test.ts` 增一例：假 `http` 服务按序应答 begin / 400 `authorization_pending` / success，断言凭据经 `yootunImBots.upsert` 落盘、注册表出现 `lark` 记录、`yootunImRules` 多出该 bot 的规则（飞书适配器真实挂载不可测，断言到注册表与规则即可）。

测试清单：`tests/protocol.test.ts`（请求表单字段 golden、URL 参数、`addons` 编码回解与字符集、HTTP 400 响应体解析、非 JSON / 缺字段、`assertLauncherUrl` 正反例）、`tests/state-machine.test.ts`（假时钟：全流程；pending 保持 polling；slow_down；domain_switched 后打到 lark 域；access_denied / expired_token；本地到期 → expired + abort；cancel；在途响应到达于 cancel 之后不推进状态、无新定时器；`onCredentials` 失败；start 取代前一次；dispose 清定时器；快照不含 secret）、`tests/verify.test.ts`、`tests/routes.test.ts`（GET 无 secret、未知平台 400、repair 的 appId 校验、体上限、同源）、`tests/smoke.test.ts`；`dsh-im-bots` 补 `yootunImBots` 服务用例（服务与路由同实现：服务 upsert 后注册表落盘、路由可见）；`dsh-client-ui-im` 组件测试（能力列表为空时不渲染区块；二维码只在 `qr_ready` / `polling` 出现；取消调用；repair 按钮只对支持 repair 的平台出现；手动绑定 verify 失败阻断）与 i18n 门禁。

文档：新包 `README.md` / `README.zh.md`（职责、Config、四条路由、状态机、「API → scope」对照与证据链接、「升级」节（SDK 版本观察点与核对步骤）、测试清单）；`dsh-im-bots` README 增 `yootunImBots` 服务；`dsh-client-ui-im` README 增扫码 / 修复 / verify 文案清单；bundle README 增行；实施单第 1 节「做」与第 3 节影响面按实际路径修订、第 2 节补四条路由与 `yootunImBots` 服务、5.2 增真机项（扫码创建后应用已发布版本且长连接订阅开启、机器人可对话；手动绑定校验；补权限；二维码过期 / 拒绝）、第 4 节 M4 行回填；设置页文案同步到 `locales.ts`。

完成定义：新包 `build` / `test` 通过（0 skip）；`pnpm --filter @yootun/dsh-im-bots build` / `test`、`pnpm --filter @yootun/dsh-client-ui-im build` / `test` 通过；`pnpm run verify-client-ui-i18n` 通过；`pnpm --filter @yootun/dsh-bundle-yootun test` 连跑 3 次稳定；仓库级门禁通过；交付报告第一节写明可行性结论（可直接引用本节）、每个 scope 的核实依据与未核实项。

## M5 兼容门禁与统一测试

目标：M0–M4 全部集成后统一测试；升级清单与切换手册落地。

范围：`yootun/docs/upstream-sync.md` 新增「IM 附录」（升级清单九步 + 官方企微适配器切换手册）；切换演练测试：用 chat id 方案不同的占位「官方适配器」替换 `im-wecom` 模块跑同一套组合测试，`remapChatKeys` 迁移 bindings 后业务插件零改动通过；实施单第 4 节状态回填、第 5 节验收清单（5.1 自动验收、5.2 真机验收步骤与预期、5.3 本地联调记录）全部填写；最终统一测试：六个包 `build` / `test`、`pnpm --filter @yootun/dsh-bundle-yootun test`、`pnpm run build:check`、M0 列出的仓库级门禁、对账命令。

M5 契约细则（实施以此为准，偏离写进交付报告）：

- `upstream-sync.md` 新增「附录 B：IM 附录」（放在附录 A 之后），三小节：
  - B.1 IM 专项升级清单（同步 SOP 第 5 步的 IM 增量，九步）：①版本与变更面（对比升级前后 `vendor/im/{core,adapter-lark}`、`packages/experimental/im{,-bundle,-session-commands}` 版本与官方 upgrade-guide 中含 `im` 的条目，列出改动的导出面 `ImApi` / `InboundMessage` / `ImOutputRenderer` / `StreamOptions` / `ImSessions` 域名与版本）；②能力探测（kit `probeIm` 五能力 im / sessions / outputs / stream / buttons 在组合测试里全 true；缺 `im` → 业务插件不加载并 error，缺 `outputs` → `yootun-card` 禁用并 warn、路由 output 回退 core 默认——对照设计规格第 11 节）；③身份约定（`lark:<appId>` 与 `oc_` / `ou_` 直用；官方是否新增企微适配器 → 进入 B.2）；④官方测试基线（`vendor/im/core`、`vendor/im/adapter-lark`、`packages/experimental/im*` 的 vitest，按最小覆盖选文件）；⑤yootun 测试（六个包 + `dsh-im-feishu-setup` 的 build / test；bundle 组合测试含切换演练连跑 3 次；`typecheck-tests` 全量）；⑥conformance（企微适配器 skip 清单与 goldens 数量须与验收记录一致：decode 15 / markdown 41 / card 41，markdown 仅 skip `native:title`、card 20 个截断语料案；官方 corpus 新增用例导致变化时逐案记录）；⑦持久化域（kit 镜像声明的 `im_sessions` 域 name / version 对比官方 `packages/experimental/im/src/sessions.ts`；不一致时 `remapChatKeys` 以 version-mismatch 失败，先更新镜像声明并补迁移用例）；⑧门面而非直调（业务插件对 `@deepseek-ai/dsh-im*` 的直接引用只允许在 kit 与 `catalog.ts`，`platform-neutral.test.ts` + grep 对账双确认）；⑨真机冒烟（实施单 5.2 的 S1–S3、S5–S7、S12–S13 升级后必跑）。另记两条本分支引入的行为变化：产品 patch 的 `im.sources` 由空改为预置 `yootun-all`（以「sources 为空即不接纳」为前提的运维 patch 升级后默认开始接纳启用 bot 的 @ 消息）；新增持久化面 `$DSH_HOME/yootun/im/{bots,state}.json` 与路由 / 服务面（实施单第 2 节）。
  - B.2 官方企微适配器切换手册三场景（A 同构 ID：patch 换行 + `catalog.ts` 企微项换官方导出 + B.1 ④–⑥ + 真机；B 异构 ID：在 A 之上维护模式执行 `remapChatKeys({ from: wecomKeyScheme, to: <官方 KeyScheme> })`——先停用 `im` 行与 `yootun-im-bots` 行、备份 `$DSH_HOME`、迁移、检查 `report.sources` / `rewritten`、恢复两行；旧消息引用回复退化为普通回复；官方 KeyScheme 需带 `parseBot` / `parseChat`，否则入口拒绝 `RemapError`；C 上游合入：删自研包，vendor 同步带入）。切换时注意 `yootun-im-bots` 动态挂载与静态行互斥（手册里「删动态挂载、启静态行」两侧都要动）；displaced 的结构化标记在新适配器上的对应（官方适配器若以别的方式表达被踢，需在 `catalog.ts` 增非分支成员或扩展 kit 的标记判定——记录为切换评估项）。
  - B.3 已知加固项与边界：`WecomWsClient.drain()` / `stop()` epoch 守卫（本阶段落地）；桌面双平台验证由 `.github/workflows/yootun-desktop-package.yml` 矩阵承担（推送后用户确认）。
- 切换演练测试 `yootun/packages/dsh-bundle-yootun/tests/switch-drill.test.ts`：占位「官方适配器」`DrillAdapter`（继承 core `Adapter`，`platform: 'drill'`，bot id `drill:<botId>`，chat id `chat:<id>` / `dm:<id>`——与 `wecomKeyScheme` 不同构；流式 `text: 'edit'` 策略；接收帧走 core `receive`，发话记录在内存），经同一 `bootComposition()` 以 `im-wecom` 模块映射的方式挂载；步骤：①以 `wecomKeyScheme` 写入若干 `im_sessions` bindings（用 kit 的存储域助手，或先用真实企微适配器跑一条消息生成）；②`remapChatKeys({ from: wecomKeyScheme, to: drillKeyScheme })` → 断言 `report.rewritten` 计数与 `sources` 清单；③第二次运行 `rewritten = 0`（幂等）；④用占位适配器推一条群 @ → 路由（规则 `sources: ['yootun-all']` 零改动）→ 会话键为占位方案 → `<im-chat>` 头 → 流式终态；断言业务插件（router / output-card / bots）源码零改动（本阶段这三包 `src/` 无 diff，或用例直接复用同一 `bootComposition`）。`drillKeyScheme` 与 `DrillAdapter` 放测试目录（`tests/support/`），不进产品包。
- 组合测试时序加固：M4 实施者报告 `im-composition.test.ts` 在本机高负载下出现过一次未复现的失败。先读 `.agents/skills/dsh-ci-test-reliability/SKILL.md`，审计该文件每条用例的时序假设（`waitFor` 截止时间 vs 脚本化模型时延、首帧发布延迟 800 ms、`stream.intervalMs`、注册表落盘等待），找出最可能的竞态并修根因（优先放大脚本化时延的余量或改为事件驱动等待，不放宽断言）；加固后连跑 10 次全过并把根因分析与命令输出写进交付报告。
- `drain()` / `stop()` 加固（`yootun/packages/dsh-im-adapter-wecom/src/ws.ts`）：`stop()` 递增 `epoch`；`drain()` 与 `admit()` 每次队列变更前校验 epoch，过期循环直接退出且不武装定时器；`drain()` 交 core `WsClientBase` 的 `track()`（`protected`，对照 `vendor/im/adapter-lark/src/ws.ts` 对 `receiveFrame` 的用法），使 `stop()` 等待在途 admission。用例：在途 admission 期间 `stop()` 后再 `start()` 推入新帧，断言新帧恰好处理一次、无重复、`stop()` 后无遗留定时器（放 `tests/ws-intake.test.ts` 或新文件 `tests/ws-stop-race.test.ts`）。适配器 README 同步。
- 最终统一测试（实施单 5.1，全部真实运行并把输出摘要写进 5.3 M5 行与交付报告）：六个包 + `dsh-im-feishu-setup` 的 `build` / `test`（kit、router、output-card、bots、client-ui-im、wecom、setup）；`pnpm --filter @yootun/dsh-bundle-yootun test` 连跑 3 次（含切换演练用例）；`pnpm run build:artifacts` 后 `pnpm run build:check`；M0 列出的仓库级门禁全跑（`lint` / `constraints` / `typecheck`、`verify-cordis-config` / `verify-translation-pairing` / `verify-export-jsdoc` / `verify-no-unknown-casts` / `verify-cordis-root` / `verify-client-packages` / `verify-repository-references` / `verify-client-ui-i18n`、`node yootun/scripts/typecheck-tests.mjs` 全量）；对账命令；`find` 调试脚本残留；桌面 `vitest run apps/desktop/tests/{prepare-package-set,project-manager}.spec.ts`。
- 范围裁决（验收人）：设计 7.4 的「测试连接」按钮与「准入来源只读列表」**不进 M5**（绑定即真实连接、状态灯即连接状态；避免收尾阶段加功能），在实施单第 1 节「不做」补一条并注明后续工作项；`im:message.group_msg` 不申请的代价已记 README，无动作。
- 文档：`upstream-sync.md` 附录 B；`@yootun/dsh-bundle-yootun` README 完整行清单（官方 im-bundle 行 + yootun 七行）与配置样例；全部包 README 复核为当前状态（M3 修复轮后的 `dsh-im-bots`、M4 的新包）；实施单第 1 节「不做」补裁决、第 3 节影响面最终核对（实际文件路径）、第 4 节 M5 行回填、5.1 勾选除 `yootun-desktop-package.yml` 双平台项（推送由用户确认后执行，保持未勾选并注明）、5.2 真机清单整理为用户可执行步骤（每项：前置条件、操作、预期）、5.3 M5 行填统一测试输出摘要；索引状态行 → 「M0–M5 开发与自动验收完成，待真机验收」。

M2 遗留加固（随 M5 落地并配用例）：`WecomWsClient.drain()` 与 `stop()` 的生命周期竞态。`stop()` 清空队列并复位 `draining` 时不等待在途 `admit()`；恢复后按位置 `shift()` 可能挤掉同一实例新连接推入的帧，失败分支还会在 `stop()` 之后重新武装重试定时器。当前生命周期里该路径几乎不可达（`bot.start()` 有 `isActive` 守卫、普通重连不经 `stop()`），但 M3 设置页引入显式重连后窗口变宽。修法：`stop()` 递增 epoch，drain 循环与 `admit()` 的每次队列变更前校验 epoch，过期循环直接退出且不武装定时器；`drain()` 交 `track()`，让 core 的 `stop()` 等待在途 admission（对照官方 `adapter-lark` 对 `receiveFrame` 的 `track()`）。用例：在途 admission 期间 `stop()` 后再 `start()` 推入新帧，断言新帧恰好被处理一次、无重复、`stop()` 后无遗留定时器。

文档：`upstream-sync.md` IM 附录；`@yootun/dsh-bundle-yootun` README 完整行清单与配置样例；全部包 README 复核为当前状态。

完成定义：全部命令通过（含切换演练用例、组合测试加固后连跑 10 次、`build:check`）；实施单 5.1 除双平台项外全部勾选；5.2 真机清单交用户执行；交付报告附统一测试输出摘要与 flake 根因分析；提交前缀 `feat(yootun): IM M5 <摘要>` / `test(yootun)` / `docs(yootun)`，一到三个提交。

平台矩阵：运行时代码平台无关（纯 TypeScript，WebSocket 经 `ctx.http.ws`，加解密用 `node:crypto`，状态文件经 `dsh-workbench-host-kit` 原子写），不分 Windows / macOS 两套实现。本机是 Linux，两个桌面平台的验证由 `.github/workflows/yootun-desktop-package.yml` 的 `windows-latest` / `macos-latest` 矩阵承担（构建 `@yootun/*`、自检、测试类型门禁、打包 `--check`）；M5 统一测试把"分支推送后该工作流两个平台均通过"列入 5.1，推送由用户确认后执行。`pnpm run check:windows-wine` 只在排查已知 Windows 失败时使用。
