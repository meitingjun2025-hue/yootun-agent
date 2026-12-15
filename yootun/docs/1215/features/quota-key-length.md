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
| 文档 | 2026-12-15 | `feat/yootun-reliability` | 本地联验通过，外部验证待授权 |
| tools 合入 yootun | — | `feat/yootun-reliability` | 仅变更两个工具共用的输入类型、测试及契约，未合入 |
| docker-helm 部署测试环境 | — | `feat/yootun-reliability` | 未部署 |
| yootun-agent 合入 main | — | `feat/yootun-reliability` | 无 A 代码变更，原构键联验通过 |
| 发版 | — | — | 未发布 |

### 4.1 修复前复现（2026-12-15）

主线程调用 A 原 `botQuotaGrantKey` 和 `botQuotaRevokeKey`，将生成结果直接交给 T 的 `ImBotQuotaGrantInput`、`ImBotQuotaRevokeInput`，使用 36 字符安装标识、`weixin` 和 32 字符尝试标识。应用标识长度 31 时，增减键分别为 127、128，均通过；长度 32 时为 128、129，仅增加通过；长度 33 时为 129、130，长度 128 时为 224、225，均被 `string_too_long` 拒绝。本项只执行参数校验，不产生额度写入，也不涉及绑定归属。

### 4.2 主线程联验（2026-12-15）

在 T 的 `.env` 同库创建随机独占 schema，逐连接核验搜索路径和表归属。仅使用合成身份、本地 MCP 网关、模拟投递及测试数据。首次准备数据时旧 SQLite 夹具的写入顺序违反 PostgreSQL 外键约束，改为先写角色再写员工，未绕过约束。各轮独占 schema 均已清理复核。

| 检查 | 证据 |
|---|---|
| QK01 | 直接调用 A 的两个原构键函数，经本地 `tools/call` 绑定四个不同 ID，四组增减键均办理成功。未更改安装标识、权限、额度归属或历史数据 |
| QK02 | Python MCP SDK 内存会话和本地 HTTP 网关均遍历到末页，本轮各一页；两工具各出现一次，`minLength=1`、`maxLength=256`。D 分支解析器离线读取网关结果（仅将请求编号改为字符串），结构违规为零。两个工具去空白后 1、256 均受理，同键去空白后重放命中原收据，纯空白与 257 均拒绝。未访问部署网关 |
| QK03 | 四组原键各增二减一，共八笔收据；同参重放返回原快照，改金额冲突。无权限、未确认、目标不存在和减至低于已用均拒绝。未确认时原 MCP 投影为含 `CONFIRMATION_REQUIRED` 的错误文本，不是 JSON。含边界键和重放共核对 24 条成功审计，重放审计不代表二次入账 |
| QK04 | 对最长 ID 的最后一次余额，用两条独立连接同步进入视频受理，仅一项入库，另一项 `MEDIA_ROBOT_QUOTA_EXHAUSTED`。新会话回读总额 1、已用 1、余额 0，其他三个机器人已用仍为零。未提交至真实通道 |

T 运行 `.venv/bin/python -m pytest -q tests/yootun/test_workbench_im_bot_binding.py -k 'not migration' -m 'not external and not integration'`，39 通过，2 项旧迁移排除，开发侧全文件结果不作为隔离证据，见[测试范围偏差](yootun-reliability-acceptance.md#12-执行前登记)。变更 Python 文件 `ruff check`、`git diff --check` 通过。A `pnpm --filter @yootun/dsh-sysmgmt-workbench test` 通过 Node 24 项、组件 120 项。

## 5. 验收

### 5.1 开发侧自动验收

- [x] 对照 DTO、SDK 与原 A 构键，核实旧键、长键、同键异参、无权和余额下限。记录 QK 适用项的实际命令、结果、失败复验和未覆盖项。

### 5.2 用户真机验收

- [ ] 管理员按授权增减测试额度，对照余额与审计，重放不重复入账。
