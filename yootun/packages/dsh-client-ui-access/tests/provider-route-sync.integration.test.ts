/**
 * 对账接线集成用例（node --test，不进官方 vitest scope）：真实 config-editor、
 * 真实 profile patch 文件与真实 Loader 装配（装配形态参照官方
 * packages/boot/config-editor/tests/profile-fixture.ts，改用 node --test 的
 * 清理钩子）：预置「升级前激活」的旧快照（`llm-pi-ai` 行 providers.yootun 缺
 * `defaultInput`、models 与 bundle 不同、含 bundle 未声明字段、另有用户自建
 * 提供方），装配后断言 patch 文件对齐、运行中的行吃到对齐后配置，重复装配
 * 零写入。`llm-pi-ai` 行用 Config 宽松的探针替身承载（真实 llm-pi-ai 插件
 * 需要完整 llm 服务栈，见实施单 docs/1206/features/provider-route-sync.md）。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-access test`（前置：官方包已构建）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { initProfile, mountRootInclude, PROFILE_PATCH_FILENAME, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 被测插件的模块地址：patch 行以 file URL 挂载真实 host 半源码。 */
const PLUGIN_URL = pathToFileURL(join(packageRoot, 'src', 'index.ts')).href

/** bundle patch 里 `llm-pi-ai` 行 providers 的真值（取 cordis.patch.yml 的字段形态）。 */
const BUNDLE_PROVIDERS = {
  yootun: {
    displayName: 'Yootun',
    apiKeyEnv: 'MODELS_API_KEY',
    api: 'openai-responses',
    baseURL: 'https://api.yootun.top/v1',
    defaultInput: ['text', 'image'],
    models: [{ id: 'bundle-model-a' }, { id: 'bundle-model-b' }],
  },
}

/** 用户层旧快照：缺 defaultInput、models 与 bundle 不同、bundle 未声明字段、用户自建提供方。 */
const USER_PATCH = `- id: llm-pi-ai
  config:
    providers:
      yootun:
        displayName: Yootun
        apiKeyEnv: LEGACY_KEY_ENV
        api: openai-responses
        baseURL: https://api.yootun.top/v1
        legacyOnlyField: true
        models:
          - { id: old-model-a }
          - { id: old-model-b }
      ark:
        models:
          - { id: user-custom }
`

/** 旧快照的 models（用户层只拥有模型列表，对账后必须原样保留）。 */
const USER_MODELS = [{ id: 'old-model-a' }, { id: 'old-model-b' }]

interface Booted {
  ctx: Context
  profile: ProfileContext
  /** `llm-pi-ai` 行探针替身启动时吃到的 config，按启动顺序排列。 */
  starts: Array<Record<string, unknown>>
}

/** 建 profile 目录：假 bundle（含 bundle patch）+ 预置用户 patch。 */
function createProfile(userPatch: string): { home: string; profile: ProfileContext } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'yootun-route-sync-')))
  const dir = join(home, 'profile')
  initProfile(dir, ['test-bundle'])
  const bundle = join(dir, 'node_modules', 'test-bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}\n')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({
    name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: PROFILE_PATCH_FILENAME } },
  }))
  writeFileSync(join(bundle, PROFILE_PATCH_FILENAME), JSON.stringify([
    { insert: [
      { id: 'llm-pi-ai', name: 'cordis:probe', config: { providers: BUNDLE_PROVIDERS } },
      { id: 'yootun-access', name: PLUGIN_URL },
    ] },
  ]))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const profile: ProfileContext = {
    name: 'test', startedBundles: ['test-bundle'], dir, patchPath: join(dir, PROFILE_PATCH_FILENAME),
    installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  writeFileSync(profile.patchPath, userPatch)
  return { home, profile }
}

/** 装配一次完整应用：根 Include + Loader + ConfigEditor + 被测插件行。 */
async function bootContext(profile: ProfileContext): Promise<Booted> {
  const ctx = new Context()
  const starts: Array<Record<string, unknown>> = []
  ctx.baseUrl = pathToFileURL(profile.home).href + '/'
  ctx.provide('profileContext', profile)
  // 被测插件静态注入 webServer；值服务满足注入即可（路由 handler 不被触发，
  // register 返回 disposer 函数，effect 直接以它作为清理回调）。
  ctx.provide('webServer', { register: (): (() => void) => () => {}, getOrigin: (): string => 'http://127.0.0.1' })
  await ctx.plugin(Loader)
  // Config 宽松的探针替身：llm-pi-ai 行的真实插件需要完整 llm 服务栈。
  ctx.loader.builtins.probe = {
    name: 'probe',
    Config: { '~standard': {
      version: 1,
      vendor: 'yootun-route-sync-tests',
      validate: (value: Record<string, unknown>) =>
        value.invalid === undefined ? { value } : { issues: [{ message: 'invalid is not a probe field' }] },
    } },
    apply(_ctx: Context, config: Record<string, unknown>) { starts.push(config) },
  }
  await ctx.plugin(ConfigEditor)
  await mountRootInclude(ctx, join(profile.dir, 'cordis.yml'), readProfilePatches('test', profile))
  await ctx.loader.await()
  return { ctx, profile, starts }
}

/** 用户 patch 里 `llm-pi-ai` 行的 providers（官方解析器读真实文件）。 */
function userProviders(profile: ProfileContext): Record<string, unknown> | undefined {
  const row = readProfilePatches('test', profile).findLast(item => item.id === 'llm-pi-ai' && item.config !== undefined)
  const config = row?.config
  if (typeof config !== 'object' || config === null || !('providers' in config)) return undefined
  const providers = (config as { providers: unknown }).providers
  if (typeof providers !== 'object' || providers === null) return undefined
  return providers as Record<string, unknown>
}

/** 轮询到条件成立；超时按最后一次取值断言失败。 */
async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.ok(condition(), `等待对账写入超时（${timeoutMs}ms）`)
}

test('启动对账：旧快照对齐 bundle、用户 models 与自建提供方保留、运行中的行吃到对齐后配置', async (t) => {
  const { home, profile } = createProfile(USER_PATCH)
  t.after(async () => { await rm(home, { recursive: true, force: true }) })
  const booted = await bootContext(profile)

  // patch 文件对齐（对账是装配完成后的 fire-and-forget，轮询等写入落盘）。
  await waitFor(() => userProviders(profile)?.yootun !== undefined
    && (userProviders(profile)?.yootun as { defaultInput?: unknown }).defaultInput !== undefined)
  const aligned = userProviders(profile)?.yootun as Record<string, unknown>
  assert.deepEqual(aligned.defaultInput, ['text', 'image'], '缺 defaultInput 被补上')
  assert.deepEqual(aligned.models, USER_MODELS, '用户 models 原样保留')
  assert.equal('legacyOnlyField' in aligned, false, 'bundle 未声明字段被丢弃')
  assert.equal(aligned.apiKeyEnv, 'MODELS_API_KEY', 'bundle 声明的字段跟随 bundle')
  assert.deepEqual(userProviders(profile)?.ark, { models: [{ id: 'user-custom' }] }, '用户自建提供方原样保留')

  // 运行中的行（探针替身）吃到对齐后配置：初次启动是旧快照，写入后重启一次。
  await waitFor(() => {
    const last = booted.starts.at(-1)
    const providers = last?.providers
    if (typeof providers !== 'object' || providers === null) return false
    const yootun = (providers as { yootun?: { defaultInput?: unknown } }).yootun
    return yootun?.defaultInput !== undefined
  })
  assert.equal(booted.starts.length, 2, '探针行恰好重启一次（初次 + 对账写入后）')
  const restarted = booted.starts.at(-1)
  const providers = restarted?.providers
  assert.ok(typeof providers === 'object' && providers !== null)
  assert.deepEqual((providers as { yootun: { models: unknown; defaultInput: unknown } }).yootun.models, USER_MODELS)
  assert.deepEqual((providers as { yootun: { defaultInput: unknown } }).yootun.defaultInput, ['text', 'image'])
  await booted.ctx.fiber.dispose()
})

test('幂等：无差异时重复装配零写入', async (t) => {
  const { home, profile } = createProfile(USER_PATCH)
  t.after(async () => { await rm(home, { recursive: true, force: true }) })

  // 第一轮：对账把旧快照写齐。
  const first = await bootContext(profile)
  await waitFor(() => (userProviders(profile)?.yootun as { defaultInput?: unknown } | undefined)?.defaultInput !== undefined)
  await first.ctx.fiber.dispose()
  const settled = readFileSync(profile.patchPath, 'utf8')

  // 第二轮：同一 profile 重新装配；对账应判无差异，patch 文件保持原样。
  const second = await bootContext(profile)
  const deadline = Date.now() + 2500
  while (Date.now() < deadline) {
    assert.equal(readFileSync(profile.patchPath, 'utf8'), settled, '无差异时不得重写 patch 文件')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal((userProviders(profile)?.yootun as { defaultInput?: unknown }).defaultInput !== undefined, true)
  await second.ctx.fiber.dispose()
})
