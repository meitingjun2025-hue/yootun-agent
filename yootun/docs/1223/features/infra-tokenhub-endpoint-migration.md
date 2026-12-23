# infra-TokenHub 端点迁移实施单

状态：开发中 ｜ 创建：2026-12-23 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

总控裁定（2026-12-23）：C1–C3 三项，C4（旧 Key 迁移 / 自动重置 / 兼容提示）已取消；激活交互、UI、员工维护、角色与审批流程不变，管理员手动发新 Key。

做：

- **C1**：Key 激活的底层验证与目录改为 TokenHub 原生 `GET https://api.yootun.cn/v1/models`（Bearer Key，标准 `data[].id`，不附旧协议筛选 `?protocol=` 与旧租户头 `X-Company-Code`）；激活交互（表单、门禁、写入流）不变。旧租户上下文校验（`ixicai.cn/api/internal/auth/context`）随租户身份一并取消。
- **C2**：普通对话基址迁 `https://api.yootun.cn/v1`，协议保持 `openai-responses`（Responses、流式、工具、图片能力不变，`defaultInput: [text, image]` 不变）。
- **C3**：Agent 面 MCP 入口换 `https://mcp.yootun.cn/mcp/tools/yootun/v1/agent`，Workbench 面换 `…/v1/workbench`（同一前缀），请求头只带 `Authorization: Bearer <MODELS_API_KEY>`；`YOOTUN_AGENT_MCP_URL` / `YOOTUN_WORKBENCH_MCP_URL` 受控本地覆盖保留。
- 清理随租户身份取消而失去消费方的代码：`TENANT` / `TENANT_ID` 生成常量、`brand.json` 的 `tenant` / `tenantId` 字段、`tenant_mismatch` / `tenant_unavailable` 失败原因及其文案。

不做：

- C4：旧 Key 迁移、自动重置、兼容提示，均不做。
- 激活交互与 UI 改版、员工维护、角色、审批流程改动。
- 服务端（TokenHub、mcp.yootun.cn 部署、nginx、DNS、证书）改动——客户端只对接。
- 业务工作台（抖音 / 小红书 / 视频号 / HR / 创作台 / IM）的远端域名不动——它们不经本次迁移的三个入口。

## 2. 契约增量

无新增工具；MCP 工具面、审批分组与 `serverName` 不变。变化是连接契约：

| 面 | 变化 | 旧值 | 新值 |
|---|---|---|---|
| 激活验证 | 验证端点 | `GET https://ixicai.cn/api/internal/auth/context` + `GET …/api/v1/models?protocol=anthropic`（附 `X-Company-Code`） | `GET https://api.yootun.cn/v1/models`（仅 Bearer） |
| 激活目录 | 目录协议 | 网关 Messages 协议行（`protocol=anthropic` 筛选） | 标准 OpenAI 兼容 `data[].id` |
| 普通对话 | provider `yootun` baseURL | `https://ixicai.cn/api/v1` | `https://api.yootun.cn/v1` |
| Agent MCP | endpoint | `https://ixicai.cn/mcp/tools/yootun/v1/agent` | `https://mcp.yootun.cn/mcp/tools/yootun/v1/agent` |
| Workbench MCP | endpoint | `https://ixicai.cn/mcp/tools/yootun/v1/workbench` | `https://mcp.yootun.cn/mcp/tools/yootun/v1/workbench` |
| 两个 MCP 面 | 请求头 | `Authorization` + `X-Company-Code` | 仅 `Authorization: Bearer` |

tools 契约文档对齐：`docs/1116/yootun-mcp.md` 无工具面变化（不涉及）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/packages/dsh-client-ui-access/src/route.ts` | 验证与目录改单端点、删租户校验与租户头 | 是 | C1 |
| yootun-agent | `yootun/packages/dsh-client-ui-access/src/client/{logic,locales}.ts` | 删两个租户失败原因的映射与文案 | 是 | C1 清理 |
| yootun-agent | `yootun/packages/dsh-client-ui-access/scripts/generate-access-constants.mjs` + 生成物 | 删 `TENANT` / `TENANT_ID` | 是 | C1/C3 清理 |
| yootun-agent | `yootun/brand/brand.json` | 删 `tenant` / `tenantId` 字段 | 是 | 取消旧租户身份 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | `llm-pi-ai` provider `yootun` baseURL | 是 | C2 |
| yootun-agent | `yootun/plugins/dsh-managed-mcp/src/{constants,supervisor}.ts` | endpoint 缺省值、headers 仅 Bearer | 是 | C3 |
| yootun-agent | `yootun/plugins/dsh-workbench-mcp/src/{constants,client}.ts` | endpoint 缺省值、headers 仅 Bearer | 是 | C3 |
| yootun-agent | 上述各包 tests | 网关 stub 重写为单一 `/v1/models`、删租户断言 | 是 | 与行为同步 |
| tools.dofe.ai | — | 不改 | 否 | TokenHub 端点属新平台服务端职责 |
| docker-helm.dofe.ai | — | 不改 | 否 | 旧网关退役由服务端另行处置 |

升级安装的跟进机制：已激活安装的用户层 `llm-pi-ai` 快照由既有启动对账（`provider-route-sync.ts`，[1206 实施单](../../1206/features/provider-route-sync.md)）把 bundle 层新 `baseURL` 整条同步进用户层，无需迁移代码。

已知验收依赖（真机）：预置 `models` 目录沿用旧网关清单，与新平台授权目录的一致性无法在本地验证，真机首验时以 `GET /v1/models` 实际返回核对并另单调整；激活后的可选模型目录以运行时目录为准。

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-23 | `main` | 随特性分支合入 |
| yootun-agent 合入 `main` | | `feat/yootun-token-migration` | 本会话独立工作树，不推送 |
| 真机验收（TokenHub 新 Key 激活 + 会话 + 两 MCP 面） | | | 需管理员发新 Key |
| 发版 | | | |

## 5. 验收

- [ ] `pnpm --filter @yootun/dsh-client-ui-access test`、`build`；
- [ ] `pnpm --filter @yootun/dsh-managed-mcp test`、`build`；
- [ ] `pnpm --filter @yootun/dsh-workbench-mcp test`、`build`；
- [ ] `pnpm --filter @yootun/dsh-bundle-yootun test`、`build`；
- [ ] `node yootun/scripts/typecheck-tests.mjs`（触及包范围）；
- [ ] 分区自测：`node yootun/scripts/self-test.mjs`；
- [ ] 真机（待新 Key）：新 Key 激活成功、目录与新授权一致、会话可对话（Responses / 流式 / 工具 / 图片）、Agent 与 Workbench 面连通、无 `X-Company-Code` 出网；
- [ ] 实施单第 4 节回填完整。
