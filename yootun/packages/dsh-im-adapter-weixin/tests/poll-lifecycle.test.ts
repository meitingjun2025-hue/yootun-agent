/**
 * 长轮询生命周期测试骨架（工单 M1 落地）：握手成功、握手可重试错误按延迟重试
 * 后成功、`-14` → `fatal` 且不进入循环、重试耗尽 → `retryable`、循环内失败置
 * `RECONNECT` 并退避、恢复后 `online`、`stop()` 中止在途长轮询并 `notifystop`、
 * `stop()` 后再 `start()` 不受旧循环干扰且无遗留定时器（epoch 防竞态）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import { test } from 'node:test'

test('the poll loop starts, recovers and stops without racing a restart', { skip: '工单 M1 落地' }, () => {})
