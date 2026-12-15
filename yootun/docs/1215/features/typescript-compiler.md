# 企业 TypeScript 编译入口

创建：2026-12-15 ｜ 流程依据：[跨仓变更流程](../../cross-repo-sync.md)

## 1. 范围

企业包构建和测试类型检查使用仓库选择的编译器，避免从不同工作目录启动时使用不同版本。保留原有项目配置、类型测试、打包步骤和校验，不调整依赖或放宽门禁。

## 2. 契约增量

无新增工具、接口或持久化字段。

## 3. 影响面

仅涉及 `yootun-agent` 的企业包构建命令和测试类型门禁。不涉及业务服务或部署配置，`tools.dofe.ai` 和 `docker-helm.dofe.ai` 无需改动。

## 4. 状态回填

2026-12-15，在 `chore/sync-upstream-0.3.0-rc.2` 实施，未合入 `main`，未发版。

## 5. 验收

- [x] `verify-typescript-compiler` 的 31 处诊断清零，`hygiene` 34 项全部通过，编译器及检查器的 162 项测试通过。
- [x] 29 个企业包构建通过，2,801 项测试及 27 项分区自检通过，测试类型门禁检查 268 个文件，0 条类型错误。
- [x] 验证两类入口均拒绝未登记的编译器名称。

按包检查时，26 个包可单独通过。另 3 个包引用其他包的测试辅助文件，单独运行时的 `TS6307` 诊断与修复前一致。用多个 `--package` 同时纳入依赖后，以下三组均通过：

| 检查包 | 同时纳入的包 |
|---|---|
| `dsh-im-approval` | `dsh-im-router` |
| `dsh-im-bots` | `dsh-im-adapter-wecom`、`dsh-im-router` |
| `dsh-bundle-yootun` | `dsh-im-adapter-wecom`、`dsh-im-adapter-weixin`、`dsh-im-approval`、`dsh-im-router` |
