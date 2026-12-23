# 2026-12-23 实施单索引

| 实施单 | 范围 | 状态 |
|---|---|---|
| [Agent 面小红书对标检索两工具随 Tools V2 退役](features/agent-xhs-oneapi-search-retired.md) | `dsh-managed-mcp` 免审批白名单移除 `yootun_xhs_reference_search` / `yootun_xhs_account_search`；未分类工具按既有规则走审批；测试锁定不得回到白名单 | 开发自测通过，随 Tools V2 切换生效 |
| [infra-TokenHub 端点迁移](features/infra-tokenhub-endpoint-migration.md) | 激活验证与目录改 `api.yootun.cn/v1/models`（仅 Bearer）、对话基址迁 `api.yootun.cn/v1`、两 MCP 面换 `mcp.yootun.cn` 且删旧租户头；激活交互与 UI 不变，C4 取消 | 开发中 |
