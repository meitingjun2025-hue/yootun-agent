# 创作台-企业正式组合下载信任域配置 实施单

状态：2026-12-19 用户复验通过 ｜ 创建：2026-12-18 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 上游依据：[creative-workbench-openai-channel.md](creative-workbench-openai-channel.md)（同日实施单，部署配置契约增量 `downloads.openaiHost` 已在其中定案）

## 1. 范围

背景：Windows 正式客户端创作台提示未开放且 GPT 缺失。根因是企业正式组合（`yootun/packages/dsh-bundle-yootun/cordis.patch.yml` 的 `yootun-creative-workbench` 行）只注册插件、未配置 `downloads`——`creationEnabled` 与 `openaiEnabled` 按部署安全默认全关。

做：

- 给正式组合的 `yootun-creative-workbench` 行补 `config.downloads`：`approvedHosts` 两个精确公开成品下载主机（443 端口条目）与 `openaiHost`，取值与隔离环境已真机验证的临时 overlay 完全一致。
- 组合层回归（无临时 overlay）：真实 patch 解析 + 真实 Loader 装配正式组合，真实授权后 bootstrap 允许生成（`creationEnabled=true`）、两 Ark 档案与 GPT 档案可见、GPT `maxReferences=2`/`maxCount=1`、批量保持关闭（正式组合不配置 `batchEnabled`）。
- 保留既有回归：未配置 `downloads` 默认全关（bootstrap 不暴露 GPT、创建在付费动作前拒绝）、`openaiHost` 未命中批准域 443 条目装配期报错（`creative-config.test.ts` / `creative-assembly.test.ts` 原样不动）。

不做：

- 不开启批量（正式组合不配置 `batchEnabled`；Tools 两通道批量均关闭）。
- 不改参考上限、权限、付费、下载安全校验（重定向跳数、路径与签名校验沿用插件既有实现）；不改插件默认值与 `resolveCreativeConfig` 代码。
- 不改 docker-helm 部署、不改 Tools、不新增路由/工具/错误码。
- 不启用真实付费调用；不打印主机/桶名、密钥或完整配置到会话输出。

## 2. 契约增量

无新增工具、路由与错误码。本单消费 [creative-workbench-openai-channel.md](creative-workbench-openai-channel.md) §2 已定案的插件私有部署配置键：

- `downloads.approvedHosts`（两个精确主机 × 443）——产物下载信任域。
- `downloads.openaiHost`（等于其中之一）——openai 通道开关；派生 `downloads.openaiEnabled`、`downloads.downloadsEnabled`，后者即 `creationEnabled`（装配既有接线）。

tools 契约文档对齐：无新增面（`docs/1116/yootun-mcp.md` §4.8 既有）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 不改 | 否 | 两通道契约已交付，本单零调用面变化 |
| docker-helm.dofe.ai | — | 不改 | 否 | 下载信任域由插件部署配置驱动，无新路由/队列/env |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | `yootun-creative-workbench` 行补 `config.downloads`（仅此一段） | 是 | 本单 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/tests/creative-workbench-bundle.test.ts` | 组合层回归：正式组合 bootstrap 投影 | 是 | 本单 |
| yootun-agent | `yootun/docs/1218/features/` | 本实施单 | 是 | 分区流程 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-18 | 工作区 | 契约增量先于代码 |
| 开发自测 | 2026-12-18 | 工作区 | 组合层回归通过（正式组合无临时 overlay：授权后 bootstrap `creationEnabled=true`、两 Ark + GPT 可见、GPT 2 参考 1 输出、批量保持 1）；保留回归复跑通过（`creative-config` + `creative-assembly` 23 用例，含 openaiHost 矩阵与未配置默认关闭）；bundle 包 `node --test` 60 + vitest 4 通过、`build` 通过；`self-test.mjs` 49/49（品牌注入与 patch 层序完好）；根 `pnpm run lint` 退出 0；`git diff --check` 通过。|
| 独立验收 | 2026-12-18 | main | `pnpm pack` 产物在空白桌面配置中加载，未使用用户覆盖，配置与已核准的两个下载来源一致。授权模拟下两款 Seedream 和 GPT 均可用；空配置禁用生成，仅配置批准列表时隐藏 GPT。回环服务仅在 bootstrap 用例启动，图库使用临时目录。全量测试类型检查 340 个文件零错误；企业组合 60 + 4、分区自检 49 项通过。未构建 Windows 安装程序，未调用付费服务。 |
| 部署后真机复验 | 2026-12-19 | `main` | 用户确认两通道生图正常，本单涉及的已反馈问题已修复。见[部署后验收](../creative-workbench-acceptance.md)。 |

## 5. 验收

- [x] 组合层回归：正式组合（真实 patch，无临时 overlay）授权后 bootstrap `creationEnabled=true`、两 Ark + GPT 可见、GPT 2 参考 1 输出、批量关闭。
- [x] 保留回归复跑：`creative-config.test.ts`（openaiHost 矩阵）、`creative-assembly.test.ts`（未配置默认关闭、未批准域拒绝）通过。
- [x] `pnpm --filter @yootun/dsh-bundle-yootun test`、`build`；`node yootun/scripts/typecheck-tests.mjs`（全量）；`node --test yootun/scripts/self-test.mjs`；根 `pnpm run lint`；`git diff --check`。
