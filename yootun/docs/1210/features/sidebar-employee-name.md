# workbench-侧边栏员工名 实施单

状态：已合入并推送（2026-12-10）；真机验收待需求方执行｜ 创建：2026-12-10 ｜ 流程依据：[cross-repo-sync.md](../../cross-repo-sync.md)

## 1. 范围

做：

- 系统侧边栏品牌名 slot（`sidebar.brand.name`）显示当前激活 key 解析出的员工显示名（`displayName`）。
- 名字在 mark 右侧的剩余宽度内水平居中，随侧栏宽度自适应；mark 保持贴左，品牌图与尺寸不变。
- 未解析到员工（未激活、key 未录入、`key_not_found`、首次解析即失败而无快照）时不显示，保持现有纯 mark 方案。
- 激活 key 变化（激活、更换、移除）后自动重解析：client 订阅转发的 `credentials/reference-updated`，名称随之更新或消失。
- `dsh-workbench-access` 的 client 服务增加 employee 可订阅读面；Host 路由、tools 契约不变。

不做：

- 不显示账号、角色、工号等额外字段；不做点击、悬浮菜单或下拉。
- 不改 `sidebar.brand.mark` 的品牌图与尺寸。
- 侧边栏折叠为图标栏时不显示文字：官方 `sidebar.brand.name` slot 只在侧边栏展开时渲染。
- 不改 tools.dofe.ai、docker-helm.dofe.ai。
- 不改官方 `ui-sidebar`：官方 slot 不提供布局扩展点，居中由品牌名组件挂载时设置宿主品牌行两层容器的 flex 属性实现，卸载时还原；品牌行结构不符（上游调整 DOM）时不改动宿主，名字退回紧跟 mark 的默认排布，需要跟进适配。

## 2. 契约增量

MCP 工具、Host action、路由、稳定码：无变化。

复用 `workbench_hr_access_my_workbenches` 的既有出参 `employee: { employeeId, account, displayName }`；client 只消费 `displayName`。服务端解析链路为 `identity.models_api_key → hr_employee.llm_key`，见 tools `services/hr/admin/access.py`：命中员工时携带 `employee`（含尚未分配角色的 `no_role`）；`no_identity`、`key_not_found`、`provisioning` 不携带。

## 3. 影响面

| 仓 | 位置 | 改动 | 必改 | 依据 |
|---|---|---|---|---|
| tools.dofe.ai | — | 无 | 否 | 契约不变 |
| docker-helm.dofe.ai | — | 无 | 否 | 无新路由 / 队列 / env / URL |
| yootun-agent | `yootun/plugins/dsh-workbench-access/src/types.ts` | 新增 `AccessEmployee` 投影与未激活原因码常量 | 是 | 契约 |
| yootun-agent | `yootun/plugins/dsh-workbench-access/src/client/service.ts` | client 服务增加 employee 可订阅读面；`unavailable` 沿用上次员工；凭证变化后的解析仍报未激活时按退避复核 | 是 | 范围 |
| yootun-agent | `yootun/plugins/dsh-workbench-access/src/client/index.ts` | 以可选依赖订阅 `credentials/reference-updated`，激活 key 变化后发起带凭证变化标记的 `refresh()` | 是 | 范围 |
| yootun-agent | `yootun/plugins/dsh-workbench-access/package.json`、`tsconfig.json` | devDependencies 与项目引用加 `@yootun/dsh-client-ui-access`（取 `ACCESS_CREDENTIAL_REF`） | 是 | 范围 |
| yootun-agent | `yootun/plugins/dsh-workbench-access/tests/service.test.ts`、`tests/client-apply.test.ts` | employee 读面测试；凭证事件接线测试 | 是 | 行为随实现变更 |
| yootun-agent | `yootun/packages/dsh-client-ui-brand/src/client/YootunMark.tsx` | 品牌名组件订阅 employee，渲染 `displayName`；挂载时让宿主品牌行把剩余宽度分给名字并居中，卸载时还原；未解析返回 null | 是 | 范围 |
| yootun-agent | `yootun/packages/dsh-client-ui-brand/src/client/index.ts` | 品牌名 slot 立即占位（抑制官方 fallback），服务就绪后注入、撤回后清空 | 是 | 范围 |
| yootun-agent | `yootun/packages/dsh-client-ui-brand/src/client/brand.module.css` | 员工名单行省略 | 是 | 范围 |
| yootun-agent | `yootun/packages/dsh-client-ui-brand/package.json`、`tsconfig.json` | devDependencies、`test` 脚本与项目引用加 `@yootun/dsh-workbench-access`（仅类型） | 是 | 范围 |
| yootun-agent | `yootun/packages/dsh-client-ui-brand/vitest.config.ts`、`tests/client/yootun-name.test.tsx` | 品牌名组件渲染测试（jsdom） | 是 | 行为随实现变更 |
| yootun-agent | `pnpm-lock.yaml` | 上述 devDependencies 的 workspace 链接 | 是 | 依赖声明变更 |
| yootun-agent | `yootun/docs/1110/05-ui-ux.md` | §3.1 品牌名规格由「返回 null」改为显示员工名 | 是 | 规格随行为变更 |
| yootun-agent | [00-overview.md](../00-overview.md) | 索引登记本单 | 是 | 流程 |

## 4. 状态回填

| 节点 | 日期 | 分支 | 备注 |
|---|---|---|---|
| 文档（本文） | 2026-12-10 | `main` | 实施单、索引与分册 05 §3.1 同步 |
| tools 合入 `yootun` | — | — | 无增量 |
| docker-helm 部署测试环境 | — | — | 无增量 |
| yootun-agent 合入 `main` | 2026-12-10 | `main` | 提交并推送 `origin/main`；真机验收待需求方执行 |
| 发版 | 待回填 | — | 负责人安排 |

## 5. 验收

### 5.1 开发侧自动验收

- [x] `pnpm --filter @yootun/dsh-workbench-access build`、`test`（27 / 27）；
- [x] `pnpm --filter @yootun/dsh-client-ui-brand build`、`test`（13 / 13）；
- [x] `node yootun/scripts/typecheck-tests.mjs`（259 个文件，0 类型错误，无游离或未接线测试）；
- [x] `pnpm run lint` 与官方 gate：`verify-no-unknown-casts`、`verify-cordis-root`、`verify-export-jsdoc`、`verify-package-meta`、`verify-package-paths`、`verify-css-selectors`、`verify-theme-attributes`、`verify-empty-catch`、`verify-client-ui-i18n`、`git diff --check`；
- [x] Playwright（真实 web 启动 + 拦截 `workbench-access` 路由，默认侧栏 264px，侧栏根宽度拖到 370px / 220px 时内容宽 354px / 204px，1440 × 900 展开态与 900 × 700 折叠态）9 个场景：`ok` 有员工 → 品牌行撑满可用宽度，名字容器占 mark 右侧全部剩余宽度，文字中心与该容器中心重合（误差 ≤ 0.6px），与 mark 垂直中心对齐，mark 保持贴左 24 × 24、品牌行高 24px，排版 18px / 600 / 24px；`no_role` 有员工 → 同样居中显示；`key_not_found`、`workbench_not_activated`、传输失败 → 无文字节点，宿主 flex 属性为空、品牌行保持默认内容宽度；显示名单行省略、最长 180px（默认侧栏与 500px 超宽侧栏下均在该处省略）；侧栏拖宽后名字仍居中；拖窄后长名字在剩余宽度内省略、不压到折叠按钮；折叠态只有 mark；
- [x] 本地真实链路（tools `127.0.0.1:18001` + 身份代理 `18002` + web `18120` 未激活态独立 `DSH_HOME` + 本机库 `tools_dofe`；key A → `E001 本地管理员`，key B → `E002 本地员工二号`，两把 key 经真实激活校验与真实凭证库）：激活 key A → 侧边栏显示「本地管理员」并居中；设置页「更换 Key」为 key B → 页面未刷新，名字变为「本地员工二号」；「移除 Key」→ 名字消失并回到激活页；tools 审计 `workbench_hr_access_my_workbenches` 三次均 `OK`；
- [x] 本地真实链路首轮复现并修复「首次激活后名字不出现」：凭证事件触发的解析早于 Workbench 门禁随新凭证就绪，拿到 `workbench_not_activated` 后按 unrestricted 不再重试。修复为凭证变化触发的解析仍报未激活时沿用重试预算按退避复核；启动期解析与其他 unrestricted 原因行为不变。新增复核、预算、适用范围与接线用例；
- [x] 独立代码审查：复跑上述构建、测试、门禁与 9 个页面场景，并追加折叠 / 展开循环、首次解析失败后重试成功、StrictMode、服务撤回与替换等探测；无阻塞问题；三项应修（宿主结构识别收紧、文档状态与提交事实一致、员工单独变化的测试隔离）已修复并经第二轮复验确认，结构守卫用例的有效性缺口已补并以变异验证（移除守卫后该用例失败）；
- [x] 已激活态冷启动（重启 web 实例后直接打开，不激活、不换 key）：首次解析即 `restricted`，约 1.5 秒显示名字并居中；
- [x] 未激活复核修复经独立复验通过：移除复核分支后对应用例失败、放宽到全部解析后启动期用例失败；复核期间再次换 key、unavailable 与未激活交替、dispose、预算耗尽、显式 refresh 重置标记等边界探测通过；真实链路 5 步复跑通过。

### 5.2 真机验收

- [ ] 激活 A 员工的 key，侧边栏 mark 右侧显示 A 的显示名。
- [ ] 未激活或 key 未录入时不显示文字，品牌 mark 与布局不跳动。
- [ ] 换成 B 员工的 key 后名称更新为 B，无需重启客户端。
- [ ] 移除访问后名称消失。
