# 创作台提示词拖入图片自动引用参考图

状态：本地独立验收通过，用户已在隔离 Web 复验，待部署复验 ｜ 创建：2026-12-21 ｜ [当日索引](../00-overview.md) ｜ 关联实施单：[creative-prompt-reference-tags.md](creative-prompt-reference-tags.md)（@ 引用与行内标签，本单复用其标签与拍平投影）、[creative-reference-preprocess.md](creative-reference-preprocess.md)（参考图管线与五张上限，本单不改其行为）

## 1. 范围

背景（真机反馈）：把左栏最近生成的图片直接拖到提示词区域后，编辑器插入 `blob:http://…` 文本、参考图仍是 0/5。根因：作品 `img` 默认可拖，浏览器把对象 URL 作为 `text/plain`/`text/uri-list` 载荷投递，编辑器按纯文本插入。

做：

- 为工作台内全部「图库/作品 img」提供可识别的内部拖放数据（自定义 MIME `application/x-yootun-creative-ref`，JSON 载荷 `{v:1, refs:[…]}`，仅含图库作品 ID 或草稿项稳定 key）：左栏最近生成瓦片与图库卡（共用 `GalleryThumb`）、参考条已添加项缩略图、图库详情大图、放大预览大图、结果网格缩略图。源端同时置空 `text/plain`，浏览器默认的 URL 载荷不再投递。
- 提示词编辑器 drop 增强：内部引用与 OS 本机 JPEG/PNG 文件（多文件混拖）优先于 `text/plain`；按拖放落点（`caretRangeFromPoint`，不支持时回退当前光标）插入与 @ 引用同款的缩略图+编号原子标签，插入后光标紧随其后可继续编辑。
- 图库作品来源按可信作品 ID 走图库原图引用（`addGalleryReferences` 同链路，Host 登记前最终裁决归属）：已在参考图时复用原项编号不重复添加（含满 5 重拖已有项仍可引用）；不在草稿且有容量时登记为新参考。OS 文件来源走既有预检（MIME/空文件/单张字节）、容量、占位、批处理（摘要去重、安全预处理）；解析中标签显示「读取中」占位形态，异步失败（解码失败、超像素等）随占位项移除联动删除对应标签段——不留错误标签。
- 编辑器文本分支防御：`text/plain` 为绝对 URL 形状（`blob:`/`file:`/`data:`/`http(s)://`）时不插入，未挂内部载荷的作品 img 默认拖拽不再把对象 URL 写进提示词；普通文字拖放、@、输入法、撤销重做行为不变。
- 拒绝与超限复用既有播报（参考条礼貌播报区按原因聚合）；发送面零变化，提交守卫（`refsReading`/`stalePromptRefs`/`refsOverLimit`）不变。

不做：

- 不改 Host / Tools / 网关协议：`create.prompt` 仍是提交时拍平的纯文本，`create.references` 仍按草稿顺序全量发送（图库只送 assetId）。
- 不支持标签拖拽重排（维持现状：标签自身拖动落点无变化）；画布中央大图维持 `draggable=false` 与现有平移/缩放行为；普通参考条区域拖放不插标签（行为不变）；不做跨员工对象引用（载荷只含本机草稿 key 或图库作品 ID，Host 侧按当前员工最终裁决）。

## 2. 契约增量

无。发送面不变：内部引用入库复用 `addGalleryReferences` 同一登记路径，OS 文件复用 `addReferenceFiles` 同一批处理；`referenceArgsOf`、提交拍平与提交守卫未改。拖放载荷只存在于单次拖拽事件与注册周期内存草稿，不进入 wire、会话或持久化。

tools 契约文档对齐：无需同步（2026-12-21 核对）。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/drop-source.ts`（新增） | 拖放载荷编码 / 严格形状校验 | 是 | §1（内部标识自定义 MIME） |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/creative-store.ts` | `addReferencesForPromptDrop` 动作（file/gallery/draft 三来源裁决）、异步失败修剪标签段 | 是 | §1 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/src/client/PromptEditor.tsx` + `prompt-editor.module.css` | drop 落点插入标签、读取中标签形态、URL 形状文本防御 | 是 | §1 |
| yootun-agent | `…/client/GalleryGrid.tsx` / `RecentRuns.tsx` / `ReferenceStrip.tsx` / `AssetDetail.tsx` / `ImagePreview.tsx` / `ResultGrid.tsx` | 作品 img 拖拽源（无源处显式禁拖） | 是 | §1 |
| yootun-agent | `…/client/CreationForm.tsx` / `index.ts` | 接线与导出面 | 是 | §1 |
| yootun-agent | `…/tests/client/*` | 载荷校验、store 裁决、编辑器拖入行为确定性回归 | 是 | 确定性回归 |
| tools.dofe.ai / docker-helm.dofe.ai | — | 不改 | — | 发送面不变（§2） |

## 4. 审查与独立验收

2026-12-21，`main`。在 Chrome 中用合成图库作品和本机文件复现旧版问题。拖放数据同时含文件与文本时，原编辑器会插入对象地址；只有 URI 列表和 HTML 的拖放可能没有任何效果。

- 首轮检查发现，本机图片从读取中转为就绪后，编号标签与提示词文字未同步，导致生成按钮仍不可用。另一个问题是满五张后再次拖入已有文件被数量上限拦截。修复后在文件就绪时更新提示词，按内容摘要判断能否复用，原有图片不重复占位。
- 最终通过 15 组拖放检查。覆盖最近生成原图引用、图库和本地重复拖入、满五张、句中落点、混合文件、删除、30 MiB 大图、超限拒绝、窄屏、普通文本与图片地址处理。另有 9 组 `@` 编辑和提交回归通过。
- 对上方参考区与提示词区分别投放同一批样本，14 组格式对照通过：JPG、JPEG、PNG、WebP、GIF、SVG、无 MIME、两种声明与内容不符、空文件、损坏图片、多帧 PNG、非图文件、混合文件。对照添加数量、拒绝原因和提示文字，只有提示词区自动插入标签。
- 将真实 Host 组装的四组请求送入本地 MCP、隔离 PostgreSQL 和进程内 Worker，核对 GPT 及 Seedream 的请求文字、图片顺序与内容。图库引用传递的是原件预处理结果，不是缩略图。上游和存储使用模拟服务，没有真实付费请求。
- 创作台包测试 541 项 Node 与 279 项 Vitest 通过。首次并发检查时一条参考草稿资源释放用例等待超时，无代码改动整包复跑通过。包构建及企业分区 351 个文件类型检查通过。

## 5. 验证入口与边界

- 2026-12-21 已重启本地隔离 Web，验证浏览器可加载新插件、创作台授权正常、三款模型可见，Agent 和 Workbench 仍通过本机网关连接 Tools。API、网关和媒体 Worker 未重启。
- 重拖已就绪的文件按内容复用；同一文件在前一批处理完成前连续拖入，仍需留意跨批次的去重时序。中央画布保持拖动平移，拖入提示词可使用最近生成缩略图或本机文件。
- 2026-12-21，用户在更新后的隔离 Web 验证了提示词拖图功能，反馈未发现明显问题。该结论仅覆盖本次本地试用；发布环境和真实付费出图待部署后复验。
