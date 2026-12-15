# 机器人额度调整键长度实施单

阶段 7 · F10 ｜ 创建：2026-12-15 ｜ [跨仓流程](../../cross-repo-sync.md) · [开发总单](yootun-reliability.md) §3.3 · [总验收单](yootun-reliability-acceptance.md) QK

## 1. 范围

只放宽机器人增减额度的输入上限。保留原键、确认、权限、重放、余额下限和额度归属。开发步骤和异常处理以总单 §3.3 为准。

## 2. 契约增量

T §4.9 的 `workbench_im_bot_quota_grant`、`workbench_im_bot_quota_revoke` 为原 Workbench 写，`idempotencyKey` 去首尾空白后 1–256，原错误和出参不变。

## 3. 影响面

| 仓 | 位置与处理 |
|---|---|
| A · yootun-agent | `yootun/plugins/dsh-sysmgmt-workbench/src/` 的构键模板不改，核验三元组 |
| T · tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/workbench/schemas.py`、工具签名、契约 §4.9 和测试 |
| D · docker-helm.dofe.ai | 既有网关核对上限，无配置改动 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档 | 2026-12-15 | `feat/yootun-reliability` | 已登记；自测和主线程验收待回填 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 未合入，按实际改动回填 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 未合入 |
| 发版 | — | — | 未发布 |

### 4.1 修复前复现（2026-12-15）

主线程调用 A 原 `botQuotaGrantKey` 和 `botQuotaRevokeKey`，将生成结果直接交给 T 的 `ImBotQuotaGrantInput`、`ImBotQuotaRevokeInput`，使用 36 字符安装标识、`weixin` 和 32 字符尝试标识。应用标识长度 31 时，增减键分别为 127、128，均通过；长度 32 时为 128、129，仅增加通过；长度 33 时为 129、130，长度 128 时为 224、225，均被 `string_too_long` 拒绝。本项只执行参数校验，不产生额度写入，也不涉及绑定归属。

## 5. 验收

### 5.1 开发侧自动验收

- [ ] 对照 DTO、SDK 与原 A 构键，核实旧键、长键、同键异参、无权和余额下限。记录 QK 适用项的实际命令、结果、失败复验和未覆盖项。

### 5.2 用户真机验收

- [ ] 管理员按授权增减测试额度，对照余额与审计，重放不重复入账。
