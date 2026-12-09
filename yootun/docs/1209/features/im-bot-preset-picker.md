# IM 设置页-智能体预设选择 实施单

状态：已合入 `main` 并推送（2026-12-09）；设计评审待安排 ｜ 创建：2026-12-09 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

做：

- IM 设置页机器人「常用配置」在「工作区」「模型」之后新增「智能体预设」行；行按钮 → listbox → 保存 / 取消的交互与「模型」行保持一致。
- 选择列表由 `ctx.remote.agentPresets.list()` 读取，过滤 `broken` 后按 Host roster 返回顺序渲染；「跟随默认」为首项。可选 preset registry 缺席按空 roster 呈现；其他读失败显示不可用。内置 preset 显示名在渲染时经共享 display fold 与本地词典解析；用户自建元数据不翻译。
- 选择具体 preset 时把 `composition.agentPreset` 写入完整覆写集；选择「跟随默认」时清除该键；其余既有覆写由既有 `mergedComposition` 保留。
- 已覆写行显示所选 preset 的名称；列表缺席时回落显示原始 id；无覆写行显示「跟随默认」。
- `yootun.im` locale 新增行标签、加载中与列表不可用三条文案；review 后补充四个内置 preset 显示名键。中文为 key-set 源，英文跟随。

不做：

- 服务端 `dsh-im-bots` 零改动：`BotCompositionOverridesView` 与 upsert 校验已接受 `agentPreset`，客户端只需提交既有键。
- 不显示 IM 默认 preset 名称：status 视图只投影覆写值，没有服务端默认 preset 字段；第一版统一显示「跟随默认」。
- 不改工作区、模型行及其他设置分区；不新增 CSS，复用配置区既有行、listbox 与文案样式。

## 2. 契约增量

无。`composition.agentPreset` 是既有 upsert 契约；`agentPresets.list()` 也是既有 Host Remote。

## 3. 影响面

从 [速查表](../../cross-repo-sync.md#三速查表改-x-要动哪几个仓) 复制相关行；"不改"也要写并给依据。

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 不改 | 否 | 纯客户端 UI；无新远端工具、路由、队列或写操作 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无新 URL、upstream、路由或部署配置 |
| yootun-agent | `yootun/plugins/dsh-client-ui-im/src/client/section.tsx` | 改 | 是 | 新增 preset 行、加载状态、选择草稿与保存分支 |
| yootun-agent | `yootun/plugins/dsh-client-ui-im/src/client/index.ts` | 改 | 是 | 装配 `agentPresets` 注入面并映射 `{ id, name }` |
| yootun-agent | `yootun/plugins/dsh-client-ui-im/src/client/locales.ts` | 改 | 是 | 中文 key-set 与英文跟随新增三条固定文案 |
| yootun-agent | `yootun/plugins/dsh-client-ui-im/package.json` | 改 | 是 | 直接消费共享 preset display fold 所需 workspace 依赖 |
| yootun-agent | `yootun/plugins/dsh-client-ui-im/tsconfig.json` | 改 | 是 | 新增 preset registry 的 client project reference |
| yootun-agent | `yootun/plugins/dsh-client-ui-im/README.md`、`README.zh.md`、`README.i18n.yaml` | 改 | 是 | 行为契约、远端读取与双语描述同步 |
| yootun-agent | `yootun/plugins/dsh-client-ui-im/tests/client/bot-config.test.tsx` | 改 | 是 | 覆盖显示、选择、保存合并、不可用与失败态 |
| yootun-agent | `yootun/docs/1208/features/weixin-video-workflow.md` | 改 | 是 | 修正「设置页只能覆写、无选择控件」的侦察事实并登记补充单 |
| yootun-agent | `yootun/docs/1208/features/weixin-video-workflow-acceptance.md` | 改 | 是 | T1 前置依赖改由 1209 提供入口 |
| yootun-agent | `yootun/docs/1209/**` | 改 | 是 | 本实施单与当日索引 |
| yootun-agent | 官方 `packages/**`、`vendor/**`、`apps/**`、`docs/**` | 不改 | 否 | 客户端消费既有 `@deepseek-ai/dsh-api-remotes/client` 聚合类型；无平台能力增量 |
| yootun-agent | `yootun/plugins/dsh-im-bots/src/**` | 不改 | 否 | `routes.ts` 已校验并保存 `agentPreset`，`registry.ts` 已在 status 覆写视图中返回 |
| yootun-agent | `yootun/plugins/dsh-im-router/**` | 不改 | 否 | 既有 preset 消费链路不变 |

## 4. 状态回填

需求方要求本单文档与代码节点都留在特性分支；不记录裸 commit hash。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-09 | `feat/im-bot-preset-picker` | 实施单、索引与 1208 事实修正 |
| tools 合入 `yootun` | — | — | 无增量 |
| docker-helm 部署测试环境 | — | — | 无增量 |
| yootun-agent 开发 | 2026-12-09 | `feat/im-bot-preset-picker` | UI、词典与组件测试 |
| yootun-agent 合入 `main` | 2026-12-09 | `main` | 快进合入并推送 `origin/main`；合入后在 `main` 复跑：test 69/69、`build:check` 2/2、`verify-client-ui-i18n` 通过；本地开发分支已删除；设计评审待安排 |
| 发版 | 待回填 | — | 负责人安排 |

## 5. 验收

### 5.1 自动验收

- [x] `pnpm --filter @yootun/dsh-client-ui-im test` 通过；
- [x] `pnpm --filter @yootun/dsh-client-ui-im build` 通过；
- [x] `node yootun/scripts/typecheck-tests.mjs --package dsh-client-ui-im` 通过；
- [x] `pnpm run verify-client-ui-i18n` 通过；
- [x] `pnpm exec oxlint yootun/plugins/dsh-client-ui-im` 通过；
- [x] `pnpm run build:check` 通过。

### 5.2 实页与评审验收

- [x] 实际设置页检查：预设行无覆写 / 有覆写默认态、展开列表、保存后状态；
- [x] 明暗主题检查；约 420px 窄宽度与长 preset 名称不溢出、不裁切；
- [x] 键盘可达性：行按钮可 Tab 聚焦、Enter 展开、选项展示 `aria-selected`；
- [ ] UI 可感知变更的设计评审：需求方已确认方案，设计评审待安排；
- [x] 本节自动验收与实页检查通过后回填第 4 节合入状态（设计评审另行安排）。
