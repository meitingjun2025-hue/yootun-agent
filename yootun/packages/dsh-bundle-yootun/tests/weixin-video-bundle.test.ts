/**
 * 微信多图生视频 bundle 契约：专用 preset 与插件行、逐字附录文本、默认参数、
 * resolver manifest 与工具白名单。本测试只读 patch / manifest / 实施单。
 * 运行：`pnpm --filter @yootun/dsh-bundle-yootun test`。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { parse } from 'yaml'
import { test } from 'node:test'
import { PRESET_TOOL_ALLOWLIST } from '@yootun/dsh-im-weixin-video/src/policy.ts'

const bundleDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const repositoryDir = resolve(bundleDir, '../../..')
const patchText = readFileSync(join(bundleDir, 'cordis.patch.yml'), 'utf8')
const bundleManifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, unknown>
  dsh?: { bundle?: { patch?: unknown } }
}
const require = createRequire(import.meta.url)
const implementationDir = dirname(require.resolve('@yootun/dsh-im-weixin-video/package.json'))
const implementationManifestText = readFileSync(join(implementationDir, 'package.json'), 'utf8')
const implementation = JSON.parse(implementationManifestText) as {
  name?: unknown
  exports?: Record<string, unknown>
  dsh?: { client?: unknown }
}
const document = parse(patchText) as Array<Record<string, unknown>>
const insert = (document.find(entry => Array.isArray(entry.insert))?.insert ?? []) as Array<Record<string, unknown>>
const preset = insert.find(entry => entry.id === 'preset-yootun-weixin-video') as {
  name?: string
  config?: {
    id?: string
    order?: number
    name?: string
    description?: string
    plugins?: Array<{ id?: string; config?: { complete?: boolean; includeRuntimeContext?: boolean; prefix?: string } }>
  }
} | undefined
const plugin = insert.find(entry => entry.id === 'yootun-im-weixin-video') as {
  name?: string
  inject?: string[]
  config?: {
    defaultVersion?: string
    versions?: Array<{
      id?: string
      name?: string
      steps?: Array<{ key?: string; label?: string; hint?: string }>
      promptTemplate?: string
      defaults?: Record<string, unknown>
    }>
    staging?: Record<string, unknown>
    wait?: Record<string, unknown>
    send?: Record<string, unknown>
    approval?: { preset?: string; toolName?: string }
  }
} | undefined

/**
 * Extract one ```text fence that follows an implementation-single appendix heading.
 * @param heading - exact appendix heading.
 * @returns the fenced content without the closing fence.
 */
function appendixFence(heading: string): string {
  const document = readFileSync(join(repositoryDir, 'yootun/docs/1208/features/weixin-video-workflow.md'), 'utf8')
  const headingAt = document.indexOf(heading)
  assert.notEqual(headingAt, -1, `${heading} 必须存在`)
  const opening = document.indexOf('```text', headingAt)
  assert.notEqual(opening, -1, `${heading} 后必须有 text 代码块`)
  const contentStart = opening + '```text'.length
  const closing = document.indexOf('\n```', contentStart)
  assert.notEqual(closing, -1, `${heading} 的 text 代码块必须闭合`)
  return document.slice(contentStart, closing).replace(/^\r?\n/u, '')
}

test('专用 preset 行先于微信视频插件行插入', () => {
  assert.ok(preset !== undefined, 'preset 行必须在 insert 块')
  assert.equal(preset.name, '@deepseek-ai/dsh-agent-preset')
  assert.ok(plugin !== undefined, '插件行必须在 insert 块')
  assert.equal(plugin.name, '@yootun/dsh-im-weixin-video')
  const presetIndex = insert.findIndex(entry => entry.id === 'preset-yootun-weixin-video')
  const pluginIndex = insert.findIndex(entry => entry.id === 'yootun-im-weixin-video')
  assert.ok(presetIndex < pluginIndex)
  assert.deepEqual(plugin.inject, ['im', 'tools', 'yootunWorkbench', 'fs', 'workingDirectory'])
})

test('preset id 与插件 approval.preset 一致且 persona 逐字取自附录 D', () => {
  assert.equal(preset?.config?.id, 'yootun-weixin-video')
  assert.equal(preset?.config?.order, 10)
  assert.equal(plugin?.config?.approval?.preset, preset?.config?.id)
  assert.equal(plugin?.config?.approval?.toolName, 'mcp__yootun-agent__yootun_video_task_create')
  const persona = preset?.config?.plugins?.find(entry => entry.id === 'persona')
  assert.ok(persona !== undefined)
  assert.equal(persona.config?.complete, true)
  assert.equal(persona.config?.includeRuntimeContext, false)
  assert.equal(persona.config?.prefix?.replace(/\n$/u, ''), appendixFence('## 附录 D：persona 全文'))
})

test('提示词逐字取自附录 C 且步骤与默认参数符合实施单', () => {
  const version = plugin?.config?.versions?.find(entry => entry.id === plugin?.config?.defaultVersion)
  assert.ok(version !== undefined)
  assert.equal(plugin?.config?.defaultVersion, 'car-ad')
  assert.equal(version.promptTemplate?.replace(/\n$/u, ''), appendixFence('## 附录 C：提示词模板原文'))
  assert.deepEqual(version.steps?.map(step => step.key), ['scene', 'front', 'side', 'cabin', 'rear'])
  assert.deepEqual(version.defaults, {
    duration: 15,
    resolution: '720p',
    ratio: '9:16',
    generateAudio: true,
    watermark: false,
  })
  assert.deepEqual(plugin?.config?.staging, { ttlMs: 7200000, maxBytes: 10485760 })
  assert.deepEqual(plugin?.config?.wait, { pollIntervalSeconds: 10, maxPolls: 36 })
  assert.deepEqual(plugin?.config?.send, { maxBytes: 10485760, timeoutMs: 120000 })
})

test('插件包可解析、导出面完整且 bundle 依赖声明该包', () => {
  assert.equal(implementation.name, '@yootun/dsh-im-weixin-video')
  assert.equal(implementation.exports?.['.'] !== undefined, true)
  assert.equal(implementation.exports?.['./src/*'] !== undefined, true)
  assert.equal(implementation.exports?.['./package.json'] !== undefined, true)
  assert.equal(implementation.dsh?.client, undefined, 'host 半插件不得声明 client 入口')
  assert.equal(bundleManifest.dependencies?.['@yootun/dsh-im-weixin-video'], 'workspace:*')
  assert.equal(bundleManifest.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(implementationManifestText.includes('"name": "@yootun/dsh-im-weixin-video"'), true)
})

test('preset 策略白名单包含全部工作流宿主工具与既有 MCP 公共名', () => {
  assert.deepEqual(PRESET_TOOL_ALLOWLIST, [
    'im_workflow_spec',
    'im_video_prompt',
    'im_media_stage',
    'im_media_upload',
    'im_wait',
    'im_send_video_from_url',
    'mcp__yootun-agent__yootun_video_task_create',
    'mcp__yootun-agent__yootun_media_task_get',
  ])
})
