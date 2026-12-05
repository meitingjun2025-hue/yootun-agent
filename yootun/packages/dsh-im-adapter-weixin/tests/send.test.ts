/**
 * 出站发送测试骨架（工单 M1 落地文本；图片 / 文件 payload 随工单 M2 补齐）：
 * payload 形态、`contextToken` 取 referrer 与回退、每用户串行、令牌桶（排队
 * 上限与超时 `rate-limit`）、gate 回收、`network-error` 重试两次后抛出、
 * `timeout` 不重试、非 direct 聊天拒绝、发送前后输入状态暂停与恢复。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import { test } from 'node:test'

test('sends serialize, queue and rate-limit per chat per the contract', { skip: '工单 M1 落地' }, () => {})
