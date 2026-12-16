# 2026-12-15 实施单索引

| 实施单 | 范围 | 状态 |
|---|---|---|
| [企业首页标语](features/brand-home-headline.md) | 升级到 0.3.0-rc.2 后保留企业标语，不随官方账号登录状态切换 | 自动化与 Web 验证通过，桌面真机待验 |
| [企业 TypeScript 编译入口](features/typescript-compiler.md) | 企业包构建和测试类型检查统一使用仓库编译器入口 | 构建、测试和仓库检查通过 |
| [创作台 · 图片生成与本地图库](features/creative-workbench.md) · [验收](features/creative-workbench-acceptance.md) | Tools 统一调度 1–4 张，工作台与 Agent 同步支持批量；独立入口、员工权限及本机永久图库 | W5 本机服务与图库装配已通过本地验收，W6 已接入客户端读取层，正在开发首屏、参考图、逐张预览与图库；W3 在 W6 后执行，仍需隔离环境与部署许可；两面批量未开放 |
