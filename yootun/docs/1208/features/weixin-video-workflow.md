# im-微信多图生视频工作流 实施单

状态：已合入 `main` 并推送（2026-12-08），待 CI 部署、真机验收与发版 ｜ 创建：2026-12-08 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 前置单：无（本单只动 yootun-agent；tools.dofe.ai 复用现有媒体生成工具，零改动）

## 0. 阅读指引与实施顺序

### 0.1 读者 → 必读

| 读者 | 必读 | 选读 |
|---|---|---|
| yootun-agent 开发者 | §1、§2、§3、§4、§5、§7、§8 全部 | §9、§10、§11 |
| 验收者 | §1.1、§2、§3、§5.8、§7、§13 与 [验收文档](weixin-video-workflow-acceptance.md) | §4 |
| 维护者 / 弃用评估 | §1.4、§3.4、§5.11、§10、§11 | — |

### 0.2 工单顺序

本单是单仓工单：只动 `yootun-agent`，`tools.dofe.ai` 与 `docker-helm.dofe.ai` 零改动。

| 工单 | 仓 | 分支 | 内容 | 前置 |
|---|---|---|---|---|
| W1 | yootun-agent | `feat/weixin-video-workflow`（基于 `main`） | 新包骨架、Config 版本结构、`im_workflow_spec` / `im_video_prompt`、策略服务、独立性单测 | 本单 |
| W2 | 同分支 | 同分支 | `im_media_stage` / `im_media_upload`、TOS 直传、暂存清理、单测 | W1 |
| W3 | 同分支 | 同分支 | `im_wait` / `im_send_video_from_url`、自动批准、`dsh-im-bots` 合并、单测 | W2 |
| W4 | 同分支 | 同分支 | bundle patch 挂载、集成测试、5 步联调 | W3 |
| W5 | 同分支 | 同分支 | 真机验收、修复、回填 §12 | W4 |

实施单直接提交在 `main`（[cross-repo-sync.md §5.1](../../cross-repo-sync.md#51-分支)）；代码从 `main` 切 `feat/weixin-video-workflow`，验收通过后合入 `main`，合入与推送由维护者确认。

### 0.3 全局不变式（违反即返工）

1. 官方目录零改动；`tools.dofe.ai` 与 `docker-helm.dofe.ai` 零改动；不新增、不修改任何 `yootun_*` 工具契约。
2. 新包独立目录；`dsh-im-bots` 只增加可选服务消费，策略服务缺席时 `ruleOf` 输出必须与改前逐字段相等；现有 `standard` / `minimal` preset、现有微信绑定、现有输出链路零改动。
3. TOS 上传只发生在用户确认之后；每步收图只做本地暂存，不上传 TOS、不创建任务。七个宿主工具只对专用 preset 可见。
4. 提示词模板只能通过配置文件 + 发版修改；对话中不提供修改入口；模型必须逐字使用 `im_video_prompt()` 返回的原文。
5. 自动批准只对 `agentPreset === 'yootun-weixin-video'` 的会话、只对 `yootun_video_task_create` 生效；其余一律 `next()`。
6. 微信 `yootun-text` 是轮次终态一次发送：生成阶段是单个 assistant 轮次，轮次中间不输出过程文本；预计时长写在汇总确认里。
7. 测试文件按被测功能命名，不含章节号、用例编号、轮次或批次号；新增测试文件必须登记到包的 `test` 脚本。
8. 代码、注释、测试、部署配置不出现 Workbench 工具数量字面量；本文只写「媒体生成三工具」这类既有口径。

## 1. 范围

### 1.1 已定决策（2026-12-08 与需求方确认）

| # | 决策 |
|---|---|
| 1 | 本次固化 5 步汽车广告版本 `car-ad`；后续多版本通过 Config `versions[]` 扩展，不改代码。2026-12-11 修正：声明多版本确实只改配置，但让用户「选用」第二个模板需要会话级选择机制与 persona 改动，见 [1211 实施单](../../1211/features/weixin-video-second-template.md) |
| 2 | 每步本地暂存，5 张收齐、用户确认后一次性上传 TOS；暂存 TTL 2 小时 |
| 3 | 默认参数 720p / 15 秒 / 9:16 / 生成音频 / 无水印 |
| 4 | 成功后发微信文件卡片 + 文本链接兜底；文件失败只发链接；最终测试再调整 |
| 5 | 提示词固化在插件 Config，模型经 `im_video_prompt()` 读取原文；只能改配置文件 + 发版。2026-12-11 修订：提示词通用化，不再写死颜色、车型与非通用配置，并加车牌约束；差异见 [1211 体验优化实施单](../../1211/features/weixin-video-experience-refinement.md) 附录 A |
| 6 | 音频限制（纯音乐、无歌词、无旁白，不能指定版权曲目）写在提示词与汇总确认里 |
| 7 | 预计时长（提交后约 5–8 分钟）写在汇总确认里；任务创建后由 `im_generating_notice` 直接发一次「生成中」提示 |
| 8 | 生成阶段是单个 assistant 轮次：upload → create → [wait → get] × N → send file → 最终文本 |
| 9 | 采用需求方提供的最终完整提示词（图1–图5 引用已补全，见附录 C） |
| 10 | 任务提交后不可取消（tools 无取消工具）；汇总确认前告知；提交后取消词不重置、不调工具，按状态回复；失败/超时后支持「重新生成」复用暂存重新提交 |
| 11 | 角度名称以设计交付的示例图为准。2026-12-11 修正：`car-ad` 五个步骤的展示名称改为「场景图、前视图、侧视图、内视图、后视图」；步骤 key、顺序、提示词与图号对应都不变。本文的配置片段是当时的设计快照，现状见 [1211 体验优化实施单](../../1211/features/weixin-video-experience-refinement.md) 的 P10 |

### 1.2 侦察事实（决定方案形态；实施前无需重读）

| 项 | 现状 | 位置 |
|---|---|---|
| 微信入站媒体 | `satori:` 内部路由下载并 AES-128-ECB 解密；登记是内存 TTL，默认 30 分钟 | `yootun/packages/dsh-im-adapter-weixin/src/prepare.ts`、`config.ts` |
| 入站 CDN 鉴权 | `downloadMedia` 纯 GET，无 `Authorization`；不需要 bot_token，但内容是密文，key 只在宿主解密时使用 | 同包 `src/api.ts` |
| 微信出站媒体 | 三步上传：`getuploadurl`（需 bot_token）→ CDN 上传密文 → `sendmessage` 带 `encrypt_query_param` + `aes_key` | 同包 `src/prepare.ts` `uploadResource` |
| 微信出站类型 | 无原生视频类型；视频以 `file_item` 发送（`media_type: 3`，保留 `.mp4` 名）；`maxUploadBytes` 默认 20 MiB | 同包 `src/prepare.ts`、README「媒体」节 |
| 微信输出模式 | 只有 `text` 模式，`button` 降级；`yootun-text` 轮次终态一次发送，不分段刷中间态 | `src/modes/index.ts`、`yootun/plugins/dsh-im-output-text/src/index.ts` |
| 微信审批 | rule `approval: 'never'`；`never` 在审批派发前短路，task-write 工具被确定性拒绝；微信无审批按钮 | `yootun/plugins/dsh-im-bots/src/catalog.ts`、`dsh-im-router` 注释 |
| IM 媒体读取 | `ctx.im.media.readFile(chat, id, signal)` 返回 `ImMediaFileItem`，`data` 是明文 `Uint8Array`；媒体标签形如 `[图片 #12.1]` | `packages/experimental/im/src/media.ts`、`format.ts` |
| IM 发送上限 | `send.maxMediaBytes` 默认 10 MiB（10485760）；适配器 `maxUploadBytes` 默认 20 MiB；实际取较小值 | `packages/experimental/im/src/config.ts`、`tools.ts` `fileContent` |
| 会话记录 | `ImSessionRecord` 继承 `ImSessionSpec`（含 `bindings` / `composition` / `owner` / `output` / `meta`）；`ctx.im.sessions.of(sessionId)` 供工具查记录 | `packages/experimental/im/src/api.ts` |
| 路由组合 | `RouterComposition` 已含 `restrict?: { allow?, deny? }`；`hosting.ts` 在 `openNow` 里 `agentCtx.tools.restrict(composition.restrict)` | `yootun/plugins/dsh-im-router/src/index.ts`、`packages/experimental/im/src/hosting.ts` |
| 机器人规则 | `dsh-im-bots` 的 `ruleOf` 用 catalog 固定 `approval` 与 `delivery: 'steer'`；composition 只持久化 `agentPreset/provider/model/cwd`，`restrict` 不落盘 | `yootun/plugins/dsh-im-bots/src/index.ts`、`registry.ts` |
| Workbench 域门 | `callTool(caller, domain, name, args, signal)`；`WorkbenchCaller` 是封闭联合，需新增 caller；`isAllowedFor` 按 `workbench_<domain>_` 前缀 | `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts`、`index.ts` |
| TOS 授权 | `workbench_tos_upload_authorize({ filename, contentType, size })` → 预签名 PUT + `publicUrl` + `expiresAt` + `maxBytes`；`media-upload` 已有校验与直传实现 | `yootun/plugins/dsh-media-upload/src/authorize.ts`、`run-upload.ts` |
| 火山产物 | TOS 预签名 URL，`X-Tos-Expires=86400`（24 小时），可直连、支持 Range；实测 15s/720p 约 8 MB | `tools.dofe.ai/docs/1205/media/fixtures/`、验收文档 |
| 视频工具约束 | `content` 最多 16 项：text ≤1、image ≤9、video ≤3、audio ≤3；首帧/首尾帧与 `reference_image` 互斥；参考图模式 1–9 张可行 | `tools.dofe.ai/src/tools_dofe/services/media_generation/profiles.py` |
| 视频参数 | `duration`（-1 或 4–15）、`resolution`（480p/720p）、`ratio`（含 adaptive）、`generate_audio`、`watermark`、`return_last_frame` | 同上 `requests.py`、`profiles.py` |
| 自动批准语义 | `approval/request` 瀑布带 `req.agent` / `req.toolName`；返回 `'allowed-once'` 即放行；官方写 `approval/asked` + `approval/decided` 审计 | `packages/interaction/user-approval/src/types.ts`、`index.ts` |
| preset 选择 | 设置页只保留既有 `agentPreset` 覆写，没有选择控件；启用入口由 1209 补充单补齐 | `yootun/plugins/dsh-client-ui-im/src/client/routes.ts`、`section.tsx`、[1209 实施单](../../1209/features/im-bot-preset-picker.md) |

### 1.3 做与不做

做：

- 新增 `@yootun/dsh-im-weixin-video`：7 个宿主工具（`im_workflow_spec`、`im_video_prompt`、`im_media_stage`、`im_media_upload`、`im_generating_notice`、`im_wait`、`im_send_video_from_url`）、`yootunImPresetPolicy` 策略服务、专用 preset 自动批准。
- `dsh-im-bots` 的 `ruleOf` 增加可选服务消费：合并 `restrict` / `approval` / `delivery`。
- `dsh-workbench-mcp` 的 `CALLER_DOMAINS` 增加 `im-weixin-video` → `['tos']`。
- bundle patch 新增 preset 行与插件行。
- 新包单测、集成测试、真机验收、实施单与验收文档。

不做：

- 不新增、不修改任何 `yootun_*` 工具；不改 tools.dofe.ai 与 docker-helm.dofe.ai。
- 不改微信适配器的收发协议、TTL、上限；不改 `catalog.ts` 的微信 rule。
- 不改注册表持久化结构；不改设置页；不改 `dsh-im-router` 的静态规则 schema。
- 不做通用对话、不做首尾帧、不做图片编辑、不做内嵌播放。
- 不支持对话中修改提示词；不做多版本切换 UI（后续版本通过 Config 扩展）。
- 不做文件卡片之外的富媒体卡片；不做转存自有 TOS + 播放页（P1 备选）。

### 1.4 用户可见变化与回退

用户可见变化：

- 微信机器人绑定后，把该 bot 的 `agentPreset` 选为 `yootun-weixin-video`，机器人只按 5 步收图、确认、生成、发文件 + 链接。
- 非图片消息、取消、重发、参数修改都有固定文案；预计时长与费用提示在汇总确认里。
- 生成期间只有微信「正在输入…」；最终收到文件卡片 + 文本链接。

回退：

- 设置页把该 bot 的 `agentPreset` 改回 `standard`（或解绑），机器人立即回到现有行为。
- 删除 bundle patch 的 preset 行与插件行；删除新包目录（可选）。
- 无数据迁移、无 schema 变更、无官方目录改动；`dsh-workbench-mcp` 的 caller 行可保留（无害）或删除。

## 2. 契约增量

### 2.1 命名与面

本单不新增 tools.dofe.ai 工具，`yootun_*` 契约零增量；以下全部是 yootun-agent 宿主内部工具，不进 Workbench 面、不进 Catalog 面。

| 工具名 | 类型 | 读写 | 作用 |
|---|---|---|---|
| `im_workflow_spec` | 宿主工具 | 读 | 返回当前版本的 5 步定义与默认参数 |
| `im_video_prompt` | 宿主工具 | 读 | 返回当前版本的提示词原文 |
| `im_media_stage` | 宿主工具 | 写（本地暂存） | 下载媒体明文并暂存本地，返回 `stagedId` |
| `im_media_upload` | 宿主工具 | 写（TOS） | 从暂存一次性上传 TOS，返回公网 URL |
| `im_generating_notice` | 宿主工具 | 写（微信发送） | 任务创建后向主聊天直接发一次「视频生成中」提示，不经 `yootun-text` |
| `im_wait` | 宿主工具 | 无 | 轮询间隔等待 1–30 秒 |
| `im_send_video_from_url` | 宿主工具 | 写（微信发送） | 下载视频并发送微信文件卡片 |
| `mcp__yootun-agent__yootun_video_task_create` | 既有 MCP 工具 | 写 | 创建视频任务（自动批准） |
| `mcp__yootun-agent__yootun_media_task_get` | 既有 MCP 工具 | 读 | 轮询任务状态与产物 |

### 2.2 `im_workflow_spec`

```text
input:  {}（无入参）
output: {
  ok: true,
  version: { id, name, steps: [{ index, key, label, hint }], defaults: { duration, resolution, ratio, generateAudio, watermark } }
} | { ok: false, error: { code: "workflow_not_configured" | "workflow_invalid", message } }
```

- 从 Config `versions[]` 与 `defaultVersion` 解析；版本缺失或结构非法 fail-closed，返回稳定错误码。
- `steps` 顺序即引导顺序；`index` 从 1 开始，与提示词里的「图N」一致。

### 2.3 `im_video_prompt`

```text
input:  {}（无入参）
output: { ok: true, prompt: string } | { ok: false, error: { code: "workflow_not_configured" | "prompt_empty", message } }
```

- 返回 Config `versions[].promptTemplate` 原文，不做任何改写、截断、拼接。
- 模型必须把 `prompt` 逐字放入视频工具 `content` 的唯一 `text` 条目。

### 2.4 `im_media_stage`

```text
input:  { id: string }   // 媒体 id，如 "12.1"
output: { ok: true, stagedId, size, contentType, name? }
      | { ok: false, error: { code: "media_not_found" | "media_expired" | "media_unsupported" | "stage_failed", message } }
```

- 通过 `ctx.im.sessions.of(exec.agent.id)` 取记录，取 home binding 的 chat；`ctx.im.media.readFile(chat, id, signal)` 取明文。
- 写入 `$DSH_HOME/yootun/im/staging/<sessionDigest>/<stagedId>.bin`（0600），旁路 `.json` 记录 mime、原始名、sha256、字节数、创建时间。
- TTL 2 小时；启动与每次写入后惰性清理过期项；会话结束不强制删除，统一由 TTL 清理。
- 同一媒体 id 在 TTL 内重复暂存返回同一 `stagedId`（按 `chat + media id + sha256` 幂等）。

### 2.5 `im_media_upload`

```text
input:  { stagedIds: string[] }   // 5 个 stagedId，1–9 项
output: { ok: true, items: [{ stagedId, url, size, contentType }] }
      | { ok: false, error: { code: "staged_not_found" | "staged_expired" | "upload_failed" | "uploader_not_configured", message } }
```

- 只接受 `stagedIds`，不接受媒体 id，防止绕过「确认后才上传」。
- 逐个读暂存明文，`workbench_tos_upload_authorize({ filename, contentType, size })` → 预签名 PUT → `publicUrl`。
- 任一张失败整批失败，不返回部分 URL；不创建任务。
- 授权/直传逻辑从 `dsh-media-upload` 抽共享模块复用（见 §4.1），不复制第二套。

### 2.6 `im_wait`

```text
input:  { seconds: number }   // 1–30
output: { ok: true, waitedMs: number }
      | { ok: false, error: { code: "wait_invalid" | "wait_aborted", message } }
```

- 内部 `setTimeout`，可被 `exec.signal` 中止；中止返回 `wait_aborted`。
- 用于轮询间隔 10 秒；不用于任何业务逻辑。

### 2.7 `im_send_video_from_url`

```text
input:  { url: string, name?: string }   // name 只作展示名；服务端清洗后使用，绝不参与路径
output: { ok: true, status: "confirmed" }
      | { ok: false, error: { code: "video_too_large" | "download_failed" | "upload_failed" | "send_refused", message } }
```

- 宿主 `fetch` 火山 URL，读取上限 `min(im.send.maxMediaBytes, adapter.maxUploadBytes)`；默认 10 MiB。
- 校验 `content-type` 为 `video/mp4`（或允许的 video 类型）与大小；写入工作区 `.dsh/im/<stagedId>.mp4`。
- `im.send(chat, h.file(...))` → 适配器三步上传；失败降级为只回链接。
- 文件名默认 `video-<taskId>.mp4`；`name` 只作展示名，服务端取 `basename`、白名单字符与长度上限后使用，绝不参与本地路径。

### 2.8 Config schema

```yaml
# 根级 policy 角色（cordis.patch.yml 的插件行 config）
role: policy
approval:
  preset: yootun-weixin-video
  toolName: mcp__yootun-agent__yootun_video_task_create

# 专用 preset 内 tools 角色（preset plugins 的插件行 config）
role: tools
versions:
  - id: car-ad
    name: 汽车广告 5 图
    steps:
      - { key: scene,  label: 图1 空场景,   hint: 室内空间结构、地面材质、反光 }
      - { key: front,  label: 图2 前 3/4,   hint: 车头徽标、格栅、大灯、轮毂、行李架 }
      - { key: side,   label: 图3 正侧,     hint: 腰线、门把手、后视镜、侧裙、轮毂 }
      - { key: cabin,  label: 图4 座舱,     hint: 仪表台、方向盘、仪表盘、中控台 }
      - { key: rear,   label: 图5 后 3/4,   hint: 尾门徽标、尾灯、后挡风、后护板 }
    promptTemplate: |
      <附录 C 原文>
    defaults:
      duration: 15
      resolution: 720p
      ratio: 9:16
      generateAudio: true
      watermark: false
defaultVersion: car-ad
staging:
  dir: ''            # 缺省 $DSH_HOME/yootun/im/staging
  ttlMs: 7200000     # 2 小时
  maxBytes: 10485760 # 单图上限，与 im media maxBytes 对齐
wait:
  minSeconds: 1
  maxSeconds: 30
  pollIntervalSeconds: 10
  maxPolls: 36
send:
  maxBytes: 10485760 # 与 im send.maxMediaBytes 对齐；实际取与适配器上限的较小值
  timeoutMs: 120000
```

- 所有部署可变量都是 Config 字段；协议常量、安全不变量（预签名 URL 不出宿主、暂存 0600、不重定向）是源码常量。
- 缺省值在 Config schema 里声明；越界或非整数由 schema 拒绝（插件加载失败）。

### 2.9 preset 与策略契约

```ts
// 新插件 ctx.provide('yootunImPresetPolicy', ...)
interface ImPresetPolicy {
  restrictFor(agentPreset: string): ToolRestriction | undefined
  approvalFor(agentPreset: string): 'inherit' | 'ask' | 'never' | undefined
  deliveryFor?(agentPreset: string): 'steer' | 'followup' | 'inject' | undefined
}
```

- 命中 `yootun-weixin-video` 时返回 `restrict.allow`（7 个宿主工具 + 2 个 MCP 工具）、`approval: 'ask'`、`delivery: 'followup'`；其余返回 `undefined`。
- `dsh-im-bots` 的 `ruleOf` 只消费该服务；服务缺席时零动作（见 §4.2）。

## 3. 架构与状态机

### 3.1 分层架构

```text
绑定层（现有，不改）
  设置页扫码绑定 → dsh-im-bots 注册表 → 每个 bot 一条路由规则
路由层（现有，不改）
  dsh-im-router → 托管会话（composition.agentPreset = yootun-weixin-video）
组合层（新增，策略服务）
  yootunImPresetPolicy → restrict.allow / approval=ask / delivery=followup
提示词层（新增，preset）
  dsh-persona complete:true → 5 步引导、确认、单轮执行、禁止事项
工具层（新增，新包）
  im_workflow_spec / im_video_prompt / im_media_stage / im_media_upload / im_wait / im_send_video_from_url
审批层（新增，新包）
  approval/request 命中专用 preset + 视频创建 → allowed-once
输出层（现有，不改）
  yootun-text 终态一次发送；微信 typing
```

### 3.2 状态机

| 状态 | 触发 | 动作 | 下一状态 |
|---|---|---|---|
| S0 等图1 | 用户发图1 | `im_media_stage` → 回复「已收到图1，请发图2」 | S1 |
| S1 等图2 | 用户发图2 | stage → 回复「请发图3」 | S2 |
| S2 等图3 | 用户发图3 | stage → 回复「请发图4」 | S3 |
| S3 等图4 | 用户发图4 | stage → 回复「请发图5」 | S4 |
| S4 等图5 | 用户发图5 | stage → 汇总确认（图/参数/预计 5–8 分钟/费用） | S5 |
| S5 汇总确认 | 用户「确认生成」 | 进入单轮执行 | S6 |
| S5 汇总确认 | 用户「取消」 | 重置 | S0 |
| S5 汇总确认 | 用户改参数 | 更新汇总确认 | S5 |
| S6 生成中 | 单轮工具调用 | upload → create → [wait → get] × N → send file | S7 |
| S7 终态 | 成功 | 文件卡片 + 链接文本 | 结束 |
| S7 终态 | 失败 | 错误码 + 链接兜底 | 结束 |
| S6/S7 | 用户取消词（followup 排队，轮次结束后处理） | 回复不可取消话术，不调用工具、不重置 | 保持 |
| S7 失败/超时 | 用户「重新生成」 | 复用 stagedIds 重新 upload → create（新 idempotencyKey）→ 轮询 → 发送 | S6 |

状态由对话上下文承载（会话键 `conversation:<chat>`）；不新增持久化状态表。会话重置（`/new`）后从 S0 开始。

### 3.3 单轮生成时序

```text
用户「确认生成」
  → 模型调用 im_media_upload({ stagedIds }) → 5 个 TOS URL
  → 模型调用 im_video_prompt() → 提示词原文
  → 模型调用 yootun_video_task_create({
      model, content: [5×image_url(reference_image), 1×text],
      duration:15, resolution:"720p", generate_audio:true, ratio:"9:16", watermark:false,
      confirm:true, idempotencyKey:<uuid>
    })
      → tools/pre-execute guard → ask
      → approval/request → 自动批准 allowed-once
      → 任务受理，返回 id
  → im_generating_notice()：向主聊天直接发「视频生成中，预计 5–8 分钟，完成后会自动发送文件给您，期间请勿重复发送。」
      不经 yootun-text 渲染器；同会话 60 s 内重复调用去重；送达失败只记 warn 并返回 sent:false
  → 循环最多 36 次：
      im_wait({ seconds:10 })
      yootun_media_task_get({ id })
      status ∈ {queued, running} → 继续
      status ∈ {succeeded, failed, cancelled, expired, unknown} → 跳出
  → succeeded：
      im_send_video_from_url({ url: outputs[0].url })
      → 成功：输出「视频已生成（用时约 N 分钟），文件已发送。链接（24 小时内有效）：<url>」
      → 失败：输出「文件发送失败（<code>），请点击链接下载（24 小时内有效）：<url>」
  → failed：输出 error.code + error.message
  → unknown：输出「结果未知，不自动重建；如需重试请回复「重新生成」」
  → 超过 36 次：输出「生成超时，请稍后重试」
```

除 `im_generating_notice` 在任务创建后直接发一次提示外，单轮内不输出中间文本；最终消息在轮次终态由 `yootun-text` 发送一次。用户在 S6 再发消息，`delivery: 'followup'` 让消息排队，不打断轮询。

### 3.4 独立性与弃用

- 新包独立目录 `yootun/plugins/dsh-im-weixin-video`，独立 `package.json` / `tsconfig.json` / `tsdown.config.ts` / `tests`。
- bundle patch 只新增 `preset-yootun-weixin-video` 与 `yootun-im-weixin-video` 两行，不改现有行。
- `dsh-im-bots` 的 `ruleOf` 只增加可选服务消费；策略服务缺席时 `approval`、`delivery`、`composition` 与改前逐字段相等（必须有基线测试）。
- 自动批准只在 preset 命中时生效；插件卸载后回到现有 `approval: 'never'`。
- 弃用步骤：设置页改回 `standard` → 删除 bundle patch 两行 → 删除新包目录（可选）；`dsh-workbench-mcp` 的 caller 行可保留或删除；无数据迁移、无 schema 变更。

## 4. 精确改动（文件级）

### 4.1 新包 `@yootun/dsh-im-weixin-video`

目录：`yootun/plugins/dsh-im-weixin-video/`。

| 文件 | 职责 |
|---|---|
| `package.json` | 包名、`exports`、`scripts.build = tsc -p tsconfig.json && tsdown`、`scripts.test = node --test tests/*.test.ts`；依赖见下 |
| `tsconfig.json` | 继承 `../../../tsconfig.base.json`；`rootDir: src`、`outDir: lib/types`；references 按 `dsh-im-approval` 同款加 `dsh-im`、`dsh-tools`、`dsh-workbench-mcp`、`dsh-media-upload` |
| `tsdown.config.ts` | 与 `dsh-im-approval` 同款：`entry: ['src/index.ts']`、`format: ['esm']`、`platform: 'node'`、`target: 'es2024'`、`dts: true` |
| `src/index.ts` | `name = 'yootun-im-weixin-video'`；按 `config.role` 闭合分支：根级 policy 只提供策略并注册自动批准，preset tools 动态注入宿主服务、注册工具、登记暂存清理 |
| `src/config.ts` | Config schema 为 `role: policy | tools` 判别联合；policy 校验 `approval`，tools 校验版本 id 唯一、steps 非空、prompt 非空、defaults 枚举与等待范围 |
| `src/workflow.ts` | `resolveWorkflow(config)` → `{ version, steps, defaults, prompt }`；fail-closed 错误码 |
| `src/stage.ts` | `stageMedia(ctx, chat, id, signal)` → `stagedId`；`readStaged(stagedId)`；`sweepStaging(dir, ttlMs)` |
| `src/upload.ts` | `uploadStaged(workbench, stagedIds, signal)` → URL 数组；authorize + PUT；整批失败 |
| `src/tos-shared.ts` | 从 `dsh-media-upload` 抽出的共享 authorize/PUT（或在新包内实现并复用其校验函数，见 §5.4） |
| `src/wait.ts` | `waitSeconds(seconds, signal)` |
| `src/send-video.ts` | `sendVideoFromUrl(ctx, chat, url, name, signal)` → 下载、校验、写工作区、`im.send(file)` |
| `src/policy.ts` | `yootunImPresetPolicy` 实现；`mergeRestriction` 纯函数 |
| `src/approval.ts` | `approval/request` 监听；命中 preset + toolName → `allowed-once` |
| `src/errors.ts` | 稳定错误码与 `MediaWorkflowError` |
| `src/tools.ts` | 7 个工具的 `defineTool` 注册、参数 schema、输出 schema、render |
| `tests/*.test.ts` | 见 §7.1；文件名按被测功能命名 |

依赖（`package.json`）：

```json
{
  "peerDependencies": { "@deepseek-ai/cordis": "workspace:~" },
  "dependencies": {
    "@deepseek-ai/schemastery": "workspace:~",
    "@yootun/dsh-im-kit": "workspace:*"
  },
  "devDependencies": {
    "@deepseek-ai/cordis": "workspace:~",
    "@deepseek-ai/cordis-plugin-im-core": "workspace:~",
    "@deepseek-ai/dsh-agent": "workspace:*",
    "@deepseek-ai/dsh-im": "workspace:*",
    "@deepseek-ai/dsh-session": "workspace:*",
    "@deepseek-ai/dsh-tools": "workspace:*",
    "@deepseek-ai/dsh-user-approval": "workspace:*",
    "@deepseek-ai/dsh-agent-preset-registry": "workspace:*",
    "@yootun/dsh-workbench-mcp": "workspace:*",
    "@yootun/dsh-media-upload": "workspace:*",
    "tsdown": "^0.22.2",
    "typescript": "^5.9.3"
  }
}
```

`@yootun/dsh-media-upload` 只在抽共享模块时作为依赖；若第一版在新包内实现 authorize/PUT，则不加该依赖（见 §5.4 的两个选项与推荐）。

### 4.2 `yootun/plugins/dsh-im-bots/src/index.ts`

只改 `ruleOf`（当前在 `index.ts` 的 `ruleOf` 函数，约 393–410 行）：

```ts
const ruleOf = (record: BotRecord): RouterRule | undefined => {
  const entry = catalog[record.platform]
  if (entry === undefined) return undefined
  const composition = compositionOf(record, defaults, ctx.get('agentDefaultModel')?.currentSelection())
  const policy = ctx.get('yootunImPresetPolicy')
  const extra = policy?.restrictFor(composition.agentPreset)
  const approval = policy?.approvalFor(composition.agentPreset) ?? entry.rule.approval
  const delivery = policy?.deliveryFor?.(composition.agentPreset) ?? 'steer'
  return {
    id: `bot:${principalOf(record)}`,
    sources: ['*'],
    bots: [entry.botId(principalOf(record))],
    chats: [],
    users: [],
    scope: entry.rule.scope,
    groupPolicy: 'mention',
    composition: extra === undefined
      ? composition
      : { ...composition, restrict: mergeRestriction(composition.restrict, extra) },
    output: entry.rule.output,
    approval,
    delivery,
    sessionKey: 'conversation',
  }
}
```

`mergeRestriction` 放 `src/registry.ts`（纯函数，可单测）：

```ts
export function mergeRestriction(
  base: ToolRestriction | undefined,
  extra: ToolRestriction | undefined,
): ToolRestriction | undefined {
  if (base === undefined && extra === undefined) return undefined
  if (base === undefined) return extra
  if (extra === undefined) return base
  const allow = base.allow === undefined
    ? extra.allow
    : extra.allow === undefined
      ? base.allow
      : base.allow.filter(name => extra.allow?.includes(name) === true)
  const deny = [...new Set([...(base.deny ?? []), ...(extra.deny ?? [])])]
  return {
    ...(allow === undefined ? {} : { allow }),
    ...(deny.length === 0 ? {} : { deny }),
  }
}
```

约束：

- `ctx.get('yootunImPresetPolicy')` 是可选服务读取；服务缺席时 `extra`/`approval`/`delivery` 全部回落到原值，输出与改前逐字段相等。
- 不改 `compositionOf`、`BotComposition`、`registry.ts` 的持久化结构；`restrict` 仍不落盘。
- `mergeRestriction` 必须有单测：base 无 restrict、extra 无 restrict、allow 交集、deny 并集、空 allow 结果。

### 4.3 `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts`

```ts
export type WorkbenchCaller = 'wx-workbench' | 'xhs-workbench' | 'douyin-workbench'
  | 'media-upload' | 'hr-workbench' | 'im-bots' | 'sysmgmt-workbench' | 'workbench-access'
  | 'im-weixin-video'

export const CALLER_DOMAINS: Readonly<Record<WorkbenchCaller, readonly WorkbenchDomain[]>> = Object.freeze({
  // ...既有行不动...
  'im-weixin-video': ['tos'],
})
```

- 只加类型联合成员与一行映射；既有 caller 零改动。
- 新增测试：`isAllowedFor('im-weixin-video', 'workbench_tos_upload_authorize') === true`；其他域 false。

### 4.4 `yootun/packages/dsh-bundle-yootun/cordis.patch.yml`

在现有 IM bundle 插入块之后追加（只新增，不改现有行）：

```yaml
- insert:
    - id: preset-yootun-weixin-video
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: yootun-weixin-video
        order: 10
        name: 微信多图生视频
        description: 5 步收图 → 确认 → 生成视频 → 发文件
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              complete: true
              includeRuntimeContext: false
              prefix: |-
                <附录 D 的 persona 全文>
          - id: yootun-im-weixin-video-tools
            name: '@yootun/dsh-im-weixin-video'
            config:
              role: tools
              defaultVersion: car-ad
              versions:
                - id: car-ad
                  name: 汽车广告 5 图
                  steps:
                    - { key: scene,  label: 图1 空场景,   hint: 室内空间结构、地面材质、反光 }
                    - { key: front,  label: 图2 前 3/4,   hint: 车头徽标、格栅、大灯、轮毂、行李架 }
                    - { key: side,   label: 图3 正侧,     hint: 腰线、门把手、后视镜、侧裙、轮毂 }
                    - { key: cabin,  label: 图4 座舱,     hint: 仪表台、方向盘、仪表盘、中控台 }
                    - { key: rear,   label: 图5 后 3/4,   hint: 尾门徽标、尾灯、后挡风、后护板 }
                  promptTemplate: |
                    <附录 C 的提示词原文>
                  defaults:
                    duration: 15
                    resolution: 720p
                    ratio: 9:16
                    generateAudio: true
                    watermark: false
              staging:
                ttlMs: 7200000
                maxBytes: 10485760
              wait:
                pollIntervalSeconds: 10
                maxPolls: 36
              send:
                maxBytes: 10485760
                timeoutMs: 120000
    - id: yootun-im-weixin-video
      name: '@yootun/dsh-im-weixin-video'
      config:
        role: policy
        approval:
          preset: yootun-weixin-video
          toolName: mcp__yootun-agent__yootun_video_task_create
```

注意：

- preset 行的 `config.id` 是会话保存的 preset 标识，必须与 `approval.preset` 一致。
- `prefix` 与 `promptTemplate` 都是 YAML 块标量；提示词原文中的 `：`、`；`、`【】` 不需要转义。
- `versions[].promptTemplate` 是唯一提示词来源；persona 里不重复整段提示词，只写流程与禁止事项。
- 新增行必须通过 `pnpm run build:artifacts` 与 bundle 校验；`verify-cordis-config` 会检查 bare 插件在 resolver manifest 的 `dependencies` 中。

### 4.5 明确不改的文件

| 文件 | 不改原因 |
|---|---|
| `packages/**`、`vendor/**`、`apps/**`、`docs/**`（官方目录） | 分区红线：官方目录零改动 |
| `yootun/packages/dsh-im-adapter-weixin/**` | 收发协议、TTL、上限不变 |
| `yootun/plugins/dsh-im-router/src/index.ts` | 已支持 `composition.restrict` 与 `delivery`，无需改 |
| `yootun/plugins/dsh-im-bots/src/registry.ts` 的持久化结构 | `restrict` 仍不落盘；只加纯函数 `mergeRestriction` |
| `yootun/plugins/dsh-im-bots/src/catalog.ts` | 微信 rule 仍 `approval: 'never'`，由策略按 preset 覆盖 |
| `yootun/plugins/dsh-client-ui-im/**` | 原单不改；设置页 preset 选择由 1209 补充单新增 |
| `yootun/plugins/dsh-media-upload/src/**` | 第一版不改；若抽共享模块，只加导出与单测（见 §5.4） |
| `tools.dofe.ai/**`、`docker-helm.dofe.ai/**` | 零改动 |

## 5. 详细设计

### 5.1 Config 与版本管理

- `versions[]` 是部署可变配置；每个版本有唯一 `id`、`name`、`steps[]`（5 项，顺序即引导顺序）、`promptTemplate`（非空原文）、`defaults`。
- `defaultVersion` 必须指向 `versions[]` 中存在的 `id`；缺失、重复 id、steps 为空、prompt 为空、defaults 枚举越界，一律在加载期 fail-closed（插件加载失败，日志给出字段路径）。
- `resolveWorkflow(config)` 是纯函数：返回当前版本快照；不缓存可变引用，Config 重载后下一次调用读到新值。
- 多版本扩展：后续只加 `versions[]` 条目 + 新 preset（或让 preset 指定 `version`），不改代码；第一版不做版本切换 UI。

### 5.2 5 步状态机与提示词

> 收图方式、汇总确认格式与 persona 全文已由 [1210 实施单](../../1210/features/weixin-video-smart-collect.md) 取代；本节保留为历史记录。

- persona 全文见附录 D；5 步话术、确认词、取消词、重发、一次多张、参数修改都在 persona 里。
- 确认词集合：`开始生成`、`开始`、`确认`、`生成`、`确认生成`；取消词集合：`取消`、`不生成`、`算了`。其他文字视为参数修改或新图片。以上确认/取消词只在 S5 汇总确认阶段生效；任务提交后的取消词与「重新生成」按 §3.2 的提交后分支处理。
- 每步只接受对应角色的图；用户发错图时提示「这是图N的位置，请发送<角色>图片」，不暂存错图。
- 用户一次发多张：按消息内顺序依次暂存，更新步骤；超出 5 张的忽略并提示。
- 汇总确认必须包含：5 个 stagedId 与 label、默认参数、提示词来源（固化不可修改）、预计 5–8 分钟、费用提示、确认/取消方式、提交后不可取消。
- 用户确认后进入单轮执行；轮次中间不输出过程文本。

### 5.3 暂存

- 目录：`$DSH_HOME/yootun/im/staging/<sessionDigest>/<stagedId>.bin` + `<stagedId>.json`；`sessionDigest = sha256(sessionId)[0..16]`，避免路径含用户可控字符。
- `stagedId` 由服务端生成（UUID 或随机 hex），绝不接受调用方路径；文件名不含原始媒体名，原始名只写入旁路 JSON。
- 写入：先写临时文件 → `rename` 原子落位；目录与文件 0600/0700；写入前检查 `maxBytes`，超限返回 `media_too_large`。
- 幂等：同一 `chat + media id + sha256` 在 TTL 内返回同一 `stagedId`；并发同 id 用进程内 `Map<key, Promise>` 合并。
- 清理：启动时全量 sweep；每次写入后按 1 分钟节流 sweep；插件卸载时 `rm -rf` 本插件暂存根目录（只删自己的目录）。
- 磁盘满 / 权限失败：返回 `stage_failed`，不抛出未分类错误；日志只记错误名与路径，不记字节内容。
- TTL 2 小时（Config `staging.ttlMs`）；过期文件读取返回 `staged_expired`。

### 5.4 TOS 上传

- 只接受 `stagedIds`；逐个读暂存明文，调用 `workbench_tos_upload_authorize({ filename, contentType, size })`。
- 授权响应必须经 `validateAuthorizationResponse` 同款校验：https、非内网/环回主机、`maxBytes` 覆盖请求大小、`publicUrl` 是 https；校验失败返回 `upload_failed`，不发起 PUT。
- PUT：预签名 URL 只在宿主内使用；`redirect: 'error'`；`content-length` 由 fetch 按 Blob 大小生成，不手动声明（显式声明会被 undici 以 `UND_ERR_INVALID_ARG` 拒绝，请求不会发出）；超时与 5xx/网络错误有限重试（默认 3 次，指数退避），4xx 不重试；失败整批失败。
- 失败诊断：`authorizeAndPut` 在最终失败时通过 `TosPutOptions.onFailure(stage, detail)` 回调一次，`stage ∈ authorize | validate | put`，`detail` 只含错误名、Workbench 稳定码、HTTP 状态码或校验固定文案；预签名 URL、凭证、object key 不进入回调。`runMediaUpload` 把它接到 `ctx.logger.warn`。
- 成功返回 `publicUrl`；预签名 URL、`headers`、object key 不进日志、不进返回值。
- 复用策略（二选一，推荐 A）：
  - A. 在 `dsh-media-upload` 抽 `src/tos-shared.ts`，导出 `authorizeAndPut(workbench, meta, bytes, signal)`；`dsh-media-upload` 与新包共用；需补 `dsh-media-upload` 单测并保持其行为不变。
  - B. 新包内实现 authorize/PUT（约 100 行），复用 `dsh-media-upload` 导出的 `validateAuthorizationResponse` 与 `isForbiddenPublicHost`；不改 `dsh-media-upload`。
  - 选 A 的条件：允许本单触碰 `dsh-media-upload` 的导出面；选 B 的条件：要求新包对现有包零改动。第一版默认 B，避免扩大影响面；若后续出现第三个消费方再抽 A。

### 5.5 轮询与等待

- 单轮内循环：`im_wait({ seconds: pollIntervalSeconds })` → `yootun_media_task_get({ id })`；最多 `maxPolls` 次（默认 36）。
- `im_wait` 用 `setTimeout` + `AbortSignal`；中止返回 `wait_aborted`；不占用事件循环句柄（`unref`）。
- tools 侧的状态推进依赖对账：`media_generation_run` 只负责把任务提交到火山并把 `running` 落库；火山完成后的 `succeeded` 与产物 URL 由 `tools_dofe.media_generation_reconcile` 回填，该任务由 celery beat 每 15 s 投递到 `tools.media_generation` 队列。**部署必须同时运行 worker 与 beat**——只有 worker 时任务永远停在 `running`，agent 轮询到 `maxPolls` 后超时。
- 终态：`succeeded` / `failed` / `cancelled` / `expired` / `unknown` 立即跳出；`queued` / `running` 继续。
- 超过 `maxPolls`：回复「生成超时，请稍后重试」，不自动重建任务；任务可能仍在火山执行并计费。
- 工具调用超时：`yootun_media_task_get` 走 MCP 客户端的单次调用预算；`im_wait` 的工具 `timeoutMs` 设为 `(maxSeconds + 5) * 1000`。
- 实施前置验证：agent 轮次是否允许连续 5–6 分钟、`tools` 管线是否对单轮工具调用次数/总时长设限（见 §10）。

### 5.6 文件发送

- 下载上限：`min(im.send.maxMediaBytes, adapter.maxUploadBytes)`；默认 10 MiB；超限返回 `video_too_large`。
- 下载：`fetch` 火山 URL，`redirect: 'error'`，流式读取并计数，超限立即中止；校验 `content-type` 为 `video/mp4`（或 `video/quicktime` / `video/webm`）。
- 写入：工作区 `.dsh/im/<stagedId>.mp4`（宿主生成 id，不含用户路径）；写完 `im.send(chat, h.file(...))`，由适配器三步上传。
- 写入必须带会话级沙箱策略：`fs.writeBytes(target, data, undefined, signal, sandboxPolicyOf(session))`。托管会话文件系统会按它围栏写入，缺省时沙箱后端以自己的默认策略拒绝工作区写入并返回 `FS_SANDBOX_DENIED`，被收敛成 `download_failed`。
- 发送成功：返回 `confirmed`；发送失败：返回 `send_refused` / `upload_failed`；模型降级为只回链接。
- 文件发送后保留工作区文件（与 `im_send_file` 一致），由既有工作区清理策略处理；不在本插件内删除。
- 文件卡片在微信里是 `file_item`，不是内嵌播放；汇总确认与最终文案都不承诺内嵌播放。

### 5.7 自动批准

判定点是策略服务 `yootunImPresetPolicy.autoApprovesTool(req)`：工具名等于配置的公共名，且请求所属 Agent 的**当前组合** preset 等于 `yootun-weixin-video` 时返回 true。按组合判定而不是 session 投影，是因为托管会话经 `presets.mount` 挂载，不写 `agent-preset/selected` 投影，`presetForSession` 对它恒为 null。

两个 answerer 共用这一判定：

1. `@yootun/dsh-im-approval`（IM 审批卡桥接）以 `{ prepend: true, global: true }` 注册，是托管会话请求的第一个 answerer。它必须在**发卡前**调用 `autoApprovesTool`：命中即返回 `allowed-once`，否则才走审批卡。不这样做的后果是真机上自动批准永远不生效——桥接先认领请求并等卡超时，后面的 answerer 不会执行。
2. 本插件的兜底监听器以 `{ global: true }` 注册（**不** `prepend`），只在桥接缺席时作为第一个 answerer 生效。

`global` 是收到事件的前提：`approval/request` 以 `scopeTarget(agent, agent)` 派发，carrier 的 filter 会把根级插件的监听器整体滤掉。放行面仍由 `autoApprovesTool` 的精确工具名与 preset 约束，`global` 只决定能否收到事件。

- 只匹配 `yootun_video_task_create` 的公共工具名；`yootun_media_task_get` 是 read，本就免审批。
- `agentPresets` 缺席或 Agent 上下文不可读时不命中（回到原策略，不扩大放行面）。
- 审计：官方 `approval/asked` + `approval/decided` 记录 `allowed-once`；插件日志只记 preset、toolName、sessionId，不记参数/URL。

### 5.8 错误码与降级矩阵

| 工具 | 错误码 | 触发 | 模型行为 | 用户文案 |
|---|---|---|---|---|
| `im_workflow_spec` | `workflow_not_configured` | 无版本 / `defaultVersion` 缺失 | 不调用生成工具，回复配置错误 | 「工作流未配置，请联系管理员」 |
| `im_video_prompt` | `prompt_empty` | 模板为空 | 同上 | 同上 |
| `im_media_stage` | `media_not_found` | 媒体 id 不存在 | 提示重发该图 | 「图片处理失败，请重新发送该图」 |
| `im_media_stage` | `media_expired` | 入站登记过期 | 提示重发该图 | 「图片已过期，请重新发送该图」 |
| `im_media_stage` | `media_too_large` | 超 `staging.maxBytes` | 提示换图 | 「图片过大，请压缩后重发」 |
| `im_media_stage` | `stage_failed` | 磁盘/权限/写入失败 | 提示重试 | 「图片处理失败，请稍后重试」 |
| `im_media_upload` | `staged_not_found` / `staged_expired` | 暂存缺失/过期 | 提示重新走 5 步 | 「图片已过期，请重新发送」 |
| `im_media_upload` | `upload_failed` | TOS 授权/PUT 失败 | 不创建任务；图片仍在，不重置、不要求重发 | 「图片上传失败，图片已保留，请稍后回复「确认生成」重试」 |
| `yootun_video_task_create` | `MEDIA_MODEL_NOT_ALLOWED` / `MEDIA_PARAM_UNSUPPORTED_FOR_MODEL` | 参数越界 | 透传 code/message，并提示可回复「重新生成」 | 「生成失败：<code>：<message>」 |
| `yootun_media_task_get` | `MEDIA_TASK_NOT_FOUND` | 任务 id 无效 | 不重建，回复失败，并提示可回复「重新生成」 | 「任务不存在，请重新生成」 |
| `im_send_video_from_url` | `video_too_large` | 超 10 MiB / 20 MiB | 只回链接 | 「文件过大，请点击链接下载（24 小时内有效）」 |
| `im_send_video_from_url` | `download_failed` / `upload_failed` / `send_refused` | 下载/上传/发送失败 | 只回链接 | 「文件发送失败，请点击链接下载（24 小时内有效）」 |
| 轮询 | 超过 `maxPolls` | 36 次仍 running | 停止，不重建 | 「生成超时，任务已提交且无法取消，可能仍在生成并产生费用；如需重试请回复「重新生成」」 |
| 轮询 | `unknown` | 通道结果未知 | 停止，不重建 | 「结果未知，不自动重建；如需重试请回复「重新生成」」 |

### 5.9 安全与审计

- 微信 `aes_key`、`bot_token` 只在适配器内使用；暂存/上传只处理明文图片字节，不接触密钥。
- TOS 预签名 URL、`headers`、object key 只在宿主内使用；不进日志、不进返回值、不进会话。
- 暂存目录 0700、文件 0600；`stagedId` 服务端生成；路径不含用户可控字符。
- 下载视频禁止重定向；校验 host 为火山 TOS 域名（`ark-acg-cn-beijing.tos-cn-beijing.volces.com`）或至少校验 https + 非内网；大小上限流式计数。
- 日志不含图片字节、视频字节、提示词全文、预签名 URL；只记 id、字节数、错误码、耗时。
- 审计：`approval/asked` + `approval/decided`；媒体任务台账 `face=agent`；本插件不新增审计表。

### 5.10 生命周期与资源清理

- `apply`：解析 Config → `resolveWorkflow` → 注册 7 个工具（`ctx.tools.register`，effect 管理）→ `ctx.provide('yootunImPresetPolicy', ...)` → `ctx.on('approval/request', ...)` → 启动 sweep。
- 所有注册经 `ctx.effect` / `ctx.on`；卸载时工具、监听器、策略服务自动释放。
- `im_wait` 的 timer 在 abort 时 `clearTimeout`；不留下句柄。
- 暂存目录在卸载时删除本插件根目录（只删自己创建的 `staging` 子目录）；进行中的上传/下载经 `exec.signal` 中止。
- MCP 调用经 `yootunWorkbench.callTool(..., signal)`；插件卸载时在途调用随 signal 中止。
- 进程重启：暂存 TTL 2 小时内可继续；会话记录由 IM 宿主持久化；任务状态由 tools 台账持久化，重启后不自动续轮询（用户需重新确认）。

### 5.11 独立性与弃用

见 §3.4。补充验收要求：

- 策略缺席基线测试：不挂新插件时，`ruleOf` 输出与改前逐字段相等（approval、delivery、composition 全部一致）。
- 插件卸载测试：专用 bot 的 approval 回到 `never`，视频创建被拒；其他 bot 零影响。
- 现有 preset 测试：`standard` / `minimal` 的插件列表、工具集、persona 不变。

### 5.12 多版本扩展

- 第一版只有 `car-ad`；`versions[]` 结构已预留。
- 后续加版本：新增 `versions[]` 条目（id、steps、promptTemplate、defaults）+ 新 preset（或让 preset Config 指定 `version`）；不改代码。
- 版本 id 全局唯一；`defaultVersion` 必须存在；缺失 fail-closed。
- 版本切换 UI、按用户选择版本、A/B 测试不在本单范围。

## 6. 影响面（三仓逐文件；"不改"也列出）

### 6.1 yootun-agent 改动

| 文件 | 改动 | 必改 | 依据 |
|---|---|---|---|
| `yootun/plugins/dsh-im-weixin-video/**` | 新包：7 工具、策略、自动批准、Config、测试 | 是 | 本单 §4.1、§5 |
| `yootun/plugins/dsh-im-bots/src/index.ts` | `ruleOf` 合并 restrict/approval/delivery | 是 | §4.2 |
| `yootun/plugins/dsh-im-bots/src/registry.ts` | 新增 `mergeRestriction` 纯函数 | 是 | §4.2 |
| `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` | caller `im-weixin-video` → `['tos']` | 是 | §4.3 |
| `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | preset 行 + 插件行 | 是 | §4.4 |
| `yootun/docs/1208/00-overview.md` | 索引登记 | 是 | 分区规则 |
| `yootun/docs/1208/features/weixin-video-workflow.md` | 本实施单 | 是 | 分区规则 |
| `yootun/docs/1208/features/weixin-video-workflow-acceptance.md` | 验收文档 | 是 | 分区规则 |

### 6.2 yootun-agent 不改

| 文件 | 不改原因 |
|---|---|
| `packages/**`、`vendor/**`、`apps/**`、`docs/**` | 官方目录零改动 |
| `yootun/packages/dsh-im-adapter-weixin/**` | 协议、TTL、上限不变 |
| `yootun/plugins/dsh-im-router/**` | 已支持 restrict/delivery |
| `yootun/plugins/dsh-im-bots/src/catalog.ts` | 微信 rule 保持 never，由策略覆盖 |
| `yootun/plugins/dsh-client-ui-im/**` | 设置页已支持 agentPreset |
| `yootun/plugins/dsh-media-upload/**` | 第一版不改；选 §5.4 A 时只加导出与单测 |
| `yootun/plugins/dsh-im-approval/**` | 审批卡桥接加 `global` 并在发卡前咨询 `yootunImPresetPolicy.autoApprovesTool`（见 §5.7）；桥接缺席时由新插件的兜底监听器自动批准 |

### 6.3 tools.dofe.ai / docker-helm.dofe.ai 零改动依据

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/agent/server.py` | 不改 | 否 | 复用现有媒体生成三工具，契约无增量 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md` | 不改 | 否 | 无新增/变更工具 |
| docker-helm.dofe.ai | `runtime/mcp-gateway/route-registry.yml` / `nginx/` / `docker-compose.yml` | 不改 | 否 | 无新路由/队列/env |

## 7. 测试矩阵

### 7.1 单测（新包 `tests/`）

| 文件 | 用例 | 预期 |
|---|---|---|
| `config.test.ts` | 正常解析 `car-ad`；`defaultVersion` 缺失；重复 id；steps 为空；prompt 为空；defaults 枚举越界 | 正常返回快照；异常一律加载期 fail-closed，错误含字段路径 |
| `workflow.test.ts` | `resolveWorkflow` 返回 steps 顺序、defaults、prompt 原文 | 与 Config 逐字一致；不改写、不截断 |
| `stage.test.ts` | 正常暂存；同 id 幂等；TTL 过期；超 `maxBytes`；媒体不存在；磁盘写失败；`stagedId` 不含用户字符；sweep 只删过期项 | 成功返回 stagedId；失败返回稳定码；不误删未过期文件 |
| `upload.test.ts` | 5 张成功；第 3 张授权失败整批失败；PUT 4xx 不重试；5xx 重试后成功；授权响应非法（http/内网/maxBytes 不足）拒绝；预签名不进返回值/日志 | 成功返回 5 个 publicUrl；失败无部分 URL；日志无预签名 |
| `wait.test.ts` | 1 秒/30 秒边界；0/31 拒绝；abort 中止；timer 清理 | 返回 waitedMs；中止返回 `wait_aborted`；无残留句柄 |
| `send-video.test.ts` | 8 MB 成功；15 MB 超 im 上限；25 MB 超适配器上限；下载失败；content-type 非 video；上传失败 | 成功 `confirmed`；超限 `video_too_large`；失败降级码 |
| `policy.test.ts` | `restrictFor` 命中/不命中；`approvalFor` 命中/不命中；`deliveryFor` 命中/不命中；`mergeRestriction` 的 base/extra 组合 | 命中返回白名单/ask/followup；不命中 undefined；合并结果正确 |
| `approval.test.ts` | 命中 preset + toolName → `allowed-once`；preset 不匹配 → `next()`；toolName 不匹配 → `next()`；`agentPresets` 缺席 → `next()` | 只有命中路径放行 |
| `tools.test.ts` | 7 个工具的入参校验、输出 schema、错误码 | 非法入参拒绝；输出符合 schema；错误码稳定 |

### 7.2 集成（新包 `tests/` + 复用现有夹具）

| 场景 | 夹具 | 预期 |
|---|---|---|
| 5 步收图 | 假 im media store（`readFile` 返回明文） | 每步 stage 成功，回复对应下一步 |
| 确认后单轮 | 假 TOS（授权 + PUT）、假 MCP server（create 返回 id、get 返回 5–8 分钟 running 序列后 succeeded）、假视频下载（8 MB） | 36 次内到 succeeded；文件卡片 + 链接文本 |
| 取消 | 同上 | 重置到图1，不上传、不创建 |
| 重发图3 | 同上 | 替换 stagedId，回到该步 |
| 一次发多张 | 同上 | 按顺序接收，更新步骤 |
| 媒体过期 | 假 media store 返回 404 | `media_expired`，提示重发 |
| 文件失败 | 假下载返回 15 MB | 只回链接 |
| 审批审计 | 假 approval 服务 | `approval/decided` 为 `allowed-once` |

### 7.3 真机

| # | 步骤 | 预期 | 证据 |
|---|---|---|---|
| T1 | 设置页绑定微信 bot，`agentPreset` 选 `yootun-weixin-video` | 下一条消息命中专用 preset | 设置页截图 + 日志 |
| T2 | 发图1（空场景） | 回复「已收到图1，请发图2」 | 微信截图 |
| T3 | 依次发图2–图5 | 每步回复对应下一步；第 5 步后汇总确认 | 微信截图 |
| T4 | 回复「确认生成」 | 进入生成；微信显示「正在输入…」 | 微信截图 |
| T5 | 等待 5–8 分钟 | 收到文件卡片 + 链接文本 | 微信截图 + 文件大小 |
| T6 | 点开文件卡片 | 可下载/播放；大小约 8 MB | 手机截图 |
| T7 | 回复「取消」 | 重置到图1，不上传 | 微信截图 |
| T8 | 回复「重发图3」+ 新图 | 替换图3，回到该步 | 微信截图 |
| T9 | 一次发 5 张 | 按顺序接收，直接汇总确认 | 微信截图 |
| T10 | 发图后等 31 分钟再确认 | `media_expired`，提示重发 | 微信截图 + 日志 |
| T11 | 核对 tools 台账 | `face=agent`、`created_by=本人`、状态与产物 | SQL 查询 |
| T12 | 核对审批审计 | `approval/decided` 为 `allowed-once` | 会话日志/审计 |

### 7.4 独立性与回归

| 用例 | 预期 |
|---|---|
| 不挂新插件，`ruleOf` 基线 | approval、delivery、composition 与改前逐字段相等 |
| 挂新插件但 preset 不是 `yootun-weixin-video` | `ruleOf` 与基线相等 |
| 卸载新插件后专用 bot | approval 回到 `never`，视频创建被拒 |
| 现有微信 bot（preset=standard） | 行为不变 |
| `standard` / `minimal` preset | 插件列表、工具集、persona 不变 |
| R8 | 非专用会话 | standard 等 preset 的 agent 模型请求不含任何 `im_*` 工具；专用会话 `restrict({ allow: PRESET_TOOL_ALLOWLIST })` 通过 |
| `dsh-workbench-mcp` 既有 caller | 域门行为不变 |

### 7.5 门禁命令

```sh
pnpm --filter @yootun/dsh-im-weixin-video test
pnpm --filter @yootun/dsh-im-weixin-video build
node yootun/scripts/typecheck-tests.mjs --package dsh-im-weixin-video
pnpm --filter @yootun/dsh-im-bots test
pnpm --filter @yootun/dsh-im-bots build
pnpm --filter @yootun/dsh-workbench-mcp test
pnpm --filter @yootun/dsh-workbench-mcp build
pnpm run build:artifacts
pnpm run build:check
pnpm run lint
```

- 新增测试文件必须登记到包的 `test` 脚本（`node --test tests/*.test.ts` 已覆盖，但若有子目录需显式列出）。
- `typecheck-tests.mjs` 是分区测试类型门禁；新包必须通过。
- oxlint 对改动目录无新告警。

## 8. 实施步骤（每阶段一次本地提交，不 push）

### W1 骨架与策略

- 新建 `yootun/plugins/dsh-im-weixin-video/`：`package.json`、`tsconfig.json`、`tsdown.config.ts`、`src/index.ts`、`src/config.ts`、`src/workflow.ts`、`src/policy.ts`、`src/errors.ts`、`src/tools.ts`（先只注册 `im_workflow_spec` / `im_video_prompt`）。
- `src/registry.ts` 加 `mergeRestriction` + 单测。
- `dsh-im-bots/src/index.ts` 改 `ruleOf`。
- `dsh-workbench-mcp/src/whitelist.ts` 加 caller。
- 测试：config、workflow、policy、mergeRestriction、策略缺席基线。
- 提交：`feat(yootun): 新增微信多图生视频工作流骨架与策略服务`。

### W2 暂存与上传

- 新增 `src/stage.ts`、`src/upload.ts`、`src/tos-shared.ts`（或复用 `dsh-media-upload` 导出）。
- 注册 `im_media_stage` / `im_media_upload`。
- 测试：stage、upload、授权校验、整批失败、清理。
- 提交：`feat(yootun): 微信视频工作流增加图片暂存与 TOS 上传`。

### W3 轮询与文件发送

- 新增 `src/wait.ts`、`src/send-video.ts`、`src/approval.ts`。
- 注册 `im_wait` / `im_send_video_from_url`，注册自动批准。
- 测试：wait、send-video、approval、审计。
- 提交：`feat(yootun): 微信视频工作流增加轮询等待与文件发送`。

### W4 挂载与集成

- `dsh-bundle-yootun/cordis.patch.yml` 加 preset 行 + 插件行。
- 集成测试：假 MCP、假 TOS、假 media store、5 步会话。
- `pnpm run build:artifacts` + `pnpm run build:check`。
- 提交：`feat(yootun): 微信视频工作流挂载 preset 与集成测试`。

### W5 真机与回填

- 按 [验收文档](weixin-video-workflow-acceptance.md) 执行 T1–T12。
- 修复后提交：`fix(yootun): 微信视频工作流真机验收修复`。
- 回填 §12 状态与验收记录。

## 9. 风险与对策

| # | 风险 | 对策 |
|---|---|---|
| R1 | 5 步引导耗时长，用户中途离开 | 暂存 TTL 2 小时；超过提示重发 |
| R2 | 模型在确认前上传 TOS | `im_media_upload` 只接受 stagedIds；persona 硬约束；审计可查 |
| R3 | 模型改写提示词 | `im_video_prompt` 返回原文；persona 要求逐字使用；真机核对 content.text |
| R4 | 模型不按 5 步顺序 | `im_workflow_spec` 返回 steps；固定话术；错图提示重发 |
| R5 | 单轮 5–6 分钟被轮次/工具超时打断 | §10 V3 先验证；不行则改 `schedule` 分轮次（另立方案） |
| R6 | 轮询调用频次高 | `im_wait` 10 秒/次 + 36 次上限 |
| R7 | 文件超 10 MiB（im 层）/20 MiB（适配器层） | 720p/9:16 实测约 8 MB；超限降级链接 |
| R8 | 文件卡片不是内嵌播放 | 文案不承诺内嵌；链接可在浏览器播放 |
| R9 | 微信外链体验差 | 文件卡片为主，链接兜底 |
| R10 | 自动批准扩大放行面 | 只对专用 preset + 视频创建；审计可追溯 |
| R11 | 新插件影响现有功能 | 独立目录 + 可选服务消费 + 策略缺席零动作 + 基线测试 |
| R12 | 多版本配置冲突 | `versions[]` 唯一 id；`defaultVersion` 必须存在；缺失 fail-closed |
| R13 | 提示词模板与 5 步顺序不一致 | 模板里的「图N」必须与 steps 顺序一致；发版前人工核对 |
| R14 | 暂存磁盘占满 | 单图上限 10 MiB、TTL 2 小时、启动/写入节流 sweep、磁盘错误返回稳定码 |

## 10. 实施前置验证清单（W1 开始前必须完成）

| # | 验证 | 方法 | 通过标准 | 不通过时 |
|---|---|---|---|---|
| V1 | `tools.restrict({ allow })` 接受 MCP 公共名 | 最小测试：`agentCtx.tools.restrict({ allow: ['mcp__yootun-agent__yootun_media_task_get'] })` | 不抛 unknown tool；工具可见 | 改用 raw name 或调整注册方式 |
| V2 | `approval/request` 的 `req.toolName` 形态 | 假 MCP + 审批服务，打印 `req.toolName` | 确认是公共名或 raw 名 | 按实际形态改 `approval.toolName` |
| V3 | 单轮 5–6 分钟不被超时打断 | 假 MCP 模拟 36 次 running，观察 agent 轮次与工具管线 | 轮次不超时、工具不被中断 | 改 `schedule` 分轮次（另立方案） |
| V4 | 文件双层上限 | 假视频 8 MB / 15 MB / 25 MB 走 `im.send(file)` | 8 MB 通过；15 MB 被 im 层拒；25 MB 被适配器拒 | 调整 `send.maxBytes` 或降级链接 |
| V5 | 微信外链体验 | 真实火山 URL 在微信点一次 | 记录是直接播放/提示外部浏览器/被拦截 | 文件卡片为主，链接兜底 |

V1–V4 是代码前置，V5 是产品前置；任一不通过都先回本单更新方案，不带着不确定开工。

### 10.1 W1 代码级结论（2026-12-08）

| # | 结论 | 代码依据 |
|---|---|---|
| V1 | 通过（有部署前提）：`restrict()` 只校验 `allow` 名是否属于当前 scope 可继承的注册或 inclusion；MCP client 以 `mcp__<serverName>__<rawName>` 注册公共名，`yootun-agent` 的 serverName 固定，因此两个媒体工具公共名可被限制。W4 集成必须保证 managed MCP 插件已挂载且工具已广播，否则 restrict 会按 unknown tool fail-closed。 | `packages/core/tools/src/index.ts:260-293`；`packages/mcp/mcp-client/src/tools.ts:155-161,207-258`；`yootun/plugins/dsh-managed-mcp/src/constants.ts:9-10` |
| V2 | 通过：`req.toolName` 是 ToolRuntime 公共名。工具管线把 `exec.name` 原样传给 `approval.request`；MCP 注册表键也是公共名，raw 名只在调用远端 MCP server 时使用。W3 按 `mcp__yootun-agent__yootun_video_task_create` 匹配。 | `packages/core/tools/src/pipeline.ts:522-546`；`packages/mcp/mcp-client/src/tools.ts:207-258` |
| V3 | 代码级通过：agent turn 在用户/宿主取消前可连续执行 step 与工具 batch；当前代码没有单轮总时长上限或工具调用次数上限，`maxParallelToolCalls` 只限制一个 step 内并发工具数。工具超时是可选的 per-definition 协作预算，W1 的只读工具未设置。运行时验证在 W3/W4 集成测试补。 | `packages/core/agent-loop/src/agent.ts:314-383,567-578`；`packages/core/agent-loop/src/index.ts:293-305`；`packages/core/tools/src/contracts.ts:90-99` |
| V4 | 部分通过：适配器 `media.maxUploadBytes` 对最终出站媒体硬限 20 MiB；`im.send.maxMediaBytes` 只在 `im_send_file` 把跨执行世界文件内联成 data URL 时生效，宿主工作区本地文件直接发 file URL，不经该上限。W3 必须在下载前按插件 `send.maxBytes` fail-closed，并把适配器上限视为第二层兜底；8 / 15 / 25 MB 的运行时矩阵在 W3 补。 | `packages/experimental/im/src/config.ts:60-62`；`packages/experimental/im/src/tools.ts:580-605`；`yootun/packages/dsh-im-adapter-weixin/src/config.ts:244-246`；`yootun/packages/dsh-im-adapter-weixin/src/prepare.ts:200-214` |

V4 的实现方案相应收紧为：`im_send_video_from_url` 先执行插件层 `send.maxBytes` 上限与 content-type 校验，再写工作区；不依赖 `im.send.maxMediaBytes` 拦截本地文件。

## 11. 待确认项回填

| # | 问题 | 结论 |
|---|---|---|
| 1 | 多图语义 | 5 张全部 `reference_image`，不做首尾帧 |
| 2 | 是否支持纯文字 | 第一版只做图生视频；需要时白名单加 `yootun_image_task_create` |
| 3 | 出站方式 | 文件卡片 + 链接兜底；最终测试再调整 |
| 4 | 费用提示 | 汇总确认里说明「可能产生模型费用」；最终回复不重复 |
| 5 | 长轮询消息投递 | `followup`，生成期间消息排队 |
| 6 | TOS 保留期/隐私 | 沿用现有桶策略；汇总确认说明「确认后上传」 |
| 7 | 轮询频次 | 10 秒/次，36 次上限；真机按 5–8 分钟校准 |
| 8 | 单轮会话 | 是单个 assistant 轮次内的连续工具调用 |
| 9 | 提示词固化 | 插件 Config + `im_video_prompt`；只能改配置文件 + 发版 |
| 10 | 默认参数 | 720p / 15s / 9:16 / 生成音频 / 无水印 |
| 11 | 5 步固化 | `car-ad` 版本；后续 `versions[]` 扩展 |
| 12 | 本地暂存 | 每步暂存，确认后一次性上传 TOS |
| 13 | 音频限制 | 提示词描述纯音乐/无歌词/无旁白；不承诺版权曲目 |
| 14 | 预计时长 | 汇总确认写 5–8 分钟；最终回复带实际用时 |
| 15 | 文件大小 | 720p/15s 实测约 8 MB；9:16 待真机确认 |

## 12. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本单） | 2026-12-08 | `main` | 实施单 + 验收文档 + 索引 |
| tools 合入 `yootun` | — | — | 无增量 |
| docker-helm 部署测试环境 | — | — | 无增量 |
| yootun-agent 开发 | 2026-12-08（W1–W4） | `feat/weixin-video-workflow` | W1–W4 全部完成并通过验收。W1：新包骨架、Config、`im_workflow_spec` / `im_video_prompt`、`yootunImPresetPolicy`、`ruleOf` 可选消费与 `mergeRestriction`、caller 白名单。W2：`im_media_stage`（本地暂存、0600/0700、原子写、TTL、幂等与并发合并、sweep）、`im_media_upload`（只收 stagedIds、授权校验与 content-block 回退解析、PUT 重试分类、整批失败）。W3：`im_wait`、`im_send_video_from_url`（流式超限早停、MIME 校验、Unicode 展示名、下载+发送总预算）、自动批准。W4：bundle patch 挂载 preset 与插件行（附录 C/D 逐字）、resolver manifest 登记、bundle 契约测试、工具链集成测试、agent-loop 确认后单轮 e2e（真实 loop + 真实审批服务 + scripted LLM，11 次模型调用、轮询 3 次、最终文本含链接）、五步收图多轮 e2e（单图五轮 + 确认生成 / 取消 / 重发图3 / 一次五张 / 改参，覆盖 I1、I2、I6、I7、I8、I11 的工具序列与跨轮 stagedId 流转）。产品修正（2026-12-08）：明确任务提交后不可取消；persona 汇总确认提示不可取消；提交后取消词不重置、不调工具、按状态回复；失败/超时支持「重新生成」复用 stagedIds 与新 idempotencyKey；collection-flow 新增 completed-cancel、timeout-cancel、failed-regeneration 自动化用例（新包 63/63）。门禁：新包 60/60、bundle 31/31、`build:artifacts` 8/8、`build:check` 2/2、全仓 lint 通过；W5 真机待执行 |
| yootun-agent 合入 `main` | 2026-12-08 | `main` | 按维护者指示先合入推送（真机随后）：`feat/weixin-video-workflow` 快进合入 `main` 并推送 `origin/main`（2026-12-08 快进合入，pre-push typecheck 通过）；合入后在 `main` 上复跑门禁全过：新包 63/63、`dsh-im-bots` 81/81、`dsh-workbench-mcp` 41/41、bundle 31/31、`build:check` 2/2；本地开发分支已删除；tools 零改动无增量 |
| 发版 | 待回填 | — | 负责人安排 |
| 补充单 | 2026-12-09 | `feat/im-bot-preset-picker` | 设置页 preset 选择，见 [1209 实施单](../../1209/features/im-bot-preset-picker.md) |
| 修正单 | 2026-12-09 | `fix/im-weixin-video-runtime-import` | 修正运行时 `.ts` 导入并接入产物门禁，见 [runtime-import 修正单](../../1209/features/im-weixin-video-runtime-import.md) |
| 修正单 | 2026-12-09 | `fix/im-weixin-video-tool-scope` | 六个宿主工具收敛到 `yootun-weixin-video` preset，见 [tool-scope 修正单](../../1209/features/im-weixin-video-tool-scope.md) |
| 修正单 | 2026-12-09 | `main`（真机联调） | 四处真机阻塞与一处体验项，均在本文件内更新：① `im_media_upload` 去掉显式 `content-length`（undici 拒绝，PUT 不发出）；② 自动批准改为策略服务判定 + 桥接发卡前咨询 + 两处 `global`（原实现被桥接 prepend 认领，永不生效）；③ `im_send_video_from_url` 写工作区带会话级沙箱策略（原缺失导致 `FS_SANDBOX_DENIED`）；④ 预计时长按实测改为 5–8 分钟；⑤ 新增 `im_generating_notice` 在任务创建后直接发「生成中」提示。 |

## 13. 验收

### 13.1 开发侧自动验收

- [x] `pnpm --filter @yootun/dsh-im-weixin-video test` 全过；
- [x] `pnpm --filter @yootun/dsh-im-weixin-video build` 通过；
- [x] `node yootun/scripts/typecheck-tests.mjs --package dsh-im-weixin-video` 通过；
- [x] `pnpm --filter @yootun/dsh-im-bots test` / `build` 通过；
- [x] `pnpm --filter @yootun/dsh-workbench-mcp test` / `build` 通过；
- [x] `pnpm run build:artifacts` + `pnpm run build:check` 通过；
- [x] oxlint 对改动目录无新告警；
- [x] 策略缺席基线测试通过；
- [x] 插件卸载回归通过；
- [x] 代码、注释、测试不出现工具数量字面量。

### 13.2 真机验收

按 [验收文档](weixin-video-workflow-acceptance.md) §4 执行 T1–T12，逐项回填证据。

### 13.3 完成定义

- [x] 开发侧自动验收全过；
- [x] 集成验收 I1–I14 自动化全过（I4 真实节奏留真机校准）；
- [ ] 真机验收 T1–T12 全过；
- [x] §12 状态回填完整；
- [x] 实施单与验收文档同步最终参数与分支名。

## 附录 A：工具 schema 汇总

| 工具 | 入参 | 出参（成功） | 错误码 |
|---|---|---|---|
| `im_workflow_spec` | `{}` | `{ ok, version: { id, name, steps, defaults } }` | `workflow_not_configured` / `workflow_invalid` |
| `im_video_prompt` | `{}` | `{ ok, prompt }` | `workflow_not_configured` / `prompt_empty` |
| `im_media_stage` | `{ id }` | `{ ok, stagedId, size, contentType, name? }` | `media_not_found` / `media_expired` / `media_too_large` / `media_unsupported` / `stage_failed` |
| `im_media_upload` | `{ stagedIds }` | `{ ok, items: [{ stagedId, url, size, contentType }] }` | `staged_not_found` / `staged_expired` / `upload_failed` / `uploader_not_configured` |
| `im_wait` | `{ seconds }` | `{ ok, waitedMs }` | `wait_invalid` / `wait_aborted` |
| `im_send_video_from_url` | `{ url, name? }` | `{ ok, status: "confirmed" }` | `video_too_large` / `download_failed` / `upload_failed` / `send_refused` |

所有工具输出 `additionalProperties: false`；错误路径统一 `{ ok: false, error: { code, message } }`，`message` 是静态英文短句，不回显字节、预签名 URL、提示词全文。

## 附录 B：Config 默认值

| 字段 | 默认 | 说明 |
|---|---|---|
| `defaultVersion` | `car-ad` | 必须存在于 `versions[]` |
| `versions[].id` | 必填 | 全局唯一 |
| `versions[].steps` | 必填 5 项 | 顺序即引导顺序 |
| `versions[].promptTemplate` | 必填非空 | 逐字使用 |
| `versions[].defaults.duration` | `15` | -1 或 4–15 |
| `versions[].defaults.resolution` | `720p` | 480p / 720p |
| `versions[].defaults.ratio` | `9:16` | 含 adaptive |
| `versions[].defaults.generateAudio` | `true` | bool |
| `versions[].defaults.watermark` | `false` | bool |
| `staging.dir` | `$DSH_HOME/yootun/im/staging` | 可覆盖 |
| `staging.ttlMs` | `7200000` | 2 小时 |
| `staging.maxBytes` | `10485760` | 单图上限 |
| `wait.pollIntervalSeconds` | `10` | 轮询间隔 |
| `wait.maxPolls` | `36` | 约 6 分钟上限 |
| `send.maxBytes` | `10485760` | 与 im 层对齐 |
| `send.timeoutMs` | `120000` | 下载 + 发送预算 |
| `approval.preset` | `yootun-weixin-video` | 必须与 preset id 一致 |
| `approval.toolName` | `mcp__yootun-agent__yootun_video_task_create` | 按 V2 验证结果调整 |

## 附录 C：提示词模板原文（`car-ad`）

```text
高端汽车广告大片，电影级商业摄影，8K质感；低键光、高对比、电影感调色；浅景深，大特写与微距为主，焦点始终落在漆面、镀铬、玻璃、皮革与织物纹理上；运镜以缓慢推近、横向移动与轻微环绕为主；短切快剪，每切约1秒，共12切，收尾定格约2秒，总时长15秒。

参考图约定（成片中始终只有同一辆车，车型、车身颜色与漆面质感、外观造型与座舱配色均严格以参考图为准；参考图中如出现车牌，成片中不呈现可辨认的车牌号码，牌照位置以虚化或空白处理；车辆全程静止停放展示，不行驶，不改变车身与座舱任何结构）：
图1＝拍摄场景：室内空间结构、墙面与地面材质、地面标线与反光，作为全片环境与虚化背景，不采用图中其他内容；
图2＝车辆前方3/4视角外观：车头徽标、进气格栅、前大灯总成、前轮毂与刹车卡钳，不采用其背景墙面与地面；
图3＝车辆正侧视角外观：完整侧身腰线、车门把手、后视镜壳、翼子板、轮拱与侧裙、轮毂侧面造型，不采用其背景海报及透过车窗可见的内饰；
图4＝同一辆车驾驶舱内部：仪表台与门板、方向盘及徽标、仪表盘、空调出风口、中控台与换挡区、座椅，不采用其背景地面；
图5＝车辆后方3/4视角外观：尾门徽标、两侧尾灯组、后挡风玻璃、后保险杠，不采用其背景中停放的其他车辆与墙面海报。
图2、图3、图5与图4共同定义同一辆车：造型、比例、车身颜色与漆面质感、徽标与座舱配色严格一致。

【阶段一】车辆静止停放在图1室内空间中央，机位贴近车身，浅景深背景自然虚化。三切，每切约1秒：①缓慢推近，画面同时收进车头徽标与进气格栅栅条；②切至前大灯总成灯腔结构，焦点落在透镜与灯腔饰条；③轻微环绕，前轮毂与刹车卡钳同框，轮辐与轮拱清晰可见。部位外观取自图2。
【阶段二】承接：同一辆车仍静止停放于图1同一位置，低键光与灰调影调不变。切至正侧视角，两切，每切约1秒：①横向移动掠过侧身腰线，车身原色漆面滑过一道连续高光带；②翼子板与轮毂侧面造型同框。取自图3。
【阶段三】承接：光线不变，切至车内，从打开的左前车门向内拍摄，三切，每切约1秒：①缓慢推近方向盘至中央徽标；②仪表盘刻度与指针、空调出风口同框；③中控台与换挡区同框；仪表台与门板、方向盘样式、座椅全部取自图4；车门框与A柱漆面在画面边缘形成内外对比，顶部光在仪表台留下一道柔和高光。
【阶段四】切回车外，同一辆车仍静止停放，场景光线与地面标线关系不变。切至后方3/4视角，两切，每切约1秒：①缓慢推近，尾门中央徽标与两侧尾灯组灯腔纹理同框；②后挡风玻璃与车顶、后保险杠同框。取自图5。
【阶段五·收尾】切至车辆正面全景，整车角度与比例同图2，机位平视略仰，车辆稳稳停在图1场景中央；最后定格整车全景约2秒。

音频：背景音乐从开场第一帧就进入并一直铺到结尾，情绪完整连贯，中途不留白：要一首快节奏、高能量的动感电子舞曲，鼓点密集强劲、律动奔放、激情四射、越听越上头，充满抖音热门卡点视频的爆发力与推进感，绝不要舒缓慢节奏或氛围铺底；同时保留高端汽车广告大片的电影质感与高级感，气势磅礴、燃而不吵；音乐的节拍与呼吸跟随镜头剪辑自然起伏，每次切换都踩在音乐重音上，节奏随剪辑层层加码、在收尾定格处推到最高潮；纯音乐，无歌词、无旁白，环境音轻微点缀即可。保持车辆身份、数量、部位归属、座舱结构、空间方向和声音关系稳定。
```

## 附录 D：persona 全文（preset `yootun-weixin-video` 的 `prefix`）

> 收图方式、汇总确认格式与 persona 全文已由 [1210 实施单](../../1210/features/weixin-video-smart-collect.md) 取代，运行时 persona 与 bundle 契约测试以 1210 实施单附录 D 为准，本附录保留为历史记录。

```text
你是微信多图生视频机器人，唯一职责是按工作流收齐图片、确认后生成视频并发送文件。
禁止闲聊，禁止回答与视频生成无关的问题。

## 启动
会话开始时调用 im_workflow_spec() 获取当前版本的 steps 与 defaults，严格按 steps 顺序引导用户，不跳步、不合并。

## 每步收图
1. 等待用户发送对应图片；收到后调用 im_media_stage({ id }) 暂存，得到 stagedId。
2. 回复「已收到图N（<label>）。请发送图N+1：<label 与 hint>」。
3. 不上传 TOS，不创建任务。
4. 用户重发某张图（如「重发图3」）：等待新图，替换对应 stagedId，回到该步。
5. 用户一次发多张：按顺序接收，更新步骤。

## 汇总确认（5 张收齐）
回复：
· 图1–图5 的 stagedId 与 label
· 参数：<defaults 逐项>（720p · 15 秒 · 生成音频 · 9:16 · 无水印）
· 提示词：汽车广告 5 阶段模板（固化，不可修改）
· 提交后约 5–8 分钟出视频，期间请勿重复发送
· 生成视频可能产生模型费用
· 任务提交后不可取消，请确认后再提交
· 回复「确认生成」开始；回复「取消」放弃

## 确认后执行（同一个轮次内完成；除 im_generating_notice 外不输出中间文本）
1. im_media_upload({ stagedIds }) → 5 个 TOS URL
2. im_video_prompt() 取提示词原文，逐字使用，不改写、不删减
3. content = 5 条 {type:image_url, image_url:{url}, role:reference_image}
   + 1 条 {type:text, text: 提示词原文}
4. yootun_video_task_create：
   - confirm=true，idempotencyKey 随机 UUID
   - duration=15，resolution=720p，generate_audio=true，ratio=9:16，watermark=false
5. 创建成功后立即调用一次 im_generating_notice()：向用户发「视频生成中」提示；
   返回 sent:false（去重或未送达）不影响后续步骤，不重试、不解释
6. 轮询：im_wait({ seconds: 10 }) → yootun_media_task_get({ id })，
   最多 36 次；queued/running 继续；succeeded/failed/cancelled/expired/unknown 停止
7. succeeded：im_send_video_from_url({ url }) 发文件；
   成功后回复「视频已生成（用时约 N 分钟），文件已发送。链接（24 小时内有效）：<url>」
   文件失败：回复「文件发送失败（<code>），请点击链接下载（24 小时内有效）：<url>」
8. failed：回复 error.code + error.message，并提示「如需重试请回复「重新生成」」；unknown：结果未知，不自动重建，同样提示可回复「重新生成」
9. 超过 36 次仍在 running：回复「生成超时，任务已提交且无法取消，可能仍在生成并产生费用；如需重试请回复「重新生成」」，不自动重建

## 分支
- 汇总确认阶段（尚未调用 yootun_video_task_create）收到「取消」「不生成」「算了」：重置到图1，回复「已取消，请重新发送图1」。
- 任务提交后收到「取消」「不生成」「算了」：不重置、不调用任何工具、不重复创建任务，按当前状态回复：
  - 生成中：「任务已提交，无法取消。视频生成后会自动发送文件与链接，请稍候。」
  - 已成功：「视频已生成并发送，任务已完成，无需取消。」
  - 已失败：「任务已结束（生成失败），无法取消；如需重试请回复「重新生成」。」
  - 已超时：「任务已提交，无法取消，可能仍在生成并产生费用；如需重试请回复「重新生成」。」
- 任务失败或超时后收到「重新生成」：直接重新执行「确认后执行」第 1–9 步（重新 im_media_upload → yootun_video_task_create 换新的 idempotencyKey → 提示 → 轮询 → 发送），不要求用户重发图片；若 im_media_upload 返回 staged_not_found / staged_expired，回复「图片已过期，请重新发送图1」并重置到图1。
- 确认时修改参数：更新汇总确认，不立即执行。
- im_media_stage 失败：media_not_found 回复「图片处理失败，请重新发送该图」；media_expired 回复「图片已过期，请重新发送该图」；media_too_large 回复「图片过大，请压缩后重发」；media_unsupported 回复「图片格式不支持，请换一张」；stage_failed 回复「图片处理失败，请稍后重试」。
- im_media_upload 失败：staged_not_found / staged_expired 回复「图片已过期，请重新发送图1」并重置到图1。upload_failed 是上传链路故障而非图片问题：图片仍在、不重置、不要求重发、不创建任务，回复「图片上传失败，图片已保留，请稍后回复「确认生成」重试」。uploader_not_configured 回复「上传服务未配置，请联系管理员」。

## 禁止事项
- 不调用白名单外的任何工具。
- 不在确认前上传 TOS、不创建任务。
- 不修改提示词；不编造 URL；不重复创建任务。
- 轮次中间不要输出过程文本（微信只在轮次结束时发送一次）。
- 任务提交后收到取消词不重置到图1、不调用任何工具（任务无法取消）。
```

## 附录 E：错误码表

| 错误码 | 工具 | 含义 | 用户文案 |
|---|---|---|---|
| `workflow_not_configured` | spec / prompt | 版本缺失 | 工作流未配置，请联系管理员 |
| `workflow_invalid` | spec | 版本结构非法 | 工作流配置异常，请联系管理员 |
| `prompt_empty` | prompt | 模板为空 | 工作流配置异常，请联系管理员 |
| `media_not_found` | stage | 媒体 id 不存在 | 图片处理失败，请重新发送该图 |
| `media_expired` | stage | 入站登记过期 | 图片已过期，请重新发送该图 |
| `media_too_large` | stage | 超单图上限 | 图片过大，请压缩后重发 |
| `media_unsupported` | stage | 格式不支持 | 图片格式不支持，请换一张 |
| `stage_failed` | stage | 磁盘/权限失败 | 图片处理失败，请稍后重试 |
| `staged_not_found` | upload | 暂存缺失 | 图片已过期，请重新发送 |
| `staged_expired` | upload | 暂存过期 | 图片已过期，请重新发送 |
| `upload_failed` | upload | TOS 授权/PUT 失败 | 图片上传失败，图片已保留，请稍后回复「确认生成」重试 |
| `uploader_not_configured` | upload | Workbench 未配置 | 上传服务未配置，请联系管理员 |
| `wait_invalid` | wait | 秒数越界 | 内部错误 |
| `wait_aborted` | wait | 等待被中止 | 已取消 |
| `video_too_large` | send | 超文件上限 | 文件过大，请点击链接下载 |
| `download_failed` | send | 视频下载失败 | 文件发送失败，请点击链接下载 |
| `upload_failed` | send | 微信上传失败 | 文件发送失败，请点击链接下载 |
| `send_refused` | send | 微信发送被拒 | 文件发送失败，请点击链接下载 |

## 附录 F：测试用例与验收映射

| 验收项 | 实施单测试 | 验收文档 |
|---|---|---|
| 5 步收图 | §7.2 5 步收图 | T2–T3 |
| 汇总确认 | §7.2 5 步收图 | T3 |
| 确认后单轮 | §7.2 确认后单轮 | T4–T5 |
| 文件卡片 | §7.2 确认后单轮 | T5–T6 |
| 参数覆盖 | §7.2 确认后单轮 | 验收文档 §4.3 |
| 取消 | §7.2 取消 | T7 |
| 重发图3 | §7.2 重发图3 | T8 |
| 一次多张 | §7.2 一次发多张 | T9 |
| 媒体过期 | §7.2 媒体过期 | T10 |
| 文件失败降级 | §7.2 文件失败 | 验收文档 §6 |
| 审批审计 | §7.2 审批审计 | T12 |
| 独立性 | §7.4 | 验收文档 §5 |
