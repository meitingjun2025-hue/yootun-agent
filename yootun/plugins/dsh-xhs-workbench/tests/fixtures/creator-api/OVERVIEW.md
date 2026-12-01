# 小红书创作者中心接口 fixture 说明

本目录是 2026-11-30 对小红书创作服务平台（`creator.xiaohongshu.com`）数据中心相关接口的探测样本，供小红书工作台对齐抖音 / 视频号（账号作品、账号总览、AI 报表）的后续实施单作为契约字段事实源与解析器开发输入。探测脚本与格式约定见 [docs/1130/features/xhs-creator-api-probe.md](../../../../docs/1130/features/xhs-creator-api-probe.md)。2026-12-01 追加 `09-note-detail-probe-20261201/` 批次（作品详情采集实施单 [docs/1201/features/xhs-work-detail-ingest.md](../../../../docs/1201/features/xhs-work-detail-ingest.md) 的契约依据）：生产 `signedFetchJson` 同形态直调接口的响应（签名头 `x-s` / `x-t`，值不落盘），覆盖 `note/base` 三种数据态（发布满 14 天 / 7-14 天内 / 刚发布空态）、观看来源与观众画像的有数据及空态、`analyze/list` 带 `post_end_time` 的自然请求。

## 1. 来源与探测方式

| 项 | 值 |
|---|---|
| 探测日期 | 2026-11-30（manifest `capturedAt` 为 UTC）；2026-12-01 追加 09 批次（真机实测） |
| 脚本 | `yootun/scripts/probe-xhs-creator-api.mjs --explore --fresh`（交互探索模式）；09 批次为生产采集链直调（无脚本产物） |
| 浏览器 | 系统 Chrome 有头，独立 profile（非生产目录）；登录态由用户扫码一次后复用 |
| 账号 | 单个创作者账号，全部 67 篇笔记；样本中 `userId` / `userName` / `redId` / 笔记标题与封面为真实值 |
| 签名机制 | 请求头 `x-s` / `x-s-common` / `x-t`（页面 `_webmsxyw` 生成）+ `authorization`；与生产 `collector.ts` 已用机制相同。样本只记录头名，不记录值 |
| 采集方式 | 只记录页面自然发出的请求，不主动构造；点击侧栏菜单与页面按钮触发路由。09 批次例外：采集链直调接口的响应留存（`note/base` / `note/audience/source` / `note/audience/source/detail` 的 `note_id` 参数与同批 base 样本交叉核对） |

创作者中心是 JS 路由的单页应用，侧栏菜单项不是 `<a href>`，`/new/*` 路径无法从链接发现；数据中心三个页面与笔记详情页都是通过点击逐步探测得到。

## 2. 页面清单

| 页面 | 路径 | 入口 | 截图 |
|---|---|---|---|
| 首页 | `/new/home` | 登录后默认 | `00-click-数据看板.png` |
| 数据看板 → 账号概览 | `/statistics/account/v2` | 侧栏「数据看板」展开后「账号概览」 | `01-click-账号概览.png` |
| 数据看板 → 内容分析 | `/statistics/data-analysis` | 侧栏「内容分析」 | `02-click-内容分析.png` |
| 数据看板 → 粉丝数据 | `/statistics/fans-data` | 侧栏「粉丝数据」 | `03-click-粉丝数据.png` |
| 笔记数据详情 | `/statistics/note-detail?noteId=<笔记 id>` | 内容分析表格行「分析详情」，**新标签页**打开 | `07-click-分析详情-popup.png` |
| 笔记管理 | `/new/note-manager` | 侧栏「笔记管理」 | `08-goto-new-note-manager.png` |

账号概览页顶部是「账号诊断」雷达（观看 / 互动 / 涨粉 / 发布 / 主页访客五维，对比同类创作者），下方「笔记数据 / 直播数据」tab 与「观看 / 互动 / 涨粉 / 发布」四组分段，时间窗只有「近 7 日 / 近 30 日」两档。内容分析页是笔记维度表格（曝光 / 观看 / 封面点击率 / 点赞 … 每行「分析详情」），有发布时间范围筛选、导出、分页。粉丝数据页有「近 7 天 / 近 30 天」。笔记详情页有「笔记诊断 / 核心数据 / 观看来源 / 观众画像」四个 tab，四个 tab 的接口在页面加载时一次性请求。

## 3. 接口清单

`manifest.json` 按 `kind + method + path` 聚合，`sampleFiles` 指向样本；同接口在不同页面触发的样本归入同一条。样本目录名 = 触发它的探索步骤（09 批次为 API 直调留存）。入库的是 17 个业务接口的 31 个样本（8 个目录）；埋点与安全类噪声接口的样本在落盘后删除、不入库，`manifest.json` 已按删除后的目录重建。

### 3.1 业务接口

| 分类 | 方法 | 路径 | 用途 | 样本 |
|---|---|---|---|---|
| account-dashboard | GET | `/api/galaxy/v2/creator/datacenter/account/base` | 账号概览核心：7 日 / 30 日汇总 + 按日序列 + 环比 | `01-click-账号概览/` |
| account-dashboard | GET | `/api/galaxy/v2/creator/datacenter/audience/view/periods` | 观看时段分布（24 小时，7 日 / 30 日） | `01-click-账号概览/` |
| account-dashboard | GET | `/api/galaxy/v2/creator/datacenter/audience/source/account` | 账号流量来源（3 类，7 日 / 30 日） | `01-click-账号概览/` |
| account-dashboard | GET | `/api/galaxy/creator/datacenter/permission/query` | 数据中心权限 | 多目录 |
| account-dashboard | POST | `/api/galaxy/v2/creator/datacenter/livedata/overview` | 直播数据（不在需求范围） | `01-click-账号概览/` |
| note-list | GET | `/api/galaxy/creator/datacenter/note/analyze/list` | **内容分析笔记列表**（服务端分页，数据指标齐全） | `02-click-内容分析/`、`07-click-分析详情-popup/`、`09-note-detail-probe-20261201/` |
| note-list | GET | `/api/galaxy/v2/creator/note/user/posted` | 笔记管理列表（生产 `collector.ts` 已用；有图片列表，无数据中心指标） | `08-goto-new-note-manager/` |
| note-detail | GET | `/api/galaxy/creator/datacenter/note/base` | **单篇笔记核心数据**：指标 + 按日 / 按小时序列 + 诊断 | `07-click-分析详情-popup/`、`09-note-detail-probe-20261201/` |
| note-detail | GET | `/api/galaxy/creator/datacenter/note/analyze/audience/trend` | 单篇受众趋势（`trend_list` 为空；受众趋势与按天数据无关，详情采集不消费） | 同上 |
| note-detail | GET | `/api/galaxy/creator/datacenter/note/audience/source` | 单篇观看来源（4 类，每类带分来源指标） | 同上、`09-note-detail-probe-20261201/` |
| note-detail | GET | `/api/galaxy/creator/datacenter/note/audience/source/detail` | 单篇观众画像（性别 / 年龄 / 城市 / 兴趣） | 同上、`09-note-detail-probe-20261201/` |
| fans | GET | `/api/galaxy/creator/data/fans/overall_new` | 粉丝总览：总数 / 新增 / 流失 按日（7 日 / 30 日） | `03-click-粉丝数据/` |
| fans | GET | `/api/galaxy/creator/data/fans_portrait_new` | 粉丝画像（性别 / 年龄 / 城市 / 兴趣） | 同上 |
| fans | GET | `/api/galaxy/creator/data/fans_source` | 粉丝来源 | 同上 |
| fans | GET | `/api/galaxy/creator/data/active_fans_new` | 活跃粉丝列表 | 同上 |
| other | GET | `/api/galaxy/user/info` | 账号信息（`userId` / `userName` / `redId` / 头像 / 权限；`phone` 已脱敏） | 多目录 |
| other | GET | `/api/galaxy/creator/user/video` | 创作者视频信息（笔记管理页触发，用途待确认） | `08-goto-new-note-manager/` |

### 3.2 噪声接口（埋点与安全，不是业务数据，后续单忽略）

`POST /api/data`、`POST /api/v2/collect`、`POST /api/p/pj`、`POST /api/sns/web/racing_get`（埋点）；`POST /api/sec/v1/sbtsource`、`POST /api/sec/v1/scripting`、`POST /api/sec/v1/shield/webprofile`、`POST /api/redcaptcha/v2/getconfig`（安全与验证码配置）。探测时记录到 122 个此类样本，落盘后已删除、不入库；解析器不消费。

## 4. 请求参数

| 接口 | 参数 | 说明 |
|---|---|---|
| `note/analyze/list` | `type`（样本 `0`）、`page_size`（样本 `10`）、`page_num`（从 1 起）、`post_begin_time` / `post_end_time`（毫秒时间戳，**可选**） | 内容分析页默认传近 30 天发布范围；页面自然请求带 `post_begin_time=2026-06-01 00:00 Asia/Shanghai` 与 `post_end_time=采集时刻毫秒`（09 批次 007 号样本）。生产采集固定 `post_begin_time` 为范围起点、`post_end_time` 为采集日 23:59:59.999（Asia/Shanghai）。服务端返回 `total`，全量翻页到 `page_num × page_size ≥ total` |
| `note/user/posted` | `tab`（样本 `0`）、`page`（从 0 起） | 与生产一致 |
| `note/base`、`note/analyze/audience/trend`、`note/audience/source`、`note/audience/source/detail` | `note_id` | 笔记 id，与 `note_infos[].id` / `posted` 的 `id` 同一值 |
| `account/base`、`audience/view/periods`、`audience/source/account`、`fans/*` | 无 | 7 日与 30 日两段在同一个响应里返回 |

点表头「曝光」排序不发请求（前端本地排序），与「排序入库后在服务端做」的决策一致。

## 5. 响应字段

### 5.1 `note/analyze/list` → `data.note_infos[]`（账号作品行）

| 字段 | 含义 |
|---|---|
| `id`、`title`、`type`、`cover_url`、`post_time`（毫秒）、`update_time`、`audit_status` | 笔记基础信息 |
| `imp_count` | 曝光 |
| `read_count` | 观看 |
| `like_count` / `fav_count` / `comment_count` / `share_count` | 点赞 / 收藏 / 评论 / 分享 |
| `increase_fans_count` | 该笔记带来的涨粉 |
| `view_time_avg` | 平均观看时长（秒） |
| `coverClickRate` | 封面点击率（小数，样本 `0.118` 对应页面 11.8%） |
| `danmaku_count` | 弹幕（视频） |
| `data.total` | 服务端总数 |

### 5.2 `note/base` → `data`（单篇详情）

| 字段组 | 字段 |
|---|---|
| 基础 | `note_info{id,type,cover_url,desc,view_count,like_count,comment_count,post_time,tags[],labels[],good_names[]}` |
| 核心指标 | `impl_count`（曝光）、`view_count`、`like_count`、`collect_count`、`comment_count`、`share_count`、`quote_count`、`rise_fans_count`、`danmaku_count` |
| 比率 | `interaction_rate`、`cover_click_rate`、`view_time_avg`、`exit_view2s_rate`（2 秒跳出）、`finish5s_rate`、`full_view_rate`（完播）、`avg_view_image`、`play60s_count` |
| 粉丝维度对比 | 上述比率各一份 `*_with_fans`（粉丝观众 vs 全部观众；键名为 `impl_count_rate_with_fans` 等，见样本） |
| 诊断 | `analyse_infos[]{quota, count, scale, median, summary, priority, special_display}`（6 项，雷达图与建议文案） |
| 按日序列 | `day.{imp_list, view_list, collect_list, comment_list, share_list, interact_list, rise_fans_list, finish_list, finish5s_list, avg_view_image_list, ...}` |
| 按小时序列 | `hour.{imp_list, view_list, view_time_list, collect_list, comment_list, share_list, finish_list, finish5s_list, rise_fans_list, avg_view_image_list, cover_click_rate_list}` |

每个序列项形如 `{ date, count, count_with_double }`。`day` 与 `hour` 的完整键集见样本。

09 批次实测补充（`note/base`，生产采集口径）：

- 顶层累计值不受 14 天限制：11-01 发布的笔记在 29 天后与内容分析列表逐项一致；`basic_data_last_update_time` 每日 00:00 刷新，观看与互动为实时值，粉丝占比次日更新。
- `day.*_list` 是**日增量**且止于发布后第 14 天（11-01 发布 → `day.view_list` 11-01 至 11-15 共 15 条）；`date` 实测为毫秒时间戳（当日 00:00 Asia/Shanghai），不含今天（当日数据次日刷新）。`hour.*_list` 为按小时序列，生产不采。
- 刚发布的笔记短期内没有统计：`note_post_days=-1`、无 `day` 键、`analyse_infos` 空，暂无指标以 `-1` 占位（观看 / 点赞等实时值仍在）；解析按负值记缺口，不透传。
- 响应无互动量直发字段：`interaction_count` 缺失，生产按 赞+评+藏+享 之和计算。

### 5.3 `note/audience/source` → `data.source[]`

4 类来源，每类 `{ title, source_type, value, value_with_double, info{ imp_count, view_count, like_count, collect_count, comment_count, interaction_count, click_rate, imp_rate, view_rate, view_time_avg, interaction_rate } }`；`data.note_post_days`、`data.last_update_time`。09 批次实测：「其他来源」（`source_type=99`）无 `info` 键；刚发布的笔记 `no_data=true`、`source` 空、`no_data_tip_msg` 为提示文案（空态样本在 09 目录）。

### 5.4 `account/base` → `data.seven` / `data.thirty`

| 字段 | 含义 |
|---|---|
| `impl_count`、`home_view_count`、`like_count`、`collect_count`、`comment_count`、`share_count`、`danmaku_count` | 窗口内汇总：曝光 / 主页浏览 / 点赞 / 收藏 / 评论 / 分享 / 弹幕 |
| `net_rise_fans_count`、`loss_fans_count`、`rise_fans_list`、`net_rise_fans_list` | 净增粉丝、流失粉丝 |
| `publish_note_num`、`publish_normal_note_num`、`publish_video_note_num` | 发布数（图文 / 视频） |
| `avg_view_time`、`cover_click_cycle_rate` | 平均观看时长、封面点击率 |
| `*_rate`、`*_rate_display` | 环比（与上一同长窗口比）及是否显示 |
| `*_list[]` | 对应指标按日序列（30 天，`{ date, count, count_with_double }`） |

### 5.5 `fans/overall_new` → `data.seven` / `data.thirty`

`fans_count`（粉丝总数）、`rise_fans_count`（新增）、`leave_fans_count`（流失），以及 `fans_list` / `rise_fans_list` / `leave_fans_list` 按日序列（`{ date, count, set_date, set_count }`，`set_*` 为对比期值）。`fans_portrait_new` → `data.{gender[], age[], city[], interest[]}`，每项 `{ title, value, color }`。

### 5.6 `user/info` → `data`

`userId`、`userName`、`userAvatar`、`redId`（小红书号，**11 位数字，形似手机号但不是**）、`userDesc`、`permissions[]`、`phone`（已脱敏）。

## 6. 脱敏规则与复核

| 对象 | 规则 |
|---|---|
| 请求头 | 只存名（`headerNames`），值一律不落盘 |
| URL query / hash | 键名含 `x-s` / `x-t` / `xsec` / `sign` / `token` / `session` / `cookie` / `sso` / `customerClientId` 的值替换为 `<redacted>`（本次接口签名走 header，URL 无命中） |
| JSON 键 | 键名子串匹配 `phone|mobile|tel|email|token|session|cookie|passwd|password|secret|id_card|identity|address|real_name|union_id|openid|customerClientId|sso_sid|galaxy_creator`（不分大小写）的字符串值替换为 `<redacted>`；数字等非字符串值保留 |
| 保留 | 账号 ID / 昵称 / 头像 / 小红书号、笔记 ID / 标题 / 正文 / 封面、指标数值、时间 |

2026-11-30 复核结果：`phone` 2 处与 `xsec_token` 12 处全部为 `<redacted>`；URL 中无签名参数值；`headerNames` 只有名。11 位数字扫描唯一命中是 `redId`（小红书号，公开标识，保留）。

## 7. 对后续实施单的输入

| 项 | 结论 | 依据 |
|---|---|---|
| 作品数据主源 | `note/analyze/list`（数据中心指标齐全、服务端分页）；`posted` 只补 `images_list` 等媒体字段 | §5.1 |
| 采集范围 | 与抖音一致：`2026-06-01T00:00:00+08:00` 起发布的笔记。小红书接口原生支持 `post_begin_time`（毫秒），采集时直接传该下界；本地仍做防御性过滤并向服务端上报等值 UTC `2026-05-31T16:00:00Z`（对齐抖音 `WORK_PUBLISH_SINCE_*` 与 `PUBLISH_SINCE_MISMATCH` 校验） | 用户 2026-11-30 确认；[douyin collector.ts](../../../../plugins/dsh-douyin-workbench/src/collector.ts) |
| 分页 | `page_num` 从 1 起、`page_size` 可调（样本 10；更大值是否受限待联调确认），全量翻页到 `total` | §4 |
| 排序 | 入库后由服务端排序（小红书页面本身是前端本地排序，接口无 sort 参数） | 用户 2026-11-30 确认；§4 |
| 总览时间窗 | 入库后由服务端从日度表聚合；单次采集只能拿到最近 30 天按日序列，更长窗口靠多天累积 | 用户 2026-11-30 确认；§5.4 |
| 账号日度入库 | `account/base.data.thirty.*_list`（曝光 / 观看 / 点赞 / 收藏 / 评论 / 分享 / 净增粉 / 流失粉 / 发布数）+ `fans/overall_new.data.thirty.*_list` | §5.4、§5.5 |
| 作品日度 | `note/base.data.day.view_list` 观看按天日增量（只更新到发布后第 14 天；逐篇采集已由 [1201 详情采集单](../../../../docs/1201/features/xhs-work-detail-ingest.md) 接入，观看以外指标的按天数据与 `hour.*_list` 不采） | §5.2 |
| 指标口径 | 以小红书创作者中心为准：曝光 `imp_count` / 观看 `read_count` / 点赞 / 收藏 / 评论 / 分享 / 涨粉 / 平均观看时长 / 封面点击率；详情页另有 2 秒跳出、完播、5 秒完播 | 用户 2026-11-30 确认 |
| 单篇详情入口 | 内容分析行「分析详情」→ 新标签页 `/statistics/note-detail?noteId=…`；采集只需直接调 `note/base` 等四个接口，不必打开页面 | §2 |
| 账号标识 | `user/info.data.userId` 作账号 ID；`userName` / `userAvatar` / `redId` 作展示 | §5.6 |

## 8. 待确认项

| # | 项 | 说明 |
|---|---|---|
| 1 | `page_size` 上限 | 样本只有 10；联调时试 50 / 100，决定全量翻页的页大小 |
| 2 | `note/analyze/audience/trend` 的 `trend_list` 为空 | 可能需要笔记发布满一定天数或切「核心数据」tab 的子项；受众趋势与按天数据无关，详情采集单（1201）不采此接口；逐篇趋势以 `note/base.data.day.view_list` 为准 |
| 3 | `creator/user/video` 用途 | 笔记管理页触发，结构见样本；本期不消费 |
| 4 | 多账号 | 本次只探了一个账号；多账号的 `user/info.userId` 与各接口是否按当前登录账号返回，联调时核对 |
| 5 | 发布时间缺失 | `note_infos[].post_time` 为毫秒时间戳，本次样本全部有值；解析器仍按抖音口径对缺失值计数不入库 |
