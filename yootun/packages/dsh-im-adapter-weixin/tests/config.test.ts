/**
 * 配置加载测试骨架（工单 M1 落地）：默认值、越界拒绝、`baseUrl` 非法 host /
 * 非 https / 带端口的加载失败、`botId` / `token` 空串拒绝（设计规格 5.2）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import { test } from 'node:test'

test('the full config schema validates defaults and rejects out-of-range values', { skip: '工单 M1 落地' }, () => {})
