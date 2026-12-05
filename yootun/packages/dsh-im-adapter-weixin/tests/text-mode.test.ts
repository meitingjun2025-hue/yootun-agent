/**
 * 纯文本模式测试骨架（工单 M1 落地；媒体部件随工单 M2 补齐）：设计规格 5.10
 * 元素表每行一例、长文本分段（换行切、硬切、代理对不拆开、`limit.message.parts`
 * 截断与降级报告），goldens 放 `tests/goldens/text/*.json`。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import { test } from 'node:test'

test('the text mode renders every element and splits long text per the contract', { skip: '工单 M1 落地' }, () => {})
