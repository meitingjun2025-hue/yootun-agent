/**
 * 入站解码测试骨架（工单 M1 落地；媒体项随工单 M2 补齐）：设计规格 5.6 表每
 * 行至少一例（文本、语音转写、图片、文件、视频、引用、未知类型、空消息、缺
 * id 丢弃），goldens 放 `tests/goldens/decode/*.json`，消息样本放
 * `tests/fixtures/messages/*.json`。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import { test } from 'node:test'

test('every inbound message kind decodes per the contract table', { skip: '工单 M1 落地' }, () => {})
