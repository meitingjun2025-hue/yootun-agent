/**
 * 微信多图生视频 bundle 契约：专用 preset 与根级 policy 行、persona 取自 1211 体验优化实施单附录 D、
 * 提示词模板、默认参数、resolver manifest 与工具白名单。本测试只读 patch / manifest / 实施单。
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
import { assertConfig, Config } from '@yootun/dsh-im-weixin-video/src/config.ts'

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

/** bundle 内一个 Cordis 插件行的宽松读取形状。 */
interface PluginRow {
  id?: string
  name?: string
  inject?: string[]
  config?: Record<string, unknown>
}

const preset = insert.find(entry => entry.id === 'preset-yootun-weixin-video') as
  | { inject?: string[]; name?: string; config?: { id?: string; order?: number; name?: string; description?: string; plugins?: PluginRow[] } }
  | undefined
const plugin = insert.find(entry => entry.id === 'yootun-im-weixin-video') as PluginRow | undefined

/**
 * 读取实施单中指定标题后的第一个 text 代码块。
 * @param heading - 附录标题原文。
 * @param documentPath - 仓库相对实施单路径；默认读取模板 2 提示词附录所在的实施单。
 * @returns 代码块内容，不含闭合围栏与末尾换行。
 */
function appendixFence(
  heading: string,
  documentPath = 'yootun/docs/1211/features/weixin-video-second-template.md',
): string {
  const document = readFileSync(join(repositoryDir, documentPath), 'utf8')
  const headingAt = document.indexOf(heading)
  assert.notEqual(headingAt, -1, `${heading} 必须存在`)
  const opening = document.indexOf('```text', headingAt)
  assert.notEqual(opening, -1, `${heading} 后必须有 text 代码块`)
  const contentStart = opening + '```text'.length
  const closing = document.indexOf('\n```', contentStart)
  assert.notEqual(closing, -1, `${heading} 的 text 代码块必须闭合`)
  return document.slice(contentStart, closing).replace(/^\r?\n/u, '')
}

/** 读取运行时 persona 的唯一实施单来源：1215 编排实施单 §3.12（全文随该单修订）。 */
function personaPrefix(): string {
  return appendixFence('### 3.12 预设角色指令全文（拟定）', 'yootun/docs/1215/features/weixin-video-orchestration.md')
}

test('微信视频策略等待 IM 和存储域，预设等待策略注册后再加载工具', () => {
  assert.ok(preset !== undefined, 'preset 行必须在 insert 块')
  assert.equal(preset.name, '@deepseek-ai/dsh-agent-preset')
  assert.deepEqual(preset.inject, ['yootunImPresetPolicy'])
  assert.ok(plugin !== undefined, '插件行必须在 insert 块')
  assert.equal(plugin.name, '@yootun/dsh-im-weixin-video')
  const presetIndex = insert.findIndex(entry => entry.id === 'preset-yootun-weixin-video')
  const pluginIndex = insert.findIndex(entry => entry.id === 'yootun-im-weixin-video')
  assert.ok(presetIndex < pluginIndex)
  assert.deepEqual(plugin.inject, ['im', 'storageDomain'])
})

test('根级行只挂 policy 且审批目标指向专用 preset', () => {
  const config = plugin?.config
  assert.ok(config !== undefined)
  assert.equal(config.role, 'policy')
  assert.deepEqual(config.approval, {
    preset: 'yootun-weixin-video',
    toolName: 'mcp__yootun-agent__yootun_video_task_create',
  })
  assert.equal('versions' in config, false, '提示词配置不得在根级行重复一份')
  assert.equal('staging' in config, false)
  assert.equal('wait' in config, false)
  assert.equal('send' in config, false)
})

test('根级 policy 持有收集账本、恢复保留设置且 tools 角色不重复持有', () => {
  const config = plugin?.config
  assert.ok(config !== undefined)
  assert.deepEqual(config.collect, {
    windowMs: 2500,
    maxItems: 9,
    judgeTimeoutMs: 90000,
  })
  assert.deepEqual(config.recovery, {
    recordTtlMs: 86400000,
    requestTtlMs: 7200000,
    sweepIntervalMs: 60000,
    maxRecordsPerSession: 32,
  })
  const tools = preset?.config?.plugins?.find(entry => entry.id === 'yootun-im-weixin-video-tools')
  const toolsConfig = tools?.config
  assert.ok(toolsConfig !== undefined)
  assert.equal('collect' in toolsConfig, false)
  assert.equal('recovery' in toolsConfig, false)
})

test('preset 行挂 persona 与 tools 且 tools 配置完整', () => {
  assert.equal(preset?.config?.id, 'yootun-weixin-video')
  assert.equal(preset?.config?.order, 10)
  assert.equal(plugin?.config && typeof plugin.config === 'object' && 'approval' in plugin.config
    ? (plugin.config.approval as { preset?: string }).preset
    : undefined, preset?.config?.id)
  const persona = preset?.config?.plugins?.find(entry => entry.id === 'persona')
  const tools = preset?.config?.plugins?.find(entry => entry.id === 'yootun-im-weixin-video-tools')
  assert.ok(persona !== undefined)
  assert.ok(tools !== undefined)
  assert.equal(tools.name, '@yootun/dsh-im-weixin-video')
  assert.equal(tools.config?.role, 'tools')
  assert.equal(persona.config?.complete, true)
  assert.equal(persona.config?.includeRuntimeContext, false)
  const personaPrefixText = persona.config?.prefix
  assert.ok(typeof personaPrefixText === 'string')
  assert.equal(personaPrefixText.replace(/\n$/u, ''), personaPrefix())
  assert.equal(tools.config?.defaultVersion, 'car-ad')
  assert.deepEqual(tools.config?.staging, { ttlMs: 7200000, maxBytes: 10485760 })
  assert.deepEqual(tools.config?.wait, { pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 })
  assert.deepEqual(tools.config?.send, { maxBytes: 10485760, timeoutMs: 120000 })
  assert.deepEqual(tools.config?.generation, { channel: 'ark', model: 'doubao-seedance-2-0-mini-260615' })
})

test('persona 明确索要链接用 link、查询补发取链接不创建新任务，失败换图需重新核对确认', () => {
  const persona = preset?.config?.plugins?.find(entry => entry.id === 'persona')
  const prefix = persona?.config?.prefix
  assert.ok(typeof prefix === 'string')
  // 索要原片链接走 im_video_reply 的 link，与进度、补发同属只读或重投递。
  assert.match(prefix, /索要原片链接用 link/u)
  assert.match(prefix, /查询、补发与获取链接都只是查状态或重投递，不会创建新任务/u)
  // /new 换代后旧任务按身份隔离查不到：查询与重试只承诺当前对话局限，不引导跨会话查询。
  assert.match(prefix, /这些查询与重试只覆盖本次对话里的任务，查不到之前对话的任务，也不要让用户提供任务编号去查其他对话/u)
  // 明确失败后换图重做必须重新核对确认，不沿用旧确认。
  assert.match(prefix, /任务明确失败后想换图重做时，先请用户重新发图，整理好重新核对后再确认/u)
  // 实施单契约面同步：targetRef 的动作清单含 link。
  const orchestration = readFileSync(join(repositoryDir, 'yootun/docs/1215/features/weixin-video-orchestration.md'), 'utf8')
  assert.match(orchestration, /`progress\/resend\/link\/new_draft\(previous\)` 可附当前列表中的 `targetRef`/u)
})

test('提示词逐字取自附录 C 且步骤与默认参数符合实施单', () => {
  const tools = preset?.config?.plugins?.find(entry => entry.id === 'yootun-im-weixin-video-tools')
  const versions = tools?.config?.versions as Array<{
    id?: string
    name?: string
    steps?: Array<{ key?: string; label?: string; hint?: string }>
    promptTemplate?: string
    defaults?: Record<string, unknown>
  }> | undefined
  const version = versions?.find(entry => entry.id === tools?.config?.defaultVersion)
  assert.ok(version !== undefined)
  assert.equal(version.name, '汽车广告 15 秒版')
  assert.equal(
    version.promptTemplate?.replace(/\n$/u, ''),
    appendixFence('## 附录 C：提示词模板原文', 'yootun/docs/1208/features/weixin-video-workflow.md'),
  )
  assert.deepEqual(version.steps?.map(step => step.key), ['scene', 'front', 'side', 'cabin', 'rear'])
  assert.deepEqual(version.defaults, {
    duration: 15,
    resolution: '720p',
    ratio: '9:16',
    generateAudio: true,
    watermark: false,
  })
})

test('模板 1 的角度名称与示例图一致，图号与角度的对应关系不变', () => {
  const tools = preset?.config?.plugins?.find(entry => entry.id === 'yootun-im-weixin-video-tools')
  const versions = tools?.config?.versions as Array<{
    id?: string
    steps?: Array<{ key?: string; label?: string; hint?: string }>
    promptTemplate?: string
  }> | undefined
  const version = versions?.find(entry => entry.id === tools?.config?.defaultVersion)
  assert.ok(version !== undefined)
  // 名称取自设计交付的示例图；key 与顺序没有变，上传顺序也就没有变，提示词里的图号引用不需要改。
  assert.deepEqual(version.steps?.map(step => [step.key, step.label]), [
    ['scene', '图1 场景图'],
    ['front', '图2 前视图'],
    ['side', '图3 侧视图'],
    ['cabin', '图4 内视图'],
    ['rear', '图5 后视图'],
  ])
  // 提示词的参考图约定按同一个顺序定义图1 到图5：每一条说的角度必须与对应步骤是同一个。
  const references = (version.promptTemplate ?? '').split('\n').filter(line => /^图[1-5]＝/u.test(line))
  assert.deepEqual(references.map((_line, index) => index + 1), [1, 2, 3, 4, 5])
  const meanings: Record<string, RegExp> = {
    scene: /拍摄场景/u,
    front: /前方3\/4/u,
    side: /正侧/u,
    cabin: /驾驶舱/u,
    rear: /后方3\/4/u,
  }
  for (const [index, step] of (version.steps ?? []).entries()) {
    const reference = references[index] ?? ''
    assert.equal(reference.startsWith(`图${index + 1}＝`), true, `第 ${index + 1} 条参考图定义必须是图${index + 1}`)
    assert.match(reference, meanings[step.key ?? ''] ?? /$^/u, `图${index + 1} 的定义必须与步骤 ${step.key} 是同一个角度`)
  }
})

test('微信扫码绑定默认带视频预设', () => {
  const setup = insert.find(entry => entry.id === 'yootun-im-weixin-setup') as { config?: { agentPreset?: string } } | undefined
  assert.ok(setup !== undefined, '微信扫码接入插件行必须在 insert 块')
  assert.equal(setup.config?.agentPreset, preset?.config?.id)
})

test('欢迎语区分五图广告和分组贴膜广告，两个包内的示例图是同一个文件', () => {
  const bots = insert.find(entry => entry.id === 'yootun-im-bots') as PluginRow | undefined
  const welcome = (bots?.config?.welcome as Array<{ preset: string; imageUrl?: string; text: string }> | undefined)?.[0]
  assert.ok(welcome !== undefined, '注册表行必须配置视频预设的欢迎语')
  assert.equal(welcome.preset, preset?.config?.id)
  assert.equal(welcome.imageUrl, 'builtin')
  assert.equal(welcome.text, appendixFence('## 附录 C：欢迎语文案', 'yootun/docs/1211/features/weixin-video-experience-refinement.md'), '欢迎语文案必须逐字取自实施单附录 C')
  assert.match(welcome.text, /模板3.*7 张照片/u)
  const tools = preset?.config?.plugins?.find(row => row.id === 'yootun-im-weixin-video-tools')
  const versions = (tools?.config?.versions ?? []) as Array<{ exampleImageUrl?: string }>
  assert.equal(versions.length > 0, true)
  assert.deepEqual(versions.filter(version => version.exampleImageUrl !== undefined), [])
  // 欢迎语与发送指引各自的内置示例图是同一个文件，并且都随各自的包发布。
  const packages = ['dsh-im-weixin-video', 'dsh-im-bots']
  const images = packages.map(name => readFileSync(join(repositoryDir, 'yootun/plugins', name, 'assets/car-angles.png')))
  assert.deepEqual(images[0], images[1])
  for (const name of packages) {
    const manifest = JSON.parse(readFileSync(join(repositoryDir, 'yootun/plugins', name, 'package.json'), 'utf8')) as { files?: string[] }
    assert.equal(manifest.files?.includes('assets/*'), true, `${name} 的发布文件必须包含 assets/*`)
  }
})

test('各模板的提示词都含车牌约束，模板 1 不写死车辆特征', () => {
  const tools = preset?.config?.plugins?.find(entry => entry.id === 'yootun-im-weixin-video-tools')
  const versions = tools?.config?.versions as Array<{
    id?: string
    promptTemplate?: string
    steps?: Array<{ hint?: string }>
  }> | undefined
  assert.ok(versions !== undefined)
  for (const version of versions) {
    const constraint = version.id === 'car-film-15s' ? '不出现任何车牌、牌照号码' : '成片中不呈现可辨认的车牌号码'
    assert.equal(version.promptTemplate?.includes(constraint), true, `${version.id} 缺车牌约束`)
  }
  const first = versions.find(entry => entry.id === tools?.config?.defaultVersion)
  // 颜色、车型与非通用配置一律以参考图为准，提示词与收图提示都不得写死。
  const hardcoded = /橙色|两厢|行李架|防擦包围|翼子板小型标识|红色指针|织物座椅|脚垫|扰流板|镀铬饰条|灰色金属/u
  assert.doesNotMatch(first?.promptTemplate ?? '', hardcoded)
  for (const step of first?.steps ?? []) assert.doesNotMatch(step.hint ?? '', hardcoded)
})

test('persona 宿主编排语义与旧模型编排指令不残留', () => {
  const persona = personaPrefix()
  for (const sentence of [
    '先读懂本次消息和上下文',
    '收到判图信号后，逐张查看信号列出的图片',
    '理解整句话，不按一个词触发生成',
    '单独调用 im_video_generate，action 为 confirm',
    '只有用户了解可能产生费用并明确要求重试原提交时，才可请求 retry_original',
    '将 reply 设为 direct',
    '只用当前 snapshot 中的 ordinal 表示发送序号',
    '程序已发核对单时，不要再要求确认',
    '不自行拼正式汇总、链接、费用或任务状态',
    '不要直接上传、创建远端任务、等待、轮询或发送文件',
  ]) {
    assert.ok(persona.includes(sentence), `persona 缺少：${sentence}`)
  }
  // 旧模型编排的工具与流程指令不得残留：确认、上传、轮询与发送已由宿主持有。
  for (const stale of ['im_summary_send', 'im_media_upload', 'im_generating_notice', 'im_video_task_create', 'im_send_video_from_url', 'im_wait', 'im_guide_image', 'idempotencyKey', 'promptTemplate']) {
    assert.equal(persona.includes(stale), false, `persona 残留旧写法：${stale}`)
  }
})

test('第二个模板的提示词逐字取自 1211 附录 C 且步骤与默认参数符合实施单', () => {
  const tools = preset?.config?.plugins?.find(entry => entry.id === 'yootun-im-weixin-video-tools')
  const versions = tools?.config?.versions as Array<{
    id?: string
    name?: string
    steps?: Array<{ key?: string; label?: string; hint?: string }>
    promptTemplate?: string
    defaults?: Record<string, unknown>
  }> | undefined
  const second = versions?.find(entry => entry.id === 'car-ad-10s')
  assert.ok(second !== undefined)
  assert.equal(second.name, '汽车广告 10 秒版')
  assert.equal(
    second.promptTemplate?.replace(/\n$/u, ''),
    appendixFence('## 附录 C：模板 2 提示词原文'),
  )
  assert.deepEqual(second.steps?.map(step => step.key), ['front', 'side', 'rear', 'cabin', 'scene'])
  assert.deepEqual(second.defaults, {
    duration: 10,
    resolution: '720p',
    ratio: '9:16',
    generateAudio: true,
    watermark: false,
  })
})

test('贴膜模板先收贴膜前照片再收贴膜后照片，按参考图号提交完整正负提示词', () => {
  const tools = preset?.config?.plugins?.find(entry => entry.id === 'yootun-im-weixin-video-tools')
  const config = Config(tools?.config)
  assert.equal(config.role, 'tools')
  const film = config.versions[2]
  assert.ok(film)
  assert.equal(film.id, 'car-film-15s')
  assert.equal(film.promptTemplate, appendixFence('## 附录 A：模板 3 提示词原文', 'yootun/docs/1217/features/weixin-video-film.md'))
  assert.deepEqual(film.defaults, { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false })
  assert.deepEqual(film.collectionGroups?.map(group => group.keys), [
    ['scene', 'beforeFront', 'beforeSide', 'beforeRear'], ['afterFront', 'afterSide', 'afterRear'],
  ])
  assert.deepEqual(film.steps.map(step => step.key), ['scene', 'afterFront', 'afterSide', 'afterRear', 'beforeRear', 'beforeFront', 'beforeSide'])
  assert.match(personaPrefix(), /snapshot\.collecting.*仅在同组内核对车色/u)
})

test('tools 行配置通过插件 Config 解析与交叉校验', () => {
  const tools = preset?.config?.plugins?.find(entry => entry.id === 'yootun-im-weixin-video-tools')
  const parsed = Config(tools?.config)
  assert.equal(parsed.role, 'tools')
  assertConfig(parsed)
  assert.equal(parsed.versions.length, 3)
  assert.equal(parsed.defaultVersion, 'car-ad')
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

test('preset 策略白名单是宿主编排的六个工具加内层 MCP 公共名', () => {
  assert.deepEqual(PRESET_TOOL_ALLOWLIST, [
    'im_workflow_spec',
    'im_workflow_select',
    'im_media_stage_batch',
    'im_media_reset',
    'im_video_reply',
    'im_video_generate',
    'mcp__yootun-agent__yootun_video_task_create',
    'mcp__yootun-agent__yootun_media_task_get',
  ])
})
