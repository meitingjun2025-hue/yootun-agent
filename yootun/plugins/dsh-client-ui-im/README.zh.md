---
description: "yootun 设置页的 IM 机器人分区：按平台 tab 布局（飞书、企业微信、微信）与平台 logo、带脱敏 principal 与逐 bot 常用配置（工作区 / 模型 / 智能体预设覆写）的机器人设置卡、扫码面板与客户名称表单、配对码输入与先校验后绑定的手动表单，供运维 IM 机器人的用户与扩展分区的维护者阅读。"
kind: "package-reference"
---

# @yootun/dsh-client-ui-im

[English](README.md) | 中文

## 概述

`dsh-client-ui-im` 为设置页提供 IM 机器人分区。node 半为 Loader 提供浏览器半席位（`exports["./client"]`）；浏览器半注册 `settings.section` 槽位并按平台布局渲染：平台 tablist（飞书、企业微信与微信，每段带官方平台 glyph 与绑定数徽标，右侧显示当前平台的在线计数）；该平台的接入动作（状态目录条目带 `create` 的平台给主色扫码按钮；条目要求接入名的平台先展开内联客户名称表单——草稿去空白后为空、超 64 个 Unicode 码点（按码点计，不是 UTF-16 代码单元）或带控制字符时「生成二维码」禁用；目录声明 `manual` 的平台才给手动接入 outline 按钮）；按当前平台过滤的已接入机器人列表；平台空态（虚线卡 + 平台 glyph + 指引文案 + 该平台自己的接入按钮）。非当前平台的机器人不渲染。

每台机器人渲染为一张设置卡：平台 glyph 头像、显示名、脱敏的平台 principal（`maskPrincipal`——十二字符及以下原样，更长取前 7 与后 4、中间固定掩码）、`StateDot` 五态文案（在线 / 连接中（进行环）/ 离线 / 被其他设备接管 / 连接失败，停用为灰），启用且非在线的机器人另在卡内高亮行显示服务端原因。卡的动作行带逐 bot 补权限按钮（仅当 setup 能力表给该平台列出 `repair`）与解绑按钮；解绑按钮先打开危险操作确认框，不再直接发请求。卡内常用配置块显示工作区（生效工作目录：优先覆写，其次该行派生 `defaultCwd`，最后回落顶层工作区根）、模型（覆写值，或模型目录可读时的「跟随 DSH 默认 · 默认模型显示名」）与智能体预设（既有覆写对应 roster 名称或原始 id，无覆写显示「跟随默认」）；点击行内联展开编辑——工作区编辑器是输入框加原生目录选择（`uiWorkspace` 服务在场时），模型编辑器按 provider 分组列出目录条目、首项「跟随 DSH 默认」，预设编辑器首项「跟随 DSH 默认」、其后按 Host roster 返回顺序列出可组成的 preset；内置 preset 显示名在渲染时经共享 display fold 解析（可选 registry 缺席按空 roster 呈现，其他 roster 不可用时就地显示不可用文案）。保存提交一次 upsert 更新，携带该行当前 label、enabled 与 principal 及完整覆写集（选具体模型写 `provider` 与 `model`，选跟随清两键；选具体 preset 写 `agentPreset`，选跟随清该键；未触碰的覆写原样保留）。保存空值或该机器人派生默认目录时清除 `cwd` 覆写；保存失败就地显示错误，成功刷新列表。解绑确认框显示机器人显示名与平台，说明会话归档、独占工作区移除和文件保留，工作目录路径可选中复制并完整换行；打开时焦点在取消，Escape 关闭后回到触发卡片，请求进行中不可关闭；成功后乐观移除并刷新，失败保留该行并就地显示错误。

手动接入表单内联展开（嵌套组），平台标题与指引按词典取词，字段按状态路由的 `platforms` 投影数据驱动（secret 字段渲染密码框，主键字段标签走 `field.<key>` 词典词条、目录外键回落原始键）；平台出现在能力表时先经 setup 路由校验凭据对——失败就地显示固定原因并阻断绑定，校验成功时把返回的应用名作为绑定 label（未返回或为空则沿用服务端缺省——主键值，与扫码路径同一 label 来源）。当前平台存在进行中 attempt 时，扫码面板内联替换动作条：标题在 attempt 携带客户名称时用 `setupQrHeadingWithLabel`，否则按平台专属词条取词（缺失回落通用词条）；`qrcode.react` 的 `QRCodeSVG` 在本地渲染扫码地址（地址绝不发给第三方二维码服务）、三步说明、人性化倒计时（两分钟及以上按整分钟、以下按原始秒数）并在 attempt 报告 `detail: 'scanned'` 时追加「已扫码，等待确认」状态行、浏览器打开兜底与取消按钮。`awaiting_input` 状态追加配对码字段（`inputmode="numeric"`，与服务端同规则预检：去首尾空白后 1–16 位数字或英文字母；服务端拒绝格式时就地显示格式错误 `role="alert"`，状态漂移或路由不可用显示通用失败文案，提交走平台的 input 路由）。attempt 进入终态面板收起并显示状态文案，`succeeded` 立即刷新机器人列表。

两组轮询器随分区挂载存活：每次挂载创建全新的状态轮询器与按平台路由的扫码轮询器（打开即拉取一次），卸载即释放；切换平台 tab 时释放旧扫码轮询器并按该平台的 `setup.route` 创建新的（GET 轮询与 start / input / cancel 动作都按该路由——飞书轮询器仍读它的路由，微信读 `/api/desktop/yootun/im/weixin/setup`）——关闭设置页不会留下共享轮询器，重开必然看到新数据（共享轮询器布局的「卸载后列表陈旧」缺陷由生命周期测试钉住）。状态轮询页面可见时每 5 秒、隐藏即停；扫码轮询仅在 attempt 进行中保持 1 秒间隔。上一次拉取仍在途时，interval tick 与显式 `refresh()` 跳过本次，慢请求得以收敛而不是被逐周期 abort；隐藏时 abort 在途请求并丢弃迟到结果。确认解绑成功后乐观移除该行并刷新；手动绑定成功刷新；两条 GET 路由均以 `cache: 'no-store'` 请求。全部产品文案走类型化 locale 字典；平台名、各平台指引、手动标题与按钮文案、字段标签与全部扫码状态 / 错误文案只存在于 `src/client/locales.ts`。

## 当前阶段

随接入阶段工单、2026-12-01 设置页重构与微信 ClawBot 工单 M3（2026-12-06）实现：按平台布局、平台 glyph、机器人设置卡、常用配置块、挂载作用域轮询器与刷新收敛、解绑确认的焦点与失败保留、客户名称表单与配对码流程，由 `tests/client/section.test.tsx`、`tests/client/refresh.test.tsx`、`tests/client/bot-config.test.tsx`、`tests/client/unbind-confirm.test.tsx`、`tests/client/workspace-directory.test.tsx` 与 `tests/client/weixin-setup.test.tsx`（jsdom）覆盖。

## 配置

无。配置 schema 有意留空：部署值在 `@yootun/dsh-im-bots` 的注册表里，分区从状态路由（`GET /api/desktop/yootun/im/status`）读取目录、机器人状态、逐 bot 组合覆写、逐 bot 派生默认目录与工作区根，从 `GET /api/desktop/yootun/im/setup` 读取扫码能力表与 attempt 快照，驱动 `POST /api/desktop/yootun/im/bots`（绑定与常用配置保存）、`POST /api/desktop/yootun/im/bots/delete`、按平台的 `POST <setup.route>/start` / `…/input` / `…/cancel` 与 `POST /api/desktop/yootun/im/setup/verify`，经 `ctx.remote.session.modelCatalog()` 读模型目录（目录不可用时模型行退化为只显示「跟随 DSH 默认」），经 `ctx.remote.agentPresets.list()` 读智能体预设 roster（可选 registry 缺席按空 roster 呈现，其他不可用时预设行显示不可用文案），经可选的 `uiWorkspace` 服务读原生目录选择器（服务缺席时工作区编辑器只留输入框）。重构与微信工单新增词典键：平台 tab（`platformSwitch`、`onlineCount`）、按平台的手动标题与按钮（`manualTitle.<id>`、`manualButton.<id>` 带通用回落）、扫码面板步骤（`setupQrHeading`、`setupStep1`–`setupStep3`，含 `platform.weixin` 词条与通用回落）、客户名称表单（`setupFormTitle`、`setupLabel*`、`setupGenerateQr`）、配对码（`setupVerifyCode*`、`setupStateAwaitingInput`、`setupStateScanned`、`setupQrHeadingWithLabel`）、微信错误码（`setupError.qr_request_rejected` 等）与微信 fatal 文案（`stateFatal.weixin`）、常用配置块（`config*`）。

## 命令

```
pnpm --filter @yootun/dsh-client-ui-im build
pnpm --filter @yootun/dsh-client-ui-im test
```

## 所属工单

由[飞书 + 企业微信接入阶段工单](../../docs/1130/features/im-feishu-wecom-work-orders.md)、[2026-12-01 设置页实施单](../../docs/1201/features/im-settings-ui.md)与微信 ClawBot 工单 M3（`docs/1205/features/im-weixin-work-orders.md`）跟踪。
