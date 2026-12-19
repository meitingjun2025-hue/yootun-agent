# 创作台 · 图片生成与本地图库实施单

状态：GPT 与 Seedream 单张生图已通过[部署后验收](../../1218/creative-workbench-acceptance.md)，批量另行验收 ｜ 创建：2026-12-15 ｜ [流程依据](../../cross-repo-sync.md) · [独立验收单](creative-workbench-acceptance.md) · [工作台 Demo](assets/creative-workbench/studio.png) · [四图 Demo](assets/creative-workbench/batch-dark.png) · [图库 Demo](assets/creative-workbench/gallery.png)

**交付目标**：员工在独立创作台写一句描述即可生成一张图；需要四张时只改一次数量、只受理一次。普通会话也能经一次审批创建同样的批次。工作台的成功图片由本机 Host 自动保存，过了通道链接有效期仍能查看、继续创作或删除。

**执行顺序**：先读 §1.1 的范围和 §1.2 的画板，再按 §3.2 的阶段表推进。Tools 负责 §2.1–2.6；Host 负责 §2.7–2.9、§3.4–3.6；Client 负责 §1.2–1.6、§3.7；Agent 负责 §2.6、§3.8。实施前把 §2 同步到 Tools 的正式契约，未冻结的服务参数不得当成线上事实。本次两仓均在 `feat/creative-workbench` 开发，本仓从 `main` 切出，Tools 从 `yootun` 切出。只推送本仓首份文档与画板，后续每阶段由 Claude Code 开发和测试、主执行者验收并回填文档；通过后按涉及仓分别本地提交，不再推送。不执行未经批准的部署或付费调用。

## 1. 范围

### 1.1 产品决策与不做项

| 范围 | 首版行为 | 不做 |
|---|---|---|
| 独立插件（方案 B） | 企业插件 `@yootun/dsh-creative-workbench`，侧栏「创作台」，面板内「工作台」「图库」两个页签；纳入员工角色 | 不安装、嵌入或依赖 `dsh-image-gen`；不改官方会话界面和 agent-loop |
| 图片输入 | 无参考图即文生图；一张即图生图；多张按顺序参考。选本机文件或图库作品，可混用，工作台最多 5 张 | 不加模式选择、素材库、独立上传步骤、TOS、裸路径和远端 URL 输入框 |
| 参数 | 默认 Ark、Seedream 5.5、自动比例、1K、1 张、不加水印；可换模型、比例、分辨率、数量及模型支持的高级项 | 不展示 Provider、密钥、水印及只有一个选项的选择器；OpenAI 仅保留内部标识 |
| 批量（1A） | 同一提示词、同一组参考与参数，1–4 张。一次 MCP 创建，一个对外 ID。Tools 统一调度、按张计额度、逐张给结果 | 不是四次客户端创建，不承诺一次 Ark HTTP 返回四张，不做多提示词、多模型对比或拼图 |
| 双面（2A） | Workbench 与普通 Agent 同步支持 `count` 和聚合查询；后者保留逐次写审批 | 不给 Agent 打开 Workbench 工具、本机文件系统、图库或自动读附件的权限；不把会话和机器人产物自动纳入图库 |
| 本地永久图库（A） | 工作台结果按员工、按本机 Host 数据根永久保留；收藏独立于保存。查看、搜索、收藏、下载、复用参数、继续创作、单张删除 | 不做云同步、全员图库、回收站、批量删除、素材备份、远端删除、主动清理旧作品 |
| 视频预留 | 用 `kind:'image'` 判别作品、参数与预览；让预览和表单可替换，复用现有通道中立查询 | 不开放视频入口、占位按钮、视频生成域、GIF、无限画布、灵感库或新通道实现 |

已确认的是以上产品范围、Tools 统一调度与两面开放。下文的表结构、字段命名、像素表和本地恢复流程是本次实施基线，须由对应仓按 §3.2 冻结；涉及实际账号配额、网关上限与付费验证时遵从 §3.9 的停止条件。

### 1.2 UI Demo 与设计依据

以本节画板为**布局与操作位置**的依据，以 §1.3–1.6 和 §2 的状态、权限、数据语义为准。不要让开发者从社区项目截图自行猜布局。文件路径相对于本实施单；图中山湖插画、标题、时间均为合成示例，不是通道产出或真实用户记录。

| 画板 | 浅色 / 深色 | 开发时对照的组件与状态 |
|---|---|---|
| A · 工作台，1360 | [浅](assets/creative-workbench/studio.png) / [深](assets/creative-workbench/studio-dark.png) | 近期批次、单图预览、两张参考、右侧表单、底部动作。比例已手动选 3:2，不是初值 |
| B · 四张，1360 | [浅](assets/creative-workbench/batch.png) / [深](assets/creative-workbench/batch-dark.png) | 第 1、3 张成功，第 2 张生成中，第 4 张失败；槽位不重排。仍有运行项，不是终态 |
| C · 图库，1360 | [浅](assets/creative-workbench/gallery.png) / [深](assets/creative-workbench/gallery-dark.png) | 全部、已收藏、搜索、作品卡与独立收藏按钮 |
| D · 作品详情，1360 | [浅](assets/creative-workbench/detail.png) / [深](assets/creative-workbench/detail-dark.png) | 大图、参数、提示词、下载、继续创作、删除入口 |
| E · 二次确认，1360 | [浅](assets/creative-workbench/delete.png) / [深](assets/creative-workbench/delete-dark.png) | 删除范围、不可撤销提示、取消和确认 |
| F · 首次进入，1120 | [浅](assets/creative-workbench/empty.png) / [深](assets/creative-workbench/empty-dark.png) | 无历史、无参考、默认值、生成禁用，作为初次状态基准 |
| G · 紧凑，880 | [浅](assets/creative-workbench/compact.png) / [深](assets/creative-workbench/compact-dark.png) | 两栏，历史收为预览标题旁的按钮 |
| H · 堆叠，640 | [浅](assets/creative-workbench/stack.png) / [深](assets/creative-workbench/stack-dark.png) | 预览与表单上下排列，页面一个主滚动区 |
| I · 窄屏，390 | [浅](assets/creative-workbench/mobile.png) / [深](assets/creative-workbench/mobile-dark.png) | 操作换行、图标按钮和完整表单；全页截图不表示一屏显示完 |

![画板 A，主工作台](assets/creative-workbench/studio.png)

![画板 B，逐张显示结果](assets/creative-workbench/batch-dark.png)

![画板 C，按单张管理作品](assets/creative-workbench/gallery.png)

本机交互稿：`/home/ubuntu/projects/yootun-agent/.ui-review/creative-workbench/index.html`，直接用浏览器打开，无服务器、无网络调用。选择数量 → 生成 → 图库 → 点心形 → 已收藏 → 作品详情 → 继续创作；再次打开详情可取消或确认删除。右上角太阳切换主题。追加 `?scene=empty` 看首屏，`?scene=batch&dark` 看固定混合态，`?scene=gallery`、`?scene=detail`、`?scene=delete` 直达对应画板。刷新重置模拟状态。

交互稿位于忽略目录，不作为构建输入；其他检出只需上表 PNG。原型用本机 SVG 模拟生成和下载，固定混合态不自动结束；不模拟审批、授权、实际压缩或持久化、异常恢复和全部键盘路径。产品使用真实数据、Host 保存及宿主主题，不保留「交互原型」字样、太阳按钮、虚构标题或示例作品。

### 1.3 最短操作与草稿规则

1. 打开工作台先解析权限和本机索引。第一次进入见 F，焦点可直接进入提示词。只填非空提示词，按「生成 1 张」即完成正常提交；不再弹 Provider、模式、保存位置或第二个生成确认框。按钮旁常驻「按受理张数占用额度，可能产生费用」。
2. 修改数量用 1、2、3、4 单选组，不做步进器和多选。主按钮随值显示「生成 N 张」。输入区 Enter 换行；Ctrl/Cmd+Enter 与主按钮走同一校验与防重入口，输入法合成时不触发。空白、超限、参考图解析中、配置冲突、权限不可用或本次提交未决时禁止提交并给可见原因。
3. 点击后立即冻结此次请求快照；连击、快捷键与按钮交叠只产生一个意图。创建、排队、运行的正常进行态只写「生成中」，不显示耗时、倒计时、队列位置、百分比。允许切换页签和查看历史，提交后编辑不改变本批；本表单在本批明确结束前不接受重复生成。若中断，另给「查询中断，重新查询」，不能伪装生成失败。
4. 近期按受理时间倒序分天，一批一行；标题取提示词首个非空行的安全截断，附时间、张数；封面取首个未删且已保存的槽位，无封面显示状态。选历史只改预览，不能覆盖当前草稿。异步返回不得抢走用户正在看的历史。原始提示词完整值只在本人详情与编辑区按需取用。
5. 单张等比完整展示；2 张并排，3–4 张两列，3 张不造第 4 个「生成中」。图上标序号，成功即可点开、保存、收藏和继续创作，不等最慢的一张。放大在独立预览层提供适应窗口、原始大小与缩放，不在页面嵌入无限画布。确定失败提供原因和「重新生成 1 张」；按新意图、新键、新额度处理，原批次不改写。若原始参考已不可用，先回填草稿并要求重新选择，不隐式切成文生图。
6. 「复用参数」复制提示词、模型和兼容参数，清空参考；「继续创作」再把**当前选中的成图**作为唯一参考，不递归加载旧输入。两者均回到工作台、数量重置 1、聚焦提示词、绝不自动生成。不可用模型与透明背景冲突按 §1.4 提示。已有异于上次提交的未保存编辑时先确认覆盖；取消原样保留。
7. 「新建创作」清空当前表单与选中态并恢复 F 的默认值，不删历史。页签切换、面板卸载再挂载由同一 Client 插件实例保留一份员工隔离的内存草稿；不将文件、Base64 或草稿写入浏览器持久存储。显式重置、换身份、退出、插件卸载释放预览 URL 与文件引用；应用重启仅恢复已受理记录与图库。

### 1.4 模型、分辨率和参考图

**Provider 不是用户额外要选的一项。** 在本仓 Host 定义静态目录：`ark` 可用，`openai` 仅为保留 ID，不暴露虚假选项、模型或凭证配置。表单从本机 `bootstrap` 读取可显示模型和约束，不调用远端发现工具。选模型时 Host 反查通道，不接受浏览器指定任意通道或模型。Tools 的 TOML 与模型档案是最终裁决；若部署未启用，显示模型不可用，不暗换模型或降级重发。

| 表单字段 | Seedream 5.5（默认） | Seedream 5.0 Pro |
|---|---|---|
| `request.model` | `doubao-seedream-5-5-261028` | `doubao-seedream-5-0-pro-260628` |
| `channel`、`watermark` | `ark`、`false` | `ark`、`false` |
| 比例、分辨率、数量 | 自动、1K、1；档位 1K / 1.5K / 2K | 相同 |
| `output_format` | 默认 `png`，可选 `jpeg` | 默认 `jpeg`，可选 `png` |
| `background` | 默认 `auto`，可选 `opaque`、`transparent` | 默认 `opaque`，不允许 `auto`；透明须恰好一张带透明通道的参考图 |
| `optimize_prompt_options.mode` | 仅 `standard`，不显示选择器 | 默认 `standard`，可选 `fast` |

表格依据本机 Tools `services/media_generation/profiles.py` 的图片档案，不是对线上所有火山模型的声明。高级项收进「更多设置」。首次选择新模型使用该模型默认值，已手调的兼容值可保留；不兼容值重置并在控件旁说明。透明与 JPEG 不组合：选透明先说明将使用 PNG，透明时禁选 JPEG；参考变化导致不支持时明确提示并要求修正。无水印由工作台适配器显式送 `watermark:false`，当前 `image_request_to_channel_body` 仅剔除 `None`，不能把省略当作关水印。Agent 新调用说明同样指定 `false`，不改旧 API 中显式参数含义。

比例只在本地，自动时 `request.size` 直接为档位；固定时只传小写 `x` 连接的像素字符串，不传 `ratio`。以下是两档案共同范围内的**拟用像素表**（宽×高；按目标总像素靠近档位），不是通道保证返回的精确尺寸。自动化校验各档总面积在 921600–4624220、比例在 1/16–16，且宽高之比与所选比例相等；实际下载按解码结果记录。通道未验证的组合不得宣传支持。

| 比例 | 1K | 1.5K | 2K |
|---|---|---|---|
| 1:1 | `1024x1024` | `1536x1536` | `2048x2048` |
| 3:2 | `1248x832` | `1872x1248` | `2496x1664` |
| 2:3 | `832x1248` | `1248x1872` | `1664x2496` |
| 4:3 | `1152x864` | `1792x1344` | `2368x1776` |
| 3:4 | `864x1152` | `1344x1792` | `1776x2368` |
| 16:9 | `1344x756` | `2048x1152` | `2688x1512` |
| 9:16 | `756x1344` | `1152x2048` | `1512x2688` |

**输入处理**：提示词首尾去空白后按 Unicode 码点计数，1–4000；不截断，不改内部换行。Tools 的接口上限和部署限额分两层，不能仅依据 schema 的 8000。支持本机 PNG/JPEG 文件选择、拖放和粘贴图片，及「从图库选择」；同一处显示缩略图、顺序、移除与 `n / 5`。按用户选择顺序而非解码完成顺序编号；可用键盘前移/后移。混入非法文件、重复内容、整组超额时逐项说明并保留已选项，不静默截断或替换。普通文本粘贴仍进入提示词。

**无需先上传素材**：本机文件原始对象留在内存，用对象 URL 预览，提交才转 `data:image/png;base64,…` 或 `data:image/jpeg;base64,…`。图库只提交本地 `assetId`，由 Host 校验归属后读取原图再编码。两者都通过本次生成请求发送给 Tools 和 Ark；没有另一次永久上传，不调用 `dsh-media-upload`。首次使用参考图时在输入区说明发送目的及本机保存范围，不许描述为图片始终不离开本机。

0 张省略 `image`，1 张传单个 data URI，2–5 张传有序数组；`count` 与参考张数互不相乘。以解码后内容摘要去重。限制文件数**不等于**限制体积：每张原始 `b` 字节，Base64 长 `4 × ceil(b/3)`，还需加 MIME 前缀、提示词、JSON 及 MCP 外层。5 张各 4 MiB 单是编码就超过 24 MiB。预读 `File.size` 估算，Host 再校验实际字节、格式签名、完整可解码性、边长、像素、摘要与最终序列化大小。拒绝错 MIME、空图、多帧伪装、SVG、无效 Base64 和超大解码；不悄悄压缩、上传外链或去掉参考。

### 1.5 图库与作品生命周期

- 本机指运行 Host 的机器与数据目录，不一定是 Web 浏览器所在设备。只收本员工通过创作台生成且已写入本机的成果。不从管理台列表反推个人图库；参考原件、普通会话图片、机器人任务、其他员工记录不自动入库。
- C 中按生成时间倒序，一张一条；同一批内按槽位升序。默认「全部」，可切「已收藏」并按提示词做本地字面量包含搜索，去两端空格，空串取消搜索。保留滚动位置和筛选；换条件重置游标；缩略图懒加载，列表不读全量原图。空图库、未收藏、无搜索结果、索引损坏、载入失败分别表达，不能一律显示空。
- 收藏是已保存作品的布尔属性，不另存一份，不影响保留期。取消收藏后从收藏视图移除，仍在全部中。失败回滚并提示。详情 D 按实际元数据展示原图、提示词、模型、比例、档位、实际宽高、格式、创建时间、批内序号和本地保存状态；下载仅导出副本。预览加载失败不妨碍已知信息和删除操作。
- 「永久」指成功落盘后无自动过期和容量淘汰；不保证设备损坏、人工清理、卸载清数据或链接过期前未运行 Host 时可恢复。区分「生成成功，保存中」「已保存到本机图库」「生成成功，保存失败」「链接已过期，未能保存」。保存失败只允许重试取回原产物，不冒充生成失败。
- E 的确认框明确删除图库记录、原图和缩略图且不可撤销，不影响独立下载、其他作品、远端任务和额度。取消、Esc、点遮罩均不得删除。确认后禁重复提交；文件删除未完成不能显示成功。删除后刷新历史、收藏、预览及草稿引用，若删除了正在引用的图则阻止草稿直接生成，要求用户确认新输入。

### 1.6 仅本插件新增的复合交互规范

按 [企业 UI/UX 规范 §8.2](../../plugin-ui-ux-standard.md) 登记，不另建第二套基础组件。本节约束真实产品，原型的 HTML 控件、颜色和 CSS 不能复制到插件。

| 维度 | 约束 |
|---|---|
| 用户任务 | 一屏内对照成图和输入，分清哪张已完成、哪张尚未保存；不在参数弹层中来回切换 |
| 官方盘点 | 先查 `@deepseek-ai/dsh-client-ui-primitives` 的按钮、选择器、菜单、对话框、提示与焦点能力；复用 `@yootun/dsh-client-ui-kit` 的页面壳、筛选与数据状态；长文本按规范用局部 textarea |
| 归属 | `RecentRuns`、`ResultGrid`、`ReferenceStrip`、`ImageComposer`、`GalleryGrid` 为场景件；不往 kit 塞图片领域类型。出现第二个真实消费者再抽共享部分 |
| 组合 | 头部高 48–56；桌面外边距 20、紧凑 16、移动 12；画板 A 左栏约 208、右栏约 336、中间 `minmax(0,1fr)`；卡片 R20、弹层 R28 遵从宿主尺寸；背景低对比，作品不裁切，只有缩略图可裁切 |
| 状态 | 覆盖载入、空、可用、禁用、焦点、悬停、按下、部分失败、未知、保存失败、删除中和权限撤回。业务状态有文字，不只靠颜色；进行态只读「生成中」。悬停增强仅用于精确指针，触摸端始终有操作入口 |
| 主题 | CSS Modules、官方语义 token、局部命名变量，明暗跟随宿主；图内颜色不随主题反转。图标用现有图标体系，不复制社区图标；减少动效时取消非必要过渡，禁止循环装饰 |
| 适配 | 容器查询而非窗口宽度。≥1120 三栏；880–1119 历史由标题按钮打开；640–879 上预览下表单；<640 单列，操作换行且触达区至少 44×44。窄端空态压低预览，生成后让结果可见但不抢输入焦点；放大、选择、删除层互斥 |
| 测试 | A–I 明暗对照，另测 639/640、879/880、1119/1120 边界，长中英文、200% 缩放、触摸、键盘与减少动效。图标具名，选择组有选中语义，异步结论由礼貌播报区只读一次；关弹层焦点回触发器，删除后回相邻卡或图库标题 |

## 2. 契约增量

Tools 契约文档对齐：`/home/ubuntu/projects/tools.dofe.ai/docs/1116/yootun-mcp.md` §4.8（媒体生成）、§4.10（员工角色），**待同步，2026-12-15**。以下为待冻结增量；现有服务不能据此直接发批量请求。复用工具，不新增对话工具，不把插件私有 action 注册进 MCP。

### 2.1 两面工具矩阵

| 面 | 工具名 | 入参 | 出参 | 错误码 | 读/写 | 进普通会话 |
|---|---|---|---|---|---|---|
| Workbench | `workbench_image_task_create` | `request,confirm,idempotencyKey,count?` | §2.2 受理快照 | §2.5 创建、权限、幂等 | 写，可能计费 | 否 |
| Agent | `yootun_image_task_create` | 同上 | 同上 | 同上，保留 Agent 身份策略 | 写，须审批 | 是 |
| Workbench | `workbench_media_task_get` | `id` | 单任务旧投影或 §2.3 批次 | `MEDIA_TASK_NOT_FOUND`、校验/权限错误 | 读 | 否 |
| Agent | `yootun_media_task_get` | `id` | 同上 | 同上 | 读 | 是 |
| Workbench | `workbench_media_tasks_list`、`workbench_media_tasks_summary` | 原筛选和分页 | 原结构，按执行任务计数，不增加父行 | 沿用管理权限与原错误；§2.6 核对 | 读 | 否 |
| Workbench | `workbench_hr_access_my_workbenches`、`workbench_hr_role_list` | 不变 | `workbenches` 可含 `creative` | 沿用 HR 错误 | 读 | 否 |
| Workbench | `workbench_hr_role_create`、`workbench_hr_role_update` | 原角色字段，`workbenches` 新增 `creative` | 原角色投影 | `VALIDATION_ERROR`、`SYSMGMT_FORBIDDEN` 等原码 | 写 | 否 |

视频的两个 create 工具不接收 `count`，视频任务查询、机器人额度和返回字段保持原义。两面的图片 `request` 继续共用 `ArkImageCreateRequest`，不要将 `count` 加入该模型，不给任一面单独套 `result` 外壳。

### 2.2 创建与同键重放

| 字段 | 约束与归属 |
|---|---|
| `request` | 沿用 Tools 图片请求。工作台按 §1.4 显式解析默认值；Agent 保留既有合法输入（含 HTTPS 参考与原有张数上限），新批量同样受模型档案和部署限制。工作台 5 张是交互约束，不把旧 API 的 10 张降成 5 张 |
| `count` | 外层可省，默认 1。严格整数 1–4，不接受 `null`、布尔、数字字符串、小数、0、负数、5。FastMCP 实际调用前若发生类型强转，在原始 JSON 入口拒绝并测到 `tools/call`，不能只测 Pydantic 类 |
| `confirm` | 必须明确为 `true`；确认失败在预占收据前返回。工作台来自一次有效按钮动作；普通 Agent 仍需宿主审批，模型写 `true` 不能免审批 |
| `idempotencyKey` | 现有 1–128 字符，每个用户意图一个随机键。禁止用提示词、图片、员工账号作键。改数量、顺序、模型、参数或明确再来一次都是新意图；网络恢复不是新意图 |

四张文生图请求示例（两面使用相同 arguments，测试只走假通道）：

```json
{
  "request": {
    "channel": "ark",
    "model": "doubao-seedream-5-5-261028",
    "prompt": "高山湖泊与白帆，复古旅行海报",
    "size": "1K",
    "output_format": "png",
    "background": "auto",
    "optimize_prompt_options": { "mode": "standard" },
    "watermark": false
  },
  "count": 4,
  "confirm": true,
  "idempotencyKey": "demo-creative-intent-001"
}
```

批次受理快照示例：

```json
{
  "id": "ark_image_batch_00000000000000000000000000000001",
  "channel": "ark", "kind": "image", "status": "queued",
  "requestedCount": 4, "created_at": "2026-12-15T08:32:00Z",
  "idempotentReplay": false
}
```

- 省略或显式 `count:1` 走单任务原 ID、原出参、原收据摘要，不要求旧客户端理解新增字段。仅 `N>1` 返回 `requestedCount` 和批次 ID（≤64 字符）。同键同参重放 `id`、时间、数量不变，`idempotentReplay:true`、`status:queued` 是受理快照，绝不能据此把已成功的画面回退到生成中。
- `count` 不进入通道 body，不透传 `channel`、`confirm`、幂等键、本地标识和比例。批次共享同一份不可变通道请求，输出期望每个子任务恰好一个有效 `image`。无效、空、多于一个结果按 §2.5 分类，不静默扩张用户付费意图。
- 现有幂等按 `operation + key_digest` 查找，单图摘要仍为 `{request: request.model_dump(mode="json"), confirm:true}`；仅 N>1 增加同级 `count`。不更改已有 operation 名、默认字段与空值序列化。两面 operation 不同，不承诺拿一个键跨面去重；禁止任一客户端失败后自动换面重发。
- 写收据前解析员工并校验 Workbench 图片创建权限。批量开关与批量所需员工映射只在查找收据后的新建分支判断。成功重放在 `replay_transform` 返回任何信息、`after_commit` 再投递之前按保存的 ID 读取归属，非本人返回与冲突一致的安全错误；不能在重放后才过滤。旧记录没有稳定归属时走 §2.6 的兼容规则。重放不得新增任务、预算、通道调用或用量事件。

### 2.3 查询、序号和聚合

`get({id})` 只收服务端 ID，不收通道 ID、员工 ID 或任意过滤条件。单张和视频返回旧 `MediaTaskGetResult`。批次用独立严格类型 `ImageBatchGetResult`，加入双面共用的 `RootModel[单任务 | 图片批次 | McpToolErrorEnvelope]`。创建同理。两个 get 成功类型必须用必填字段区分，不能以含 `error` 就直接判为工具失败。禁止把 `partial` 塞进旧任务表的七态、管理台枚举或视频类型。

| 字段 | 批次读取规则 |
|---|---|
| `id,channel,kind,created_at,updated_at,createdBy,robotId` | 用原类型；`kind=image`，`robotId=null`，创建时间为批次受理时刻，更新时间取批次和子项的最大值，均为带时区 ISO 8601 |
| `request,prompt,channel_status,result` | 复用原脱敏请求视图和本人可见的提示词；后两项为 `null`，不拼接多份全量通道结果。不得输出共享原始载荷或内部身份校验标记 |
| `requestedCount,succeededCount,failedCount,unknownCount` | 均为整数；`failedCount` 合计 `failed/cancelled/expired`，`unknown` 单算；未完成数为请求数减去后三者。字段含义是远端执行结果，不是本地已保存数 |
| `items` | 长度始终为 N，按 `index:1..N` 升序且不重复。每项有 `index,status,outputIndex`；`status` 用原七态，成功时 `outputIndex` 为本次 `outputs` 的零基下标，其余为 `null`。失败/未知项含旧 `MediaTaskError`，其余省略 `error`。不向普通用户返回内部子任务 ID |
| `outputs` | 只放成功图，按槽位升序，保持每项 `type,url,expires_at,size,width,height,format` 七键；允许原约定的空值。每个成功项恰好引用一个输出，无悬空和复用。URL 仅供本次取回，不是永久图库地址 |
| `status` | 批次汇总值，按下表顺序匹配。业务失败从各 `items` 读取，不给聚合对象加 `error:null`；MCP 调用失败才用工具错误信封 |

| 按顺序判断 | `status` | 调用者动作 |
|---|---|---|
| N 项均 `queued` | `queued` | 继续查询 |
| 任一项 `queued` 或 `running` | `running` | 展示并保存已成功项；其他槽继续查 |
| 无活动项且有 `unknown` | `unknown` | 停止轮询，保留已成功项，明确有几张结果未知且可能计费 |
| N 项全成功 | `succeeded` | 停止远端查询，本地保存独立继续 |
| 有成功也有确定未成功 | `partial` | 停止查询，逐项显示，允许用户明确另生成一张 |
| 无成功、无未知、无活动项 | `failed` | 停止查询，保留每张的具体失败码 |

画板 B 的示例响应；地址保留域名仅作结构示例，不得拿来联网。若第 2 张随后成功，原第 3 张的 `outputIndex` 会从 1 变成 2，**本地作品键必须用 `(id,index)` 而不是 `outputIndex`、URL 或数组到达顺序**。

```json
{
  "id": "ark_image_batch_00000000000000000000000000000001",
  "channel": "ark", "kind": "image", "status": "running",
  "channel_status": null, "result": null,
  "created_at": "2026-12-15T08:32:00Z", "updated_at": "2026-12-15T08:33:00Z",
  "createdBy": "demo-artist", "robotId": null,
  "request": { "model": "doubao-seedream-5-5-261028", "size": "1K" },
  "prompt": "高山湖泊与白帆，复古旅行海报",
  "requestedCount": 4, "succeededCount": 2, "failedCount": 1, "unknownCount": 0,
  "items": [
    { "index": 1, "status": "succeeded", "outputIndex": 0 },
    { "index": 2, "status": "running", "outputIndex": null },
    { "index": 3, "status": "succeeded", "outputIndex": 1 },
    { "index": 4, "status": "failed", "outputIndex": null,
      "error": { "code": "MEDIA_REQUEST_REJECTED", "message": "Request rejected.", "retryable": false } }
  ],
  "outputs": [
    { "type": "image", "url": "https://example.invalid/a.png", "expires_at": "2026-12-16T08:32:30Z", "size": null, "width": 1024, "height": 1024, "format": "png" },
    { "type": "image", "url": "https://example.invalid/c.png", "expires_at": "2026-12-16T08:32:42Z", "size": null, "width": 1024, "height": 1024, "format": "png" }
  ]
}
```

聚合以同一次一致读取的子行生成，状态与输出不能分两次无约束查询。缺行、重复序号、数量不守恒、未知状态、缺链接、同一成功槽对应不同成图时停止覆盖本地状态，报协议错误并保留已验证结果。禁止用空数组代替协议错误。旧单图在 Host 内规范成一个槽，不改线上投影；以 `requestedCount` 与 `items` 同时出现识别批次，并和本地已知 N 核对。

### 2.4 为什么由 Tools 调度

本机留档 `/home/ubuntu/projects/tools.dofe.ai/docs/1205/media/fixtures/ark-error-image-unsupported-sequential.json` 记录 2026-12-05 对此次默认模型发送 `sequential_image_generation:auto` 得到 HTTP 400。当前 `requests.py` 也不接受该组参数。该证据只说明这条已测路径不能作为首版依赖，不推论所有 Ark 模型永远不支持组图。

参考插件 `src/studio.ts` 的工作池处理多个独立请求，不是一次返回固定四张；`src/index.ts` 对话批量也不是这里的同一提示词多候选。首版将调度放在 Tools：N 张最多 N 次实际生成提交，允许串行或按**同一上游账号共享上限**有限并发，浏览器、Host、Agent 均不能各自再建并发池。额度按受理任务数，费用以通道实际结算为准；未知结果也可能已计费。未来只有新模型和实测覆盖数量、部分结果、费用和重试语义后，才能替换内部策略。

### 2.5 错误与恢复责任

工具层沿用 `{error:{code,message,retryable,requestId}}`，业务任务的 `error` 不是工具调用失败。现有码复用 `services/media_generation/errors.py`、`mcp/domains/common.py` 和通用幂等层；下表标「拟增」的码先登记并做中英映射，不把网络异常文本、通道原文或敏感参数直出。

| 发生点 | 稳定码或状态 | 处理与保证 |
|---|---|---|
| 未确认、非法字段、越界 | `CONFIRMATION_REQUIRED`、`VALIDATION_ERROR` | 不创建、无额度、无通道调用；显示字段级修正建议 |
| 模型或参数 | `MEDIA_MODEL_NOT_ALLOWED`、`MEDIA_PARAM_UNSUPPORTED_FOR_MODEL`、`MEDIA_CHANNEL_NOT_CONFIGURED` | 指出模型、组合或通道不可用；不静默替换 |
| 权限 | 拟增 `CREATIVE_FORBIDDEN`（Workbench 图片创建缺少明确授权或两面新建批量未匹配员工）；非本人查询统一 `MEDIA_TASK_NOT_FOUND` | 撤销界面访问，停止相关消费，不回传是否存在、提示词或 URL |
| 批量未开放 | 拟增 `MEDIA_BATCH_DISABLED` | 拒绝新的多张受理；不影响既有成功收据回放、查询与单张。客户端提示当前环境暂不支持批量 |
| 预算不足 | `MEDIA_BUDGET_EXHAUSTED`、`MEDIA_ACTOR_BUDGET_EXHAUSTED` | 整批拒绝，不先受理部分张数；不伪称一定会扣款或退费 |
| 幂等 | `IDEMPOTENCY_CONFLICT`、`IDEMPOTENCY_IN_PROGRESS`、`IDEMPOTENCY_OUTCOME_UNKNOWN` | 冲突停止；处理中提示核实，未知标明可能已受理。禁止改键自动生成 |
| 执行终态 | `MEDIA_QUEUE_TIMEOUT`、`MEDIA_PAYLOAD_MISSING`、`MEDIA_REQUEST_REJECTED`、`MEDIA_RATE_LIMITED`、`MEDIA_EMPTY_RESULT` 等 | 以适配器确定的未成功原因结束该项；其他项独立继续。不能按 `retryable` 自动重发付费请求 |
| 已发、结果不确定 | `MEDIA_OUTCOME_UNKNOWN` 或现有未知分类 | 读超时、发送后断连、不可判定 5xx、发送后 worker 丢失等不推断失败；展示「结果未知，可能已计费，请先核实」 |
| 读取或投影异常 | `MEDIA_RESPONSE_INVALID`；本机 `CREATIVE_PROTOCOL_INVALID` | 工具级适用码须同步登记；坏结果不落图库。查询断网只重试读，不能变成执行失败 |
| 仅保存失败 | 本机 `CREATIVE_SAVE_FAILED`、`CREATIVE_SOURCE_EXPIRED` | 保存状态独立；未过期重取同一输出，已过期说明无法找回。禁止重新创建 |

### 2.6 权限与旧版本兼容

1. 角色工作台 ID 统一为 `creative`，在现有 `wx,xhs,douyin,hr,sysmgmt` 后追加；更新 Tools 的 HR 枚举、去重顺序、长度校验及本仓 `WorkbenchId`、系统管理枚举、词典、选择器、序列化与读取器。原有角色不自动加权，旧五项集合往返不变。可选上限取新集合长度；工具目录数量不得硬编码。
2. `whileAllowed('creative', …)` 控制注册寿命，不是数据权限。当前共享可见性服务有兼容开放路径，`resolve_my_workbenches` 在无身份、未匹配、无角色、初始化等状态的语义不同。创作台必须同时取得可信 `employee.employeeId` 和明确 `creative` 授权；`provisioning` 无员工、旧服务无 employee、权限不可判定都不给个人图库或生成权。同源授权解析只信任 HTTP 200 且 `status:ready` 的响应。账号和显示名只作展示，不能代替员工 ID；非字符串展示值不能直接交给页面渲染。不要为创作台修改其他面板的兼容行为。
3. Workbench 图片创建和重放必须由 Tools 从网关身份解析到员工并确认 `creative`。两面新批次、子任务及已匹配员工的新单图以 `resolve_actor(db)` 返回的员工 `account` 写入 `created_by`，不接受客户端指定创建人。Agent 不要求 `creative`，保留会话审批；没有员工映射时不能创建批次，既有 Agent 单图保留兼容路径。网关回退标识仅用于原有追踪和限额，不是员工授权依据。
4. 两面 get 和成功收据重放均核对新批次、子任务和已验证员工的新单图的来源及创建人。用服务端解析的当前员工 `account` 与持久化的 `created_by` 精确比较，不信任筛选参数。普通 Agent 只查本人 Agent 任务，创作台只处理本机登记且归属匹配的 Workbench ID。明确具备 `sysmgmt` 的管理员可在系统管理查看其他员工的任务详情；该例外不允许跨员工重放或读取本机图库。子任务详情仍返回原单任务结构。
5. **兼容范围**：历史行不回填，不按同名账号推断归属，原查询逻辑不变，不自动导入图库。系统管理入口沿用现有权限；Tools 的 `workbench_media_tasks_list` / `workbench_media_tasks_summary` 不新增角色校验，`created_by` 仍只是筛选。创作台不调用这两个接口；现有接口仍可能返回跨员工的摘要和缩略图，不能把创作台隔离描述成整套 MCP 的全局隔离。
6. **管理端升级**：旧版 `yootun/plugins/dsh-sysmgmt-workbench/src/client/RoleDialog.tsx` 的 `toggleWorkbench` 按旧枚举重排勾选项，保存时可能漏掉 `creative`。角色写入接口不新增客户端版本参数，Tools 不按客户端版本拦截。生产首次授予 `creative` 前，唯一的系统管理员须确认已升级到支持六项工作台的客户端，且不再使用旧版编辑角色。

### 2.7 Host 同源接口与前端读取

拟新增 `POST /api/desktop/yootun/creative-workbench`，只接受 `{action,...args}`。用 `createActionRoute` 的显式 action 表、同源检查、字节上限与稳定错误映射；只向 Host 传业务字段。Client 用 `createHostAction`，其 `status:'error'` **会抛出 `HostActionError`**，flow 不能把异常当正常返回值。成功统一 `{status:'ok',...}`，业务阶段放在 `run.phase`、`slot.remote` 与 `slot.save`，不用顶层 `status` 传远端状态。

| action | 允许输入 | 成功数据与限制 |
|---|---|---|
| `bootstrap` | 无 | `models,defaults,limits,recent,revision`；可见选项及本人近期摘要，不下发凭证、私有根目录、员工可写 ID 或整个图库 |
| `create` | `intentId,prompt,model,ratio,resolution,count,format,background,optimize,references` | `run`。Host 先持久登记随机意图与请求摘要，再调用一次 MCP；同一意图重复进入返回当前记录。`references` 为 `{kind:'inline',dataUri}` 或 `{kind:'gallery',assetId}` 有序数组；不收 `url/path/tool/employeeId` |
| `recent`、`run` | 前者 `cursor?,limit?`；后者 `runId` | `runs,nextCursor` 或 `run`；只读本机投影，浏览器刷新不新建远端轮询。`runId` 为本机 ID；可用同一 `intentId` 作为 `runId`，先登记后发请求 |
| `resumeQuery` | `runId` | `run`；仅恢复有远端 ID 的只读跟踪，单飞；不补发 create |
| `retrySave` | `runId,index` | `slot`；只对本人成功、未删除且保存失败的槽取回同一产物 |
| `gallery` | `query?,favoriteOnly?,cursor?,limit?` | `items,nextCursor`，仅作品摘要。游标含排序元组和过滤指纹，非法或错筛选游标重置或明确拒绝；默认 24、最大 60，落实为可校验配置 |
| `asset` | `assetId` | `asset`，详情含提示词和可复用参数，不含原参考文件、签名 URL、密钥或磁盘路径 |
| `setFavorite` | `assetId,favorite:boolean` | `assetId,favorite,revision`；设置目标值，不能用 toggle；同项串行，旧响应不得覆盖新值 |
| `deleteAsset` | `assetId,confirm:true` | `assetId,deleted:true,revision`；删除完成后才返回，重复请求按 §3.6 收敛 |

原图、缩略图和下载用单独受控二进制读取：`POST /api/desktop/yootun/creative-workbench/file`，小 JSON 仅 `{assetId,variant:'thumb'|'original'|'download'}`。与 action 一样校验方法、同源、身份、体积与所有权，再按内部索引打开文件。成功以实际 MIME 流式返回，`Cache-Control:no-store`、`X-Content-Type-Options:nosniff`，下载附安全生成的文件名；失败在写流前返回稳定 JSON，写流后出错中断并释放句柄。Client 只对有效图片 Blob 生成对象 URL，替换、卸载、撤权时回收；禁止 `file://`、任意 URL 代理、静态目录挂载和大图 Base64 列表。若现有 `webServer` 只支持 exact route，注册两个 exact handler 即可。

Host 对错误用 `CREATIVE_ROUTE_INVALID_REQUEST`、`CREATIVE_ROUTE_PAYLOAD_TOO_LARGE`、`CREATIVE_ACCESS_UNAVAILABLE`、`CREATIVE_ASSET_NOT_FOUND`、`CREATIVE_STORE_BUSY`、`CREATIVE_STORE_INVALID`、`CREATIVE_DELETE_PENDING` 等插件白名单。框架 405/403/400/413 与 HTTP 200 业务错误都要走真实客户端验证。连接器 `workbench_tool_unavailable`、`workbench_not_activated`、网络失败、协议错误分别说明；不直接显示原始 `error.message`。不将 Host 错误 `reason` 与 MCP `error.code` 互相假定为相同字段。

### 2.8 本机数据模型与状态机

所有跨模块 ID 以品牌类型区分 `IntentId/RunId/RemoteTaskId/AssetId`，在 HTTP、MCP、文件恢复处校验格式；不要把客户端提供的 ID 拼成任意路径。以下为 V1 最小信息，序列化使用显式版本和判别联合，时间用带时区 ISO 字符串。

| 记录 | 必需信息 | 不变量 |
|---|---|---|
| `Run` | `version,runId,intentDigest,remoteId?,kind,createdAt,updatedAt,phase,requestedCount,prompt,settings,referenceCount,slots,revision` | `settings` 保存请求时的模型与有效参数，不含原始参考。`remoteId` 只能从已验证受理返回写入一次，不能由页面传入。无 ID 的未决意图不假造可查询任务 |
| `Slot` | `index,remote,save,assetId?,expiresAt?,errorCode?` | `index` 从 1 起且不变；`remote` 七态，受理前为本地 `pending`；`save` 为 `none/fetching/saved/failed/expired/deleting/deleted`。远端终态不因本机失败回退 |
| `Asset` | `version,assetId,runId,index,kind,createdAt,mime,width,height,bytes,sha256,favorite,revision` | 反向唯一 `(runId,index)`；详情通过 run 关联提示词和参数。只存内部文件键，原图内容即使相同也独立删除，不引入跨作品共享原图 |
| `DeleteIntent` | `assetId,runId,index,startedAt` | 仅用于崩溃恢复；无原图内容、提示词和远端 URL。删除完成清除此记录；有其他槽时仅留不可逆的已删序号 |

本地 `phase`：`submitting → tracking → settled`；确定未受理走 `rejected`，创建结果不明走 `submissionUnknown`，已知 ID 查询异常走 `paused → tracking`。`settled` 只表示远端终态；`save=failed` 仍可恢复。用户删除不改变远端状态或费用。已删槽无 `assetId`，不显示为待下载；整批终止且全部作品和未决事项清空后移除空历史，不维护永久删除日志。

### 2.9 传输与资源预算

将 `stateDir`、轮询基础/最大间隔、查询失败预算、下载字节/解码像素、请求体上限、受信产物域、抓取超时、并行抓取数、关闭等待时间放在插件经校验的 Config，启动时检查取值、相互关系和缺失依赖。功能固定上限 4 张、工作台参考 5 张、通道字段名是协议约束，不做随意可调业务参数。默认值解析集中在单一 `resolve`，表单和发送不能各自补默认值。

Tools 检查的通道 JSON 目前配置为 `25165824` 字节；不代表 Host、MCP、反代或通道本身都允许同样的大小。分别测量本机 action 体、图库引用展开后的 MCP 请求、通道 JSON，逐层按实际 UTF-8 字节数判定，预留实测协议开销。网关更小时以实际最小容量为准，明确告知超限；绝不为规避 413 拆成多次付费请求。`count=4` 只提交一份参考，不在 Host 拼四份。运行时配置未测定前不能宣称任意五张图片都可用。

已核对的仓库默认值：Tools `src/tools_dofe/core/config/base.py` 的 `mcp_max_request_bytes=25_000_000` 由 `src/tools_dofe/mcp/core/limits.py` 作用于完整 MCP 请求，**比 24 MiB 还小**；部署仓 `runtime/mcp-gateway/default.conf.template` 为 `client_max_body_size 25m`。不能把二者当作相同单位。测试环境要带 MCP 包装实测有/无 Content-Length 两种路径；不要为一项功能直接抬高全局限制。

## 3. 影响面

### 3.1 三仓清单与文件定位

按[跨仓速查表](../../cross-repo-sync.md#三速查表改-x-要动哪几个仓)拆分。以下路径均相对于表中仓根。主仓 `/home/ubuntu/projects/yootun-agent`；Tools `/home/ubuntu/projects/tools.dofe.ai`；部署 `/home/ubuntu/projects/docker-helm.dofe.ai`。表内「新增」表示**计划开发时创建**，不是当前已有文件。

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | `docs/1116/yootun-mcp.md`、`docs/1205/media/开发实施方案.md`、`docs/1205/media/验收文档.md` | 首份是唯一正式契约，更新 §4.8、§4.10；后两份作历史对照，按仓规补指向 | 正式契约必改 | 两面兼容扩参、授权和管理口径 |
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/agent/server.py`、`src/tools_dofe/mcp/domains/yootun/workbench/server.py`、`src/tools_dofe/mcp/domains/yootun/media_output.py` | 两面同名能力共用创建/查询实现、严格输入、联合输出与工具说明 | 是 | §2.1–2.5 |
| tools.dofe.ai | `src/tools_dofe/mcp/domains/yootun/policies.py`、`src/tools_dofe/mcp/domains/yootun/registry.py`、`src/tools_dofe/mcp/domains/common.py`、`src/tools_dofe/mcp/core/idempotency.py` | 核对策略与注册、登记错误；复用幂等扩展点，不全局改摘要 | 映射必改，其余核验 | 工具名与类别不变 |
| tools.dofe.ai | `src/tools_dofe/models/entities.py`、`alembic/versions/`、`src/tools_dofe/services/media_generation/` | 新增批次、归属、共享请求、预算、调度和投影 | 是 | §3.3 |
| tools.dofe.ai | `config/modules/media_generation.toml`、`src/tools_dofe/core/config/media_generation.py`、`src/tools_dofe/tasks/media_generation.py` | 并发、等待、发布与对账参数；任务仍只传 ID | 配置必改，任务入口按需 | 同一账号的 worker 互斥 |
| tools.dofe.ai | `src/tools_dofe/services/hr/admin/access.py`、`src/tools_dofe/services/hr/admin/roles.py`、`src/tools_dofe/mcp/domains/yootun/workbench/schemas.py`、`src/tools_dofe/services/identity/actor.py` | 扩 ID、最大长度、授权，复用员工解析 | 前三者必改，身份解析只复用 | §2.6 |
| docker-helm.dofe.ai | `runtime/mcp-gateway/route-registry.yml`、`runtime/mcp-gateway/default.conf.template`、`nginx/`、`docker-compose.yml` | 部署并确认路由、请求体、媒体 worker 与调度器 | 默认不改 | 复用 `/mcp/tools/yootun/v1/agent`、`/mcp/tools/yootun/v1/workbench` 和 `tools.media_generation`；无新 URL、队列或凭证 |
| yootun-agent | `yootun/plugins/dsh-creative-workbench/`（新增） | 独立插件、Host、Client、本机图库、测试 | 是 | 方案 B |
| yootun-agent | `yootun/packages/dsh-client-ui-kit/src/host-action.ts`、`yootun/plugins/dsh-workbench-access/src/client/` | 授权解析取得实际 HTTP 状态，拒绝与授权载荷矛盾的响应；不改变其他调用方的默认处理 | 是 | 非成功响应不能成为创作台授权依据 |
| yootun-agent | `yootun/scripts/typecheck-tests.mjs`、`yootun/scripts/self-test.mjs` | 识别只组织编译面的方案入口，聚合检查引用实际 Host 和 Client 子项目；普通包沿用原入口 | 是 | 新插件按编译面拆分，不能把无源根作为可编译项目 |
| yootun-agent | `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts`、`yootun/plugins/dsh-workbench-mcp/src/index.ts`、`yootun/plugins/dsh-workbench-access/src/`、`yootun/plugins/dsh-sysmgmt-workbench/src/` | 图片域、caller、权限、系统管理角色编辑 | 是 | 本仓原来有 `media`，没有 `image` |
| yootun-agent | `yootun/plugins/dsh-managed-mcp/src/` | 会话生成审批数量、费用提示、中英词典 | 是 | 2A，不改读写分类 |
| yootun-agent | `yootun/packages/dsh-bundle-yootun/cordis.patch.yml`、`yootun/packages/dsh-bundle-yootun/package.json`、`pnpm-lock.yaml` | 装配插件、工作区依赖、按仓库机制刷新锁文件 | 是 | 插件能从真实企业组合启动 |
| yootun-agent | `yootun/OVERVIEW.md`、`yootun/docs/1110/08-plugin-mcp.md`、`yootun/docs/1110/05-ui-ux.md` | 实现时补导航、域与审批说明；视觉通则已覆盖，场景件规范见 §1.6 | 前两项随实现；视觉通则不改 | 一处维护事实，不复制枚举表 |
| yootun-agent | `packages/`、`apps/`、`vendor/`、`yootun/plugins/dsh-media-upload/` | 不改官方实现与通用上传插件 | 否 | 本地路由和企业插件扩展足够；确需触及官方路径先按 `yootun/AGENTS.md` 登记并确认 |

### 3.2 实施顺序与每步退出条件

2026-12-16 确认按 W0 → W1 → W2 → W4 → W5 → W6 → W3 → W7 执行，保留阶段编号和全部验收项。W4–W6 用隔离的本机组合与假通道验证；真实网关、部署、真机和付费结果单独取证。W3 的 D03 需同时具备创作台、会话审批和 Host 重启恢复能力。

| 阶段 | 先做什么 | 退出条件（对应[验收单](creative-workbench-acceptance.md)） |
|---|---|---|
| W0 · 冻结 | 核对三仓规范、基线测试、部署限额、授权兼容及 migration heads；同步 §2，先固定单图/视频旧样例与批量新样例 | K01–K05 的预期明确；未决定的权限/版本问题有结论，付费开关默认关闭 |
| W1 · Tools 数据 | 先写迁移、原子预算和幂等的失败用例，再接受理、归属、共享请求和聚合读取 | T01–T05 与 P02、P03 的数据库及编排部分；P01 的角色枚举与授权接线在 W2 验，管理端、Host 及个人图库按 W4–W6 验 |
| W2 · Tools 执行 | 假通道接入实际 worker、并发闸门、对账、清理、用量；接两面 MCP 和角色枚举 | T06–T12、K01–K05、P04 的 Tools 兼容性部分；真实 PostgreSQL 多连接验证，不以 SQLite 替代并发证明。P04 的管理端升级确认在生产首次授权前完成 |
| W4 · Agent 基建 | 域门与身份服务、系统管理、Agent 审批，插件装配但未放量 | P01–P05、A01–A04 的本地身份、角色、装配和审批路径；无授权不开放创作台。文件与在途任务隔离在 W5 验，界面清理在 W6 验，部署后会话及网关联调在 W3/W7 验，P04 上线确认仍为发布前置条件 |
| W5 · Host | 本机索引、文件事务、输入、创建、查询、恢复、资源回收及同源二进制 | H01–H12，先验证故障注入，再接 UI |
| W6 · UI | 按 F → A → B → C → D/E → G/H/I 实现；中英词典、实际 API 读取器、可达性 | U01–U12、V01–V05，真实 Host 到 Client 链路通过 |
| W3 · 测试部署 | 迁移、worker、调度器、API 顺序切换；用测试环境真实 `tools/list` 和无费用样例验证 | D01–D04；旧单图、视频仍能用，新批次在测试可用，生产未发放 `creative` 授权 |
| W7 · 联调与放量 | 隔离测试数据、三仓联调、桌面真机、主执行者验收、获批后最小真通道验证及回滚演练 | 第 5 节与独立验收单有证据；未通过则停在当前阶段，不用 Demo 替代产品验收 |

### 3.3 Tools 实现细则

以下文件若无额外前缀，均在 `/home/ubuntu/projects/tools.dofe.ai/src/tools_dofe/services/media_generation/`。先读 `requests.py`、`profiles.py`、`acceptance.py`、`results.py`、`projection.py`，再到 `budget.py`、`repository.py`、`runtime.py`、`channels/ark.py`。不要在 MCP handler 里写第二份业务逻辑。

#### 3.3.1 数据库与旧记录

- 正式迁移顺序为 `20261214_0103` → `20261215_0104`（三平台报表）→ `20261217_0105`（图片批次）。旧图片版 0104 开发库必须按实际结构辨识，不能直接重跑批次建表。使用 `src/tools_dofe/models/entities.py` 中 `MediaGenerationTaskRecord` 的类型与约束风格。首版基线为**独立批次元数据 + N 行原执行任务**，父批次不占任务行、不进 worker、不额外计费。
- 0105 新增 `media_generation_image_batches`：`batch_id` 主键（64 字符内）、`face,channel,model,created_by,creator_verified,requested_count,created_at` 和可清空 `channel_request_json`。`requested_count` 检查 2–4，`creator_verified` 固定为 `true`；`created_by` 复用员工账号，不存模型密钥或其哈希。批次只存一份可执行请求，脱敏查询字段取同一批的首条执行记录，状态与计数按需聚合，避免双写计数。
- `media_generation_tasks` 新增可空 `batch_id` 外键、`batch_index` 以及非空布尔标记 `creator_verified`（默认 `false`）；两批次字段必须同空或同非空且仅适用于图片，非空 `batch_index` 限 1–4，`UNIQUE(batch_id,batch_index)`，索引覆盖批内查询及并发扫描。旧行两列均空，不回填身份。已验证员工的新单图和批次子项标记为 `true`，数据库约束要求批次子项必须已验证且 `channel_request_json IS NULL`（不是 JSON `null`）。历史行、视频和未匹配员工的兼容单图保持 `false`，不根据时间或账号格式推断。子行有独立 `task_id`、七态、`request_sent`、租约、通道请求 ID、用量、产物与错误；`request_json` 留脱敏视图，`channel_request_json` 为空，运行时经父键取一次载荷。在 `runtime.py` 同时改 `run_media_generation_step` 的缺载荷判定与 `_build_task_view` 的赋值来源：显式传入已解析载荷，不把共享原文临时赋回 ORM 子行，以免 flush 时写出 N 份。禁止级联删除任务台账。
- 父子同事务插入且序号严格覆盖 `1..N`；事务内检查同一 `created_by`、face、model、channel、请求摘要与数量。读到不一致报告内部故障，不猜测补行。新增字段先可空再加约束，测试旧单图、视频、管理查询及已有收据在迁移前后不变。存在批次或已验证员工单图时拒绝降级，以免丢失待执行请求或把本人任务退回历史查询路径。

#### 3.3.2 双面受理、预算与投递

1. `agent/server.py`、`workbench/server.py` 当前各有 `_media_task_create_op`。将图片共用受理入口收拢到 `src/tools_dofe/mcp/domains/yootun/` 下一个共享模块或现有可复用模块；保留 operation 前缀、审计域、视频 `robotId` 和各面授权差异。两面共享 `count` 注解与 `media_output.py` 的输出类型，不能靠两个复制粘贴的 schema 保持一致。
2. Workbench 图片创建权限与两面 `require_confirmation` 在幂等预占前。复用 `execute_idempotent_mutation`；它会先独立提交收据预占，不能误称预占与任务处于一个事务。只有已确认零写入的拒绝才能加入 `ACCEPTANCE_RETRIABLE_REJECTIONS`。增加冲突、处理中、预占后进程退出、成功后响应丢失测试；不通过清除未知收据解决重发。
3. `acceptance.py` 只解析一次请求：通道、白名单、模型组合、提示词、序列化体积都在预算和插入前验证。生成 `request_to_channel_body` 和脱敏视图。N=1 继续用原插入路径；N>1 共享验证结果。通道层不认识批次数量。
4. `budget.py` 的 `enforce_budget` 增 `units=1`；沿用 `media_day_bounds_utc` 与现有按日、按维度有序的 `pg_advisory_xact_lock`。在锁内按每个已启用维度判断 `accepted + units > limit`，相等可受理；全局 0 拒绝，员工与机器人 0 沿用未启用语义。用同一个受理时刻定位窗口并写 N 行，防跨零点分裂。预算查询和插入之间不能提交或放锁。视频仍为 1 单位，机器人视频配额逻辑不移入图片路径。
5. 受理事务一次写完父、子和成功收据；任一插入失败整批回滚，不能发布。现有 `acceptance.py::publish_created_task` 只读 `response.id`，不能把批次 ID 直接扔给单图 worker。批次提交后的回调用独立短会话按可信持久 ID 找到尚 `queued` 子行逐条投到现有队列；消息仅含 `task_id`，不能把图片或提示词放进消息。重放只可补投未认领项，投递丢失由现有对账器恢复。提交已成功但投递失败不能向用户保证未受理。
6. `results.py` 与 `projection.py` 分离单任务/批次严格投影；`media_output.py` 维护成功与错误联合，覆盖经 `safe_mcp_projection` 和 FastMCP 真正序列化后的字段。`policies.py` 仍为原读写策略，`registry.py` 不因加入可选参数而多注册工具。

#### 3.3.3 账号并发、排队和未知结果

**限流位置**：`runtime.py::run_media_generation_step` 在实际认领前调用 `repository.py` 的图片准入操作。首版按同一部署内共享 Ark 图片凭证的一组 worker 统一分桶，配置使用非秘密的账号别名；两面、不同员工、不同图片模型、单图与批次共享。同一账号多副本必须连接同一 PostgreSQL 锁域；若不同部署共享凭证但不共享锁域，先按部署分配互不超额的容量或集中调度，不能把各自限额都设为全额。不能按调用者、进程或批次分开计数，更不能用密钥值作桶名。其他系统也共用同一上游账号时需预留其占用，不能承诺控制此服务之外的流量。

```text
事务开始 → 锁定账号桶（PostgreSQL 事务级 advisory lock）
  → 按受理时间、批内序号、任务 ID 确定可派发的 queued 项
  → 统计本桶已认领且未结算的 running 图片（过租约先由对账处理）
  → 无空位：仍 queued，登记下次可派发时间，提交并结束本次消息
  → 有空位：按原 CAS 将本项 queued 改为 running 并写租约，提交
事务外 → 取本项快照和共享请求，验证载荷；不得持数据库锁等网络
  → mark_task_sent 成功并提交后才允许一次通道提交
  → 结算 CAS、用量、清理；提交后唤醒下一项，定期对账兜底
```

- Tools 的账号图片并发上限默认 **2**，配置可调，必须是正整数。用假通道分别验证默认值 2 与串行值 1；默认值不是火山实际配额。若账号还有限频，按实际已确认的时间窗和限额在同一分布式准入点限制启动速率；并发数不能替代速率约束。限流不能靠 worker 内 `sleep`、阻塞 HTTP handler 或瞬时循环重投。
- 无空位的行不能认领后退回 `queued`。可用新增 `dispatch_after` 或等价可持久扫描字段，不占用视频的 `next_poll_at`；`_reconcile_republish` 和主动唤醒都只处理到期行，带有界退避，进程重启可续。每次释放槽位后按队列顺序填满空位，消息乱序要能重新选到队首；重复投递在认领 CAS 收口。不能让闲置队首或一个大批次的失效消息永久堵塞后续任务。
- 现有仓库配置图片请求 180 秒、worker 软/硬限 200/230 秒、租约 300 秒、排队 600 秒，**并发 1 的四张必须验证最后一张的排队预算**。加载时按 `floor((4-1)/并发) × (max(硬限, 租约) + 2 × 对账周期)` 核算空队列启动场景。以 15 秒对账周期计，默认并发 2 要求排队预算至少 330 秒；改为并发 1 时须同时将排队预算调至至少 990 秒。已有积压、调度抖动与发布失败另测。配置不足时先调整受控参数或拒绝不可能完成的受理，不把四张打包成一个 230 秒 worker 作业。实际部署数值与 SLA 依测试环境回填。
- `mark_task_sent` 须在持有有效认领、未发送且仍 running 时单次成功；标记更新失败、过租约或被回收就不发 HTTP。发送标记与回收并发时基于锁内新值或带 `request_sent` 条件的 CAS 定类，不用扫描时旧值。禁止 SDK/HTTP 客户端对非幂等生成自动重试。队列超时只结算仍 queued 的行；运行租约失效且未发送沿用 `failed`，已标记发送则 `unknown`，不重发。迟到成功不得覆盖已结算终态。
- `channels/ark.py::normalize_outputs` 可以解析 `data[]`，不等于模型支持一次请求固定 N 张。批次子项与工作台单图预期各 1 张；空结果用已有空结果码，超出约定或畸形结果报告协议异常，若无法判定付费结果标 `unknown`，禁止自动补图。旧视频与单图调用方的合法返回保持原兼容范围。
- 结算与 `AIUsageEvent` 沿用 `runtime.py::_commit_with_usage` 的任务粒度、工具名、唯一性与异常策略；只在 CAS 胜者记录，不给父行记用量。预算按受理，不能把未知或失败推算成免费。成功、失败、排队超时、软限、租约回收和缺载荷等终态路径均要触发清理检查。
- 清理共享载荷时先序列化同批结算（统一锁顺序，先父再子），最后一项终态后同事务把父 `channel_request_json` 置空。对账额外扫描「无活动子项仍有共享载荷」修复崩溃残留。测试两个最后完成者同时提交、早失败后还有未认领项和对账并行，不能提前清除或永久泄露。无载荷时记录静态错误，不输出原始 body。

### 3.4 yootun-agent：插件装配与权限

1. 新包 `yootun/plugins/dsh-creative-workbench/`，以 `yootun/plugins/dsh-sysmgmt-workbench/package.json`、`tsconfig.json`、`tsdown.config.ts`、`vitest.config.ts`、`tests/client/verify-bundle-stylesheets.mjs` 为同目录结构参照，检查当前根编译规则；Host/Client 各有程序时按根规范拆面配置、根只作 solution。保留 ESM、`.ts` 导入、声明文件、`./client` 导出、样式注入与运行包检查。不要复制管理台业务依赖。
2. `yootun/packages/dsh-bundle-yootun/package.json` 加 `workspace:*`，`cordis.patch.yml` 在连接器与 access 就绪后的同级工作台区加入 `id: yootun-creative-workbench`、`name: '@yootun/dsh-creative-workbench'`；同步实际装配测试，按工作区命令更新锁文件，仅保留相关依赖变化。真组合检查 Host、Client 与侧栏只各注册一次。
3. `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` 在 `WorkbenchDomain` 与 `DOMAINS` 加 `image`，`WorkbenchCaller` 和 `CALLER_DOMAINS` 加 `'creative-workbench': ['image','media']`。不要给创作台 `hr`、`tos`、`video`，不要给现有 caller 放宽域。域门不能隔离同一域的管理工具，Host 只能从封闭 action 调指定 create/get，浏览器不传 MCP 名称；域通过但未广播仍返回 `workbench_tool_unavailable`。
4. `yootun/plugins/dsh-workbench-access/src/types.ts` 更新类型与运行时有序集合；自 `src/route.ts` 抽取可由 Host 调用的**严格解析**函数，在 `src/index.ts` 导出，沿用 `workbench-access` caller 调 `workbench_hr_access_my_workbenches`，不要从浏览器回传 employee 或让 Host HTTP 自调。保持原 `resolve` 路由对其他插件的兼容投影，创作台不把其错误降级的 `unrestricted` 当授权。核对 `src/client/service.ts` 的刷新、旧响应丢弃、撤销和同角色换员工通知。
5. `yootun/plugins/dsh-sysmgmt-workbench/src/route.ts` 校准枚举和 role create/update 的长度上限；查 `src/client/format.ts`、`locales.ts`、`RoleDialog.tsx`、`RolesPage.tsx`、`schema.ts` 的标签、顺序与读写。`MediaTasksPage.tsx`、`MediaTaskDetailDialog.tsx` 保持原单任务语义，只回归，不加入父批次计数。Tools 同步 `WORKBENCH_IDS`、`WORKBENCH_ORDER`、`HrWorkbenchId` 以及两个 `max_length`。
6. 新插件 `src/client/index.ts` 对照 `yootun/plugins/dsh-douyin-workbench/src/client/index.ts` 的 locale seat、`ctx.effect`、`whileAllowed`、`main` 与 `sidebar.panellist`。`PANEL_ID='creative-workbench'`、`WORKBENCH_ID='creative'`，沿已有最大顺位 54 后追加 `PANEL_ORDER=55`，和角色数组一致，不改原面板排序。保留本地化名称，保证同名不同 ID 不误注册。
7. 凭证切换、员工 ID 变化、明确撤权均使原授权代次失效。创建、读文件、删除、写入、轮询返回等每个敏感动作均须绑定发起时的员工与授权代次。严格复核后检查原票据仍有效，且复核结果与原员工、原代次一致；若复核发现换人，新票据仅供新身份发起的操作使用。结合连接器失效通知与有界刷新，按员工合并同时进行的授权解析，失联时暂停访问而不是回到共享目录。不跨凭证复用缓存或在新连接下继续上一员工的请求。停止后台下载与旧订阅，清空视图、内存草稿、对象 URL，不删除其磁盘作品；同一员工恢复授权后才续查。

### 3.5 Host：按文件交付与恢复

新包文件相对 `yootun/plugins/dsh-creative-workbench/`；下表按职责划分，避免把所有逻辑放进 `index.ts`。现有公共实现见 `yootun/packages/dsh-workbench-host-kit/src/route.ts`、`state-store.ts`、`task-registry.ts`，以及 `yootun/plugins/dsh-douyin-workbench/src/state.ts`、`lifecycle.ts`。

| 拟新增文件 | 责任与可测试接口 |
|---|---|
| `src/index.ts`、`src/lifecycle.ts` | `Config`、依赖注入、两个同源路由、授权失效、恢复和 dispose；实例持有所有 timer、controller、registry，不在模块顶层创建活动任务 |
| `src/catalog.ts`、`src/references.ts` | 只读模型目录、`resolveImageSpec`、比例表、参考图解析与大小验证。先收窄外部值，再构造不可变 spec，执行层不补默认值 |
| `src/route.ts`、`src/handlers.ts`、`src/errors.ts` | action 白名单、参数校验、身份/员工根解析、稳定错误码与二进制流；用户不可提供路径或上游地址 |
| `src/media.ts`、`src/projection.ts` | 仅创建和查询的 MCP 适配；解开 `structuredContent`，区分错误信封、正常任务失败和连接器异常；单图规范化与批次不变量校验 |
| `src/runs.ts`、`src/tracker.ts` | 意图去重、单飞跟踪、终态判定、逐槽触发保存、后台恢复、有限退避，时钟、调度和调用器可注入 |
| `src/store.ts`、`src/gallery.ts`、`src/files.ts` | 版本化读写、按根串行化、文件校验、缩略图、收藏、删除事务、缺件与崩溃恢复；和通道调用解耦 |

**创建流程**：Client 一次意图只生成一个随机 `intentId`；Host 先解析权限、模型和输入，再对有序引用内容摘要与完整有效设置做规范化摘要。不写原始 Base64。按员工根串行检查已知意图：相同摘要返回既有 run，不同摘要拒绝；新意图先写 `submitting`，初次登记失败时不能调用 Tools。将该意图映射成稳定 MCP 键，响应到达立即写 `remoteId`；不得为了等待图片让同源创建请求长期挂起。

**新旧端协商**：现有 `yootun/plugins/dsh-workbench-mcp/src/client.ts` 的广播缓存主要用于工具名称判定，同名工具可调用不等于支持 `count`。生产启用依赖 §3.9 的版本门禁；单张创建可省略 `count`。多张若返回单图快照或数量不符，先保全已返回的可信任务编号，标明「返回数量不符，请核实」，不发余下请求，不把未受理槽误判已扣费。`isError:true` 由连接器抛 `workbench_call_failed`，用 `yootun/plugins/dsh-workbench-mcp/src/errors.ts` 的 `serverErrorCodeOf` 提取稳定码；成功投影若同时有 `id/status/error`，按任务错误处理，不误判成 MCP 错误信封。

**响应丢失**：浏览器超时先用同一 `runId` 读 Host，不能因 `host_unreachable` 判定创建失败。Host 到 Tools 创建超时或重启只剩 `submitting` 且无 ID 时标 `submissionUnknown`，保留核实信息，禁止后台重发或凭相似提示词认领任务。首版没有按幂等键只读取回远端 ID 的工具；没有远端 ID 时只提示人工核实，不提供以创建操作冒充查询的按钮，不以保存全部敏感参考图换取自动重交。已知 ID 但本机持久化临时失败时优先重试**写入 ID**，向用户显示可用于核实的任务编号；不得再次受理。

**轮询与恢复**：用 `(身份代次,runId)` 保证 Host 每批至多一个 get 在途。上一轮 settle 后再定时，不能 `setInterval` 叠加。查询失败做有界退避与抖动，达到预算进 `paused` 并提供重新查询；查询本身不产生模型费用。新快照先检查 `id/kind/N`、索引、计数和单调终态，再按 `revision` 原子合并；不丢已保存、删除中及已删标记。首个成功槽立即启动保存，网络下载不得持根写锁或阻塞其他槽。Client 只短轮询本机 `run`，不可让每个标签页都向 Tools 查一次。前端离开停止 UI 定时器，不撤销远端已受理任务。

**重启/卸载**：先验证身份和本地版本，恢复删除意图与未完成文件事务，再对有 ID 且 `tracking/paused` 的批次恢复读；对 `settled` 但未保存的成功项重查同 ID 获取临时 URL。若远端输出已过期，只标未能保存。卸载先关入口、令代次无效、取消 timer 和网络，再等待 `createTaskRegistry().awaitSettled(disposeBudgetMs)`，最后释放文件锁及上游依赖；超预算写安全诊断，不留无限计时器，迟到 Promise 无权写入。连接器调用显式传 `AbortSignal`，不要假定 `createActionRoute` 已传入请求 signal。Host 关闭不等同于通道取消。

### 3.6 本机永久图库：写入、删除与修复

**目录与所有权**：按现有工作台 `stateRoot` 习惯，建议默认 `~/.dofe/dsh-yootun-creative-workbench/`，允许 Host `stateDir` 覆盖。员工子目录用稳定 employeeId 的规范化安全派生段，不用可改账号、显示名或模型密钥。生产与测试根分开，Linux/macOS 目录仅当前用户访问，文件按 `0600` 创建；Windows 按应用私有目录权限。服务端 ACL 不能代替本机权限，本机磁盘不声明具备额外加密能力。

```text
<stateDir>/employees/<内部安全段>/
  index.json                  # version、revision、runs、assets、待完成删除
  originals/<assetId>.<ext>   # 仅解码核验过的 PNG/JPEG 原字节
  thumbs/<assetId>.<ext>      # 可重建，不是唯一原件
  staging/                    # 同一文件系统的临时文件，绝不对外提供
```

- 首版复用 `runInRootQueue` 和 `atomicWriteJson`，同一员工根一次读改写，严禁锁内嵌套同根队列。队列只保证进程内串行；同根可能由 Web/桌面多进程打开，须先取得可验证的单写者锁或托管文件锁。不能证明单写时返回 `CREATIVE_STORE_BUSY`，不得强抢、覆盖或仅按时间删锁。索引只存元数据；列表分页，不用全量图片填充内存。新版本或不合法索引停止写，保留原件，不能捕获解析异常后当作空图库覆盖。
- **抓取**：仅解析由已验证的本人 get 返回的 `image` 输出。校验协议、批准的产物域、端口、地址范围和每跳重定向，不携带用户凭证，不允许任意代理；限制连接/读取时长、最大下载体积及解码像素，不能只信 Content-Length 或 MIME。链接有效期以 `expires_at` 为准，现有文档描述通常约 24 小时；无该值时不推定永久有效。敏感查询串不进日志、索引、页面或错误。受信域和解码组件须经目标打包环境确认，不随意添加原生依赖。
- **写入顺序**：按 `(runId,index)` 单飞，先持久登记稳定 `assetId` 与 `fetching`；流式写独占临时文件，校验签名、可解码、尺寸、摘要和格式后生成缩略图。回到根队列重读当前身份、版本与删除状态，再同卷原子移动原件和缩略图，最后原子写索引，成功后才回「已保存」。原图已就位但缩略图失败时保留原件并记可修复状态，不反复付费生成。文件和索引的多步写并非一个事务；写失败要能在启动时按预登记记录补齐，不得把半截文件暴露给页面。
- **读与修复**：启动先检查 `fetching`：有已校验原件则补缩略图和索引，否则在有效期内重取。缩略图丢失可重建，原图丢失不可拿缩略图冒充；显示「本机原图缺失」。陌生孤儿文件隔离并提示，不凭目录扫描自动入库。原件路径必须由内部 ID、已知扩展名和受控根构造；拒绝符号链接及越界，读和删都校验实际目标。磁盘满、无写权限、损坏索引、文件占用要分别可诊断。
- **收藏**：只改同一条元数据并递增版本。保存完成后才可收藏。写入失败还原显示，不能生成第二份文件。下载副本与图库生命周期独立。
- **删除顺序**：校验本人和二次确认 → 在根队列内记录 `DeleteIntent`，标 `deleting`，禁止新的读、收藏、修复和下载 → 取消同槽抓取并在锁外等句柄关闭 → 删除原图、缩略图和相关临时件 → 重入队列原子移除作品、收藏及其关联，保留运行中的批次已删序号 → 清除删除意图并回成功。已登记删除下的 `ENOENT` 按该件已删处理；其他失败保留 `deleting`，显示「文件删除未完成，可重试」，不假报成功。重启先续删再轮询；迟到保存须复核删除标记和版本，清理临时文件后退出。无有效记录的外来 ID 一律不借幂等语义透露存在性。
- **数据最小化**：本地只持久保存用户继续创作所需的提示词和参数、作品及恢复信息；参考图不另建永久副本。服务端现有脱敏请求和完整提示词与本机记录是两个保留范围。日志与指标仅记状态、耗时、张数、稳定码和非敏感关联号，不记录提示词正文、请求 body、图片、密钥、完整 URL、路径。删除本机作品不承诺擦除外部系统历史。

### 3.7 Client：从真实响应到画板

拟新增文件均在 `yootun/plugins/dsh-creative-workbench/src/client/`。实现顺序为读取器 → 流程 → 组件 → 布局；Host 和页面共享类型但不从客户端导入 Node 模块。参考 `yootun/plugins/dsh-sysmgmt-workbench/src/client/` 的 `api.ts`、`flows.ts`、`schema.ts`、`kit-styles.ts` 和 `workbench.module.css`，不复制跨业务的页面逻辑。

| 文件 | 对照 Demo | 要实现及禁止事项 |
|---|---|---|
| `api.ts`、`schema.ts` | 全部 | 引用 `yootun/packages/dsh-client-ui-kit/src/host-action.ts` 的 `createHostAction` 与 `HostActionError`；二进制另走同源 POST。对缺字段、坏日期、未知枚举、重复索引、越界游标显式报错，不默认成空列表 |
| `flows.ts`、`use-creative.ts` | F → A → B | 草稿、当前预览、当前提交、图库筛选分开存；按员工代次、请求序号、版本抑制迟到响应。React 重挂载只读状态，不在 effect 中创建任务；终态、卸载与换人释放 timer |
| `WorkbenchPage.tsx`、`RecentRuns.tsx` | A、F、G | 企业页面壳与标签、历史、初始态、紧凑历史浮层。最近批次来自本机索引，禁止直接渲染管理员全量列表 |
| `ImageComposer.tsx`、`ReferenceStrip.tsx` | A、F、H、I | 基础参数直达，单选按钮与键盘操作等价，折叠高级项；本地文件与图库引用统一有序，取消选择不改变草稿，解析时禁提交 |
| `ResultGrid.tsx`、`ImagePreview.tsx` | A、B | 仅以 `runId:index` 作槽位键；分别显示生成、保存与错误，不能把整批某一张的错误提升为全局失败；图片完整显示，缩放不改变内容 |
| `GalleryGrid.tsx`、`AssetDialog.tsx`、`DeleteAssetDialog.tsx` | C、D、E | 列表与选择参考图共用作品卡和分页，选择模式隐藏删除等冲突操作；详情和删除确认不叠加焦点陷阱；收藏按钮与开详情为并列按钮，禁止嵌套按钮 |
| `locales.ts`、`workbench.module.css`、`kit-styles.ts`、`WorkbenchIcon.tsx` | A–I | typed 中英键覆盖按钮、错误、无障碍名称、空态和动态数量，英文 sentence case。局部 CSS Module + 宿主主题，插入样式与注册有对应释放；入口只使用获准图标 |

**读取链必须实测**：将真实 `createActionRoute`/handler 的成功与失败响应经本地测试 transport 喂给真实 `api.ts → flows.ts → schema.ts → 组件`；只替换最外层网络、磁盘或时钟。不能让测试伪造一个永远 resolve 的 `api.ts` 遮住异常路径。覆盖 `structuredContent` 成功、`isError` 抛 `workbench_call_failed`、安全错误信封、HTTP 413、非 JSON、HTTP 200 业务错误、Host 超时和陈旧响应。遵循[企业 UI/UX 规范](../../plugin-ui-ux-standard.md) §8.5。

### 3.8 Agent 面：同一任务，不同入口

- Tools `src/tools_dofe/mcp/domains/yootun/agent/server.py` 的图片 create/get 说明及参数描述随正式契约更新：同一描述要四张用一次 `count:4`；多提示词不是此参数；默认一张。使用返回 ID 查询，`queued/running` 可含已有结果；终态按 §2.3 判断，未知或混合结果不可整批补发。提示有效期，不能声称自动进入本机图库；避免在模型工具描述中塞入 Workbench 内部术语、临时链接或完整 Base64 示例。
- `yootun/plugins/dsh-managed-mcp/src/guard.ts` 现有 `yootun_image_task_create` 属于 `task-write`，`yootun_media_task_get` 属于 `read`，分类仍只看名称。`src/index.ts::sessionGuard` 从 `packages/core/tools/src/contracts.ts` 的 `ToolExecution.arguments:unknown` 只读收窄**顶层** `count`，不改写入参，不把审批参数传给分类函数。验证正式 MCP 工具注册后的真实调用形态；字段缺省显示 1，非法值不能伪显示 1，拒绝或给出明确校验错误。
- `src/locales.ts` 在图片写入分支增中英文等价文案，例如「本次将生成 4 张图片，按受理张数占用额度，可能产生模型费用」。`reason` 继续英文，`displayReason` 中英成对。只展示必要数量与费用风险，不拼接完整请求。用户拒绝零调用；一次审批通过只放行本次一条 create，查询不反复审批。其他任务审批、普通工具委派、Workbench/Catalog 拒绝策略保持。
- 会话读到结果时按槽位说明成功、确定未成功、未知数量，不把暂时性查询错误解释成付费失败；新一次生成必须重新审批。新增模型可见说明及结果要能从既有会话记录重建，更新无密钥录制回放；不新增隐藏的会话注入、Session 事件或另一套审批卡。普通会话的工具参数/结果遵从现有持久化语义，**不能把工作台的 Base64 送入普通会话**，也不能承诺会话中主动提供的内容不进会话历史。
- 重点测试 `yootun/plugins/dsh-managed-mcp/tests/managed-mcp.test.ts` 和 `tests/fixture-agent-server.ts`，覆盖真实工具注册、审批、批准/拒绝、只读与多轮查询；假服务不能绕开 `tools/pre-execute`。旧客户端会动态看到新工具描述但可能只有通用费用提示；未满足数量审批要求前不得在生产提前开放批量。

### 3.9 发布前必须核实的条件与回退

| 条件 | 谁验证、怎样判定 | 未满足时 |
|---|---|---|
| 真实账号可用模型、图片并发和频率 | Tools/运维记录批准的非敏感限额、别名、其他共用流量、各 worker 一致配置；用假通道验证容量和超时关系 | 不按 4 个并发上线；限制批量受理，保留旧单图能力 |
| 真实网关体积、图片域及解码组件 | 测试环境走完整请求链，确认 §2.9 的最小限制、目标系统可安全解码缩略图、允许的下载来源和打包体积 | 不放开任意域；缺少安全解码支持时先确认依赖方案，不能跳过校验 |
| 身份与旧版 | 核对网关员工映射、Agent 数量与费用提示、§2.6 管理端升级确认、历史 get/list 调用方及管理员跨员工详情 | 不发新授权；若确属破坏变更则按仓规另定版本迁移并补升级说明 |
| 真实计费 | 需求方批准测试账号、张数、模型和费用上限；分别记录假通道与真通道结果 | 不调用真实 Ark；标「待验」，不把模拟结果当线上支持证明 |

部署顺序：先扩表和兼容读取 → 全部媒体 worker 与对账器升级并排空旧消费者 → 部署两面 API 和 HR 枚举、批量写默认关闭 → 测试环境放行并实测 → 发布新管理端、审批和创作台 → 核实 Agent 审批已提示数量与费用、管理员已完成 §2.6 升级确认，才对目标人群开放两面批量及 `creative` 授权。生产控制用 Tools 的显式受理配置或既有发布治理，仅阻断新 `N>1` 创建，不阻断已受理 ID 的 get、重放读取和结算；批量关闭时对新建返回 `MEDIA_BATCH_DISABLED`，按确定零副作用拒绝处理，错误映射见 §2.5；不能在查找旧收据前直接拦掉所有 N>1 请求。旧服务无 `count` 支持时不能自动去掉数量、循环下单或宣称支持。

回退顺序：关新批次受理并停止发新授权 → 保持 get、worker 和对账器直至活动项与共享载荷清零 → 保留兼容读、受理收据、归属与本机目录 → 必要时从 bundle 下线 UI。不能简单用旧 worker 处理引用父载荷的子任务；管理端回退到旧版时暂停角色编辑，恢复新版后再操作；不能删图库当回滚。若已产生新数据，使用前向修正或已验证的兼容版本；只有隔离空数据迁移测试才允许验证无损降级。

观察指标：分面受理批数、受理张数、按账号活动数、排队超时、拒绝码、重放数、重复消息、未知率、共享载荷残留、下载失败、保存失败、待删除数。不得有提示词、用户原图、原始网关身份、签名 URL、密钥或任意本地路径标签。跨员工越权、重复付费、已删复活、已保存原图丢失或错误冒充成功，立即停止放量并按验收单处置。

### 3.10 参考项目逐文件索引

只读参考本机 `dsh-image-gen` v0.13.0。路径与定位词同时提供，行号仅供此次检出定位；换版本以函数和相邻行为为准。参考的是任务组织和交互，不迁移其包依赖、源代码、视觉资源、私有主题、凭证配置或第三方通道实现。

| 完整绝对路径 | 阅读重点 | 本单采用与差异 |
|---|---|---|
| `/home/ubuntu/personal/projects/dsh-image-gen/docs/assets/readme/studio-workbench.webp` | Studio 整体结构 | 参考三栏关系；最终看 A、F |
| `/home/ubuntu/personal/projects/dsh-image-gen/docs/assets/readme/studio.webp` | 生成工作流 | 对照单图预览和动作顺序，不复刻样式 |
| `/home/ubuntu/personal/projects/dsh-image-gen/docs/assets/readme/studio-ref.webp` | 参考图交互 | 对照参考条，选中即参与生成 |
| `/home/ubuntu/personal/projects/dsh-image-gen/docs/assets/readme/gallery-management.webp` | 作品浏览和管理 | 对照 C、D、E，不迁移其他模式 |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/client/index.tsx` | 约 453 行，入口与面板生命周期 | 改用企业注册和 `whileAllowed` |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/client/gallery-view.tsx` | 各视图的切换、选中和回到 Studio | 只保留工作台和图库 |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/client/studio-view.tsx` | 约 1074 行继续创作、1224 行 `fileToBase64` 与附件引用、1309 行提交 | 只在提交阶段处理本地字节，图库改用员工内 `assetId` |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/client/studio-session.ts` | 跨组件生命周期的内存状态、约 617 行保存相关逻辑 | 草稿在 Client，持久任务与落盘归 Host，不能依赖页面常驻 |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/client/studio-style.ts` | 三栏比例、操作密度和预览区域 | 仅阅读空间关系，CSS 依据 §1.6 |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/client/gallery-card.tsx` | 单卡选中与操作 | 收藏与打开详情分开，提供键盘路径 |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/client/gallery-store.ts` | 图库状态、作品变更 | 持久事实以 Host 索引为准，不把浏览器存储当永久图库 |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/client/gallery-thumbs.ts` | 缩略图调度 | 对照懒加载和回收，正式缩略图由 Host 重建 |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/client/gallery-media.ts` | 图片显示与媒体处理 | 替换为本人同源二进制读取 |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/studio-route.ts` | 约 127 行，请求入口与校验 | 替换为企业 `createActionRoute` |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/studio.ts` | 约 457–518 行单图与 `runPool(tasks, 2)`；约 811 行 `readStudioReference` | 原版区分本地 Base64 与已保存 attachment；不照搬进程池和直连上游 |
| `/home/ubuntu/personal/projects/dsh-image-gen/src/index.ts` | 约 716 行 `generate_images` 的对话批量 | 原版多提示词流程不等于本单 `count`；本单复用现有 Agent MCP |

## 4. 状态回填

2026-12-19：用户确认重新部署后 GPT 和 Seedream 均能正常生图，已反馈的创作台问题已修复。见[部署后验收](../../1218/creative-workbench-acceptance.md)。以下早期记录保留各阶段当时的验收范围。

2026-12-16：W4 本地验收通过。创作台入口、角色授权、员工切换、会话图片审批和无密钥回放的证据见[验收单 §8.6](creative-workbench-acceptance.md#86-主仓权限装配与审批复验2026-12-16)。本机四槽保存、重启读取、收藏和删除已通过[客户端与本机服务联调](creative-workbench-acceptance.md#818-客户端读取器与本机-host-联调2026-12-16)。W6 已完成[页面与本机服务联调](creative-workbench-acceptance.md#822-完整页面与本机服务联调2026-12-16)，批量尚未开放。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-15 | `feat/creative-workbench` | 基于 `main` 的文档、独立验收单与 UI Demo 基线 |
| W0 · Tools 契约冻结 | 2026-12-15 | `feat/creative-workbench` | 正式契约 §4.8.1、§4.10.1；员工账号与来源校验、历史查询和管理列表兼容、账号并发默认 2。见[开发前基线](creative-workbench-acceptance.md#81-开发前基线2026-12-15)，尚未上线 |
| W1 · Tools 数据层 | 2026-12-15 | `feat/creative-workbench` | 原图片版 0104 已应用，原任务和收据摘要一致。2026-12-17 本机已补齐报表列并升级至 0105。T01–T05、P02/P03 的数据与编排部分已通过；[迁移、受理及查询复验](creative-workbench-acceptance.md#82-数据层复验2026-12-15) |
| W2 · Tools 执行层 | 2026-12-16 | `feat/creative-workbench` | 两面图片入口、员工权限、按账号调度、结算与对账已验收。见[角色与迁移链](creative-workbench-acceptance.md#83-角色与迁移链复验2026-12-16)及[执行层证据](creative-workbench-acceptance.md#84-双面入口与执行层复验2026-12-16)。批量默认关闭，尚未部署 |
| tools 合入 `yootun` | 2026-12-18 | `yootun` | 创作台图片创建和按原意图找回已推送 |
| docker-helm 部署测试环境 | 2026-12-18 | `master` | 用户确认 Tools API 与媒体 Worker 已加载生图密钥，数据库迁移完成 |
| yootun-agent 合入 `main` | 2026-12-18 | `main` | 已推送创作台与异常任务找回修复，次日用户复验通过 |
| 发版 | 待办 | 待定 | 回填版本、放量范围、真机和回退结论 |

## 5. 验收

### 5.1 开发侧自动验收

- [ ] 按[独立验收单](creative-workbench-acceptance.md)执行 K、T、P、H、A；保留两面 `tools/list`、真实 Host 响应读取、PostgreSQL 竞争、预算和恢复证据。
- [ ] 完成受影响企业包测试、构建、测试类型检查、自检、样式与运行包检查，更新并回放无密钥 Agent 样例；实际运行命令逐项记录。
- [ ] 测试环境执行 D 组；按三仓实链联调，不以静态原型和单层 mock 代替。由主执行者直接验收，不另派 review 子代理；问题交原开发方修正并复验。

### 5.2 真机验收（需求方执行）

- [ ] 按 U 组从新建、1–4 张、参考图、切页恢复走到收藏、继续创作、过期后查看、删除和重启；对照 A–I。
- [ ] 按 V 组验证明暗、窄宽、键盘、切换员工与系统管理；回归视频号、小红书、抖音等原入口，确认 Agent 创建需审批且查询免审批。
- [ ] 获批后完成最小真通道核验，记录真实调用数、实际结果和水印；未获批保持待验。关闭阻断项后再回填 §4，未运行不得写通过。
