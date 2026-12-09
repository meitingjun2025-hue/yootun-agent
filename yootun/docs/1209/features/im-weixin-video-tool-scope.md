# im-微信视频宿主工具 scope 修正单

状态：已合入 `main` 并推送（2026-12-09） ｜ 创建：2026-12-09 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

做：

- `@yootun/dsh-im-weixin-video` 的 Config 改为 `role: 'policy' | 'tools'` 判别联合。根级行只装配策略服务与自动批准；`versions` / `staging` / `wait` / `send` 只保留在 tools 角色。
- 六个 `im_*` 宿主工具改由专用 preset `yootun-weixin-video` 的 `plugins` 以 `role: 'tools'` 挂载，只在进入该 preset 的 agent scope 可见；飞书、企微、Web standard 等会话不可见。
- e2e 改走真实 `ctx.agents.open(...)` + `presets.mount(...)` + `tools.restrict(...)` 路径，并增加非专用 preset 不可见反向断言。

不做：

- 不改策略白名单内容、工具名、入出参、`dsh-im-bots`、`dsh-im-router`、`dsh-media-upload` 与官方目录。

## 2. 契约增量

无工具契约增量。Config 新增插件加载判别字段 `role`：

| Config 角色 | 必填字段 | 挂载层 | 职责 |
|---|---|---|---|
| `policy` | `role`、`approval` | 根 | 提供 `yootunImPresetPolicy`、注册 `approval/request` 自动批准 |
| `tools` | `role`、`versions`、`defaultVersion`、`staging`、`wait`、`send` | preset | 解析暂存、注册六个 `im_*` 工具、维护清理生命周期 |

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/docs/1209/features/im-weixin-video-tool-scope.md` | 新建 | 是 | 记录方案 A 与验收 |
| yootun-agent | `yootun/docs/1209/00-overview.md` | 登记本单 | 是 | 索引完整 |
| yootun-agent | `yootun/docs/1208/features/weixin-video-workflow.md`、`...acceptance.md` | 同步双角色与 R8 | 是 | 旧实施单不得保留已失效的全局注册口径 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/config.ts`、`index.ts`、`tools.ts` | Config 联合、分支装配、宿主构造 | 是 | tools 注册落到 preset scope |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | 根 policy 行 + preset tools 行 | 是 | 专用可见性生效 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/tests/*`、`yootun/packages/dsh-bundle-yootun/tests/weixin-video-bundle.test.ts` | 判别、角色、真实可见性测试 | 是 | 反向实证 |
| tools.dofe.ai / docker-helm.dofe.ai | — | 不改 | 否 | 工具契约、路由与部署不变 |
| yootun-agent | `yootun/plugins/dsh-im-bots`、`dsh-im-router`、`dsh-media-upload`、官方目录 | 不改 | 否 | 策略消费、路由和上传面不需要感知插件内部角色 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本单） | 2026-12-09 | `fix/im-weixin-video-tool-scope` | 文档与代码同分支验证 |
| yootun-agent 开发 | 2026-12-09 | `fix/im-weixin-video-tool-scope` | 本地验收后由统筹者复核 |
| tools 合入 `yootun` | — | — | 无增量 |
| docker-helm 部署测试环境 | — | — | 无增量 |
| yootun-agent 合入 `main` | 2026-12-09 | `main` | 快进合入并推送 `origin/main`；统筹者本人复验：本包 test 70/70、build 含 verifier、typecheck 0 错误、oxlint 无告警、bundle test 32/32、`build:artifacts` 8/8、`build:check` 2/2；隔离 DSH_HOME 真实 profile 启动无激活失败，设置页预设列表仍可见「微信多图生视频机器人」、`agentPresets.list` 不含 broken；本地开发分支已删除 |
| 后续增量：`robotId` 包装工具 | 2026-12-09 | `feat/im-bot-video-quota` | `im_video_task_create` 进入包装工具白名单并在执行时自动附加当前微信 bot 的 `robotId`；MCP 创建工具仍只在专用 preset 内部自动批准，不直接暴露给模型。实施与验收见 [im-bot-video-quota.md](im-bot-video-quota.md) |
| 发版 | 待回填 | — | 负责人安排 |

## 5. 验收

- [x] build：`pnpm --filter @yootun/dsh-im-weixin-video build`，含 `verify-plugin-runtime-bundle`；
- [x] test：`pnpm --filter @yootun/dsh-im-weixin-video test`（70/70）；
- [x] typecheck：`node yootun/scripts/typecheck-tests.mjs --package dsh-im-weixin-video`；
- [x] oxlint：`pnpm exec oxlint yootun/plugins/dsh-im-weixin-video`；
- [x] bundle test：`pnpm --filter @yootun/dsh-bundle-yootun test`（32/32）；
- [x] bundle build：`pnpm --filter @yootun/dsh-bundle-yootun build`；
- [x] build：`pnpm run build:artifacts`（8/8）后 `pnpm run build:check`（2/2）；
- [x] 真实 profile 启动无 `did not activate` / `failed to import`；
- [x] `agentPresets.list()` 中 `yootun-weixin-video` 不 broken，且设置列表可见（截图：`.ui-review/im-weixin-video-tool-scope/preset-list.png`）。
