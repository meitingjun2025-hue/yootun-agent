/**
 * conformance 用例（设计规格 5.12）：纯文本模式挂上 `FakeAdapter` 跑
 * `runConformance`（注册元素原生渲染、语料文本守恒、报告完整）与
 * `renderCorpus`（语料覆盖完整、每案至少一个 payload）。
 *
 * skip 清单：空。纯文本模式没有声明任何 envelope 标签（`<title>` 不进本模式
 * 的注册表），`pre` 的 `lang` 与 `img` 的 `inline` 变体都已声明——lang 是提示
 * 性变体（纯文本忽略语言标注），inline 是行内图片（`p` 的 handler 把行内媒
 * 体提升为独立部件，见 modes/text.ts），两种树都能原生渲染，因此没有需要跳
 * 过的形态或语料案；语料案不超 `limit.message.parts`（默认 8）条预算，文本
 * 守恒全部成立。流式脚本不跑：本适配器没有流式驱动（`streamDriver` 恒
 * `undefined`，core 走内置 `final` 策略终稿一次发送），`streamingScripts()`
 * 没有 text 模式的可执行脚本形态。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mountFakeAdapter, renderCorpus, runConformance } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { createWeixinModes } from '../src/modes/index.ts'

test('the text mode passes conformance over the shared corpus with an empty skip list', async () => {
  const mounted = await mountFakeAdapter({ modes: createWeixinModes() })
  try {
    const result = await runConformance(mounted.bot, 'text')
    assert.equal(result.ok, true)
    assert.deepEqual(result.problems, [])
    assert.ok(result.cases > 80, `the run covered ${result.cases} cases`)
    // skip 清单为空（原因见文件头注释）：断言为空清单本身，防止未来新增未声
    // 明变体或 envelope 标签时静默退化成 skip。
    assert.deepEqual(result.skipped, [])
  } finally {
    await mounted.ctx.fiber.dispose()
  }
})

test('renderCorpus covers the whole corpus for the text mode', async () => {
  const mounted = await mountFakeAdapter({ modes: createWeixinModes() })
  try {
    const corpus = await renderCorpus(mounted.bot, 'text')
    assert.ok(corpus.length > 35, `renderCorpus produced ${corpus.length} renderings`)
    for (const rendering of corpus) {
      assert.ok(rendering.payloads.length >= 1, `${rendering.name} rendered at least one payload`)
      for (const payload of rendering.payloads) {
        const shape = payload as { kind: string; text?: string; media?: string }
        // 文本模式只产三种 payload 形态，media 部件的名字与大小在 dry-run 下由
        // 确定性缺省补齐。
        assert.ok(
          shape.kind === 'text' || shape.kind === 'image' || shape.kind === 'file',
          `${rendering.name}: unexpected payload kind ${shape.kind}`,
        )
        if (shape.kind === 'text') assert.ok(typeof shape.text === 'string')
        if (shape.kind === 'image' || shape.kind === 'file') assert.ok(typeof shape.media === 'string')
      }
    }
  } finally {
    await mounted.ctx.fiber.dispose()
  }
})
