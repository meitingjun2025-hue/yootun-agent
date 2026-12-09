# im-微信视频插件-运行时导入修正 实施单

状态：已合入 `main` 并推送（2026-12-09） ｜ 创建：2026-12-09 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

做：

- 把 `dsh-im-weixin-video` 的 `tos-shared.ts` 对 `@yootun/dsh-media-upload/src/authorize.ts` 的导入改为包根导入；`dsh-media-upload` 包根追加 `AuthorizeMeta` 类型再导出。
- 把本插件真实运行时消费的 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/cordis-plugin-im-core` 从 `devDependencies` 移入 `dependencies`，让产物按包外置而不是内联源码。
- 把插件 Config schema 从入口模块再导出，使 loader 在产物入口能发现并解析缺省字段。
- 给 `dsh-im-weixin-video` 的 build 接入 `verify-plugin-runtime-bundle`，拒绝产物保留运行时 `.ts` 导入。

不做：

- 不改变授权校验、上传、视频工作流、审批或用户可见输出。
- 不内联 `@yootun/dsh-media-upload`；不改 tools.dofe.ai、docker-helm 和官方目录。
- 除追加 `AuthorizeMeta` 类型再导出外，不改 `dsh-media-upload` 逻辑。

W1–W4 的测试在源码面运行，Node 解析工作区 `.ts` 时只做类型擦除；当时 build 未接 runtime bundle verifier，因此源码面/产物面混用未被暴露。本次纯 Node 导入构建产物，并让同一门禁进入 build 防回归。

## 2. 契约增量

无新增工具、路由或持久化契约。包根只新增既有 `AuthorizeMeta` 类型的可导入投影；入口补齐 loader 必需的既有 Config schema 导出，工具入出参、错误码和持久化结构零变更。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 不改 | 否 | 无工具、路由、队列或部署契约增量 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无新 URL、upstream 或运行时配置 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/tos-shared.ts` | 改 | 是 | 授权实现改从 `@yootun/dsh-media-upload` 包根导入 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/src/index.ts` | 改 | 是 | 入口再导出 Config schema，保证产物加载时应用缺省配置 |
| yootun-agent | `yootun/plugins/dsh-im-weixin-video/package.json` | 改 | 是 | build 接入 verifier；真实运行时依赖移入 dependencies |
| yootun-agent | `pnpm-lock.yaml` | 改 | 是 | 同步本包 dependency 分类 |
| yootun-agent | `yootun/plugins/dsh-media-upload/src/index.ts` | 改 | 是 | 追加 `AuthorizeMeta` 类型再导出 |
| yootun-agent | 官方 `packages/**`、`vendor/**`、`apps/**`、`docs/**` | 不改 | 否 | 修正只涉及 yootun 插件及其 workspace lock |

## 4. 状态回填

需求方要求文档与代码节点都留在特性分支；不记录裸 commit hash。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-09 | `fix/im-weixin-video-runtime-import` | 实施单与 1208 验收记录修正 |
| tools 合入 `yootun` | — | — | 无增量 |
| docker-helm 部署测试环境 | — | — | 无增量 |
| yootun-agent 开发 | 2026-12-09 | `fix/im-weixin-video-runtime-import` | 包根导入、类型再导出、runtime verifier 与真实启动验证 |
| yootun-agent 合入 `main` | 2026-12-09 | `main` | 快进合入并推送 `origin/main`；统筹者本人复验：隔离 DSH_HOME 真实 profile 启动无 `did not activate` / `failed to import`，两包 build 含 verifier、纯 Node 导入产物成功、本包 test 63/63、`dsh-media-upload` 45/45 + 12/12、bundle 31/31、`build:check` 2/2；本地开发分支已删除 |
| 发版 | 待回填 | — | 负责人安排 |

## 5. 验收

- [x] `pnpm --filter @yootun/dsh-media-upload build` 通过；
- [x] `pnpm --filter @yootun/dsh-im-weixin-video build` 通过，且包含 `verify-plugin-runtime-bundle`；
- [x] 纯 Node 动态导入 `lib/index.js` 成功，产物无运行时 `.ts` 导入；
- [x] 隔离 `DSH_HOME` 真实 profile 启动成功，无 `did not activate` / `failed to import`；
- [x] 本包 test、测试 typecheck、oxlint，`dsh-media-upload` test/build，`dsh-bundle-yootun` test，`pnpm run build:check` 通过。
