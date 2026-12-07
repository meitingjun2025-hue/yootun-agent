# IM 消息渠道设置页——列表不刷新修复 + 按平台重构 + 常用配置 实施单

状态：已发版（`0.2.3-alpha.3.4`），真机验收通过 ｜ 创建：2026-12-01 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)
实施记录：阶段 0–2 与响应式修复、README 双语、独立 review（只读审查，结论「通过可交付」，三项注释/风格级保留已修复并复验）均于 2026-12-01 本地完成；浏览器实测在隔离实例（`DSH_HOME=/tmp/dsh-im-ui-verify`，端口 4862）完成并已释放。
视觉与交互规格：`/home/ubuntu/im-ui-mock-v2.html`（工单下发原型，CSS 变量与 `packages/client/ui-theme` 浅色别名一一对应）；设计规格 `yootun/docs/1130/**` 本轮不动（验收人回写）。

## 1. 需求

1. **真机 bug（阶段 0，先修）**：Windows 真机先打开过「消息渠道」设置页并关闭后，解绑成功、新账号扫码成功，机器人列表仍显示旧机器人。根因（实施前已用测试复现确认）：状态/扫码轮询器在 client 插件 `inject` thunk 里创建（注册期共享一次），section 卸载时 `dispose()` 掉了这对共享实例——再次挂载拿到已 dispose 的轮询器（定时已停、可见性已退订），永不再拉取；且解绑成功、手动绑定成功、扫码 `succeeded` 均无主动刷新。
2. **按平台重构（阶段 1，仅现有功能重排）**：设置页改为平台 tab（飞书 / 企业微信）+ 按平台的接入动作 + 机器人设置卡（logo 头像、脱敏 principal、状态灯、原因行、补权限/解绑动作行）+ 平台空态卡；当前平台之外的机器人不显示。
3. **常用配置（阶段 2）**：机器人卡内「常用配置」块，支持工作区（cwd 覆写）与模型（provider/model 覆写或跟随 DSH 默认）两项；不预设行（standard 够用）。模型未覆写时组合的 `provider/model` 跟随 `agentDefaultModel` 服务的当前选择（服务缺席回落部署 Config）。

不做：

- 不做 Agent 预设行（用户明确 standard 够用）。
- 不改 `dsh-im-feishu-setup` 的 setup 状态机与路由语义。
- 不改官方目录（`packages/ apps/ scripts/ docs/` 等）；不升 `REGISTRY_VERSION`；不改既有字段语义，新字段一律可选。
- 不做企微扫码（现有能力表 wecom 无 create，界面已按能力表收敛）。

## 2. 方案

- **轮询器生命周期**（阶段 0）：`ImSection` 改为经 props 工厂（`createStatus` / `createSetup`）在组件实例内创建轮询器（`useState` 惰性初始化），卸载即 `dispose()`；`inject` thunk 只传 `t` / 平台词条函数 / 动作回调。每次打开设置页立即拉取（轮询器创建即可见拉取）。
- **轮询收敛**：interval tick 与 `refresh()` 到来时若上一次 pull 仍在途则跳过本次（慢请求不再被反复 abort 永不收敛）；可见性变化仍 abort 在途重拉（隐藏丢弃迟到结果的语义不变）。
- **主动刷新**：解绑成功 → `status.refresh()` + 乐观移除该行（快照落地后自动收敛）；手动绑定成功、扫码 attempt `succeeded` → `status.refresh()`。`fetchImStatus` / `fetchImSetup` 带 `cache: 'no-store'`。
- **状态响应增量**（服务端 `dsh-im-bots` / wire 类型 `dsh-im-kit`）：
  - `revision?: number`：进程内单调计数，每次注册表提交（upsert / remove）+1，状态响应携带；客户端不做逻辑，仅测试断言新鲜度。不落盘。
  - 机器人行 `composition?: { agentPreset?; provider?; model?; cwd? }`：记录的覆写原样回传（空覆写省略）。
  - 顶层 `workspaceDir?: string`：服务端生效的默认工作目录（`defaultCwd ?? $DSH_HOME/yootun/im/workspace`），客户端工作区行的默认显示值（客户端无从得知 `$DSH_HOME`，见偏差 2）。
- **跟随 DSH 默认**：`compositionOf(record, defaults, defaultModel?)` 增第三可选参（`{ provider, model }`）；记录无 `model` 覆写且给定该参时 `model` 取参值、`provider` 在自身无覆写时同样取参值；有 `model` 覆写时维持现状（`provider` 缺省用部署 Config）。`ruleOf` 传 `ctx.get('agentDefaultModel')?.currentSelection()`（可选读取，服务缺席为 `undefined` → 全部回落 Config）。`@deepseek-ai/dsh-agent-default-model` 以 devDependency（类型）引入。
- **设置页结构**（阶段 1）：标题 + 简介 → 平台 tab 行（自绘 tablist + 在线计数）→ 按平台接入动作（lark：扫码 primary + 手动 outline；wecom：手动 outline）→ 手动接入内联展开（嵌套组，字段按状态路由 `platforms` 投影，verify 先行不变）→ 扫码面板内联替换动作条（attempt 活动期；`succeeded` 收起并刷新）→ 「已接入的机器人」列表（设置卡；按 `bot.platform` 过滤当前 tab；`repairSupported` 才显示补权限）→ 平台空态卡。
- **平台 logo**：`src/client/platform-art.tsx`（SVG glyph 取原型 `<symbol>` 定义），组件按平台 id 查表，目录外平台回落无 logo。该文件加入 `dsh-im-adapter-wecom` 平台中立扫描豁免（平台显示资产，同 locales 豁免口径）。
- **常用配置 UI**（阶段 2）：卡内「工作区」「模型」两行；点击行内联展开编辑区（嵌套组）。工作区 = `Input` + 「选择目录」（`ctx.uiWorkspace.pickDirectory()`，服务缺席隐藏按钮）+ 取消/保存；模型 = 展开列表，首项「跟随 DSH 默认」，其余为 `ctx.remote.session.modelCatalog()` 目录（按 provider 分组，选中写 `provider` + `model` 两覆写，选跟随则两键均不写）。保存 = upsert `{ id, platform, principal, label, enabled, composition: <完整覆写集> }`（更新不需 secret；label/enabled 原样回传），成功 `status.refresh()`，失败就地显示错误。
- **生效时机**：组合在会话创建时固定，改配置只对新会话生效（README 写明）。

### 与工单的既知偏差

1. **平台 tab 自绘**：官方 `SegmentedControl` 的 `SegmentedControlOption['label']` 契约为 `string`，不接受段内 ReactNode/logo，官方目录禁止改动；按工单「视觉与交互规格 = 原型」执行，原型的 tablist 亦为自绘实现。分区按原型的 DOM/CSS 自绘 `PlatformTabs`，无障碍语义逐条对齐官方 `SegmentedControl`（`role=tablist/tab`、`aria-selected`、`aria-controls`、方向键/Home/End 漫游、roving tabindex、focus-visible）。
2. **状态响应顶层 `workspaceDir`**：工单要求工作区行显示生效 cwd（默认 `…\yootun\im\workspace`），但客户端无从得知 `$DSH_HOME`，覆写缺席时无数据可显示；服务端在状态响应顶层回传生效默认目录，客户端显示 `composition.cwd ?? workspaceDir`。

## 3. 验证

- `pnpm --filter @yootun/dsh-client-ui-im test`（node 段 + vitest 段）：卸载→数据变化→再挂载重新拉取；解绑乐观移除 + refresh；扫码 succeeded → refresh；GET 带 `cache: 'no-store'`；tab 过滤；动作按平台；卡状态/原因/脱敏；补权限仅 repairable；常用配置保存体（label/enabled、composition 全量、选跟随清空 provider/model）；空态；浅层渲染不依赖平台字面量。
- `pnpm --filter @yootun/dsh-im-bots test`：状态行含 composition；更新 composition 不需 secret；`{}` 清空；跟随默认解析（真实/替身 `agentDefaultModel`，服务缺席回落）；revision 单调；旧注册表（schemaVersion 1、无 composition）兼容用例。
- `pnpm --filter @yootun/dsh-im-kit test`、`pnpm --filter @yootun/dsh-im-adapter-wecom test`（97 例 + 新豁免）、`pnpm --filter @yootun/dsh-bundle-yootun test`（14 例连跑 3 次）。
- 门禁：`pnpm run lint` / `constraints` / `typecheck` / `build`；`verify-cordis-config`、`verify-translation-pairing`（先 `--write`）、`verify-export-jsdoc`、`verify-no-unknown-casts`（基线 1207）、`verify-cordis-root`（40）、`verify-client-packages`、`verify-repository-references`、`verify-client-ui-i18n`、`verify-package-readme-{limitations,model-experience,summaries}`；`node yootun/scripts/typecheck-tests.mjs`；`git diff --check`；临时目录清点为空；`git diff dsh-v0.2.3-alpha.3 --stat`（官方目录）仍恰为登记 #1–#15 的 47 文件。
- 浏览器实测：`DSH_HOME=/tmp/dsh-im-ui-verify`、端口 4862，注册表夹具造离线（enabled:false）与空态，实测解绑行消失；浅/深色、窄宽 ~320px、hover/focus-visible/disabled/展开；截图存 `/tmp/dsh-im-ui-verify/*.png`；测完关闭实例。

## 4. 兼容

- 旧注册表（schemaVersion 1，飞书扫码绑定记录，无 `composition`）：加载、挂载、出现在飞书 tab、补权限/解绑可用、模型行显示「跟随 DSH 默认」、工作区显示默认目录——兼容测试用当前格式夹具（一条 lark 记录 + secretRef）启动断言全项。
- 新字段（`revision` / `composition` / `workspaceDir`）对旧客户端为未知字段，无害；客户端解析全部按可选处理。
- 不迁移、不复制、不删除既有注册表 generation；`REGISTRY_VERSION` 保持 1。

## 5. 遗留

- 企微扫码接入（能力表无 create）仍按现规格不提供。
- 模型行的默认模型名依赖客户端 `modelCatalog()` 可读；读不到时只显示「跟随 DSH 默认」（工单允许）。
- 组合变更只对新会话生效；既有托管会话继续用创建时的组合（README 记载，不做热更新）。

## 6. 验收记录（2026-12-01）

- **复跑完成定义**：`dsh-im-kit` 22 / `dsh-im-bots` 37 / `dsh-client-ui-im` 1 + vitest 38 全过；`dsh-bundle-yootun` 14 例连跑 3 次全过；`dsh-im-adapter-wecom` 97 例（含 `platform-art.tsx` 豁免）；`lint` / `constraints` / `typecheck`（5 passed）通过；`verify-cordis-config`、`verify-translation-pairing`（1507 对）、`verify-export-jsdoc`、`verify-no-unknown-casts`（1207 不变）、`verify-cordis-root`（40 不变）、`verify-client-packages`、`verify-repository-references`、`verify-client-ui-i18n`（1509 文件）、三道 package-readme 门禁全部 exit 0；`typecheck-tests` 通过；`git diff --check` 干净；临时目录清点为空；官方目录相对上游同步点仍恰为登记 #1–#15 的 47 文件（本轮零官方改动）。隔离实例与 4862 端口已释放。
- **审读发现并已修（验收人修正提交）**：① 「选择目录」按钮在真实页面从不出现——`uiWorkspace` 在插件 apply 期读一次，服务晚于插件就绪时永远为 `undefined`；改为按调用 / 渲染时刻延迟读取（`canPickDirectory`）。② 英文 locale 下工作区编辑行标签「Workspace」与输入框重叠（表单标签列固定 56px）；改 `max-content`。③ 样式令牌收敛：tab 计数徽标与平台 logo 圆角改 `--dsw-radius-sm`，logo 白底改 `--dsw-static-neutral-bluish-00`。修正后在隔离实例真实页面核验：按钮出现、标签与输入框间距 20px 无重叠（截图 `/tmp/dsh-im-ui-verify/` 目录外另存一份验收截图于本机浏览器产物目录）。
- **既知偏差裁定**：平台 tab 自绘（官方 `SegmentedControl` 不接受段内 logo）接受；状态响应顶层 `workspaceDir` 接受。
- **待真机复测项**（用户 Windows）：解绑后行立即消失；新账号扫码成功后列表显示新机器人；「选择目录」弹出系统目录对话框；深色主题下设置卡与 logo 底色。
- **真机复测**（2026-12-07）：用户 Windows 真机验证通过（版本 `0.2.3-alpha.3.4`），上述四项均通过。
- **遗留**：模型行的默认模型名依赖客户端 `modelCatalog()` 可读，读不到只显示「跟随 DSH 默认」；组合变更只对新会话生效；企微扫码不在本轮范围。
