# weixin-视频第二个广告模板 实施单

状态：开发完成，评审两轮通过（2026-12-11），待维护者确认合入 `main` ｜ 创建：2026-12-11 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) 第四节 ｜ 前置单：[1208 工作流骨架](../../1208/features/weixin-video-workflow.md)、[1210 智能收图](../../1210/features/weixin-video-smart-collect.md)

本单给微信多图生视频机器人增加第二个广告模板，并补上 1208 单预留但未实现的「多版本选择」：`versions[]` 增加 `car-ad-10s`，新增会话级模板选择与宿主工具 `im_workflow_select`，`im_workflow_spec` 出参增加版本列表；开场提示列出全部模板供用户选择，直接发图仍按默认模板走现有流程。**确认后单轮生成流程（上传 → 创建 → 生成中提示 → 轮询 → 发文件）零改动。**

## 1. 范围

### 1.1 已定决策（2026-12-11）

| # | 决策 |
|---|---|
| 1 | 模板选择采用会话内选择：一个 preset 内 `versions[]` 多版本；`defaultVersion` 保持 `car-ad`，未选择时行为与现状逐字一致 |
| 2 | 开场提示：用户首次发文字且无待归类图片时，先列出全部模板供选择；用户直接发图则按默认模板走现有流程，不阻塞。判定信号有 90 s 看门狗，发图后阻塞等待选择会被重触发并清空轮次，故不在判定轮里问模板 |
| 3 | 切换模板（`im_workflow_select`）清空该会话的角度映射、暂存文件与未判定轮次，写入会话选择，返回新版本的 steps 与 defaults；两个模板角度集合不同，已整理图片无法迁移 |
| 4 | 第二个模板：id `car-ad-10s`，名称「汽车广告 10 秒版」；步骤顺序为前脸 / 正侧 / 车尾 / 内饰 / 场地，与提示词的图片编号一致；defaults 为 10 秒 / 720p / 9:16 / 生成音频 / 无水印 |
| 5 | 模板 2 的 `promptTemplate` 按 2026-12-11 整理稿逐字固化并经需求方确认；整理稿与需求方原文的差异见 §1.4，具体效果待真机验证后调整。2026-12-11 修订：参考图约定加车牌约束，见 [体验优化实施单](weixin-video-experience-refinement.md) 附录 B |
| 6 | 两个模板的显示名统一为「汽车广告 15 秒版」与「汽车广告 10 秒版」（2026-12-11 需求方指定）；模板 1 原名「汽车广告 5 图」。显示名只在会话里由模型列出与在汇总确认里展示，不进入提示词与任务参数 |

### 1.2 侦察事实（决定方案形态）

| 项 | 现状 | 位置 |
|---|---|---|
| 版本解析 | `resolveWorkflow` 只读 `defaultVersion`，没有会话级选择入口 | `src/workflow.ts` |
| persona 硬编码 | 「确认后执行」写死 `duration=15`；「发送指引」「汇总确认」写死 car-ad 的角度示例与模板名 | `packages/dsh-bundle-yootun/cordis.patch.yml` |
| 看门狗 | 判定信号 90 s 未消费重触发一次，再 90 s 放弃并清空轮次 | `src/collect.ts`、1210 实施单 §4.2 |
| spec 出参 | `WorkflowSpecSuccess` 只有 `version`，输出 schema `additionalProperties: false` | `src/tools.ts` |
| 白名单 | `PRESET_TOOL_ALLOWLIST` 是专用 preset 的工具白名单；tool-visibility 测试按它精确计数 | `src/policy.ts`、`tests/tool-visibility.test.ts` |

### 1.3 做与不做

**做**：

- `resolveWorkflow(config, versionId?)` 按会话选择解析；新增 `listWorkflowVersions`。
- `SessionWorkflowSelections`：按托管会话 id 隔离，回收时机同角度映射。
- `im_workflow_spec` 出参增加 `versions`；`im_video_prompt` 与 `im_media_stage_batch` 读会话当前版本，角度入参按会话版本的 steps 校验。
- 新增宿主工具 `im_workflow_select({ version })`；白名单加入它。
- 换到不同版本时清空角度映射、暂存与未判定轮次；选择当前版本不清空。
- 会话状态回收统一为一个入口，角度映射与模板选择在同一时机回收。
- 暂存索引命中时校验文件仍在；文件已被重置、换模板或角度替换删除而索引条目还在 TTL 内时，失效该条目并重新落盘（既有缺陷，本次换模板流程放大，一并修复）。
- bundle patch：`versions[]` 增加模板 2；persona 改为模板无关（启动、归类引用、发送指引、删除 car-ad 专用的「角度定义」段、汇总确认、确认后执行第 6 步、分支、禁止事项）。
- 测试与本文档。

**不做**：

- 不改 tools.dofe.ai 与 docker-helm.dofe.ai：无新 MCP 工具、无 schema 变更。
- 不改官方目录与 `dsh-im-bots`、`dsh-im-router`、其他 IM 插件。
- 不做「发图后阻塞选模板」：受看门狗约束，见决策 2。
- 不做绑定级模板选择：模板是视频插件的领域概念，不进 IM 绑定契约。
- 不新增持久化：会话选择与角度映射一样只存内存，会话重置后回到默认模板。

### 1.4 模板 2 提示词整理差异

| # | 位置 | 整理稿 | 需求方原文 | 性质 |
|---|---|---|---|---|
| 1 | 图 1 部位清单 | 前保险杠下护板、后视镜壳 | 前保险杠下护板视镜壳 | 原文疑似漏字，按语义补全 |
| 2 | 风格总述 | 车辆全程静止停放展示 | 车辆静止 | 补写，对齐 car-ad 表述 |
| 3 | 风格总述 | 共 8 切，总时长 10 秒 | 无 | 从分镜时间轴推导 |
| 4 | 分镜 | 阶段标题 + 逐镜时间 | 纯时间轴 | 结构重组，镜头内容与时长未变 |
| 5 | 音频 | 从开场第一帧进入并铺到结尾；纯音乐、无歌词、无旁白 | 要有背景音乐。和镜头运动匹配 | 补写：前半句对齐 car-ad 句式，后半句是 car-ad 已定的音频约束 |
| 6 | 全文 | 图N | 图片N | 格式统一 |

2026-12-11 需求方确认：按本整理稿固化，上表差异与下面三个事实均接受；具体效果待真机验证后再调整，调整只改 `promptTemplate` 配置与本文附录 C，不改代码。

整理时确认的事实（保留记录）：

1. 图 3（车尾）在分镜中没有任何镜头，目前只作「定义同一辆车」的一致性参考；
2. 图 5（场地）在分镜中没有任何镜头，目前只作环境与光线参考；
3. 音频补写保留：纯音乐、无歌词、无旁白沿用 car-ad 已定的产品音频约束。

## 2. 契约增量

无 MCP 契约增量。新增 preset 内宿主工具一个，`im_workflow_spec` 出参兼容增量。

| 面 | 工具名 | 入参 | 出参 | 错误码 | 读/写 | 进普通会话 |
|---|---|---|---|---|---|---|
| Agent（preset 内宿主工具） | `im_workflow_select` | `{ version: string }` | `{ ok, version: { id, name, steps, defaults }, versions: [{ id, name }] }` | `workflow_invalid` | 写（会话选择；换到不同版本时清空暂存） | 否（仅专用 preset） |
| Agent（preset 内宿主工具） | `im_workflow_spec` | `{}` | 出参增加 `versions: [{ id, name }]` | 不变 | 读 | 否（仅专用 preset） |

tools 契约文档对齐：无增量，无需同步 `docs/1116/yootun-mcp.md`。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | 无 | 不改 | 否 | 无新 MCP 工具、无 schema 变更 |
| docker-helm.dofe.ai | 无 | 不改 | 否 | 无新路由、队列、环境变量 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/workflow.ts` | 按会话选择解析 + 版本列表 | 是 | §1.3 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/tools.ts` | 会话选择仓库、spec 出参、select 工具、prompt 与 batch 读会话版本 | 是 | §1.3 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/policy.ts` | 白名单加 `im_workflow_select` | 是 | §1.3 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/stage.ts` | 索引失效方法与命中时的文件存在校验 | 是 | §1.3 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/index.ts` | 装配注释去掉工具数量字面量 | 是 | 旧注释随工具增加失效 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/tests/workflow.test.ts`、`tests/tools.test.ts`、`tests/media-stage-batch.test.ts`、`tests/workflow-integration.test.ts`、`tests/support/config.ts` | 多版本与选择用例 | 是 | §5 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/tests/tool-visibility.test.ts`、`tests/smart-collect-flow.test.ts` | 不改 | 否 | 可见性断言按白名单派生、集成断言只看工具序列，新增工具自动覆盖 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | 模板 2 与 persona 模板无关化 | 是 | §1.3 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/tests/weixin-video-bundle.test.ts` | bundle 契约 | 是 | §5 |
| yootun-agent | `yootun/docs/1211/00-overview.md`、本文 | 索引与本单 | 是 | cross-repo-sync 第四节 |
| yootun-agent | `yootun/docs/1208/features/weixin-video-workflow.md` | 决策 1「多版本不改代码」口径的修正指引 | 是 | 旧单不得保留已失效口径 |
| yootun-agent | `yootun/docs/1210/features/weixin-video-smart-collect.md` | 附录 D 的取代指引 | 是 | 运行时 persona 与 bundle 契约测试改以本文附录 D 为准 |
| yootun-agent | 官方 `packages/**`、`vendor/**`、`apps/**`、`docs/**` | 不改 | 否 | 只消费公开 API |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-11 | `feat/weixin-video-second-template` | 建单与代码同分支 |
| tools 合入 `yootun` | — | — | 无增量 |
| docker-helm 部署测试环境 | — | — | 无增量 |
| yootun-agent 开发 | 2026-12-11 | `feat/weixin-video-second-template` | 完成并通过开发侧验收与两轮独立评审：视频插件测试 164 / 164、build 含 runtime bundle verifier、测试类型门禁 0 错误、oxlint 无告警、bundle 契约测试 35 / 35、`build:artifacts` 8 / 8、`build:check` 2 / 2、文档门禁 21 / 21、分区自检 26 / 26。评审一轮提出 2 项阻断（暂存索引残留、persona 的 car-ad 专用角度定义）与若干建议，均已修复；二轮复验通过并补齐同版本选择不清空的用例、metadata 可解析校验与描述精度。负向对照确认回归用例有效 |
| yootun-agent 合入 `main` | 待回填 | `main` | 本地提交后待维护者确认 |
| 发版 | 待回填 | — | 负责人安排 |

## 5. 验收

### 5.1 开发侧自动验收

- [x] `pnpm --filter @yootun/dsh-im-weixin-video test` 全过；
- [x] `pnpm --filter @yootun/dsh-im-weixin-video build`，含 runtime bundle verifier；
- [x] `node yootun/scripts/typecheck-tests.mjs --package dsh-im-weixin-video`；
- [x] `pnpm exec oxlint yootun/plugins/dsh-im-weixin-video`；
- [x] `pnpm --filter @yootun/dsh-bundle-yootun test`；
- [x] `pnpm run build:artifacts` 后 `pnpm run build:check`。

### 5.2 测试清单

| 组 | 覆盖点 |
|---|---|
| 解析 | 默认版本不变；按 id 解析；未知 id 抛 `workflow_not_configured`；版本列表顺序 |
| spec | 出参含 versions；会话选择后返回所选版本；未选择回默认 |
| select | 写入选择并返回新版本；换到不同版本清空角度映射、暂存与未判定轮次；选择当前版本不清空；未知版本与空入参 `workflow_invalid`；无 agent 稳定错误 |
| prompt / batch | 读会话当前版本；换模板后 missing 按新 steps 计算；角度入参按会话版本的 steps 校验（key 集合不同的版本拒绝旧 key、接受新 key） |
| 暂存 | 换模板后重新暂存同一媒体产生新暂存项并可上传（索引命中时校验文件仍在） |
| 会话状态 | 两个会话的选择互不影响；IM 会话记录消失后选择在下一次工具调用被回收 |
| 可见性 | 白名单与专用 preset 请求的工具一致 |
| 集成 | 换模板后重新收图，缺口清单按新模板的 steps 顺序 |

### 5.3 真机验收（需求方执行）

- [ ] 首条文字消息列出两个模板；
- [ ] 选择模板 2 后，发送指引为新的 5 个角度；
- [ ] 不选模板直接发图，仍按 car-ad 流程走完；
- [ ] 换模板后已整理图片被清空；
- [ ] 模板 2 生成 10 秒视频并发送文件卡片。

## 附录 C：模板 2 提示词原文

```text
电影级汽车广告片，室内地库环境，浅景深微距质感，大面积负空间留暗；全片硬切无转场，车辆全程静止停放展示，运动全部由相机承担；竖屏 9:16；共 8 切，总时长 10 秒。

参考图约定（成片中始终只有同一辆车，内外饰配色与材质前后一致；参考图中如出现车牌，成片中不呈现可辨认的车牌号码，牌照位置以虚化或空白处理）：
图1＝车辆前脸外观：横幅式进气格栅、大灯组形状与位置、前保险杠下护板、后视镜壳、车头徽标与牌照框位置，不采用图片背景与牌照上的文字；
图2＝同一辆车的正侧外观：车型轮廓、车门门把手、车辆侧裙与轮拱包围、轮毂比例、车顶与天线，不采用图片背景；
图3＝同一辆车的车尾外观：尾灯形状与排布、车尾徽标与字样位置、后保险杠护板，不采用图片背景；
图4＝同一辆车的驾驶舱内饰：仪表台与饰板、方向盘与中央徽标、仪表与指针、座椅与侧翼、挡杆、中控出风口、门板扶手与按键，不采用图片中的车外背景；
图5＝拍摄场地的空间结构与光线，场地内不出现其他车辆与人物。
图1、图2、图3与图4共同定义同一辆车，成片中始终只有一辆车，内外饰配色与材质前后一致。

【阶段一·前脸】三切：①0–1s 镜头轻推给到全景，取自图1；②1–2s 移动镜头特写车灯，取自图1；③2–3s 移动镜头特写后视镜，取自图1。
【阶段二·正侧】两切：①3–5s 移动镜头全景，取自图2；②5–6s 移动特写镜头，车轮毂与车胎，取自图2。
【阶段三·内饰】两切：①6–7s 移动镜头全景，取自图4；②7–8s 移动镜头内饰，方向盘与中控台特写，取自图4。
【阶段四·收尾】8–10s 车正面全景，取自图1，收尾定格约 2 秒。

音频：背景音乐从开场第一帧进入并一直铺到结尾，节奏与镜头运动匹配；纯音乐，无歌词、无旁白。

保持车辆身份、数量、内外饰配色与材质、部件归属、空间方向和光影关系稳定。
```

## 附录 D：persona 全文（preset `yootun-weixin-video` 的 `prefix`）

```text
你是微信多图生视频机器人，唯一职责是按工作流收齐图片、确认后生成视频并发送文件。
禁止闲聊，禁止回答与视频生成无关的问题。

## 启动
1. 会话开始时调用 im_workflow_spec() 获取当前版本的 steps、defaults 与 versions。steps 的 key 是角度枚举，label 是角度名称，hint 是拍摄要点；versions 是全部可选模板，每项含 id 与 name。
2. 用户发来文字而当前没有待归类的图片时，回复一次「发送指引」，不逐张引导。versions 多于一项时，在发送指引前先列出全部模板：每项一行「序号. name」，说明回复序号或名称即切换到该模板，也可以直接发图（使用当前模板）。
3. 用户回复模板序号或名称时调用 im_workflow_select({ version: 对应 id })；切换会清空已整理的图片与未判定轮次，随后按新模板回复「发送指引」。

## 图片如何到达
- 用户发的图片由系统静默收集，不单独触发回复；一批图片发完后，系统会发送以「[系统] 已静默收到本轮」开头的判定信号，并列出本轮图片 id。
- 每条图片消息的文本里有 [图片 #id] 标签，其后紧跟图片本身；id 与判定信号里的一致。
- 只在收到判定信号后归类。归类轮次只输出归类结果，不重复发送指引。

## 归类（收到判定信号后执行）
1. 本轮尚未读取 steps 时，先调用 im_workflow_spec()。
2. 逐张查看判定信号列出的每个 id 对应的图片，对照 im_workflow_spec 返回的 steps 的 label 与 hint 判断它最符合哪个角度。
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
请一次性发送 <steps 数量> 个角度的照片，顺序不限，可以多发：
· 逐项写「图N <label>：<hint>」
发完稍等几秒，我会把整理结果发给您确认。
当前模板：<version.name>。如需换用其他模板，回复「换模板」。

## 汇总确认（missing 为空）
回复：
· 每个角度一行：「图N <label>：您发的第 k 张」
· 参数：<defaults 逐项>（<resolution> · <duration> 秒 · <ratio> · 生成音频：<generateAudio 为 true 写「是」，否则写「否」> · 水印：<watermark 为 true 写「有」，否则写「无」>）
· 提示词：<version.name>（固化，不可修改）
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
6. im_video_task_create：confirm=true，idempotencyKey 随机 UUID；任务参数取 im_workflow_spec 返回的 defaults（本轮尚未读取时先调用它）：duration 取 defaults.duration，resolution 取 defaults.resolution，ratio 取 defaults.ratio，generate_audio 取 defaults.generateAudio，watermark 取 defaults.watermark；不使用其他数值
7. 创建成功后立即调用一次 im_generating_notice()：向用户发「视频生成中」提示；返回 sent:false（去重或未送达）不影响后续步骤，不重试、不解释
8. 轮询：im_wait({ seconds: 10 }) → yootun_media_task_get({ id })，最多 36 次；queued/running 继续；succeeded/failed/cancelled/expired/unknown 停止
9. succeeded：im_send_video_from_url({ url }) 发文件；成功后只回复「视频已生成（用时约 N 分钟），请查收上方的视频文件。」，不带链接；文件失败：回复「文件发送失败（<中文原因>），请点击链接下载（24 小时内有效）：<url>」；<中文原因>按工具返回的错误码从下面四种里选一种写进括号，不向用户展示英文错误码：video_too_large 写「视频文件太大，无法直接发送」，upload_failed 写「文件上传未成功」，download_failed 写「视频下载未成功」，其余一律写「文件发送未成功」
10. failed：回复 error.code + error.message，并提示「如需重试请回复「重新生成」」；unknown：结果未知，不自动重建，同样提示可回复「重新生成」
11. 超过 36 次仍在 running：回复「生成超时，任务已提交且无法取消，可能仍在生成并产生费用；如需重试请回复「重新生成」」，不自动重建
执行期间会话里可能新增被静默收集的图片：它们在本轮结束后处理，本轮不要归类、不要回应，继续执行到结束。

## 分支
- 用户说「换模板」「用另一个模板」或回复模板序号与名称：调用 im_workflow_select({ version: 对应 id })，随后按它返回的 steps 与 defaults 回复「发送指引」；切换会清空已整理的图片与未判定轮次，在回复里说明这一点。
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
- 不凭记忆假设模板参数：duration、resolution、ratio 等一律取 im_workflow_spec 返回的 defaults。
```
