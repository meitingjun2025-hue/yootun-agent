# im-业务插件平台中立红线回归 实施单

状态：本地专项验收通过，待远端打包 ｜ 创建：2026-12-18 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

做：

- 修复在 GitHub Actions 失败版本上本地复现的问题：`dsh-im-adapter-wecom/tests/platform-neutral.test.ts:63` 平台中立扫描命中 4 个业务插件源文件——`dsh-im-router/src/index.ts` 与 `dsh-im-output-text/src/index.ts` 的 `sanitizeErrorPresets` 缺省值 `['yootun-weixin-video']`、`dsh-im-bots/src/index.ts` 与 `reset-welcome.ts` 中 `/new` 欢迎路径的平台字面量（代码 1 处 + 注释 3 处）。
- 平台身份约定按既有口径下沉到 IM 门面库 `@yootun/dsh-im-kit`（同 `wecomKeyScheme` / `WORKING_REACTIONS` 先例）：新增净化缺省预设常量与 `/new` 欢迎平台目录，router、output-text、im-bots 三个业务插件只按查表/常量消费，源码零平台字面量。
- 不拆字符串绕检查、不新增豁免文件；平台中立用例本身与其三处精确豁免清单不变。

不做：

- 不改任何运行时行为：净化缺省清单内容不变（微信视频预设仍默认净化）、非清单预设仍回「前缀 + 原始错误」；`/new` 欢迎仍仅限微信私聊绑定人，其他平台与其他命令走官方路径不变。
- 不改适配器（wecom / weixin）与其测试；不改微信视频默认错误净化。

## 2. 契约增量

无（MCP 工具零改动）。`@yootun/dsh-im-kit` 新增两个导出，属门面库内部口径扩展，消费方仅限本仓 yootun 业务插件。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 不改 | 否 | MCP 契约零变化 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无新路由/env |
| yootun-agent | `yootun/packages/dsh-im-kit/src/` | 新增净化缺省常量与欢迎平台目录导出 | 是 | 平台身份约定住门面库（reactions.ts 先例） |
| yootun-agent | `yootun/plugins/dsh-im-router/src/index.ts` | 缺省值改引门面常量 | 是 | 消除平台字面量 |
| yootun-agent | `yootun/plugins/dsh-im-output-text/src/index.ts` | 缺省值改引门面常量 | 是 | 同上，且与 router 对称 |
| yootun-agent | `yootun/plugins/dsh-im-bots/src/index.ts`、`src/reset-welcome.ts` | 平台门改查门面目录、注释改中性表述 | 是 | 消除平台字面量 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-18 | `main` | 建单 |
| yootun-agent 合入 `main` | 2026-12-18 | `main` | 门禁修复随主线 |
| 发版 | 待回填 | | |

## 5. 验收

- [x] `pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test` 全绿（含平台中立用例）；
- [x] router、output-text、im-bots 三包 `pnpm --filter <pkg> test` 与 `build` 通过（行为不变）；
- [x] 全仓 grep 确认 7 个中立插件 `src/**` 无 `wecom|lark|feishu|weixin` 字面量（豁免清单外）；
- [x] `node yootun/scripts/typecheck-tests.mjs` 按包通过。

独立验收（2026-12-18）：Node 24.22.3，默认并发 3 的行为测试中本包通过。平台中立扫描的两个用例通过，保留既有豁免范围。
