/**
 * Workbench visibility infrastructure bundle contract: the access plugin is
 * inserted before every workbench consumer, and its workspace package resolves.
 * 运行：`node --test tests/workbench-access-bundle.test.ts`。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const patchText = readFileSync(join(packageDir, 'cordis.patch.yml'), 'utf8')
const require = createRequire(import.meta.url)

/** Parse the id/name pairs inside this patch's single insert block. */
function insertedPlugins(): Array<{ id: string; name: string }> {
  const lines = patchText.split(/\r?\n/u)
  const startIndex = lines.findIndex((line) => line === '- insert:')
  assert.notEqual(startIndex, -1, 'patch 必须有 insert 块')
  const entries: Array<{ id: string; name: string }> = []
  let currentId: string | undefined
  for (const line of lines.slice(startIndex + 1)) {
    if (line.length > 0 && !line.startsWith('    ')) break
    const id = /^    - id: (.+)$/u.exec(line)?.[1]
    if (id !== undefined) currentId = id
    const name = /^      name: ['"](.+)['"]$/u.exec(line)?.[1]
    if (id !== undefined && name !== undefined) {
      entries.push({ id, name })
      currentId = undefined
    } else if (name !== undefined && currentId !== undefined) {
      entries.push({ id: currentId, name })
      currentId = undefined
    }
  }
  return entries
}

test('access 插件排在第一个工作台消费方之前', () => {
  const entries = insertedPlugins()
  const accessIndex = entries.findIndex((entry) => entry.id === 'yootun-workbench-access')
  const firstWorkbenchIndex = entries.findIndex((entry) => entry.id.endsWith('-workbench') && entry.id !== 'yootun-workbench-access')
  assert.notEqual(accessIndex, -1)
  assert.notEqual(firstWorkbenchIndex, -1)
  assert.ok(accessIndex < firstWorkbenchIndex, `access(${String(accessIndex)}) 必须在第一个工作台(${String(firstWorkbenchIndex)})之前`)
})

test('access 与四个既有工作台的 workspace 包均可解析', () => {
  const packageNames = [
    '@yootun/dsh-workbench-access',
    '@yootun/dsh-wx-channels-workbench',
    '@yootun/dsh-xhs-workbench',
    '@yootun/dsh-douyin-workbench',
    '@yootun/dsh-hr-workbench',
  ]
  const entries = insertedPlugins()
  for (const packageName of packageNames) {
    const entry = entries.find((candidate) => candidate.name === packageName)
    assert.ok(entry !== undefined, `${packageName} 必须出现在 insert 块`)
    const packageJson = require.resolve(`${packageName}/package.json`)
    const manifest = JSON.parse(readFileSync(packageJson, 'utf8')) as { name?: unknown }
    assert.equal(manifest.name, packageName)
  }
})
