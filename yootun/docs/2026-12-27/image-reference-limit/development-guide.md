# 客户端开发指南

消费 `yootun-tools:docs/2026-12-27/image-reference-limit/integration-contract.md` 1.0。Agent 负责输入、预处理、提示词、投影和 MCP 消费，不定义服务端权限。普通会话核对实际注册与调用，保留原审批。Deploy 只核对既有字节边界，Token 无变更。

1. P01：检查 `yootun/plugins/dsh-creative-workbench/src/` 的 Host 模型目录、全局限制、提交与存储读写、客户端能力、所有现有添加路径及编号。核对 `dsh-managed-mcp` 普通会话、产品组合和相关测试。保持旧输入与特殊模式，不按数量扩大文件或请求字节上限；超限不静默截断提交。
2. P02：在本仓根用冻结安装和官方构建准备类型产物，执行受影响包构建、`pnpm --filter @yootun/dsh-creative-workbench test`、组合验证和 `node yootun/scripts/typecheck-tests.mjs`。测试使用合成图片、临时目录和模拟服务。缺依赖、契约漂移或出现真实写入风险即停止。保留顺序及前后端错误分支证据。
3. 先验证并交付 Tools；历史客户端在新服务端可继续用旧输入。回退前备份本地图库并检查新批次记录读取兼容性；不可删除用户记录、截断素材或自动重发。
