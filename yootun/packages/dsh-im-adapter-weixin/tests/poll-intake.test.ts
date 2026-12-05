/**
 * 批处理 intake 测试骨架（工单 M1 落地）：批内排序、游标推进时机（完成后推进、
 * 未完成不推进）、`seen` 去重、准入外发送者丢弃且不 `receive`、`message_type === 2`
 * 跳过、毒消息达到上限后丢弃并推进、处理中 `stop()` 不推进游标。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import { test } from 'node:test'

test('batch intake orders, deduplicates and acknowledges per the contract', { skip: '工单 M1 落地' }, () => {})
