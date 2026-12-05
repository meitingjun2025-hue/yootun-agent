/**
 * 运行态文件测试骨架（工单 M1 落地）：缺文件、损坏文件、摘要不一致时的空状态
 * 启动；`tokenDigest` 变化清游标与上下文凭证；`seenLimit`、`contextLimit` 裁剪；
 * `seq` 单调保护（含超出安全整数的值）；原子写后文件可读（设计规格 5.5）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import { test } from 'node:test'

test('the run-state file loads, validates and trims per the contract', { skip: '工单 M1 落地' }, () => {})
