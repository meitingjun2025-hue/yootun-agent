# 激活及更换凭据恢复实施单

阶段 8 · F12 ｜ 创建：2026-12-15 ｜ [跨仓流程](../../cross-repo-sync.md) · [开发总单](yootun-reliability.md) §3.4 · [总验收单](yootun-reliability-acceptance.md) AC、WC

## 1. 范围

所选模型消失时重新选择，部分写入按真实状态恢复，不把旧授权当成新凭据已保存。开发步骤和异常处理以总单 §3.4 为准。

## 2. 契约增量

无 MCP 变化。保留原凭据引用、合并目录、设置默认模型、最后授权的顺序；不持久化明文密钥。

## 3. 影响面

| 仓 | 位置与处理 |
|---|---|
| A · yootun-agent | `yootun/packages/dsh-client-ui-access/src/client/` 的表单、保存逻辑、设置、双语提示及测试 |
| T · tools.dofe.ai | 不改验证接口或权限 |
| D · docker-helm.dofe.ai | 不改原模型入口及授权路径 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档 | 2026-12-15 | `feat/yootun-reliability` | 已登记；自测和主线程验收待回填 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

## 5. 验收

### 5.1 开发侧自动验收

- [ ] 逐步注入失败与迟到响应，覆盖目录兼容分支、部分写恢复与移除。记录 AC、WC 适用项的实际命令、结果、失败复验和未覆盖项。

### 5.2 用户真机验收

- [ ] 以两个测试身份切换凭据，重开后分别验证普通对话与工作台。
