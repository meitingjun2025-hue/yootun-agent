# 创作台参考标签拍平带方括号

2026-12-22 · [当日索引](../00-overview.md) · 关联实施单：[creative-prompt-reference-tags.md](../../1221/features/creative-prompt-reference-tags.md)（@ 引用与拍平投影，本单只改拍平的标签文本）

## 1. 范围

真机反馈：提示词里连续插入五个参考标签后紧跟文字，提交时拍平为 `Image 1Image 2Image 3Image 4Image 55张图片融合下…`。标签之间、标签与相邻文字之间没有分隔，最后一个标签与用户的「5张」黏成「Image 55」。根因是拍平投影只把标签转成编号文本，分隔完全依赖用户是否在标签两侧输入空格。

做：

- 拍平到提示词的标签文本带方括号：中文「[图片N]」，英文「[Image N]」。编辑器内标签的显示文案（「图片N」/「Image N」）不变。
- 文本段仍原样拼接，不在标签之间补空格：`帮我把[图片1][图片2][图片3][图片4][图片5]5张图片融合下`。
- 新增词典键 `ref.promptTagLabel`（中英成对）专供拍平；store 的缺省拍平格式同步改为「[图片N]」。

不做：

- 不改 Host / Tools / 网关协议：`create.prompt` 仍是提交时拍平的纯文本。
- 不改 Agent 面会话生图：提示词由模型撰写，不经编辑器。
- 不处理上游返回尺寸与请求不一致：用户裁定为上游按参考图决定。

## 2. 契约增量

无。发送面不变：`create.prompt` 是拍平的纯文本，`create.references` 仍按草稿顺序全量发送；拍平文本里的标签由「图片N」变为「[图片N]」。历史 run 中的提示词与已保存作品不迁移。

tools 契约文档对齐：无需同步（prompt 为自由文本；Tools 侧只校验非空与长度上限，不解析标签）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai（现为 yootun-tools） | `services/media_generation` 请求模型的 `prompt` 字段 | 不改 | — | 发送面不变（§2）：提示词为自由文本，只校验非空与长度上限，不解析标签 |
| docker-helm.dofe.ai（现为 yootun-deploy） | — | 不改 | — | 无新路由、队列或环境键 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/reference-locales.ts` | 新增 `ref.promptTagLabel`（中英成对） | 是 | 文案由词典拥有 |
| yootun-agent | `…/src/client/index.ts` | 新增导出 `createPromptRefLabel`；store 的拍平文案注入改用该工厂 | 是 | `apply` 与测试共用工厂（与 `createWorkbenchLocaleSeat` 同一做法） |
| yootun-agent | `…/src/client/creative-store.ts` | 缺省拍平格式与注释 | 是 | 测试与降级共用缺省值 |
| yootun-agent | `…/tests/client/creative-prompt-refs.test.tsx`、`creative-prompt-drop.test.tsx`、`workbench-gating.test.tsx`、`prompt-drop-source.test.ts` | 拍平期望改读新键；新增拍平分隔、词典形态、注入工厂、方括号不触发 URL 守卫四类用例 | 是 | 确定性回归 |
| yootun-agent | `yootun/docs/1222/`（本单与索引）、`yootun/docs/1221/`（原实施单与索引） | 建单与登记；原实施单的拍平格式描述同步 | 是 | 一处事实一处家 |

## 4. 状态回填

2026-12-22，`main`：开发与自测完成并推送。2026-12-23 真机复验通过（隔离 Web 连本地 dev 环境）：连续插入五个标签并紧跟文字，页面提示词预览与 Tools 实收的 `prompt` 同为 `帮我把[Image 1][Image 2][Image 3][Image 4][Image 5]5张照片融合下，出一张宣传广告图片`（界面语言为英文）。

## 5. 验收

- 负控：把 `src/client` 三个源文件临时还原为旧实现后，新增两项用例失败，拍平结果精确复现真机的 `帮我把图片1图片2图片3图片4图片55张图片融合下`；把注入工厂临时改回读 `ref.tagLabel` 后，接线用例失败（期望「[图片1]」，实得「图片1」）；恢复后均通过。
- 拍平与发送：连续五个标签后紧跟文字，拍平为 `帮我把[图片1][图片2][图片3][图片4][图片5]5张图片融合下…`，阻断码为空；`create.prompt` 与快照拍平文本一致，参考按草稿顺序五张全量发送。
- 词典：`ref.promptTagLabel` 中英成对且带方括号；`ref.tagLabel`（编辑器内标签显示）不带方括号、未改。
- 长度口径：客户端字数统计、Host `normalizePrompt` 与 Tools 均按同一份拍平文本计 1–4000 码点，方括号计入长度，三层一致。Host 对提示词只去首尾空白并计数，不解析标签。Tools 侧 2026-12-22 核对 yootun-tools 仓请求模型：`prompt` 上限 4000，按码点计数，不解析标签。
- 接线：生产注入的拍平文案由 `createPromptRefLabel` 读词典键 `ref.promptTagLabel` 提供，测试以字面量锁定该键的输出；`workbench-gating` 的 locale 替身同步合并参考条词典。
- URL 守卫：`isAbsoluteUrlShape` 对带方括号的提示词文本不命中。
- 创作台整包 node 542 项、vitest 285 项（新增 3 项）通过；包 `build` 通过；`typecheck-tests.mjs` 与 `self-test.mjs` 通过；根 lint、`test:docs` 22 项与 `git diff --check` 通过（`verify-repository-references` 此前因既有实施单的一处裸提交号失败，与本单无关，已以日期描述替代）。
- 真机（2026-12-23，Seedream 5.5、2368×1776、五张参考图）：任务 20.3 秒成功，五张参考均被采用（外观、车尾、内饰各占一块），用量 16,428 tokens；轮询全部成功，受理收据一条。上游对新格式的遵循以这一次出图为据，不代表全部模型与提示词。
- 独立评审：有条件通过，无阻断。三项重要已在提交前修正——生产注入键补运行时测试锚定（`createPromptRefLabel` 导出工厂 + `workbench-gating` 用例）、`CreativeDraft.prompt` 注释去掉「与编辑所见一致」、三处测试描述改为新格式；另采纳三条建议（注释「编号与顺序严格一致」、本单影响面表格化并补 Tools 依据、补方括号不触发 URL 守卫的用例）。评审确认：全仓无代码依赖旧标签形态，Host 与各通道均不解析提示词。
