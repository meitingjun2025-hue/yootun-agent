# im-机器人侧栏分组 实施单

状态：开发完成、独立评审两轮通过、已合入 `main`（2026-12-13），真机核心场景通过（2026-12-14）｜ 创建：2026-12-13 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

做：

- 每个机器人的派生工作目录（`<工作区根>/<平台>/<主键安全化>`）登记为一个工作区，即客户端侧栏「工作区」下的一个分组；标题为「<平台分组名> · <机器人名>」，平台分组名取自目录表（飞书 / 微信 / 企业微信）。
- 登记分组后，把工作目录落在该目录下的存量会话挂入分组，包括被 `/new` 重置的旧代会话。
- 托管会话创建与恢复时，按会话工作目录找到分组并挂入。
- 新建的分组追加到工作区列表末尾；已登记的分组不改标题、不移动位置。
- 官方工作区注册表首次初始化时会按目录名登记机器人目录：这样的分组接管为本机器人的标题并移到末尾，用户改过名的分组保持原样。
- 分组登记在工作区注册表与会话持久化就绪后执行，排在分组共用的串行链上，不占机器人上线的路径；就绪前创建的托管会话在首次登记后补入组。

不做：

- 不改机器人的工作目录路径，不改准入、路由、审批策略与输出渲染。
- 不把同平台的多个机器人合并为一个分组：官方归组要求会话工作目录与分组目录逐一相等，合并需要机器人共用工作目录或改动官方 `packages/workspace`。
- 显式配置了 `composition.cwd` 的机器人不登记分组：该目录可能属于用户自己的工作区。
- 解绑、禁用不删除分组；机器人在设置页改名后分组名不跟随。
- 官方目录（`packages/`、`vendor/`、`apps/` 等）零改动。

## 2. 契约增量

无。不新增 Workbench 面或 Agent 面 MCP 工具；状态路由与绑定路由的响应字段不变。

tools 契约文档对齐：`docs/1116/yootun-mcp.md`（无增量，无需同步，2026-12-13）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/…` | 不改 | 否 | 无新增 MCP 工具 |
| tools.dofe.ai | `docs/1116/yootun-mcp.md` | 不改 | 否 | 契约无增量 |
| docker-helm.dofe.ai | `runtime/mcp-gateway/route-registry.yml` / `nginx/` / `docker-compose.yml` | 不改 | 否 | 无新路由、队列或环境变量 |
| yootun-agent | `yootun/plugins/dsh-im-bots/src/catalog.ts` | 目录条目增加平台分组名 `groupLabel` | 是 | 平台字面量只允许出现在目录表 |
| yootun-agent | `yootun/plugins/dsh-im-bots/src/workspace-group.ts`（新） | 分组登记、存量会话收编、托管会话入组 | 是 | 逻辑独立成模块，依赖以参数注入便于单测 |
| yootun-agent | `yootun/plugins/dsh-im-bots/src/index.ts` | 启动与 upsert 流程接入分组登记；监听 `agent/created` 入组 | 是 | 挂载流程的唯一所有者 |
| yootun-agent | `yootun/plugins/dsh-im-bots/package.json` | 增加 `@deepseek-ai/dsh-workspace`（运行时）与 `@deepseek-ai/dsh-session-persistence`（类型）依赖 | 是 | 调用官方工作区注册表与读取会话快照类型 |
| yootun-agent | `yootun/plugins/dsh-im-bots/tests/workspace-group.test.ts`（新）、`tests/support/host.ts` | 分组行为单测与挂官方真实注册表的集成测试 | 是 | 行为变更需要对应测试 |
| yootun-agent | `yootun/plugins/dsh-im-bots/README.md`、`README.zh.md`、`README.i18n.yaml` | 补充分组行为说明并重录双语配对 | 是 | 代码变更同步文档 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-13 | `feat/im-bot-sidebar-groups` | 单仓特性，实施单与代码同分支；范围补充分组面的建立时机与目录名分组的接管 |
| tools 合入 `yootun` | — | — | 无增量 |
| docker-helm 部署测试环境 | — | — | 无增量 |
| yootun-agent 合入 `main` | 2026-12-13 | `main` | 合并后在 `main` 上通过包测试、构建、测试类型门禁、打包闭包校验与全仓 lint，已推送 |
| 发版 | 待回填 | | |

## 5. 验收

### 5.1 开发侧自动验收

- [x] `pnpm --filter @yootun/dsh-im-bots test`（110 条，含分组 17 条）、`pnpm --filter @yootun/dsh-im-bots build`
- [x] `node yootun/scripts/typecheck-tests.mjs`（全量 265 个文件 0 错误）
- [x] `node yootun/scripts/verify-plugin-runtime-bundle.mjs`、`node yootun/scripts/self-test.mjs`（27 项）
- [x] `pnpm run lint`
- [x] `pnpm run verify-translation-pairing`（README 双语配对）、`pnpm run test:docs`（22 项）
- [x] 独立评审两轮：第一轮无 P0，两项 P1（工作区注册表晚于插件就绪时登记被跳过；官方注册表首次初始化按目录名建组）已修复并有对应用例；第二轮结论可合入

评审遗留（可后续处理）：分组串行链上的任务没有超时，官方工作区服务挂起时只影响分组可见性，不影响收发与路由；登记时读取一次全量会话快照并逐会话入组，会话量很大时登记变慢；旧版迁移前的旧会话工作目录已不存在，官方入组校验无法通过，这类会话留在「未分组」；仅大小写不同的两个机器人主键在 Windows 上本就共享派生目录，第二个机器人不另建分组。

### 5.2 真机验收（Windows 安装包，用户执行）

- [x] 已绑定的飞书机器人出现分组「飞书 · <机器人名>」，此前产生的会话全部归入该分组，「未分组」下不再残留 IM 会话
- [ ] 已绑定的两个微信机器人各出现一个分组，互不混放
- [ ] 在飞书、微信各发一条新消息，新会话直接出现在对应分组，无需重启
- [ ] 分组位于工作区列表末尾；在工作区里重命名分组后重启应用，名称保持
- [ ] 解绑一个机器人后分组与其历史会话保留；在设置页改机器人名后分组名不变
- [ ] IM 收发、微信视频生成、设置页机器人状态与升级前一致

真机确认记录（2026-12-14，Windows 安装包，维护者）：会话自动分组，飞书对话归入分组，功能正常。上面第一条据此勾选；其余条目未逐项确认。
