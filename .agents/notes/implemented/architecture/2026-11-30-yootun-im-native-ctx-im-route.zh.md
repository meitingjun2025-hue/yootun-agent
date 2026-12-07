# Agent Note: yootun IM 接入路线决策：原生 ctx.im 之上接入，不采用 dsh-im 作运行时基座

Status: implemented

[English](2026-11-30-yootun-im-native-ctx-im-route.md) | 中文

## 问题

yootun 要把飞书与企业微信（智能机器人）会话接入桌面部署。候选基座有两套：仓内自带的 IM 栈——vendored Satori core、`@deepseek-ai/cordis-plugin-im-adapter-lark`、实验性的 `@deepseek-ai/dsh-im` 宿主及其 `ctx.im` 服务；以及独立的 `@xmanrui/dsh-im` 实现（本地只读参考副本在 `/home/ubuntu/repo/dsh-im`），一套非 Cordis 运行时，自带 bridge、channel controller 与配置面。接入需要一个长期成立的答案：运行时由哪一套承载。

## 决策

yootun IM 接入站在原生栈之上。yootun bundle 组合官方 `@deepseek-ai/dsh-im-bundle`；飞书零适配器代码复用 `adapter-lark`；没有官方适配器的平台各有一个 yootun Satori 适配器——企业微信（智能机器人）是 `@yootun/cordis-plugin-im-adapter-wecom`（内核结构对照 `adapter-lark` 与 core 的 `WsClientBase`），微信 ClawBot 是 `@yootun/cordis-plugin-im-adapter-weixin`，作为第三个平台走同一条链路。各平台共有的行为收敛在平台中立业务插件里，只经一个门面库 `@yootun/dsh-im-kit` 消费 IM 宿主：消息路由、输出渲染器、动态挂载适配器的机器人注册表、设置页、工作表情回应、审批卡桥接。扫码接入是平台专属的，各自成包。门面库持有能力探测、`ctx.im` 转发面、企微与微信的聊天键方案、聊天键迁移。`@xmanrui/dsh-im` 只作协议参考，不进入运行时依赖图，不复制其 bridge。

决策依据三点事实：

1. 官方栈已实现全部内核能力——连接生命周期、intake 持久化、会话托管、输出渲染、模式解析、conformance 套件。再造一个内核等于把这套行为 fork 一份，随每次官方发版双份维护。
2. `@xmanrui/dsh-im` 运行在自己的进程模型上（单例 bridge、controller 接线、自有配置存储），与 Cordis effect 注册、Loader 组合、隔离 realm、桌面审批面对不上；以其为基座会把 yootun 桌面耦合到 harness 升级路径之外的运行时。
3. 官方 IM 平面是实验性的、随上游移动。一个带能力探测的门面（`dsh-im-kit`）把这种不稳定收敛到一个包；`platform-neutral` 红线保证业务插件无平台字面量，官方企微或微信适配器出现时按「换适配器行 + `remapChatKeys`」切换，业务插件零改动（切换手册见 `yootun/docs/upstream-sync.md` 的 IM 附录）。

## 备选路线

**直接安装 `@xmanrui/dsh-im` 作运行时基座。** 拒绝：重复实现 harness 已自带的内核；脱离 Cordis 生命周期（无 effect 注册、无 Loader 组合、无隔离 `http` realm）；飞书/企微传输层的演进被移出上游同步流程。飞书侧还会失去官方 `adapter-lark` 被 conformance 与 goldens 锁定的行为。

**把 `@xmanrui/dsh-im` 的模块当库复用**（其企微 bridge、stream supervisor、卡片 helper）。拒绝：这些模块带着与整体相同的运行时假设（进程内单例、自有配置与状态文件），「当库用」仍然 fork 了运行时；其中独立价值最高的部分是协议细节，改以官方企微长连接文档核对，本地副本保持只读。

## 后果

- yootun 桌面只承载一套 IM 内核，即 harness 自带的那套。没有哪个交付的 yootun 包依赖 `@xmanrui/dsh-im`；其协议细节只经只读参考副本查证。
- 企微适配器包里的 `platform-neutral` 用例对七个业务插件（路由、两个输出渲染器、机器人注册表、设置页、工作表情回应、审批卡）`src` 下的任何 `wecom`、`lark`、`feishu`、`weixin` 字面量报错。平台知识只存在于适配器包、平台专属的接入包、三个豁免文件（适配器目录表、设置页文案词典、平台显示资产）、配置值与测试夹具。
- `yootun/docs/upstream-sync.md` 的 IM 附录与官方适配器切换手册承载升级流程；`@yootun/dsh-bundle-yootun` 的切换演练测试用占位官方适配器经 `remapChatKeys` 通过。
- 上游变动实验性的 `@deepseek-ai/dsh-im` 面时，门面处明确降级——缺 `im` 拒绝加载插件，缺 `outputs` 禁用渲染器——需要随迁改动的只有门面一个包。
- 官方企微或微信适配器出现且聊天键约定不同时，迁移范围有界（换适配器行、改来源 bot、跑 `remapChatKeys`）；旧消息引用退化为普通发送，历史不丢。
- vendored IM 包收紧契约时，conformance 与 goldens 在适配器包失败，业务插件只见门面，不受波及。
