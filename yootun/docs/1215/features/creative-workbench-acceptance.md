# 创作台 · 图片生成与本地图库验收单

状态：**W2 Tools 执行层已验收，W3 待确认隔离测试环境与部署许可；未列出通过证据的用例均待验** ｜ 创建：2026-12-15 ｜ [开发实施单](creative-workbench.md) · [跨仓流程](../../cross-repo-sync.md) · [工作台](assets/creative-workbench/studio.png) · [批量](assets/creative-workbench/batch-dark.png) · [图库](assets/creative-workbench/gallery.png)

## 1. 验收口径

验收的是正式企业组合中的独立创作台、Tools 两面批量、普通会话审批和 Host 本机图库。离线原型只用于对齐版式与任务流程；原型刷新会重置，不具备真实生成、保存、授权和计费能力。**画板可见不等于产品通过**。

| 组别 | 执行者 | 必交证据 |
|---|---|---|
| K、T | Tools 开发 | 脱敏 `tools/list` 差异、输入/输出样例、数据库事务与任务状态、假通道调用次数及峰值 |
| P、H、A | 两仓开发 | 角色前后差异、拒绝路径、实际 Host API 读取结果、文件数量/哈希与恢复记录、审批和无密钥会话回放 |
| D | 集成与运维 | 构建与部署版本、路由实测、worker/调度器状态、限额、回退记录 |
| U、V | 需求方与测试 | 真机版本、系统与面板宽度、主题、用户操作、预期与实测、脱敏截图或录屏 |
| R | 经批准的真通道验证人 | 授权范围、实际受理与通道提交数、结果、是否出现水印、实际额度和费用核对 |

用例状态只填「待验 / 通过 / 失败 / 阻塞 / 经批准不适用」。每项需有执行人、日期、版本、环境和证据位置；缺少证据或只做了部分步骤不得写通过。顺序：无费用自动化 → 隔离环境集成 → 假通道真机 → 经批准的真实请求。没有真通道授权时 R 保持待验，明确写出未证明的范围。

**立即阻断放量**：越权、泄露凭证或参考图、同一意图重复受理/计费、额度超发、超过已配置并发、静默吞掉成功图、不确定结果自动重发、已删复活、删除误伤、存储失败冒充已保存、旧单图或视频关键路径回归。其他偏差须记录影响及责任人，不凭主观判断放行。

## 2. 环境、数据和执行纪律

- 主仓 `/home/ubuntu/projects/yootun-agent`，Tools `/home/ubuntu/projects/tools.dofe.ai`，部署 `/home/ubuntu/projects/docker-helm.dofe.ai`。先确认当前分支、各仓规则与环境归属。按[本地三仓联调方式](../../1110/10-wx-workbench-w5-local-e2e-plan.md)准备隔离的 DSH_HOME、Electron 用户目录和 `stateDir`；数据库以 Tools 已配 `.env` 的实际指向为准，不输出取值。未确认是获准测试环境时停止数据库写入、迁移、部署及队列操作。
- 准备化名员工甲、乙（两人均可创作）、丙（无创作台）、管理员（有系统管理），以及无角色、员工未匹配、初始化和凭证失效样例。测试时使用真实角色解析，不把前端手工注入 ID 当权限证据。记录变更前角色集合，事后仅还原测试数据。
- 准备 5 张独立合成 PNG/JPEG，包含带透明通道和无透明通道图片；另备重复内容异名、损坏、空文件、伪 MIME、超像素、编码前小而编码后过限的样例。用无客户信息的短提示词、4000/4001 码点、纯空白、换行与中文表情样例。不得上传真实个人素材。
- 假通道能按**指定槽位**控制完成顺序与结局、记录实际调用数/并发峰值/脱敏请求字段，模拟 400、429、5xx、读超时、空结果与过期下载。用可推进时钟、屏障、受控 Promise、独立数据库连接和可跟踪的临时目录，不靠真实睡眠、碰运气的线程竞争或固定共享端口。默认禁用外部付费通道。
- 主样例：`N=4`，顺序先 3、再 1，4 明确拒绝，2 暂停；此时应与[画板 B](assets/creative-workbench/batch.png)一致。释放 2 成功后应为 `partial`、3 张成功、1 张失败；再单独跑一组令 2 为未知，结果为 `unknown`、2 张成功、1 张失败、1 张未知。所有组均从干净的独立意图开始。
- 证据保存在忽略目录 `.ui-review/creative-workbench-acceptance/` 或受控测试系统。记录测试批次别名、槽位、时间、状态、计数及摘要即可；截图遮盖真实身份、密钥、私有路径、完整提示词、请求正文和签名链接。不要把敏感运行目录、网络抓包和付费凭证归档到文档。

## 3. 开发侧自动验收

### 3.1 执行命令与测试接线

以下为**产品代码具备后**的命令，不是本次已运行清单。先在对应仓根执行，失败要保留首个可复现错误。新用例落入相应包现有测试入口；不可通过跳过新增测试、放宽全仓基线或只跑 mock 获取通过。

```bash
# Tools：只核对当前迁移头；pytest 显式排除外部付费组
cd /home/ubuntu/projects/tools.dofe.ai
uv run alembic heads
uv run pytest -q -m 'not external' tests/media_generation/ \
  --ignore=tests/media_generation/test_media_migration_0098.py \
  tests/yootun/test_media_batch_entrypoints.py \
  tests/yootun/test_media_generation_tools.py \
  tests/yootun/test_media_generation_workbench.py \
  tests/yootun/test_workbench_hr_admin.py \
  tests/yootun/test_workbench_hr_admin_access.py \
  tests/yootun/test_workbench_hr_admin_creative.py \
  tests/yootun/test_workbench_douyin_account_members.py::test_alembic_heads_is_single_0103 \
  tests/hr_comp_time/test_hr_admin_roles.py \
  tests/yootun/test_contract.py tests/yootun/test_schema_parity.py --tb=short
```

`test_workbench_douyin_account_members.py` 仅运行上列无数据库夹具的迁移图节点，不扩展为目录或整文件。旧版 `test_media_migration_0098.py` 会单独创建和删除临时数据库，不在本次指定数据库的后续命令中执行。T01 由 `test_media_migration_0104.py` 在指定 PostgreSQL 库中新建独占 schema，执行与本次变更相关的旧迁移和 0104；不以此声称验证了完整空库迁移链。

在 `tests/media_generation/` 内补批量受理、预算、仓储、运行、投影和对账覆盖，复用 `test_media_runtime_fake_channel.py`、`test_media_reconcile.py`、`test_media_budget.py`、`test_media_ai_usage.py` 的夹具。若 PostgreSQL 并发测试有额外入口，须在交付时补录实际命令和数据库类型。`tests/media_generation/test_external_ark.py` 还包含视频等外部请求，不属于本单默认命令，也不能用整文件代替最小图片付费验证。

```bash
# 主仓：安装工作区依赖并已有开发构建后，按受影响包执行
cd /home/ubuntu/projects/yootun-agent
set -e
for pkg in dsh-workbench-mcp dsh-workbench-access dsh-managed-mcp \
  dsh-sysmgmt-workbench dsh-creative-workbench dsh-bundle-yootun; do
  pnpm --filter "@yootun/$pkg" --fail-if-no-match test
  pnpm --filter "@yootun/$pkg" --fail-if-no-match build
  node yootun/scripts/typecheck-tests.mjs --package "$pkg"
done
node yootun/scripts/self-test.mjs
pnpm run build:artifacts
pnpm run build:check
git diff --check
```

- 若变更影响其他企业包，补跑相关包；新包缺失、过滤器无匹配、测试数为零都不是成功。确认新测试包含在 `package.json` 的 `test` 或 Vitest `include`，且有运行时样式与 bundle 验证。CI 范围与其他门禁按仓库当日规范执行，不以本清单免除。
- Agent 审批与工具说明的模型可见或会话可见变化，用无密钥录制回放覆盖，按实际新增场景名运行 `pnpm run test:snapshot -t '<实际场景名>'` 并记录命中数。非会话 UI 期望留在所属包，不能将静态 Demo PNG 当回放快照。

### 3.2 K · MCP 一致性

| 编号 | 操作 | 预期与核对点 |
|---|---|---|
| K01 | 两面分别执行 `tools/list`，比较图片 create/get，读取旧客户端样例 | 工具名不变；`count` 为外层可选整数、1–4、默认 1；双面输入约束及成功/错误输出联合一致。视频无 `count`；不要求工具总数等于某常量 |
| K02 | 在两面调用省略数量、显式 1、2、3、4；分别传 `null,true,false,"2",1.5,0,-1,5`、`request.count`、未确认与空键 | 合法数量各只一次创建；1 返回旧投影，2–4 有 `requestedCount`。非法输入在真实 `tools/call` 拒绝，无任务、预算或通道副作用；未确认不预占收据 |
| K03 | 取主样例的中间与最终结果，比较真实 FastMCP 输出和 Host 投影 | `items` 顺序 1–4，最初 1、3 指向输出下标 0、1，2 成功后 3 改指向 2。每个输出七键，无无效 `error:null`，时间带时区，结果未重复入库 |
| K04 | 覆盖全排队、仅 1 运行其余排队、全运行、部分运行且已有结果、全成功、部分失败、全失败、成功混未知、取消/过期混合；注入缺项、错索引和计数不守恒 | 严格符合[实施单 §2.3](creative-workbench.md#23-查询序号和聚合)的优先级；部分成功不丢，未知不误当失败；非法投影显式报错，不以空表替换原结果 |
| K05 | 强制输出 `MEDIA_MODEL_NOT_ALLOWED`、`IDEMPOTENCY_CONFLICT`、任务失败和工具错误；重放旧视频与单图 | 错误保留原结构和稳定码，不被 SDK 改为通用校验失败；旧结果的 `robotQuota`、`robotId`、`outputs` 及可选键按原规则存在或省略 |

### 3.3 T · 受理、调度和计费可靠性

| 编号 | 操作与故障注入 | 通过标准 |
|---|---|---|
| T01 | 在获准的隔离迁移环境留旧任务与成功收据，执行后继迁移；写非法父子组合、未验证子项、重复原始载荷和重复序号 | 旧 ID、数据和投影不变；外键、唯一、范围与同空约束生效。存在批次或已验证员工单图时拒绝丢失数据或归属的降级 |
| T02 | 创建四张并在插入第三行抛错；另跑完整成功事务 | 失败不留半批、无投递、预算未消耗；成功恰好一父四子、一个原始载荷、一个受理快照。列表、汇总及预算增 4 而非 1 或 5 |
| T03 | 分别设置剩 3、剩 4、全局 0、员工 0；在业务日边界受理 | 剩 3 拒绝整批，剩 4 正好通过；全局 0 禁新受理，员工 0 沿原语义；同批不分裂到两个计数日 |
| T04 | PostgreSQL 不同连接用屏障并发申请最后 4 个单位；再同时提交同一键 | 预算不会超发；同键只落一批，其余得到处理中或同一快照，不出现第二套子任务。记录最终行数与锁竞争结果 |
| T05 | 无 `count` 的旧成功收据以 1 重放；同键改变数量、模型、引用顺序；模拟预占后退出、受理后响应丢失、确定性拒绝 | 旧键可重放；异参冲突；未决不得重复执行；成功回放同 ID、queued 快照、无二次扣额；只有确无副作用拒绝可释放收据 |
| T06 | 两个 worker 进程，员工甲乙、两面、单图和多图混跑；先用默认账号并发 C=2，再配置 C=1 重测 | 实测通道同时在途峰值 ≤C；排队者不占运行租约，不阻塞工作进程；非空闲状态有序推进。若有频率限制，同时验证窗口内启动数 |
| T07 | 乱序重复投递、丢失一条发布消息、重新启动调度器；释放额度后唤醒 | CAS 仅一人认领；对账补投未执行项，最终每槽最多一次实际通道提交。队列消息只有任务 ID，无图片、提示词或账号凭证 |
| T08 | 在提交 `request_sent` 前、提交后 HTTP 前、上游收件后响应前分别终止 worker；触发租约回收 | 明确未发送按失败；标记已发但不明一律未知；不自动重发。用屏障让回收与发送标记竞争，不能依据旧读把已发标成未发 |
| T09 | 假通道分别返回 400、429、5xx、超时、空图、非法 URL 和异常多图；另让迟到成功撞上已回收任务 | 逐项按原通道分类或安全的未知态结束，其他槽继续；无自动补图、无额外可见作品，迟到结果不覆写终态或重复入账 |
| T10 | 先完成一张，检查共享载荷；令最后两项并发结算，夹入软限/队列超时与重启对账 | 仍有活动项时载荷可用；最后结算后清空，异常残留被对账修复。无原始内容进入脱敏视图、日志、收据或 `AIUsageEvent` |
| T11 | 统计主样例、重放和重复消息下的预算、`AIUsageEvent`、管理列表与汇总 | 按受理四单位计预算，父行无用量；真实用量按既有计量条件每项最多一次，不能从失败或未知推断零费用，管理页仍按执行任务统计 |
| T12 | C=1，用受控时钟模拟长耗时四张、队首失效、已有积压和发布失败 | 正常容量配置最后一项有机会启动；过期只针对仍 queued 者。无永久饥饿、忙等、重复投递风暴；记录实际超时与配置复核结果 |

### 3.4 P · 员工角色和归属

| 编号 | 操作 | 通过标准 |
|---|---|---|
| P01 | 管理员新增、编辑角色，先勾原五项，再全勾，再只选创作台；读回并重新登录 | 顺序与 `creative` 一致，旧值无损；新增入口恰好一个；不自动给旧角色增加权限。未知 ID、超长集合被拒绝 |
| P02 | 丙、无角色、无身份、未命中、初始化无员工、权限查询失败时尝试打开面板、直接调 Host 及 Workbench 创建 | 未授权无个人数据、无生成；旧共享服务即使降级开放也不授予本机读写，不创建共享匿名图库 |
| P03 | 乙使用甲的新员工单图 ID、批次号、子任务号、意图键、本机 run/asset ID 尝试查询、重放、读图、收藏和删除 | 不回显甲的记录、URL、提示词、文件或存在性；甲的数据不变；服务端只按已解析员工账号匹配 `created_by`，不接受前端指定账号或网关回退值。管理详情不授予跨员工重放或本机图库访问权 |
| P04 | 回归原有角色写入参数、管理列表、汇总、单任务详情与历史调用方；生产首次授权前记录管理员使用的新版客户端版本与确认日期 | 角色写入无新增客户端版本参数。唯一的系统管理员确认已升级且不再用旧版编辑角色；未确认前不发放 `creative`。此项依靠发布流程，不是服务端版本拦截。管理员可查看其他员工任务详情；列表、汇总与创建人筛选语义不变，不新增服务端角色门禁。创作台不调用这两项接口。历史任务不回填，原查询可用；保留旧接口跨员工摘要与缩略图的风险记录 |
| P05 | 同角色甲换乙，或在下载、生成、详情打开时撤权；随后恢复甲 | 入口、缓存、对象 URL 和在途响应按身份代次失效；乙不闪现甲数据，原文件不被误删。甲恢复授权可继续查询已受理任务 |

### 3.5 H · Host、传输和文件

| 编号 | 操作 | 通过标准 |
|---|---|---|
| H01 | 真实同源路由发送错误方法、来源、action、体积、伪字段及合法请求；测试文件路由同样的拒绝路径 | 405/403/400/413 与业务错误清楚区分，无任意工具转发、路径读取或跨员工文件访问。成功文件 no-store、正确 MIME、下载名安全 |
| H02 | 拦在真实 `api.ts` 外侧，把 Host 成功、HTTP 200 错误、413、非 JSON、断网、错误 MCP 信封送进 `flows.ts` 与 UI | 抛出的 `HostActionError` 被正确消费；未激活、未广播、拒绝、断网、协议错误分别提示并提供有效动作。不能用 mock api 跳过解析 |
| H03 | 0/1/3/4/5 张本地与图库混合，乱序完成解码；检查假通道收到的字段与网络调用 | 0 省略、1 字符串、多张有序数组；图库由 Host 展开。相同输入无重复，N=4 只向 Tools 传一份；无 TOS、独立素材上传或浏览器直连 Ark |
| H04 | 第六张、重复内容、坏图、伪 MIME、损坏 Base64、超解码像素、透明条件不符、4001 码点和编码后超限 | 非法输入有原因，不清空合法项；不截断、压缩、降档或发送生成请求。分别测 Host、完整 MCP、通道 JSON 的临界值及超 1 字节 |
| H05 | 快捷键和点击同时提交；浏览器超时、Host 成功写 ID 前中断、Tools 响应丢失、同意图异摘要 | 只建一个本地意图；已知 ID 恢复 get；缺 ID 的不确定意图不自动重建；同 ID 异摘要拒绝。无持久化 Base64 |
| H06 | 同一批同时开两个页面，反复切页、卸载、重启，注入迟到响应及读超时 | 每批 Host 至多一个 get 在途，退避有界；界面离开不取消远端。旧快照不回退结果；可暂停、恢复读，无重复生成 |
| H07 | 用主样例先保存 3、再保存 1 和 2，重复刷新，检查文件与索引 | 每个 `(runId,index)` 仅一个作品，内容哈希与对应输出一致；3 不因输出下标变化变成 2。无需收藏即永久保存 |
| H08 | 注入下载断流、非受信目标、异常重定向、超大响应、磁盘满、无写权限和链接过期 | 不读取非批准资源，不暴露未完成文件；失败不冒充已保存，重试只取同产物；过期明确提示，不调用 create |
| H09 | 分别在临时写入、原件移动、缩略图失败、索引更新前后终止 Host，再启动；另删缩略图或原图 | 预登记可恢复，无半截成品或重复卡片；缩略图可重建，原图缺失提示明确；已落盘作品超过远端有效期仍可用 |
| H10 | 同一作品连续设置两次收藏，再取消；模拟写失败、坏索引、新版本索引、两个进程打开同一数据根 | 设置而非翻转；失败回滚，损坏或不支持版本不被空值覆盖；只有一个写者，无丢更新。锁不可用有明确反馈 |
| H11 | 取消删除、确认删除、重复点击；在原件删除后缩略图删除前制造文件占用或进程中断；让旧保存回调晚到 | 取消零改动；失败保持待清理且不报成功；重启续删，最终原件、缩略图、临时件、记录、收藏及引用均清除，已删不复活。下载副本、其他槽和远端记录仍在 |
| H12 | 压测多批滚动浏览，反复装卸插件、切换身份；检查文件句柄、对象 URL、前后台计时器、日志与临时文件 | 分页只读缩略图，无全量原图预载；结束后无持续增长的未决任务或监听器。日志无原图、提示词、完整 URL、路径和凭证；超时关闭有诊断，迟到写被隔离 |

### 3.6 A · 普通会话

| 编号 | 操作 | 通过标准 |
|---|---|---|
| A01 | 在真实企业组合新会话要求「同一提示词生成四张图」，先拒绝，再以新意图同意 | 一张审批卡清楚显示 4 张和费用风险；拒绝时无 Tools 创建，同意一次只调用 `yootun_image_task_create` 一次且 `count:4`，不发四个单图请求 |
| A02 | 不指定张数，再传非法数量；检查中英文、原始工具参数与分类 | 默认显示 1；非法值不伪装成 1、不执行；中文英文等价，模型可见 reason 符合原规则；其他工具审批不受影响 |
| A03 | 连续查部分成功与 `unknown`，让查询临时断网；再次主动发起新生成 | `yootun_media_task_get` 免审批；成功和未知分开说明，不承诺已入图库，未知不自动重发。新写请求重新审批 |
| A04 | 尝试从普通会话使用 Workbench/Catalog，回放旧单图、原视频和新增批次录制 | 两私有面仍拒绝；没有本机图库或任意本地附件读取能力；Agent 产物不出现在创作台图库，旧调用与无密钥回放通过 |

## 4. D · 三仓联调与部署验收

执行前由运维确认测试环境、共享依赖和测试队列已隔离。部署仓不是业务实现仓。不要以本机直连代替测试网关，也不要通过生产通道调试故障注入。使用既有测试身份和 MCP 客户端完成初始化、`tools/list` 分页与 `tools/call`；如以 curl 验证，按当前网关协议携带测试身份和会话上下文，不在文档、终端回显或截图中记录密钥。

| 编号 | 操作 | 通过标准 |
|---|---|---|
| D01 | 对照[联调分册](../../1110/10-wx-workbench-w5-local-e2e-plan.md)检查 PostgreSQL、Redis、RabbitMQ、Tools `health` 与 `health/ready`，校验迁移头，确认媒体 worker 及对账器版本一致 | 环境可识别，假通道已启用且不可误连真实 Ark；`tools.media_generation` 有消费者，旧 worker 不再取新批次 |
| D02 | 分别连接本机 `/mcp/yootun-agent`、`/mcp/yootun-workbench` 和测试网关 `/mcp/tools/yootun/v1/agent`、`/mcp/tools/yootun/v1/workbench`，按 K01 对照 | 两面实际广播一致，Agent 看不到工作台工具；测试网关与本机均能接收批量参数和完整输出联合。验证无新 URL、无新队列 |
| D03 | 隔离企业组合，使用 `YOOTUN_AGENT_MCP_URL`、`YOOTUN_WORKBENCH_MCP_URL` 指向测试端；从 UI 和会话各发一批，观察实际 worker 与假通道，重启一次 Host | 一个点击/审批对应一个 MCP 创建、一个外部 ID，跨面共用账号并发上限；工作台自动落盘，会话不入库。实测参考图经过网关后的临界体积，记录限制层 |
| D04 | 停新批次写，继续查询并排空已受理批次；演练管理端回退时暂停编辑角色，模拟旧服务未支持 `count`、旧 worker 混入及回退 UI | 新批次受理被阻断，单图、查询、结算和本机数据仍在；不能降成一张或自动换面。旧 worker 不消费共享载荷，回退期间不从旧端保存角色，原授权和数据保留 |

## 5. U · 真机逐步操作（需求方执行）

使用已安装、包含新插件的测试版本和甲的授权账号，先在假通道上完成主流程。以下「生成」均指用户明确点击；只有第 7 节可切真实计费通道。每项异常记录操作前后画面、任务别名及实际结果。选择参考图时使用第 2 节的本地合成图片。

| 编号 | 怎么操作 | 期望看到什么 |
|---|---|---|
| U01 | 首次打开侧栏「创作台」 | [F 首屏](assets/creative-workbench/empty.png)：只有工作台、图库两个页签。Seedream 5.5、自动、1K、1 张；空白不能提交，无 Provider、水印、视频或画布选项 |
| U02 | 只输入一句提示词，按 Enter 换行，再点生成 | 按钮为「生成 1 张」，旁边有额度和费用提示；无需第二次确认。正常进行态只见「生成中」，没有已等待、预计时间、队列位置或百分比 |
| U03 | 依次试选 2、3、4 张，在四张时使用主样例的乱序返回 | 主按钮与数量一致；没有多余空槽。[B 混合态](assets/creative-workbench/batch-dark.png)中成功图可立即打开，第 2 张回来后第 3 张不挪位、不被覆盖。最后三张保留，失败一张可辨 |
| U04 | 只重做失败的第 4 张，再查看原批次；另开一批使一张结果未知 | 用户确认新生成的只有一张，原批不变；未知明确提示可能已计费，不自动重发或诱导当作免费重试 |
| U05 | 选择一张本地图片，再加图库图，拖入或粘贴多图，前移后移并移除；尝试重复和第六张 | [A 参考条](assets/creative-workbench/studio.png)顺序与提交一致，无需切换模式或预先上传素材。错误有明确原因，不丢已有项。删光参考即恢复文生图 |
| U06 | 切换两种模型、1K/1.5K/2K、自动/方/横/竖比例及高级设置，尝试 JPEG+透明、5.0 Pro 无透明通道输入 | 普通路径选择少；不支持项不误送，冲突有说明。透明条件满足后可用；自动档与固定宽高、默认无水印按请求证据核验 |
| U07 | 生成期间切图库、切其他面板再返回；输入新草稿后点不同历史；关客户端再开 | 离开不重复创建；同一插件生命周期草稿不被历史覆盖。应用重启后已受理 ID 继续查，已落盘作品仍在；不要求恢复未提交本地文件 |
| U08 | 打开[图库 C](assets/creative-workbench/gallery.png)，点收藏，切已收藏，按提示词搜索，取消收藏、清空筛选，重启 | 一张一条；收藏只改变筛选，不复制或删除原图。筛选无结果与空图库提示不同；重启后收藏值和已保存文件一致 |
| U09 | 从[详情 D](assets/creative-workbench/detail.png)放大、缩小、下载。用受控时钟令远端链接过期再打开、下载 | 可读实际参数和完整提示词；本机原图能正常显示、下载，内容与原件一致，不依赖过期链接。列表不一次下载所有原图 |
| U10 | 对同一张先选「复用参数」，再选「继续创作」，测试草稿覆盖提示和取消；最后点「新建创作」 | 复用不带旧参考，继续创作只带选中成图；均回填参数、数量为 1、不自动生成。取消不丢草稿；新建恢复默认，不删历史 |
| U11 | 模拟保存时无空间，恢复后重试保存，再看已过期且从未保存成功的一张 | 明确是保存失败而非生成失败；恢复后只取同一产物，无新费用。已过期只能说明未能保存，不出现假成功 |
| U12 | 已收藏图先下载独立副本，打开[删除确认 E](assets/creative-workbench/delete.png)，先取消再确认；刷新并重启 | 取消时记录与文件都在。确认后图库、收藏、历史引用、原图和缩略图均消失，下载副本和其他作品仍可用，远端任务未删。开发人员补文件侧证据 |

## 6. V · 视觉、权限与回归

| 编号 | 操作 | 通过标准 |
|---|---|---|
| V01 | 按[实施单画板索引](creative-workbench.md#12-ui-demo-与设计依据)在明暗主题核对 A–I，切中英文，使用长提示词和长模型名 | 视觉跟随应用，正文、按钮、输入、浮层与现存工作台一致；作品不变色，状态不只靠颜色，生产不出现原型控件和模拟作品 |
| V02 | 以**面板宽度**测 1360、1120/1119、880/879、640/639、390，调侧栏宽度及 200% 缩放 | 三栏、[两栏](assets/creative-workbench/compact.png)、[堆叠](assets/creative-workbench/stack.png)、[单列](assets/creative-workbench/mobile.png)正确切换。无页面横向溢出、焦点丢失或被遮挡的生成、关闭、取消、删除按钮 |
| V03 | 仅键盘依次填写、切数量、选参考、开详情、取消删除、返回；输入法合成、多次 Ctrl/Cmd+Enter、触屏、减少动效 | Enter 不误提交，连击防重，Tab 顺序与焦点回归合理；触屏不依赖悬停，关键触达区至少 44×44；缩放与减少动效不妨碍操作 |
| V04 | 管理员给丙添加再撤销创作台角色，甲、乙在同一设备切换；核对 Workbench、系统管理、普通会话三个入口 | 按有效权限显示，不出现重复入口、泄露或误删。创作台授权与 Agent 工具审批互不替代；会话查询不重复审批 |
| V05 | 打开视频号、小红书、抖音三个原工作台及 HR、系统管理，检查原角色编辑、媒体详情、原素材上传与机器人视频任务 | 入口顺序和既有角色不丢；无父批次重复统计，原视频与上传链路不因创作台改变，不执行额外真实计费操作 |

## 7. R · 真实通道最小验证

**未获明确授权不得执行**。验证前写清本次批准的模型、账号、最大张数和费用上限；假通道的结论不得转写为火山真实结果。以下按预算逐项安排，不因某项失败擅自补单，不运行包含真实视频的整组外部脚本。

| 编号 | 真实操作 | 记录和停止条件 |
|---|---|---|
| R01 | 在明确获批后用默认模型、自动比例、1K 生成 1 张 | 对照受理、通道、保存三处；核实 `watermark:false`、成图、实际尺寸、格式与可见水印，重启后可读。参数拒绝或费用异常立即停 |
| R02 | 在另有相应额度时，以批准的合成参考执行一个四张批次 | 一次 MCP 创建，最多四次通道提交、符合批准的在途上限。记录最先与最后结果、失败或未知、保存数及费用，不能把一次受理说成一次计费 |
| R03 | 按批准范围核验第二模型及固定比例代表组合，至少一次经普通会话审批 | 核对两面一致、像素表和参考输入确实可用；其余未经验证的组合单列。不得因验证范围不足宣称整张模型矩阵已通过 |

## 8. 证据、清理与结论回填

### 8.1 开发前基线（2026-12-15）

主执行者在 `feat/creative-workbench` 的产品改动前运行以下命令，共 276 项，275 项通过。`dsh-managed-mcp` 25、`dsh-workbench-mcp` 41、`dsh-workbench-access` 27、`dsh-sysmgmt-workbench` Host 24 与 Client 120 项均通过。`dsh-bundle-yootun` 通过 38/39，独立复跑仍有一项失败：[飞书扫码绑定测试](../../../packages/dsh-bundle-yootun/tests/im-composition.test.ts)第 636 行读取到 `saving`，预期 `succeeded`。该失败早于创作台代码，不计作创作台产品用例通过，后续组合回归须单独对照。

```sh
pnpm --filter @yootun/dsh-workbench-mcp --filter @yootun/dsh-workbench-access --filter @yootun/dsh-managed-mcp --filter @yootun/dsh-sysmgmt-workbench --filter @yootun/dsh-bundle-yootun --workspace-concurrency=2 --fail-if-no-match test
```

数据库基线：Tools `.env` 指向的 PostgreSQL 已从 `20261209_0102` 升至 `20261214_0103`，核对新增七列、约束及原表行数。该迁移不含创作台表，不计为 T01。后续数据库测试仅操作本轮隔离数据，禁止清空共享表或降级。

Tools 开发侧执行下列无付费通道检查：媒体 549 项通过、4 项外部用例排除，HR 与双面契约 121 项通过。媒体迁移 `0098` 在一次重复运行中出现 setup 错误，单独复跑 6 项通过，原因未确认。兼容夹具验证的是引入 `count` **之前**两面的行为，W2 上线新参数时须把旧的无 `count` 断言切换为 K01、K02 的新预期，并保留视频与旧键回归。

```sh
uv run pytest tests/media_generation -m 'not external' -q
uv run pytest tests/yootun/{test_workbench_hr_admin,test_workbench_hr_admin_access,test_contract,test_media_generation_tools,test_media_generation_workbench}.py -q
uv run ruff check tests/media_generation/test_media_image_compat_baseline.py
```

主执行者复验发现，样例校验器把「运行中混排队」判成全排队，还允许失败或未知槽引用成功产物。修复后独立执行 `tests/media_generation/test_media_image_compat_baseline.py`，25 项通过；再枚举 2–4 张全部排队与运行组合、反转状态并注入两个非成功槽错误下标，共 58 个正反例通过。样例位于 Tools `tests/media_generation/fixtures/creative_batch_samples.json`。这些结果只证明基线和样例，不代表批量产品已通过 K/T 组验收。

### 8.2 数据层复验（2026-12-15）

主执行者在 Tools 根目录先执行 `uv run pytest -q tests/media_generation/test_media_migration_0104.py`。核对 `.env`、Alembic 配置、唯一后继版本和迁移前数据摘要后，使用 `alembic.command.upgrade` 升至 `20261215_0104`，核对外键、唯一键、批次检查约束与调度索引。升级后运行 `uv run pytest -q tests/media_generation/{test_media_migration_0104,test_media_repository,test_media_acceptance}.py`。未在共享业务表执行降级或插入测试批次。

批次投影：使用 `tests/media_generation/test_media_batch_projection.py` 的输入构造器，倒序传入 2、3、4 张的所有七态组合。主执行者逐组独立核对聚合状态、成功下标顺序与模型往返，49 + 343 + 2401 = 2793 组通过。两轮修复后，错误产物、错误下标、计数与状态冲突、缺少必填键等 21 个反例均被拒绝。此处不包含真实 MCP 与 Host 联调，K03、K04 的端到端结论仍待验。

主执行者执行 `uv run pytest -q -m 'not external' tests/media_generation/{test_media_batch_acceptance,test_media_batch_budget,test_media_budget,test_media_acceptance}.py`，114 项通过。另复用 `tests/media_generation/conftest.py::pg_batch_schema_engine`，在 `.env` 指定库的独占 schema 内，从 `src/tools_dofe/mcp/domains/yootun/media_operations.py` 直接受理，单独核对下表的行数、收据、摘要和投递记录。每条物理连接检查当前 schema 与搜索路径，投递替换为内存记录器，员工为合成数据。未连接 broker 或 Ark，不以重放时补投的消息数推断真实通道提交数或费用。

编排层首轮修复后，执行以下受影响分片（不含另建数据库的旧迁移夹具，也不触发外部通道）。共 1052 项通过、4 项外部用例未选择。另在隔离 PostgreSQL 中注入缺失 ID、空白 ID、无持久化行、与父行数量不符的收据，四项均拒绝且未改收据或投递；提交后投递会话关闭抛错仍返回成功。仓储按批次读父行和四个子项共两次查询，不取通道请求原文、响应、用量，关闭会话后仍可聚合。此处计数不含先查单任务 ID 的入口查询。

```sh
uv run pytest -q -m 'not external' tests/media_generation/ --ignore=tests/media_generation/test_media_migration_0098.py tests/yootun/{test_media_generation_tools,test_media_generation_workbench,test_workbench_hr_admin,test_workbench_hr_admin_access,test_contract,test_schema_parity}.py --tb=short
```

第二轮修复后重跑同一分片，1059 项通过、4 项外部用例未选择。另用 0104 的隔离 schema 夹具标记 0097，执行 `test_media_migration_0098.py::test_columns_match_orm_and_spec`，确认实际 0098 旧表列集合与现有 ORM 的差异仅为 0104 新增的四列，未运行旧夹具的建库和删库操作。Tools 本阶段改动的 Python 文件均通过 `uv run ruff check`。

主执行者在独占 PostgreSQL schema 中直接调用双面编排，使用合成员工解析结果与内存投递记录器。每面分别受理 1、2、3 张；保持原键和请求摘要，将两张快照换成三张或单张、将三张换成两张、在单张快照附加 `requestedCount: null`。两面共 8 次均返回 `IDEMPOTENCY_CONFLICT`，收据内容不变、无投递。恢复后 6 次正常重放均返回原 ID，仍为 12 个执行任务、4 个批次、6 张收据。

### 8.3 角色与迁移链复验（2026-12-16）

主执行者在 Tools 根目录执行 `uv run pytest -q tests/yootun/{test_workbench_hr_admin_creative,test_workbench_hr_admin,test_workbench_hr_admin_access}.py tests/hr_comp_time/test_hr_admin_roles.py --tb=short`，88 项通过。另核对 `workbench_hr_role_create` 和 `workbench_hr_role_update` 的参数名，均未新增客户端版本参数。角色写入顺序覆盖六项的 720 种排列；通过 `pg_batch_schema_engine` 在指定 PostgreSQL 的独占 schema 内创建合成角色和员工，逐一写入六项工作台的 64 种子集，每次另开会话读取员工、工作台和创作台及系统管理的明确授权，结果均与子集一致。另验证初始化、解除角色及新建和修改共六组非法输入。此处未操作生产角色，也不代表管理员已经升级。

0104 追加后，`tests/yootun/test_workbench_douyin_account_members.py::test_alembic_heads_is_single_0103` 仍要求唯一迁移头为 0103，单独执行时失败。修复后以 `uv run pytest -q` 指定该节点，1 项通过；`uv run alembic heads` 仅列出 `20261215_0104`。测试检查单一迁移头、0103 在迁移链上且 0104 直接继承 0103，未修改 0102 → 0103 的迁移目标。

### 8.4 双面入口与执行层复验（2026-12-16）

主执行者通过 `tests/yootun/conftest.py` 的 FastAPI 网关调用两面 `tools/call`，在指定 PostgreSQL 的独占 schema 建立合成员工、角色、任务、批次及收据表。入口和提交后的短会话均绑定该 schema，网关身份使用合成值，员工和角色由实际服务解析。投递只记录任务 ID，不接 broker 或图片通道。测试结束已清理本轮 schema。

- 两面各拒绝 8 种非法外层数量和 1 种内层数量。只有管理权限、无角色、未匹配员工的 3 次 Workbench 创建也被拒绝。以上 21 次调用后，任务、批次、收据、投递均为 0。
- 同一员工用同一键在两面各受理 4 张，得到不同父 ID。共 2 个批次、8 个执行行、2 张收据、8 条子 ID 消息。按 3 → 1 → 4 → 2 修改各槽的模拟结果，每一步通过真实 MCP 取回，文本与结构化出参一致。Workbench 最终为 `partial`（成功 3、失败 1），Agent 为 `unknown`（成功 2、失败 1、未知 1）。未以此代替 worker 执行、Host 保存或真实计费证据。
- 两面各取 1 个父 ID 和 4 个子 ID，普通本人跨面、其他员工、无角色员工和未匹配身份均不可读。明确系统管理员只能由 Workbench 面跨员工读两面详情。关闭批量后，两面旧键仍重放原受理快照、新键均被拒；撤销创作权限后 Workbench 旧键也被拒。行数、收据数及已结束任务的投递数不变。
- 第一轮入口与对账回归 310 项通过、1 项失败：旧单图等待 61 秒后，同一轮收到 2 条消息，计数只记 1 条。限制批次扫描范围后，`tests/media_generation/test_media_reconcile.py::test_republish_after_threshold_and_throttled` 单独复跑通过，刚入队单图被批次扫描器投递 0 次。
- 执行层初验未通过：10 秒租约内第 1、2 秒重复标记发送均成功，另两项在第 10、11 秒首次标记也成功。两个独立连接同步扫描同一批 2 项，共投递 4 次；同一时刻再连续唤醒两次又投递 4 次。另置 24 项排队、最早 4 项的 ID 排在字典序末尾，初次消息丢失后，按 15 秒间隔扫描 4 轮，每轮均只投递后来的 20 项，全部延后、无一认领。以上为模拟消息和数据库状态，不代表发生真实通道提交。

入口修复后，主执行者在 Tools 根目录复跑下列分片，319 项通过。`test_media_batch_entrypoints.py` 全模块的投递短会话与请求会话均指向同一个隔离库。两面创建工具共用严格数量注解，两个新增错误码都由 `services/media_generation/errors.py` 定义。

```sh
uv run pytest -q -m 'not external' tests/yootun/{test_media_batch_entrypoints,test_media_generation_tools,test_media_generation_workbench,test_contract,test_schema_parity}.py tests/media_generation/{test_media_errors,test_media_image_compat_baseline}.py tests/media_generation/test_media_reconcile.py::test_republish_after_threshold_and_throttled --tb=short
```

另用上述 PostgreSQL 隔离方式经两面实际 `tools/list` 比对输入和输出，递归删除 `title` 后，对输入输出数组按键排序做 JSON 序列化，SHA-256 前 12 位在两面一致：图片创建 `b91bda4085aa`、媒体查询 `812d302f21be`、视频创建 `8e097863d4d0`。两面分别调用省略数量及显式 1–4，均得到预期快照；省略数量的键改用 1 可重放，全部 10 个键改为不同有效数量均冲突。两面未确认、空键和未开放模型共 6 次拒绝后，批次、执行行、收据及投递均为 0。

管理兼容与用量：主执行者在独占 schema 置入 3 条未验证归属的历史样例。无角色员工从两面各读回 2 条图片与 1 条视频，管理列表和汇总保留原有跨员工可见性，按创建人筛选都返回 2 条。另由授权员工经 Workbench 创建 4 张，真实 `run_media_generation_step` 配合 Ark 适配器和 `httpx.MockTransport` 返回 3 次成功、1 次 400；每项结束后重投同一消息。本人重放 2 次、他人重放被拒 1 次，实际模拟 HTTP 仍为 4 次，3 个非空用量对应 3 个不同请求 ID，父行不记用量。前三次结算后共享载荷仍在，第四次后清空；查询为 `partial`，列表、汇总从 3 增至 7，今日受理从 0 增至 4。未以无用量响应推断费用。

执行层故障注入：主执行者复跑 `test_media_worker_send_interruption_pg.py`、`test_media_broker_isolation.py` 和既有补投、导入失败两个节点，12 项通过、2 项失败。三个中断点在发送标记提交前、提交后但 HTTP 前、模拟上游收件后，回收分别为 `failed / unknown / unknown`，模拟提交数为 0 / 0 / 1。标记与回收的两个锁竞争用例通过；重复标记和过期标记拒绝用例失败。另用 `httpx.MockTransport` 依次返回非法地址、空白地址、合法项混空地址、合法单图，前三项也被错误标记为成功。旧双进程测试未能稳定完成，不能用单线程结果代替峰值验证。

测试隔离：最初的部分媒体执行测试在唤醒时会走到默认队列发布器，不能证明早期执行没有向真实队列发消息。主执行者在 `apply_async` 处改用内存记录器复现，该路径在一次四项执行中触发 5 次。后续 `tests/media_generation/conftest.py` 统一拦截该入口，受理、补投与唤醒四项隔离测试均通过。指定库复核为 0104、19 条任务、0 个批次，符合本轮 `media_batch_` 命名规则的临时 schema 数为 0。未读取或清空共享队列。

共享载荷故障注入：独占 PostgreSQL 中的两个子项在提交发送标记后触发软时限，均变为 `unknown`，重复消息没有新增通道提交，第一项结束时保留载荷，第二项结束时清空。再放置 20 个活动批次和 1 个已终态但仍有载荷的较新批次。间隔 15 秒对账两次均未清理该残留；待前 20 批全部结束后，再对账两次分别清理 20 批和 1 批。需验证活动批次不能长期占满补漏扫描窗口。

排队配置：主执行者复跑 `uv run pytest -q -m 'not external' tests/media_generation/{test_media_config,test_media_batch_dispatch_config}.py --tb=short`，58 项通过。另以真实 TOML 为基准，在内存中组合并发 1–8、租约 250/300/400 秒、对账周期 5/15/30 秒及临界前后排队秒数，198 组判定符合 §3.3.3。默认并发 2 需要 330 秒，现配 600 秒，批量开关关闭；并发 1 需要 990 秒，配置 600 或 989 秒均被拒绝。配置检查不代表真实服务的调度时延或通道配额。

工具说明：主执行者复跑 `tests/yootun/{test_media_batch_entrypoints,test_media_generation_tools,test_media_generation_workbench}.py`，62 项通过；两面广播已区分受理额度与实际费用，单项失败读顶层错误，批次失败按槽读取错误。上述三组输入输出摘要与调用矩阵未变。Agent 创建说明已列出批次 `partial` 停止查询、保留并展示成功图；两面明确禁止自动换入口补发，Workbench 明确旧键重放也先验授权。

通道异常：主执行者复跑 `tests/media_generation/{test_media_ark_image_invalid_output,test_media_batch_channel_compat,test_media_ark_channel}.py`，89 项通过。用真实适配器和模拟 HTTP 复验原四槽，前三项均为 `MEDIA_RESPONSE_INVALID`、无产物，末项成功，共 4 次提交。直接验证域名含空格、缺主机名、非法端口、方括号不闭合和路径内换行均安全拒绝，正常带端口签名地址通过。

迟到响应：在模拟 HTTP 已收到第一个请求、尚未返回时，由另一 PostgreSQL 连接推进到租约过期并回收，再返回带用量的成功响应。数据库仍为 `unknown`、无产物、无用量；兄弟项正常成功并记一次用量，两个重复消息没有增加提交。但执行函数把第一项报告为 `succeeded`，与数据库不一致。此验证与重新投递已终态任务不同，后者不会进入通道。在 `tests/media_generation/test_media_batch_settlement_pg.py` 首轮独立复验中，6 项均失败：原请求返回带用量的成功、异常多图、HTTP 400 时，执行函数分别误报 `succeeded / failed / failed`；另外 3 项分别复现下述扫描窗口、重复清理和轮询软限问题。

载荷补漏：另在没有活动项阻挡时，连续两轮在视频轮询处注入对账软时限，两轮图片残留清理数均为 0。持父行锁重复清空同一份残留，两次均报告已更新，第二次应为未变更。

脱敏复验：通过 Workbench 入口提交同一批 4 张、5 个不同的合成参考标记。独占 PostgreSQL 中仅父行持有一份原始请求，各子行原始载荷均为空；4 次模拟 HTTP 均收到原顺序的 5 项参考。子行脱敏视图、聚合详情、管理列表、消息、收据、用量、21 条审计及 82 条捕获日志均未检出参考标记。日志包含 4 条通道调用记录；日志、审计、收据、用量和消息也未检出合成提示词。本人可见的请求视图仍按契约保留提示词。

补投与发送复验：主执行者用独占 PostgreSQL 复跑 §8.4 的 24 项积压样例。首轮补投包含最早 4 项，2 项认领、18 项延后。两个连接同时读取相同的两项后共投递 2 次，同窗再连续唤醒两次均未投递。普通单图不由批次补投器投递。10 秒租约内第 1 秒标记成功、第 2 秒重复标记拒绝，回收为 `unknown`；另外两个任务第 10 秒和第 11 秒首次标记均被拒绝，回收为 `failed`。

串行极限复验：从仓库 TOML 生成临时配置，经真实加载校验启用批量、并发 1、排队 990 秒。独占 PostgreSQL 放入 1 个已过期的单图队首和 4 个同批子项。从 0 到 990 秒每隔 15 秒以新会话对账，前三个槽位模拟认领后进程退出，租约均为 300 秒；第 315、645、975 秒让本轮发布失败，共丢失 6 条消息。过期队首结算为排队超时，四个槽位依次在第 0、330、660、990 秒认领。126 次因无空位而延期的消息均未取得租约，每个任务每个窗口最多发布一次，任一时刻最多一项运行。第 1005 秒队列超时未误结算已认领末项，末项过租约回收后父载荷清空。这是受控时钟和数据库准入、回收的验证，不是四次成功生成或真实服务时延。

跨路径竞争：主执行者让单图等待 61 秒，以屏障确保原补投与主动唤醒两个连接都选中该行再分别预占。两个时间标记均被写入，同窗实际发布 2 次；独立重复消息不会等同于两次通道提交，但同窗节流仍未通过。

发送锁等待：发送中断与投递隔离组合复验 13 项通过、1 项失败。重复及到期标记已被拒绝，但回收先持锁的测试使用已超过租期的标记时刻，未观察到预期锁等待。另由独立连接只持行锁、不改变任务，在租约第 1 秒发起发送标记，确认 PostgreSQL 正在等待锁后把注入时钟推进到第 301 秒再释放锁。标记仍成功，说明只在等待前读取时钟不足以阻止过期发送。未发出真实 HTTP。以上两个跨连接问题已在 `tests/media_generation/test_media_image_dispatch_races_pg.py` 独立复现，首轮 2 项均失败。

迟到与清载修复复验：主执行者先复跑加固后的 6 个 PostgreSQL 用例，确认已发生发送、回收、迟到返回或轮询软限，6 项仍在产品断言处失败。整合修复后执行以下分片，116 项通过，包含全部 6 项及单图、视频、假通道和对账回归。

```sh
uv run pytest -q -m 'not external' tests/media_generation/{test_media_batch_settlement_pg,test_media_ark_image_invalid_output,test_media_batch_channel_compat,test_media_runtime,test_media_runtime_fake_channel,test_media_reconcile,test_media_image_compat_baseline,test_media_broker_isolation}.py --tb=short
```

独立复验时，迟到成功的执行返回为 `not-claimed`，数据库仍是 `unknown`、零产物、零用量；兄弟项成功且仅记一次用量。前置 20 个活动批次时，连续两轮分别清理 1、0 份残留，随后将这 20 批全部置为终态，再两轮分别清理 20、0 份。连续注入视频轮询软限，两轮清理 1、0 份，持锁对已清空的父行再次清载返回 `False`。5 个参考标记的脱敏验证复跑结果不变。

跨连接修复复验：主执行者整合获锁后验租和两路投递互斥修复后，执行下列分片，84 项通过，含两个先前失败的竞争用例。独立重做两组屏障实验：第 1 秒开始标记、第 301 秒获锁时返回 `False`，行内 `request_sent` 仍为假；等待 61 秒的单图由两路同时选中后只发布 1 次，只有一个节流标记被写入。复跑 24 项积压、双连接批次补投、重复唤醒和 990 秒串行排队样例，结果与上文修复后数值一致。

```sh
uv run pytest -q -m 'not external' tests/media_generation/{test_media_image_dispatch_races_pg,test_media_batch_dispatch_fairness,test_media_batch_settlement_pg,test_media_reconcile,test_media_repository,test_media_runtime,test_media_broker_isolation}.py --tb=short
```

中断与行锁复验：主执行者将未捕获的线程异常警告作为失败处理，重跑下列第一组，14 项通过。三个中断点的模拟请求数仍为 0、0、1。标记事务先持锁时，回收方从旧读的未发送状态等待到标记提交，按行内新值结算为 `unknown`；回收方先持锁时，发送标记等待后被拒绝，任务保留 `failed`。父进程的重复消息均未进入替身适配器。

并发清载复验：下列第二组初次 98 项通过、1 项失败，原扫描断言仍要求包含排队子项的批次入选。按清理条件修正后，99 项通过。排队或运行中的批次均不入选；全终态且有载荷才入选，清空后不再入选。两个 PostgreSQL 连接并发结算同批最后两项均成功，清载操作返回一次 `False` 和一次 `True`，最终父行载荷为空。

```sh
uv run pytest -q -m 'not external' -W error::pytest.PytestUnhandledThreadExceptionWarning tests/media_generation/{test_media_worker_send_interruption_pg,test_media_broker_isolation}.py tests/media_generation/test_media_reconcile.py::test_republish_after_threshold_and_throttled tests/media_generation/test_media_acceptance.py::test_publish_created_task_default_import_failure_is_tolerated --tb=short
uv run pytest -q -m 'not external' tests/media_generation/{test_media_batch_admission,test_media_batch_dispatch_fairness,test_media_batch_dispatch_config,test_media_config,test_media_repository}.py --tb=short
```

跨模型准入：主执行者使用独占 PostgreSQL schema，为 Agent 员工乙置入较早的单图，为 Workbench 员工甲置入另一模型的四项批次。六个不同数据库后端连接通过屏障同时竞争，按逆序分配任务并重复分配单图。并发 2 时认领单图和批内第一项、延期 3 项、重复消息拒绝 1 次；并发 1 时仅认领单图、延期 4 项、重复消息拒绝 1 次。两轮延期项均无租约，所有行均未标记发送。此处仅验证认领，不用连接数推算通道在途峰值。

串行预算回归：主执行者执行 `uv run pytest -q -m 'not external' tests/media_generation/{test_media_batch_execution,test_media_serial_queue_budget_pg}.py --tb=short`，18 项通过。进一步收紧失败窗口断言后单独复跑 PostgreSQL 用例，1 项通过。第 315 秒丢失第 2、3、4 项，第 645 秒丢失第 3、4 项，第 975 秒丢失第 4 项，六个组合完全匹配。无论发布是否成功，同一任务在同一轮均只尝试一次。

多进程夹具复核：原测试在重复消息消费后等待进程内重试，无法可靠完成。改用独立进程和管道后，主执行者将其配置交给 `_validate_deadline_closure`，并发 2 通过，并发 1 仍因排队 600 秒低于 990 秒被拒绝。另发现部分用例在推进对账时钟后又以原时刻派发，且用最后一条消息的 ID 推断没有重复投递。需按实际可加载配置、单调时钟及完整发布记录复验。

通道不可用时的重复消息：主执行者在独占 PostgreSQL 中将同批两个子项分别置为 `running` 和 `succeeded`，让消费重复消息的 worker 无法取得通道适配器。两行数据库状态均未变化，但执行函数均返回 `failed / MEDIA_CHANNEL_INVALID`。本次没有通道调用。应区分本次未认领与排队任务确实因通道不可用而结算为失败。

通道不可用复验：执行 `uv run pytest -q -m 'not external' tests/media_generation/{test_media_batch_execution,test_media_runtime}.py --tb=short`，43 项通过。主执行者在独占 PostgreSQL 中重放上述两条消息，均返回 `not-claimed`、无错误码，原状态及父载荷不动，唤醒次数为 0。另置一批两项均在排队的对照组，两项均按 `failed / MEDIA_CHANNEL_INVALID` 结算，首项结束时保留父载荷，末项结束时清空，两次结算各触发一次唤醒检查。

多进程复验：主执行者核对两个并发档位，均通过生产时限校验，并发 2 使用 600 秒排队预算，并发 1 使用 990 秒。`tests/media_generation/test_media_batch_workers_pg.py` 的 7 项用例均在下述联合回归中执行。各进程使用独立 PostgreSQL 连接，限定本轮 schema，使用 `spawn` 和每进程独立管道；worker 走实际认领和结算，通道与队列均为替身。提交发送标记后才计入假通道在途数，父进程控制放行；对账推进时钟后，新 worker 使用推进后的时刻。

- 并发 2：Agent 单图、Workbench 两张和 Agent 两张共 5 项，涉及两名员工。两个进程同时进入通道且未退出，第三项延期且无租约；最终 5 项各提交 1 次。并发 1：Workbench 单图与另一员工 Agent 两张共 3 项，进入和退出严格交替，峰值为 1。两档均核对完整投递记录，末项结束后没有新增消息。
- 乱序与丢失：重复消息返回 `not-claimed`，原项仍在执行。前两项结束后，后两项各唤醒 1 次。第 3 项消息丢失，第 4 项结束时没有同窗重投；推进 20 秒后由独立对账进程只补投第 3 项。四项各提交 1 次，发布器只接到非空任务 ID。串行四项另验三次依次唤醒、失效队首和排队超时，已有租约的运行项不受排队超时影响。
- 清理与计量：一批四项先成功一项、再失败一项，仍有活动项时保留原文；末两项并发结算后原文为空，另造的终态残留由对账清理 1 份。计量样例为 Workbench 四张与 Agent 单张，受理额度分别为 4 和 1，管理统计为 4 成功、1 失败。返回用量的 4 项各记 1 条，失败样例没有返回用量，父行没有用量；同键重放与重复消息均未增加用量或执行行。

W2 联合回归：主执行者在 Tools 根目录运行 §3.1 的 pytest 命令，附加 `--durations=12`，1250 项通过、4 项外部测试未选择，耗时 137.90 秒。`uv run ruff check` 覆盖 40 个新增或修改的 Python 文件；`uv run alembic heads` 只列出 `20261215_0104`。两面协议摘要和四张批次的管理、用量样例在整合后复验一致。

收尾复查发现早期多进程测试遗留 1 个临时 schema。核对 3 个 T06 专用键摘要及操作名、两名合成员工、2 个父行、5 个执行行和本轮夹具创建的 7 个枚举后，在同一事务内以 `RESTRICT` 清理该测试对象，未对共享表执行变更。复查公共迁移版本为 0104、执行行 19、批次 0，批次与迁移测试临时 schema 均为 0。上述验收不等于测试网关、实际队列、生产账号容量、客户端或真实计费通过。

### 8.5 产品用例证据

逐条复制本表填写；一条只对应一个编号。不得填裸提交哈希，不得用「本地正常」替代计数或断言。

| 用例 | 日期 / 执行人 | 客户端 / Tools / 部署版本 | 环境与前置 | 实际结果、证据位置 | 结论 / 缺陷 / 复验 |
|---|---|---|---|---|---|
| `K01` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | 两面真实 FastMCP 广播及旧样例 | 图片默认 1、可选 1–4 整数；图片创建和查询均三分支，视频创建两分支且无 `count`，两面摘要见 §8.4 | 本机 Tools 通过；测试网关另按 D02 验收 |
| `K02` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | 双面 `tools/call`、独占 PostgreSQL | 10 次合法创建共 6 父、22 执行行、10 张收据、22 个不同投递 ID；非法数量、未确认和空键拒绝且均无副作用 | 通过，见 §8.4 |
| `K03` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | PostgreSQL、双面 FastMCP，逐槽使用不同合成 URL | Workbench 槽 3 的下标从 0 变 1 再变 2，产物始终对应原槽，输出均为七键，见 §8.4 | Tools 乱序读取通过；Host 投影、去重保存待验 |
| `K04` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | 严格投影及两面 MCP | §8.2 的 2793 组状态和 21 个反例通过，§8.4 的运行中、部分失败和混合未知结果可读 | Tools 部分通过；Host 非法结果保护待验 |
| `K05` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | 双面工具错误及旧视频和单图测试 | 模型未开放、同键异参的错误信封保留原码；失败任务仍是成功查询。旧视频 `robotQuota`、`robotId` 与输出及单图快照回归通过 | 通过，见 §8.4 |
| `T01` | 2026-12-15 / 主执行者 | Tools `feat/creative-workbench`，0103 → 0104 | `.env` 指定 PostgreSQL；约束与降级仅在隔离 schema 验证 | 升级前迁移测试 23 项通过；实际升级后旧任务 19 条、媒体收据 19 条，逐行内容摘要一致。原列 32 → 36，历史行验证标记均为 false，批次表为空。迁移、仓储、受理回归 87 项通过 | 通过。未验证子项、重复载荷、降级丢失授权和升级后重跑问题已修复 |
| `T02` | 2026-12-15 / 主执行者 | Tools `feat/creative-workbench` | Workbench 编排，四张、两张合成参考；第三条子项写入后抛错 | 失败后父、子、投递、当日受理数均为 0，未知结果收据保留；另一次成功为一父四子、一个成功快照，父行一份原文、子行均为 SQL NULL，列表、汇总及预算各增 4；只投子 ID | 数据层通过。投递后的实际执行归 T06–T12 |
| `T03` | 2026-12-15 / 主执行者 | Tools `feat/creative-workbench` | Agent 编排，受理时钟固定在北京时间 23:59:59.999999 | 全局 0 或 3、员工 3 均整批拒绝，无任务和收据；全局 4 且员工 0 正好受理，父子时间一致，当日 4、次日 0 | 通过 |
| `T04` | 2026-12-15 / 主执行者 | Tools `feat/creative-workbench` | 独立 PostgreSQL 后端连接各 2 条，屏障并发，每次申请 4 张 | 异键争全局最后 4 张或员工最后 4 张，均一方成功、另一方对应预算拒绝；额度足够时同键竞争，一方新建，另一方 `IDEMPOTENCY_IN_PROGRESS`。三组各留一父四子一张成功收据 | 通过。同 ID 重放亦属允许的竞争结果 |
| `T05` | 2026-12-15 / 主执行者 | Tools `feat/creative-workbench` | 两面旧图片 handler 写收据、新编排显式传 1；批次另测故障与重放 | 两面各复用原单图 ID；改变模型、张数或参考顺序均冲突。预占后模拟退出返回处理中，插入异常再次调用返回结果未知。关闭批量后已受理快照仍可重放，无二次扣额；关闭时新建被拒后重新开启可以原键受理 | 通过。两轮异常收据和投递会话关闭故障均已复验，见 §8.2 |
| `T06` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | 独占 PostgreSQL、并发 2 的有序认领及并发 1 的受控时钟 | 20 项中 2 项认领、18 项延期；串行 126 次延期均未取得租约，见 §8.4 | 通过；两面、两员工、单图与批次混跑，假通道峰值分别为 2 和 1 |
| `T07` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | 两连接同步读取、乱序积压与重复唤醒 | 同批 2 项共投 2 次，再唤醒未重复；24 项积压首轮已覆盖最早的 4 项 | 通过；单图两路竞争只发布一次，多进程乱序与丢消息恢复后每槽仅提交一次，见 §8.4 |
| `T08` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | PostgreSQL 进程中断、锁等待与注入时钟 | 三处中断回收分别为失败、未知、未知，模拟提交 0、0、1 次；过期、重复标记被拒 | 通过；获锁时租约过期已拒绝，两个方向的锁竞争均已复验，见 §8.4 |
| `T09` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | Ark 适配器、模拟 HTTP、独占 PostgreSQL | 通道回归 89 项通过，非法地址及混合多图未生成作品；另一连接在 HTTP 响应前回收后，迟到成功不覆写终态、不重复计量 | 通过；三个迟到结果均不再虚报终态，见 §8.4 |
| `T10` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | 独占 PostgreSQL、合成参考、软限与扫描窗口故障注入 | 有活动项时保留载荷，末项软限清空；5 个合成参考标记未进入脱敏视图、收据、审计、日志或用量，见 §8.4 | 通过；并发结算末两项时只清载一次，补漏扫描、软限与清理计数均已复验 |
| `T11` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | 双面入口、Workbench 四张、假 HTTP、独占 PostgreSQL | 重放和重复消息后仍只提交 4 次，3 条有效用量，预算、列表、汇总各增 4，见 §8.4 | 通过；多进程另验四张加单张，预算共 5、用量 4 条、管理统计 5 项 |
| `T12` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | 默认配置及内存配置矩阵；独占 PostgreSQL 积压注入 | 配置边界、触发超时的队首、24 项积压和 6 次模拟发布丢失复验见 §8.4；串行末项在第 990 秒取得租约 | 通过；多进程另验串行唤醒、队首失效和超时只结算排队项 |
| `P01` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | HR 角色创建、更新、读取及独立 PostgreSQL 会话 | 六项、旧五项、单选及空集合读写一致；旧角色无新增授权，未知和超长集合被拒，见 §8.3 | Tools 角色部分通过；新版管理端编辑、重新登录和入口待验 |
| `P02` | 2026-12-15 / 主执行者 | Tools `feat/creative-workbench` | 两面各创建单图、批次、子任务；Workbench 查询时员工解析为空，管理查看回调为真 | 六次查询均返回 `MEDIA_TASK_NOT_FOUND`；编排测试另覆盖无授权、未匹配员工和撤权后重放 | 编排及真实角色接线通过，见 §8.4；面板和 Host 待验 |
| `P03` | 2026-12-15 / 主执行者 | Tools `feat/creative-workbench` | 同组任务分别由同面本人、已解析的 Workbench 管理员查看；编排测试覆盖非本人和跨面访问 | 本人与管理员各六次返回目标 ID；普通员工跨账号读取被拒，管理查看不授予跨员工重放 | 编排及双面 MCP 查询通过，见 §8.4；Host 与个人图库待验 |
| `P04` | 2026-12-16 / 主执行者 | Tools `feat/creative-workbench` | 既有角色签名、历史任务、管理读取与筛选 | 角色未引入版本参数，历史单图与视频可读，父行不进列表和汇总；旧管理接口仍可见跨员工摘要与缩略图，不能作为图库来源 | Tools 兼容性通过；首次授权前仍需记录管理员客户端版本和确认日期 |

每次批量另外记录：`面、测试批次别名、请求张数、MCP 创建次数、重放次数、执行行数、通道提交次数、在途峰值、成功/失败/未知数、已保存数、额度变化、真实费用是否已核实`。四张混合态没有结束前不以当前已保存数推断最终费用。记录删除前后的原件、缩略图、下载副本和其他槽摘要，不能只拍图库少一张的截图。

完成后仅清理本轮临时测试数据、授权、假通道配置、测试账号绑定和临时文件；不要删除个人图库、清空共享队列或回滚有业务数据的迁移。遇到阻断项停止新受理，保留脱敏证据，执行[实施单 §3.9](creative-workbench.md#39-发布前必须核实的条件与回退)，修复后复跑失败项与相邻路径。编码交付应附主执行者验收、修复与复验证据，再回填[实施单 §4](creative-workbench.md#4-状态回填)。

| 关口 | 当前状态 | 需要回填 |
|---|---|---|
| 开发自动化与主执行者验收 | 待验 | K/T/P/H/A、实际命令、执行数、失败项与修复 |
| 三仓与测试环境 | 阻塞 | W3 须确认隔离测试网关、依赖、队列、假通道及部署许可；D03 的 UI、审批与 Host 重启依赖 W4–W6，验收顺序待确认 |
| 生产首次授予 `creative` | 待验 | P04：管理员确认已升级、不再用旧版编辑角色；记录客户端版本和确认日期 |
| 真机及原工作台回归 | 待验 | U/V、主题、宽度与权限 |
| 真实通道 | 已授权累计至多 10 次图片提交，已用 0 次；待验 | R、模型、账号、费用上限与覆盖范围。失败和未知均计入次数，不自动补单 |
| 最终验收 | 未通过验收流程 | 需求方结论、剩余风险与可放量范围 |
