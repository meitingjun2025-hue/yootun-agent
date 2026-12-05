/**
 * conformance 测试骨架（工单 M2 落地）：`runConformance` + `renderCorpus` 全绿
 * （入口 `@deepseek-ai/cordis-plugin-im-core/testing`）；不跑流式脚本；skip 清
 * 单写死在测试文件并逐条注明原因（设计规格 5.12）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import { test } from 'node:test'

test('the adapter passes the core conformance suite', { skip: '工单 M2 落地' }, () => {})
