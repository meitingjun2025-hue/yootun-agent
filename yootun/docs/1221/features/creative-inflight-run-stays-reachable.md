# 创作台进行中批次在新建创作与重载后保持可见并跟随落定

2026-12-21 · [当日索引](../00-overview.md) · [跨仓流程](../../cross-repo-sync.md)

## 1. 范围

真机反馈：GPT 四张参考图 2K 生成完成后，预览一直停在「正在生成…」，随后中央变空，作品只出现在图库。排查确认两处客户端缺陷：

- 提交受理后近史不刷新，进行中批次只存在于中央舞台。用户点「新建创作」后本地轮询被清空、舞台回到空草稿，而该批次不在近史里，完成时也没有任何路径把它带回工作台——Host 已把作品保存进图库，客户端却永远看不到。
- 非活动 run（页面重载后仍在生成、从近史选回的进行中批次）只有一次性读取快照，没有轮询承接；中央会停在「生成中」，后台落定后也不会推进到作品。

## 2. 契约增量

无协议、无 Host 面变化，仅客户端 store 与页面接线：

- 受理落地（含核查查回）后立即重读近史，进行中批次进入左栏。
- 「新建创作」放弃进行中批次时：重读近史保留该批次；未落定的转入既有 watched 只读跟随（按 run 单飞轮询到落定，落定即停并刷新近史）。
- 新增动作 `watchRun(run)`：页面读取历史 run 后，未落定的纳入 watched 跟随；已落定无操作。

不新增超时、重试或 Host 写操作；不改变「新建创作」清空草稿的既有行为。

## 3. 影响面

- `yootun/plugins/dsh-creative-workbench/src/client/creative-store.ts`：`#resetDraft`、`#submitDraft` 受理分支、`#verifyOutcome` 查回分支、新增 `#watchRun` 与动作面 `watchRun`。
- `yootun/plugins/dsh-creative-workbench/src/client/WorkbenchPage.tsx`：历史读取落地后对接 `watchRun`。
- `yootun/plugins/dsh-creative-workbench/tests/client/creative-generation-stage.test.tsx`：两条回归。
- 不改 Tools、部署仓与官方目录。

## 4. 状态回填

2026-12-21，`main`：已随 2026-12-21 修复提交之后的安装包发布，用户真机按场景 A（生成中新建创作→近史保留→跟随到作品）、场景 B（切换工作台/重载后自动推进）与回归场景验证通过。

## 5. 验收

- 负控：旧实现下两条回归分别失败在「新建创作后近史无该批次瓦片」与「重载后画布永不出现」，与真机现象一致；修复后通过。
- 回归一：生成中点「新建创作」，中央回空草稿、近史保留本批次（生成中）；从近史选回后 watched 承接生成态，后台落定自动换成原图画布，全程只发一次 create。
- 回归二：重载后首屏落到近史中仍在生成的批次，舞台生成中；后台落定后自动推进到原图画布，零 create。
- 创作台整包 node 541 项、vitest 281 项通过；`typecheck-tests.mjs` 351 文件 0 错误；根 lint 与 `git diff --check` 通过；注入品牌环境、默认并发 3 执行 `node yootun/scripts/self-test.mjs --behavior-gate`，30 个包全部通过。
