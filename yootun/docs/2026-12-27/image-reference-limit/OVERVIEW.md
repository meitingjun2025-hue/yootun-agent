# 图片参考图上限调整

2026-12-27（北京时间），Agent 为联动开发仓，主责 `yootun-tools`。分支 `feat/image-reference-limit`，调查及创建时已核对 `yootun-agent` 的 `origin/main`。为符合官方仓库引用门禁，完整起点 SHA 记录在首次方案提交正文；仓库根执行 `git log -1 --diff-filter=A --format=%P -- yootun/docs/2026-12-27/image-reference-limit/OVERVIEW.md` 可复核。不基于尚未合入的升级分支。

依次阅读 `yootun-tools:docs/2026-12-27/image-reference-limit/` 的 `requirements.md`、`implementation-plan.md`、`integration-contract.md`（功能契约 1.0），再读[开发指南](development-guide.md)和[验收记录](acceptance.md)。先核对客户端入口、模型档案、历史读取及字节预算。推进以验收表、依赖与授权为准。
