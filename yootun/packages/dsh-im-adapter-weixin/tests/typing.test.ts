/**
 * 输入状态测试骨架（工单 M2 落地）：取票据与刷新节奏（假时钟）、失败后
 * `retryDelayMs` 内不再请求、`stopTyping` 发 `status: 2`、`disconnect` 清理、
 * 毫秒内启停的调用顺序（设计规格 5.8）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import { test } from 'node:test'

test('typing tickets, refresh cadence and teardown behave per the contract', { skip: '工单 M2 落地' }, () => {})
