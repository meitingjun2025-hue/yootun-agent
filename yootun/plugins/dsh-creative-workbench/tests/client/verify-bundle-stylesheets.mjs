/**
 * 构建产物收尾校验（artifact plane，由包构建脚本在 tsdown 之后执行）：client
 * bundle 的 stylesheet 安装元数据契约。本包消费 page-shell / plugin-header /
 * data-state 三张 kit 样式表（kit-styles.ts 装载声明），页面壳 `container`
 * 声明必须进入 meta.stylesheets 且容器名不被逐文件哈希（背景缺陷见 wx/xhs
 * 同款脚本）。源码层清单守护见 bundle 装配测试。
 * @module
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

const bundlePath = join(process.cwd(), 'lib', 'client.js')
const bundle = readFileSync(bundlePath, 'utf8')
const metaStart = bundle.indexOf('stylesheets:{')
const metaText = metaStart < 0 ? '' : bundle.slice(metaStart, metaStart + 400_000)

const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }

check(metaStart >= 0, 'bundle 缺少 meta.stylesheets 安装元数据')
check(
  metaText.includes('"node_modules/@yootun/dsh-client-ui-kit/src/page-shell.module.css":{text:'),
  'kit 页面壳样式表未进入 bundle 的 meta.stylesheets',
)
check(
  metaText.includes('"node_modules/@yootun/dsh-client-ui-kit/src/plugin-header.module.css":{text:'),
  'kit 页头样式表未进入 bundle 的 meta.stylesheets',
)
check(
  metaText.includes('"node_modules/@yootun/dsh-client-ui-kit/src/data-state.module.css":{text:'),
  'kit 数据状态样式表未进入 bundle 的 meta.stylesheets',
)
check(metaText.includes('container:yootun-kit-page/inline-size'), '页面壳容器名声明缺失或被哈希')

const containerRules = metaText.match(/@container ([\w-]+)[^{]*\{/g) ?? []
check(
  containerRules.every(rule => rule.startsWith('@container yootun-kit-page ')),
  `容器名未统一为 yootun-kit-page：${containerRules.filter(rule => !rule.startsWith('@container yootun-kit-page ')).slice(0, 3).join('、')}`,
)
check(!/@container [\w-]+_yootun-kit-page/u.test(metaText), '存在逐文件哈希的容器名残留')

if (failures.length > 0) {
  console.error(`verify-bundle-stylesheets: ${failures.length} 项失败`)
  for (const failure of failures) console.error(`- ${failure}`)
  process.exit(1)
}
console.log('verify-bundle-stylesheets: stylesheet 安装元数据契约通过')
