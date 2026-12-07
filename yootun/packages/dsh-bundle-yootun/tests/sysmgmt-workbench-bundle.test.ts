/**
 * 系统管理工作台 bundle 契约：access 先行、workspace 包可解析且暴露 client
 * 服务注入、bundle 依赖锁定。本文件只读 cordis.patch.yml 与包 manifest。
 * 运行：`node --test tests/sysmgmt-workbench-bundle.test.ts`。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const patchText = readFileSync(join(packageDir, 'cordis.patch.yml'), 'utf8')
const bundleManifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, unknown>
}
const require = createRequire(import.meta.url)

/** Parse id/name pairs inside the patch's single insert block. */
function insertedPlugins(): Array<{ id: string; name: string }> {
  const lines = patchText.split(/\r?\n/u)
  const startIndex = lines.findIndex(line => line === '- insert:')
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

test('sysmgmt 工作台排在 access 之后', () => {
  const entries = insertedPlugins()
  const accessIndex = entries.findIndex(entry => entry.id === 'yootun-workbench-access')
  const sysmgmtIndex = entries.findIndex(entry => entry.id === 'yootun-sysmgmt-workbench')
  assert.notEqual(accessIndex, -1)
  assert.notEqual(sysmgmtIndex, -1)
  assert.ok(sysmgmtIndex > accessIndex, `sysmgmt(${String(sysmgmtIndex)}) 必须在 access(${String(accessIndex)})之后`)
})

test('sysmgmt workspace 包暴露 client 入口与可见性服务注入', () => {
  const entry = insertedPlugins().find(candidate => candidate.id === 'yootun-sysmgmt-workbench')
  assert.ok(entry !== undefined, 'yootun-sysmgmt-workbench 必须出现在 insert 块')
  assert.equal(entry.name, '@yootun/dsh-sysmgmt-workbench')
  const packagePath = require.resolve(`${entry.name}/package.json`)
  const manifest = JSON.parse(readFileSync(packagePath, 'utf8')) as {
    name?: unknown
    exports?: Record<string, unknown>
    dsh?: { client?: { inject?: unknown } }
  }
  assert.equal(manifest.name, entry.name)
  assert.ok(manifest.exports?.['./client'] !== undefined, '插件必须声明 ./client 导出')
  const inject = manifest.dsh?.client?.inject
  assert.ok(Array.isArray(inject) && inject.includes('@deepseek-ai/dsh-client-ui-slots'))
  assert.ok(Array.isArray(inject) && inject.includes('@deepseek-ai/dsh-client-locale'))
})

test('bundle 依赖声明 sysmgmt 工作台', () => {
  assert.equal(bundleManifest.dependencies?.['@yootun/dsh-sysmgmt-workbench'], 'workspace:*')
})
