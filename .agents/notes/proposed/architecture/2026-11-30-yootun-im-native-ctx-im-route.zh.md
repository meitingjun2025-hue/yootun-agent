# Agent Note: yootun IM 接入路线决策：原生 ctx.im 之上接入，不采用 dsh-im 作运行时基座

Status: proposed

[English](2026-11-30-yootun-im-native-ctx-im-route.md) | 中文

## 问题

yootun 要把飞书与企业微信（智能机器人）会话接入桌面部署。候选基座有两套：仓内自带的 IM 栈——vendored Satori core、`@deepseek-ai/cordis-plugin-im-adapter-lark`、实验性的 `@deepseek-ai/dsh-im` 宿主及其 `ctx.im` 服务；以及独立的 `@xmanrui/dsh-im` 实现（本地只读参考副本在 `/home/ubuntu/repo/dsh-im`），一套非 Cordis 运行时，自带 bridge、channel controller 与配置面。接入需要一个长期成立的答案：运行时由哪一套承载。

## 方案

站在原生栈之上：组合官方 `@deepseek-ai/dsh-im-bundle`，飞书零适配器代码复用 `adapter-lark`，企业微信新写一个 Satori 适配器（`@yootun/cordis-plugin-im-adapter-wecom`，内核结构对照 `adapter-lark` 与 core 的 `WsClientBase`），yootun 自有行为收敛在四个平台中立业务插件与一个门面库 `@yootun/dsh-im-kit`（能力探测、`ctx.im` 转发面、企微键方案、`im_sessions` 聊天键迁移）。`@xmanrui/dsh-im` 只作协议参考，不进入运行时依赖图，不复制其 bridge。

决策依据三点事实：

1. 官方栈已实现全部内核能力——连接生命周期、intake 持久化、会话托管、输出渲染、模式解析、conformance 套件。再造一个内核等于把这套行为 fork 一份，随每次官方发版双份维护。
2. `@xmanrui/dsh-im` 运行在自己的进程模型上（单例 bridge、controller 接线、自有配置存储），与 Cordis effect 注册、Loader 组合、隔离 realm、桌面审批面对不上；以其为基座会把 yootun 桌面耦合到 harness 升级路径之外的运行时。
3. 官方 IM 平面是实验性的、随上游移动。一个带能力探测的门面（`dsh-im-kit`）把这种不稳定收敛到一个包；`platform-neutral` 红线保证业务插件无平台字面量，官方企微适配器出现时按「换 patch 行 + `remapChatKeys`」切换，业务插件零改动（切换手册见实施单 2.3）。

## 备选路线

**直接安装 `@xmanrui/dsh-im` 作运行时基座。** 拒绝：重复实现 harness 已自带的内核；脱离 Cordis 生命周期（无 effect 注册、无 Loader 组合、无隔离 `http` realm）；飞书/企微传输层的演进被移出上游同步流程。飞书侧还会失去官方 `adapter-lark` 被 conformance 与 goldens 锁定的行为。

**把 `@xmanrui/dsh-im` 的模块当库复用**（其企微 bridge、stream supervisor、卡片 helper）。拒绝：这些模块带着与整体相同的运行时假设（进程内单例、自有配置与状态文件），「当库用」仍然 fork 了运行时；其中独立价值最高的部分是协议细节，改以官方企微长连接文档核对，本地副本保持只读。

## 验收标准

- M0–M5 按阶段工单落地；每个交付的 yootun 包运行时依赖图不含 `@xmanrui/dsh-im`。
- 业务插件（`dsh-im-router`、`dsh-im-output-card`、`dsh-im-bots`、`dsh-client-ui-im`）保持平台中立红线全绿；`wecom`/`lark`/`feishu` 知识只存在于适配器包、配置值与测试夹具。
- 升级清单（`yootun/docs/upstream-sync.md` 的 IM 附录）与官方适配器切换手册随每次上游同步保持最新；切换演练测试用占位官方适配器经 `remapChatKeys` 通过。

## 风险

- 上游长期保持 `@deepseek-ai/dsh-im` 实验性并变动其面：能力探测明确降级（缺 `im` 拒绝加载插件，缺 `outputs` 禁用渲染器），需要随迁改动的只有门面一个包。
- 官方企微适配器出现且聊天键约定不同：迁移范围由切换手册限定（换适配器行、改来源 bot、跑 `remapChatKeys`）；旧消息引用退化为普通发送，历史不丢。
- vendored IM 包收紧契约：conformance 与 goldens 在适配器包失败，业务插件只见门面，不受波及。
