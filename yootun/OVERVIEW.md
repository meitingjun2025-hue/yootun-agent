# yootun/ 企业定制分区

本目录是 yootun 企业定制层（迁移总纲三层定制模型的第 1 层），全部为新增文件，与官方目录（`packages/` `vendor/` `apps/` `docs/` `scripts/` `.github/`）物理隔离，上游同步时零冲突。分区导航文件为本文（OVERVIEW.md）；分区内不使用 README.md 命名。

新需求先读[四仓协作规则](docs/cross-repo-sync.md)和[功能文档模板](docs/feature-template.md)。早期迁移决策见 [docs/migration-plan.md](docs/migration-plan.md)（总纲）与 [docs/1110/00-overview.md](docs/1110/00-overview.md)（第一步总述）。

## 目录结构

| 目录 | 用途 | 填充批次 |
|---|---|---|
| `brand/` | 品牌输入单一来源：`brand.json`（名称/appId/feed/标题/validationVersion 元数据）、`assets/`（app-icon 源图、sidebar-mark、hero-mark、wordmark）、`scripts/`（素材生成脚本） | 批次 3 |
| `packages/dsh-client-ui-brand/` | 品牌前端包 `@yootun/dsh-client-ui-brand`：渲染侧栏品牌和首页头像，在 `conversation.hero.headline` 保留本地化标语，不随官方账号登录状态切换为问候语 | 批次 3 |
| `packages/dsh-client-ui-access/` | 激活前端包 `@yootun/dsh-client-ui-access`：项目 Key 激活页与门禁，Host 经 TokenHub 核对模型目录 | 批次 4 |
| `packages/dsh-workbench-host-kit/` | Host 侧共享库 `@yootun/dsh-workbench-host-kit`：同源路由信任判定与 action 分发、任务登记表、profile 锁、状态文件原子写与按 root 写队列、系统 Chrome 探测与浏览器生命周期；三工作台与 managed-mcp / media-upload 消费 | 2026-11-27（workbench-host-kit 单） |
| `packages/dsh-client-workbench-machines/` | 纯 client 数据流包 `@yootun/dsh-client-workbench-machines`：登录、单账号采集、批量采集、作品查询四个 machine 的状态与竞态守卫（无 React/DOM）；插件以 `flows.ts` 适配层接入各自 Host action 投影，页面经 `useSyncExternalStore` 订阅 | 2026-11-27（client-workbench-hooks 单） |
| `packages/dsh-client-report/` | 纯 client 报表业务页包 `@yootun/dsh-client-report`：AI 报表页组件（列表/详情双态、详情轮询、重新生成幂等、HTML 导出）、读取器、组合趋势图、词典与样式；请求函数、错误文案与作品卡指标布局由插件注入，抖音、视频号、小红书三个工作台消费 | 2026-11-27（wx-report-client 单第 1 步） |
| `packages/dsh-bundle-yootun/` | yootun 产品 bundle：自有插件 + 默认配置组层，插进 desktop profile | 批次 3 起逐批充实 |
| `plugins/` | `@yootun/dsh-*` 插件：managed MCP、Workbench 私有连接器、IM 机器人与审批、媒体上传、视频号 / 小红书 / 抖音 / 人力资源 / 系统管理工作台及[创作台](docs/1215/features/creative-workbench.md)（Host 与 Client） | 第三步 P1–P4 |
| `scripts/` | 自有工具脚本（品牌环境生成、desktop-compat 契约测试、插件 runtime bundle 校验等） | 批次 3 起 |
| `docs/` | 跨仓流程、功能文档与历史实施单；新需求按北京时间首次建立日期归入 `docs/YYYY-MM-DD/<feature>/`，在本文登记功能入口 | 已就位 |
| `AGENTS.md` | 分区 agent 约定（`CLAUDE.md` 软链指向它）：改动前必须知道的规则与指针 | 2026-11-24 |

`brand/`、`packages/`、`scripts/` 下的空位目录以 `.gitkeep` 占位，后续批次填充时移除。

## 命名约定

- npm scope 一律 `@yootun/*`（对齐官方 `@deepseek-ai/dsh-*` 模式）；
- Cordis 插件/bundle id 一律 `yootun-*` / `yootun` 前缀，避免与官方 id 冲突（patch 同 id 后层胜出，id 冲突即覆盖，是有意机制而非事故）；
- pnpm workspace 接入 `yootun/packages/*` 与 `yootun/plugins/*`（见根 `pnpm-workspace.yaml`，登记于 inline-changes #1）；`brand/`、`scripts/`、`docs/` 不进 workspace，不当包扫描。

## 功能与升级

- [2026-12-27 · 官方 0.4.0-rc.1 企业集成](docs/2026-12-27/sync-upstream-0.4.0-rc.1/OVERVIEW.md)
- [2026-12-27 · 图片参考图上限调整](docs/2026-12-27/image-reference-limit/OVERVIEW.md)（联动仓）

## 护栏文档

- [docs/cross-repo-sync.md](docs/cross-repo-sync.md) — 四仓职责、请求与身份链路、MCP 双面策略、改动速查、分支与验收规则；
- [docs/feature-template.md](docs/feature-template.md) — 规范 1.1 的分文件模板；完整功能以 `OVERVIEW.md` 为入口，小功能从 `development-guide.md` 进入；
- [docs/inline-changes.md](docs/inline-changes.md) — 第 2 层内联改动登记簿：官方目录允许触碰的全部位置，先登记后动工；
- [docs/upstream-sync.md](docs/upstream-sync.md) — 上游同步 SOP、官方 gate 波及结论、历次同步记录；
- [docs/plugin-ui-ux-standard.md](docs/plugin-ui-ux-standard.md) — 后续业务插件的统一 UI/UX 规范：官方底盘、yootun 复合组件、插件场景层与助手 Dock / 图表模式。
- [docs/test-type-safety-standard.md](docs/test-type-safety-standard.md) — 测试类型安全规范：覆盖全部测试的类型检查是分区门禁 `scripts/typecheck-tests.mjs`（官方 typecheck 不含 yootun 测试），测试底盘写法、压制写法的禁用限用与基线、出错处置流程；测试文件须被包 `test` 脚本执行。
- [docs/1110/](docs/1110/00-overview.md) — 第一步迁移分册（历史记录，按日期冻结）。其中 08 册（MCP 桌面接入契约）与 09 册（工作台迁移计划）的现行条款以 cross-repo-sync.md 为准，冲突处已在分册内标注调整日期。
- [docs/1124/](docs/1124/00-overview.md)、[docs/1125/](docs/1125/00-overview.md)、[docs/1126/](docs/1126/00-overview.md)、[docs/1127/](docs/1127/00-overview.md)、[docs/1128/](docs/1128/00-overview.md)、[docs/1130/](docs/1130/00-overview.md)、[docs/1201/](docs/1201/00-overview.md)、[docs/1203/](docs/1203/00-overview.md)、[docs/1204/](docs/1204/00-overview.md)、[docs/1205/](docs/1205/00-overview.md)、[docs/1206/](docs/1206/00-overview.md)、[docs/1207/](docs/1207/00-overview.md)、[docs/1215/](docs/1215/00-overview.md)、[docs/1217/](docs/1217/00-overview.md) — 历史实施单索引举例。旧 `docs/<MMDD>/` 目录及其实施单保留原位，不作为新需求模板。

## 红线摘要

- 官方目录零改动，允许项以 [docs/inline-changes.md](docs/inline-changes.md) 登记簿为准（总纲第 3 节三层定制模型）；
- [四仓协作](docs/cross-repo-sync.md)：Agent 负责交互与客户端审批，Tools 负责业务规则、MCP 契约和员工授权，Token 负责项目 Key、模型与计费，Deploy 负责网关与运行交付。旧产品仓、旧桌面插件及迁移分册不再定义现行职责；
- 分区导航与功能入口用 `OVERVIEW.md`，不建 `README.md`；[分区约定](AGENTS.md)区分正文版本引用与分支起点、交接记录；
- Workbench 面按域放行，yootun-agent 不持有工具名清单；Agent 面三张策略表之外的 `yootun_*` 工具 `ask`；工具数量不写进任何仓的代码、注释、测试或部署配置（cross-repo-sync 第二节）；
- yootun 分区测试不进官方 vitest scope，各包自带可自跑的 `node --test` 脚本（00-overview 第七节实施流程约定）。
