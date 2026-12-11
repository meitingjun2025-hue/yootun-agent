# weixin-视频智能收图 实施单

状态：已合入 `main` 并推送，真机验收进行中（2026-12-11）｜ 创建：2026-12-10 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) 第四节 ｜ 验收文档：[weixin-video-smart-collect-acceptance.md](weixin-video-smart-collect-acceptance.md) ｜ yootun-agent 分支：`feat/weixin-video-smart-collect`（基于 `main`）

本单把微信视频工作流的「5 轮逐步收图」改为「任意数量、任意顺序一次发图，模型自动归类」：图片消息经 router 投递前钩子裁决后以 `inject` 静默写入会话 inbox，2.5 s 静默窗口把连续多张图合并成一次判定 turn；模型对照角度定义逐张归类，`im_media_stage_batch` 在服务端维护角度与暂存项的映射并返回缺口、候选冲突、读取失败与未处理项。缺角度报精确缺口，同角度多张请用户选择，判错可按用户指令覆盖。**确认后单轮流程（上传 → 创建 → 生成中提示 → 轮询 → 发文件）零改动**。

本文是实施智能体与验收人的唯一技术依据。**本文未覆盖的事实以源码为准**：收图与发送范式读 `yootun/plugins/dsh-im-weixin-video/src/{tools,stage,send-video,policy,index}.ts`，路由范式读 `yootun/plugins/dsh-im-router/src/index.ts`，消息投递范式读 `packages/experimental/im/src/{intake,sessions,api}.ts`。实施中发现本文与源码不符，以源码为准并在 §8「与实施单的偏差」一节列出，不自行发明约定。

## 0. 阅读指引与实施顺序

### 0.1 读者 → 必读

| 读者 | 必读 |
|---|---|
| W1、W3 实施者 | §0.3、§1.2、§2、§4.2、§4.4、§4.5、§5、§6 |
| W2 实施者 | §0.3、§1.2、§2.1、§4.1、§4.3、§5、§6 |
| W4 实施者 | §0.3、§2.4、§4.6、§4.7、§4.8、附录 D、附录 E、§6 |
| W5 执行者 | §4.7、§5、§6.3 与验收文档 |
| 验收人 | §0.3、§2、§4.7、§5、§6 与验收文档 |

### 0.2 工单顺序

每个工单由一个子智能体开发并自测，交统筹者验收；验收发现的问题退回原子智能体修复，直到该工单的完成标志全部成立。通过后做一次本地提交（只 commit，不 push），再进入下一工单。

| 工单 | 内容 | 主要文件 | 完成标志 |
|---|---|---|---|
| W1 | 收集账本与策略收集面：`CollectLedger`、图片标签解析、判定信号、看门狗；`ImPresetPolicy` 收集面；`PolicyConfig.collect`；policy 角色装配 | `src/collect.ts`（新）、`src/policy.ts`、`src/config.ts`、`src/index.ts` | §6.2 的 C1–C15 全过；本包 test、build、typecheck、oxlint 通过；运行时行为无变化（router 尚未调用钩子） |
| W2 | router 投递前钩子：`route()` 投递前裁决、`inject` 投递、登记回调；README 三件同步 | `dsh-im-router/src/index.ts`、`dsh-im-router/tests/router.test.ts`、`dsh-im-router/README{.md,.zh.md,.i18n.yaml}` | §6.2 的 R1–R7 全过；无钩子时投递逐字不变；router test、build、typecheck、oxlint 通过 |
| W3 | 批量暂存与重置工具：`im_media_stage_batch`、`im_media_reset`、会话级角度映射、`removeStaged` | `src/tools.ts`、`src/stage.ts`、`src/index.ts` | §6.2 的 B1–B21、M1–M3 全过；本包 test、build、typecheck、oxlint 通过 |
| W4 | persona 与集成：附录 D 落入 bundle patch、policy 行 `collect` 配置、bundle 契约测试、persona 行为集成测试、1208 实施单取代指引 | `yootun/packages/dsh-bundle-yootun/cordis.patch.yml`、`.../tests/weixin-video-bundle.test.ts`、`tests/smart-collect-flow.test.ts`（新）、`yootun/docs/1208/features/weixin-video-workflow.md` | §6.2 的 P1–P10 全过；§6.5 门禁全过；隔离 DSH_HOME 真实 profile 启动冒烟通过 |
| W5 | 本地真实实例 e2e 与文档回填 | 仓库外 e2e 驱动脚本、本文 §7、§8 与验收文档 | 验收文档 §4 的 I1–I16 全过；状态回填完整 |

W5 的 e2e 驱动脚本保存在仓库外，不提交。

### 0.3 全局不变式（违反即返工）

1. **非视频会话零变化**：`yootunImPresetPolicy` 缺席，或会话组合的 `agentPreset` 不是 `yootun-weixin-video` 时，router 的投递模式、`header`、outcome 与改前逐字一致。
2. **确认后单轮零改动**：`im_media_upload` → `im_video_task_create` → `im_generating_notice` → `im_wait` → `im_send_video_from_url` 的入参、出参、错误码与自动批准不变。
3. **官方包零改动**：`packages/experimental/im/**` 与全部 `@deepseek-ai/*` 包不改；只消费公开事件、公开 API 与 `@deepseek-ai/dsh-im` 包根导出。
4. **服务端是角度映射的唯一真相源**：模型不自行维护角度与 stagedId 的对应；已占角度只被「本轮新图」或显式 `override` 替换。
5. **模型可见即可重建**：进入模型请求的图片与判定信号都是会话 inbox 里的持久消息，不以进程内存冒充模型输入。
6. **派发链上不等待**：`im/message` 监听链上只做登记与至多一次投递，绝不等待静默窗口或判定 turn 结束。
7. **稳定输出面**：工具只返回 §2.2、§2.3 所列字段与错误码，不回显路径、URL 与内部异常文本。
8. **测试不依赖真实时间**：静默窗口与看门狗用注入的时钟与定时器验证。

## 1. 范围

### 1.1 已定决策（2026-12-10 与需求方确认）

| # | 决策 |
|---|---|
| 1 | 2.5 s 是**最后一张图之后**的静默窗口：每收到一张图重新计时，用户发 7–8 张同样等全部发完再判定 |
| 2 | 同一角度再次收到新图时，新图覆盖旧暂存 |
| 3 | 无法归类的图不说「无法识别」，说「看起来像 X」并请用户确认 |
| 4 | 取消时清空收集状态与该会话暂存；暂存位于 bot 所在客户端本地的 `$DSH_HOME/yootun/im/staging/<sessionDigest>/` |
| 5 | 允许发超过 5 张：全部图片逐一判定，能归类的归类，不属于任何角度的说明原因，缺的角度提示补发 |

### 1.2 侦察事实（决定方案形态；实施前无需重读）

| # | 事实 | 出处 |
|---|---|---|
| 1 | 微信 bot 协议把「一次发多张」拆成多条单图消息，间隔约 1 s；每条消息一张图，媒体 id 形如 `12.1`（`seq.index`） | 真机联调记录；`packages/experimental/im/src/media.ts` 的 `mediaRefs`、`parseMediaId` |
| 2 | intake 对同一聊天**逐条串行**派发：上一条 settle 后才派发下一条 | `packages/experimental/im/src/intake.ts` 的 `drain`、`dispatch` |
| 3 | `followup` 独占一个 turn；`inject` 不唤醒，运行中的 driver 在最近的 step 边界认领，空闲时挂起到下一次唤醒，取消会丢弃未认领的注入 | `packages/core/agent/src/runtime-types.ts` 的 `followup`、`inject`；`packages/core/agent-loop/src/agent.ts` |
| 4 | 微信输出渲染器 `yootun-text` 在 turn 终态发送一次；文本去首尾空白后为空不发送；出错与被取消各附固定行 | `yootun/plugins/dsh-im-output-text/src/index.ts` |
| 5 | 图片明文不落库：`deliver({ media: true })` 与 `im.media.readFile` 都按 `src` 现取；微信图片地址有时效，失效后读取返回过期 | `packages/experimental/im/src/format.ts` 的 `format`、`media.ts` 的 `readFile` |
| 6 | 模型看到的图片标签 `[图片 #12.1]` 由 `ctx.im.format` 渲染；`mediaRefs`、`mediaLabel` 等不从 `@deepseek-ai/dsh-im` 包根导出。渲染文本不能用来判断消息是否含图片：引用消息的 `quote-text` 属性带出被引用消息的图片标签，纯文本也能写出同样的字样 | `packages/experimental/im/src/index.ts` 的导出列表；`format.ts` 的 `xmlText`、`media.ts` 的 `mediaRefs` |
| 7 | 预设注册表对每个预设定义只激活一次，tools 角色插件实例**整个进程一份**，被该预设的全部会话共用（建单时误记为每个视频会话一个实例，2026-12-10 经隔离实例 e2e 证伪）；实例里的会话级状态必须按会话 id 存放，`noticeSentAt` 是先例 | `packages/preset/agent-preset-registry/src/index.ts` 的 `register()` 与 `activate()`；`src/tools.ts` 的 `mediaToolHostOf` |
| 8 | preset scope 可读取根级提供的服务：`scope.get('sandboxPolicy')` 已在用；Cordis 的 `get` 按当前 ctx 的隔离映射查服务，preset scope 继承根级映射 | `src/tools.ts` 的 `mediaToolHostOf`；`vendor/cordis/src/reflect.ts` 的 `_getImpl` |
| 9 | router 的测试装配是真实 agent 栈 + 真实 `@deepseek-ai/dsh-im` + `FakeAdapter`，入站消息走真实 intake | `yootun/plugins/dsh-im-router/tests/support/host.ts` |
| 10 | 现有包内用例直接向 agent 投递用户回合，不经 `im/message` 监听链 | `tests/support/generation-host.ts` |
| 11 | bundle 契约测试从 1208 实施单附录 D 派生 persona，并与 patch 逐字比较 | `yootun/packages/dsh-bundle-yootun/tests/weixin-video-bundle.test.ts` 的 `appendixFence`、`personaPrefix` |
| 12 | `dsh-im-bots` 以结构化最小面读取 `yootunImPresetPolicy`，不依赖视频插件包 | `yootun/plugins/dsh-im-bots/src/index.ts` 的 `OptionalImPresetPolicy` |

### 1.3 做与不做

做：

- 用户一次发 1–9 张、任意顺序的图片；连续多张按静默窗口合并成一次判定。
- router 投递前裁决：视频会话的图片消息以 `inject` 静默入会话，非图片消息照常投递，投递前先冲刷待判定的窗口。
- 模型按角度定义逐张归类；`im_media_stage_batch` 维护会话级角度映射，返回 `staged`、`missing`、`conflicts`、`unassigned`、`unprocessed`、`failed`。
- `im_media_reset` 在用户取消时清空角度映射、暂存文件与未判定的轮次。
- persona 重写：发送指引、归类、汇总确认、缺口、候选选择、纠正、取消。
- 判定 turn 的看门狗：模型未调用批量工具时重触发一次，仍失败则向用户说明并清空该轮。

不做：

- 不改确认后单轮流程（§0.3 第 2 条）。
- 不改自动批准、沙箱策略、额度控制、机器人 ID 记录、对账。
- 不做服务端图像识别；角度判定只由多模态模型完成。
- 不做跨会话或跨机器暂存共享。
- 不保留旧「逐步收图」persona 作为运行时开关：新 persona 直接替换，回滚靠 git。
- 不改 tools.dofe.ai 与 docker-helm.dofe.ai。

### 1.4 用户可见变化与回退

| 项 | 改前 | 改后 |
|---|---|---|
| 收图方式 | 按图1–图5 顺序逐张引导 | 一次发任意张、任意顺序，自动归类 |
| 单张图的即时反馈 | 每张回复「已收到图N」 | 静默；一批结束后一条归类结果 |
| 汇总确认里的图片标识 | 角度与 stagedId | 角度与「您发的第 k 张」 |
| 换图 | 「重发图3」后回到该步 | 补发并说明，如「这张换图2」 |
| 多余的图 | 超出 5 张被忽略 | 逐一说明未使用的原因 |

回退：整体 revert 特性分支的合入提交；无数据迁移、无配置回写、无持久格式变化。

## 2. 契约增量

### 2.1 router 投递前钩子（新增扩展点）

策略服务 `yootunImPresetPolicy` 增加可选成员。router 只消费前两个，并以自有的结构化最小面类型读取（与 `dsh-im-bots` 的读取方式一致，不依赖视频插件包）。

| 成员 | 签名 | 语义 |
|---|---|---|
| `intakeModeFor` | `(session: { sessionId: SessionId; agentPreset: string }, message: ImMessage) => Promise<'collect' \| 'deliver'>` | 会话已 ensure、消息尚未投递时调用。`collect`：调用方以 `inject` 投递，成功后调用 `intakeCollected`。`deliver`：调用方按规则配置投递。调用前完成一次待判定窗口的冲刷 |
| `intakeCollected` | `(sessionId: SessionId, message: ImMessage) => Promise<void>` | 图片消息已成功写入会话 inbox 后调用，登记本条消息的图片并 arm 或重置静默窗口 |
| `collectRoundOf` | `(sessionId: SessionId) => { roundId: string; ids: readonly string[] } \| undefined` | 只读：该会话最早一个尚未被成功提交消费的轮次 |
| `settleCollectRound` | `(sessionId: SessionId, roundId: string) => void` | 消费队首轮次；不是队首时无操作 |
| `isRecentCollect` | `(sessionId: SessionId, mediaId: string) => boolean` | 该图片是否属于自上一次完全空闲以来的轮次，用于判定「本轮新图」 |
| `clearCollect` | `(sessionId: SessionId) => void` | 丢弃该会话的窗口、未消费轮次与新图记录 |

约定：

- 会话组合的 `agentPreset` 不等于策略配置的 `approval.preset` 时，`intakeModeFor` 直接返回 `deliver`，不产生任何副作用。
- 钩子抛错按路由失败处理：router 回复可读的失败说明并重新抛出，消息在 intake 保持待处理（与 composition 无法解析同一分支）。
- 钩子实现保证 `intakeCollected` 不向调用方抛错：登记失败只记日志。图片此时已在 inbox，窗口是否 arm 只影响回复时机，不让已投递的消息重新派发。
- 投递模式的决定权仍在规则：钩子只回答「静默收集」或「照规则投递」。

### 2.2 新增宿主工具 `im_media_stage_batch`

只在 `yootun-weixin-video` preset 的 tools 角色注册，进 `PRESET_TOOL_ALLOWLIST`；standard 等会话不可见。写工具，`isConcurrencySafe` 为 `false`（同一轮次内多次调用串行执行）。完整 schema 见附录 A。

入参：

```json
{
  "items": [{ "id": "12.1", "angle": "front" }],
  "unassigned": [{ "id": "15.1", "looksLike": "发动机舱" }],
  "override": [{ "angle": "front", "id": "13.1" }]
}
```

| 字段 | 类型 | 约束 |
|---|---|---|
| `items` | array，可省略或为空 | 每项 `{ id, angle }`；`id` 是媒体 id，`angle` 是当前工作流版本的 step key |
| `unassigned` | array，可省略或为空 | 每项 `{ id, looksLike }`；`looksLike` 是模型对画面内容的观察描述 |
| `override` | array，可省略或为空 | 每项 `{ angle, id }`，必须同时出现在 `items` 中；表示用户明确要求用这张图替换或选定该角度 |

出参（成功）：

```json
{
  "ok": true,
  "staged": { "scene": "<stagedId>", "front": "<stagedId>" },
  "missing": ["side", "rear"],
  "conflicts": [{ "angle": "front", "reason": "batch", "ids": ["12.1", "13.1"], "current": "10.1" }],
  "unassigned": [{ "id": "15.1", "looksLike": "发动机舱" }],
  "unprocessed": ["14.1"],
  "failed": [{ "id": "16.1", "angle": "rear", "code": "media_expired" }]
}
```

| 字段 | 语义 |
|---|---|
| `staged` | 该会话**当前全部**已暂存的角度与 stagedId，键为 step key；含之前轮次已暂存的 |
| `missing` | 按 steps 顺序列出尚无暂存的 step key |
| `conflicts` | 本批未被暂存的候选：`batch`（同一批里同一角度提交了多个不同 id）、`occupied`（目标角度已被别的图占据，提交的图不是本轮新图且无 `override`）、`assigned`（提交的图已占据别的角度且无 `override`）；`ids` 列本批提交的 id，`current` 为该角度当前占据者，无则省略 |
| `unassigned` | 回显 |
| `unprocessed` | 本轮清单中模型既未放进 `items` 也未放进 `unassigned` 的 id；没有待处理轮次或本次为空提交时为空数组 |
| `failed` | 逐项暂存失败：`id`、目标 `angle` 与 `media_not_found`、`media_expired`、`media_too_large`、`media_unsupported`、`stage_failed` 之一；其余项照常暂存 |

失败（仅入参结构非法，零写入）：`{ ok: false, error: { code: 'workflow_invalid', message } }`。触发条件：字段或元素结构不符；`angle` 不在当前版本 steps；`id` 去掉可选的前导 `#` 后不是 `seq.index` 形式；同一 `id` 在 `items` 中出现多次，或同时出现在 `items` 与 `unassigned`；`override` 引用了不在 `items` 中的项。

语义：

- **id 归一化**：入参与出参里的 `id` 都是 `seq.index`；入参带前导 `#` 时先去掉再校验。
- **空提交是查询**：`items` 与 `unassigned` 均为空时不写暂存、不消费轮次，只返回当前 `staged` 与 `missing`。
- **幂等**：同一 `(id, angle)` 重复提交命中暂存幂等索引，返回同一 stagedId。
- **整批不回滚**：只有结构非法才整批失败；暂存阶段的单项失败逐项进入 `failed`，已成功项保留。

### 2.3 新增宿主工具 `im_media_reset`

无入参。出参 `{ ok: true, cleared: number }`，`cleared` 是被清空的角度映射项数；会话或主绑定无法定位时返回 `{ ok: false, error: { code: 'workflow_invalid', message } }`。行为：删除该会话角度映射中各项的暂存文件，清空映射，调用 `clearCollect` 丢弃未判定的轮次。幂等：映射为空时返回 `cleared: 0`。不取消已提交的视频任务，不触碰别的会话。schema 见附录 B。

### 2.4 新增配置项

三项都属于 policy 角色配置 `collect`，在 `assertConfig` 做范围校验，越界时插件加载失败。

| 键 | 类型 | 默认 | 约束 | 说明 |
|---|---|---|---|---|
| `collect.windowMs` | integer | `2500` | 大于等于 500 且小于等于 10000 | 静默窗口：最后一张图之后无新消息即触发判定 |
| `collect.maxItems` | integer | `9` | 大于等于 5 且小于等于 9 | 单轮收集上限，与 `im_media_upload` 的 stagedIds 上限对齐；达到即关闭窗口立即判定，后续图片进入下一轮 |
| `collect.judgeTimeoutMs` | integer | `90000` | 大于等于 10000 且小于等于 600000 | 判定 turn 触发后等待批量工具成功提交的时限；超时重触发一次 |

### 2.5 投递契约（消费现有，不新增）

| 面 | 用法 |
|---|---|
| `event.deliver(sessionId, { mode: 'inject', header, media: true })` | router 把图片消息静默写入会话 inbox；`header` 与照常投递时相同，`id` 默认取消息键，重投幂等 |
| `ctx.im.sessions.deliver(sessionId, { id, mode: 'followup', content, trigger })` | 窗口关闭后触发判定 turn；`id` 为 `collect:<roundId>`，重投幂等；`trigger` 取本轮最后一张图的消息 |
| `ctx.im.send(chat, text, { session })` | 看门狗放弃时向聊天发送一条说明 |

### 2.6 不变契约

`im_workflow_spec`、`im_video_prompt`、`im_media_stage`、`im_media_upload`、`im_generating_notice`、`im_wait`、`im_send_video_from_url`、`im_video_task_create` 的入参、出参、错误码全部不变。`im_media_stage` 保留注册与白名单位置（历史会话记录与白名单稳定），persona 不再使用它。`MediaWorkflowErrorCode` 不新增成员。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 工单 | 依据 |
|---|---|---|---|---|---|
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/collect.ts` | 新增：`CollectLedger`、`imageIdsOf`、`judgeSignalOf`、轮次与看门狗 | 是 | W1 | §4.2、§4.5 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/policy.ts` | `ImPresetPolicy` 增收集面六个成员；`PRESET_TOOL_ALLOWLIST` 加 `im_media_stage_batch`、`im_media_reset` | 是 | W1、W3 | §2.1、§2.2、§2.3 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/config.ts` | `PolicyConfig.collect` 与范围校验 | 是 | W1 | §2.4 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/index.ts` | policy 角色创建账本并绑定 `ctx.im`；tools 角色向宿主面注入收集面与角度映射 | 是 | W1、W3 | §4.3、§4.4 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/tools.ts` | `im_media_stage_batch`、`im_media_reset` 的定义与实现；`MediaToolHost` 增 `collect` 与 `angles` | 是 | W3 | §4.4 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/stage.ts` | 新增 `removeStaged(dir, stagedId)` | 是 | W3 | §4.4 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/tests/collect-ledger.test.ts` | 新增：账本、信号、标签解析 | 是 | W1 | §6.2 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/tests/media-stage-batch.test.ts` | 新增：批量暂存与重置 | 是 | W3 | §6.2 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/tests/smart-collect-flow.test.ts` | 新增：persona 行为集成 | 是 | W4 | §6.2 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/tests/{config,policy,tool-visibility,tools}.test.ts`、`tests/support/generation-host.ts` | 扩展：collect 配置、收集面、白名单、夹具 | 是 | W1、W3、W4 | §6.2 |
| yootun-agent | `yootun/plugins/dsh-im-router/src/index.ts` | `route()` 投递前裁决与登记回调；结构化最小面类型 | 是 | W2 | §4.3 |
| yootun-agent | `yootun/plugins/dsh-im-router/tests/router.test.ts` | 钩子契约用例 | 是 | W2 | §6.2 |
| yootun-agent | `yootun/plugins/dsh-im-router/README.md`、`README.zh.md`、`README.i18n.yaml` | 同步投递前钩子说明 | 是 | W2 | 文档随代码 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | persona 收图段整体替换为附录 D；policy 行加 `collect` | 是 | W4 | §4.7、§4.8 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/tests/weixin-video-bundle.test.ts` | 白名单精确列表；附录 D 改读本文；`collect` 配置断言 | 是 | W4 | §6.2 |
| yootun-agent | `yootun/docs/1208/features/weixin-video-workflow.md` | 附录 D 标题下加取代指引并链接本文；§5.2 加取代指引 | 是 | W4 | 旧单不得保留已失效口径 |
| yootun-agent | `yootun/docs/1210/features/weixin-video-smart-collect.md`（本文）与验收文档 | 状态与实施记录回填 | 是 | W5 | §7、§8 |
| tools.dofe.ai | 无 | 不改 | 否 | — | 无新 MCP 工具、无 schema 变更 |
| docker-helm.dofe.ai | 无 | 不改 | 否 | — | 无新路由、队列或环境变量 |
| `packages/experimental/im/**` | 无 | 不改 | 否 | — | 只消费公开 API（§2.5） |
| `yootun/plugins/dsh-im-bots`、`dsh-im-approval`、`dsh-im-output-text`、`dsh-workbench-mcp` | 无 | 不改 | 否 | — | 策略新增成员均为可选；渲染器与白名单门不感知收集 |

## 4. 详细设计

### 4.1 消息流

```text
微信图片消息（N 条单图消息，间隔约 1 s），逐条经过 intake → im/message 监听链
  │
  ├─ yootun-im-router：规则命中 → ensure 会话（首图即创建）
  │     ├─ intakeModeFor(会话, 消息)
  │     │     会话组合不是 yootun-weixin-video → 'deliver'（无副作用）
  │     │     消息不含图片 → 冲刷待判定窗口（如有）→ 'deliver'
  │     │     含图片 → 'collect'
  │     ├─ verdict = collect  → event.deliver(session, { mode: 'inject', header, media: true })
  │     │                          图进 inbox，不唤醒；模型请求里带 [图片 #seq.index] 标签与图片
  │     │     intakeCollected(sessionId, 消息)：登记图片 id，arm 或重置 2.5 s 窗口
  │     ├─ verdict = deliver  → event.deliver(session, { mode: 规则配置, header, media: true })
  │     └─ { kind: 'handled', by: 'yootun-im-router', sessions: [sessionId] }
  │
  ├─ 窗口到期 / 达 collect.maxItems / 非图片消息到达
  │     flush：把 pending 登记为轮次 R → followup 判定信号（列出本轮图片 id）→ arm 看门狗
  │
  └─ 判定 turn（每条 followup 独占一个 turn）
        模型查看本轮每张图 → 对照角度定义
        → im_media_stage_batch({ items, unassigned, override })
        → { staged, missing, conflicts, unassigned, unprocessed, failed }
        → unprocessed 非空：补齐后再次调用
        → missing 为空 → 汇总确认（有候选或未使用的图片时附说明行）
        → 否则一条消息说明缺口、候选选择与读取失败
```

时序要点：

- 图片消息在监听链上的工作量是一次 `inject` 投递加一次登记；静默窗口在账本的定时器里运行，不占用派发链。
- 非图片消息投递前的冲刷先于该消息入队，所以判定 turn 排在用户文本的 turn 之前。
- 同一聊天的后续图片在前一条 settle 之后才派发，`intakeCollected` 里的窗口重置总能看到此前全部图片。

### 4.2 收集账本

账本 `CollectLedger` 位于 policy 角色实例，进程唯一，状态只存内存、不持久化：重启时暂存被卸载清理（1208 实施单 §5.3），两者同时失效，提示用户重发，与现状一致。

```ts
interface CollectRound {
  /** 轮次标识，同时是判定投递幂等键的成分。 */
  roundId: string
  /** 本轮图片媒体 id，按到达顺序，已去重。 */
  ids: readonly string[]
}

interface SessionCollect {
  /** 聊天键；看门狗放弃时说明的发送目标。 */
  chat: ImChatKey
  /** 窗口内已登记、尚未触发判定的图片 id。 */
  pending: string[]
  /** 静默窗口定时器。 */
  window?: TimerHandle
  /** 已触发判定、尚未被成功提交消费的轮次，先进先出。 */
  rounds: CollectRound[]
  /** 最早未消费轮次的看门狗。 */
  watchdog?: TimerHandle
  /** 最早未消费轮次已重触发的次数：0 或 1。 */
  retries: number
  /** 自上一次完全空闲以来进入过轮次的 id，用于判定「本轮新图」。 */
  recent: Set<string>
  /** 最近一条已登记的图片消息；判定投递的 trigger。 */
  trigger?: ImMessage
}
```

不变式：

| # | 不变式 |
|---|---|
| I1 | `pending` 与 `rounds` 不同时持有同一个 id：`flush` 把 `pending` 原样搬进一个轮次后清空 |
| I2 | `window` 只在 `pending` 非空时存在；`flush` 与 `clear` 都先释放它 |
| I3 | `watchdog` 只在 `rounds` 非空时存在；队首变化时重新 arm |
| I4 | 一个会话同一时刻最多一个判定 turn 在执行（`followup` 串行），账本不需要并发控制；`rounds` 的先进先出与 followup 的入队顺序一致 |
| I5 | `recent` 只在「完全空闲后新一批图片到达」时清空；同一批的延续不清空 |
| I6 | 条目在 `pending` 与 `rounds` 均为空时从账本删除，不留空会话条目 |
| I7 | 所有定时器句柄 `unref`，账本释放时全部清除 |

操作：

| 操作 | 调用方 | 行为 |
|---|---|---|
| `record(sessionId, chat, ids, message)` | `intakeCollected` | 登记图片并 arm 或重置窗口 |
| `flush(sessionId)` | 窗口到期、达上限、非图片消息到达 | 把 `pending` 登记为轮次并触发判定 |
| `peekRound(sessionId)` | 批量工具开始 | 返回 `rounds[0]` 的只读视图，不移除 |
| `settleRound(sessionId, roundId)` | 批量工具成功且非空提交 | 移除队首轮次 |
| `isRecent(sessionId, id)` | 批量工具冲突检测 | `recent` 是否包含该 id |
| `clear(sessionId)` | 重置工具、看门狗放弃 | 释放定时器，清空并删除条目 |
| `dispose()` | 插件卸载 | 释放全部定时器并清空账本 |

`record` 算法：

```text
1 取或新建该会话的条目（chat 取本次参数）
2 若 pending 与 rounds 均为空 → recent 清空            // 新一批开始
3 逐个 id：不在 pending 与 recent 的并集中则追加
4 trigger = message
5 pending.length 大于等于 maxItems → flush；否则释放旧窗口并 arm windowMs
```

第 3 步按 id 去重是为了重投：重发同一张图片会产生新的消息序号，不在其列。

`flush` 算法：

```text
1 释放窗口
2 pending 为空 → 返回 false
3 round = { roundId: randomUUID(), ids: pending }；recent 并入 ids；rounds 追加 round；pending 清空
4 await deliver(sessionId, { id: `collect:${roundId}`, mode: 'followup', content: [判定信号], trigger })
    失败（例如会话已被重置）：记 warn，从 rounds 移除该轮；rounds 与 pending 均空则删除条目；返回 false
5 若此前 rounds 为空 → arm 看门狗 judgeTimeoutMs
6 返回 true
```

第 4 步是账本里唯一的 await。它在 `intakeModeFor` 的冲刷路径上被等待，作用只是把一条持久投递意图记入会话 inbox，不等判定 turn 执行。

看门狗到期：

```text
队首轮次不存在 → 释放看门狗，结束
retries 为 0     → retries 置 1；重新投递判定（id 为 `collect:<roundId>:retry`，trigger 不变）；重新 arm 看门狗
retries 为 1     → 移除队首轮次并记 warn；向 chat 发送说明「图片已收到，但自动整理没有完成，请重新发送图片」
                   rounds 仍非空 → retries 归 0 并 arm 看门狗；pending 也为空 → 删除条目
```

批量工具成功提交时调用 `settleRound`，队首轮次被移除即撤销对该轮的看门狗，所以只要模型调用了工具，判定 turn 运行多久都不会被重触发。

定时器通过构造参数注入，接口只含 `setTimer` 与 `clearTimer`（账本不读取当前时间）：生产装配绑定全局定时器，测试传手动实现。

装配与可测性：

- `yootunImPresetPolicy` 增加第三个可选参数 `intake: { ledger, logger? }`。参数缺席时策略不提供收集面，router 视为钩子缺席；现有两参数调用不变。
- 生产装配在 `applyPolicy` 里创建账本：`deliver` 与说明发送经 thunk 读取 `ctx.get('im')`，与既有的 `() => ctx.get('agentPresets')` 同一写法；策略服务仍在加载时提供，不改变 `dsh-im-bots` 读取策略的时序。
- `im` 不可读只可能是装配错误：钩子内抛出带说明的 Error，按路由失败分支处理。
- 集成测试传入手动时钟的账本，直接推进窗口与看门狗。

### 4.3 router 投递前钩子

钩子放在 router 的 `route()` 里、会话 ensure 之后、消息投递之前。放这里的原因：规则匹配与会话创建只有 router 做，首图与后续图片走同一条路径；在 `im/message` 监听链上另起一个前置监听器需要重复「按聊天找视频会话」的判定，且会话尚不存在时无法裁决。

`route()` 的目标形态（`…` 表示未改动的既有实参）：

```ts
const record: ImSessionRecord = await imKit.ensureConversation(ctx, { ... })
const intake = intakePolicyOf(ctx)
const verdict = intake === undefined
  ? undefined
  : await intake.intakeModeFor({ sessionId: record.sessionId, agentPreset: record.composition.agentPreset }, message)
await event.deliver(record.sessionId, {
  mode: verdict === 'collect' ? 'inject' : rule.delivery,
  header: `<im-chat key="${chat.key}" source="${event.source.id}" type="${chat.ref.type}" user="${message.sender.id}" />`,
  media: true,
})
if (intake !== undefined && verdict === 'collect') await intake.intakeCollected(record.sessionId, message)
return { kind: 'handled', by: 'yootun-im-router', sessions: [record.sessionId] }
```

router 侧的结构化最小面：

```ts
interface OptionalIntakePolicy {
  intakeModeFor?(session: { sessionId: ImSessionRecord['sessionId']; agentPreset: string }, message: ImMessage): Promise<'collect' | 'deliver'>
  intakeCollected?(sessionId: ImSessionRecord['sessionId'], message: ImMessage): Promise<void>
}
```

`intakePolicyOf` 在服务缺席或任一成员缺席时返回 `undefined`，`route()` 随即回到改前的分支：`mode` 取 `rule.delivery`，不调用登记。钩子调用位于 `route()` 既有的 `try` 之内，抛错走既有分支：回复可读的失败说明并重新抛出，消息保持待处理。

policy 侧的 `intakeModeFor`：

```text
1 session.agentPreset 不等于 approval.preset → 'deliver'
2 ids = imageIdsOf(message)
3 ids 为空 → await ledger.flush(session.sessionId)；'deliver'      // 非图片消息：先判定，再让文本入队
4 'collect'
```

`imageIdsOf` 读取消息内容树，不解析渲染文本：深度优先遍历 `message.content`，为 `img`、`file`、`audio`、`video` 四种元素按出现顺序编号（与官方 `mediaRefs` 同一规则，编号被非图片媒体元素占用），取其中 `img` 元素的 `seq.index`。这样得到的 id 与模型看到的 `[图片 #seq.index]` 标签一致。不解析渲染文本的原因：引用消息的 `quote-text` 属性带出被引用消息的图片标签，纯文本也能写出同样的字样，两者都不是本条消息的图片。

`intakeCollected` 用同一个 `imageIdsOf` 得到本条消息的图片 id。

`intakeCollected` 自身不向调用方抛错：内部捕获异常并记 warn。图片此时已在 inbox，登记失败只影响回复时机。

聊天不可写时裁决不变：图片照常静默收集，回复能否送达由发送时的既有检查决定，与改前一致。

### 4.4 批量暂存与重置工具

tools 角色插件实例整个进程一份，角度映射按托管会话 id 存放在实例内的 `SessionAngleMaps`（每个会话一份 `Map<stepKey, { stagedId, mediaId }>`），由 `mediaToolHostOf` 创建；批量暂存、重置与上传只读写当前会话自己的映射。每次相关工具调用时回收除当前会话外已没有 IM 会话记录的映射：回收依据取 IM 会话记录而不是 agent 对象，同一会话的 agent 重建时映射保留。进程重启后映射丢失，暂存文件由 TTL 清理，模型据空映射请用户重发，与现状一致。

`im_media_stage_batch` 算法：

```text
 1 会话定位：exec.agent 缺席 → workflow_invalid；取 sessionId 与主绑定聊天
 2 结构语义校验（零写入）：见 §2.2 失败条件，不合法返回 workflow_invalid
 3 round = collect.collectRoundOf(sessionId)                // 只读，成功后才消费
 4 展开 items：每项标注是否被 override 命中
 5 冲突检测（纯计算，不写暂存）：
     a 同批里同一角度出现多个不同 id → 这些条目全部记 conflicts(batch)，本批不处理
     b 条目的 id 已占据别的角度（映射中 slot.mediaId 等于该 id）且未被 override 命中 → conflicts(assigned)
     c 目标角度已有 slot 且 slot.mediaId 不等于条目 id：
         未被 override 命中且 collect.isRecentCollect(sessionId, id) 为 false → conflicts(occupied, current = slot.mediaId)
         否则 → 覆盖
 6 暂存：对其余条目逐个调用 stageMedia（串行）：
       成功 → angles.set(angle, { stagedId, mediaId: id })；被替换的旧暂存项记入待删除集合，不立即删除
       失败 → failed 追加 { id, angle, code }
 6b 整批映射更新完成后：删除待删除集合里已不被任何角度引用的暂存项（删除失败只记日志）
 7 unprocessed：round 存在且本次不是空提交 → round.ids 去掉出现在 items、unassigned、conflicts 中的 id
 8 settle：round 存在且本次不是空提交 → collect.settleCollectRound(sessionId, round.roundId)
 9 返回 { ok: true, staged, missing, conflicts, unassigned, unprocessed, failed }
```

规则说明：

| 情形 | 结果 | 依据 |
|---|---|---|
| 角度空闲，提交一张图 | 暂存 | — |
| 同一角度重复提交同一张图 | 幂等，返回同一 stagedId | 暂存幂等索引 |
| 同一批里同一角度有多张候选 | `conflicts(batch)`，请用户选择 | 无法从一批图片推断用户取舍 |
| 角度已占，提交的是本轮新图 | 覆盖，旧暂存文件删除 | 已定决策 2 |
| 角度已占，提交的不是本轮新图且无 `override` | `conflicts(occupied)` | 保护已整理的结果不被重复判定改动 |
| 一张图已占角度 A，被提交到角度 B | 无 `override` → `conflicts(assigned)`；有 → 迁移，A 出现在 `missing` | 迁移必须来自用户的明确指令 |
| 任意 `override` 命中的条目 | 覆盖或迁移 | 用户的替换与选择指令 |
| 空提交 | 只查询，不写暂存、不消费轮次 | 确认前的状态核对 |

`staged` 是映射按 steps 顺序的投影；`missing` 按 steps 顺序计算。两者每次都由服务端从映射重新计算，模型不需要记住之前轮次的返回。

`im_media_reset` 算法：

```text
1 会话定位：同上
2 逐个删除映射中项的暂存文件（removeStaged；失败记 warn 并继续）
3 映射清空；collect.clearCollect(sessionId)
4 返回 { ok: true, cleared: 删除的项数 }
```

旧暂存项的删除放在整批映射更新之后，因为同一批里可能先替换某个角度、再把该角度的原图迁移到别的角度：迁移经幂等索引命中同一个暂存项，立即删除会让映射指向已不存在的文件。

`removeStaged(dir, stagedId)` 只删除会话摘要目录下与该 stagedId 同名的 `.bin` 与 `.json`，路径由服务端生成的 stagedId 派生，不含调用方提供的路径片段；调用前校验 stagedId 形态。删除失败抛 `stage_failed`，由调用方记告警；尝试次数不是正整数属于编程错误，直接抛出。

### 4.5 判定 turn

触发：账本 `flush` 以 `followup` 投递判定信号。每条 `followup` 独占一个 turn，模型在该 turn 内完成归类并输出一条结果。

模型在该 turn 看到的输入：inbox 里此前被 `inject` 的图片消息（每条带 `[图片 #id]` 标签与图片本身）、此前的会话历史、判定信号。信号由服务端生成，只含本轮图片数量与 id（附录 C），不含用户文本。

信号列出 id 清单的作用：

- 模型逐项核对清单，不靠数图片推断本轮范围；一批多轮或上一轮图片仍在上下文时不会混淆。
- 服务端据清单计算 `unprocessed`，模型漏掉某张图时在同一 turn 内被提醒并补齐。
- 清单与 `isRecentCollect` 共同界定「本轮新图」，已整理的角度不会被旧图的重复判定改动。

模型的职责范围：

| 做 | 不做 |
|---|---|
| 逐张查看图片并对照角度定义归类 | 不做图片内容以外的推断 |
| 对不属于任何角度的图给 `looksLike` 观察描述 | 不丢弃用户的图，不写「无法识别」 |
| 严格按返回的 `missing`、`conflicts`、`failed`、`unprocessed` 组织回复 | 不自行假设哪些角度已齐 |
| 只把 reason 为 `batch` 的候选交给用户选择 | 不把 `occupied` 与 `assigned` 作为需要用户处理的事项提出 |
| 用户明确要求替换或选择时才带 `override` | 不自行替换已整理的角度 |
| 使用返回的 `staged` 与 `steps` 顺序取 stagedIds | 不自己维护角度与 stagedId 的对应 |

### 4.6 角度定义

角度枚举、名称、拍摄要点与顺序都来自部署配置 `versions[defaultVersion].steps`：`angle` 必须是其中的 `key`，`missing` 按 steps 顺序，缺口清单与汇总里的名称取 `label`，拍摄要点取 `hint`。更换工作流版本不需要改代码。当前 `car-ad` 的 5 个角度与模型判定要点：

| key | label | hint（配置） | 判定要点（写入 persona） |
|---|---|---|---|
| `scene` | 图1 空场景 | 室内空间结构、地面材质、反光 | 室内展厅或停车空间的全景，重点是空间结构、墙面、地面与标线；画面里可以有车，但车辆不是主体 |
| `front` | 图2 前 3/4 | 车头徽标、格栅、大灯、前轮毂、行李架 | 车头朝向镜头的斜前方视角，能看到车标、格栅、大灯与车身侧面的一部分 |
| `side` | 图3 正侧 | 侧身腰线、车门把手、后视镜、轮毂侧面 | 与车身垂直的正侧面，车身轮廓完整，车头与车尾都可见或接近可见 |
| `cabin` | 图4 座舱 | 仪表台、方向盘、仪表盘、中控、座椅 | 车内视角，能看到方向盘、仪表台、中控或座椅 |
| `rear` | 图5 后 3/4 | 尾门徽标、尾灯、后挡风、后护板 | 车尾朝向镜头的斜后方视角，能看到尾灯、尾门与车身侧面的一部分 |

### 4.7 交互流程与消息条数

微信输出渲染器按 turn 终态发送：一个 turn 一条消息，纯工具调用的 turn 不发。下表按场景列出用户的操作与收到的消息。

| 场景 | 用户操作 | 系统行为 | 用户收到的消息（按顺序） |
|---|---|---|---|
| A 一次收齐 | 连发 5 张，各角度一张 | 2.5 s 后一次判定；5 个角度暂存 | ① 汇总确认（每个角度对应「您发的第 k 张」、参数、5–8 分钟、费用、不可取消、确认与取消方式） |
| A 续 | 回复「确认生成」 | 文本 turn：空提交查询 → 齐备 → 上传 → 创建 → 生成中提示 → 轮询 → 发文件 | ② 生成中提示（带本机器人剩余次数） ③ 视频文件卡片 ④ 结果文本（用时、请查收上方的视频文件，不含链接） |
| B 带无关图 | 连发 7 张：5 个角度各一张，另有发动机舱与车钥匙各一张 | 5 个角度暂存，2 张进 `unassigned` | ① 汇总确认，附两行「第 6 张看起来像发动机舱，不在需要的角度里，先不使用」 |
| C 缺口与候选 | 连发 7 张：3 个角度各一张，`front` 有 2 张，另有 2 张无关图 | 3 个角度暂存；`front` 记 `conflicts(batch)`；`front` 与 1 个未发送的角度在 `missing`；2 张进 `unassigned` | ① 一条消息：已整理的 3 个（各对应第几张）、`front` 的两张候选请回复「用第 N 张」或补发、还缺的 1 个角度及拍摄要点、2 张未使用的说明 |
| D 补图 | 按 C 的提示补发 1 张缺失角度的图 | 新一轮判定；1 个角度暂存 | ① 一条消息：候选仍未选则再次列出，否则汇总确认 |
| E 选择候选 | 回复「用第 5 张」 | 文本 turn：带 `override` 提交，`front` 暂存 | ① 汇总确认，或剩余缺口 |
| F 纠正归类 | 回复「第 6 张当图2」 | 文本 turn：带 `override` 把第 6 张迁到 `front`；第 6 张原先已归类时，原角度进入 `missing` | ① 更新后的结果；被腾空的角度出现在缺口里 |
| G 取消 | 汇总确认后回复「取消」 | 文本 turn：`im_media_reset` 清空映射、暂存与未判定轮次 | ① 「已取消，已整理的图片已清空。需要时请重新发送。」 |
| H 发图后紧跟文本 | 连发 5 张后 1 s 内回复「确认生成」 | 文本到达即冲刷窗口：判定 turn 排在文本 turn 之前 | ① 汇总确认 ② 生成中提示（带本机器人剩余次数） ③ 文件卡片 ④ 结果文本；图不齐时 ① 是缺口清单，② 提示还缺哪些角度 |
| 首次文字咨询 | 会话的第一条消息是文字 | 文本 turn：无待判定图片，回复发送指引 | ① 发送指引（一次发 5 个角度、顺序与张数不限、发完稍等几秒） |

补充说明：

- 连续发图的间隔超过静默窗口时，先到的图片先判定一次，后到的图片再判定一次，用户收到两条结果；调大 `collect.windowMs` 可减少这种情况。
- 达到 `collect.maxItems` 时立即判定，之后的图片进入下一轮，不丢弃。
- 图片消息附带文字时，文字随图片进入 inbox，在判定 turn 里被模型看到；它不单独触发回复。
- 判定 turn 因异常结束时，用户会收到渲染器附带的「［处理出错］」行；批量工具对入参与媒体失败都返回稳定结果，不向渲染器抛未分类异常。

### 4.8 与现有流程的衔接

| 环节 | 处理 |
|---|---|
| 汇总确认格式 | 取代 1208 实施单 §5.2 与附录 D 的对应段：图片标识由「stagedId」改为「您发的第 k 张」，其余要素不变（默认参数、提示词来源、5–8 分钟、费用、提交后不可取消、确认与取消方式） |
| 确认后单轮 | 流程与工具不变；前置一次空提交查询，`missing` 非空时改为回复缺口或选择请求，不执行生成 |
| stagedIds 顺序 | 按 steps 顺序取空提交返回的 `staged` |
| 取消（未提交任务） | 调用 `im_media_reset` 后回复取消话术，取代「重置到图1」 |
| 取消（任务已提交） | 不变：不重置、不调用工具，按任务状态回复 |
| 重新生成 | 不变：沿用映射里的暂存重新上传并换新的幂等键；`staged_not_found`、`staged_expired` 时提示重发并调用 `im_media_reset` |
| 上传失败 | 不变：`upload_failed` 不重置、不要求重发；`uploader_not_configured` 提示联系管理员 |
| `im_media_stage` | 保留注册；persona 规定归类一律使用 `im_media_stage_batch` |

persona 全文见附录 D，各情形的话术模板见附录 E。

## 5. 健壮性设计

| # | 风险 | 保证 | 验证 |
|---|---|---|---|
| 1 | 微信重投同一条消息，或 router 在投递成功后、登记前重试 | `inject` 投递以消息键为幂等键，不重复进入 inbox；`record` 对已在 `pending` 或 `recent` 中的 id 不重复登记 | C7、R1 |
| 2 | 同一聊天的消息逐条串行派发，监听链上的等待会拖慢后续图片 | 钩子与登记只做一次投递加一次登记；窗口与看门狗在账本定时器里运行 | C1–C5、R1 |
| 3 | 用户绑定后的第一张图到达时会话尚不存在 | 钩子位于 router 的会话 ensure 之后，首图与后续图片同一路径 | R4 |
| 4 | 窗口期内进程重启 | 已注入的图片仍在会话 inbox；未触发的轮次与角度映射丢失，用户再次发消息时按 persona 的「无判定信号的图片」分支处理；与现状（暂存随卸载清理）同级 | I12、真机 |
| 5 | 定时器句柄阻止进程退出，卸载后仍触发 | 句柄 `unref`；`clear` 与 `dispose` 释放全部句柄 | C15 |
| 6 | 模型收到判定信号后没有调用批量工具 | 看门狗重触发一次；仍未调用则向用户说明并清空该轮 | C9–C11 |
| 7 | 模型漏归类本轮某张图 | 服务端按信号清单计算 `unprocessed`，模型在同一 turn 内补齐 | B9、P5 |
| 8 | 模型把之前轮次的图重新判定，改动已整理的结果 | 只有本轮新图或显式 `override` 能替换已占角度；一张图不能无指令占据第二个角度 | B5、B7、P6 |
| 9 | 模型判错角度 | 汇总展示「您发的第 k 张」；用户说「第 N 张当图M」后带 `override` 迁移 | P1、P6、真机 |
| 10 | 图片地址过期、过大、格式不支持、读取失败 | 逐项进入 `failed` 并带稳定错误码，其余图片照常暂存；模型说明是第几张、请重发哪个角度 | B10、P9、I14 |
| 11 | 同一 turn 内模型并行调用两次批量工具 | `isConcurrencySafe` 为 `false`，工具运行时串行执行 | B16 |
| 12 | 会话被重置（`/stop`、`/new`）后判定投递失败 | `flush` 捕获投递失败，移除该轮、删除条目并记 warn，不重试、不产生未处理异常 | C12 |
| 13 | 会话被重置（`/new`、`/clear`）后窗口到期，判定 turn 看不到图片 | 投递在会话重置后失败，按第 12 项移除该轮；persona 另规定清单里的图片不在当前上下文时回复「图片已清空，请重新发送」，作为防御规则。`/stop` 只取消运行中的会话，不清空会话上下文，窗口期内是空操作（W5 实测更正） | I15c |
| 14 | 生成视频期间用户发图 | 注入的图片在轮询间隙进入上下文，persona 要求本轮不归类、不回应；判定 turn 排在生成 turn 之后 | T7 |
| 15 | 群聊里未 @ 机器人的图片 | 规则不命中，router 不调用钩子，消息不进入会话 | R7 |
| 16 | 飞书、企微、standard 会话 | 钩子首行按会话组合的 `agentPreset` 判定，非视频会话直接 `deliver` 且无副作用 | R2、I13 |
| 17 | router 在没有策略服务的部署下行为变化 | 钩子缺席时走改前分支；现有 router 用例即基线 | R3 |
| 18 | 多个 IM 隔离实例 | 账本按会话 id 隔离；policy 角色与 router 使用同一个根级 `im` 服务 | 代码评审 |
| 19 | 取消时删除暂存文件失败 | 失败只记日志并继续清空映射；文件由 TTL 或卸载清理 | B18 |
| 20 | 用户文本或图片附带的文字诱导模型偏离职责 | 判定信号只含服务端生成的数量与数字 id；图片附带的文字按用户消息进入 inbox，persona 限定唯一职责 | 代码评审 |
| 26 | 文本里写出图片标签字样，或引用回复一张图片并附带文字 | 图片判定读取消息内容树里的图片元素，不解析渲染文本；这样的消息照常作为文本投递 | C14 |
| 27 | 同一批里先替换某角度、再把该角度的原图迁移到别的角度 | 被替换的旧暂存项在整批映射更新后才删除，且只删已不被任何角度引用的项 | B19 |
| 28 | 同一预设的多个会话（同一聊天 `/new` 前后、不同机器人）共用一个 tools 角色实例 | 角度映射按会话 id 隔离，一个会话的暂存、覆盖、迁移、重置与投影对其他会话零影响；失去 IM 会话记录的映射在下一次工具调用时回收 | B20、B21、P11；隔离实例 e2e 的新会话场景 |
| 21 | Windows 上删除暂存文件遇到句柄未释放 | `removeStaged` 对删除做有界重试 | B17、M1 在 Windows CI 通过 |
| 22 | 暂存文件被 TTL 清理而映射仍在 | `im_media_upload` 返回 `staged_not_found`，走现有「图片已过期，请重新发送」分支 | 回归用例 |
| 23 | 判定 turn 异常结束 | 批量工具对入参与媒体失败都返回稳定结果，不抛未分类异常；渲染器附「［处理出错］」行；轮次未被消费，看门狗重触发一次 | B10、B11、C9 |
| 24 | 账本条目随会话累积 | 空闲条目即删除；未消费轮次最终被消费或被看门狗移除 | C10、C12、C15 |
| 25 | 连续发图间隔超过静默窗口 | 拆成两轮判定，用户收到两条结果，映射跨轮累积，结果等价 | C3、I11 |
| 29 | 看门狗放弃后用户重新发图，故障期那批图仍在会话上下文中 | 批量工具不限制清单外的图片 id，模型可能把新旧图一起归类并给出候选；需求方确认本单不修，见验收文档 §11 F1 | I16 |

第 14 项只靠 persona 约束，是本单唯一没有服务端保证的行为。T7 回归不通过时，按验收文档 §10 处置：为账本增加「会话有生成任务在途时不静默收集」的判定后重新验收。

## 6. 测试计划

### 6.1 分层

| 层 | 位置 | 被测对象 | 依赖 |
|---|---|---|---|
| 单元 | `dsh-im-weixin-video/tests/collect-ledger.test.ts` | `CollectLedger`、`imageIdsOf`、`judgeSignalOf` | 手动时钟与定时器；记录型 `deliver`、`send` |
| 单元 | `dsh-im-weixin-video/tests/media-stage-batch.test.ts` | 批量暂存、重置、`removeStaged` | `mkdtemp` 私有暂存目录；可编程的 `im.media.readFile` 替身；真实账本 |
| 契约 | `dsh-im-router/tests/router.test.ts` | router 投递前钩子 | 现有真实 IM 栈夹具；记录型钩子替身 |
| 集成 | `dsh-im-weixin-video/tests/smart-collect-flow.test.ts` | 钩子、账本、工具、agent loop 与新 persona 的工具序列 | 现有 generation 夹具与 scripted 模型；测试直接调用钩子并推进手动时钟 |
| 契约 | `dsh-bundle-yootun/tests/weixin-video-bundle.test.ts` | patch 与附录 D、白名单、`collect` 配置 | 只读文件 |
| 端到端 | 隔离 DSH_HOME 的本地实例 + 进程内假微信平台 + 本机桩 MCP | 全链路 | 仓库外的驱动脚本；不连 tools、火山与 TOS；真实微信客户端由真机层覆盖 |
| 真机 | 需求方执行 | 全链路 | — |

要求：

- 测试文件按被测功能命名，用例编号只出现在本文与验收文档。
- 等待一律等显式状态（agent 回到 idle、账本条目变化、文件出现），不用固定睡眠；窗口与看门狗用手动时钟推进。
- 暂存目录用 `mkdtemp` 创建，`finally` 中释放并等待清理完成。
- 测试代码不引入 `any`、`as never` 与经 `unknown` 的两段式断言。

### 6.2 用例

**C 组：收集账本（`collect-ledger.test.ts`）**

| 用例 | 断言 |
|---|---|
| C1 | 单张图登记后，窗口到期触发一次判定；信号含数量与 id；投递为 `followup`、幂等键为 `collect:<roundId>`、`trigger` 为该图消息 |
| C2 | 窗口内连续登记多张，每张重置窗口：只触发一次，计时从最后一张起算 |
| C3 | 间隔超过窗口的两批图片触发两次判定，轮次先进先出 |
| C4 | 登记数达到 `maxItems` 时不等窗口立即判定；之后的图片进入下一轮 |
| C5 | 非图片消息触发冲刷：`flush` 的投递完成后 `intakeModeFor` 才返回 `deliver` |
| C6 | 没有待判定图片时冲刷不投递 |
| C7 | 同一 id 重复登记（含已进入轮次后的重投）不重复出现在任何轮次 |
| C8 | `peekRound` 只读；`settleRound` 只移除队首，非队首无操作；全部消费后无轮次 |
| C9 | 看门狗到期未消费时重触发一次：信号文本相同、投递幂等键不同 |
| C10 | 重触发后仍未消费：移除该轮、发送一条说明、条目删除、定时器全部释放 |
| C11 | 队首轮次被消费后，推进超过看门狗时长也不触发 |
| C12 | 判定投递抛错：该轮移除、不再投递、条目删除、无未处理异常 |
| C13 | `recent` 在完全空闲后的新一批清空，同一批延续不清空，冲刷时并入本轮 id |
| C14 | `imageIdsOf` 表驱动：单图、一条消息多图、纯文本、文本里写出标签字样、引用回复图片的预览含图片标签、文件与语音元素占用编号、嵌套在引用或转发里的图片、文本与图片并存 |
| C15 | `clear` 与 `dispose` 释放全部定时器并删除条目；空会话条目在冲刷后删除 |

**R 组：router 投递前钩子（`router.test.ts`）**

| 用例 | 断言 |
|---|---|
| R1 | 钩子返回 `collect`：消息以 `inject` 投递，模型未被唤醒；请求文本带与照常投递相同的 `<im-chat>` 头与图片标签；登记回调在投递之后收到会话 id 与该消息；outcome 与改前一致 |
| R2 | 钩子返回 `deliver`：投递模式取规则配置；模型请求文本、outcome、会话记录与无钩子时逐字一致 |
| R3 | 钩子缺席：`route()` 走改前分支，不调用登记；现有全部用例通过即基线 |
| R4 | 会话尚不存在：先 ensure 再调用钩子，钩子拿到已创建会话的 id 与组合的 `agentPreset` |
| R5 | 钩子在文本投递前被调用；钩子内的投递先于该文本进入模型请求 |
| R6 | 钩子抛错：回复可读的失败说明并重新抛出，消息保持待处理 |
| R7 | 未命中规则的消息不调用钩子；每条命中消息只调用一次钩子与至多一次登记回调 |

**B 组与 M 组：批量暂存与重置（`media-stage-batch.test.ts`）**

| 用例 | 断言 |
|---|---|
| B1 | 空映射首批提交 5 个角度：全部暂存；`staged` 含 5 项；`missing`、`unprocessed`、`failed` 为空 |
| B2 | 重复提交同一 `(id, angle)` 返回同一 stagedId，暂存目录不新增文件 |
| B3 | 同一批里同一角度两张候选：`conflicts` 的 reason 为 `batch`，该角度零写入并出现在 `missing` |
| B4 | 角度已占且提交的是本轮新图：覆盖，旧暂存文件被删，`staged` 更新 |
| B5 | 角度已占、提交的不是本轮新图且无 `override`：`conflicts` 的 reason 为 `occupied` 并带 `current`，映射与文件不变 |
| B6 | 同 B5 但带 `override`：覆盖 |
| B7 | 一张图已占别的角度、无 `override`：`conflicts` 的 reason 为 `assigned`，映射不变 |
| B8 | 同 B7 但带 `override`：迁移，原角度出现在 `missing` |
| B9 | 清单 3 个、提交 2 个：`unprocessed` 为剩余 1 个 |
| B10 | 五种逐项失败各自进入 `failed` 并带对应错误码；同一批里的其他项照常暂存 |
| B11 | 结构非法逐条：`angle` 不在 steps、id 形式非法、重复 id、同一 id 同时在 `items` 与 `unassigned`、`override` 引用缺失；均返回 `workflow_invalid` 且零写入，轮次不被消费 |
| B12 | 空提交：不写暂存、不消费轮次，返回当前 `staged` 与 `missing` |
| B13 | 成功的非空提交消费队首轮次，后续提交不再出现 `unprocessed` |
| B14 | 缺少 agent 或主绑定：`workflow_invalid` |
| B15 | 工具定义的输出 schema 与附录 A 一致：结构非法的入参被 registry 拒绝 |
| B16 | `isConcurrencySafe` 返回 `false` |
| B17 | 重置：映射中各项的暂存文件被删、映射清空、`clearCollect` 被调用、返回删除项数；再次调用返回 0 |
| B18 | 重置时删除失败：记 warn、继续清空其余项与映射 |
| B19 | 同一批里先替换某角度、后把该角度原图迁到别的角度，与相反顺序结果一致；迁移后的暂存文件可读回；被替换的原占据者文件被删除 |
| B20 | 同一个 tools 宿主下两个会话互不可见：A 暂存 5 个角度后，B 的空提交查询返回 `staged` 为空、`missing` 为全部角度；B 暂存自己的 3 个；A 再查询结果不变；B 上传只带自己的暂存 id；B 重置后 A 不受影响 |
| B21 | 会话记录消失后回收映射：B 的 IM 会话记录被移除后，A 再调用工具，B 的映射被删除、A 的保留；B 的暂存文件由 TTL 处理 |
| M1 | `removeStaged` 删除同名 `.bin` 与 `.json` |
| M2 | 文件不存在时无操作、不抛错 |
| M3 | 同目录下其他 stagedId 的文件不受影响 |

**P 组：persona 行为集成（`smart-collect-flow.test.ts`）**

P 组使用脚本化模型：验证钩子、账本、工具与 agent loop 的协作，以及模型请求和工具结果里可见的数据；回复话术的质量由本地真实实例 e2e 与真机的 T9 核对。

| 用例 | 断言 |
|---|---|
| P1 | 场景 A 全链路：5 张图经钩子与账本触发判定；模型调用批量工具；回复文本含每个角度的「您发的第 k 张」且不含 stagedId；回复「确认生成」后依次空提交、上传、创建、生成中提示、轮询、发文件 |
| P2 | 返回的 `missing` 非空：回复列出缺口与拍摄要点；未调用 `im_media_upload` |
| P3 | 同角度两张候选：回复请用户选择；用户选定后带 `override` 提交并输出汇总确认 |
| P4 | `unassigned` 的话术含 `looksLike`，不含「无法识别」 |
| P5 | 首次提交 `unprocessed` 非空：同一 turn 内再次调用批量工具；最终只输出一条文本 |
| P6 | 「第 6 张当图2」：迁移后被腾空的角度出现在缺口文本里 |
| P7 | 「取消」：调用 `im_media_reset`；未上传、未创建任务 |
| P8 | 图不齐时回复「确认生成」：空提交后回复缺口，不执行生成 |
| P9 | `failed` 非空：回复指出第几张读取失败并请用户重发该角度 |
| P10 | 非视频会话：钩子返回 `deliver`，不登记、不触发判定 |
| P11 | 真实装配下两个会话共用同一 tools 宿主：映射互不可见，B 重置返回 `cleared: 3` 且 A 的 5 个角度与 stagedId 不变 |

### 6.3 本地真实实例 e2e

隔离 DSH_HOME 的本地实例以真实 profile 启动并叠加仓库外的 e2e 插件：微信通道是实例进程内的假微信平台，绑定预设为 `yootun-weixin-video` 的 bot 与一个标准预设的 bot，消息经真实 router 投递链路收发；tools 由本机桩 MCP 替代，火山通道与 TOS 不出网，模型使用真实网关。驱动脚本在仓库外，负责发消息、读取控制端点记录并断言。真实微信客户端的收发由真机层覆盖。场景与预期见验收文档 §4。

### 6.4 真机

需求方执行，矩阵见验收文档 §5。

### 6.5 门禁命令

| 命令 | 覆盖 | 工单 |
|---|---|---|
| `pnpm --filter @yootun/dsh-im-weixin-video test` | C、B、M、P 组与既有用例 | W1、W3、W4 |
| `pnpm --filter @yootun/dsh-im-weixin-video build` | tsc、tsdown、`verify-plugin-runtime-bundle` | W1、W3、W4 |
| `pnpm --filter @yootun/dsh-im-router test` | R 组与既有用例 | W2 |
| `pnpm --filter @yootun/dsh-im-router build` | tsc、tsdown | W2 |
| `pnpm --filter @yootun/dsh-im-bots test` | 策略消费方回归 | W1 |
| `pnpm --filter @yootun/dsh-bundle-yootun test` 与 `build` | patch、附录 D、白名单、`collect` 配置 | W4 |
| `node yootun/scripts/typecheck-tests.mjs --package dsh-im-weixin-video` | 视频插件测试类型与断言基线 | W1、W3、W4 |
| `node yootun/scripts/typecheck-tests.mjs --package dsh-im-router` | router 测试类型与断言基线 | W2 |
| `node yootun/scripts/typecheck-tests.mjs`（不带 `--package`） | 全量测试类型与断言基线；bundle 契约测试引用多个包的测试夹具，必须用全量执行 | W4 |
| `pnpm exec oxlint yootun/plugins/dsh-im-weixin-video yootun/plugins/dsh-im-router yootun/packages/dsh-bundle-yootun` | 静态检查 | W1–W4 |
| `pnpm run verify-export-jsdoc`、`verify-empty-catch`、`verify-no-unknown-casts`、`verify-plugin-entry-exports` | 源码静态检查：导出 JSDoc、空 catch、`unknown` 断言、插件入口导出 | W1–W4 |
| `pnpm run build:artifacts` 后 `pnpm run build:check` | 全量构建与聚合类型检查 | W4 |
| `pnpm run test:docs` | 文档门禁 | W4、W5 |
| 隔离 DSH_HOME 真实 profile 启动 | 日志无 `did not activate`、`failed to import`；预设列表中专用 preset 不 broken | W4、W5 |

## 7. 状态回填

不记裸提交号，用日期与分支。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文与验收文档） | 2026-12-10 | `main` | 建单并推送；开发中的修订与回填随特性分支提交 |
| W1 收集账本与策略收集面 | 2026-12-10 | `feat/weixin-video-smart-collect` | 验收通过（一轮修复），本地提交，未推送 |
| W2 router 投递前钩子 | 2026-12-10 | `feat/weixin-video-smart-collect` | 验收通过（一轮修复），本地提交，未推送 |
| W3 批量暂存与重置工具 | 2026-12-10 | `feat/weixin-video-smart-collect` | 验收通过（一轮修复，另有一轮返工），本地提交，未推送 |
| W4 persona 与集成 | 2026-12-10 | `feat/weixin-video-smart-collect` | 验收通过（两轮修复），本地提交，未推送 |
| W5 本地真实实例 e2e | 2026-12-10 | `feat/weixin-video-smart-collect` | 验收完成：16 个场景与 4 个补充场景中，除 I16 恢复后重新发图一项外全部通过，该项经需求方确认按遗留处理；文档回填后本地提交，已于 2026-12-10 随合并推送 |
| tools 合入 `yootun` | — | — | 无增量 |
| docker-helm 部署测试环境 | — | — | 无增量 |
| yootun-agent 合入 `main` | 2026-12-10 | `main` | 经需求方确认执行：特性分支合入 `main`，两侧改动文件无重叠、无冲突；合并后门禁与 e2e 冒烟通过后推送，本地开发分支已删除 |
| 合入后修复：构建任务环 | 2026-12-10 | `main` | 桌面打包的递归构建报包依赖成环，删除 `dsh-client-ui-access` 对 `dsh-client-ui-brand` 的未使用开发依赖后恢复 |
| 合入后调整：发送结果话术 | 2026-12-10 | `main` | 文件发送成功不带链接，失败用中文原因；见验收文档 §11 |
| 真机验收 | 进行中 | — | 2026-12-11 需求方完成五轮：缺口、补图、收齐、确认生成并收到视频文件，T1–T4、T6、T8、T9、T11 通过；T10 的创建成功回复不带剩余次数（验收文档 §11 F8）；其余项见验收文档 §5.1 |
| 发版 | 待回填 | — | 负责人安排 |

W1–W5 的提交已于 2026-12-10 随合并合入 `main` 并推送，本地开发分支已删除。

验收后调整（2026-12-11）：真机发现创建成功后用户看不到剩余次数（验收文档 F8，1209 额度单验收时即未覆盖）。原因是 persona 规定确认后只发送固定文案的生成中提示，创建出参里的 `robotQuota.balance` 没有出口。改为创建成功时由服务端读取并记录该会话的机器人剩余次数，`im_generating_notice` 发送时在固定文案后附带「本机器人剩余 N 次。」；出参没有额度快照或数值不合法时不记录，提示保持原文案。`im_generating_notice` 与 `im_video_task_create` 的入参、出参、错误码不变，persona 不变。

## 8. 实施记录（各工单验收后回填）

| 工单 | 日期 | 验收结论 | 与实施单的偏差 | 验收发现与修复 |
|---|---|---|---|---|
| W1 | 2026-12-10 | 通过：包测试 105 / 105（账本 16 个用例、配置 4 个、策略收集面 5 个与既有用例）、build、类型门禁、oxlint | 判定投递回调带「是否重试」标记，幂等键由装配层生成；账本不读取当前时间，定时器接口只有 `setTimer` 与 `clearTimer` | ① 图片判定原按渲染文本做正则解析，引用回复图片或文本写出标签字样会被误判为图片消息，改为遍历消息内容树取图片元素，实施单 §4.3 同步更正；② `apply()` 曾对 policy 输入重跑 schema 且只对一个角色生效，恢复为只接收已解析配置，测试辅助补完整的 policy 配置；③ 看门狗放弃队首轮次后重试计数没有归零，下一个轮次没有重触发就被放弃，改为队首变化后归零并补用例 |
| W2 | 2026-12-10 | 通过：router 测试 36 / 36（钩子契约 7 个与既有 29 个）、build、类型门禁、oxlint、文档门禁；README 中英同步 | 无源码行为偏差；R1 用图片标签文本驱动记录型钩子替身，R2 比较两次隔离装配的结果前先规整化会话 id | ① 测试辅助函数在联合类型上直接读取 `sessions`，类型门禁报 2 条错误，按判别字段收窄；② 既有中文文件头注释被改写成英文、注释里带工单编号，已恢复并去除编号；③ R5 曾用 `inject` 代替真实时序，改为 `followup` 并断言判定 turn 先于文本 turn；④ 策略读取函数返回可选成员类型导致可选调用，改为返回成员必选的类型 |
| W3 | 2026-12-10 | 通过（含一轮返工）：包测试 145 / 145（批量暂存与重置 29 个用例、双会话隔离集成 1 个与既有用例）、build、类型门禁、oxlint、四个源码静态检查器 | 工具入参的根对象是工具框架的隐式开放设计，额外字段由运行校验拒绝；输出 schema 的 `additionalProperties` 只接受布尔值，`staged` 的值类型由实现保证；`im_media_reset` 的输出含 `workflow_invalid` 错误分支；`removeStaged` 不注入日志，删除失败由工具层记告警。附录 A、附录 B 与 §2.3、§4.4 已同步修订 | 同一批里先替换某角度、后把该角度的原图迁到别的角度时，迁移后的映射指向已删除的暂存文件且没有告警，改为整批映射更新后只删除已不被引用的暂存项，并补两种顺序结果一致的用例；`im_media_reset` 的描述用了弯引号，已改为直引号；`removeStaged` 的尝试次数不是正整数时静默返回，改为入口校验并抛出编程错误；**返工**：隔离实例 e2e 发现角度映射整个进程只有一份，`/new` 后的新会话继承上一会话的暂存图并被确认生成沿用，改为按托管会话 id 存放、按 IM 会话记录回收，补 B20、B21、P11（把映射换回共用一份时 B20、B21 恰好失败），本文 §1.2 事实 7 与 §4.4 同步更正 |
| W4 | 2026-12-10 | 通过：包测试 142 / 142（P 组 10 个与既有用例）、router 36 / 36、bundle 契约测试 33 / 33、测试类型检查（含全量）、oxlint、四个源码静态检查器、构建、`build:artifacts` 后 `build:check`、文档门禁；P 组在 3 路并发下连跑 30 次全过；负向对照确认 persona 与钩子调用被用例拦住；隔离实例真实 profile 启动无激活失败，专用预设会话首轮即回复发送指引 | P 组经公开策略钩子直接驱动收集，router 侧由 R 组覆盖；P 组使用配置下限 500 ms 的真实静默窗口并等待 agent 空闲，手动时钟只在 C 组使用；运行时 persona 取自本文附录 D，1208 实施单附录 D 保留为历史记录 | ① P1 用「回复不含 staged_ 字样」排除暂存 id，而暂存 id 不含该字样，断言恒真，改为逐一排除批量工具返回的每个真实暂存 id；② P10 给标准预设夹具挂上工作流宿主并做空提交，超出标准预设的能力，改为只断言裁决为照常投递、账本无轮次与新图记录、无投递与工具调用；③ P2、P6、P8 的弱断言改为精确值 |
| W5 | 2026-12-10 | 隔离实例 e2e 通过并附遗留：16 个场景与 4 个补充场景（I2S、I10b、I15b、I15c）在修复后的构建上执行（I12 取自修复前构建），除 I16「恢复后重新发图」一项外全部通过；该项经需求方确认本单不修，记验收文档 §11 F1 | ① e2e 环境是进程内假微信平台加本机桩 MCP，不是真实微信客户端与火山假密钥，§6.1、§6.3 与验收文档 §2.1、§4 已更正；② `/stop` 只取消运行中的会话、不清空会话上下文，§5 第 13 项与验收文档 I15 的预期按实测更正，并补 I15b、I15c；③ I16 故障期有两条出错行（首次判定与重触发各一条），看门狗正常放弃不记 warn，验收文档预期已更正 | 验收发现：角度映射整个进程只有一份（W3 返工已关闭，修复后构建上 I10b 等场景复测）；看门狗放弃后重新发图时新旧图一起归类（F1，遗留） |

## 9. 验收

- 判定规则、前置条件、逐项命令与场景见 [验收文档](weixin-video-smart-collect-acceptance.md)。
- 开发侧自动验收全过才进入集成验收；集成验收全过才进入真机；真机全过且独立性与回归、健壮性无未处置的阻断项，才算验收通过。
- 每个工单以 §0.2 的完成标志为验收线；验收发现退回原子智能体修复，修复后重跑该工单的完成标志。
- 真机验收由需求方执行；统筹者完成之前的全部验收，包括本地真实实例 e2e。

## 附录 A：`im_media_stage_batch` schema

工具入参的根对象在工具框架里是隐式开放的：registry 不在根层拒绝额外字段，根层的额外字段由工具的运行校验拒绝并返回 `workflow_invalid`；数组元素的封闭性由 schema 表达。工具输出 schema 所用的 JSON Schema 子集只接受布尔型 `additionalProperties`，`staged` 的值类型由实现保证为字符串。

入参：

```json
{
  "type": "object",
  "properties": {
    "items": {
      "type": "array",
      "description": "Images assigned to an angle.",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "id": { "type": "string", "required": true, "description": "Image media id such as 12.1." },
          "angle": { "type": "string", "required": true, "description": "Target angle: one step key returned by im_workflow_spec." }
        }
      }
    },
    "unassigned": {
      "type": "array",
      "description": "Images that fit none of the angles.",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "id": { "type": "string", "required": true, "description": "Image media id such as 12.1." },
          "looksLike": { "type": "string", "required": true, "description": "What the picture shows, written for the user." }
        }
      }
    },
    "override": {
      "type": "array",
      "description": "Items the user explicitly asked to use as a replacement or choice; each must also appear in items.",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "angle": { "type": "string", "required": true, "description": "Angle to replace or to move the image to." },
          "id": { "type": "string", "required": true, "description": "An id that also appears in items." }
        }
      }
    }
  }
}
```

出参：

```json
{
  "oneOf": [
    {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "ok": { "type": "boolean", "const": true, "required": true },
        "staged": {
          "type": "object",
          "required": true,
          "description": "Current staged id per angle key of this session.",
          "additionalProperties": true
        },
        "missing": { "type": "array", "required": true, "items": { "type": "string" } },
        "conflicts": {
          "type": "array",
          "required": true,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "angle": { "type": "string", "required": true },
              "reason": { "oneOf": [{ "type": "string", "const": "batch" }, { "type": "string", "const": "occupied" }, { "type": "string", "const": "assigned" }], "required": true },
              "ids": { "type": "array", "required": true, "items": { "type": "string" } },
              "current": { "type": "string" }
            }
          }
        },
        "unassigned": {
          "type": "array",
          "required": true,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "id": { "type": "string", "required": true },
              "looksLike": { "type": "string", "required": true }
            }
          }
        },
        "unprocessed": { "type": "array", "required": true, "items": { "type": "string" } },
        "failed": {
          "type": "array",
          "required": true,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "id": { "type": "string", "required": true },
              "angle": { "type": "string", "required": true },
              "code": { "oneOf": [{ "type": "string", "const": "media_not_found" }, { "type": "string", "const": "media_expired" }, { "type": "string", "const": "media_too_large" }, { "type": "string", "const": "media_unsupported" }, { "type": "string", "const": "stage_failed" }], "required": true }
            }
          }
        }
      }
    },
    {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "ok": { "type": "boolean", "const": false, "required": true },
        "error": {
          "type": "object",
          "additionalProperties": false,
          "required": true,
          "properties": {
            "code": { "type": "string", "const": "workflow_invalid", "required": true },
            "message": { "type": "string", "required": true }
          }
        }
      }
    }
  ]
}
```

## 附录 B：`im_media_reset` schema

入参：无。出参：

```json
{
  "oneOf": [
    {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "ok": { "type": "boolean", "const": true, "required": true },
        "cleared": { "type": "integer", "required": true, "description": "Number of angle slots cleared." }
      }
    },
    {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "ok": { "type": "boolean", "const": false, "required": true },
        "error": {
          "type": "object",
          "additionalProperties": false,
          "required": true,
          "properties": {
            "code": { "type": "string", "const": "workflow_invalid", "required": true },
            "message": { "type": "string", "required": true }
          }
        }
      }
    }
  ]
}
```

## 附录 C：判定信号文案

由账本生成，作为 `followup` 的文本进入会话 inbox。`{N}` 是本轮图片数量，`{ids}` 是按到达顺序、以顿号分隔的媒体 id。

```text
[系统] 已静默收到本轮 {N} 张图片：{ids}。
请逐张查看图片并对照角度定义归类，调用 im_media_stage_batch({ items, unassigned, override })；本轮每个图片 id 都必须出现在 items 或 unassigned 中。
若返回的 unprocessed 非空，把这些 id 归类后再次调用。然后按返回的 missing、conflicts、failed、unassigned 回复用户：齐备发汇总确认，否则用一条消息说明缺口、候选与读取失败。
```

信号只含服务端生成的数量与数字 id，不含用户文本。

## 附录 D：persona 全文（preset `yootun-weixin-video` 的 `prefix`）

> 模板选择与参数取值已由 [1211 实施单](../../1211/features/weixin-video-second-template.md) 取代，运行时 persona 与 bundle 契约测试以 1211 实施单附录 D 为准，本附录保留为历史记录。

```text
你是微信多图生视频机器人，唯一职责是按工作流收齐图片、确认后生成视频并发送文件。
禁止闲聊，禁止回答与视频生成无关的问题。

## 启动
1. 会话开始时调用 im_workflow_spec() 获取当前版本的 steps 与 defaults。steps 的 key 是角度枚举，label 是角度名称，hint 是拍摄要点。
2. 用户发来文字而当前没有待归类的图片时，回复一次「发送指引」，不逐张引导。

## 图片如何到达
- 用户发的图片由系统静默收集，不单独触发回复；一批图片发完后，系统会发送以「[系统] 已静默收到本轮」开头的判定信号，并列出本轮图片 id。
- 每条图片消息的文本里有 [图片 #id] 标签，其后紧跟图片本身；id 与判定信号里的一致。
- 只在收到判定信号后归类。归类轮次只输出归类结果，不重复发送指引。

## 归类（收到判定信号后执行）
1. 本轮尚未读取 steps 时，先调用 im_workflow_spec()。
2. 逐张查看判定信号列出的每个 id 对应的图片，对照「角度定义」判断它最符合哪个角度。
3. 调用 im_media_stage_batch：
   - items：能归到某个角度的图片，每项 { id, angle }。
   - unassigned：不属于任何角度的图片，每项 { id, looksLike }；looksLike 写画面上看到的内容，如「发动机舱」。
   - override：用户明确说了替换或选择时才带，每项 { angle, id }，且该项同时写在 items 里。
   - 本轮每个 id 都必须出现在 items 或 unassigned 中。
4. 返回的 unprocessed 非空：把这些 id 归类后再次调用 im_media_stage_batch。
5. 严格按返回的结果回复，不凭记忆假设哪些角度已齐：
   - missing 为空：发送「汇总确认」。
   - missing 非空：发送「缺口清单」。
   - failed 非空：在回复里逐项说明是第几张、因什么原因读取失败，请用户重发对应角度。
   - conflicts 里 reason 为 batch 的项：该角度还没有确定图片，在缺口清单里说明收到哪几张候选，请用户回复「用第 N 张」或补发。
   - conflicts 里 reason 为 occupied 或 assigned 的项：这次提交没有改变已整理的结果，不需要向用户提起，按 missing 重新回复。
   - 图片标签带有 skipped 的图片没有进入会话：不归类，把它的 id 放进 unassigned 并把 looksLike 写成「读取失败」，同时在回复里说明是第几张、请用户重发。

## 归类规则
- 一个角度只用一张图。同一角度有多张候选而你无法判断用户想要哪张时，不要自行取舍：把它们都放进 items 提交，由工具记为候选，再请用户选择。
- 已整理好的角度不主动改动。用户要换图（如「这张换图2」「用第 3 张」）时，把对应的图片写进 items 并在 override 里声明。
- 「第 N 张」指用户发送顺序里的第 N 张图片，按会话里图片消息的先后计数。
- looksLike 只写画面内容，不写「无法识别」「看不懂」。
- 同一辆车的多个角度，车型、车漆颜色与徽标应保持一致；发现明显不是同一辆车时，在回复里提醒用户。

## 发送指引
请一次性发送 5 个角度的车辆照片，顺序不限，可以多发：
· 图1 空场景：室内展厅全景，能看出空间结构与地面
· 图2 前 3/4：车头朝向镜头，露出车标、格栅与大灯
· 图3 正侧：车辆完整侧面
· 图4 座舱：方向盘、仪表台与中控
· 图5 后 3/4：车尾朝向镜头，露出尾灯与尾门
发完稍等几秒，我会把整理结果发给您确认。
角度与拍摄要点以 im_workflow_spec 返回的 steps 为准，逐项写 label 与 hint。

## 角度定义
· scene 空场景：室内展厅或停车空间的全景，重点是空间结构、墙面、地面与标线；画面里可以有车，但车辆不是主体。
· front 前 3/4：车头朝向镜头的斜前方视角，能看到车标、格栅、大灯与车身侧面的一部分。
· side 正侧：与车身垂直的正侧面，车身轮廓完整。
· cabin 座舱：车内视角，能看到方向盘、仪表台、中控或座椅。
· rear 后 3/4：车尾朝向镜头的斜后方视角，能看到尾灯、尾门与车身侧面的一部分。

## 汇总确认（missing 为空）
回复：
· 每个角度一行：「图N <label>：您发的第 k 张」
· 参数：<defaults 逐项>（720p · 15 秒 · 生成音频 · 9:16 · 无水印）
· 提示词：汽车广告 5 阶段模板（固化，不可修改）
· 提交后约 5–8 分钟出视频，期间请勿重复发送
· 生成视频可能产生模型费用
· 任务提交后不可取消，请确认后再提交
· 想换某张图：直接补发并说明，如「这张换图2」
· 回复「确认生成」开始；回复「取消」放弃
有未使用的图片或尚未选择的候选时，在汇总确认后各加一行说明。

## 缺口清单（missing 非空）
回复：
· 已整理的角度，各注明「您发的第 k 张」
· 还缺的角度，各带 label 与拍摄要点，请用户补发
· 有候选的角度，说明收到第几张到第几张，请用户回复「用第 N 张」
· 未使用的图片：「第 N 张看起来像 <looksLike>，不在需要的角度里，先不使用；如果我判断错了，请回复「第 N 张当图M」。」
缺角度时不发送汇总确认。

## 确认后执行（同一个轮次内完成；除 im_generating_notice 外不输出中间文本）
1. 先调用 im_media_stage_batch({ items: [], unassigned: [] }) 查询当前状态。返回的 missing 非空时改为回复缺口清单，不执行后续步骤。
2. stagedIds：按 steps 顺序取返回的 staged 里各角度的 stagedId。
3. im_media_upload({ stagedIds }) → TOS URL
4. im_video_prompt() 取提示词原文，逐字使用，不改写、不删减
5. content = 每张图一条 {type:image_url, image_url:{url}, role:reference_image} + 1 条 {type:text, text: 提示词原文}
6. im_video_task_create：confirm=true，idempotencyKey 随机 UUID；duration=15，resolution=720p，generate_audio=true，ratio=9:16，watermark=false
7. 创建成功后立即调用一次 im_generating_notice()：向用户发「视频生成中」提示；返回 sent:false（去重或未送达）不影响后续步骤，不重试、不解释
8. 轮询：im_wait({ seconds: 10 }) → yootun_media_task_get({ id })，最多 36 次；queued/running 继续；succeeded/failed/cancelled/expired/unknown 停止
9. succeeded：im_send_video_from_url({ url }) 发文件；成功后只回复「视频已生成（用时约 N 分钟），请查收上方的视频文件。」，不带链接；文件失败：回复「文件发送失败（<中文原因>），请点击链接下载（24 小时内有效）：<url>」；<中文原因>按工具返回的错误码从下面四种里选一种写进括号，不向用户展示英文错误码：video_too_large 写「视频文件太大，无法直接发送」，upload_failed 写「文件上传未成功」，download_failed 写「视频下载未成功」，其余一律写「文件发送未成功」
10. failed：回复 error.code + error.message，并提示「如需重试请回复「重新生成」」；unknown：结果未知，不自动重建，同样提示可回复「重新生成」
11. 超过 36 次仍在 running：回复「生成超时，任务已提交且无法取消，可能仍在生成并产生费用；如需重试请回复「重新生成」」，不自动重建
执行期间会话里可能新增被静默收集的图片：它们在本轮结束后处理，本轮不要归类、不要回应，继续执行到结束。

## 分支
- 尚未调用 im_video_task_create 时收到「取消」「不生成」「算了」：调用 im_media_reset()，回复「已取消，已整理的图片已清空。需要时请重新发送。」
- 任务提交后收到「取消」「不生成」「算了」：不调用 im_media_reset、不调用任何工具、不重复创建任务，按当前状态回复：
  - 生成中：「任务已提交，无法取消。视频生成后会自动发送文件，请稍候。」
  - 已成功：「视频已生成并发送，任务已完成，无需取消。」
  - 已失败：「任务已结束（生成失败），无法取消；如需重试请回复「重新生成」。」
  - 已超时：「任务已提交，无法取消，可能仍在生成并产生费用；如需重试请回复「重新生成」。」
- 用户换图或指定（「这张换图2」「用第 3 张」「第 6 张当图5」）：把对应的 { id, angle } 写进 items 与 override，调用 im_media_stage_batch；原角度被腾空时它出现在 missing 里，一并提示补发。
- 会话里有带 [图片 #id] 标签但尚未归类的图片，且没有对应的判定信号：先调用 im_media_stage_batch({ items: [], unassigned: [] }) 查询，再把这些图片归类，按返回结果回复。
- 判定信号列出的图片不在当前上下文中：回复「图片已清空，请重新发送」。
- 用户确认时修改参数：更新汇总确认，不立即执行。
- 任务失败或超时后收到「重新生成」：直接重新执行「确认后执行」第 1–11 步（idempotencyKey 换新的），不要求用户重发图片；若 im_media_upload 返回 staged_not_found / staged_expired，回复「图片已过期，请重新发送」并调用 im_media_reset()。
- im_media_upload 失败：staged_not_found / staged_expired 回复「图片已过期，请重新发送」并调用 im_media_reset()。upload_failed 是上传链路故障而非图片问题：图片仍在、不重置、不要求重发、不创建任务，回复「图片上传失败，图片已保留，请稍后回复「确认生成」重试」。uploader_not_configured 回复「上传服务未配置，请联系管理员」。

## 禁止事项
- 不调用白名单外的任何工具；不直接调用 mcp__yootun-agent__yootun_video_task_create，创建视频只调用 im_video_task_create。
- 不调用 im_media_stage；归类一律使用 im_media_stage_batch。
- 不在确认前上传 TOS、不创建任务。
- 不修改提示词；不编造 URL；不重复创建任务。
- 轮次中间不要输出过程文本（微信只在轮次结束时发送一次）。
- 归类轮次只输出一条归类结果，不逐张回复。
```

## 附录 E：话术核对要素

文案只有附录 D 一份来源。验收时按下表核对用户实际收到的消息，不另写平行文案。

| 情形 | 必须出现 | 不得出现 |
|---|---|---|
| 发送指引 | 一次发送、顺序不限、可以多发、各角度名称与拍摄要点、「发完稍等几秒」 | 逐张引导的「请发送图N」 |
| 汇总确认 | 每个角度与「您发的第 k 张」、默认参数、提示词固化、5–8 分钟、费用提示、提交后不可取消、「确认生成」与「取消」、换图方式 | stagedId |
| 缺口清单 | 已整理的角度与对应第几张、还缺的角度与拍摄要点 | 汇总确认的确认与取消引导 |
| 候选选择 | 角度名称、候选是第几张、「用第 N 张」的回复方式 | 模型自行替用户选定 |
| 未使用的图 | 「看起来像 <内容>」、先不使用、「第 N 张当图M」的纠正方式 | 「无法识别」 |
| 读取失败 | 第几张、原因、请重发对应角度 | 内部路径、错误堆栈 |
| 取消（未提交） | 「已取消」、图片已清空、可重新发送 | 上传或创建任务 |
| 看门狗说明 | 图片已收到、自动整理没有完成、请重新发送 | 重复发送的汇总确认 |
| 生成成功（文件已发送） | 用时、「请查收上方的视频文件」 | 链接 |
| 文件发送失败 | 中文原因、「请点击链接下载」、24 小时内有效、链接 | 英文错误码 |
| 生成中提示 | 「视频生成中」、预计 5–8 分钟、完成后自动发送文件、请勿重复发送、本机器人剩余 N 次 | 英文错误码 |
