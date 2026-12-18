# 创作台-GPT Image 2.5 Sunburst 兼容生图通道接入 实施单

状态：隔离环境自动化验收通过，真实双图生成待用户验证 ｜ 创建：2026-12-18 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ 上游依据：tools.dofe.ai `docs/1217/media/开发实施方案.md` 与 `验收文档.md`（O4 离线与隔离集成通过，真实网关与上线未放行）

## 1. 范围

做：

- 创作台（`yootun/plugins/dsh-creative-workbench`）模型目录加入 `gpt-image-2.5-sunburst`（`channel=openai`），工作台表单与历史、图库、详情、复用/继续创作/再次生成路径可显示、可选择、可复用。
- 仅显式选择 GPT 模型时经既有 `workbench_image_task_create` / `workbench_media_task_get` 发送 `channel=openai` 与准确 `model`；确认、单意图单飞、幂等键、授权代次、账号隔离与费用提示全部沿用现有创建链，不自动重发。
- 按 Tools `OpenAIImageCreateRequest` 实际约束组装请求：自动比例省略 `size`；固定比例按 GPT 档位像素表（两档边长均 16 的倍数、面积 655360–8388608、最长边 ≤ 3× 最短边，含 9:16 1.5K = `1152x2048`，用户已真机验证）；输出格式仅开放 png/jpeg（Tools 另支持 webp，本地图库 MIME 域不扩展，本期不暴露）；`background` 沿用三值；不发送 Ark 专有的 `watermark`、`optimize_prompt_options`，也不发送 `quality`/`output_compression`/`moderation`/`mask`（省略即走 Tools 默认）。
- GPT 参考图上限 2（本机文件与图库引用均按既有 data URI 管线），超限草稿在表单与确认层明确阻断并提示移除，不静默截断；单张参考按 Tools 的 `image` 数组形态发送（1 张也是列表）。
- GPT 仅单张输出：`count` 恒 1（Tools `batch_enabled=false`，批量关闭）；切模型时数量随之可见调整并计入「已调整」提示，不静默改变付费意图、不丢弃草稿。
- 查询投影、tracker、本机保存、下载与 reuse 路径兼容 `channel=openai`：Tools 私有通道 `result=null`、产物为限时签名的 TOS 私有对象；Host 不读取远端 `result`/`prompt` 覆盖本机提示词；下载信任域仍完全由部署 `downloads.approvedHosts` 配置驱动，不放宽 Ark 路径、不推测桶名。
- 回归测试追加到现有测试文件；文案中英文成对。

不做：

- 不新增/修改 MCP 工具、公共路由、错误码、权限、数据库结构或部署配置；Tools 侧零改动。
- 不暴露 GPT 的 `quality`/`output_compression`/`moderation`/`mask` 蒙版编辑与 webp 输出；不开放批量；不改已验收的页面布局与交互结构；不改 `docker-helm` 部署；不启用真实调用（Tools `[channels.openai.image]` 默认关闭，隔离环境放行由主线另行处理）。

## 2. 契约增量

无新增 MCP 工具与错误码。消费既有契约的既有自由度：

| 面 | 工具 | 增量 |
|---|---|---|
| Workbench | `workbench_image_task_create`（既有） | 创作台 caller 新增发送 `channel="openai"` + `model="gpt-image-2.5-sunburst"` 分支（Tools 已支持；`channel` 缺省仍为 ark，Ark 历史与请求不变） |
| Workbench | `workbench_media_task_get`（既有） | `channel="openai"` 任务投影：`result` 恒 null、`outputs[0]` 为限时签名 URL（Tools 私有交付）；Host 解析放宽 `channel` 枚举到 `ark|openai` |

tools 契约文档对齐：`docs/1116/yootun-mcp.md` §4.8（已由 Tools 1217 分册同步，本仓只消费）。

Host 同源 action 契约增量（插件内部，向后兼容）：

- `bootstrap.models[]` 每项新增 `channel`（`ark|openai`）、`maxReferences`（2 或 5）、`maxCount`（1 或 4）；既有键不变。
- `run.settings.channel` / `asset.settings.channel` 取值扩为 `ark|openai`；ark 老记录读侧不变。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 不改 | 否 | O4 已交付两面通道；`enabled_faces=[]`、`batch_enabled=false` 保持，隔离放行由主线处理 |
| docker-helm.dofe.ai | — | 不改 | 否 | 无新路由/队列/env；下载信任域由创作台部署配置 `downloads.approvedHosts` 按存储签名域批准 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/host/{catalog,model,projection,handlers}.ts` | 模型目录加 GPT 档案与 GPT 像素表；`RunSettings.channel` 扩 `openai`；投影 `channel` 枚举放宽；create 前置模型级参考/张数上限裁决 | 是 | 本单 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/{schema,creative-store,CreationForm,WorkbenchPage,locales}.ts(x)` | 模型选项新键读取；参考/数量按模型上限；`refsOverLimit` 阻断与提示；切换模型数量重置提示；中英文案 | 是 | 本单 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/tests/*` | 追加 wire、双图顺序、Ark 兼容、上限与投影回归 | 是 | 本单 |
| yootun-agent | `yootun/docs/1218/features/` | 本实施单 | 是 | 分区流程 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-18 | `feat/creative-workbench` | 契约增量先于代码 |
| 开发自测 | 2026-12-18 | `feat/creative-workbench` | 包级 node --test 475 通过、vitest 192 通过（新增 C11–C14 wire/上限回归、GPT 像素表与投影/页面回归；目录与投影拒绝矩阵按新通道枚举更新）；包 `build`（tsc-compat + tsdown + 双 bundle 校验）、`typecheck-tests --package dsh-creative-workbench`（0 错误）、根 `pnpm run lint`（退出 0）、`git diff --check` 通过。既有 flake `dispose 隔离迟到受理` 在不含本改动的基线上同法复现（并行全量时偶发，单跑稳定），与本单无关，另行处理 |
| 隔离联调 | 2026-12-18 | `feat/creative-workbench` | 独立 Web、Tools 和专属媒体 Worker 已就绪，登录后 bootstrap 返回三个模型；仅隔离 Workbench 开放 GPT 单张输出。 |

## 5. 验收

- [x] yootun-agent：`pnpm --filter @yootun/dsh-creative-workbench test`、`build`；`node yootun/scripts/typecheck-tests.mjs --package dsh-creative-workbench`；根 `pnpm run lint`；`git diff --check`（2026-12-18 全部通过）。
- [x] wire 回归：GPT 显式选择发送 `channel=openai` + 准确 `model`、`image` 恒数组、自动比例省略 `size`、固定比例含 `1152x2048`、不携带 `watermark`/`optimize_prompt_options`；Ark 请求字节不变。
- [x] 上限回归：GPT 第 3 张参考被明确阻断（表单提示 + Host 拒绝），移除后可提交；`count>1` 对 GPT 双层拒绝（表单钳制 + Host `CREATIVE_INPUT_INVALID`）。
- [x] 投影回归：`channel=openai` 受理/查询/批次解析通过，`result=null` 不影响槽位与保存；Ark 老记录与旧幂等键回放不变。
- [ ] 真机双参考图（本机 + 图库）与 9:16 出图由用户在隔离环境验证（隔离 Workbench 已放行）。

独立验收：Host 组装的 72 组 GPT 参数通过 Tools 请求模型、档案和参考图解码校验，未发付费请求。1440 与 390 像素下复验本机双图、本机加图库、三图切换后阻止提交及移除恢复。采用上次已生成的 1152 × 2048 PNG 回放下载，临时图库重开后原件逐字节一致，缩略图、完整提示词和模型名保留。签名产物仅允许配置的 `downloads.openaiHost` 与批准域 443 端口、当前任务原图路径；未配置时不展示该模型且阻止创建。既有卸载用例一次并行失败，单独复跑及随后整包复跑通过。
