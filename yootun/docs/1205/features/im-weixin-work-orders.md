# 微信 ClawBot 通用接入 阶段工单

状态：执行完毕（M0–M4 验收通过，已合入 `main` 并发版 `0.2.3-alpha.3.4`，真机验收通过）｜ 设计依据：[im-weixin-design.md](im-weixin-design.md) ｜ 实施单：[im-weixin.md](im-weixin.md)

每个工单交给一个 Claude Code 智能体（模型 Opus，推理强度 high）在 `feat/yootun-im-weixin` 分支上执行；工单结束由验收人复跑「完成定义」并逐文件审查代码（用户 2026-12-06 定案：审查由验收人本人完成，不另安排 review 子代理），审查意见回到同一智能体修复，通过后才派发下一工单。所有工单共同遵守第 0 节。M0–M4 全部集成后统一真机验收，不分阶段上线。

## 0. 共同约束

- 工作目录 `/home/ubuntu/projects/yootun-agent`，分支 `feat/yootun-im-weixin`，起点为 `main` 最新提交；只在该分支提交，**推送须经用户确认**；不改官方目录；不启动子智能体。
- 开工前通读设计规格全文与根目录 `AGENTS.md`、[yootun/AGENTS.md](../../../AGENTS.md)、[upstream-sync.md](../../upstream-sync.md)、[inline-changes.md](../../inline-changes.md)、[plugin-ui-ux-standard.md](../../plugin-ui-ux-standard.md)、[test-type-safety-standard.md](../../test-type-safety-standard.md)；需要核对宿主行为时读 `packages/experimental/im/src/*.ts`，需要核对适配器范式时读 `yootun/packages/dsh-im-adapter-wecom/src/*.ts`，需要核对微信协议时读 `/home/ubuntu/personal/projects/dsh-im/src/channels/weixin/*.mjs`（只读，不修改、不另下载）。
- 仓库已执行 `pnpm run build:artifacts`；新增或修改被其他包引用的源码后，用 `pnpm run build:artifacts` 增量重建后再跑测试。
- 新包的 `package.json` / `tsconfig.json` / `tsdown.config.ts`：适配器包对照 `yootun/packages/dsh-im-adapter-wecom/` 同名文件，插件包对照 `yootun/plugins/dsh-im-feishu-setup/` 同名文件；`@yootun` 包版本 `0.2.2-rc.5`；`build` = `tsc -p tsconfig.json && tsdown`，`test` = `node --test tests/*.test.ts`。
- 完成定义里的命令必须真实运行并通过；无法通过的项在交付报告里写明原因与已尝试的办法，不得改测试、放宽断言或跳过用例来凑绿。
- 交付报告里的每个哈希、数字与结论必须来自真实命令的输出；验证尚未跑完不得写成已完成，无法提供日志的验证不写。不得创建会唤醒线程的后台监控、定时任务或轮询——长时间验证用前台命令完成（M1 验收时出现过交付报告引用不存在的提交哈希、声称完成了无法提供日志的加压验证，验收人独立重做后才采信）。
- 新增对其它 workspace 包（含官方包）的 `import` 时，同步在本包 `tsconfig.json` 的 `references` 声明被引用包。根 `tsconfig.base.json` 用 `paths` 把官方包映射到其 `src/` 且未设 `noEmitOnError`：`references` 缺失时 `tsc -p` 会把被引用包的源文件拉进程序，并把发射产物写进该包的 `src/`（M1 实测 `packages/util/home-paths/src/` 下出现过 4 个未跟踪文件）。每个工单提交前运行 `git status --short -- packages vendor apps docs scripts`，输出必须为空。
- 测试里的时序断言等待确定性信号，不用固定 `sleep` 猜时长；测试创建的临时目录在失败路径上同样清理。
- 调试脚本不进入仓库：排障期间的临时脚本只在本地使用，提交前删除；有复现价值的场景落成正式用例。「提交后 `git status` 干净」是每个工单完成定义的一部分。
- 提交节奏：每个工单结束都有对应提交，前缀 `feat(yootun): 微信接入 M<n> <摘要>`（测试与文档可用 `test(yootun): 微信接入 M<n> …` / `docs(yootun): 微信接入 M<n> …`）；验收不通过时修复轮次用 `fix(yootun): 微信接入 M<n> <摘要>`；验收通过后由验收人提交验收记录，前缀 `docs(yootun): 微信接入 M<n> 验收记录`。提交信息用中文，遵循 Conventional Commits。文档（实施单、设计规格、工单）已于 2026-12-05 复审通过后提交并推送到 `main`；代码只提交到特性分支、不推送（推送须用户确认，2026-12-05 用户定案）。
- 文档随阶段提交：本阶段新增或改动包的 `README.md` 与配对的 `README.zh.md`（职责、配置、运行与测试命令）；改动导出的 JSDoc；实施单第 3 节影响面与第 4 节该阶段状态、当日索引状态行；`upstream-sync.md` 的 IM 附录（M4）；本次改动使其过时的其他文档一并修正。不写裸 commit hash。
- 交付报告固定四段：改动清单（文件路径）、已运行命令与结果、与设计规格的偏差及原因（含第 12 节待核实事项在实施中的新发现）、遗留问题。
- 设计规格第 12 节的待核实事项：实施中能真机核实的当场核实并把结论写进交付报告；核实不了的按「核实前的实现」开发，不得凭猜测改变契约。
- 测试里伪造的外部依赖失败形态（宿主 `http` 的超时与中止错误、平台应答）必须对照真实实现，或经真实宿主服务验证；关键失败路径至少有一条经真实宿主服务的用例（bundle 组合测试的 `im-http` 行是真实的 `cordis-plugin-http`）。M3 的长轮询超时误判就是测试替身与宿主的错误形态不一致而未被发现（宿主超时的 `name` 是 `Error`、`code` 是 `TIMEOUT`，不是 `TimeoutError`）。
- 「修复前必败」对照按「改源码 → `pnpm --filter <包> build` → 跑用例 → 还原并重建」执行：组合测试经 Loader 加载已构建的 `lib/`，只改源码不重建时对照无效。

## M0 脚手架与门禁基线

目标：三个新包骨架可构建、可测试、可被 Loader 组合；既有包的契约增量（类型与 schema）先落地并有回归用例；假微信平台可用。

范围：

- 创建设计规格第 2 节三个新包的 `package.json`、`tsconfig.json`、`tsdown.config.ts`、`src/index.ts`（含 `name`、`inject`、`Config` schema 与最小 `apply`）、`tests/smoke.test.ts`；`@yootun/dsh-bundle-yootun/package.json` 的 `dependencies` 加入三个包，`cordis.patch.yml` 增加两行（设计规格第 8 节）。
- `@yootun/dsh-im-kit`：`weixinKeyScheme` + 用例；`ImPlatformCatalogEntry` 增加 `setup?`、`manual`；`ImBotStatus` 增加 `endpoint?`。
- `@yootun/dsh-im-router`：`RouterRule.approval`（`inherit | ask | never`）与静态规则 schema；`agent/created` 按规则钉策略 + 用例（`inherit` 取全局、显式 `never`、显式 `ask`、找不到规则取全局、非托管会话零动作、创建与恢复都钉）。
- `@yootun/dsh-im-bots`：目录条目 `rule` / `setup` / `manual` 三个成员（三个平台都填）与 `catalogPlatforms()` 投影；`BotRecord` 的 `endpoint` / `ownerId`（解析校验 + 旧文件兼容用例）；`UpsertRequest` 的 `endpoint` / `ownerId` 与「更新时缺省保留」语义；`ImBotsRegistry.workspaceDir()` / `list()`；`ruleOf` 改读目录条目；用例断言飞书、企微派生规则与改动前逐字段一致（回归）。
- 平台中立红线：`yootun/packages/dsh-im-adapter-wecom/tests/platform-neutral.test.ts` 的扫描正则加 `weixin`、扫描目录加 `plugins/dsh-im-output-text`；微信适配器包内不重复放该用例（企微适配器是 bundle 的必改依赖，用例总会运行，两份清单只会漂移）。
- `@yootun/cordis-plugin-im-adapter-weixin`：`tests/support/fake-weixin-platform.ts`、`tests/support/weixin-crypto.ts` 与一条冒烟用例（握手成功、首批同步后 bot 在线、`push` 一条文本消息被 `receive`、`stop()` 后发出停止通知）；其余测试文件先建骨架并 `{ skip: 'M1' }` / `{ skip: 'M2' }` 标注所属工单。
- 文档：三个新包各一份 `README.md` + `README.zh.md`（骨架阶段写职责与所属工单，后续工单补齐配置与测试命令）；实施单第 3 节影响面补齐实际文件路径；[当日索引](../00-overview.md)状态行同步。

完成定义：

- 三个新包 `pnpm --filter <pkg> build` 与 `test` 通过；`pnpm --filter @yootun/dsh-bundle-yootun test` 通过（现有测试没有 patch 行与 `dependencies` 一致性的自动断言：新增行的包名与 `package.json` 的 `dependencies` 逐项对照，结果写进交付报告）。
- 改动的五个既有包（kit、router、bots、bundle、adapter-wecom）`build` 与 `test` 通过；既有用例除平台中立扫描清单的扩展外不改断言。
- `pnpm run build:artifacts` 后 `pnpm run typecheck`；`node yootun/scripts/typecheck-tests.mjs` 全量零错误；对改动包运行 `--package <包目录名>` 零新增（`dsh-im-bots` 3 条、`dsh-bundle-yootun` 4 条 TS6307 是 `main` 既有的跨包 `tests/support` 导入问题，随 M4 核对）。
- 对账命令输出为空；`git status` 干净；交付报告四段齐全。

## M1 适配器最小闭环：文本收发与会话

目标：一个微信 bot 在假平台上完成「启动握手 → 长轮询 → 文本消息进宿主 → 文本回复发回 → 停止」的完整链路；状态投影正确。

范围：

- `config.ts` 全部字段与加载期校验（设计规格 5.2）；`api.ts` 的接入点校验、请求头、超时、传输错误归类、业务错误识别，以及 `notifystart` / `notifystop` / `getupdates` / `sendText` 四个端点（5.7）。
- `poll.ts`：握手重试、`-14` → fatal、后台循环、失败退避与 `RECONNECT`、`online` 恢复、`stop()` 与 epoch 防竞态（5.4）。
- `state.ts`：运行态文件读写、`tokenDigest` 变化清游标、`seen` 与 `contextTokens` 上限与单调保护、原子写（5.5）。
- `decode.ts`：文本与语音转写项、引用、未知类型占位、空消息占位、`message_type === 2` 跳过、缺 id 丢弃、`referrer` 构造、时间戳回退（5.6；媒体项留给 M2，遇到图片 / 文件项先输出 `[不支持的消息类型]` 占位）。
- `send.ts`：文本 payload、`contextToken` 取值、`SendGate` 串行与令牌桶、`network-error` 重试、发送前后输入状态挂点（typing 本体在 M2，本工单挂点为空实现）（5.7）。
- `modes/text.ts`：5.10 的元素规则与 `assemble` 分段（图片 / 文件部件留给 M2）。
- `errors.ts` 全表（5.11）。
- `bot.ts` 成员表（5.3；`upload` 与内部路由留给 M2，`upload` 先抛 `PlatformError('invalid', …)`）。
- 测试：`config` / `decode` / `text-mode` / `errors` / `send` / `poll-lifecycle` / `poll-intake` / `state` 八个文件全部落地（5.12）。
- M0 转入：`stop()` 对首批 intake 的覆盖（首批同步带回的消息在 `start()` 返回前 intake，`stop()` 须能等待或中止它）；`baseUrl` 与注册表 `endpoint` 的尾斜杠归一；`Config` 加载期拒绝空 `botId` / `token`；新增 import 时同步声明包清单依赖；`bot.ts` 的 JSDoc 与包内注释语言统一。
- 适配器 README 补齐：职责、Config、协议依据、状态与错误、运行与测试命令。
- 真机可核实项优先核实并把结论写进交付报告（回填设计规格第 12 节）：T2（非绑定用户能否私聊）、T8（发送额度）、T13（业务错误码）、T15（`context_token` 是否必须）、T17（游标不推进是否重放）。

完成定义：

- 适配器包 `build` 与 `test` 通过；冒烟用例改为断言完整闭环。
- 用例覆盖 5.12 表中这八个文件每一行的用例要求；`poll-stop` 竞态用例连跑 10 次全过。
- 一条真实组合契约测试（对照 `dsh-bundle-yootun` 的 `im-composition.test.ts` 写法）：注册表写入一条微信记录 → 动态挂载适配器 → 假平台推一条文本 → 路由进托管会话（用脚本化模型）→ 回复经宿主输出登记处与微信文本模式发回假平台。输出渲染器用测试内的最小脚本化渲染器（只在轮次终态发送文本，不进产品代码）；`@yootun/dsh-im-output-text` 本体属工单 M3，M3 再用真实渲染器补端到端用例。组合测试对微信假平台的跨包 `tests/support` 导入沿既有写法，单包门禁因此新增的 TS6307 条数在交付报告里如实列出，全量门禁须零错误。
- `pnpm run build:artifacts` 后依赖方测试通过；`typecheck-tests` 全量零错误、单包零新增（`dsh-bundle-yootun` 因组合测试跨包导入微信假平台多 1 条，属已知）；时序敏感测试文件在 CPU 与磁盘竞争负载下连跑全过；官方目录无未跟踪文件；对账为空；`git status` 干净。

## M2 媒体与输入状态

目标：图片、文件、视频在两个方向上都通；轮次进行中有输入状态、结束停止。

范围：

- `prepare.ts`：出站三步上传（取地址校验、分片加密、空闲超时、有限重试、下载参数）、`upload()` 类型映射与大小校验、入站下载解密与 `satori:` 内部路由、TTL（5.9、4.5）。
- `decode.ts` 补齐图片 / 文件 / 视频项与媒体登记、密钥三种编码解析、地址校验失败占位（5.6）。
- `modes/text.ts` 补齐 `img` / `file` / `video` / `audio` 部件（独立 draft）。
- `send.ts` 补齐图片与文件 payload、最终一步不重试与结果不确定报告（5.7、4.4）。
- `typing.ts` 全部（5.8）；`bot.ts` 的 `startTyping` / `stopTyping` / `typingActive`；`send.ts` 的暂停与恢复接入真实实现。
- 测试：`prepare` / `typing` 两个新文件 + `decode` / `text-mode` / `send` 的补齐用例；`conformance.test.ts`（`runConformance` + `renderCorpus`，skip 清单逐条注明原因）。
- 假平台补齐：取上传地址、CDN 上传与下载、取票据、发输入状态；`failNext` 覆盖 HTTP 413 / 429 / 5xx 与业务码。
- 适配器 README 补齐媒体与输入状态两节。

完成定义：

- 适配器包 `build` 与 `test` 通过；`conformance.test.ts` 全绿且 skip 清单逐条有理由。
- 媒体用例断言线形：取上传地址请求体字段齐全、分片密文长度与 `content-length` 等于 AES 填充后大小、消息体里的 `media` 字段与上传响应一致；入站解密对三种密钥编码各一例。
- 输入状态用例用假时钟断言刷新节奏、失败退避、`disconnect` 清理、毫秒内启停顺序。
- `typecheck-tests` 全量零错误；时序敏感测试文件在 CPU 与磁盘竞争负载下连跑全过；官方目录无未跟踪文件；对账为空；`git status` 干净。

## M3 扫码接入与设置页

目标：设置页微信 tab 下「填客户名称 → 生成二维码 → 扫码 → （配对码）→ 接入成功 → 列表出现并在线」全程可用；飞书、企微的设置页行为不变。

范围：

- `@yootun/dsh-im-weixin-setup`：`protocol.ts`（申请二维码、轮询状态两个端点，接入点与二维码地址校验）、`state-machine.ts`（7.5.1 全部状态与守卫）、`routes.ts`（四条路由，7.5.3）、`index.ts`（落盘回调 7.5.2、路由随 `webServer` 注册、卸载旗标）。
- `@yootun/dsh-im-output-text`：渲染器（7.2）与用例。
- `@yootun/dsh-im-reactions`：`typing` 配置、输入状态能力探测、启停调用与用例（7.6）；README 职责表述更新。
- `@yootun/dsh-client-ui-im`：平台显示资产与文案（7.4 词条表）；`routes.ts` 的平台视图字段、按 `setup.route` 的读取器与动作、`submitImSetupCode`，以及 **wire 词表**（状态与错误码的封闭词表、`ImSetupView['attempt']` 的新字段、`SetupStartInput` 的可选 `label`，设计规格 7.4）；`status.ts` 的状态与文案映射；`section.tsx` 的接入表单、扫码面板、配对码输入、`manual` 为假时不渲染手动入口；`index.ts` 注入动作。
- 测试：setup 插件 `state-machine.test.ts`（每条迁移一例、`settled` 守卫、到期、取消、取代前一次、传输失败退避与上限、`scaned_but_redirect` 换接入点、`binded_redirect`、凭据不完整不落盘）、`routes.test.ts`（信任判定、方法、体上限、字段校验、409、503、响应不含凭据）、`persist.test.ts`（目录创建、目录名 sanitize、upsert 入参、失败不落盘）；output-text 用例（done / error / cancelled / 空文本不发送 / showTools）；reactions 用例（有输入状态能力、无能力零动作、失败不阻塞轮次）；client-ui-im 用例（客户名称校验与禁用、平台路由选择、状态文案映射、fatal 文案按平台、i18n 键集 zh / en 一致）。
- 组合契约测试：设置页动作 → setup 路由 → 状态机（假平台）→ `yootunImBots.upsert` → 注册表挂载适配器 → 状态路由出现该 bot 且为在线。
- 真机可核实项优先核实并把结论写进交付报告：T1（配对码形态）、T6（二维码有效期、扫码地址形态、`confirmed` 是否带 `baseurl`）、T11（凭据失效后重新扫码能否恢复）、T12（已绑定账号重复扫码的行为）。
- 文档：两个新插件包 README；`dsh-im-reactions`、`dsh-client-ui-im` README 更新；实施单第 3、4 节。

完成定义：

- M3 涉及的包（`dsh-im-weixin-setup`、`dsh-im-output-text`、`dsh-im-reactions`、`dsh-client-ui-im`）与回归包（`dsh-im-feishu-setup`、`dsh-im-bots`）`build` 与 `test` 通过；`verify-client-ui-i18n` 通过；`typecheck-tests` 零错误。
- 飞书、企微回归：`dsh-client-ui-im` 既有用例不改断言全过；`dsh-im-feishu-setup` 测试全过且源码零改动；`dsh-im-bots` 的派生规则回归用例全过。
- UI 目检（浅色 / 深色 × 640 / 880 / 1120 三档宽度）截图附交付报告，与设计规格第 9 节的 demo 对照；键盘路径（tab 漫游、表单、配对码）与 `prefers-reduced-motion` 目检通过。
- 对账为空；`git status` 干净。

## M4 加固、统一测试与文档收尾

目标：多 bot 规模下的资源与稳定性有实测数据；仓库级门禁全过；文档为当前状态；待核实事项逐项有结论或明确遗留。

范围：

- 50 实例压测（假平台）：同时挂载 50 个微信 bot，每个推送 20 条消息，记录内存增量、句柄数、长轮询并发数、总耗时；断言无消息丢失、无跨 bot 串扰、`SendGate` 实例数与 gate 回收符合预期。结果写进交付报告与适配器 README「规模」一节。
- 长稳：单 bot 连续运行 30 分钟（假平台注入周期性网络错误、超时、业务拒绝），断言恢复在线、游标单调推进、无未处理拒绝、无定时器泄漏（`stop()` 后 `activeHandles` 回落）。
- 重启恢复：模拟进程重启（销毁并重建适配器实例，保留运行态文件），断言以持久化游标继续、不重复 `receive`。
- `upstream-sync.md` IM 附录增加微信一节：协议常量核对点、跟随来源、官方适配器出现时的切换要点（设计规格第 13 节）；附录 B 的适用范围声明同步改为「飞书 + 企业微信 + 微信」；对照官方仓库 `Tencent/openclaw-weixin` 的协议文档核对一次设计规格第 4 节的表并记录差异。
- 实施单：第 1 节「不做」按实施中的裁决补齐；第 3 节影响面最终核对；第 4 节回填；第 5.1 节除需推送才能运行的双平台项外全部勾选；第 5.2 节整理为用户可执行的步骤；第 5.3 节 M4 行填统一测试输出摘要；[当日索引](../00-overview.md)状态行更新为「M0–M4 开发与自动验收完成，待真机验收」。
- 全部相关包 README 复核为当前状态。

完成定义：

- 统一测试（全部真实运行，输出摘要写进实施单 5.3 与交付报告）：`@yootun/cordis-plugin-im-adapter-weixin`、`@yootun/dsh-im-weixin-setup`、`@yootun/dsh-im-output-text`、`@yootun/dsh-im-kit`、`@yootun/dsh-im-router`、`@yootun/dsh-im-bots`、`@yootun/dsh-client-ui-im`、`@yootun/dsh-im-reactions`、`@yootun/dsh-im-approval`、`@yootun/dsh-im-feishu-setup`、`@yootun/dsh-bundle-yootun` 的 `build` 与 `test`；`pnpm --filter @yootun/dsh-bundle-yootun test` 连跑 3 次。
- `pnpm run build:artifacts` 后 `pnpm run build:check`；仓库级门禁：`pnpm run lint`、`pnpm run typecheck`、`pnpm run verify-cordis-config`、`pnpm run test:docs`、`node yootun/scripts/typecheck-tests.mjs` 全量、`git diff --check`。
- 对账命令输出为空；`find` 无调试脚本残留；`git status` 干净。
- 实施单 5.2 真机清单交用户执行；交付报告附统一测试输出摘要、压测与长稳数据、待核实事项结论表。
- Web 截图验证（验收人执行）：真实 Web 实例的设置页「消息渠道」微信 tab，浅色 / 深色 × 640 / 880 / 1120 三档宽度，覆盖空态、填客户名称、扫码面板、连接失败卡片；PNG 存入 `docs/1205/features/assets/im-weixin/`（`web-<主题>-<宽度>-<场景>.png`），与设计规格第 9 节 demo 对照；「在线」态卡片需真实扫码，截图随真机验收补齐。

平台矩阵：运行时代码平台无关（纯 TypeScript，HTTP 经 `ctx.http`，加解密用 `node:crypto`，运行态文件原子写），不分 Windows / macOS 两套实现。桌面打包的双平台验证由 `.github/workflows/yootun-desktop-package.yml` 承担，推送由用户确认后执行。
