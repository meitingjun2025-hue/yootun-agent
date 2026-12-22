# 创作台失败空白记录可本机移除

2026-12-22 · [当日索引](../00-overview.md) · [跨仓流程](../../cross-repo-sync.md)

## 1. 范围

真机反馈：GPT 批次以 `MEDIA_OUTPUT_DELIVERY_FAILED` 终态落库后，创作台近史与中央只剩一条「生成失败」的空白记录，无法删除。根因是本机移除判据只放行「不可核查的终态」：`rejected` / `submissionUnknown` 且无远端任务号、无作品。上游失败的批次是 `settled`、带远端任务号、槽位 `failed`、从未登记作品，两侧判据都不放行，客户端也没有入口。

## 2. 契约增量

- 可本机移除的空 run 扩展为「确定终态且从未登记作品」：原判据（无远端 ID 的不可核查终态）不变；新增 `settled` 且全部槽位远端状态为 `failed` / `cancelled` / `expired`、全部槽位无作品的批次。隐藏不物理删除：意图键凭据保留，同意图重放仍按既有记录幂等收敛，绝不重新发出创建。
- 有作品、保存中、保存失败可重试（已登记作品）或仍可能产出作品的 run 一律不可移除（原样保留）。
- 客户端在「生成失败」状态块（无画布的失败槽）提供「从最近生成移除」入口，复用既有确认框与移除流程；Host 拒绝时的稳定码与提示不变。

## 3. 影响面

- `yootun/plugins/dsh-creative-workbench/src/host/store.ts`：`removeRunIfDisposable` 判据。
- `yootun/plugins/dsh-creative-workbench/src/host/handlers.ts`：拒绝时的 detail 文案。
- `yootun/plugins/dsh-creative-workbench/src/client/WorkbenchPage.tsx`：`isDisposableRunOf` 同步判据；失败状态块新增移除入口。
- 测试：`tests/gallery-store.test.ts`、`tests/creative-handlers.test.ts`、`tests/client/creative-generation-stage.test.tsx`。
- 不改 Tools 与部署仓。

## 4. 状态回填

2026-12-22，`main`：开发与自测完成，本地提交；待真机复验（选中失败空批次应出现「从最近生成移除」）。

## 5. 验收

- 负控：旧实现下三层回归分别失败于「状态块无移除入口」「上游失败的 settled 空批次不可移除」「路由拒绝」；修复后全部通过。
- Host 存储：上游失败 settled 空批次可移除并隐藏（意图摘要保留）；部分成功（含已保存作品）与「远端成功、保存未开始（可恢复取回）」一律拒绝。
- Host 路由 G7：失败空批次 `removeRun` 成功、近史不再出现、索引 `hidden`；既有有作品拒绝用例保持。
- 页面：首屏落到失败批次时状态块同时提供「重新生成」与「从最近生成移除」，有作品的旧批次无移除入口；确认框沿用既有文案，确认后近史瓦片消失、中央承接旧图，全程零 create。
- 创作台整包 node 542 项、vitest 282 项通过；`typecheck-tests.mjs` 351 文件 0 错误；根 lint 与 `git diff --check` 通过；behavior gate 30 包全部通过。
