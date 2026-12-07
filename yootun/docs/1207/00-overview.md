# 2026-12-07 实施单索引

建单日期：2026-12-07 ｜ 流程依据：[cross-repo-sync.md](../cross-repo-sync.md) 第四节

本目录收纳 2026-12-07 建单的实施单（目录规则见 [cross-repo-sync.md 第四节](../cross-repo-sync.md#四实施单)）。实施单是三仓共享的唯一协调文件，固定五章（范围 / 契约增量 / 影响面 / 状态回填 / 验收），先建单再动代码；模板见 [feature-template.md](../feature-template.md)。

## 实施单索引

| 实施单 | 一句话 | 状态 |
|---|---|---|
| [infra-agent-media-generation.md](features/infra-agent-media-generation.md) | Agent 面媒体生成三工具审批入表：两个创建工具入 `TASK_WRITE_TOOLS`（复用任务写审批文案），`yootun_media_task_get` 入 `READ_TOOLS` 免审批，模型自主轮询不再弹「尚未归类」审批卡 | 开发侧验收通过，已合入 `main` 并推送（2026-12-07）；待真机验收与发版 |
| [im-bot-workspace-layout.md](features/im-bot-workspace-layout.md) | IM 机器人工作目录布局与解绑确认：三个平台统一为 `<根>/<平台>/<机器人目录名>/`（目录名取应用 id 做文件名安全化，目录由 `dsh-im-bots` 创建；微信扫码接入插件去掉写死旧目录的两行，旧目录迁移到新位置）；解绑增加二次确认，解绑流程不变（不删目录、不触碰托管会话） | 已确认（2026-12-07），实施中 |
| [im-bot-binding-aggregation.md](features/im-bot-binding-aggregation.md) | IM 机器人绑定汇总登记：tools 新增 Workbench 域 `im` 两个写工具与汇总表（唯一键为安装 id、平台与应用 id；只保存应用 id，不保存应用秘钥；带可空 `employee_id` 列，本期不写入）；`dsh-im-bots` 在绑定成功后新增一行、解绑成功后删一行，失败只记日志、不重试、不阻塞 | 已确认（2026-12-07），实施中；前置单为 `im-bot-workspace-layout` |
| [sysmgmt-workbench.md](features/sysmgmt-workbench.md) | 系统管理工作台（员工信息 / 角色管理）：tools 扩展 `hr_employee`（角色、LLM Key）并新建 `hr_role`，8 个仅 Workbench 面的工具（不进 Agent 面），迁移 0100；yootun-agent 新增 `dsh-workbench-access`（按「Key → 员工 → 角色 → 工作台集合」控制工作台注册，本期 fail-open）与 `dsh-sysmgmt-workbench`（含 Key 掩码与行内显示）；Key 解析由 Phase 2 在 tools 侧补齐 | 已确认（2026-12-07），实施中；tools `feat/hr-admin`（W1–W4）与 yootun-agent `feat/sysmgmt-workbench`（W5–W8）按实施单 §0.2 工单推进，不推送、不合入 |

## 推进顺序

两张 IM 单依次推进。`im-bot-workspace-layout` 只动本仓，先在其特性分支完成。`im-bot-binding-aggregation` 在其 `dsh-im-bots` 的绑定与解绑成功处追加上报，分支基于前者的特性分支；tools.dofe.ai 从主干 `yootun` 切开发分支实现，本仓上报阶段用本机启动的 tools 联调。合入目标分支、推送与部署等维护者通知。tools 仓的契约与实现按 [cross-repo-sync.md](../cross-repo-sync.md) 第五节走推荐序。

`sysmgmt-workbench` 与两张 IM 单相互独立，按 [cross-repo-sync.md](../cross-repo-sync.md) 第五节走推荐序（tools `feat/hr-admin` → 测试环境 → 本仓 `feat/sysmgmt-workbench`）。它使用的迁移序号是 0100：0099 已由 `im-bot-binding-aggregation` 预留，两单同以 0098 为父，后合入 `yootun` 者补 alembic 合并修订（见实施单 §2.2）。
