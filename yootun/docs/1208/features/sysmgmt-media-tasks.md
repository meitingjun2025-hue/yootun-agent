# sysmgmt-媒体任务只读列表 实施单

状态：B1 / B2 / B3 已验收，待用户合入、真机验证与 CI 部署 ｜ 创建：2026-12-08 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md) ｜ UI demo：[浅色](assets/sysmgmt-media-tasks/ui-demo-light.png)、[深色](assets/sysmgmt-media-tasks/ui-demo-dark.png) ｜ tools 分支：`feat/media-task-get-request`（本地已提交，未推送） ｜ yootun-agent 分支：`feat/sysmgmt-media-tasks`（本地 7 个提交，未推送）

本单在 yootun-agent「系统管理」工作台新增第 4 个页签「媒体任务」，以只读列表展示 `media_generation_tasks` 的业务安全投影；列表以状态为第一信息，完整请求参数、返回参数、产物与错误信息放到详情弹窗。列表与摘要复用 tools.dofe.ai 已有的 `workbench_media_tasks_list` / `workbench_media_tasks_summary`；详情复用 `workbench_media_task_get`，并在 tools 侧做一次**兼容性契约增量**：`*_media_task_get` 出参新增 `request`（脱敏留档视图）与 `prompt`（完整提示词），否则详情页只能看到返回参数与 100 字提示词预览。

本文是实施智能体（Codex 子智能体）的唯一技术依据：按 §0.2 的工单顺序逐单实施，每单有文件清单、接口冻结、完成定义与验证命令。**本文未覆盖的事实以源码为准**：Host 路由范式读 `yootun/plugins/dsh-sysmgmt-workbench/src/{route,handlers,errors,index}.ts`，client 范式读其 `src/client/*`，kit 组件 props 读 `yootun/packages/dsh-client-ui-kit/src/*.tsx`，官方原子控件读 `packages/client/ui-primitives/src/client/*.tsx`，tools 范式读 `src/tools_dofe/services/media_generation/*` 与 `mcp/domains/yootun/{workbench,agent}/server.py`。实施中发现本文与源码不符，以源码为准并在交付报告「与实施单的偏差」一节列出，不自行发明约定。

## 0. 阅读指引与实施顺序

### 0.1 读者 → 必读

| 读者 | 必读 |
|---|---|
| tools 实施者（B1） | §1、§2、§4、§6.1、§7.1、§9.1 |
| yootun-agent 白名单实施者（B2-1） | §1、§2、§5.1、§6.3、§7.2 |
| yootun-agent Host 实施者（B2-2） | §1、§2、§5.2–5.4、§6.3、§7.2 |
| yootun-agent client 实施者（B2-3） | §1、§2、§3、§5.5–5.14、§6.3、§7.2、§9 |
| 验收人 | §7、§9、§10 全部 |

### 0.2 工单顺序（每单独立可交付、可验证；按序推进，前一单先定义完成）

| 工单 | 仓 / 分支 | 产出 | 完成定义 | 验证命令 |
|---|---|---|---|---|
| B1 | tools `feat/media-task-get-request` | `MediaTaskGetResult` 新增 `request` / `prompt`、投影、两面工具描述、契约文档、测试 | 定向 pytest 通过；两面 outputSchema 一致；`channel_request_json` 零出参 | `uv run pytest tests/media_generation tests/yootun/test_media_generation_tools.py tests/yootun/test_media_generation_workbench.py -q` |
| B2-1 | yootun-agent `feat/sysmgmt-media-tasks` | `dsh-workbench-mcp` 白名单新增 `media` 域 | 包 `test` + `build` 通过 | `pnpm --filter @yootun/dsh-workbench-mcp test && pnpm --filter @yootun/dsh-workbench-mcp build` |
| B2-2 | yootun-agent | `dsh-sysmgmt-workbench` Host 三 action + 错误码 + 测试 | `host.test.ts` 通过；包 `build` 通过 | `pnpm --filter @yootun/dsh-sysmgmt-workbench test && pnpm --filter @yootun/dsh-sysmgmt-workbench build` |
| B2-3 | yootun-agent | 第 4 个页签、列表、摘要、详情弹窗、locale、测试 | client 测试通过；bundle 样式校验通过；§9.3 由用户真机通过 | 同上 + `node tests/client/verify-bundle-stylesheets.mjs` |
| B3 | 三仓 | 本地联调 | §9.2 联调清单通过 | 按 §9.2 |
| B4 | 三仓 | 合入、部署、发版 | §9.4 完成定义 | 按 §8 |

### 0.3 全局不变式（违反即返工）

1. **只读**：本页不提供新增、编辑、删除、重试、取消、转存入口；不调用任何 `*_task_create` / 写工具。
2. **敏感列零出参**：`channel_request_json` 永不出现在任何投影、列表、详情、日志、审计、收据或错误文案中；`request` 只使用 `request_json` 的脱敏留档视图。
3. **不直连远端**：client 只访问同源 Host 路由；不在页面内自动加载产物 / 参考图预签名 URL（只提供用户主动打开的链接）；不读 `MODELS_API_KEY`、Cookie、storage_state 或本地路径。
4. **状态不丢精度**：列表与详情同时展示精确七态与「请求中 / 处理完成 / 处理失败 / 已结束」分组；状态颜色不作为唯一信息，必须伴随文本 label。
5. **失败可降级**：tools 未部署 `request` / `prompt` 时，详情页显示「服务端未提供完整请求参数」并保留返回参数与产物，不白屏、不报假成功。
6. **既有三页零回归**：员工 / 角色 / 机器人绑定三页的 action、reducer、测试不改行为；第 4 页的加载不阻塞前三页。
7. **文案 locale-owned**：所有新增文案进 `yootun.sysmgmtWorkbench` 的 zh / en 字典；zh 为键集事实源，en 全量同步，占位符一致。
8. **类型安全**：不新增 `as unknown`；schema 读取器沿用现有 `recordOf / textOf / numberOf / arrayOf` 防御读；测试类型门禁按 `yootun/scripts/typecheck-tests.mjs`。
9. **测试文件命名按行为**：不使用 `d2`、`p3`、`w4` 等实施单编号作测试文件名；新增测试文件必须接入包 `test` 脚本。
10. **不推送、不合入**：按用户 2026-12-08 后续指令，每个阶段验收通过后在特性分支本地提交（只 commit）；推送、合入、真机验证与 CI 部署由用户安排。

## 1. 范围

### 1.1 已定决策（2026-12-08 与需求方确认）

- 在「系统管理」工作台新增第 4 个页签「媒体任务」，只读。
- 列表展示主要信息，**状态是第一信息**：请求中、处理完成、处理失败是核心分类，同时保留精确七态。
- 请求参数、返回参数、产物、错误信息放到**详情页**展示；列表不放完整请求 / 返回 JSON。
- 整体方案复用 tools 现有 Workbench 只读工具，不新增 tools 工具；详情需要的请求参数通过 `*_media_task_get` 的兼容性出参增量获得。
- UI 使用现有仓库 UX / 视觉规范（官方底盘 + yootun kit + 插件场景层），不引入 Tailwind、全局 CSS 或 `!important`。

### 1.2 侦察事实（决定方案形态；实施前无需重读）

| 事实 | 证据 | 对方案的影响 |
|---|---|---|
| 系统管理工作台当前 3 个页签：员工信息 / 角色管理 / 机器人绑定 | `dsh-sysmgmt-workbench/src/client/workbench-ui.ts` 的 `TabValue`、`tabItems` | 新增第 4 个 `media` tab；`TabValue`、`tabItems`、页面渲染、页头主操作都要改 |
| 当前 9 个 action：8 个 HR + 1 个 IM 绑定列表 | `src/route.ts` 的 `ACTION_SCHEMAS` / `ACTION_TOOL_MAP` | 新增 3 个 media action；action 总数 9 → 12 |
| caller `sysmgmt-workbench` 当前只放行 `hr` / `im` | `dsh-workbench-mcp/src/whitelist.ts` 的 `CALLER_DOMAINS` | 必须新增 `media` 域并给该 caller 放行，否则工具在到达 MCP 前被拒 |
| tools 已有 `workbench_media_tasks_list` / `workbench_media_tasks_summary` / `workbench_media_task_get` | `mcp/domains/yootun/workbench/server.py`、`docs/1116/yootun-mcp.md` §4.8 | 列表 / 摘要零 tools 改动；详情复用 `get` |
| `MediaTaskGetResult` 当前只有 `id / channel / kind / status / channel_status / created_at / updated_at / outputs / result / error` | `services/media_generation/results.py` | 详情要展示请求参数，必须新增 `request` / `prompt` |
| `project_task_get` 文档字符串写明「不回显请求体」 | `services/media_generation/projection.py` | 新增 `request` 是显式契约变更，必须更新投影注释、契约文档与测试，不能悄悄加字段 |
| 表 32 列；`channel_request_json` 是发往通道的请求体原文，明确禁止任何投影 / 列表 / 日志 / 审计 / 收据输出 | `models/entities.py` 的 `MediaGenerationTaskRecord`、1205 实施单 §6.1 / §18 | 列表 / 详情只使用 `request_json` 脱敏留档视图；`channel_request_json` 永不读取 |
| CI 样本 8 条：1 条 `failed`、7 条 `succeeded`；全部 `channel=ark`、`face=agent`、同一 `created_by` | 附件 `public.media_generation_tasks.txt` | demo 用 8 条脱敏样本；UI 必须覆盖 `failed` 的错误码与 `succeeded` 的产物 / usage |
| 图片 `request_json` 为 `{size, model, prompt, watermark}`；视频为 `{model, ratio, content[]（text + reference_image）, duration, resolution, generate_audio}` | 附件完整记录 1、5、8 | 详情的「请求参数」不能写死图片形态；用结构化摘要 + `JsonTree` 原文兜底 |
| 图片 `response_json` 为 `{data[{url,size,background,output_format}], model, usage, created}`；视频为 `{id, seed, draft, model, ratio, usage, status, content{video_url}, duration, priority, created_at, resolution, updated_at, service_tier, output_format, generate_audio, framespersecond, execution_expires_after}` | 附件完整记录 2、5、8 | 「返回参数」用 `JsonTree` 展示原始响应；同时把 `outputs[]` 做成人类可读的产物卡片 |
| `outputs_json` 七键恒出现：`type / url / expires_at / size / width / height / format` | `MediaOutput` 模型 | 产物卡片按七键展示；URL 24 小时失效，需显示有效期与失效提示 |
| `request_json` 里的参考图 `image_url.url` 是预签名地址，可能已失效 | 附件记录 5、8 的 `content[]` | 详情只以文本 / 链接展示，不自动加载；标注「可能已失效」 |
| `created_at` / `updated_at` 投影为 UTC aware；CI 样本为 `+08:00` | `projection._aware_utc`、附件 | client 统一按 Asia/Shanghai 展示 `YYYY-MM-DD HH:mm:ss`；原始 ISO 放 `title` |
| `thumbnail_url` 是预签名 URL，24 小时失效 | 列表项模型与工具描述 | 列表不内联加载缩略图（避免浏览器直连对象存储），用类型图标占位；详情提供用户主动打开的产物链接 |

### 1.3 做与不做

**做**：

- tools：`MediaTaskGetResult` 新增 `request` / `prompt`；投影输出；两面工具描述与契约文档同步；测试覆盖。
- yootun-agent：`dsh-workbench-mcp` 新增 `media` 域并放行 `sysmgmt-workbench`；`dsh-sysmgmt-workbench` 新增 3 个 action、第 4 个页签、列表 / 摘要 / 详情弹窗、locale、CSS、测试。
- UI：6 张 KPI、筛选条（创建人精确搜索 + 类型 + 状态）、服务端分页表格、状态 Tag + 分组文案、详情弹窗（基本信息 / 请求参数 / 返回参数 / 产物 / 错误信息）。
- 文档：本实施单、1208 索引行、UI demo PNG。

**不做**：

- 不新增 / 编辑 / 删除 / 重试 / 取消 / 转存任务；不调用 `workbench_image_task_create` / `workbench_video_task_create`。
- 不新增 tools 工具；不改 registry / policies / taxonomy / 计数锁；不改 docker-helm。
- 不在 tools 侧给 media list / summary / get 加 `require_sysmgmt`（见 §10.1 权限边界）。
- 不做 prompt / 任务 ID 模糊搜索：现有 `workbench_media_tasks_list` 只支持 `created_by` 精确筛选；如要做，需要 tools 新增查询参数，另立实施单。
- 不做图表 / 趋势 / 助手 Dock；本页是只读台账，KPI + 表格 + 详情足够。
- 不在列表内联加载缩略图或产物；不自动加载参考图。
- 不改既有员工 / 角色 / 机器人绑定三页的行为与测试断言（只做必要的 tab 数量 / 顺序更新）。

### 1.4 用户可见变化与回退

**用户可见变化**：

- 系统管理工作台出现第 4 个页签「媒体任务」，排在「机器人绑定」之后。
- 页签内顶部 6 张 KPI：任务总数、请求中、处理完成、处理失败、其他结束、今日已计费。
- 筛选条：创建人精确搜索、类型（全部 / 图片 / 视频）、状态（全部 + 七态，按「请求中 / 处理完成 / 处理失败 / 已结束」分组标注）。
- 表格列：产物类型、任务 ID、类型、模型、状态（Tag + 分组）、创建人、创建时间、错误码、操作「详情」。
- 点「详情」打开 720px 只读弹窗：基本信息、请求参数（完整提示词 + 结构化摘要 + JSON 原文）、返回参数（JSON 原文）、产物卡片（链接 + 有效期）、错误信息。
- 加载 / 空 / 错误 / 重试四态；浅 / 深主题；640 / 880 / 1120 三档容器；键盘可达。

**回退**：

- yootun-agent 回退：移除第 4 个 tab 与 3 个 action 的注册即可恢复 3 页；Host 路由对未知 action 返回 `SYSMGMT_ROUTE_UNKNOWN_ACTION`，不影响既有页。
- tools 回退：`request` / `prompt` 是出参新增字段，回退后旧 client 仍可读取 `result` / `outputs`；新 client 在字段缺失时走降级提示，不白屏。
- 数据回退：本页只读，不产生数据变更，无需数据回滚。

## 2. 契约增量

### 2.1 命名与面

| 面 | 工具 / action | 读 / 写 | 入参 | 出参 | 错误码 | 进普通会话 |
|---|---|---|---|---|---|---|
| Workbench | `workbench_media_tasks_list`（复用） | 读 | `channel? / kind? / status? / created_by? / limit=20 / offset=0` | `{total, items[]}` | `VALIDATION_ERROR` | 否 |
| Workbench | `workbench_media_tasks_summary`（复用） | 读 | `channel? / kind? / created_by?` | `{total, counts{七态}, today_charged_requests}` | `VALIDATION_ERROR` | 否 |
| Workbench | `workbench_media_task_get`（复用 + 出参增量） | 读 | `id` | `{id, channel, kind, status, channel_status, created_at, updated_at, outputs[], result, request, prompt, error?}` | `MEDIA_TASK_NOT_FOUND` / `VALIDATION_ERROR` | 否 |
| Host | `media.list`（新增） | 读 | `kind? / status? / createdBy? / limit? / offset?` | 同 `workbench_media_tasks_list` | 同上 | — |
| Host | `media.summary`（新增） | 读 | `kind? / createdBy?` | 同 `workbench_media_tasks_summary` | 同上 | — |
| Host | `media.get`（新增） | 读 | `id` | 同 `workbench_media_task_get` | 同上 | — |

**无新增 tools 工具**；`*_media_task_get` 是**加返回字段的兼容变更**。工具清单、计数锁、`WORKBENCH_TOOLS`、`service_taxonomy.json`、`policies.py` 均不改。

### 2.2 tools：`*_media_task_get` 出参新增 `request` / `prompt`

**模型**（`src/tools_dofe/services/media_generation/results.py` 的 `MediaTaskGetResult`）：

```python
class MediaTaskGetResult(_StrictModel):
    id: str
    channel: str
    kind: str
    status: TaskStatus
    channel_status: str | None = None
    created_at: datetime
    updated_at: datetime
    outputs: list[MediaOutput] = Field(default_factory=list)
    result: dict[str, Any] | None = None
    # 1208 sysmgmt 媒体任务详情增量：request 为 request_json 的脱敏留档视图，
    # 绝不包含 channel_request_json；prompt 为通道适配层解析出的完整提示词。
    request: dict[str, Any] = Field(default_factory=dict)
    prompt: str = ""
    error: MediaTaskError | None = None
```

**投影**（`services/media_generation/projection.py` 的 `project_task_get`）：

```python
request_view = _request_view(record)          # request_json；非 dict 收敛为 {}
prompt_text = channel_request_prompt(record.channel, request_view, record.kind)
result = MediaTaskGetResult(
    ...,
    request=request_view,
    prompt=prompt_text if isinstance(prompt_text, str) else "",
    ...
)
```

**约束**：

- `request` 只能来自 `record.request_json`；不得读取、拼接或回显 `record.channel_request_json`。
- `prompt` 使用通道适配层 `channel_request_prompt`，与列表项 `prompt_preview` 同一解释权；取不到返回空串，不抛异常。
- `request` 是输出侧的自由 dict（与 `result` 同类的登记例外，见 §4.4）；输入边界仍然 `extra="forbid"`。
- 序列化顺序：`request` / `prompt` 放在 `result` 之后、`error` 之前；`error` 为 `None` 时仍按既有 serializer 不输出键。
- 两面共用同一模型，`yootun_media_task_get` 与 `workbench_media_task_get` 的 outputSchema 必须完全一致（AC-A09）。

**兼容性**：

- 旧 client 忽略新增字段，行为不变。
- 新 client 在字段缺失（旧 tools 版本）时走降级：`request` 为空对象、`prompt` 为空串，详情页显示「服务端未提供完整请求参数」，仍展示 `result` / `outputs` / `error`。

### 2.3 yootun-agent Host action：`media.list` / `media.summary` / `media.get`

| action | 入参 schema | 必填 | 工具绑定 | handler 映射 |
|---|---|---|---|---|
| `media.list` | `kind?`（枚举 image/video）、`status?`（枚举七态）、`createdBy?`（≤128）、`limit?`（1–100）、`offset?`（≥0） | 无 | `media` / `workbench_media_tasks_list` | `createdBy → created_by`；其余原样 |
| `media.summary` | `kind?`（枚举）、`createdBy?`（≤128） | 无 | `media` / `workbench_media_tasks_summary` | `createdBy → created_by`；其余原样 |
| `media.get` | `id`（1–64） | `id` | `media` / `workbench_media_task_get` | 原样 |

**载荷形态**：沿用本插件既有约定——Host handler 返回 `{ status: 'ready', data: <工具 structuredContent> }`，client `payloadOf` 解包 `data` 后交给 schema 读取器。错误沿用 `SysmgmtError` + 稳定码白名单；新增 `MEDIA_TASK_NOT_FOUND` 到 `SERVER_SYSMGMT_ERROR_CODES`，其余媒体任务级错误码只在详情的 `error` 对象里原样展示，不进入 Host 错误码表。

### 2.4 契约文档对齐

| 文档 | 位置 | 改动 | 必改 |
|---|---|---|---|
| tools `docs/1116/yootun-mcp.md` | §4.8 媒体生成域 | `*_media_task_get` 出参说明新增 `request` / `prompt`；「与本文既有条款的登记差异」第 1 条补充 `request` 是输出侧自由 dict 的例外；明确 `channel_request_json` 永不出参 | 是 |
| yootun-agent | 本实施单 §2 | 冻结 Host action 名、入参、工具绑定、载荷形态 | 是 |
| yootun-agent | `yootun/docs/1208/00-overview.md` | 登记本单索引行 | 是 |

## 3. UI 参考

### 3.1 页面结构

```text
PluginPageShell
├─ PluginHeader：系统管理 / 同步状态 / 无主操作（媒体页签）
├─ SegmentedTabs：员工信息 | 角色管理 | 机器人绑定 | 媒体任务
└─ tabpanel（media）
   ├─ KpiRow（6 张）
   │  ├─ 任务总数
   │  ├─ 请求中（queued + running）
   │  ├─ 处理完成（succeeded）
   │  ├─ 处理失败（failed）
   │  ├─ 其他结束（cancelled + expired + unknown）
   │  └─ 今日已计费（today_charged_requests，UTC 日）
   └─ DataCard「媒体任务」
      ├─ 标题行：标题 + 说明 + 刷新（ghost sm）
      ├─ FilterBar：创建人精确搜索 + 类型 FilterMenu + 状态 FilterMenu + chips
      ├─ 表格：产物类型 | 任务 ID | 类型 | 模型 | 状态 | 创建人 | 创建时间 | 错误码 | 操作
      ├─ DataState：loading / empty / error（Retry）
      └─ Pager：共 N 条 · 第 x / y 页 · 上一页 / 下一页
```

**详情弹窗**（官方 `Modal`，宽 720px）：

```text
Modal「生成任务详情」
├─ 说明：只读查看；产物链接自生成起 24 小时失效
├─ 基本信息：任务 ID、类型、模型、状态、通道状态、创建人、创建时间、更新时间
├─ 请求参数
│  ├─ 提示词（完整文本，pre-wrap，可滚动）
│  ├─ 结构化摘要（图片：size / watermark；视频：ratio / duration / resolution / generate_audio）
│  └─ 请求原文（JsonTree；参考图 URL 仅文本，不自动加载）
├─ 返回参数
│  ├─ 返回原文（JsonTree；未出结果时「尚未返回」）
│  └─ 产物卡片（type / format / size / width×height / 有效期 / 打开链接）
├─ 错误信息（仅 error 非空）：code / message / 通道错误码 / 是否可重试
└─ 页脚：复制任务 ID（outline sm） | 关闭（secondary）
```

### 3.2 规格表

| 区域 | 规格 | 依据 |
|---|---|---|
| 页签 | 第 4 个，`value='media'`，`id='sysmgmt-tab-media'`，`panelId='sysmgmt-panel-body'`；与既有三页共用同一 tabpanel | UI 规范 §2.2 |
| 页头 | 高 52px；标题 16/500；媒体页签无主操作；状态行沿用既有 `StateDot` | `plugin-header.module.css` |
| KPI | 6 张；数值 22/500 tabular；标签 13；`mediaKpiGrid` 6 列（≥1120）/ 3 列（880–1119）/ 2 列（640–879） | `kpi-card.module.css`、§三 |
| 卡片 | R20、`--dsw-alias-bg-layer-2`、padding 16px；标题 13/500；说明 12 | `data-card.module.css` |
| 筛选 | 控件高 28/36px；搜索 220px（窄容器 100%）；chips 28px（窄容器 44px 触达） | `filter-bar.module.css` |
| 表格 | 表头 32px / 12-500；行 40px / 13；首列左对齐，数字右对齐 tabular；操作列固定宽度 | `workbench.module.css`、§三 |
| 状态 | Tag（exact 七态）+ 次级分组文案；颜色映射见 §3.3；颜色不是唯一信息 | §4.6 |
| 详情 | `Modal` 720px；内容区 `max-height: min(72vh, 720px)` 内滚动；分区 16px；`JsonTree` 最大高 280px 内滚动 | §4.7 |
| 时间 | `YYYY-MM-DD HH:mm:ss`（Asia/Shanghai）；原始 ISO 放 `title`；无效值 `—` | 本单 §5.7 |
| 产物 | 不内联加载；详情卡片给「打开」链接；`expires_at` 早于当前时间显示「可能已失效」 | 本单 §1.3、§10.1 |
| 响应式 | 640 / 880 / 1120 三档；表格横滚只在 `.tableWrap` 内；筛选折行；操作列在窄容器收敛为「详情」单按钮 | §2.3、§三 |

### 3.3 状态分组与展示规则

| 精确状态 | zh | en | 分组 | Tag tone | 说明 |
|---|---|---|---|---|---|
| `queued` | 排队中 | Queued | 请求中 | `neutral` | 已受理，待 worker 认领 |
| `running` | 生成中 | Running | 请求中 | `info` | 图片调用通道中；视频已提交等待终态 |
| `succeeded` | 成功 | Succeeded | 处理完成 | `success` | 产物在 `outputs[].url` |
| `failed` | 失败 | Failed | 处理失败 | `danger` | 失败终态；`error` 给稳定码 |
| `cancelled` | 已取消 | Cancelled | 已结束 | `neutral` | 通道报告任务已取消 |
| `expired` | 已过期 | Expired | 已结束 | `warning` | 通道报告过期或不认识该任务 id |
| `unknown` | 结果未知 | Unknown | 已结束 | `warning` | 可能已计费；服务端不自动重发 |

**状态单元格**：第一行 `Tag`（精确状态），第二行 12px 次级分组文案（「请求中 / 处理完成 / 处理失败 / 已结束」）。这样用户先看到「请求中 / 处理完成 / 处理失败」，同时不丢精确状态。

**状态筛选**：`FilterMenu` 的选项按分组标注，例如「请求中 · 排队中」「请求中 · 生成中」「处理完成 · 成功」「处理失败 · 失败」「已结束 · 已取消」；`selectedId` 仍是精确状态值，服务端按精确状态过滤。

**KPI 口径**：摘要工具不支持 `status` 过滤，KPI 只按当前 `kind` / `createdBy` 统计；状态筛选只作用于列表。卡片 footnote 写明这一点，避免误读。

### 3.4 详情弹窗结构

| 分区 | 内容 | 数据来源 | 空 / 失败 |
|---|---|---|---|
| 基本信息 | 任务 ID、类型、模型、状态、通道状态、创建人、创建时间、更新时间 | 列表行 + `media.get` | `model` / `createdBy` 取列表行；缺失显示 `—` |
| 请求参数 | 完整提示词；结构化摘要；`request` 的 `JsonTree` | `media.get.request` / `.prompt` | `request` 为空且 `prompt` 为空 → 「服务端未提供完整请求参数」 |
| 返回参数 | `result` 的 `JsonTree`；产物卡片 | `media.get.result` / `.outputs` | `result === null` → 「尚未返回」；`outputs` 空 → 「暂无产物」 |
| 错误信息 | `code` / `message` / `channel_code` / `retryable` | `media.get.error` | `error` 缺失 → 分区不渲染 |

**产物卡片**：

- 展示 `type`、`format`、`size`、`width × height`、`expires_at`（本地时间）。
- `url` 以 `<a href target="_blank" rel="noreferrer">` 呈现「打开」；不使用 `<img>` / `<video>` 自动加载。
- `expires_at` 早于当前时间 → 附加 warning Tag「可能已失效」；链接仍可点，由用户决定。

**请求参数结构化摘要**：

- 图片：`model`、`size`、`watermark`；参考素材数取列表行 `referenceCount`。
- 视频：`model`、`ratio`、`duration`、`resolution`、`generate_audio`；参考素材数同上。
- 其他通道 / 未知形态：只显示 `JsonTree` 原文，不猜字段。

### 3.5 locale 键表（NS `yootun.sysmgmtWorkbench`；zh 为键集事实源，en 全量同步）

| 键 | zh | en |
|---|---|---|
| `tab.media` | 媒体任务 | Media tasks |
| `media.title` | 媒体任务 | Media tasks |
| `media.desc` | 图片与视频生成任务的只读台账；请求参数与返回参数在详情中查看 | Read-only ledger of image and video generation tasks; request and response details are in the detail view |
| `media.refresh` | 刷新 | Refresh |
| `media.footnote` | 状态按服务端七态展示；请求中含排队与生成中，处理完成即成功，处理失败即失败 | Status uses the server's seven states; requesting covers queued and running, completed means succeeded, failed means failed |
| `media.createdBySearch` | 按创建人精确筛选 | Filter by creator (exact) |
| `media.kind` | 类型 | Type |
| `media.kindFilter` | 按类型筛选 | Filter by type |
| `media.kind.all` | 全部类型 | All types |
| `media.kind.image` | 图片 | Image |
| `media.kind.video` | 视频 | Video |
| `media.status` | 状态 | Status |
| `media.statusFilter` | 按状态筛选 | Filter by status |
| `media.status.all` | 全部状态 | All statuses |
| `media.status.queued` | 排队中 | Queued |
| `media.status.running` | 生成中 | Running |
| `media.status.succeeded` | 成功 | Succeeded |
| `media.status.failed` | 失败 | Failed |
| `media.status.cancelled` | 已取消 | Cancelled |
| `media.status.expired` | 已过期 | Expired |
| `media.status.unknown` | 结果未知 | Unknown |
| `media.group.requesting` | 请求中 | Requesting |
| `media.group.completed` | 处理完成 | Completed |
| `media.group.failed` | 处理失败 | Failed |
| `media.group.ended` | 已结束 | Ended |
| `media.col.thumbnail` | 产物 | Output |
| `media.col.id` | 任务 ID | Task ID |
| `media.col.kind` | 类型 | Type |
| `media.col.model` | 模型 | Model |
| `media.col.status` | 状态 | Status |
| `media.col.createdBy` | 创建人 | Creator |
| `media.col.createdAt` | 创建时间 | Created at |
| `media.col.errorCode` | 错误码 | Error code |
| `media.col.actions` | 操作 | Actions |
| `media.count` | 共 {count} 条 | {count} tasks |
| `media.empty` | 没有符合条件的生成任务 | No generation tasks match the filters |
| `media.summary.failed` | 摘要加载失败，仅影响顶部统计 | Summary failed; only the top statistics are affected |
| `media.detail.title` | 生成任务详情 | Generation task detail |
| `media.detail.desc` | 只读查看；产物链接自生成起 24 小时失效 | Read-only; output links expire 24 hours after generation |
| `media.detail.basic` | 基本信息 | Basic information |
| `media.detail.request` | 请求参数 | Request parameters |
| `media.detail.response` | 返回参数 | Response |
| `media.detail.outputs` | 产物 | Outputs |
| `media.detail.error` | 错误信息 | Error |
| `media.detail.prompt` | 提示词 | Prompt |
| `media.detail.requestRaw` | 请求原文 | Raw request |
| `media.detail.responseRaw` | 返回原文 | Raw response |
| `media.detail.noResponse` | 尚未返回 | Not returned yet |
| `media.detail.noRequest` | 服务端未提供完整请求参数 | The server did not provide the full request parameters |
| `media.detail.noOutputs` | 暂无产物 | No outputs yet |
| `media.detail.output.open` | 打开 | Open |
| `media.detail.output.expires` | 有效期至 {time} | Valid until {time} |
| `media.detail.output.expired` | 可能已失效 | May have expired |
| `media.detail.copyId` | 复制任务 ID | Copy task ID |
| `media.detail.copied` | 已复制 | Copied |
| `media.detail.retryable` | 可重试 | Retryable |
| `media.detail.notRetryable` | 不可重试 | Not retryable |
| `media.detail.channelCode` | 通道错误码 | Channel error code |
| `media.kpi.total` | 任务总数 | Total tasks |
| `media.kpi.total.foot` | 当前筛选下的全部任务 | All tasks under the current filters |
| `media.kpi.requesting` | 请求中 | Requesting |
| `media.kpi.requesting.foot` | 排队中 {queued} · 生成中 {running} | Queued {queued} · Running {running} |
| `media.kpi.completed` | 处理完成 | Completed |
| `media.kpi.completed.foot` | 生成成功 | Generated successfully |
| `media.kpi.failed` | 处理失败 | Failed |
| `media.kpi.failed.foot` | 失败终态 | Terminal failure |
| `media.kpi.ended` | 其他结束 | Other ended |
| `media.kpi.ended.foot` | 取消 {cancelled} · 过期 {expired} · 未知 {unknown} | Cancelled {cancelled} · Expired {expired} · Unknown {unknown} |
| `media.kpi.todayCharged` | 今日已计费 | Charged today |
| `media.kpi.todayCharged.foot` | 按服务端 UTC 日统计 | Counted by the server's UTC day |
| `error.MEDIA_TASK_NOT_FOUND` | 生成任务不存在或已被删除 | The generation task was not found or has been deleted |
| `json.copyValue` | 复制值 | Copy value |
| `json.copyJson` | 复制 JSON | Copy JSON |
| `json.copyPath` | 复制路径 | Copy path |
| `json.copyPrettyJson` | 复制格式化 JSON | Copy pretty JSON |
| `json.copyCompactJson` | 复制紧凑 JSON | Copy compact JSON |
| `json.copied` | 已复制 | Copied |
| `json.copyFailed` | 复制失败 | Copy failed |
| `json.collapseNode` | 折叠 | Collapse |
| `json.expandNode` | 展开 | Expand |
| `json.copyButtonTitle` | {action} | {action} |

> `json.*` 是官方 `JsonTree` 的 `JsonTreeLabels`，由本插件 locale 提供；键名前缀 `json.` 与本页其他键不冲突。

### 3.6 UI demo

- [浅色 demo](assets/sysmgmt-media-tasks/ui-demo-light.png)：列表页、详情弹窗、640 窄容器、空态 / 错误态。
- [深色 demo](assets/sysmgmt-media-tasks/ui-demo-dark.png)：同四屏。
- demo 数据取自附件 CI 样本的脱敏版（任务 ID、创建人、URL 已替换）；HTML 不入库，仅 PNG 入库。

## 4. tools 精确改动（B1）

### 4.1 `src/tools_dofe/services/media_generation/results.py`

在 `MediaTaskGetResult` 中新增：

```python
request: dict[str, Any] = Field(default_factory=dict)
prompt: str = ""
```

更新类 docstring：`request` 是 `request_json` 的脱敏留档视图，绝不包含 `channel_request_json`；`prompt` 是完整提示词（与列表 `prompt_preview` 同一通道解释权，不截断）。

### 4.2 `src/tools_dofe/services/media_generation/projection.py`

`project_task_get`：

```python
def project_task_get(record: MediaGenerationTaskRecord) -> dict[str, Any]:
    """任务行 → 查询出参投影；request 为 request_json 的脱敏留档视图。

    ``error`` 仅在 ``error_code`` 非空时输出；``result`` 先经 ``_sanitize_result``
    两步白名单化再入模型；``request`` 只读取 ``request_json``，绝不读取
    ``channel_request_json``；``prompt`` 由通道适配层解析，取不到返回空串。
    """
    request_view = _request_view(record)
    prompt_text = channel_request_prompt(record.channel, request_view, record.kind)
    result = MediaTaskGetResult(
        id=record.task_id,
        channel=record.channel,
        kind=record.kind,
        status=record.status,
        channel_status=record.channel_status,
        created_at=_aware_utc(record.created_at),
        updated_at=_aware_utc(record.updated_at),
        outputs=_normalized_outputs(record.outputs_json),
        result=_sanitize_result(record.response_json),
        request=request_view,
        prompt=prompt_text if isinstance(prompt_text, str) else "",
        error=_task_error(record),
    )
    return result.to_projection()
```

`_request_view` 已存在（列表项派生用），复用；不新增第二个解释器。

### 4.3 工具描述（两面）

`mcp/domains/yootun/agent/server.py` 的 `yootun_media_task_get` 与 `mcp/domains/yootun/workbench/server.py` 的 `workbench_media_task_get` docstring：在返回信封说明中补 `request` / `prompt`，并明确：

- `request` 是脱敏留档视图，不含 `channel_request_json`；
- `prompt` 是完整提示词，可能包含用户输入的敏感文本，调用方不得写入日志或审计；
- 参考图 URL 可能已失效，不保证可访问。

### 4.4 `docs/1116/yootun-mcp.md`

- §4.8 的 `*_media_task_get` 出参说明新增 `request` / `prompt`。
- 「与本文既有条款的三处登记差异」第 1 条补充：`request` 与 `result` 一样，是输出侧自由 dict 的登记例外；输入边界仍强类型。
- 明确 `channel_request_json` 永不出参；`request` 中的预签名 URL 仅用于展示，不得进入日志 / 审计 / 收据。

### 4.5 测试

| 文件 | 用例 | 预期 |
|---|---|---|
| `tests/media_generation/test_media_projection.py` | `project_task_get` 输出含 `request` / `prompt` | `request == record.request_json`；`prompt` 为完整文本；序列化文本不含 `channel_request_json` |
| `tests/media_generation/test_media_projection.py` | `request_json` 非 dict / 缺失 | `request == {}`；`prompt == ""`；不抛异常 |
| `tests/yootun/test_media_generation_tools.py` | `yootun_media_task_get` 出参含 `request` / `prompt` | 与投影一致；两面 outputSchema 一致 |
| `tests/yootun/test_media_generation_workbench.py` | `workbench_media_task_get` 出参含 `request` / `prompt` | 与 Agent 面同名能力 schema 一致（AC-A09） |
| `tests/yootun/test_media_generation_tools.py` | `channel_request_json` 守卫 | 任何路径的响应文本不含该列名或其值 |
| 契约 / parity / snapshot 测试 | outputSchema 快照 | 更新快照；两面一致；无新增工具、计数不变 |

## 5. yootun-agent 精确改动（B2）

### 5.1 `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts`

```ts
export type WorkbenchDomain = 'wx' | 'xhs' | 'douyin' | 'viral' | 'tos' | 'hr' | 'im' | 'media'

const DOMAINS: readonly WorkbenchDomain[] = ['wx', 'xhs', 'douyin', 'viral', 'tos', 'hr', 'im', 'media']

export const CALLER_DOMAINS = Object.freeze({
  'wx-workbench': ['wx'],
  'xhs-workbench': ['xhs'],
  'douyin-workbench': ['douyin', 'viral'],
  'media-upload': ['tos'],
  'hr-workbench': ['hr'],
  'im-bots': ['im'],
  'sysmgmt-workbench': ['hr', 'im', 'media'],
  'workbench-access': ['hr'],
})
```

**测试**（`tests/workbench-mcp.test.ts`）：

- `CALLER_DOMAINS['sysmgmt-workbench']` 等于 `['hr', 'im', 'media']`。
- `domainOf('workbench_media_tasks_list') === 'media'`。
- `isAllowedFor('sysmgmt-workbench', 'workbench_media_tasks_list' | 'workbench_media_tasks_summary' | 'workbench_media_task_get') === true`。
- `isAllowedFor('sysmgmt-workbench', 'workbench_wx_work_list') === false`（跨域仍拒绝）。
- `isAllowedFor('workbench-access', 'workbench_media_tasks_list') === false`（access caller 不扩域）。

### 5.2 `dsh-sysmgmt-workbench/src/workbench.ts`

```ts
export type SysmgmtDomain = 'hr' | 'im' | 'media'
```

`createWorkbenchCaller` 不变：`workbench_media_*` 满足 `workbench_${domain}_` 前缀。

### 5.3 `src/route.ts`

`ACTION_SCHEMAS` 新增：

```ts
'media.list': {
  fields: { kind: 'string', status: 'string', createdBy: 'string', limit: 'integer', offset: 'integer' },
  limits: { createdBy: 128 },
  enums: {
    kind: ['image', 'video'],
    status: ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'],
  },
  ranges: { limit: { min: 1, max: 100 }, offset: { min: 0, max: Number.MAX_SAFE_INTEGER } },
},
'media.summary': {
  fields: { kind: 'string', createdBy: 'string' },
  limits: { createdBy: 128 },
  enums: { kind: ['image', 'video'] },
},
'media.get': { required: ['id'], fields: { id: 'string' }, limits: { id: 64 } },
```

`ACTION_TOOL_MAP` 新增：

```ts
'media.list': { kind: 'remote', domain: 'media', tools: ['workbench_media_tasks_list'] },
'media.summary': { kind: 'remote', domain: 'media', tools: ['workbench_media_tasks_summary'] },
'media.get': { kind: 'remote', domain: 'media', tools: ['workbench_media_task_get'] },
```

**注意**：`validateActionArgs` 对空串可选字段按「省略」处理；枚举只对非空字符串校验。因此 `kind=''` / `status=''` 不会触发枚举错误，client 用空串表示「全部」。

### 5.4 `src/handlers.ts`

新增参数映射与三个 handler：

```ts
function mediaListArgs(args: ActionArgs): Record<string, unknown> {
  const out = toolArgs(args)
  if (typeof out.createdBy === 'string') out.created_by = out.createdBy
  delete out.createdBy
  return out
}

'media.list': async args => passthrough(deps, 'media.list', mediaListArgs(args)),
'media.summary': async args => passthrough(deps, 'media.summary', mediaListArgs(args)),
'media.get': async args => passthrough(deps, 'media.get', toolArgs(args)),
```

**为什么必须删 `createdBy`**：tools 的 `MediaTaskListToolOutput` 入参模型 `extra="forbid"`，未知字段会在进入工具前以 JSON-RPC `-32602` 拒绝；Host 边界用 camelCase，tools 边界用 snake_case，映射只在此处发生一次。

**错误码**：`src/errors.ts` 的 `SERVER_SYSMGMT_ERROR_CODE_VALUES` 新增 `'MEDIA_TASK_NOT_FOUND'`；`locales.ts` 新增 `error.MEDIA_TASK_NOT_FOUND`。其余 `MEDIA_*` 任务级错误码只出现在详情的 `error` 对象，不进入 Host 稳定码表。

### 5.5 `src/client/schema.ts`

新增类型与读取器：

```ts
export interface MediaTaskRow {
  id: string | null
  channel: string | null
  kind: string | null
  status: string | null
  channelStatus: string | null
  model: string | null
  promptPreview: string | null
  referenceCount: number
  createdBy: string | null
  createdAt: string | null
  updatedAt: string | null
  thumbnailUrl: string | null
  errorCode: string | null
}

export interface MediaTaskCounts {
  queued: number; running: number; succeeded: number; failed: number
  cancelled: number; expired: number; unknown: number
}

export interface MediaTaskSummaryData {
  total: number
  counts: MediaTaskCounts
  todayChargedRequests: number
}

export interface MediaOutputRow {
  type: string | null
  url: string | null
  expiresAt: string | null
  size: string | null
  width: number | null
  height: number | null
  format: string | null
}

export interface MediaTaskErrorRow {
  code: string | null
  message: string | null
  retryable: boolean
  channelCode: string | null
}

export interface MediaTaskDetail {
  id: string | null
  channel: string | null
  kind: string | null
  status: string | null
  channelStatus: string | null
  createdAt: string | null
  updatedAt: string | null
  outputs: MediaOutputRow[]
  result: unknown
  request: unknown
  prompt: string | null
  error: MediaTaskErrorRow | null
}
```

读取器：

- `readMediaTasks(payload)` → `{ total: numberOf(payload.total) ?? 0, items: rowsOf(payload.items, mediaTaskRowOf) }`；非对象行丢弃。
- `readMediaSummary(payload)` → `counts` 七键各自 `numberOf(...) ?? 0`；`total`、`todayChargedRequests` 同样兜底 0。
- `readMediaTaskDetail(payload)` → 基本字段用 `textOf`；`outputs` 用 `rowsOf` + 七键读取；`result` 原样 `unknown`（`JsonTree` 可渲染任意 JSON）；`request` 非对象时收敛为 `{}`，`prompt` 缺失时为 `null`；`error` 非对象时为 `null`。

**防御边界**：Host 响应是 wire 边界，沿用现有防御读；不对 `result` / `request` 做深度业务校验，避免把通道自由形态误判为错误。

### 5.6 `src/client/flows.ts`

```ts
export interface MediaTaskFilters {
  kind: string
  status: string
  createdBy: string
}

export async function fetchMediaTasks(filters: MediaTaskFilters, page: number): Promise<MediaTaskListData> {
  const payload = await hostAction('media.list', {
    ...(filters.kind === '' ? {} : { kind: filters.kind }),
    ...(filters.status === '' ? {} : { status: filters.status }),
    ...(filters.createdBy.trim() === '' ? {} : { createdBy: filters.createdBy.trim() }),
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  })
  return readMediaTasks(payloadOf(payload))
}

export async function fetchMediaSummary(filters: MediaTaskFilters): Promise<MediaTaskSummaryData> {
  const payload = await hostAction('media.summary', {
    ...(filters.kind === '' ? {} : { kind: filters.kind }),
    ...(filters.createdBy.trim() === '' ? {} : { createdBy: filters.createdBy.trim() }),
  })
  return readMediaSummary(payloadOf(payload))
}

export async function fetchMediaTaskDetail(id: string): Promise<MediaTaskDetail> {
  return readMediaTaskDetail(payloadOf(await hostAction('media.get', { id })))
}
```

**契约测试**（不 mock `api.ts`）：以 Host handler 的真实返回形态驱动 `fetchMediaTasks` / `fetchMediaSummary` / `fetchMediaTaskDetail`，断言载荷能读到；覆盖错误响应的 `code` / `detail`；`createdBy` 只在 Host action 请求体出现，不进入 tools 参数（映射由 Host handler 负责，flow 测试只断言 Host 请求体）。

### 5.7 `src/client/format.ts`

新增：

```ts
export type MediaKind = 'image' | 'video'
export type MediaStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired' | 'unknown'
export type MediaStatusGroup = 'requesting' | 'completed' | 'failed' | 'ended'

export const MEDIA_STATUSES: readonly MediaStatus[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown']

export function isMediaStatus(value: string): value is MediaStatus
export function mediaKindLabel(t: Translate, kind: string | null): string
export function mediaStatusLabel(t: Translate, status: string | null): string
export function mediaStatusGroup(t: Translate, status: string | null): string
export function mediaStatusTone(status: string | null): TagTone
export function mediaTimeText(value: string | null): string
export function mediaOutputExpired(expiresAt: string | null, now: number = Date.now()): boolean
export function jsonTreeLabels(t: Translate): JsonTreeLabels
```

**实现要点**：

- `mediaTimeText`：`Date.parse` + 固定 `+08:00`（与 `syncedTimeText` 同口径），输出 `YYYY-MM-DD HH:mm:ss`；无效值 `—`。
- `mediaStatusTone`：`queued→neutral`、`running→info`、`succeeded→success`、`failed→danger`、`cancelled→neutral`、`expired→warning`、`unknown→warning`；未知值 `neutral`。
- `mediaStatusGroup`：`queued/running→requesting`、`succeeded→completed`、`failed→failed`、其余 `ended`。
- `mediaOutputExpired`：`expiresAt` 解析失败视为未知（不显示失效提示）；早于 `now` 视为失效。
- `jsonTreeLabels`：把 §3.5 的 `json.*` 键映射到 `JsonTreeLabels`；`copyButtonTitle` 用 `t('json.copyButtonTitle', { action })`。

### 5.8 `src/client/workbench-ui.ts`

```ts
export type TabValue = 'employees' | 'roles' | 'bots' | 'media'

export interface MediaDetailDialogState {
  row: MediaTaskRow & { id: string }
  detail: MediaTaskDetail | null
  state: LoadState
  error: FlowFailure | null
}
```

`tabItems` 新增第 4 项：

```ts
{ value: 'media', label: t('tab.media'), id: 'sysmgmt-tab-media', panelId: 'sysmgmt-panel-body' }
```

`WorkbenchUiState` 新增：

```ts
media: MediaTaskRow[]
mediaState: LoadState
mediaError: FlowFailure | null
mediaKind: string
mediaStatus: string
mediaCreatedBy: string
mediaPage: number
mediaTotal: number
mediaSummary: MediaTaskSummaryData | null
mediaSummaryState: LoadState
mediaSummaryError: FlowFailure | null
mediaDetail: MediaDetailDialogState | null
```

`WorkbenchUiAction` 新增：

```ts
| { type: 'media.load' }
| { type: 'media.loaded'; rows: MediaTaskRow[]; total: number }
| { type: 'media.failed'; failure: FlowFailure }
| { type: 'media.filter'; patch: Partial<{ kind: string; status: string; createdBy: string }> }
| { type: 'media.page'; page: number }
| { type: 'media.summaryLoaded'; summary: MediaTaskSummaryData }
| { type: 'media.summaryFailed'; failure: FlowFailure }
| { type: 'mediaDetail.open'; row: MediaTaskRow }
| { type: 'mediaDetail.loaded'; detail: MediaTaskDetail }
| { type: 'mediaDetail.failed'; failure: FlowFailure }
| { type: 'mediaDetail.close' }
```

**reducer 语义**：

- `media.load`：`mediaState='loading'`，`mediaError=null`；保留旧 rows（失败时不清空，符合「失败列表保留已加载数据」）。
- `media.loaded`：替换 rows / total，`mediaState='ready'`。
- `media.failed`：`mediaState='error'`，`mediaError=failure`；保留旧 rows。
- `media.filter`：合并 patch，`mediaPage=1`，`mediaState='idle'`（触发页面 effect 重新加载）；`mediaSummaryState='idle'`。
- `media.page`：设置 page；`mediaState='idle'`（触发重新加载）。
- `media.summaryLoaded` / `media.summaryFailed`：只影响摘要，不影响列表状态。
- `mediaDetail.open`：`{ row, detail: null, state: 'loading', error: null }`。
- `mediaDetail.loaded` / `.failed` / `.close`：常规。

**加载策略**：

- 首次切到 `media` tab 且 `mediaState === 'idle'` 时加载列表与摘要（并行）；不阻塞前三页首屏。
- 筛选 / 翻页把 `mediaState` 置 `idle`，由同一个 effect 重新加载；避免在事件处理器里读旧 state。
- 刷新按钮：`dispatch({ type: 'media.load' })` + 直接调用加载函数；或置 `idle` 让 effect 接管。两者选一，实施时保持单一来源，避免双请求。
- 切到其他 tab 不清空 media 状态；回到 media tab 显示上次数据，可点刷新。

### 5.9 `src/client/WorkbenchPage.tsx`

- `tabItems` 已含第 4 项；`ui.tab === 'media'` 时渲染 `MediaTasksPage`。
- 页头主操作：`ui.tab === 'bots' || ui.tab === 'media'` 时不渲染「新增」按钮。
- 新增 `loadMedia` 编排：
  - 读取 `ui.mediaKind / mediaStatus / mediaCreatedBy / mediaPage`；
  - `Promise.allSettled([fetchMediaTasks(...), fetchMediaSummary(...)])`；
  - 列表成功 → `media.loaded`；失败 → `media.failed`；
  - 摘要成功 → `media.summaryLoaded`；失败 → `media.summaryFailed`（不阻塞列表）。
- `useEffect` 依赖 `[ui.tab, ui.mediaState, ui.mediaKind, ui.mediaStatus, ui.mediaCreatedBy, ui.mediaPage]`；仅当 `ui.tab === 'media' && ui.mediaState === 'idle'` 时加载。
- 详情弹窗由 `MediaTasksPage` 内部持有打开状态，或提升到 `ui.mediaDetail`；推荐后者，便于 `access.refresh()` dispose 时一并清理。

### 5.10 `src/client/MediaTasksPage.tsx`（新文件）

**职责**：KPI、筛选、表格、空 / 错 / 重试、分页、详情按钮。只渲染，业务归约在页面 reducer。

**KPI**：

```tsx
<div className={css.mediaKpiGrid}>
  <KpiCard label={t('media.kpi.total')} value={summary?.total ?? 0} footnote={t('media.kpi.total.foot')} />
  <KpiCard label={t('media.kpi.requesting')} value={(summary?.counts.queued ?? 0) + (summary?.counts.running ?? 0)}
    footnote={t('media.kpi.requesting.foot', { queued: summary?.counts.queued ?? 0, running: summary?.counts.running ?? 0 })} />
  ...
</div>
```

**筛选**：

- `FilterBar` 的 `search` 绑定 `ui.mediaCreatedBy`；本地草稿 300ms debounce 后 `dispatch({ type: 'media.filter', patch: { createdBy: draft } })`。
- 两个 `FilterMenu`：类型（全部 / 图片 / 视频）、状态（全部 + 七态，标签带分组前缀）。
- chips：类型、状态、创建人各一张；`onClearAll` 清空三者并回第 1 页。
- 摘要失败时在 KPI 区上方显示一条 `DataState` 的 partial note（或 `Tag tone='warning'`）：`t('media.summary.failed')`；不阻塞列表。

**表格**：

| 列 | 渲染 | 说明 |
|---|---|---|
| 产物 | 类型图标（图片 / 视频） | 不加载 `thumbnail_url`；图标来自本插件 `WorkbenchIcon.tsx` 或官方图标 |
| 任务 ID | `monoSecondary` + `ellipsisCell` + `title` | 单行省略 |
| 类型 | `Tag tone='neutral'` | 图片 / 视频 |
| 模型 | `monoSecondary` + `ellipsisCell` + `title` | 单行省略 |
| 状态 | `Tag` + 分组文案 | 见 §3.3 |
| 创建人 | `monoSecondary` + `ellipsisCell` + `title` | UUID / 账号 |
| 创建时间 | `nowrapCell` + `title` 原始 ISO | `YYYY-MM-DD HH:mm:ss` |
| 错误码 | `monoSecondary`；null → `—` | 失败 / 未知态重点 |
| 操作 | `Button variant='ghost' size='sm'`「详情」 | `row.id !== null` 才可打开；`id` 为 null 的行显示 `—`，不渲染详情按钮 |

**空 / 错 / 重试**：

- `DataCard state={ui.mediaState === 'idle' ? 'loading' : ui.mediaState}`；`onRetry` 重新加载。
- `ui.mediaState === 'ready' && rows.length === 0` → `DataState state='empty'` + `t('media.empty')`。
- 错误态由 `DataCard` 的 `error` 形态呈现，保留卡片骨架，不整页替换。

**分页**：

- `Pager page={ui.mediaPage} pageSize={PAGE_SIZE} total={ui.mediaTotal} onPage={page => dispatch({ type: 'media.page', page })} busy={ui.mediaState === 'loading'}`。

### 5.11 `src/client/MediaTaskDetailDialog.tsx`（新文件）

**打开**：`ui.mediaDetail !== null` 时渲染 `Modal`；`title={t('media.detail.title')}`、`description={t('media.detail.desc')}`、`closeLabel={t('dialog.close')}`、`className={css.detailDialog}`；children 外包一层 `div.detailScroll`，让标题与页脚固定、只有详情正文滚动。

**打开前置**：`MediaTasksPage` 只在 `row.id !== null` 时派发 `mediaDetail.open`；`MediaDetailDialogState.row` 用 `MediaTaskRow & { id: string }` 把非空 id 固化进类型，详情请求不再做运行时 null 判断。

**加载**：

- `open` 时调用 `fetchMediaTaskDetail(row.id)`；成功 `mediaDetail.loaded`，失败 `mediaDetail.failed`。
- 用 `requestSeq` / `AbortController` 防止切换行后旧响应覆盖；关闭时使在途响应失效。

**内容**：

1. **基本信息**：两列 `dl` 网格；任务 ID 可复制（`useClipboardCopy` 或 `writeClipboard`）；状态 `Tag` + 分组；`channelStatus` 为空显示 `—`。
2. **请求参数**：
   - `prompt` 非空 → `pre` 块（`white-space: pre-wrap; max-height: 180px; overflow: auto`）。
   - 结构化摘要：从 `request` 安全读取已知键（`size` / `watermark` / `ratio` / `duration` / `resolution` / `generate_audio`），只显示存在的键；不猜未知通道。
   - `requestRaw`：`JsonTree` 渲染 `detail.request`；`Object.keys(request).length === 0 && (prompt ?? '') === ''` → `t('media.detail.noRequest')`。
   - 参考素材：显示 `row.referenceCount`；不自动加载 URL。
3. **返回参数**：
   - `result !== null` → `JsonTree`；`null` → `t('media.detail.noResponse')`。
   - 产物卡片：`outputs.map(...)`；`type` / `format` / `size` / `width×height` / `expiresAt`；`url` 以 `<a target="_blank" rel="noreferrer">` 呈现「打开」；`mediaOutputExpired` → warning Tag。
   - `outputs` 空 → `t('media.detail.noOutputs')`。
4. **错误信息**：`error` 非空才渲染；`code` / `message` / `channelCode` / `retryable`；`code` 用 `monoSecondary`，`message` 用普通文本；不把通道自由文本写入日志。

**页脚**：

- 左：`Button variant='outline' size='sm'`「复制任务 ID」；成功后短暂显示「已复制」。
- 右：`Button variant='primary' size='md'`「关闭」。

**降级**：

- `detail.request` 为空对象且 `detail.prompt` 为空 → 请求参数区显示 `t('media.detail.noRequest')`，仍显示返回参数与产物。
- `detail.result` 为 `null` 且状态为终态 → 「尚未返回」+ 状态 Tag；不伪造成功。
- 详情加载失败 → 弹窗内 `DataState state='error'` + Retry；不关闭弹窗，保留行上下文。

### 5.12 `src/client/workbench.module.css`

新增局部类（全部映射官方 token）：

```css
.mediaKpiGrid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 10px;
  min-width: 0;
}

.statusCell {
  display: grid;
  gap: 2px;
  justify-items: start;
}

.statusGroup {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}

.detailDialog.detailDialog {
  width: min(720px, 100%);
  max-height: min(88vh, 860px);
}

.detailScroll {
  display: grid;
  gap: 16px;
  max-height: min(64vh, 640px);
  overflow-y: auto;
  padding-right: 4px;
  min-width: 0;
}

.detailScroll::-webkit-scrollbar {
  width: 8px;
}

.detailScroll::-webkit-scrollbar-thumb {
  background: var(--dsw-alias-border-l3);
  border-radius: 4px;
}

.detailSection {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.detailGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 16px;
  min-width: 0;
}

.detailLabel {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}

.detailValue {
  font-size: 13px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.promptBlock {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-r8, 8px);
  background: var(--dsw-alias-bg-module-platform);
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 180px;
  overflow-y: auto;
}

.jsonBlock {
  max-height: 280px;
  overflow: auto;
  border-radius: var(--dsw-radius-r8, 8px);
  border: 1px solid var(--dsw-alias-border-l1);
  padding: 8px;
}

.outputCard {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-r8, 8px);
  border: 1px solid var(--dsw-alias-border-l1);
}

.outputMeta {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}

.outputLink {
  font-size: 12px;
  color: var(--dsw-alias-brand-text);
  text-underline-offset: 2px;
}

@container yootun-kit-page (max-width: 1119px) {
  .mediaKpiGrid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}

@container yootun-kit-page (max-width: 879px) {
  .mediaKpiGrid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@container yootun-kit-page (max-width: 639px) {
  .detailGrid { grid-template-columns: 1fr; }
}
```

**注意**：`.detailDialog.detailDialog` 的双类名用于覆盖官方 `Modal` 的默认宽度（与既有 `.dialogWide.dialogWide` 同一手法）；不要用 `!important`。

### 5.13 `src/client/locales.ts`

按 §3.5 补齐 zh / en；`SysmgmtLocaleKey` 由 `zh` 推导，自动包含新键。确保：

- `en` 键集与 `zh` 完全一致；
- 占位符一致；
- `error.MEDIA_TASK_NOT_FOUND` 在 `STABLE_ERROR_CODES` 中有对应词条；
- 所有新文案无硬编码英文 / 中文残留在 TSX 中。

### 5.14 `package.json`

`description` 更新为：

```text
系统管理工作台：Host 半（/api/desktop/yootun/sysmgmt-workbench 同源路由 + 12 项 action：8 项与 workbench_hr_* 管理工具 1:1 的纯转发、1 项机器人绑定只读列表、3 项媒体任务只读查询 + 经 Workbench MCP 的按域放行调用）与 client 半（员工信息 / 角色管理 / 机器人绑定 / 媒体任务四页）
```

## 6. 影响面（三仓逐文件；"不改"也列出）

### 6.1 tools.dofe.ai

| 文件 | 改动 | 必改 | 依据 |
|---|---|---|---|
| `src/tools_dofe/services/media_generation/results.py` | `MediaTaskGetResult` 新增 `request` / `prompt` | 是 | §2.2 |
| `src/tools_dofe/services/media_generation/projection.py` | `project_task_get` 输出 `request` / `prompt` | 是 | §2.2 |
| `src/tools_dofe/mcp/domains/yootun/agent/server.py` | `yootun_media_task_get` 描述补字段 | 是 | §4.3 |
| `src/tools_dofe/mcp/domains/yootun/workbench/server.py` | `workbench_media_task_get` 描述补字段 | 是 | §4.3 |
| `docs/1116/yootun-mcp.md` | §4.8 出参说明与登记差异 | 是 | §4.4 |
| `tests/media_generation/test_media_projection.py` | 新增 / 调整断言 | 是 | §4.5 |
| `tests/yootun/test_media_generation_tools.py` | 新增 `request` / `prompt` 断言 | 是 | §4.5 |
| `tests/yootun/test_media_generation_workbench.py` | 新增 `request` / `prompt` 断言 | 是 | §4.5 |
| `registry.py` / `policies.py` / `service_taxonomy.json` / 计数锁 | **不改** | 否 | 无新增工具，计数不变 |
| `alembic/` | **不改** | 否 | 无表结构变更 |
| docker-helm 部署配置 | **不改** | 否 | 无新队列 / 路由 / env |

### 6.2 docker-helm.dofe.ai

**不改**。理由：没有新工具、没有新队列、没有新 URL 前缀、没有新 env；tools 部署由既有 Jenkins 流程承担。

### 6.3 yootun-agent

| 包 / 文件 | 改动 | 必改 |
|---|---|---|
| `yootun/plugins/dsh-workbench-mcp/src/whitelist.ts` | 新增 `media` 域 + sysmgmt caller 放行 | 是 |
| `yootun/plugins/dsh-workbench-mcp/tests/workbench-mcp.test.ts` | 域清单与放行用例 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/workbench.ts` | `SysmgmtDomain` 加 `media` | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/route.ts` | 3 个 action schema + 工具映射 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/handlers.ts` | 3 个 handler + `createdBy` 映射 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/errors.ts` | 新增 `MEDIA_TASK_NOT_FOUND` | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/schema.ts` | 媒体行 / 摘要 / 详情读取器 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/flows.ts` | 3 个 flow | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/format.ts` | 状态 / 类型 / 时间 / JsonTree labels | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/workbench-ui.ts` | 第 4 tab + 状态 + reducer | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/WorkbenchPage.tsx` | tab 渲染 + 加载编排 + 页头 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/MediaTasksPage.tsx` | 新文件 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/MediaTaskDetailDialog.tsx` | 新文件 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/workbench.module.css` | 媒体页局部样式 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/src/client/locales.ts` | zh / en 新键 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/tests/host.test.ts` | action / 映射 / 参数用例 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/tests/client/*` | 新增 / 调整测试 | 是 |
| `yootun/plugins/dsh-sysmgmt-workbench/package.json` | 描述 | 是 |
| `yootun/packages/dsh-bundle-yootun/cordis.patch.yml` | **不改** | 否 |
| `yootun/packages/dsh-bundle-yootun/tests/*` | **不改** | 否 |
| `yootun/docs/1208/00-overview.md` | 索引行 | 是 |

### 6.4 不改的文件与依据

- `dsh-workbench-access`：可见性仍按 `sysmgmt` 工作台授权，不新增工作台 id。
- `dsh-bundle-yootun`：插件已注册，新增页签不需要改 bundle。
- `dsh-client-ui-kit`：本页复用既有 `KpiCard` / `DataCard` / `FilterBar` / `FilterMenu` / `Pager` / `DataState`；不新增 kit 组件（媒体详情的 JSON 区用官方 `JsonTree`）。
- 官方 `packages/` / `apps/` / `vendor/`：零改动。

## 7. 测试清单

### 7.1 tools

| 文件 | 用例 | 预期 |
|---|---|---|
| `tests/media_generation/test_media_projection.py` | `project_task_get` 含 `request` / `prompt` | 与 `request_json` 一致；`prompt` 完整 |
| 同上 | `request_json` 非 dict / 缺失 | `request={}`、`prompt=""`、不抛 |
| 同上 | `channel_request_json` 守卫 | 序列化文本不含列名或值 |
| `tests/yootun/test_media_generation_tools.py` | `yootun_media_task_get` 出参 | 含 `request` / `prompt`；错误信封形态不变 |
| `tests/yootun/test_media_generation_workbench.py` | `workbench_media_task_get` 出参 | 含 `request` / `prompt`；与 Agent 面 schema 一致 |
| 契约 / parity / snapshot | outputSchema | 两面一致；无新增工具；计数不变 |

### 7.2 yootun-agent

| 文件 | 用例 | 预期 |
|---|---|---|
| `dsh-workbench-mcp/tests/workbench-mcp.test.ts` | sysmgmt caller 域清单 | `['hr','im','media']` |
| 同上 | media 三工具放行 | `isAllowedFor` 为 true |
| 同上 | 跨域拒绝 | `workbench_wx_work_list` 为 false |
| `dsh-sysmgmt-workbench/tests/host.test.ts` | action 键集 = schema 键集 = 工具映射键集 | 12 个 action |
| 同上 | `media.list` 空入参 | 透传 `{}`；不补 `confirm` |
| 同上 | `media.list` 筛选 | `{kind,status,created_by,limit,offset}`；无 `createdBy` |
| 同上 | `media.list` 越界 | `limit=101` / `offset=-1` → `SYSMGMT_ROUTE_INVALID_REQUEST` |
| 同上 | `media.summary` 映射 | `createdBy → created_by` |
| 同上 | `media.get` 缺 id | `SYSMGMT_ROUTE_INVALID_REQUEST` |
| 同上 | 错误信封 | `MEDIA_TASK_NOT_FOUND` → 稳定码；不透传上游原文 |
| `tests/client/schema.test.ts`（新增或并入 flows） | 读取器 | happy / 缺字段 / 非对象行 / 非法计数 |
| `tests/client/flows.test.ts` | Host 真实响应形态 | 三个 flow 能读到载荷；错误 `code` / `detail` |
| `tests/client/format.test.ts` | 状态 / 分组 / tone / 时间 | 七态全覆盖；未知值回退 |
| `tests/client/workbench-page.test.tsx` | 4 个 tab 顺序 | `[employees, roles, bots, media]` |
| 同上 | 媒体 tab 懒加载 | 首次切换才请求；不阻塞前三页 |
| 同上 | 媒体 tab 无主操作 | 页头不渲染「新增」 |
| `tests/client/media-tasks-page.test.tsx` | KPI | 6 张；分组计数正确 |
| 同上 | 表格 | 列顺序、状态 Tag / 分组、错误码、详情按钮 |
| 同上 | 筛选 | 类型 / 状态 / 创建人 chips；清空回第 1 页 |
| 同上 | 空 / 错 / 重试 | empty 文案；error 保留卡片；Retry 重新加载 |
| `tests/client/media-task-detail-dialog.test.tsx` | 基本信息 / 请求 / 返回 / 产物 / 错误 | 各分区渲染；`request` 缺失降级 |
| 同上 | 关闭 / Escape | 焦点回到触发按钮 |
| `tests/client/locales.test.ts` | zh / en 键集 | 完整、占位符一致、错误码全覆盖 |
| `tests/client/verify-bundle-stylesheets.mjs` | 样式装载 | 8 张 kit 样式 + 本页样式 |

### 7.3 测试矩阵（关键路径）

| 场景 | 列表 | 摘要 | 详情 | 预期 |
|---|---|---|---|---|
| 8 条样本，无筛选 | 8 行 | total 8 / succeeded 7 / failed 1 | 打开 succeeded 行 | 产物卡片 + usage + 完整 prompt |
| 筛选 `kind=video` | 4 行 | total 4 | 打开 video 行 | 参考素材数 5；ratio / duration / resolution |
| 筛选 `status=failed` | 1 行 | 仍按 kind/createdBy 统计 | 打开 failed 行 | `MEDIA_REQUEST_REJECTED` + 通道错误码 |
| 创建人精确筛选 | 命中 8 行 | 同 | — | 搜索框 300ms debounce |
| 空结果 | 0 行 | 0 | — | empty 文案 |
| tools 未部署 `request` | 列表正常 | 正常 | 打开详情 | 「服务端未提供完整请求参数」+ 返回参数仍可见 |
| 详情 404 | 列表正常 | 正常 | 打开已删除任务 | 弹窗内 error + Retry；不关闭 |
| 窄容器 640 | 表格横滚 | KPI 2 列 | 单列 | 操作列收敛为「详情」 |
| 深色主题 | 全部 | 全部 | 全部 | 对比度 / Tag / 边框正常 |

## 8. 状态回填

「分支」列：文档节点填目标分支（`main`），代码节点填特性分支名（规则见 [cross-repo-sync.md §5.1](../../cross-repo-sync.md#51-分支)）。

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-08 | `main` | 初始提交在 `main`（本地）；B1 / B2 / B3 验收回填在特性分支 `feat/sysmgmt-media-tasks`；均未推送 |
| tools 合入 `yootun` | 2026-12-08 | `feat/media-task-get-request` | B1 验收通过（定向 548 passed / 4 skipped；契约 13 passed / 1 skipped；ruff 通过）；本地提交，未推送、未合入 |
| docker-helm 部署测试环境 | — | — | 无增量；tools 部署由负责人安排 |
| yootun-agent 合入 `main` | — | `feat/sysmgmt-media-tasks` | B1 / B2-1 / B2-2 / B2-3 / B3 已验收；7 个本地提交（白名单 / Host action / client 页签 / e2e 契约修复 / 夹具补齐 / UI 对齐，见 §9.5）；未推送、未合入 |
| 发版 | — | — | 待发版（客户端需重新打包） |

## 9. 验收

### 9.1 开发侧自动验收（命令 + 预期）

- [x] tools：`uv run pytest tests/media_generation tests/yootun/test_media_generation_tools.py tests/yootun/test_media_generation_workbench.py -q` 全过（548 passed / 4 skipped）；两面 `tools/list` 的 `*_media_task_get` outputSchema 一致；`channel_request_json` 零出参。
- [x] tools：契约 / parity / snapshot 测试通过（13 passed / 1 skipped）；无新增工具，计数不变。
- [x] yootun-agent：`pnpm --filter @yootun/dsh-workbench-mcp test && pnpm --filter @yootun/dsh-workbench-mcp build` 通过（40/40；tsc + tsdown + runtime bundle 校验）。
- [x] yootun-agent：`pnpm --filter @yootun/dsh-sysmgmt-workbench test && pnpm --filter @yootun/dsh-sysmgmt-workbench build` 通过（Host 21 passed；Vitest 12 files / 106 passed）。
- [x] yootun-agent：`node yootun/scripts/typecheck-tests.mjs --package dsh-workbench-mcp` 与 `--package dsh-sysmgmt-workbench` 通过（两包均 0 条类型错误；`dsh-workbench-mcp` 的 1 条 TS2741 已在 B2-1 验收补查中修复，见 §9.5）。
- [x] yootun-agent：`node tests/client/verify-bundle-stylesheets.mjs` 通过。
- [x] yootun-agent：`pnpm run test:docs` 通过（实施单相对链接可解析）。
- [x] yootun-agent：对改动目录跑 oxlint，退出码 0。
- [x] yootun-agent：最终 `build:artifacts` 后 `build:check` 通过（8 gates passed；client / host aggregate check 通过）。

### 9.2 本机联调（主智能体执行）

拓扑：`../tools.dofe.ai`（本地 PG + MCP）+ 本仓 `pnpm dsh web`（或 desktop dev）+ 本地库造 8 条样本（按附件形态，URL 用占位）。

1. `tools/list` 核对三工具在 Workbench 面广播；`*_media_task_get` 出参含 `request` / `prompt`。——实测通过：`media.get` 真实响应含 `request` 与 `prompt`。
2. 系统管理工作台出现第 4 个页签；有 `sysmgmt` 授权的账号可见，无授权账号不可见。——实测通过（第 4 页签顺序正确）；e2e 以 `workbench-access` 拦截为 `unrestricted`，授权判定逻辑未改，由其既有测试覆盖。
3. 首次切到页签：列表 + 摘要并行加载；控制台 0 错误；无重复请求。——实测通过：`media.list` / `media.summary` 各 1 次；console 0 错误。
4. 筛选类型 / 状态 / 创建人：请求参数正确；`createdBy` 在 Host 请求体、`created_by` 在 tools 参数；分页回第 1 页。——实测通过：类型 4 / 4 / 8、状态 1 / 7 / 8、创建人 `e2e-media-1208` → 8；Host 请求体 `createdBy`（list 与 summary 均带）；`created_by` 映射由 Host 单测覆盖。`media.summary` 不带 `status` 为既定口径（状态不参与摘要）。
5. 分页：上一页 / 下一页；`limit=20`、`offset=(page-1)*20`；总数正确。——实测通过：请求 `{limit:20, offset:0}`，「共 8 条 · 第 1 / 1 页」；多页翻页由单测覆盖（种子不足两页）。
6. 详情：succeeded 行显示完整 prompt、`request` / `result` JsonTree、产物卡片与有效期；failed 行显示 `MEDIA_REQUEST_REJECTED` + 通道错误码。——实测通过：成功详情含完整 prompt / 请求原文 / 返回原文 / 产物 / 「可能已失效」；失败详情含 `MEDIA_REQUEST_REJECTED` / `InputTextSensitiveContentDetected` / 不可重试。
7. 降级：用旧 tools 版本（无 `request` / `prompt`）打开详情，显示「服务端未提供完整请求参数」，返回参数仍可见。——实测通过：拦截 `media.get` 删除两字段后复现。
8. 错误：停止 tools 后打开页签，列表 / 摘要就地 error + Retry；恢复后重试成功。——实测通过：以连接拒绝注入（等价于 tools 不可达），列表「加载失败」+「重试」、摘要 warning 条、KPI 保留旧值；恢复后重试回到 8 行。
9. 窄容器 640 / 880 / 1120：KPI 2 / 3 / 6 列；表格横滚只在表内；详情单列。——实测通过：按 `yootun-kit-page` 容器宽度命中档位，视口 640 / 1300 / 1400 分别对应 2 / 3 / 6 列；表格横滚在表内。
10. 明暗主题：对比度、Tag、边框、弹窗遮罩正常。——实测通过（深色属性为 `body[data-ds-dark-theme]`）。

### 9.3 真机验收（用户执行）

前置：设置页「智能体工具」为已连接；CI 的 `tools-worker-media-generation` 在运行；CI 已部署包含 `request` / `prompt` 的 tools 版本（否则详情走降级）。

1. 系统管理工作台第 4 个页签可见；页签顺序为「员工信息 / 角色管理 / 机器人绑定 / 媒体任务」。
2. 列表状态一眼可辨：请求中 / 处理完成 / 处理失败 / 已结束；精确七态同时可见。
3. 筛选与分页可用；空结果有下一步说明；错误有 Retry。
4. 打开 succeeded 任务：请求参数（完整 prompt + 结构化摘要 + JSON 原文）、返回参数（JSON 原文 + 产物卡片 + 有效期）完整。
5. 打开 failed 任务：错误码、错误信息、通道错误码、是否可重试完整。
6. 产物链接可打开；过期链接显示「可能已失效」。
7. 浅 / 深主题、1440 / 1024 / 640 三档宽度、键盘 Tab / Enter / Escape 均通过。
8. 既有三页（员工 / 角色 / 机器人绑定）行为无回归。

### 9.4 完成定义

- tools 与 yootun-agent 的自动验收全部通过；
- 本机联调 10 项通过；
- 真机验收 8 项由用户确认；
- 实施单第 8 节回填完整；
- 无 `channel_request_json` 出参、无硬编码文案、无 `as unknown`、无提交 / 推送。

### 9.5 阶段验收记录

#### B1 tools：`*_media_task_get` 出参新增 `request` / `prompt`（2026-12-08）

- 分支：`feat/media-task-get-request`（基于 `yootun`）；本地提交，未推送、未合入。
- 改动文件：`src/tools_dofe/services/media_generation/{results,projection}.py`、`src/tools_dofe/mcp/domains/yootun/{agent,workbench}/server.py`、`docs/1116/yootun-mcp.md`、`tests/media_generation/test_media_projection.py`、`tests/yootun/test_media_generation_tools.py`、`tests/yootun/test_media_generation_workbench.py`、`tests/mcp/test_media_generation_walkthrough.py`。
- 验收命令与结果：
  - `uv run pytest tests/media_generation tests/yootun/test_media_generation_tools.py tests/yootun/test_media_generation_workbench.py -q` → 548 passed / 4 skipped。
  - `uv run pytest tests/mcp/test_tool_list_schema_contract.py tests/mcp/test_media_generation_walkthrough.py -q` → 13 passed / 1 skipped。
  - `uv run ruff check <改动文件>` → All checks passed。
- 安全核对：`projection.py` 只在注释中提到 `channel_request_json`，无 `record.channel_request_json` 访问；`request` 只来自 `request_json`；两面 `*_media_task_get` outputSchema 一致；无新增工具，registry / policies / taxonomy / 计数锁未改。
- 偏差：实施单「`request_json` 非 dict / 缺失」中的「缺失」按列值为 `None` 处理——该列 `nullable=False`，合法持久化行不存在属性缺失状态，未为非法 attribute-missing 对象加运行时 fallback。
- 结论：**通过**。进入 B2-1（yootun-agent 白名单）。

#### B2-1 yootun-agent：Workbench 白名单新增 `media` 域（2026-12-08）

- 分支：`feat/sysmgmt-media-tasks`（基于 `main`）；本地提交，未推送。
- 改动文件：`yootun/plugins/dsh-workbench-mcp/src/whitelist.ts`、`yootun/plugins/dsh-workbench-mcp/tests/workbench-mcp.test.ts`。
- 验收命令与结果：
  - `pnpm --filter @yootun/dsh-workbench-mcp test` → 40 passed / 0 failed。
  - `pnpm --filter @yootun/dsh-workbench-mcp build` → 通过（tsc + tsdown + `verify-plugin-runtime-bundle`）。
- 核对：`WorkbenchDomain` 与 `DOMAINS` 新增 `media`；`CALLER_DOMAINS['sysmgmt-workbench']` 为 `['hr', 'im', 'media']`；`workbench-access` 仍为 `['hr']`；其余 caller 未改；`domainOf('workbench_media_tasks_list') === 'media'`；`sysmgmt-workbench` 对三个 media 工具放行，对 `workbench_wx_work_list` 拒绝；`workbench-access` 对 `workbench_media_tasks_list` 拒绝。
- 偏差：保留源码既有的 `CALLER_DOMAINS: Readonly<Record<...>>` 类型标注（实施单代码片段省略），不改变行为。
- 验收补查（B3 阶段，2026-12-08）：`node yootun/scripts/typecheck-tests.mjs --package dsh-workbench-mcp` 报 TS2741——`tests/fixture-workbench-server.ts` 的 `FIXTURE_TOOLS` 未随 `WorkbenchDomain` 补 `media` 键；运行时测试不经类型检查，本单验收命令未覆盖该门禁故当时未暴露。补入三个 media 工具名后 typecheck 0 错误、40/40、build 通过，无断言基线变化；已本地提交。
- 结论：**通过**。进入 B2-2（Host action）。

#### B2-2 yootun-agent：Host 新增 `media.list` / `media.summary` / `media.get`（2026-12-08）

- 分支：`feat/sysmgmt-media-tasks`；本地提交，未推送。
- 改动文件：`yootun/plugins/dsh-sysmgmt-workbench/src/{workbench,route,handlers,errors,index}.ts`、`src/client/{locales,api}.ts`、`tests/host.test.ts`。
- 验收命令与结果：
  - `pnpm --filter @yootun/dsh-sysmgmt-workbench test` → `node --test tests/host.test.ts` 20 passed；`vitest run` 10 files / 72 passed。
  - `pnpm --filter @yootun/dsh-sysmgmt-workbench build` → 通过（tsc + tsdown + `verify-bundle-stylesheets` + `verify-plugin-runtime-bundle`）。
- 核对：
  - `SysmgmtDomain` 为 `'hr' | 'im' | 'media'`；`ACTION_SCHEMAS` / `ACTION_TOOL_MAP` 新增三个 media action，域计数 `hr=8 / im=1 / media=3`，共 12 个 action。
  - `media.list` / `media.summary` 的 `createdBy` 在 Host 映射为 `created_by`，不把 `createdBy` 透传给 tools；三个 action 均不补 `confirm`。
  - `limit` 1–100、`offset` ≥0、`id` 必填 1–64；`MEDIA_TASK_NOT_FOUND` 进入 `STABLE_ERROR_CODES`，zh / en 词条齐全；错误信封不透传上游原文。
  - 既有三页 action、reducer 与测试未改。
- 偏差：额外同步了 `src/index.ts` 与 `src/client/api.ts` 的旧注释（9 action / hr-im → 12 action / hr-im-media），无行为改动；`package.json` 描述留给 B2-3 统一更新。
- 结论：**通过**。进入 B2-3（client 页签、列表、详情）。

#### B2-3 yootun-agent：client 第 4 个页签「媒体任务」、列表、摘要、详情（2026-12-08）

- 分支：`feat/sysmgmt-media-tasks`；本地提交，未推送。
- 改动文件：`yootun/plugins/dsh-sysmgmt-workbench/src/client/{schema,flows,format,workbench-ui,WorkbenchPage,MediaTasksPage,MediaTaskDetailDialog,workbench.module.css,locales,WorkbenchIcon}.ts(x)`、`package.json`、`tests/client/{media-tasks-page,media-task-detail-dialog,workbench-page,flows,format}.test.ts(x)`、`tests/client/support.ts`、`tests/primitives-shim.ts`。
- 验收命令与结果：
  - `pnpm --filter @yootun/dsh-sysmgmt-workbench test` → Host 20 passed；Vitest 12 files / 104 passed。
  - `pnpm --filter @yootun/dsh-sysmgmt-workbench build` → 通过（tsc + tsdown + `verify-bundle-stylesheets` + `verify-plugin-runtime-bundle`）。
  - `node tests/client/verify-bundle-stylesheets.mjs` → 通过。
  - `node yootun/scripts/typecheck-tests.mjs --package dsh-sysmgmt-workbench` → 27 个检查文件，0 类型错误。
- 核对：
  - 4 个页签顺序为「员工信息 / 角色管理 / 机器人绑定 / 媒体任务」；页签与页面标题均为「媒体任务」；媒体页签无「新增」主操作。
  - 6 张 KPI（总数 / 请求中 / 处理完成 / 处理失败 / 其他结束 / 今日已计费）；状态列精确七态 Tag + 分组文案；筛选（创建人 300ms debounce + 类型 + 状态 chips）；服务端分页 20/页。
  - 详情弹窗 720px 只读：基本信息 / 请求参数（完整 prompt + 结构化摘要 + `JsonTree`）/ 返回参数（`JsonTree` + 产物卡片 + 有效期 + 过期提示）/ 错误信息；产物只给用户主动打开的链接，不内联加载。
  - 媒体页签独立于 HR 列表加载状态渲染；员工列表失败时媒体页仍可见。
  - 无 `as unknown`、无 `<img>` / `<video>` 自动加载、无 `!important`；zh / en 键集、占位符、稳定错误码全覆盖。
- 验收修复（发回子智能体后复验通过）：
  - 详情 Retry 不重新请求：`MediaDetailDialogState` 新增 `attempt`，同一行重试递增，effect 依赖 `detail.attempt`；补测试覆盖失败→Retry→成功与旧行响应不覆盖。
  - 视频结构化摘要漏 `generate_audio`：改为优先读 tools 契约的 `generate_audio`，兼容 `generateAudio`；补视频摘要测试。
- 偏差：为 locale-owned 补充了少量结构化摘要、产物字段、通道状态、更新时间、参考素材数与「详情」操作键；摘要失败提示使用 `Tag tone='warning'` 而非 kit `DataState partial`（后者无法携带专属文案）；测试 shim 增加 `JsonTree` / `useClipboardCopy` 导出，生产代码仍用官方 `/client` 入口。
- 结论：**通过**。进入 B3（本机真实 e2e）。

#### B3 本机真实 e2e：隔离 Web 实例 → 本地 tools MCP → 共享库（2026-12-08）

- 分支：yootun-agent `feat/sysmgmt-media-tasks`；tools `feat/media-task-get-request`。全部本地提交，未推送、未合入、未部署。
- 拓扑：tools `uv run uvicorn` 127.0.0.1:18001，连共享库 `tools_dofe`，按附件形态造 8 条种子（`created_by='e2e-media-1208'`，4 图片 + 4 视频，7 成功 + 1 失败，1 条产物已过期，今日已计费 5）；yootun-agent 以独立 `DSH_HOME` 启动 `dsh web` 127.0.0.1:18100，profile 含 yootun bundle 与 `yootun-access setupComplete:true`，`YOOTUN_WORKBENCH_MCP_URL` 指向本地 tools，`MODELS_API_KEY` 为本地占位值；Playwright Chrome headless，zh-CN，视口 1440 / 1300 / 640。
- 夹具边界：`workbench-access` 拦截为 `unrestricted`；HR `employee.list` / `role.list` / `binding.list` 拦截为空数据（共享库无 HR 表）；media 三个 Host action 不拦截，走真实 Host → MCP → DB 链路。
- 产物（不入库，`.ui-review/` 已 gitignore）：`.ui-review/sysmgmt-media-tasks-e2e/{scripts/e2e.mjs, scripts/seed-media.py, evidence/e2e.json, shots/01–07, logs/}`。脚本以 `node:assert` 校验，最终一轮 `E2E PASS`、退出码 0；27 次 Host 调用全部 200。
- §9.2 十项实测结果见该节逐项标注，全部通过。补充核对：首次进入页签 list / summary 各 1 次无重复；故障注入前 console 0 错误，注入后仅 2 条 `ERR_CONNECTION_REFUSED`（list + summary，预期产物）。
- e2e 发现并修复（均已发回对应子智能体修复，主智能体验收复测通过）：
  - P0 client 读取器按 camelCase 读 tools 的 snake_case 字段，真实链路下创建人 / 创建时间 / 错误码 / 过期时间 / 今日已计费全部为空（单测夹具与实现同错，故未暴露）。修复 `src/client/schema.ts`，测试夹具改为真实 wire 格式。
  - P0 Host `passthrough` 把任务级 `error`（code / message / retryable / channel_code）当作 MCP 错误信封抛出，失败任务详情无法打开。修复为仅 `requestId` 信封抛错，任务级 error 透传到详情。
  - P1 `.mediaKpiGrid` 基础规则写在 `@container` 规则之后，同 specificity 下窄容器档位永不生效（640 下仍 6 列）。基础规则移到容器规则之前。
  - 以上三项合并为一个本地提交。
  - 用户审查截图后提出：详情字段值未与标签左对齐（`<dd>` 浏览器默认 `margin-inline-start: 40px` 未重置）、状态列 Tag 与分组文案上下堆叠（单列 grid）。修复 `.detailValue { margin: 0 }` 与 `.statusCell` 改 flex 行布局，已本地提交；1440 / 1300 / 640 截图复验。
- 特性分支 HEAD 最终验证：tools 定向 pytest 548 passed / 4 skipped（重跑）；`dsh-workbench-mcp` typecheck 0 错误、40/40、build 通过；`dsh-sysmgmt-workbench` Host 21 passed、Vitest 106 passed、build 与样式门禁通过、typecheck 0 错误；改动目录 oxlint 退出码 0；`build:artifacts` 8 gates passed → `build:check` client / host aggregate 通过；`test:docs` 随本节回填提交前执行。
- 环境已清理：tools 与 Web 服务停止；`seed-media.py --clean` 删除 8 条种子；隔离 `DSH_HOME`（含本地占位 Key）已删除。evidence / shots / scripts 保留供审查。
- 局限：既有三页「零回归」由单元测试覆盖，e2e 未在真实 HR 数据下重验；多页翻页未实测；无授权账号不可见由 `workbench-access` 既有测试覆盖；真机与 CI 版 tools（含 `request` / `prompt`）未验证，由用户安排。
- 结论：**通过**。B1 / B2 / B3 全部完成；合入、真机验证、CI 部署与发版由用户安排。

## 10. 风险、安全与回滚

### 10.1 安全边界

| 边界 | 规则 | 本单落实 |
|---|---|---|
| `channel_request_json` | 永不出参 | 投影只读 `request_json`；测试断言序列化文本不含该列名或值 |
| `request_json` | 脱敏留档视图；`data:` 正文已替换为 mime/bytes/sha256 占位 | 原样作为 `request` 出参；参考图预签名 URL 仅文本展示，不自动加载 |
| 预签名 URL | 成功出参可含；日志 / 审计 / 收据不得含 | 详情只渲染文本 / 链接；不写日志；`JsonTree` 复制动作由用户触发 |
| `prompt` | 可能含用户敏感文本 | 只在详情展示；不写日志 / 审计；不进模型上下文 |
| 权限 | 系统管理工作台可见性由 `workbench-access` 控制 | 沿用 `whileAllowed('sysmgmt')`；tools 侧不加 `require_sysmgmt`（单租户 V1 既有口径，见 §10.2） |
| 传输 | 同源 Host 路由 + Workbench MCP | 不直连远端；不读 Key / Cookie / storage_state / 本地路径 |
| 错误 | 稳定码 + 受控说明 | `MEDIA_TASK_NOT_FOUND` 入白名单；通道自由文本只在详情 `error.message` 展示，不进 Host 错误文案 |

### 10.2 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| CI 未部署含 `request` / `prompt` 的 tools 版本 | 详情请求参数为空 | client 降级提示；返回参数 / 产物仍可用；部署后自动恢复 |
| `workbench_media_tasks_list` 未广播 | 页签显示「暂不可用」 | 上线前 `tools/list` 核对；客户端按 `workbench_tool_unavailable` 呈现，不白屏 |
| 产物 / 参考图 URL 24 小时失效 | 链接打不开 | 显示有效期与「可能已失效」；不自动加载；用户可复制 URL |
| `request_json` 通道形态变化 | 结构化摘要缺字段 | 只显示已知键；`JsonTree` 原文兜底；不猜未知字段 |
| 大表性能 | 列表慢 | 服务端分页 + 索引（`created_at`、`status`、`created_by`）；默认 20/页；不做全量导出 |
| 摘要与状态筛选口径不一致 | 用户误读 | KPI footnote 写明「按类型 / 创建人统计，状态筛选只作用于列表」 |
| 第 4 页加载阻塞前三页 | 首屏变慢 | 懒加载：首次切到 media tab 才请求；并行 `allSettled`，摘要失败不阻塞列表 |
| 详情在途响应覆盖 | 显示错行 | `requestSeq` / `AbortController`；关闭即失效 |
| 深色 / 窄容器样式回归 | 视觉不一致 | demo 先行；三档宽度 + 明暗主题目检；样式只用官方 token |

**权限说明**：`workbench_media_tasks_list` / `summary` / `get` 目前没有 `require_sysmgmt` 服务端角色校验，列表对所有 Workbench 面已鉴权调用方可见。这是单租户 V1 的既有口径（与抖音 / 小红书 / 视频号列表一致）。本单不改 tools 权限：系统管理工作台的入口已由 `workbench-access` 控制；若未来要求服务端也按系统管理角色校验，需要给三个工具加 `require_sysmgmt`，并评估对将来其他工作台的影响，另立实施单。

### 10.3 回滚

| 层 | 回滚方式 | 影响 |
|---|---|---|
| yootun-agent | 回退 `feat/sysmgmt-media-tasks`；或仅移除第 4 个 tab 与 3 个 action 注册 | 恢复 3 页；Host 对未知 action 返回稳定错误，不影响既有页 |
| tools | 回退 `request` / `prompt` 出参 | 旧 client 仍读 `result` / `outputs`；新 client 走降级提示 |
| 数据 | 无写操作 | 无需数据回滚 |
| 部署 | tools 回退镜像 / yootun-agent 回退客户端版本 | 按负责人安排 |

## 附录 A：CI 样本字段映射

| 表列 | 列表 | 详情 | 说明 |
|---|---|---|---|
| `task_id` | `id` | `id` | 主键；等宽 + 省略 |
| `channel` | 不展示 | 基本信息 | 当前只有 `ark` |
| `kind` | 类型 Tag | 类型 | `image` / `video` |
| `model` | 模型列 | 基本信息 | `doubao-seedream-*` / `doubao-seedance-*` |
| `status` | 状态 Tag + 分组 | 状态 Tag | 七态 |
| `channel_status` | 不展示 | 基本信息 | 视频常为 `succeeded`；图片常为空 |
| `request_hash` | 不展示 | 不展示 | 内部字段 |
| `request_json` | `prompt_preview` / `reference_count` 派生 | `request` + `prompt` | 脱敏留档视图 |
| `channel_request_json` | 不展示 | 不展示 | 永不出参 |
| `response_json` | 不展示 | `result` | 通道原始响应（白名单化） |
| `outputs_json` | `thumbnail_url` 派生（本单不内联） | `outputs[]` | 七键 |
| `usage_json` | 不展示 | `result.usage` 内 | token 用量 |
| `channel_task_id` | 不展示 | 不展示（本期） | 视频 `cgt-…`；需要时后续加 |
| `channel_request_id` | 不展示 | 不展示（本期） | 通道请求 id |
| `request_sent` | 不展示 | 不展示（本期） | 内部字段 |
| `poll_count` / `track_deadline_at` | 不展示 | 不展示（本期） | 内部字段 |
| `error_code` | 错误码列 | `error.code` | 失败 / 未知态 |
| `error_message` | 不展示 | `error.message` | 安全文案 |
| `channel_error_code` | 不展示 | `error.channel_code` | 通道错误码 |
| `created_by` | 创建人列 | 基本信息 | UUID / 账号 |
| `face` | 不展示 | 不展示（本期） | `agent` / `workbench` |
| `robot_id` | 不展示 | 不展示（本期） | 预留 |
| `created_at` / `updated_at` | 创建时间列 | 基本信息 | 本地时间 |

## 附录 B：状态与文案对照

见 §3.3。补充：

- 状态筛选选项标签：`请求中 · 排队中` / `请求中 · 生成中` / `处理完成 · 成功` / `处理失败 · 失败` / `已结束 · 已取消` / `已结束 · 已过期` / `已结束 · 结果未知`。
- KPI 分组：请求中 = `queued + running`；处理完成 = `succeeded`；处理失败 = `failed`；其他结束 = `cancelled + expired + unknown`。
- 详情状态：精确 Tag + 分组文案；`channelStatus` 为空显示 `—`。

## 附录 C：实施检查清单

- [ ] tools `MediaTaskGetResult` 新增 `request` / `prompt`，投影与测试通过。
- [ ] tools 两面工具描述与 `docs/1116/yootun-mcp.md` §4.8 同步。
- [ ] `dsh-workbench-mcp` 白名单新增 `media` 域，测试通过。
- [ ] `SysmgmtDomain` 加 `media`；`createWorkbenchCaller` 前缀校验通过。
- [ ] 3 个 action 的 schema / 映射 / handler / 错误码 / 测试完成。
- [ ] `MEDIA_TASK_NOT_FOUND` 进入稳定码与 locale。
- [ ] schema 读取器覆盖 happy / 缺字段 / 非对象行 / 非法计数。
- [ ] flows 契约测试不 mock `api.ts`。
- [ ] 第 4 个 tab、KPI、筛选、表格、分页、空 / 错 / 重试完成。
- [ ] 详情弹窗：基本信息 / 请求参数 / 返回参数 / 产物 / 错误信息 / 降级。
- [ ] zh / en locale 键集、占位符、错误码全覆盖。
- [ ] CSS 只用官方 token；640 / 880 / 1120 三档 + 明暗主题目检。
- [ ] UI demo PNG 入库并在实施单引用。
- [ ] 无 `channel_request_json` 出参、无硬编码文案、无 `as unknown`。
- [ ] 不提交、不推送，等待用户审查。
