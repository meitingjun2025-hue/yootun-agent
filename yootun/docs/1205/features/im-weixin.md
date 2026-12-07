# 微信 ClawBot 通用接入 实施单

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过｜ 创建：2026-12-05 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) 第四节

来源：2026-12-04 至 2026-12-05 用户决定把微信 ClawBot 接入 yootun-agent：先按飞书、企业微信的通用方式接入（本期），图片 / 视频 MCP 契约到位后再做「视频创作身份」（逐 bot 工具白名单、预设、文字确认等，另立实施单）。接入前由业务人员填写「客户名称」作为机器人显示名（用户 2026-12-05 决定）。设计规格见 [im-weixin-design.md](im-weixin-design.md)，阶段工单见 [im-weixin-work-orders.md](im-weixin-work-orders.md)，UI demo 见设计规格第 9 节。实施由 Claude Code 智能体（模型 Opus，推理强度 high）按工单执行，每阶段由验收人复跑完成定义并逐文件审查代码（审查由验收人本人完成，不另安排 review 子代理——用户 2026-12-06 定案），审查意见回到同一智能体修复；通过后更新文档并提交到特性分支（不推送），再进入下一阶段（用户 2026-12-05 定案）。

## 1. 范围

做：

- 新写微信适配器 `@yootun/cordis-plugin-im-adapter-weixin`：iLink HTTPS 长轮询、入站解码、出站文本 / 图片 / 文件、媒体加解密与三步上传、输入状态（typing）、纯文本模式、运行态文件（游标 / 去重 / 上下文凭证）。
- 新写扫码接入插件 `@yootun/dsh-im-weixin-setup`：状态机、四条同源路由（`/api/desktop/yootun/im/weixin/setup*`）、落盘回调（客户名称、独立工作目录、接入点、绑定人）。
- 新写文本输出渲染器 `@yootun/dsh-im-output-text`（id `yootun-text`）。
- 既有包增量：`dsh-im-kit`（微信键方案、目录投影类型）；`dsh-im-router`（规则级审批策略）；`dsh-im-bots`（目录条目的规则 / 扫码 / 手动绑定声明、记录两个可选字段 `endpoint` / `ownerId`、upsert 缺省保留语义、服务增加 `workspaceDir()` 与 `list()`）；`dsh-client-ui-im`（微信平台入口、客户名称表单、扫码面板按平台取词、配对码输入、按平台的失败文案）；`dsh-im-reactions`（输入状态能力探测）；`dsh-bundle-yootun`（patch 两行与依赖三项）。
- 设置页：微信 bot 卡片显示客户名称；接入前必填客户名称。

不做：

- 视频创作预设、逐 bot 工具白名单、文字确认、失败中文映射、余额查询（下一阶段，衔接点见设计规格第 15 节）。
- 微信群聊；「手动接入」表单；设置页启停开关与机器人改名；被另一部署接管的检测；语音发送与出站原生视频消息（视频以文件发送，不采用官方上传管线的原生视频 `media_type: 2`）；服务端 headless 常驻部署。
- 不采用 `@xmanrui/dsh-im` 作运行时依赖；不改 `vendor/**` 与任何官方目录；本期没有需要登记 [inline-changes.md](../../inline-changes.md) 的改动。
- 实施中的裁决（M4 对照 [upstream-sync.md](../../upstream-sync.md) 附录 B.4 的官方协议文档差异表）：官方实名授权路径（`bot_spam_ticket`）与强制配对码开关（`bot_spam_business_data`）不采用；二维码不做客户端自动刷新（过期由设置页重新开始）；`-14` 按 fatal 停止、不做官方客户端的账号会话暂停 1 小时；上传后缺 `x-encrypted-param` 不重试（结果不确定的保守口径）；入站媒体密钥缺失不做明文回退、统一占位。

## 2. 契约增量

MCP 工具、tools.dofe.ai 契约：无变化。本单新增与改动的是 yootun 自有面：

| 面 | 名称 | 内容 |
|---|---|---|
| Host 路由 | `GET /api/desktop/yootun/im/weixin/setup`、`POST …/weixin/setup/start`、`POST …/weixin/setup/input`、`POST …/weixin/setup/cancel` | 同源；能力表与状态机快照、开始接入（请求体带 `label`）、提交配对码、取消；响应永不携带凭据。请求 / 响应字段以设计规格 7.5.3 为准 |
| Host 路由 | `GET /api/desktop/yootun/im/status`（既有，增量） | `platforms[]` 增加 `setup?`、`manual`；`bots[]` 增加 `endpoint?`。字段以 `@yootun/dsh-im-kit` 的 `status.ts` 与 `@yootun/dsh-im-bots` README 为准 |
| Host 路由 | `POST /api/desktop/yootun/im/bots`（既有，增量） | upsert 请求体增加可选 `endpoint`、`ownerId`；更新时缺省保留既有值 |
| 服务 | `yootunImBots`（既有，增量） | 增加 `workspaceDir(): string` 与 `list(): readonly { platform, secretRef }[]` |
| 配置 | `@yootun/cordis-plugin-im-adapter-weixin` Config | 设计规格 5.2 |
| 配置 | `@yootun/dsh-im-weixin-setup` Config | 设计规格 7.5（`qrTtlMs` / `requestTimeoutMs` / `pollTimeoutMs` / `maxPollFailures` / `pollRetryDelaysMs`） |
| 配置 | `@yootun/dsh-im-output-text` Config | 设计规格 7.2（`locale` / `showTools`） |
| 配置 | `@yootun/dsh-im-router` Config（既有，增量） | 静态规则 `approval` 字段（`inherit` 默认 / `ask` / `never`） |
| 配置 | `@yootun/dsh-im-reactions` Config（既有，增量） | `typing`（默认 `true`） |
| 持久化 | `$DSH_HOME/yootun/im/bots.json`（既有，增量） | 记录增加可选 `endpoint`、`ownerId`；`schemaVersion` 保持 1 |
| 持久化 | `$DSH_HOME/yootun/im/weixin/<digest>.json`（新增） | 每 bot 一个运行态文件：游标、去重列表、上下文凭证、凭据摘要；设计规格 5.5 |
| 组合 | `@yootun/dsh-bundle-yootun` 的 `cordis.patch.yml` | 增 `yootun-im-output-text`、`yootun-im-weixin-setup` 两行；`dependencies` 增三个包 |

外部可感知的破坏性变化：无。既有路由与配置只增加可选字段，缺省行为与现状一致（回归用例见工单 M0、M3）。

## 3. 影响面

三仓速查表的相关行（[cross-repo-sync.md](../../cross-repo-sync.md#三速查表改-x-要动哪几个仓)「纯 UI / 本地设备能力」与「不新增工具」口径）：

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/…`、`docs/1116/yootun-mcp.md` | 不改 | 否 | 本单不新增、不修改任何 MCP 工具 |
| docker-helm.dofe.ai | `runtime/mcp-gateway/route-registry.yml`、`nginx/`、`docker-compose.yml` | 不改 | 否 | 无新路由、队列、env、URL 前缀；微信连接由桌面端进程直接发起 |
| yootun-agent | `yootun/packages/dsh-im-adapter-weixin/`（新增包） | 新增 | 是 | 微信适配器。M0 已落地：`package.json` / `tsconfig.json` / `tsdown.config.ts`、`src/{index,config,errors,api,decode,poll,bot,modes/text,modes/index}.ts`、`tests/smoke.test.ts`、`tests/{config,decode,text-mode,errors,send,poll-lifecycle,poll-intake,state}.test.ts`、`tests/{prepare,typing,conformance}.test.ts`（skip M2）、`tests/support/{fake-weixin-platform,weixin-crypto}.ts`、README 三件套。M1 已落地：`src/state.ts`、`src/send.ts`、八个 M1 测试文件全部去 skip 落地、`tests/fixtures/messages/*.json`、`tests/goldens/decode/*.json`、`tests/goldens/text/*.json`、`package.json` 增 `@deepseek-ai/dsh-home-paths` / `@yootun/dsh-workbench-host-kit` 依赖、README 三件套补齐。M2 已落地：`src/prepare.ts`、`src/typing.ts`、三个 M2 骨架测试文件（prepare / typing / conformance）去 skip 落地、decode / text-mode / send 的媒体补齐用例、假平台的取上传地址 / CDN 上传下载 / 取票据 / 发输入状态分发、README 三件套补「媒体」与「输入状态」两节。M4 已落地：`tests/{scale,soak}.test.ts`（默认 50 实例压测与长稳，环境变量放大）、假平台按鉴权 token 分桶与 `stageBatch` / `longPollsInFlight` 观测、重启恢复用例补重放批不重复 receive、README 三件套补「规模」一节与 `uploadRetries` 描述 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-setup/`（新增包） | 新增 | 是 | 扫码接入。M0 已落地：三件套、`src/index.ts`（name / inject / Config schema / 最小 apply）、`tests/smoke.test.ts`、README 三件套。M3 已落地：`src/{protocol,protocol-constants,locales,state-machine,routes,index}.ts`、`tests/{protocol,state-machine,routes,persist}.test.ts`、README 三件套补齐（路由 / Config / 状态与错误码） |
| yootun-agent | `yootun/plugins/dsh-im-output-text/`（新增包） | 新增 | 是 | 文本渲染器。M0 已落地：三件套、`src/index.ts`（name / inject / Config schema / 最小 apply）、`tests/smoke.test.ts`、README 三件套。M3 已落地：`src/index.ts` 渲染器本体（终态发送 / 工具清单 / 双语文案）、`tests/renderer.test.ts`、README 三件套补齐 |
| yootun-agent | `yootun/packages/dsh-im-kit/src/{keys,status,index}.ts`、`tests/{keys,smoke}.test.ts` | 改 | 是 | 键方案（`weixinKeyScheme`）与目录投影类型（`ImPlatformSetup` / `setup?` / `manual` / `endpoint?`），M0 已落地 |
| yootun-agent | `yootun/plugins/dsh-im-router/src/index.ts`、`tests/router.test.ts` | 改 | 是 | 规则级审批策略（`RouterRule.approval` 与 schema 默认 `inherit`、`agent/created` 按规则钉定），M0 已落地 |
| yootun-agent | `yootun/plugins/dsh-im-bots/{package.json,tsconfig.json}`、`src/{catalog,registry,routes,index}.ts`、`tests/{bots,registry}.test.ts` | 改 | 是 | 目录条目 `rule` / `setup` / `manual` 与投影、微信条目、记录 `endpoint` / `ownerId`、upsert 校验与缺省保留、`workspaceDir()` / `list()`、状态行 `endpoint`、规则投影改读目录，M0 已落地 |
| yootun-agent | `yootun/plugins/dsh-client-ui-im/src/client/{platform-art,locales,routes,status,section,index}.tsx` / `.ts`、`tests/client/weixin-setup.test.tsx` | 改 | 是 | 微信入口、客户名称表单、配对码输入、wire 词表（`awaiting_input` 与六个新错误码、attempt 的 `label` / `detail`、`SetupStartInput` 可选 `label`）、按 `setup.route` 的 poller 与动作、`submitImSetupCode`、按平台取词与 fatal 文案、`manual: false` 不渲染手动入口（工单 M3，已落地） |
| yootun-agent | `yootun/plugins/dsh-im-reactions/src/index.ts`、`tests/{reactions,smoke}.test.ts`、`tests/support/adapter.ts` | 改 | 是 | 输入状态能力探测（`startTyping` / `stopTyping` 成对探测、`typing` 配置、与表情同一 promise 链与 fire-and-forget 口径）与 README 职责更新（工单 M3，已落地） |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/{package.json,cordis.patch.yml}`、仓库根 `pnpm-lock.yaml` | 改 | 是 | 组合接线（`dependencies` 三包与 patch 两行）及 lockfile 同步，M0 已落地 |
| yootun-agent | `yootun/packages/dsh-im-adapter-wecom/tests/platform-neutral.test.ts` | 改 | 是 | 扫描正则与目录加入 `weixin` 与 `plugins/dsh-im-output-text`，M0 已落地 |
| yootun-agent | `yootun/packages/dsh-im-approval`、`yootun/plugins/dsh-im-feishu-setup`、`yootun/plugins/dsh-im-output-card` | 不改 | 否 | 审批卡桥接只服务有按钮卡的平台；飞书 setup 路径与行为不变；卡片渲染器仍供飞书、企微使用 |
| yootun-agent | `yootun/docs/upstream-sync.md` | 改 | 是 | IM 附录增加微信协议跟随一节（B.4：跟随来源、升级核对点、2026-12-06 对照官方协议文档的差异清单、官方适配器切换要点），适用范围声明改为三平台（工单 M4，已落地） |
| yootun-agent | `yootun/OVERVIEW.md`、`yootun/docs/cross-repo-sync.md` | 改 | 是 | 日期目录清单登记 `1205`（随本次建单登记，已改） |
| yootun-agent | 官方目录（`packages/`、`vendor/`、`apps/`、`docs/`、`scripts/` 等） | 不改 | 否 | 全部改动落在 `yootun/` 分区；对账命令须为空 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文、设计规格、工单、UI demo） | 2026-12-05 | `main` | 复审通过后提交并推送；UI demo 资产只含 PNG |
| M0 脚手架与门禁基线 | 2026-12-05 | `feat/yootun-im-weixin` | 验收通过（独立 review 的 P1 3 项与 11 项小修经一轮修复后复验） |
| M1 适配器最小闭环 | 2026-12-06 | `feat/yootun-im-weixin` | 验收通过（两轮修复后复验：3 处功能缺陷、8 项健壮性加固、1 条不稳定用例） |
| M2 媒体与输入状态 | 2026-12-06 | `feat/yootun-im-weixin` | 验收通过（三轮修复后复验：3 处功能缺陷、5 项健壮性加固、修复引入的列表序号错位与清扫时钟不一致，另补 4 条边界用例） |
| M3 扫码接入与设置页 | 2026-12-06 | `feat/yootun-im-weixin` | 验收通过（两轮修复后复验：1 处功能缺陷、8 项应修，二轮补读体超时保护、小节标题条件与死词条清理） |
| M4 加固、统一测试与文档收尾 | 2026-12-06 | `feat/yootun-im-weixin` | 验收通过（一轮：验收人定位并推动修复三项——长稳测试纯注入阶段空转导致的 OOM、适配器 `dsh-home-paths` 依赖说明违反工作区约束、默认短跑未覆盖纯注入分支） |
| yootun-agent 合入 `main` | 2026-12-06 | `feat/yootun-im-weixin` → `main` | 合并提交「微信 ClawBot 接入（M0–M4、真机验收修复与模型路由启动对账）合入 main」，已推送，特性分支已删除 |
| 真机验收 | 2026-12-07 | — | 通过（版本 `0.2.3-alpha.3.4`），记录见 5.2 |
| 发版 | 2026-12-07 | — | 版本 `0.2.3-alpha.3.4`，feed stable 通道（win-x64、mac-arm64 清单均为该版本）；打包工作流 `yootun-desktop-package.yml` 的 `windows-latest` 与 `macos-latest` 两个 job 均通过 |

## 5. 验收

### 5.1 自动验收（验收人执行；每阶段按工单「完成定义」核对，本节是 M4 的统一清单）

验收人复跑结果（2026-12-06）。实施轮的预跑数字与验收复跑一致；未勾选项注明原因。

- [x] 受影响包逐个 `pnpm --filter <pkg> build` 与 `pnpm --filter <pkg> test`：`@yootun/cordis-plugin-im-adapter-weixin`、`@yootun/dsh-im-weixin-setup`、`@yootun/dsh-im-output-text`、`@yootun/dsh-im-kit`、`@yootun/dsh-im-router`、`@yootun/dsh-im-bots`、`@yootun/dsh-client-ui-im`、`@yootun/dsh-im-reactions`、`@yootun/dsh-im-approval`、`@yootun/dsh-im-feishu-setup`、`@yootun/dsh-bundle-yootun`（适配器 128、setup 59、output-text 10、kit 26、router 29、bots 47、client-ui-im 1 + 49（vitest）、reactions 18、approval 28、feishu-setup 39、adapter-wecom 97、output-card 15、bundle 21 全过；build 由 `build:artifacts` 全仓覆盖，适配器另跑单包 `build`）；
- [x] `pnpm --filter @yootun/dsh-bundle-yootun test` 连跑 3 次全过（实施 1 次 + 验收 2 次，21 例全过）；
- [x] `pnpm run build:artifacts` 后 `pnpm run build:check`（实施预跑：两命令 exit 0）；
- [x] `node yootun/scripts/typecheck-tests.mjs` 全量零错误（实施预跑 exit 0）；
- [x] `pnpm run lint`、`pnpm run typecheck`、`pnpm run constraints`、`pnpm run verify-cordis-config`、`pnpm run verify-translation-pairing`、`pnpm run verify-export-jsdoc`、`pnpm run verify-no-unknown-casts`（基线只减不增）、`pnpm run verify-cordis-root`、`pnpm run verify-client-packages`、`pnpm run verify-repository-references`、`pnpm run verify-client-ui-i18n`、`pnpm run test:docs`、`git diff --check`（验收复跑全过：`constraints` 在适配器 `@deepseek-ai/dsh-home-paths` 的依赖说明由 `workspace:~` 改为 `workspace:*` 后通过；`verify-no-unknown-casts` 1207、`verify-cordis-root` 40、`verify-client-ui-i18n` 1509、翻译配对 1510 对、`test:docs` 21 gates、自检 26 例）；
- [x] 回归：飞书、企微既有用例不改断言全过；`dsh-im-feishu-setup` 源码零改动（M4 对其目录 `git diff` 为空）；`dsh-im-bots` 对飞书、企微派生规则的逐字段回归用例全过（含在 bots 47 例内；飞书、企微既有用例不改断言：feishu-setup 39、adapter-wecom 97）；
- [x] 适配器：`conformance.test.ts` 全绿且 skip 清单逐条注明原因（skip 清单为空，见文件头注释）；`poll` 停止竞态用例连跑 10 次全过（M4 验收 10 / 10）；时序敏感测试文件在 CPU 与磁盘竞争负载下多路并行连跑全过，并以模拟慢落盘的对照确认时序断言不依赖落盘速度（M1、M2 验收轮执行；M4 适配器源码零改动，未重跑）；
- [x] 规模与长稳：50 实例压测与 30 分钟长稳的数据写进交付报告与适配器 README（README「规模」一节；验收补修默认短跑未覆盖纯注入分支）；
- [x] 对账：`git diff main --stat -- packages vendor apps docs scripts .github native benchmarks website python ':(exclude).github/workflows/yootun-*.yml'` 输出为空（0 行）；`find` 无调试脚本残留（`git status` 无未跟踪文件）；
- [x] Web 截图验证（验收人执行）：真实 Web 实例设置页「消息渠道」微信 tab，浅色 / 深色 × 640 / 880 / 1120 三档宽度，30 张 `web-<主题>-<宽度>-<场景>.png` 存入 `features/assets/im-weixin/`，与设计规格第 9 节 demo 对照（「在线」态卡片随真机验收补齐）；
- [x] 实施单第 4 节回填完整、[当日索引](../00-overview.md)状态行更新；
- [x] `.github/workflows/yootun-desktop-package.yml` 双平台通过（2026-12-07 `main` 上两次运行的 `windows-latest` 与 `macos-latest` 两个 job 均为 success）。

### 5.2 真机验收（用户执行；每项写明前置、步骤、预期）

通用前置：已构建并启动产品；设置页「消息渠道」可见「微信」平台；手边有至少两个可扫码的微信号（一个作绑定人，一个作非绑定用户）。

验收记录：2026-12-07 用户确认真机验证通过（版本 `0.2.3-alpha.3.4`）。R21 要求的设计规格第 12 节核实结论未见回填。

| 编号 | 场景 | 前置 | 步骤 | 预期 |
|---|---|---|---|---|
| R1 | 首次接入 | 微信 tab 下没有机器人 | 点击「扫码接入机器人」→ 填「测试客户 A」→「生成二维码」→ 用微信号甲扫码并在手机上确认 | 二维码面板显示客户名称与倒计时；约数秒后面板收起，状态行「接入成功，机器人已绑定」；列表出现「测试客户 A」，状态「在线」（或短暂「连接中」后转在线）；工作区行显示 `<工作区>/weixin_<主键>` |
| R2 | 客户名称校验 | 微信 tab 空态 | 点击「扫码接入机器人」，不填名称 | 「生成二维码」禁用；只输入空格同样禁用 |
| R3 | 二维码过期 | 已生成二维码 | 不扫码，等待至倒计时结束 | 面板收起，状态行「二维码已过期，请重新开始」；再次点击可重新生成 |
| R4 | 取消扫码 | 已生成二维码 | 点击「取消」 | 面板收起，状态行「已取消」；之后可重新开始 |
| R5 | 配对码（微信触发时） | 已生成二维码 | 扫码后若微信提示需要验证 | 面板出现「配对码」输入框；输入手机显示的配对码并提交后继续；输错可重输；多次错误提示重新生成二维码 |
| R6 | 重复接入同一微信号 | R1 已完成 | 用微信号甲再扫一次 | 提示「该微信账号已接入…」；列表不出现重复机器人；原有机器人仍在线 |
| R7 | 文本对话 | R1 已完成 | 微信号甲给机器人发「你好」→ 等回复 → 再发「刚才我说了什么」 | 收到回复；第二轮能引用第一轮内容（会话内多轮）；发 `/new` 后再问「刚才我说了什么」，回答不记得此前内容 |
| R8 | 发图给机器人 | R1 已完成 | 微信号甲发送一张图片并说「图里是什么」 | 模型能描述图片内容 |
| R9 | 机器人回图 | R1 已完成 | 让机器人「发一张图片」（或调用能产出图片的能力） | 图片在微信里内嵌显示 |
| R10 | 机器人发文件 / 视频 | R1 已完成 | 让机器人把工作区里的一个 PDF 与一个 mp4 发出来（`im_send_file`） | 微信里收到两个文件，可点开；mp4 以文件形式呈现 |
| R11 | 输入状态 | R1 已完成 | 发一条需要较长处理的问题 | 处理期间微信顶部显示「对方正在输入…」，回复到达后消失 |
| R12 | 需审批的操作 | 验收人确认至少两个会触发审批的工具，来源不同（内置工具一个、MCP 工具一个） | 逐个让机器人调用 | 每次都不卡死：机器人说明该操作在微信里无法审批；会话可继续对话 |
| R13 | 非绑定用户 | R1 已完成 | 微信号乙给同一机器人发消息（若微信允许） | 机器人不回复；设置页状态不变（该 bot 仍在线）；产品日志出现该消息的丢弃计数（适配器的 `ignoredSenders`，可由验收人代查启动日志确认） |
| R14 | 多 bot 并存 | 已有 1 个微信机器人 | 再接入 4 个（不同微信号，各填客户名称） | 5 个机器人各自在线；给其中一个发消息只有它回复；设置页计数「n / 5 在线」 |
| R15 | 长回复分段 | R1 已完成 | 让机器人输出超过 1800 字的长文 | 收到多条消息，内容连贯、无乱序、无重复 |
| R16 | 解绑 | 有微信机器人 | 点击「解绑」并确认 | 列表中消失；该微信号再发消息无回复 |
| R17 | 重启恢复 | R1 已完成且有过对话 | 退出并重新启动产品 | 机器人自动恢复在线；重启期间发送的消息在恢复后得到处理，且不重复处理此前的消息 |
| R18 | 凭据失效 | R1 已完成 | 在微信侧解除与机器人的绑定（或等待凭据失效） | 设置页该机器人显示「连接失败」，原因行「微信登录凭据已失效，请解绑后重新扫码接入。」；解绑后重新扫码可恢复（结论回填设计规格 T11） |
| R19 | 飞书 / 企微回归 | 已有飞书、企微机器人 | 切到两个平台 tab；触发一次需审批的操作；扫码接入一个飞书机器人 | 列表、状态、配置编辑与改动前一致；审批卡正常弹出并可点击；飞书扫码流程不变 |
| R20 | 界面 | 设置页 | 明暗主题各看一遍；窗口宽度 640 / 880 / 1120 各看一遍；只用键盘走完「切到微信 tab → 打开接入表单 → 填名称 → 生成二维码 → 取消」 | 布局与 demo 一致、无溢出；焦点顺序合理、可见焦点环；无横向滚动条 |
| R21 | 待核实事项 | 真机环境 | 按设计规格第 12 节逐项核实 T1–T17（能核实的） | 结论回填设计规格第 12 节与本单 5.3；结论与「核实前的实现」不同的，开修复轮次 |

### 5.3 验收记录

| 阶段 | 日期 | 自动验收（命令与结果摘要） | 复核结论 | 遗留 |
|---|---|---|---|---|
| 文档复审 | 2026-12-05 | 外部审查意见 22 项（必须修订 4、应修订 8、建议 10），逐条对回源码后采纳 20 项、部分采纳 2 项；`pnpm run test:docs` 21 项通过 | 通过（用户 2026-12-05 确认，进入实施） | 17 项待核实的平台事实（设计规格第 12 节），按工单在 M1 / M3 / M4 的真机环节核实 |
| M0 | 2026-12-05 | 三个新包 `build` 与 `test` 通过（适配器 14 例：3 过 11 跳，另两包各 2 例）；kit 26、router 29、bots 47、adapter-wecom 97、bundle 16 全过；`build:artifacts`、`typecheck`、`typecheck-tests` 全量（200 文件零错误）、`lint`、`verify-translation-pairing`（1510 对）、`verify-no-unknown-casts`（1207）、`verify-cordis-root`（40）、自检脚本 26 例全过；官方目录对账为空 | 通过。独立 review 无 P0，P1 3 项（三包 README 未随契约更新、长轮询后台循环缺拒绝兜底、冒烟游标断言过弱）与 11 项小修一轮修复后复验通过。设计修订：5.4 循环补「未完成」分支与监听器异常不终止循环、`-14` 文案统一为中文；5.7 `notifystop` 的 `-14` 归 `rejected`；4.1 错节引用 | 单包门禁 `dsh-im-bots`（3 条）/ `dsh-bundle-yootun`（4 条）TS6307 为 `main` 既有；首批 intake 的停止窗口、接入点校验、Config 空值校验、`errors.classify` 全表转 M1；bots README 规则代码块的英文占位随 M4 README 复核处理 |
| M1 | 2026-12-06 | 适配器 `build` 与 `test` 通过（81 例：78 过 3 跳，跳的是 M2 骨架）；bundle 17 例连跑 3 次；kit 26、router 29、bots 47、adapter-wecom 97、feishu-setup 39、approval 28、output-card 15 全过；`build:artifacts`、`typecheck`、`typecheck-tests` 全量零错误、`lint`、翻译配对 1510 对、`verify-no-unknown-casts` 1207、`verify-cordis-root` 40、自检 26 例全过；验收人稳定性验证两种：重负载（4 路磁盘写含同步落盘 + 6 路 CPU 忙循环，时序敏感文件 4 路并行 30 轮共 120 次）全过；模拟慢落盘（运行态落盘临时加 8 毫秒延迟的对照补丁，不入库）下修复前断言 8 次全败、修复后 14 次全过 | 通过。首轮审查发现 3 处功能缺陷（发送成功路径不检查业务码、首次同步写死空游标、`poll.requestTimeoutMs` 不生效）与 8 项健壮性问题，一轮修复后复验；复验中发现冒烟用例与适配器落盘竞争的不稳定断言，二轮修复为等待确定性信号并替换三处固定 `sleep`。设计修订：4.1 请求头表述与接入点校验、5.2 加载期校验、5.4 持久化游标与 `stop()` 并发语义、5.5 条目校验、5.7 业务码统一识别、5.12 时序断言要求 | 单包门禁 `dsh-im-bots` 3 条 / `dsh-bundle-yootun` 5 条 TS6307 为既有；适配器 `sendPayload` 的图片 / 文件路径、`upload` 与 typing 随 M2；交付报告出现过引用不存在的提交哈希与无法提供日志的加压声明，已写入工单共同约束；重负载本身不能复现该不稳定断言（触发条件是落盘延迟尖峰），稳定性验证以模拟慢落盘的对照为准 |
| M2 | 2026-12-06 | 适配器 `build` 与 `test` 通过（125 例全过、零跳过，conformance 全绿且 skip 清单为空）；bundle 17 例连跑 3 次；weixin-setup 2、output-text 2、kit 26、router 29、bots 47、adapter-wecom 97、feishu-setup 39、approval 28、output-card 15 全过；`build:artifacts`、`typecheck`、`typecheck-tests` 全量零错误、`lint`、翻译配对 1510 对、`verify-no-unknown-casts` 1207、`verify-cordis-root` 40、自检 26 例全过；官方目录对账为空。验收人稳定性验证两种：模拟慢落盘（落盘写之前临时加 8 毫秒延迟的对照补丁，不入库）下 12 个测试文件 125 例全过，另按 `flush()` 入口延迟的口径复跑 4 个时序敏感文件 31 例全过；重负载（4 路同步落盘写 + 8 路 CPU 忙循环）下 7 个时序敏感文件 4 路并行 6 轮共 468 例全过 | 通过。首轮审查发现 3 处功能缺陷（块级容器内的媒体被静默丢弃、CDN 上传的空闲超时不重试、`getuploadurl` 误用 10 秒短档）与 5 项健壮性问题（入站媒体登记表无过期回收、四处过时注释、默认文件名表重复、上传地址的 fragment 未清除、内部路由 `index` 解析过宽），一轮修复后复验；复验发现修复引入的列表序号错位（同一项被媒体断开后占两个序号）与清扫时钟不一致（登记用注入时钟、清扫用真实时钟），二轮修复后复验通过；三轮按验收人的边界探针补 4 条列表 marker 用例。设计修订：4.1 `getuploadurl` 的超时档、4.4 结果不确定的回执口径、4.5 上传重试条件与 fragment 清除、5.9 登记表清扫与内部路由 404 的来源、5.10 块级容器内媒体与列表 marker 分配、5.12 用例行；第 12 节 T8、T9 的「核实前的实现」与 4.7、5.2 及实现对齐 | 单包门禁 `dsh-im-bots` 3 条 / `dsh-bundle-yootun` 5 条 TS6307 为既有，后者含组合测试跨包导入微信假平台的 1 条；T3、T7、T9 等平台事实本机没有微信凭据、未核实，按「核实前的实现」；真实媒体收发、输入状态与主动消息额度随真机验收；`media.uploadRetries` 的 Config 描述未提空闲超时，随 M4 的 README 与描述复核处理；修复轮 1 曾用后台等待器跑验证并造成两次额外唤醒，其后各轮改为前台短命令 |
| M3 | 2026-12-06 | weixin-setup 59、output-text 10、reactions 18、client-ui-im 1 + 49（vitest）、feishu-setup 39、bots 47、kit 26、router 29、adapter-weixin 125、adapter-wecom 97、approval 28、output-card 15 全过；bundle 21 例连跑 3 次；`build:artifacts`、`typecheck`、`typecheck-tests` 全量（206 文件零错误）、`lint`、`verify-client-ui-i18n`（1509）、翻译配对 1510 对、`verify-no-unknown-casts` 1207、`verify-cordis-root` 40、自检 26 例全过；官方目录对账为空。验收人独立验证：真实 Web 实例（隔离运行态，与桌面等价的插件组合）13 个场景实测设置覆盖层 640 视口 640px、880 与 1120 视口 824px，零溢出、零控制台错误；飞书扫码面板对 `.qr` 网格样式变更做同构建 A/B，逐像素相同；键盘路径与 `prefers-reduced-motion` 独立走查通过 | 通过。首轮发现 1 处功能缺陷（长轮询超时按 `error.name` 识别，与宿主 http 的超时形态不符：真实宿主下每次 35 秒到点都计为传输失败，约 190 秒即误报「连接微信失败」）与 8 项应修（客户名称按 UTF-16 单元计长、组合测试把适配器 `status` 当成状态路由投影的信号而间歇失败、扫码面板下仍渲染空态卡、畸形的 `setup` 能力被静默降级、配对码提交的传输失败显示成格式错误、重复常量、注释引用参考实现没有的口径、英文文案表无读取点）；二轮修复读体不在超时与取消保护内（申请阶段会永久停在 `starting`）、孤立的小节标题、死词条。验收人复现并定位间歇失败（并行加负载 18 次 3 次失败；修复后最重条件 3 次、定向 36 次零失败），并独立做两次必败对照（超时归类改回后组合用例以 `poll_failed` 失败；移除读体保护后单元用例挂死、组合用例停在 `starting`）。设计修订：7.4 fatal 词条取词路径、词条表、客户名称预检口径、提交结果四态；7.5 Config 增 `locale`、超时保护覆盖请求与读体；9.2 场景②③不渲染小节标题；第 12 节 T1 依据；工单第 0 节增两条约束 | T1、T6、T11、T12 本机没有微信凭据、未核实，按「核实前的实现」；「在线」态卡片与真实扫码链路随真机验收；目检脚本曾向真实飞书平台发出一次设备授权申请（不携带凭据、自动过期），此后写路由拦截立为截图纪律 |
| M4 | 2026-12-06 | 适配器 128 例全过、零跳过（conformance 全绿、skip 清单为空）；setup 59、output-text 10、kit 26、router 29、bots 47、client-ui-im 1 + 49（vitest）、reactions 18、approval 28、feishu-setup 39、adapter-wecom 97、output-card 15 全过；bundle 21 例连跑 3 次；`build:artifacts`（8 gates）、`build:check`、`typecheck`、`typecheck-tests` 全量、`lint`、`constraints`、`verify-cordis-config`、`verify-export-jsdoc`、`verify-no-unknown-casts` 1207、`verify-cordis-root` 40、`verify-client-packages`、`verify-repository-references`、`verify-client-ui-i18n` 1509、翻译配对 1510 对、`test:docs`、自检 26 例、`git diff --check` 全过；官方目录对账为空。50 实例压测默认即 50（约 0.8 秒：堆增量 10–30 MiB、句柄恒 4、并发峰值 50、1000 条消息无丢失无串扰）；30 分钟长稳放大运行（2000 条消息 + 每 2 秒一次注入）：2710 次注入后均在线、2000 条消息恰好各接收一次、游标单调推进、heap 19.3 → 161.4 MiB（量级与假平台约 12.1 万条请求观测记录的累积相符，未做堆快照确认）、`stop()` 后句柄 5 → 3（Timeout 清零）；`poll` 停止竞态用例连跑 10 次全过；数据见适配器 README「规模」 | 验收通过（一轮：验收人定位并推动修复三项——长稳测试纯注入阶段空转导致的 OOM、适配器 `dsh-home-paths` 依赖说明违反工作区约束、默认短跑未覆盖纯注入分支） | T1–T18 本机无微信凭据未真机核实；负载连跑与慢落盘对照沿用 M1、M2 验收结果，M4 未重跑；真实扫码链路、「在线」态卡片与 R1–R21 已于 2026-12-07 真机验收通过（见下方真机验收行）；双平台 workflow 已于 2026-12-07 在 `main` 通过 |
| 真机验收 | 2026-12-07 | 5.2 的 R1–R21 | 通过（版本 `0.2.3-alpha.3.4`） | 设计规格第 12 节待核实事项的结论未见回填 |
