# im-机器人工作目录布局与解绑确认 实施单

状态：已确认（2026-12-07），实施中 ｜ 创建：2026-12-07 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 后续单：[im-bot-binding-aggregation.md](im-bot-binding-aggregation.md)（在 `dsh-im-bots` 的绑定与解绑成功处追加上报，基于本单合入后的 `main`）

## 0. 背景与现状

### 0.1 现状（2026-12-07 对源码的核对）

| 项 | 现状 | 位置 |
|---|---|---|
| 工作目录缺省 | 三个平台全部机器人共享 `$DSH_HOME/yootun/im/workspace`；配置了 `defaultCwd` 则共享该目录 | `yootun/plugins/dsh-im-bots/src/registry.ts`（`defaultComposition`、`defaultWorkspaceDir`） |
| 微信独立目录 | 仅微信扫码落盘时写入 `composition.cwd = <根>/weixin_<sha256(botId) 前 16 位 hex>` 并创建目录 | `yootun/plugins/dsh-im-weixin-setup/src/index.ts`（落盘回调） |
| 飞书与企微 | 不写 `cwd` 覆写，托管会话落在共享目录 | `yootun/plugins/dsh-im-feishu-setup/src/index.ts`、设置页手动绑定 |
| 目录创建时机 | 共享根在插件加载期创建（0700）；派生目录只在微信扫码时创建一次 | `yootun/plugins/dsh-im-bots/src/index.ts`（`apply`） |
| 解绑 | 解绑凭据 → 注册表移除 → 清告警落盘 → 卸载适配器；不触碰托管会话记录、session 日志与工作目录 | `yootun/plugins/dsh-im-bots/src/index.ts`（`remove`） |
| 解绑交互 | 设置页机器人卡「解绑」按钮点击即发请求，无二次确认 | `yootun/plugins/dsh-client-ui-im/src/client/section.tsx` |
| 重绑同一机器人 | 规则 id 与会话键均由主键派生，下一条消息命中既有会话记录并恢复原会话 | 官方 `packages/experimental/im/src/hosting.ts`（`openNow`） |
| 设置页工作区行 | 显示 `composition.cwd ?? workspaceDir`；保存值等于共享默认目录即清除 `cwd` 键 | `yootun/plugins/dsh-client-ui-im/src/client/section.tsx` |

### 0.2 问题

1. 三个平台的工作目录规则不对称：微信每个机器人一个目录，飞书与企微全部共用一个目录，不同机器人的模型产出文件互相可见。
2. 微信目录名是主键摘要，无法从目录名辨认机器人。
3. 解绑没有确认步骤，误触即解绑。

### 0.3 目标

- 三个平台统一为 `<根>/<平台>/<机器人目录名>/`，目录名来自机器人的应用 id，目录由注册表统一创建。
- 解绑增加二次确认。解绑流程本身不变：不删除目录，不触碰托管会话与对话历史。

## 1. 范围

### 1.1 已定决策（2026-12-07 与需求方确认）

| # | 决策 |
|---|---|
| 1 | 平台目录名沿用代码平台 id：`lark`、`wecom`、`weixin`，不加映射表 |
| 2 | 目录名取机器人的应用 id（飞书 appId，企微与微信 botId），做文件名安全化 |
| 3 | 解绑增加二次确认；不重置托管会话、不删除目录与对话历史 |
| 4 | 不做目录热切换：既有会话沿用创建时的目录，发 `/new` 后进入该机器人的独立目录 |
| 5 | 微信扫码接入插件去掉写死旧目录的两行，目录统一由注册表创建 |
| 6 | 本单不涉及 MCP 工具与绑定上报（后续单承担） |

### 1.2 做与不做

做：

- 工作目录派生规则与文件名安全化；目录创建的三个时机；`defaultCwd` 配置语义调整为工作区根。
- 存量迁移：删除微信旧目录覆写并把目录移到新位置。
- 解绑二次确认对话框。
- 状态路由机器人行带出该机器人的默认目录；设置页工作区行显示生效目录。

不做：

- 重置或删除托管会话记录、session 日志。
- 删除工作目录。
- 注册表新增字段或变更 `REGISTRY_VERSION`。
- 目录热切换；搬迁共享目录里的旧文件。
- 适配器与其它 IM 插件的改动；官方目录改动（`inline-changes.md` 无新增）。

### 1.3 用户可见变化与回退

| 变化 | 谁会感受到 | 回退方式 |
|---|---|---|
| 飞书与企微机器人发 `/new` 后进入独立目录，共享目录里的旧文件不再对新会话可见 | 用过飞书或企微机器人的用户 | 按本单回退代码；共享目录文件未移动，原样可用 |
| 微信机器人的工作目录从 `<根>/weixin_<摘要>` 变为 `<根>/weixin/<机器人目录名>`，旧目录整体移到新位置 | 用过微信机器人的用户 | 按本单回退代码后目录需手动移回旧路径（迁移不自动逆行） |
| 解绑需要二次确认 | 解绑机器人的用户 | 纯界面，按本单回退 |

## 2. 契约增量

### 2.1 MCP 工具

无。tools.dofe.ai 与 docker-helm.dofe.ai 零改动。

### 2.2 工作目录派生规则

```text
根 = defaultCwd ?? $DSH_HOME/yootun/im/workspace
机器人默认目录 = <根>/<record.platform>/<safeDirName(principalOf(record))>
生效目录 = record.composition?.cwd ?? 机器人默认目录
```

- `principalOf(record)` 沿用注册表现有口径（`appId` 优先于 `botId`，缺主键回落记录 id）。
- `<record.platform>` 是目录表的键（运行时值），派生代码不写平台字面量。
- `safeDirName(principal)` 是纯函数，规则见 3.3.1。
- 派生函数不做文件系统 I/O；目录创建由 3.3.2 的三个时机负责。

### 2.3 本机数据契约

不变。`bots.json` 的结构与 `schemaVersion` 保持原样，不新增记录字段。唯一的数据变化是迁移会删除微信旧记录上的 `cwd` 覆写（3.3.4）。

### 2.4 同源状态路由增量

`GET /api/desktop/yootun/im/status` 的机器人行新增可选字段 `defaultCwd?: string`，取值为该机器人的派生默认目录（2.2）。顶层 `workspaceDir` 保留，语义为工作区根目录。新字段对旧客户端是未知字段，无害；客户端解析按可选处理。

### 2.5 拒绝与失败

| 场景 | 处理 |
|---|---|
| 同一平台下另一条记录的应用 id 经安全化后与本次同名 | upsert 预检拒绝，400 `invalid_request`，提示为其中一台机器人设置自定义工作目录 |
| 派生目录创建失败；存量迁移的目录移动失败 | 记 error 日志并继续，不改变绑定结果、不阻断插件加载 |

## 3. 影响面

### 3.1 三仓影响表

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 不改 | 否 | 无新增或变更工具 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无新路由、队列或环境变量 |
| yootun-agent | `yootun/plugins/dsh-im-bots/src/registry.ts` | 目录派生、文件名安全化、迁移判定 | 是 | 2.2、3.3 |
| yootun-agent | `yootun/plugins/dsh-im-bots/src/index.ts` | 生效目录接入、目录创建三时机、启动序列迁移、预检冲突、状态路由字段 | 是 | 2.4、2.5、3.3 |
| yootun-agent | `yootun/plugins/dsh-im-bots/src/catalog.ts` | 微信条目增加旧目录名成员 | 是 | 3.3.4 |
| yootun-agent | `yootun/packages/dsh-im-kit/src/status.ts` | 机器人行增加 `defaultCwd?` | 是 | 2.4 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-setup/src/index.ts` | 去掉目录拼接与 `mkdir`，不再写 `cwd` | 是 | 1.1 决策 5 |
| yootun-agent | `yootun/plugins/dsh-client-ui-im/src/client/*` | 解绑确认对话框、工作区行 | 是 | 3.3.5 |
| yootun-agent | 相关 README 双语、设计规格条款 | 文档同步 | 是 | 3.2 |
| yootun-agent | `yootun/docs/1207/00-overview.md` | 登记本单 | 是 | 分区约定 |

### 3.2 文件清单与集成点

| 文件 | 集成点 |
|---|---|
| `yootun/plugins/dsh-im-bots/src/registry.ts` | 新增 `safeDirName`、`botWorkspaceDir`、`effectiveCwd`；`compositionOf` 的 `cwd` 改为按记录派生；迁移判定函数 |
| `yootun/plugins/dsh-im-bots/src/catalog.ts` | `CatalogEntry` 增加可选成员 `legacyWorkspaceName?: (principal: string) => string`；只有微信条目给出旧目录名的最后一段 |
| `yootun/plugins/dsh-im-bots/src/index.ts` | 启动序列插入迁移；目录创建三时机；预检冲突；状态快照增加 `defaultCwd` |
| `yootun/packages/dsh-im-kit/src/status.ts` | `ImBotStatus` 增加 `defaultCwd?: string` |
| `yootun/plugins/dsh-im-weixin-setup/src/index.ts` | 落盘回调去掉 `createHash`、`mkdir`、`join` 的目录拼接与 `composition.cwd` |
| `yootun/plugins/dsh-client-ui-im/src/client/section.tsx` | 解绑确认对话框；工作区行比较对象改为 `defaultCwd` |
| `yootun/plugins/dsh-client-ui-im/src/client/routes.ts` | 状态响应类型增加 `defaultCwd` |
| `yootun/plugins/dsh-client-ui-im/src/client/locales.ts` | 对话框 zh 与 en 词条成对 |
| README：`dsh-im-kit`、`dsh-im-bots`、`dsh-im-weixin-setup`、`dsh-client-ui-im`（各含双语与 i18n 记录） | 现行行为描述同步 |
| `yootun/docs/1205/features/im-weixin-design.md` 7.5.2 | 步骤 2 与 3（目录拼接与 `mkdir`）标注由本单取代并写明日期 |
| `yootun/docs/1130/features/im-feishu-wecom-design.md` 7.3 | 默认工作目录条款标注由本单调整并写明日期 |

### 3.3 实现细则

#### 3.3.1 文件名安全化 `safeDirName`

按顺序执行，结果是确定性纯函数：

1. 输入为 `principalOf(record)`（upsert 已保证非空字符串）。
2. 把 `/`、`\`、`:`、`*`、`?`、`"`、`<`、`>`、`|` 与控制字符（U+0000 至 U+001F、U+007F）替换为 `_`。
3. 反复去首尾空白与结尾的 `.`，直到不再变化（Windows 目录名不能以点或空格结尾；只执行一次会让 `name .` 留下结尾空格）。
4. 按码点截断到 64 个（按码点截断不切断代理对）。
5. Windows 保留名：取第一个 `.` 之前的部分，大小写不敏感地等于 `CON`、`PRN`、`AUX`、`NUL`、`COM1` 至 `COM9`、`LPT1` 至 `LPT9` 时，在前面加 `_`。
6. 结果为空（应用 id 全是被替换字符）时，取 `'bot-'` 加应用 id SHA-256 前 12 位 hex。

同平台下两个不同应用 id 安全化后同名由 upsert 预检拒绝（2.5），不静默改名。

#### 3.3.2 目录创建的三个时机

| 时机 | 范围 | 失败处理 |
|---|---|---|
| 插件加载期（迁移之后、挂载启动之前） | 全部使用派生目录的记录（无 `composition.cwd`） | 单条失败记 error 并继续；不阻断插件加载 |
| 每次 upsert 提交成功之后 | 该记录使用派生目录时 | 记 error；绑定已提交，不回滚 |
| 每次挂载之前（启用分支，解析凭据之后、挂载适配器之前） | 该记录使用派生目录时 | 记 error；挂载照常进行 |

- 创建方式统一为递归创建、模式 0700；重复创建是幂等操作。
- 显式覆写的目录不由本插件创建（设置页选择的目录已存在；`defaultCwd` 部署自负根目录，均为现状）。
- 根目录仍在加载期创建（现状）。

#### 3.3.3 `defaultCwd` 配置语义

`defaultCwd` 由"全部机器人共享的默认工作目录"调整为"工作区根目录"，机器人默认目录在其下派生；未配置时根为 `$DSH_HOME/yootun/im/workspace`。配置了 `defaultCwd` 的部署自负根目录的创建（现状不变）。产品 bundle patch 未配置该字段，产品行为不受影响；schema 描述与 README 同步。

#### 3.3.4 存量迁移

迁移在启动序列中执行：读告警落盘之后、逐个挂载之前，整段等待完成后才启动挂载。

| 步骤 | 规则 |
|---|---|
| 判定 | 记录所在平台的目录条目带 `legacyWorkspaceName`，且 `composition.cwd` 恰等于 `<根>/<legacyWorkspaceName(应用 id)>` |
| 写回 | 判定与写回在 `mutateRegistry` 的回调内完成（队列内读改写，与并发的 upsert、delete 串行）；删除该记录的 `cwd` 键 |
| 刷新内存 | 写回成功后用提交后的记录替换对应运行项的记录（挂载尚未启动，不动挂载状态） |
| 目录移动 | 源目录不存在则跳过；目标目录已存在则不移动并记 warn；否则同卷移动，抛错时记 error 并保留旧目录 |

- 顺序是先写回、后移动。任何一步失败都不会留下"记录指向不存在目录"的状态：写回失败时记录不变、目录不动，下次启动重试；移动失败时记录已指向新目录，旧文件留在旧目录。
- 迁移代码平台中立：平台、旧目录前缀与摘要算法都是目录条目的数据，迁移逻辑不出现平台字面量。
- 用户手动修改过 `cwd` 的记录不命中判定，原样保留；飞书与企微记录无覆写，自动切到派生目录，共享目录里的文件不搬迁。
- 幂等：`cwd` 键已删除的记录不再命中；重启重复执行安全。

#### 3.3.5 解绑二次确认

- 触发：机器人卡「解绑」按钮打开对话框，不再直接发请求。
- 内容：标题「解绑机器人」；机器人显示名与平台；正文——解绑后该机器人停止响应，绑定记录与凭据将被删除；工作目录中的文件会保留，后接该机器人的生效目录。
- 路径文本允许在任意位置换行，完整可读、可选中复制，不截断。
- 按钮「取消」与「解绑」；破坏性按钮使用官方的危险操作样式。
- 焦点与键盘：打开时焦点落在「取消」；Escape 关闭；关闭后焦点回到触发按钮所在的卡片，行已移除时落到机器人列表容器。
- 状态：确认后按钮进入进行中文案并禁用，对话框不可关闭；成功时对话框关闭并沿用现有的乐观移除与刷新；失败时对话框保持打开，就地显示错误，行保留。
- 确认后调用的仍是现有的删除路由，`remove` 的写序与失败语义不变。

解绑之后按现状保留的内容：工作目录、托管会话记录与 session 日志。重新绑定同一机器人时，原聊天会续上解绑前的对话；需要从新会话开始时在聊天里发 `/new`。

### 3.4 健壮性要求（实现必须满足）

| # | 要求 |
|---|---|
| 1 | 派生与安全化是纯函数；文件系统 I/O 只出现在目录创建三时机与迁移 |
| 2 | 目录创建失败、迁移失败都不阻断插件加载与挂载；单条记录的失败不影响其余记录 |
| 3 | 迁移幂等、先写回后移动；判定与写回在写队列内完成，与并发写入串行 |
| 4 | 目录名冲突在预检显式拒绝，不静默改名 |
| 5 | 不删除任何用户文件、会话记录或日志 |
| 6 | 失败日志带 bot id、平台、路径与错误名及消息；不含凭据、Authorization 或 token |
| 7 | 空 `catch` 遵守仓库规则：`try` 只含一条语句、绑定以 `_` 命名、注释说明为何丢弃安全；只接受部分失败时按 `code` 或 `name` 判断并重抛其余 |

### 3.5 编码红线

- 不改官方目录；对账命令见 5.1。
- 不新增 `as unknown`；不读 `ctx.root`；每个导出有 JSDoc；文件以单个换行结尾。
- 平台中立：`dsh-im-bots` 与 `dsh-client-ui-im` 的 `src/` 不出现平台字面量（`catalog.ts` 与 `client/locales.ts` 的既有豁免不变）；迁移所需的平台数据放在目录条目。
- 客户端文案全部走词典（`verify-client-ui-i18n`）；原子控件来自官方 primitive。
- 新增测试文件按被测功能命名，并接入包的 `test` 脚本；测试类型门禁 `node yootun/scripts/typecheck-tests.mjs` 通过，不使用 `any`、`@ts-ignore` 与两段式断言。

### 3.6 实施顺序与提交切分

代码分支 `feat/1207-im-bot-workspace-layout`，基于 `main`。每个单元开发与测试完成、验收通过后提交一次；只提交不推送，合入 `main` 等维护者通知。

| 单元 | 内容 | 测试 |
|---|---|---|
| A1 | `registry.ts`：安全化、派生、迁移判定；`catalog.ts` 旧目录名成员 | 派生与安全化用例表（附录 A） |
| A2 | `index.ts`：生效目录接入、目录创建三时机、启动序列迁移、预检冲突、状态路由字段 | 迁移各情形、创建三时机与失败隔离、预检冲突 |
| A3 | `dsh-im-weixin-setup` 去掉目录拼接；`dsh-im-kit` 状态类型加字段 | 落盘请求断言更新 |
| A4 | 设置页：确认对话框、工作区行、词典 | 对话框状态与键盘、工作区行、长路径 |
| A5 | README 双语、设计规格条款、门禁、浏览器实测 | 5.1 全量 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-07 | `main` | 已确认，随文档提交 `main` |
| tools 合入 | — | — | 不涉及 |
| docker-helm 部署测试环境 | — | — | 不涉及 |
| A1–A3（工作目录后端）开发侧验收 | 2026-12-07 | `feat/1207-im-bot-workspace-layout` | 通过：5.1 中与 A1–A3 相关的命令全部执行通过（kit、bots、weixin-setup 的 test 与 build，bundle 组合，全量测试类型门禁，self-test，lint，export-jsdoc，no-unknown-casts，cordis-root，diff-check；官方目录对账为空）。单包类型门禁的既有局限见 5.1 说明 |
| A4–A5（设置页与收口）开发侧验收 | 2026-12-08 | `feat/1207-im-bot-workspace-layout` | 通过：5.1 全量命令执行通过（四个改动包的 test、build 与 runtime bundle 校验，bundle 组合，全量测试类型门禁，self-test，lint，translation pairing，export-jsdoc，no-unknown-casts，cordis-root，client-packages，client-ui-i18n，repository-references，test:docs，doc-sync，diff-check；官方目录两种对账均为空）。验收退回两轮：机器人卡工作区行的长路径溢出（改为卡内换行）与 README 对迁移失败语义和预检拒绝的表述。浏览器实测见 5.3 |
| yootun-agent 合入 `main` | | | |
| 发版 | | | |

## 5. 验收

### 5.1 开发侧自动验收

测试矩阵：

| 范围 | 用例 |
|---|---|
| 安全化与派生 | 附录 A 全表；根未配置与已配置；缺主键回落记录 id；派生函数不做 I/O |
| 迁移 | 命中旧派生值：删键并移动；用户手改的目录不动；飞书与企微记录不动；源目录不存在只删键；目标已存在不移动并记 warn；移动抛错保留旧目录并记 error；重复执行幂等；并发 upsert 期间迁移不覆盖对方写入 |
| 目录创建 | 加载期、upsert 后、挂载前三个时机；显式覆写不创建；单条创建失败不阻断加载与挂载 |
| 预检冲突 | 同平台不同记录安全化同名被拒；自身换主键不被拒；不同平台同名不被拒 |
| 状态路由 | 每条机器人行携带 `defaultCwd`；平台不在目录表的记录同样携带；响应不含凭据 |
| 设置页 | 点击解绑先出对话框；取消不发请求；确认后请求体正确；成功关闭并移除行；失败保留行并就地报错；Escape 与焦点回归；路径换行完整；工作区行显示生效目录；恢复默认清除 `cwd` 键；明暗主题与窄容器渲染 |
| 接入插件落盘 | 微信落盘请求不含 `composition.cwd` 且不创建目录 |
| 组合 | `@yootun/dsh-bundle-yootun` 组合测试连跑通过 |

测试可靠性要求：临时目录用 `mkdtemp`；时间注入；Windows 上目录权限断言与依赖 POSIX 语义的用例显式平台跳过并写明原因；目录移动相关用例在 Windows 上对句柄异步释放做有界等待；每条用例等待明确的完成信号，不用固定睡眠。

命令（合入前全部执行并记录结果）：

```sh
pnpm --filter @yootun/dsh-im-kit test && pnpm --filter @yootun/dsh-im-kit build
pnpm --filter @yootun/dsh-im-bots test && pnpm --filter @yootun/dsh-im-bots build
pnpm --filter @yootun/dsh-im-weixin-setup test && pnpm --filter @yootun/dsh-im-weixin-setup build
pnpm --filter @yootun/dsh-client-ui-im test && pnpm --filter @yootun/dsh-client-ui-im build
pnpm --filter @yootun/dsh-bundle-yootun test
node yootun/scripts/typecheck-tests.mjs --package dsh-im-kit
node yootun/scripts/typecheck-tests.mjs --package dsh-im-bots --package dsh-im-adapter-wecom --package dsh-im-router
node yootun/scripts/typecheck-tests.mjs --package dsh-im-weixin-setup
node yootun/scripts/typecheck-tests.mjs --package dsh-client-ui-im
node yootun/scripts/self-test.mjs
pnpm run lint
pnpm run verify-translation-pairing
pnpm run verify-export-jsdoc
pnpm run verify-no-unknown-casts
pnpm run verify-cordis-root
pnpm run verify-client-packages
pnpm run verify-client-ui-i18n
pnpm run verify-repository-references
git diff --check
git diff main --stat -- packages vendor apps docs scripts .github native benchmarks website python ':(exclude).github/workflows/yootun-*.yml'
```

测试类型门禁对 `dsh-im-bots` 使用依赖补齐的命令：该包的 `tests/support/host.ts` 跨包导入 `dsh-im-adapter-wecom` 与 `dsh-im-router` 的测试支撑文件，单包清单不含它们，`--package dsh-im-bots` 单包命令在该包上报既有 TS6307（2026-12-07 核对：门禁脚本与 `host.ts` 本单均未改）。全量命令照常执行。

最后一条对账命令的输出必须为空（本单零官方改动）。每个产生 `lib/` 的改动包在包目录内运行 `node ../../scripts/verify-plugin-runtime-bundle.mjs`。

浏览器实测：以隔离实例（独立 `DSH_HOME` 临时目录）打开设置页「消息渠道」，检查解绑对话框与机器人卡在明暗主题、窄容器与长路径下的渲染并保存截图；本单改变用户可见的 GUI 行为，PR 按仓库规则附真实服务录制的 GIF。

### 5.2 真机验收（用户执行，每项写明前置、步骤与预期）

| # | 前置 | 步骤 | 预期 |
|---|---|---|---|
| T1 | 升级安装，保留旧数据；已有飞书或企微机器人 | 打开「消息渠道」，查看该机器人卡的工作区行 | 显示 `<根>/<平台>/<机器人目录名>`；目录已存在 |
| T2 | 已有微信机器人，旧目录 `<根>/weixin_<摘要>` 里有文件 | 升级后查看文件系统与工作区行 | 工作区行显示 `<根>/weixin/<机器人目录名>`；旧目录里的文件出现在新目录；旧目录不存在 |
| T3 | T1 或 T2 之后，该机器人有升级前的托管会话 | 在平台聊天里让模型输出当前工作目录 | 仍为升级前的目录 |
| T4 | T3 之后 | 在聊天里发 `/new`，再让模型输出当前工作目录 | 为该机器人的独立目录 |
| T5 | 任一机器人 | 点击「解绑」后点「取消」 | 机器人仍在列表，未发请求 |
| T6 | 任一机器人 | 点击「解绑」，核对对话框中的目录路径后确认 | 行消失；目录与其中文件仍在；平台侧不再响应 |
| T7 | 任一机器人 | 把工作区改为自定义目录，发 `/new` 后让模型输出当前工作目录；再恢复默认并重复 | 自定义目录生效；恢复默认后回到派生目录 |
| T8 | 新绑定一个微信机器人 | 查看文件系统与工作区行 | 目录为 `<根>/weixin/<机器人目录名>`，不再出现 `weixin_<摘要>` |
| T9 | 明暗主题与最窄窗口宽度 | 打开解绑对话框与长路径的机器人卡 | 路径完整可读，按钮与焦点可见可用 |

2026-12-08 真机验收记录（需求方在隔离实例上执行飞书与微信两个平台，企业微信不在本次范围）：

| # | 结果 | 证据 |
|---|---|---|
| T1 | 通过 | 飞书绑定后状态路由每行带 `defaultCwd`，为 `<根>/lark/<应用 id>`；目录已存在，权限 0700 |
| T5 | 通过 | 飞书机器人点「解绑」后点「取消」：机器人仍在列表，注册表与适配器状态不变，服务端没有新增解绑上报 |
| T6 | 通过 | 微信与飞书先后确认解绑：列表行消失，注册表与状态路由为空；两个平台的工作目录保留 |
| T7 | 通过 | 飞书工作区改为自定义路径后保存，注册表写入该目录，状态路由的生效目录随之变化，派生默认目录不变；清空后保存，覆写键清除、回到派生目录。显式目录不由插件创建：本次填入的 `lark1` 路径不存在，插件没有创建它 |
| T8 | 通过 | 微信扫码新绑定后目录为 `<根>/weixin/<botId>`，没有出现 `weixin_<摘要>` |
| T9 | 部分通过 | 需求方在深色主题、窄视口下完成解绑确认框的取消与确认；长应用 id 的路径换行由 5.3 的开发侧浏览器实测覆盖 |
| T2、T3、T4 | 未覆盖 | 隔离实例没有升级前的旧目录与托管会话，这三项需要带存量数据的升级环境 |

过程观察：隔离 web 实例以 `localhost` 访问时，写路由的同源检查返回 403，设置页把非 2xx 统一显示为「校验服务暂不可用」「操作失败」；改用服务端监听的 `127.0.0.1` 地址后正常。该文案收敛是设置页既有行为，不在本单范围。

### 5.3 本地联调记录

本单不依赖 tools.dofe.ai。合入前在此记录隔离实例的实测环境、命令与结果。

2026-12-08，分支 `feat/1207-im-bot-workspace-layout`，隔离实例实测（开发侧）：

- 环境：`DSH_HOME=/tmp/yootun-im-home-1207` 的独立实例，`pnpm run build:artifacts` 后以 `pnpm dsh web --patch apps/web/tests/pin-browse-picker.overlay.yml` 启动；临时 profile 在 `/tmp` 内补挂 IM bundle，因实施机没有企业激活 key 而禁用 `yootun-access`。这两处只在临时实例内，仓库零改动。
- 数据：注册表预置两条飞书记录——一条长应用 id（派生目录名 64 个码点），一条带自定义 `composition.cwd`。
- 命令：Playwright 驱动本机 Chrome（headless），视口 1280×900 与 390×844，明暗两种主题；打开设置页「消息渠道」，对机器人卡截图，点击「解绑」后对对话框截图，并读取路径元素的文本与包围盒。
- 结果：机器人卡工作区行显示完整派生目录，长路径在卡片内换行，文本以目录名末尾 `r7s8t9u0v1w2x3y4z5aa2bb3cc4d` 结束，`scrollWidth` 不超过 `clientWidth`；解绑对话框标题、显示名、平台与路径完整，打开时焦点在「取消」；窄视口下按钮等宽、路径换行。截图与布局核对结果保存在实施机 `/tmp/yootun-im-ui-1207/`，不入库。
- 未覆盖：真实平台的绑定与解绑、升级前存量会话的目录沿用、微信旧目录的真实移动。这些在 5.2 由需求方真机验收。

## 6. 风险

| # | 风险 | 处理 |
|---|---|---|
| R1 | 既有会话在 `/new` 前沿用旧目录 | 预期行为（决策 4）；发版说明写明"发 `/new` 进入机器人独立目录" |
| R2 | 飞书与企微的旧文件留在共享目录，新会话看不到 | 不搬迁；发版说明给出共享目录路径 |
| R3 | 微信旧目录移动失败（目录被占用、跨卷） | 保留旧目录并记 error；新会话进入新目录，旧文件由用户手动移动 |
| R4 | 两个不同应用 id 安全化后同名 | 新绑定由预检拒绝；存量记录在加载期检测到同平台同名时记 error 并提示为其中一台设置自定义目录 |
| R5 | 运行中派生目录被手动删除 | 官方工作目录校验对缺失目录报失败，路由回复原因；下次挂载前由注册表重建 |
| R6 | 换主键的更新（须带新 secret） | 新主键对应新目录与新会话键；旧目录保留 |
| R7 | 解绑后重新绑定同一机器人，原聊天续上旧对话 | 现状行为（决策 3）；需要新会话时在聊天里发 `/new` |
| R8 | `defaultCwd` 语义调整影响配置了该字段的部署 | 该部署的机器人从共享目录变为各自子目录；README 写明 |

## 附录 A：`safeDirName` 用例表

| 输入 | 期望 |
|---|---|
| `cli_a1b2c3d4e5f6g7h8` | `cli_a1b2c3d4e5f6g7h8` |
| `a:b/c\d*e?f"g<h>i\|j` | `a_b_c_d_e_f_g_h_i_j` |
| `name.` | `name` |
| `name .` | `name` |
| `  spaced  ` | `spaced` |
| 65 个 `a` | 64 个 `a` |
| `CON`、`con.txt`、`LPT1` | `_CON`、`_con.txt`、`_LPT1` |
| `a`、U+0000、`b`、U+007F、`c` 依次连接 | `a_b_c` |
| `///` | `bot-` 加该输入 SHA-256 前 12 位 |
| 以代理对结尾的 64 码点边界 | 截断不切断代理对 |

## 附录 B：解绑时序

```text
客户端                        dsh-im-bots                     适配器
  │ 点击「解绑」                   │                              │
  │ 打开确认对话框 ── 取消 → 关闭    │                              │
  │ 确认 → POST /bots/delete {id} ─▶│                              │
  │                                │ 解绑凭据                      │
  │                                │ 注册表移除                    │
  │                                │ 清告警落盘                    │
  │                                │ 卸载适配器 ──────────────────▶│ 停止接收消息
  │ ◀─ 200 { status: 'ok' } ───────│                              │
  │ 关闭对话框，移除该行并刷新        │                              │

保留：工作目录及其文件、托管会话记录、session 日志（现状不变）
```
