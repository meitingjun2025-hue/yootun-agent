/**
 * kit 样式表清单守护（node --test）：kit-styles.ts 的装载声明必须与页面实际
 * 消费的 kit 组件一一对应（背景缺陷：kit 以编译产物内联而样式表未进安装元数
 * 据，页面壳容器查询整体失效）。本包消费面固定为 PluginPageShell /
 * PluginHeader / DataState 三组件。
 * 运行：`node --test tests/kit-styles.test.ts`。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const srcClientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client')
const kitStylesText = readFileSync(join(srcClientDir, 'kit-styles.ts'), 'utf8')
const pageText = readFileSync(join(srcClientDir, 'WorkbenchPage.tsx'), 'utf8')

/** 页面消费的 kit 组件 → 必须装载的样式表（组件名与 kit src 文件一一对应）。 */
const CONSUMED: Readonly<Record<string, string>> = {
  PluginPageShell: '@yootun/dsh-client-ui-kit/src/page-shell.module.css',
  PluginHeader: '@yootun/dsh-client-ui-kit/src/plugin-header.module.css',
  DataState: '@yootun/dsh-client-ui-kit/src/data-state.module.css',
}

test('kit-styles 装载声明与页面消费的 kit 组件一一对应', () => {
  for (const [component, stylesheet] of Object.entries(CONSUMED)) {
    assert.match(pageText, new RegExp(`\\b${component}\\b`), `页面应消费 ${component}`)
    assert.match(
      kitStylesText,
      new RegExp(`import '${stylesheet.replaceAll('.', '\\.')}'`),
      `${component} 的样式表 ${stylesheet} 必须在 kit-styles.ts 声明装载`,
    )
  }
  const declared = [...kitStylesText.matchAll(/import '([^']+)'/gu)].map((match) => match[1])
  assert.deepEqual(declared.sort(), Object.values(CONSUMED).concat().sort(), '装载清单不得多于或少于实际消费面')
})
