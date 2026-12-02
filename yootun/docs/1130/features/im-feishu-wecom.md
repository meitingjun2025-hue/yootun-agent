
# 飞书 + 企业微信接入 实施单

状态：M0–M5 开发与自动验收完成（2026-12-01），待真机验收；分支未推送｜ 创建：2026-11-30 ｜ 分支：`feat/yootun-im-feishu-wecom`（基于 `main`）｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

来源：2026-11-30 用户决定把飞书与企业微信（智能机器人）接入 yootun-agent。调研结论、路线决策与完整方案经用户确认（路线 A，M0–M5 全部接入后统一测试，不分阶段上线）；设计规格见 [im-feishu-wecom-design.md](im-feishu-wecom-design.md)，阶段工单见 [im-feishu-wecom-work-orders.md](im-feishu-wecom-work-orders.md)。实施由 Claude Code 智能体按工单执行，每阶段由验收人核对完成定义后进入下一阶段。

## 1. 范围

做：

- 飞书：复用官方 `@deepseek-ai/dsh-im-bundle`（`adapter-lark`），yootun 只写路由、渲染、监管、设置页。
- 企业微信智能机器人：新写 Satori 适配器 `@yootun/cordis-plugin-im-adapter-wecom`，实现方式对照官方 `adapter-lark`；直接实现长连接协议，不引入 `@wecom/aibot-node-sdk`（core `WsClientBase` 已承担连接、重连与状态，SDK 的连接管理与之冲突；协议为 JSON 帧，加解密与分片上传由 `node:crypto` 与适配器自有模块实现）。
- 门面库 `@yootun/dsh-im-kit`（能力探测、门面、键别名迁移）；业务插件 `@yootun/dsh-im-router`、`@yootun/dsh-im-output-card`、`@yootun/dsh-im-bots`、`@yootun/dsh-client-ui-im`；`@yootun/dsh-im-feishu-setup`（M4，可行性已核实：飞书扫码建应用走官方 SDK 公开的 RFC 8628 设备授权协议，直连实现不引入 SDK；增量补权限同一协议带 `clientID`；手动绑定校验走公开 API）。真机联调修复轮 3（2026-12-01）增补 `@yootun/dsh-im-reactions`：托管轮次在触发消息上以平台工作表情回应表达处理中 / 已完成 / 出错，表情 key 表住 `dsh-im-kit`（`WORKING_REACTIONS`），能力缺席（企微）零动作。真机联调修复轮 5（2026-12-01）增补 `@yootun/dsh-im-approval`：托管会话的需审批工具调用在聊天里出「批准 / 拒绝」卡片，点按钮即决定，超时按拒绝、撤回按取消；产品 patch 给 `yootun-im-router` 行覆盖 `approval: ask`，两行同插同撤。
- 组合接线：`@yootun/dsh-bundle-yootun` patch 增量；官方目录唯一内联改动 #12（`DESKTOP_BUNDLES` 追加官方 `im-bundle`，含打包闭包核对）。
- 内核升级兼容：升级清单写入 `upstream-sync.md` IM 附录；官方企微适配器出现时的切换手册与 `remapChatKeys` 演练。

不做：

- 不采用 `@xmanrui/dsh-im` 作运行时依赖；不复制其 bridge。
- 不改 `vendor/**`；不在 `packages/**` 新增或修改文件（#12 登记的 `apps/desktop` 文件除外）。
- 不做 live CoT、飞书原生 Slash 面板、语音 ASR/TTS、聊天内切换模型/工作区菜单。
- IM 内审批按钮原列「不做」，真机联调发现 `ask` 策略下审批请求在聊天里无人应答会卡死轮次，改为实现：`yootun-im-approval` 审批卡桥接（真机联调修复轮 5，2026-12-01，设计规格 7.7）。
- 不做设置页「测试连接」独立按钮与「准入来源只读列表」（设计 7.4 列出，M3 未做，M5 裁决不进收尾阶段：绑定即真实连接、状态灯即连接状态、准入由 `yootun-all` + 路由规则决定；列为后续工作项）。
- 不做服务端 headless 常驻部署（桌面关闭即 IM 停止，另立工作项）。

## 2. 契约增量

MCP 工具、tools.dofe.ai 契约：无变化。本单新增的是 yootun 自有面：

| 面 | 名称 | 内容 |
|---|---|---|
| Host 路由 | `GET /api/desktop/yootun/im/status`、`POST /api/desktop/yootun/im/bots`、`POST /api/desktop/yootun/im/bots/delete` | 同源：GET 返回平台目录投影 `platforms` 与机器人列表状态（id、platform、label、principal、enabled、state、reason；principal 为 M4 增补的主键投影，设置页据此构造补权限扫码目标）；POST upsert / 删除绑定，先写凭据再写注册表，响应永不回传 secret。字段以 `@yootun/dsh-im-bots` README 为准 |
| 配置 | `@yootun/dsh-im-router` Config | 设计规格 7.1 |
| 配置 | `@yootun/dsh-im-output-card` Config | 设计规格 7.2 |
| 配置 | `@yootun/cordis-plugin-im-adapter-wecom` Config | 设计规格 5.2 |
| 配置 | `@yootun/dsh-im-bots` Config | 组合默认值四字段 `defaultAgentPreset` / `defaultProvider` / `defaultModel` / `defaultCwd`（默认 `standard` / `yootun` / `deepseek-v4-flash` / `$DSH_HOME/yootun/im/workspace`）；字段以 `@yootun/dsh-im-bots` README 为准 |
| 服务 | `yootunImRules` | cordis 服务名：`{ list(): RouterRule[] }`，`dsh-im-bots` 按注册表启用 bot 产出，`dsh-im-router` 每条消息消费 |
| 服务 | `yootunImBots` | cordis 服务名：`{ upsert(request), remove(id) }`，`dsh-im-bots` 的 upsert / delete 路由 action 的进程内面，`dsh-im-feishu-setup` 扫码成功后落盘用（M4） |
| Host 路由 | `GET /api/desktop/yootun/im/setup`、`POST …/im/setup/start`、`POST …/im/setup/cancel`、`POST …/im/setup/verify` | 同源：扫码建应用 / 补权限的状态机快照与控制，手动绑定校验（不落盘）；响应永不携带 secret。字段以 `@yootun/dsh-im-feishu-setup` README 为准（M4） |
| 配置 | `@yootun/dsh-im-feishu-setup` Config | `accountsDomain` / `larkAccountsDomain` / `requestTimeoutMs` / `source` / `appName` / `appDesc` / `extraTenantScopes`；以 README 为准（M4） |
| 持久化 | `$DSH_HOME/yootun/im/bots.json` | `schemaVersion: 1`，只存 `secretRef`；含每个 bot 的 composition。结构以 `@yootun/dsh-im-bots` README 为准 |
| 持久化 | `$DSH_HOME/yootun/im/state.json` | `schemaVersion: 1`，按 bot id 落盘 `displaced` / `fatal` 告警（跨重启保留到恢复）。结构以 `@yootun/dsh-im-bots` README 为准 |
| 行为 | 产品 patch 的 `im.sources` | 由空改为预置通配来源 `yootun-all`（`bot: '*'`、`writable: true`、`store: addressed`），准入判定上移到路由规则；以「sources 为空即不接纳」为前提的运维 patch 升级后默认开始接纳启用 bot 的 @ 消息，记入 M5 升级清单 |
| 身份约定 | bot id / chat id | 设计规格第 3 节；切换手册见 2.3 |

### 2.1 平台约束（企业微信长连接，官方 2026-10-10 版）

单连接（新踢旧）、订阅频控、30 秒心跳、回复窗 24 小时、每会话 30 条/分钟 1000 条/小时、流式窗 10 分钟、markdown ≤ 20480 字节、媒体 URL 5 分钟、欢迎语与卡片更新 5 秒、上传分片 ≤ 512KB 共 ≤ 100 片。详见设计规格 4.4。

### 2.2 官方飞书适配器能力边界

官方 `adapter-lark` 覆盖长连接、入站全部消息类型、`card` / `post` 两模式、卡片 `PATCH` 原地流式、按钮与表单回调、提及、线程、媒体、成员、reactions、错误分类与 conformance；不含扫码建应用、live CoT、过程呈现模式切换、原生 Slash 面板、语音、聊天内切换模型、多机器人管理 UI。前者由 M4 补齐接入体验，其余列为不做。

### 2.3 官方企微适配器出现时的切换手册

切换手册的正本在 [upstream-sync.md 附录 B.2](../../upstream-sync.md)（三场景步骤、迁移前置事实与注意事项）；M5 的切换演练用例 `yootun/packages/dsh-bundle-yootun/tests/switch-drill.test.ts` 以不同构聊天键方案的占位适配器验证迁移路径。要点：迁移只改写 `im_sessions` 的绑定键前缀、远端平台 id 不变；迁移须在维护模式运行（同一 `DomainFacility` 上 `im_sessions` 只能打开一次）；旧键记录原样保留，旧消息引用回复退化为普通回复。切换时只替换适配器层；业务插件只依赖 `dsh-im-kit`，由 `platform-neutral.test.ts` 保证。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 无 | 否 | 契约不变 |
| docker-helm.dofe.ai | — | 无 | 否 | 无新路由 / 队列 / env / URL |
| yootun-agent | `yootun/packages/dsh-im-kit` | 门面库 | 是 | 设计规格第 6 节 |
| yootun-agent | `yootun/packages/dsh-im-adapter-wecom` | 企微适配器 | 是 | 设计规格第 5 节 |
| yootun-agent | `yootun/plugins/dsh-im-router`、`yootun/plugins/dsh-im-output-card`、`yootun/plugins/dsh-im-bots`、`yootun/plugins/dsh-client-ui-im`、`yootun/plugins/dsh-im-feishu-setup`（M4 新建：`src/{index,protocol,scopes,state-machine,verify,routes,errors}.ts` + `tests/*.test.ts` + README 双语） | 业务插件 | 是 | 设计规格第 7 节、工单 M4 节 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/{cordis.patch.yml,package.json,tests/im-composition.test.ts,tests/switch-drill.test.ts,tests/support/{boot-composition,drill-adapter,memory-backend}.ts}` | 组合接线、组合测试与切换演练 | 是 | 设计规格第 8 节、工单 M5 |
| yootun-agent | `apps/desktop/src/project-manager.ts`（及打包闭包核对所需文件） | 内联改动 #12 | 是 | 设计规格第 8 节 |
| yootun-agent | `yootun/docs/inline-changes.md`、`yootun/docs/upstream-sync.md` | 登记 #12；IM 附录 | 是 | 仓规 |
| yootun-agent | `.agents/notes/proposed/architecture/` | 路线决策 Agent Note | 是 | M0 |
| yootun-agent | [1130 索引](../00-overview.md) | 登记本单 | 是 | 当天建单 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 方案与工单 | 2026-11-30 | `feat/yootun-im-feishu-wecom` | 本单、设计规格、阶段工单 |
| M0 脚手架与门禁基线 | 2026-11-30 | `feat/yootun-im-feishu-wecom` | 开发完成，验收通过（修复轮后），见 5.3 |
| M1 飞书最小闭环 | 2026-11-30 | `feat/yootun-im-feishu-wecom` | 开发完成，验收通过（修复轮后），见 5.3 |
| M2 企业微信适配器 | 2026-11-30 | `feat/yootun-im-feishu-wecom` | 开发完成，验收通过（修复轮后），见 5.3 |
| M3 产品化 | 2026-11-30 | `feat/yootun-im-feishu-wecom` | 开发完成，验收通过（修复轮后），见 5.3 |
| M4 飞书接入体验 | 2026-11-30 | `feat/yootun-im-feishu-wecom` | 开发完成，验收通过（修复轮后），见 5.3；打磨轮（2026-12-01 验收通过）：手动绑定以 verify 返回的应用名作 label、扫码倒计时按剩余时长分钟化 |
| M5 兼容门禁与统一测试 | 2026-12-01 | `feat/yootun-im-feishu-wecom` | 开发与统一测试完成，验收通过（输出摘要见 5.3 M5 行；双平台工作流待推送后确认）；真机联调修复轮 3（2026-12-01）落地工作表情回应插件，摘要见 5.3 M5 行；真机联调修复轮 5（2026-12-01）落地审批卡桥接（`@yootun/dsh-im-approval` + 路由 `approval: ask` 覆盖行），摘要见 5.3 M5 行 |
| 合入 `main` | | | 统一测试通过且真机验收后，推送经用户确认 |
| 发版 | | | 待填 |

## 5. 验收

### 5.1 自动验收（验收人执行，每阶段按工单「完成定义」核对）

- [x] M0：六个包 `build` / `test`；仓库级门禁；#12 对账；Agent Note 存在。
- [x] M1：路由与渲染器用例；`im-composition.test.ts` 飞书用例；门禁。
- [x] M2：适配器全部用例与 conformance 无跳过；组合测试企微用例；门禁。
- [x] M3：bots 与设置页用例；i18n 门禁；门禁。
- [x] M4：可行性结论；`dsh-im-feishu-setup` 用例；门禁。
- [x] M5：统一测试全部命令；切换演练（`tests/switch-drill.test.ts`，含组合测试加固后连跑 10 次）；本单 5.3 填写。
- [ ] M5：`yootun-desktop-package.yml` 在 `windows-latest` 与 `macos-latest` 均通过（分支推送后由用户确认执行）。

### 5.2 真机验收（用户执行，统一测试通过后）

每项按「前置条件 → 操作 → 预期」执行；S1–S3、S5–S7、S12–S13 同时是上游同步后的必跑冒烟集（[upstream-sync.md 附录 B.1](../../upstream-sync.md) 第 9 步）。

| # | 前置条件 | 操作 | 预期 |
|---|---|---|---|
| S1 | 飞书开放平台已有自建应用：事件订阅选「长连接」、订阅事件 `im.message.receive_v1` 与回调 `card.action.trigger`、开通七个 tenant 权限（`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message:send_as_bot`、`im:message:readonly`、`im:message.reactions:write_only`、`im:resource`、`im:chat:readonly`）、已发布版本且机器人可用 | 设置 → 消息渠道：平台选飞书，输入 App ID / App Secret 提交（提交前自动校验） | 绑定成功，机器人列表出现该应用且状态灯变绿 |
| S2 | S1 状态灯绿 | 飞书单聊发「你好」 | 先出现「正在处理…」占位卡片，随后原地流式更新为回答 |
| S3 | S1 状态灯绿 | 群聊 @机器人 提问；再发一条不 @ 的消息 | @ 的消息触发流式回答；未 @ 的消息不触发、不落库（`store: addressed`） |
| S4 | S1 状态灯绿 | 依次发送 `/stop`、`/new`、`/status`、`/help` | 分别停止当前轮次、重置会话、显示状态、列出命令；命令不进入模型输入 |
| S5 | 企微管理后台已创建智能机器人，开启 API 模式并选择长连接，取得 BotID 与 Secret | 设置 → 消息渠道：平台选企业微信，输入 Bot ID / Secret 提交 | 绑定成功，订阅回执后状态灯变绿 |
| S6 | S5 状态灯绿 | 企微单聊分别发送文本、语音、图片、文件 | 文本与语音转写进入会话（语音带 `[语音] ` 前缀）；图片与文件经解密路由交付，模型可读取附件 |
| S7 | S5 状态灯绿 | 群聊 @机器人 提问 | 流式卡片先占位后原地更新为回答；回复帧透传回调 `req_id`（被动回复） |
| S8 | S1 或 S5 在线；准备一个长回答任务 | 让一轮回答持续超过 8.5 分钟（`stream.rotateAfterMs` 默认值） | 8.5 分钟后旧卡不再刷新；企微 10 分钟流式窗硬关时终态经 recall-and-resend 以新消息送达，回答不丢（无 `846608` 丢失） |
| S9 | S5 在线；第二台设备或部署持同一 BotID + Secret | 启动第二实例接管长连接 | 第一实例状态灯变红并记录 displaced 告警（`state.json` 落盘），5 分钟内不重连（`displacedBackoffMs` 默认 5 分钟）；第二实例退出后第一实例恢复在线 |
| S10 | S5 在线 | 断网 30 秒后恢复 | 心跳丢失判定后自动重连；恢复后期间的消息被处理且不重复（intake 不丢帧、宿主按 `msgid` 幂等） |
| S11 | S5 在线 | 同一会话 1 分钟内触发超过 30 条回复 | 超出部分按令牌桶排队而非报错丢失（单会话排队上限 `rate.maxQueued` 默认 64）；超上限才按 rate-limit 降级 |
| S12 | S1 / S5 至少一个在线且有一轮历史对话 | 关闭桌面应用再打开 | 绑定（注册表）与会话历史恢复；未完成的流式卡由平台 10 分钟自动结束，无残留占位 |
| S13 | 扫码人具有其企业自建应用创建权限 | 设置 → 消息渠道「扫码接入」选飞书 → 扫码创建并绑定，在飞书完成授权；随后单聊 @机器人 对话 | 二维码本地渲染（链接不外发）；授权后显示成功文案、机器人列表出现新绑定且状态灯变绿；应用带权限与事件订阅（`addons`）创建——确认扫码后应用已发布版本且长连接订阅开启，单聊 @ 可对话 |
| S14 | 飞书应用存在（S1 的前置） | 手动绑定表单先提交一次错误凭据，再提交正确凭据 | 错误凭据就地显示原因（`invalid_credentials` / `bot_unavailable` / `verify_failed`）且不保存；正确凭据绑定成功 |
| S15 | S1 已绑定；准备给该应用追加权限 | 已绑定 bot 行点「补权限」并扫码 | 落地页只显示增量权限确认（`addons` 只增不减）；扫其它应用提示不一致（`app_mismatch`）且不落盘；完成后绑定就地更新（平台轮换 secret 时一并更新） |
| S16 | 设置页可用 | 开始扫码后放置约 10 分钟不扫；另起一次扫码并在飞书拒绝授权 | 过期显示过期文案且可重新开始；拒绝显示拒绝文案且不落盘 |

### 5.3 阶段验收记录

每阶段验收通过后由验收人填写一行并提交（`docs(yootun): IM M<n> 验收记录`）；M5 行同时记录统一测试输出摘要。

| 阶段 | 验收日期 | 核对项与命令 | 结果 | 遗留 |
|---|---|---|---|---|
| M0 | 2026-11-30 | 六包 `build` / `test`（kit 15、wecom 6 过 + 10 个 M2/M1 占位 skip、四包 smoke）；`verify-no-unknown-casts` / `verify-cordis-root` / `verify-client-packages` / `verify-translation-pairing` / `verify-repository-references` / `verify-cordis-config` / `verify-export-jsdoc`；`constraints` / `lint` / `typecheck`；桌面 `prepare-package-set.spec` + `project-manager.spec` 55 过；`typecheck-tests` 0 错；#12 对账恰为 3 个登记文件；Agent Note 三件套 | 通过。首轮审读发现订阅超时被误判 fatal、非 wss 地址在连接期才报错、六包缺 README、迁移误用错误未编码，经修复轮（分支上 `fix(yootun): IM M0` 与 `docs(yootun): IM M0 六包 README 双语` 两笔提交）与 README 队列描述修正后复跑通过 | M2 两项：intake 重试定时器单例并在 `stop()` 清除；`ws.maxQueueBytes` 硬上限与超限策略 |
| M1 | 2026-11-30 | `dsh-im-router` 13 用例、`dsh-im-output-card` 13 用例（真实 `@deepseek-ai/dsh-im` + `FakeAdapter`）；`dsh-bundle-yootun` 真实 Loader 组合测试 2 用例连跑 3 次稳定（官方 im-bundle + yootun patch，飞书模块替换为 `FakeAdapter`：群 @ → `conversation:` 会话 → 假模型收到 `<im-chat>` 头 → 流式 open/tick/close；`/stop` 由 session-commands 处理）；`platform-neutral` 红线生效；`constraints` / `lint` / `typecheck` / 7 道 verify / `typecheck-tests`；#12 对账仍为 3 个登记文件 | 通过。首轮审读发现路由 `fallback` 声明未实现（`ignore` 仍透传到默认分派器）、探测行括号未本地化，经修复轮（`ignore` 短路 / `default-dispatch` 透传 + 两条瀑布流用例；括号入字典；路由新增 `locale`）后复跑通过 | 可接受偏差已回写设计规格：`!!js` 负向表达式加引号、渲染器 `io.stream()` 无参、探测刷新带计数行 |
| M2 | 2026-11-30 | 适配器 `build` + `test` 94 用例 0 skip（goldens：decode 15、markdown 41、card 41；conformance markdown 仅 skip `native:title`、card 按记录清单 skip 20 个截断语料案）；`dsh-bundle-yootun` 组合测试 4 用例（飞书 2 + 企微 2：群文本流式端到端、图片解密进附件）连跑 3 次稳定；router 13 / output-card 13 / kit 15；`constraints` / `lint` / `typecheck` / `verify-cordis-config` / `verify-translation-pairing` / `verify-export-jsdoc` / `verify-no-unknown-casts`（基线 1207 不变）/ `verify-cordis-root`（基线 40 不变）/ `verify-client-packages` / `verify-repository-references`；`typecheck-tests` 全量 0 错；`git diff --check`；#12 对账恰为 3 个登记文件 | 通过。首轮审读发现群聊 `mixed` 消息永不 addressed（core 以 `mentions.self` 判 addressed，而平台只在群聊 @ 机器人时推送）、intake 帧在 receive 失败前已出队且毒帧无上限、`rate` 正则误中 `generate`、`SendGate` 的 gate 无回收；经修复轮（`mentions.self` 由 `chattype` 决定 + `mixed` 剥 @ + `[空消息]` 占位；帧在全部会话接收成功后出队 + `ws.maxIntakeRetries` 毒帧上限；`\brate\b`；gate 空闲回收）后复跑通过 | 加固项归 M5：`drain()` 与 `stop()` 的生命周期竞态（`stop()` 不等待在途 admission、按位置 `shift()`、失败分支在 `stop()` 后重新武装定时器）；真机项 S6–S12 与 `45009` / `846608` 真实行为、被踢退避待统一测试后执行；群聊 @ 后无分隔符时整句被剥（平台 @ 选择器总插入分隔符，列为真机核对） |
| M3 | 2026-11-30 | `dsh-im-bots` 29 用例（注册表原子写与回滚、凭据先写与回滚、动态挂载 / 禁用 / 重载、displaced / fatal 落盘与清除、三条路由 405 / 403 / 400 / 500 矩阵与响应不含 secret、写串行链下并发同主键 upsert 恰一条记录、换主键不带 secret 拒绝、Config 组合默认值覆盖与默认工作区创建、静态行同指告警）；`dsh-client-ui-im` 组件 9 用例（vitest）+ `verify-client-ui-i18n`；`dsh-im-router` 16（含提供者存在 / 缺席 / 变更即生效三例）；`dsh-bundle-yootun` 组合测试 5 用例连跑 3 次稳定（第 5 条：注册表 bot 动态挂载 → 假平台群 @ → 提供者规则路由 → `<im-chat>` 头 → 流式终态）；kit 17、wecom 95（0 skip）；`constraints` / `lint` / `typecheck` / 7 道 verify / `typecheck-tests` 全量；`git diff --check`；#12 对账恰为 3 个登记文件 | 通过。首轮审读发现组合默认值写死且默认 cwd 指向 `$DSH_HOME` 根目录（AGENTS.md 禁止硬编码部署参数，且 IM 会话可读写宿主状态）、displaced 靠错误消息子串识别且注释失实、写路由 500 无日志、换主键不带 secret 落空引用、upsert 唯一性预检在串行链外（并发同主键会互删凭据）、表单主键标签未字典化；经修复轮（Config 四字段 + 默认工作区 `$DSH_HOME/yootun/im/workspace`、kit `IM_DISPLACED_ERROR_CODE` / `isDisplacedError` 结构化标记、写串行链 + 草稿不变量兜底、换主键校验、分级日志、`field.<key>` 词条、可选 `envKey` 同指告警）后复跑通过 | 设计 7.4 的「测试连接」与「准入来源只读列表」未做（随 M4 设置页指引评估）；`im.sources` 默认由空改 `yootun-all` 属行为变化，M5 升级清单记载；真机项 S5、S9、S12 待统一测试后执行 |
| M4 | 2026-11-30 | 可行性：官方 SDK 1.64 / 1.73 / 1.77 源码核对线协议一致（RFC 8628 设备授权端点、`addons` 编码、`clientID` 补权限），7 个 tenant scope 逐项对照开放平台文档核实；`dsh-im-feishu-setup` 39 用例 0 skip（协议表单 golden、`addons` 回解、HTTP 400 体解析、`assertLauncherUrl` 正反例、假时钟状态机全流程含 slow_down / 域切换 / 到期 / 取消 / 在途响应迟到不推进 / 落盘回调失败、verify 三类失败、四条路由矩阵与 GET 不含 secret、超时下发与故障收敛、失败上报）；`dsh-im-bots` 30（`yootunImBots` 服务与路由同实现、`principal` 投影）；`dsh-client-ui-im` 15（扫码区块 5 例）+ `verify-client-ui-i18n`；`dsh-bundle-yootun` 组合测试 6 用例连跑 3 次稳定（扫码：start → begin → 400 pending → success → verify 取名 → 落盘 → 规则出现 → 终态无二维码）；wecom 95（`platform-neutral` 仍过）；`constraints` / `lint` / `typecheck` / 7 道 verify / `typecheck-tests` 全量；`git diff --check`；#12 对账恰为 3 个登记文件 | 通过。首轮审读发现 `requestTimeoutMs` 从未下发给 `ctx.http`（协议请求最多挂到二维码到期、verify 路由无任何超时）、协议 / 校验失败零服务端日志、死代码 `tenantBrandOf` 逻辑错误；修复轮：`timeout` 经 `ctx.http` 配置在 begin / poll / token / bot 四类请求真实下发，机器 `onError` 与路由 `onInternalError` 记服务端日志（`denied` / `expired` 预期终态不记，被取代 attempt 的迟到故障不记），删除死代码；复跑通过。接受的偏差：patch 行带 `isolate: { http: im }`（产品 profile 根上无 `http` 服务，只有官方 `im-http` 的隔离实例）、状态路由 bot 行新增 `principal`（非 secret，设置页构造补权限链接所需）、scope 增 `im:message.reactions:write_only`。打磨轮（2026-12-01，M5 验收后追加）通过：手动绑定在 verify 返回应用名时以其作 label（无 name 的绑定体不带 `label` 键；企微不支持 verify，沿用服务端缺省主键值），扫码倒计时按剩余时长取词（`remainingCopy`：≥120 秒显示「约 N 分钟」，否则「N 秒」）；验收人复跑 `dsh-client-ui-im` build / test（node 1 + vitest 17，含绑定体 label 与 `remainingCopy` 投影用例）、wecom 97（`platform-neutral` 扫描含客户端 routes / status / section）、`verify-client-ui-i18n`、`lint`、`typecheck-tests`、`git diff --check`、#12 对账恰 3 文件，全部通过；无偏差 | 真机项 S13–S16 待统一测试后执行（扫码创建后版本已发布且长连接开启、手动绑定校验、补权限、二维码过期 / 拒绝）；M3 遗留的「测试连接」按钮与「准入来源只读列表」仍未做（随 M5 评估或列入后续）；实施者报告 bundle 组合测试高负载下一次未复现 flake，列入 M5 测试加固；不申请 `im:message.group_msg` 的代价（群聊历史工具不可用）已记入 README；打磨轮真机复核项：手动绑定后机器人列表显示应用名、扫码倒计时显示分钟 |
| M5 | 2026-12-01 | 七包 `build` / `test` 全过 0 skip（kit 17、router 16、output-card 13、bots 30、client-ui-im 1 + vitest 15、wecom 97（含新增 stop 竞态 2 例）、setup 39）；`@yootun/dsh-bundle-yootun` 组合测试 7 用例（含切换演练）连跑 10 次全过（前 5 次与 `pnpm run build:artifacts` 并行制造负载）；`build:artifacts` + `build:check`；`lint` / `constraints` / `typecheck`；`verify-cordis-config`（445 配置）/ `verify-translation-pairing`（1505 对，README 重录 sidecar）/ `verify-export-jsdoc` / `verify-no-unknown-casts`（基线 1207 不变）/ `verify-cordis-root`（基线 40 不变）/ `verify-client-packages` / `verify-repository-references` / `verify-client-ui-i18n`；`typecheck-tests` 全量 0 错；`git diff --check`；对账恰为 #12 登记的 3 个 `apps/desktop` 文件；调试脚本残留扫描为空；桌面 `prepare-package-set.spec` + `project-manager.spec` 55 过 1 skip | 通过。验收人独立复跑同一矩阵：七包 build / test（kit 17、wecom 97、router 16、output-card 13、bots 30、client-ui 1 + 15、setup 39）、bundle 7 用例连跑 3 次、`build:artifacts` + `build:check`、`lint` / `constraints` / `typecheck`、8 道 verify、`typecheck-tests` 全量、桌面 spec 55 过 1 skip、diff-check、#12 对账恰 3 文件、无调试残留，全部通过。审读核对：`drain()` / `stop()` epoch 守卫与 `track()` 实现、切换演练三阶段（源 boot 建会话 → 维护模式迁移 + 幂等 → 占位适配器零规则改动路由）、`upstream-sync.md` 附录 B 三小节。接受的偏差：切换演练不断言「会话 id 与源 boot 相同」——`remapChatKeys` 契约只改写 `bindings[].chat` 与 meta、不改记录键（sessionId 为键哈希），迁移后新键对话以新会话开始、旧记录与历史原样保留（已写进 B.2 与演练测试头注释）；占位 bot id 取迁移保留的远端 id `drill:aibot_demo`；drain 加固补「被取代轮次把 drain 移交给新一代数」以免交接窗口入队的帧滞留。真机联调修复轮（2026-12-01）通过：修两处真机实证缺陷——官方 `parseCommand` 不剥 adapter-lark 经 Satori normalize 的前导 `<p>`（飞书 `/new` `/stop` 全部失效、命令整体进模型），入站命令判定下钻一层段内识别并登记内联改动 #13；官方 `im-session-commands` 的 `resettable` 默认不含 `yootun-im-router`（`/new` `/clear` 回复「没有可重置的会话」），产品 patch 覆盖行钉 `resettable: [dispatcher, yootun-im-router]`。组合测试 7 → 9 用例（新增 `<p>` 形态与裸 text 形态的 `/new` 重置路由会话各一条，前者兼作 #13 的上游等效性守卫）连跑 3 次稳定，intake.spec 的 `parseCommand` 用例组补 `<p>` 七例。验收人独立复跑：vitest `intake.spec.ts` 45 用例、`@yootun/dsh-bundle-yootun` 9 用例连跑 2 次、`verify-cordis-config`（445）/ `verify-translation-pairing`（1505 对）/ `verify-no-unknown-casts`（1207 不变）/ `verify-cordis-root`（40 不变）、`typecheck`（5 passed）、`typecheck-tests` 全量、`git diff --check`、对账恰 5 文件（#12 的 3 个 + #13 的 `intake.ts` / `intake.spec.ts`）、`packages/experimental/im/lib` 已含下钻逻辑（源码启动的本地实例重启即生效）；审读核对 `commandAt` 助手（裸 text 路径逐字节等价、段内全装饰返回 undefined）与 patch 覆盖行经 Loader `applyPatches` 原生合并（装配零改动，反向验证撤行即挂）。真机联调修复轮 2（2026-12-01）通过：飞书卡片把 markdown 源码按字面露出的根因是渲染器以单一 `text` 元素发送正文（纯 text 走逐字转义）；修法是正文（模型文本、工具行）改按 GFM 经 `markdown` 元素发布，im-markdown 展开后交平台原生渲染（飞书 card JSON 2.0 markdown 组件、企微 markdown 方言），占位 / 探测 / 思考 / 已停止 / 出错状态行保持纯 `text`（网关失败文案的 markdown 形近记号按字面显示）；output-card 13 → 15 用例 0 skip（新增真实飞书 card 管线两例：结构化 markdown 组件 + 纯 text 转义对照，行为用例改断元素树），组合测试 9 例连跑 3 次稳定并断言终态负载 `##` 记号消失，wecom 97 用例与 conformance goldens 零变化。验收人复跑修复轮 2：`dsh-im-output-card` build / test 15 用例、bundle 9 用例连跑 2 次、wecom 97、`verify-cordis-config`（445）/ `verify-translation-pairing`（1505 对）/ `verify-export-jsdoc` / `verify-no-unknown-casts`（1207 不变）/ `verify-cordis-root`（40 不变）、`typecheck`（5 passed）、`typecheck-tests` 全量、`git diff --check`、对账恰 5 文件（零官方改动）；审读核对 `sourceOf` 空行拼接、`settledElements` 状态行纯文本、探测行尾部追加、真实飞书 card 管线实证用例与纯文本对照组；设计规格 7.2 已回写元素类型口径。真机联调修复轮 3（2026-12-01）落地：机器人像飞书连接器一样在触发消息上以表情回应表达轮次状态——新增 `@yootun/dsh-im-reactions`（`im/activity` 驱动：start 加 THINKING；end 撤掉 running 并按终局加 DONE / ERROR，cancelled 只撤不加；同一（触发消息，轮次）的调用串一条链，毫秒级收尾的撤绝不跑在加之前；能力探测 `createReaction` / `deleteReaction` 两个方法都要求（只会加的适配器会残留 running），平台表情表 `WORKING_REACTIONS` 住 `dsh-im-kit`（`reactionsOf` / `messageIdOf`），bot 表按 `dsh-im-bots` 先例经 `ctx.get('satori')?.bots` 读取；表情调用全部 fire-and-forget，失败每轮次至多一条 warn、绝不影响轮次），bundle 插入行 `yootun-im-reactions`，`platform-neutral` 红线扩展到新包；kit 17 → 21 用例、新包 12 用例 0 skip、组合测试 9 → 12 用例连跑 3 次稳定（THINKING→DONE、脚本化模型失败 ERROR、无方法 bot 零调用且轮次照常收尾）、wecom 97；`constraints` / `lint` / `typecheck` / `verify-cordis-config`（445）/ `verify-translation-pairing`（1506 对）/ `verify-export-jsdoc` / `verify-no-unknown-casts`（1207 不变）/ `verify-cordis-root`（40 不变）/ `verify-repository-references` / `verify-client-packages` / 三道 package-readme 门禁 / `typecheck-tests` 全量 / `git diff --check` 全过；官方树对账恰 5 文件（零官方改动），lockfile 本轮增量恰新包 importer 与 bundle 依赖行。验收人复跑修复轮 3：kit build / test 21、`dsh-im-reactions` build / test 12、bundle 12 用例连跑 2 次、wecom 97（`platform-neutral` 含新包）、`verify-cordis-config`（445）/ `verify-translation-pairing`（1506 对）/ `verify-export-jsdoc` / `verify-no-unknown-casts`（1207 不变）/ `verify-cordis-root`（40 不变）、`typecheck`（5 passed）、`typecheck-tests` 全量、`git diff --check`、对账恰 5 文件（零官方改动）；审读核对能力探测双方法、start / end 同链串行与表项清理、fire-and-forget 降级；设计规格 §1 包清单与 7.6 已回写。真机联调修复轮 4（2026-12-01）落地两处真机实证缺陷的止血：①托管会话审批策略出厂落在 `ask` 而官方 IM 面没有审批桥接，模型调用写工具时 `approval/asked` 被挂给看不见的 UI，轮次卡在占位卡直到重启才以 cancelled 收尾——`dsh-im-router` Config 新增 `approval`（`ask` / `never`，默认 `never`），在 `agent/created` 上（新建与恢复同样适用）给 im 宿主名下每个托管会话追加 `approval/policy never`（落在官方 permission-presets 的 `{ prepend: true }` 初始钉之后，即生效策略；`ask` 留给审批卡桥接，另立一轮）；②产品 patch 的 `im` 行 `tools.readOnly: false` → `true`——模型经 `im_reply` 自发答案、再把旁白写成正文会产生两条消息，只读工具面下答案统一写正文由 `yootun-card` 发布。router 16 → 20 用例 0 skip（钉策略在真实 ApprovalService + PermissionPresetService 装配下验证顺序与终态、非托管 agent 与 `approval: ask` 零动作、共享存储 facility 三 boot 复演重启的 resume 补钉一次且不重复）；组合测试新增 `tools.readOnly` 工具面断言（`im_read` / `im_history` 在、`im_send` / `im_reply` / `im_send_file` 不在），12 用例连跑 3 次稳定；wecom 97；`constraints` / `lint` / `typecheck` / `verify-cordis-config`（445）/ `verify-translation-pairing`（1506 对，README 重录 sidecar）/ `verify-export-jsdoc` / `verify-no-unknown-casts`（1207 不变）/ `verify-cordis-root`（40 不变）/ `verify-repository-references` / `verify-client-packages` / 四道 package-readme 门禁 / `typecheck-tests` 全量 / `git diff --check` 全过；官方树对账恰 5 文件（零官方改动），lockfile 增量恰 router importer 两行（user-approval 运行时依赖 + permission-presets 测试依赖）。验收人复跑修复轮 4：router build / test 20、bundle 12 用例连跑 2 次、wecom 97、`verify-cordis-config`（445）/ `verify-translation-pairing`（1506 对）/ `verify-export-jsdoc` / `verify-no-unknown-casts`（1207 不变）/ `verify-cordis-root`（40 不变）、`typecheck`（5 passed）、`typecheck-tests` 全量、`git diff --check`、对账恰 5 文件（零官方改动）；审读核对 `ctx.get('approval')` 机会消费、`im.sessions.get` 托管判定、`overrideOf` 幂等守卫与 prepend 顺序契约；设计规格 7.1 与 §8 `tools.readOnly` 已回写。真机联调修复轮 5（2026-12-01）落地审批卡桥接：新增 `@yootun/dsh-im-approval`（`approval/request` 应答面以 `{ prepend: true }` 注册，先于官方宿主常规顺序的应答者；托管会话在可写主绑定聊天里发「批准 / 拒绝」卡，点击按按钮 id 认领，`approvers: sender` 只认触发消息发送者（当前轮次 trigger，回退主绑定聊天最近一条记录，取不到退化为任何人并记 warn）、`chat` 接受准入聊天内任何用户；超时按 `rejected`、`req.signal` 中止与插件卸载按 `cancelled`、无可写主绑定与发卡打开失败按 `unavailable` fail-closed；同一请求只收场一次；卡片文案全纯 `text` 元素，平台调用 fire-and-forget），bundle 插入行 + `yootun-im-router` 顶层覆盖行 `approval: ask`（config 整体替换语义，两行同插同撤的耦合写进 patch 注释与三处 README）；新包 14 用例 0 skip、组合测试 12 → 14 用例（探针工具审批请求发卡 → 派发点击放行 / 拒绝、轮次继续、审批卡就地落终态）连跑 3 次稳定、router 20、wecom 97（`platform-neutral` 扫描含新包）；`constraints` / `lint` / `typecheck` / `verify-cordis-config` / `verify-translation-pairing`（README 重录 sidecar）/ `verify-export-jsdoc` / `verify-no-unknown-casts` / `verify-cordis-root` / `verify-repository-references` / `verify-client-packages` / 三道 package-readme 门禁 / `typecheck-tests` 全量 / `git diff --check` 全过；官方树对账恰 5 文件（零官方改动），lockfile 增量恰新包 importer 与 bundle 依赖行。验收人复跑修复轮 5：`dsh-im-approval` build / test 14、router 20、bundle 14 用例连跑 2 次、wecom 97、`verify-cordis-config`（445）/ `verify-translation-pairing`（1507 对）/ `verify-export-jsdoc` / `verify-no-unknown-casts`（1207 不变）/ `verify-cordis-root`（40 不变）、`typecheck`（5 passed）、`typecheck-tests` 全量、`git diff --check`、对账恰 5 文件（零官方改动）；审读核对 prepend 应答者与非托管 `next()`、fail-closed 边界、`settle` 单次守卫与先放行后改卡、超时 / 中止 / 卸载三种收场、发送者限制与退化；设计规格 §1 包清单、不做清单审批行与 7.7 已回写，实施单 §1 不做清单已改。真机联调修复轮 6（2026-12-01）按真机截图打磨审批卡展示：工具以注册表描述首句（中文摘要）作展示名（无合适首句或注册表不可用回退去服务器前缀短名，按工具名缓存）、操作人显示名册姓名（飞书点击只回传 id，经 `ctx.im.members` 按聊天查名册，最多 3 页 150 人、按聊天缓存 10 分钟，读不到或查无此人回退平台 id 并记 info；收场先放行工具后查名改卡）、配色对齐 DSH 设计语义（请求卡警示橙标题条，批准蓝实心主操作 / 拒绝灰次要按钮，收场标题条已批准绿 / 已拒绝红 / 取消与超时默认）；`dsh-im-approval` 28 用例 0 skip（新增展示名与操作人名册用例），组合测试 14 用例断言新卡片结构。验收人复跑修复轮 6：`dsh-im-approval` build / test 28、bundle 14 用例连跑 2 次、wecom 97、`verify-cordis-config`（445）/ `verify-translation-pairing`（1507 对）/ `verify-export-jsdoc` / `verify-no-unknown-casts`（1207 不变）/ `verify-cordis-root`（40 不变）、`typecheck`（5 passed）、`typecheck-tests` 全量、`git diff --check`、对账恰 5 文件（零官方改动）；审读核对工具展示名截取与回退、成员名册分页与缓存、先放行后改卡、标题条与按钮 theme；README 配色口径由「对齐 DSH 蓝」更正为「飞书官方主/次操作惯例，黑色主按钮不可复现」（yootun 界面主色实为 `neutral-bluish-1000`），设计规格 7.7 已回写。修复轮 6 真机复核后补丁：单聊名册查无此人时收场卡不显示操作人（不回退平台 id）——approval 28 / bundle 14 复跑通过，设计规格 7.7 同步 | 真机项 S1–S16 待用户执行（5.2）；`yootun-desktop-package.yml` 双平台待推送后由用户确认；M4 报告的组合测试高负载一次失败根因认定为假平台 open 派发（boot 侧固定 20ms 定时器）与装配速度竞争、监听器错过 open 后连接挂起——修复为 open 挂 `http/websocket` 钩子内宏任务派发（监听器注册先于 open），加固后连跑 10 次全过 |；合入 main 后桌面打包 CI 两处失败已修：yootun 自检脚本的 `DESKTOP_BUNDLES` 断言跟随 #12 夹层（`self-test.mjs` 22/22）；桌面运行时补丁策略把两个 Markdown 自动链接补丁改为 `shared` 并钉版本（内联改动 #14，`prepare-runtime-patches.spec` 16/16），根因是 #12 让 `im-markdown` 进入桌面运行时、独立安装解析到未打补丁的 2.1.2
| 出站文件放开 | 2026-12-02 | 官方 `@deepseek-ai/dsh-im` 新增 `tools.publishFiles`（内联改动 #16，登记 [inline-changes.md](../../inline-changes.md)）：`readOnly` 下仍注册 `im_send_file`（`im_send` / `im_reply` 依旧只在非 `readOnly` 注册）；官方 im vitest 16 文件 438 用例全过（含 `readOnly` + `publishFiles` 新用例与 guidance 快照 `readOnlyPublish` 形态，既有用例原样）；bundle 组合测试 14 → 15 用例（新增脚本化 `im_send_file` 经假平台发布图片消息，fs 替身补最小读取面）连跑 3 次稳定，`tools.readOnly` 工具面断言改口径（`im_read` / `im_history` / `im_send_file` 在、`im_send` / `im_reply` 不在、提示词指名 `im_send_file` 且不提文本发布工具）；wecom 97 / router 21 / approval 28 回归全过；官方与 bundle README 双语重录 sidecar；`docs/config-catalog(.zh).md`、`docs/tool-catalog(.zh).md` 随 JSDoc 与 note 再生成，im-bundle 的 loader-composition schema 快照随新字段重录（review 发现的遗漏，9 用例复跑过）；对账恰 #16 登记的 19 个官方文件（含远程随后重生成的 cordis-host-runner API 目录 1 行投影） | 已验收（2026-12-02）：验收人复跑官方 im vitest 16 文件 438 用例、bundle 组合 15 例连跑 3 次、wecom 97 / router 21 / approval 28、lint / constraints / typecheck、verify-cordis-config、translation-pairing 1507 对、export-jsdoc、no-unknown-casts 1207 不变、cordis-root 40 不变、client-packages、repository-references、test:docs 21 passed、typecheck-tests 全过；审读官方 `tools.ts` 注册条件与提示词分支无误；对账官方树 65 = 47 + #16 的 18 文件，登记簿逐文件核对一致；同日远程随 IM 配置字段重生成的 `cordis-host-runner/src/api-catalog.ts`（1 行投影）补登记后对账 66 = 47 + 19 | 真机复测项：让机器人发一张图 / 一个 mp4 / 一个 pdf（飞书 mp4 内嵌可播放、其余为文件卡片）；确认模型只会用 `im_send_file` 发文件、正文仍走 yootun-card |
| 路由来源硬编码修复 | 2026-12-02 | router 24 用例（来源通配 `*`、`bots` 命中 / 不命中 / 空 = 任意 bot、平台主键段命中——替换适配器同主键不同 id 方案零改动迁移）；bots 40 用例（派生规则形状 `sources: ['*']` + `bots` 恰为目录 bot id、目录 `botId` 飞书 `lark:<appId>` / 企微 `wecom:<botId>` 格式钉死、准入来源探测警告一次且在场不警告）；组合测试 16 用例连跑 3 次稳定——bots 装配的 im 行来源 id 改为 `feishu` 复刻真机旧 profile 形态，15 条既有用例不回归，另加一条产品原名 `yootun-all` 用例证明两种来源 id 都路由；wecom 97（`platform-neutral` 仍过）/ approval 28 回归；`constraints` / `lint` / `typecheck` / `verify-cordis-config` / `verify-translation-pairing` / `verify-export-jsdoc` / `verify-no-unknown-casts` / `verify-cordis-root` / `verify-client-packages` / `verify-repository-references` / `test:docs` / `typecheck-tests` / `git diff --check`（见交付报告） | | 已验收（2026-12-02）：验收人复跑 router 24 / bots 41 / 组合 16 例连跑 3 次 / wecom 97 / approval 28、`lint` / `constraints` / `typecheck`、`verify-cordis-config` 445、translation-pairing 1507 对、export-jsdoc、no-unknown-casts 1207 不变、cordis-root 40 不变、client-packages、repository-references、`test:docs` 21 passed、`typecheck-tests`；官方树对账 66、lockfile 零变化；审读 `'*'` 通配与 `bots` 匹配、目录 `botId`、派生规则 `sources: ['*']` 无误；`bots` 的「完整 id 或平台主键段相等」偏差接受（保住切换演练「占位适配器零规则改动迁移」口径，会话键含完整 bot id 不串会话，README B.1 已消歧撞名首条胜出）。真机复测项：绑定后的群聊 @ 消息能进会话（来源 id 改名的 profile 不再被静默丢弃）；`/new`、流式卡与审批卡行为不变 |
