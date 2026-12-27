/**
 * 模型目录与图片规格解析测试（node --test）：只读目录的封闭性与保留通道、
 * resolveImageSpec 的唯一默认值与真实有效参数封闭校验（含透明背景与参考张数、
 * 透明与 JPEG 的组合约束）、拟用像素表的自动化校验（面积、比例范围、与声明
 * 比例相等）、提示词与张数收窄、合规 Tools 请求组装、意图摘要的确定性，以及
 * 注入预算下的 UTF-8 字节计量（临界值与超 1 字节拒绝，绝不拆单）。
 * 运行：`node --test tests/creative-catalog.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CREATIVE_IMAGE_MODELS,
  DEFAULT_MODEL_ID,
  RATIOS,
  RATIO_PIXELS,
  OPENAI_RATIO_PIXELS,
  RESOLUTIONS,
  CreativeInputError,
  assertCreateRequestWithinBudget,
  buildImageRequest,
  findModelEntry,
  intentDigestOf,
  normalizePrompt,
  parseImageCount,
  resolveImageSpec,
  transparentReferenceRequiresAlpha,
  PROMPT_MAX_CODEPOINTS,
  type CreativeImageRequestJson,
  type ImageSpecInput,
  type ResolvedImageSpec,
} from '../src/host/catalog.ts'
import type { RunSettings } from '../src/host/model.ts'

/** 合法 spec 输入（Seedream 5.5 默认模型、自动比例、1K）。 */
function specInput(overrides: Partial<ImageSpecInput> = {}): ImageSpecInput {
  return {
    model: DEFAULT_MODEL_ID,
    ratio: null,
    resolution: '1K',
    format: undefined,
    background: undefined,
    optimize: undefined,
    ...overrides,
  }
}

/** 默认模型的合法解析结果。 */
function defaultSpec(overrides: Partial<ImageSpecInput> = {}, referenceCount = 0): ResolvedImageSpec {
  return resolveImageSpec(specInput(overrides), referenceCount)
}

test('目录封闭：ark 两档案与 GPT 档案可用，白名单外模型不可用', () => {
  assert.equal(CREATIVE_IMAGE_MODELS.length, 3)
  assert.deepEqual(
    CREATIVE_IMAGE_MODELS.map((entry) => entry.modelId),
    ['doubao-seedream-5-5-261028', 'doubao-seedream-5-0-pro-260628', 'gpt-image-2.5-sunburst'],
  )
  assert.equal(DEFAULT_MODEL_ID, 'doubao-seedream-5-5-261028')
  // GPT 档案边界（Tools openai 分支的模型级约束）。
  const gpt = findModelEntry('gpt-image-2.5-sunburst')
  assert.ok(gpt !== undefined)
  assert.equal(gpt.channel, 'openai')
  assert.equal(gpt.displayName, 'GPT Image 2.5 Sunburst')
  assert.equal(gpt.maxReferences, 10)
  assert.equal(gpt.maxCount, 1)
  assert.deepEqual([...gpt.outputFormats], ['png', 'jpeg'])
  assert.equal(gpt.defaultOutputFormat, 'png')
  assert.equal(findModelEntry('gpt-image-2'), undefined)
  assert.equal(findModelEntry('unknown-model'), undefined)
  // 目录条目不携带任何凭证或通道配置字段。
  for (const entry of CREATIVE_IMAGE_MODELS) {
    const keys = Object.keys(entry)
    for (const forbidden of ['apiKey', 'apiKeyEnv', 'baseUrl', 'endpoint', 'credential']) {
      assert.ok(!keys.includes(forbidden), `目录条目不得携带 ${forbidden}`)
    }
  }
})

test('默认值唯一：省略 format/background/optimize 时按模型档案取默认', () => {
  const spec55 = defaultSpec()
  assert.deepEqual(
    spec55.settings,
    {
      channel: 'ark',
      model: 'doubao-seedream-5-5-261028',
      ratio: null,
      resolution: '1K',
      outputFormat: 'png',
      background: 'auto',
      optimizeMode: 'standard',
    } satisfies RunSettings,
  )
  assert.equal(spec55.size, '1K')
  assert.equal(spec55.pixelWidth, null)
  assert.equal(spec55.pixelHeight, null)

  const spec50 = defaultSpec({ model: 'doubao-seedream-5-0-pro-260628' })
  assert.equal(spec50.settings.outputFormat, 'jpeg')
  assert.equal(spec50.settings.background, 'opaque')
  assert.equal(spec50.settings.optimizeMode, 'standard')
})

test('封闭校验：枚举外值与未知模型一律拒绝', () => {
  for (const broken of [
    { model: 'openai/gpt-image' },
    { model: 'openai' },
    { model: 42 },
    { ratio: '3/2' },
    { ratio: '16:10' },
    { ratio: 1.5 },
    { resolution: '4K' },
    { resolution: '1k' },
    { format: 'webp' },
    { format: 'PNG' },
    { background: 'solid' },
    { optimize: 'turbo' },
  ] as const) {
    assert.throws(() => resolveImageSpec(specInput(broken), 0), CreativeInputError)
  }
})

test('封闭校验：跨档案组合约束逐项拒绝', () => {
  // 5.0 Pro 不允许 auto 背景。
  assert.throws(
    () => resolveImageSpec(specInput({ model: 'doubao-seedream-5-0-pro-260628', background: 'auto' }), 0),
    CreativeInputError,
  )
  // 5.5 仅 standard。
  assert.throws(() => defaultSpec({ optimize: 'fast' }), CreativeInputError)
  // 透明与 JPEG 不组合（两档案）。
  assert.throws(() => defaultSpec({ background: 'transparent', format: 'jpeg' }), CreativeInputError)
  assert.throws(
    () =>
      resolveImageSpec(
        specInput({ model: 'doubao-seedream-5-0-pro-260628', background: 'transparent', format: 'jpeg' }),
        1,
      ),
    CreativeInputError,
  )
  // 5.0 Pro 透明背景须恰好 1 张参考图。
  for (const count of [0, 2, 3]) {
    assert.throws(
      () => resolveImageSpec(specInput({ model: 'doubao-seedream-5-0-pro-260628', background: 'transparent' }), count),
      CreativeInputError,
    )
  }
  const transparent = resolveImageSpec(
    specInput({ model: 'doubao-seedream-5-0-pro-260628', background: 'transparent', format: 'png' }),
    1,
  )
  assert.equal(transparent.settings.background, 'transparent')
  // 5.5 透明背景无参考张数约束。
  for (const count of [0, 1, 5]) {
    const spec = defaultSpec({ background: 'transparent' }, count)
    assert.equal(spec.transparentBackgroundReferenceImages, null)
  }
  assert.equal(transparentReferenceRequiresAlpha(transparent), true)
  assert.equal(transparentReferenceRequiresAlpha(defaultSpec({ background: 'transparent' })), false)
  assert.equal(transparentReferenceRequiresAlpha(defaultSpec()), false)
})

test('比例表：全部档位面积、比例范围与声明比例相等且 size 派生正确', () => {
  const PIXEL_MIN = 921_600
  const PIXEL_MAX = 4_624_220
  const RATIO_MIN = 1 / 16
  const RATIO_MAX = 16
  assert.deepEqual([...RATIOS], ['1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16'])
  assert.deepEqual([...RESOLUTIONS], ['1K', '1.5K', '2K'])
  for (const ratio of RATIOS) {
    const [w, h] = ratio.split(':').map(Number) as [number, number]
    for (const resolution of RESOLUTIONS) {
      const pixels = RATIO_PIXELS[ratio][resolution]
      assert.ok(pixels.width * pixels.height >= PIXEL_MIN, `${ratio}@${resolution} 面积低于档案下限`)
      assert.ok(pixels.width * pixels.height <= PIXEL_MAX, `${ratio}@${resolution} 面积超出共同档案上限`)
      const actual = pixels.width / pixels.height
      assert.ok(actual >= RATIO_MIN && actual <= RATIO_MAX, `${ratio}@${resolution} 比例超出档案范围`)
      assert.ok(
        Math.abs(actual - w / h) < 1e-9,
        `${ratio}@${resolution} 像素宽高比 ${actual} 与声明比例 ${w / h} 不等`,
      )
      const spec = defaultSpec({ ratio, resolution })
      assert.equal(spec.size, `${pixels.width}x${pixels.height}`)
      assert.equal(spec.size, spec.size.toLowerCase())
      assert.ok(!spec.size.includes(':'), '固定比例只传小写 x 连接的像素串，不传 ratio')
      assert.equal(spec.pixelWidth, pixels.width)
      assert.equal(spec.pixelHeight, pixels.height)
    }
  }
})

test('GPT 像素表：16 步长、面积与比例边界、声明比例一致', () => {
  const PIXEL_MIN = 655_360
  const PIXEL_MAX = 8_388_608
  for (const ratio of RATIOS) {
    const [w, h] = ratio.split(':').map(Number) as [number, number]
    for (const resolution of RESOLUTIONS) {
      const entry = OPENAI_RATIO_PIXELS[ratio][resolution]
      assert.equal(entry.width % 16, 0, `${ratio}@${resolution} 宽必须是 16 的倍数`)
      assert.equal(entry.height % 16, 0, `${ratio}@${resolution} 高必须是 16 的倍数`)
      assert.ok(entry.width * entry.height >= PIXEL_MIN, `${ratio}@${resolution} 面积低于 GPT 档案下限`)
      assert.ok(entry.width * entry.height <= PIXEL_MAX, `${ratio}@${resolution} 面积超出 GPT 档案上限`)
      assert.ok(Math.max(entry.width, entry.height) <= 3 * Math.min(entry.width, entry.height), `${ratio}@${resolution} 最长边超出 3× 最短边`)
      assert.ok(
        Math.abs(entry.width / entry.height - w / h) < 1e-9,
        `${ratio}@${resolution} 像素宽高比与声明比例不等`,
      )
    }
  }
  // 用户已真机验证的 9:16 明确尺寸。
  assert.deepEqual(OPENAI_RATIO_PIXELS['9:16']['1.5K'], { width: 1152, height: 2048 })
})

test('GPT 规格：自动比例与固定尺寸解析、模型级上限投影', () => {
  const gpt = 'gpt-image-2.5-sunburst'
  const auto = resolveImageSpec({ model: gpt, ratio: null, resolution: '1K' }, 0)
  assert.equal(auto.settings.channel, 'openai')
  assert.equal(auto.pixelWidth, null)
  assert.equal(auto.maxReferences, 10)
  assert.equal(auto.maxCount, 1)
  const fixed = resolveImageSpec({ model: gpt, ratio: '9:16', resolution: '1.5K' }, 1)
  assert.equal(fixed.size, '1152x2048')
  assert.equal(fixed.pixelWidth, 1152)
  assert.equal(fixed.pixelHeight, 2048)
  // GPT 输出格式仅 png/jpeg（本地不暴露 webp）。
  assert.throws(() => resolveImageSpec({ model: gpt, ratio: null, resolution: '1K', format: 'webp' }, 0), CreativeInputError)
  // 优化模式只有单一封闭值。
  assert.throws(() => resolveImageSpec({ model: gpt, ratio: null, resolution: '1K', optimize: 'fast' }, 0), CreativeInputError)
})

test('请求组装（openai 分支）：channel=openai、image 恒数组、自动比例省略 size、无 Ark 专有键', () => {
  const gpt = 'gpt-image-2.5-sunburst'
  // 文生图：省略 image 与 size。
  const zero = buildImageRequest(resolveImageSpec({ model: gpt, ratio: null, resolution: '1K' }, 0), '湖', null)
  assert.deepEqual(Object.keys(zero), ['channel', 'model', 'prompt', 'output_format', 'background'])
  assert.equal(zero.channel, 'openai')
  assert.equal(zero.model, gpt)
  // 单张参考：数组形态（Tools `image: list[str]`），不退化为单字符串。
  const one = buildImageRequest(resolveImageSpec({ model: gpt, ratio: '9:16', resolution: '1.5K' }, 1), '湖', 'data:image/png;base64,QQ==')
  assert.deepEqual(one.image, ['data:image/png;base64,QQ=='])
  assert.equal(one.size, '1152x2048')
  // 双参考：有序数组保留顺序。
  const two = buildImageRequest(resolveImageSpec({ model: gpt, ratio: '1:1', resolution: '1K' }, 2), '湖', [
    'data:image/png;base64,QQ==',
    'data:image/jpeg;base64,Ag==',
  ])
  assert.deepEqual(two.image, ['data:image/png;base64,QQ==', 'data:image/jpeg;base64,Ag=='])
  assert.ok(!('size' in two) || typeof two.size === 'string')
  // Ark 专有键绝不进入 openai 分支。
  const record: Record<string, unknown> = { ...two }
  assert.ok(!('watermark' in record))
  assert.ok(!('optimize_prompt_options' in record))
  assert.deepEqual(
    Object.keys(record),
    ['channel', 'model', 'prompt', 'image', 'size', 'output_format', 'background'],
  )
})

test('意图摘要：通道分支参与摘要，ark 与 openai 同文案不冲突', () => {
  const ark = defaultSpec().settings
  const openai = resolveImageSpec({ model: 'gpt-image-2.5-sunburst', ratio: null, resolution: '1K' }, 0).settings
  const base = { prompt: '高山湖泊', referenceDigests: ['a'.repeat(64)], count: 1 }
  assert.notEqual(intentDigestOf({ ...base, settings: ark }), intentDigestOf({ ...base, settings: openai }))
})

test('张数收窄：严格整数 1–4，拒绝 null/布尔/字符串/小数/越界', () => {
  for (const value of [1, 2, 3, 4]) assert.equal(parseImageCount(value), value)
  for (const value of [0, 5, -1, 1.5, '2', true, false, null, undefined, {}, []]) {
    assert.throws(() => parseImageCount(value), CreativeInputError, `count=${String(value)} 应拒绝`)
  }
})

test('提示词收窄：trim 后按码点计数 1–4000，不截断不改内部换行', () => {
  assert.equal(normalizePrompt('  高山湖泊  \n'), '高山湖泊')
  assert.equal(normalizePrompt('a\nb'), 'a\nb')
  assert.equal(normalizePrompt('👍'.repeat(4000)), '👍'.repeat(4000))
  assert.equal(normalizePrompt('湖'.repeat(4000)), '湖'.repeat(4000))
  assert.equal(PROMPT_MAX_CODEPOINTS, 4000)
  for (const broken of ['', '   \n\t', '湖'.repeat(4001), '👍'.repeat(4001), null, 42, {}]) {
    assert.throws(() => normalizePrompt(broken), CreativeInputError)
  }
})

test('请求组装：snake_case 键、watermark 显式 false、image 按张数选形态', () => {
  const spec = defaultSpec({ ratio: '3:2', resolution: '1.5K' })
  // 0 张：省略 image 键。
  const zero: Record<string, unknown> = { ...buildImageRequest(spec, '高山湖泊', null) }
  assert.equal(zero.channel, 'ark')
  assert.equal(zero.model, 'doubao-seedream-5-5-261028')
  assert.equal(zero.prompt, '高山湖泊')
  assert.equal(zero.size, '1872x1248')
  assert.equal(zero.output_format, 'png')
  assert.equal(zero.background, 'auto')
  assert.equal(zero.watermark, false)
  assert.deepEqual(zero.optimize_prompt_options, { mode: 'standard' })
  assert.ok(!('image' in zero), '0 张参考必须省略 image 键')
  // 键序与 Tools 侧 Pydantic 字段声明序一致（幂等摘要稳定的前提）。
  assert.deepEqual(
    Object.keys(zero),
    ['channel', 'model', 'prompt', 'size', 'output_format', 'background', 'watermark', 'optimize_prompt_options'],
  )
  // 1 张：单字符串；2 张：有序数组。
  const one: Record<string, unknown> = { ...buildImageRequest(defaultSpec(), 'p', 'data:image/png;base64,QQ==') }
  assert.equal(one.image, 'data:image/png;base64,QQ==')
  const two: Record<string, unknown> = { ...buildImageRequest(defaultSpec(), 'p', [
    'data:image/png;base64,QQ==',
    'data:image/jpeg;base64,Ag==',
  ]) }
  assert.deepEqual(two.image, ['data:image/png;base64,QQ==', 'data:image/jpeg;base64,Ag=='])
  assert.deepEqual(Object.keys(two), ['channel', 'model', 'prompt', 'image', 'size', 'output_format', 'background', 'watermark', 'optimize_prompt_options'])
})

test('意图摘要：同输入确定一致，任一要素变化即变化，输出为 sha256 hex', () => {
  const settings = defaultSpec().settings
  const base = { prompt: '高山湖泊', settings, referenceDigests: ['a'.repeat(64)], count: 1 }
  const digest = intentDigestOf(base)
  assert.ok(/^[0-9a-f]{64}$/u.test(digest))
  assert.equal(intentDigestOf(base), digest)
  assert.notEqual(intentDigestOf({ ...base, prompt: '另一句' }), digest)
  assert.notEqual(intentDigestOf({ ...base, count: 2 }), digest)
  assert.notEqual(intentDigestOf({ ...base, referenceDigests: [] }), digest)
  assert.notEqual(
    intentDigestOf({ ...base, referenceDigests: ['b'.repeat(64), 'a'.repeat(64)] }),
    intentDigestOf({ ...base, referenceDigests: ['a'.repeat(64), 'b'.repeat(64)] }),
    '参考摘要必须按用户顺序参与摘要',
  )
})

/** 计量一个请求的通道 JSON UTF-8 字节数（去 channel 键，与通道 body 同构）。 */
function channelJsonBytes(requestJson: CreativeImageRequestJson): number {
  const { channel: _channel, ...body } = requestJson
  return Buffer.byteLength(JSON.stringify(body), 'utf8')
}

test('预算计量：UTF-8 实际字节判定，临界值通过、超 1 字节拒绝、不拆单', () => {
  // 中文提示词按 UTF-8 每字 3 字节计量，证明不是按码点数。
  const requestJson = buildImageRequest(defaultSpec(), '湖'.repeat(100), null)
  const channelBytes = channelJsonBytes(requestJson)
  const key = 'demo-creative-intent-001'
  const overhead = 512
  // 先以宽松预算实测两层字节，再把预算收紧到实测值做临界断言。
  const loose = { maxChannelJsonBytes: channelBytes + overhead, maxMcpRequestBytes: channelBytes + 2 * overhead, mcpOverheadBytes: overhead }
  const measured = assertCreateRequestWithinBudget({ requestJson, count: 1, idempotencyKey: key, toolName: 'workbench_image_task_create', budget: loose })
  assert.equal(measured.channelJsonBytes, channelBytes)
  assert.ok(measured.mcpRequestBytes > channelBytes, 'MCP 计量必须覆盖完整 arguments 包络')
  // 通道 JSON 临界值通过、超 1 字节即拒绝。
  assertCreateRequestWithinBudget({
    requestJson,
    count: 1,
    idempotencyKey: key,
    toolName: 'workbench_image_task_create',
    budget: { ...loose, maxChannelJsonBytes: channelBytes },
  })
  assert.throws(
    () =>
      assertCreateRequestWithinBudget({
        requestJson,
        count: 1,
        idempotencyKey: key,
        toolName: 'workbench_image_task_create',
        budget: { ...loose, maxChannelJsonBytes: channelBytes - 1 },
      }),
    (error: unknown) => error instanceof CreativeInputError && error.code === 'CREATIVE_INPUT_TOO_LARGE',
  )
  // MCP 请求层同理。
  assertCreateRequestWithinBudget({
    requestJson,
    count: 1,
    idempotencyKey: key,
    toolName: 'workbench_image_task_create',
    budget: { ...loose, maxMcpRequestBytes: measured.mcpRequestBytes },
  })
  assert.throws(
    () =>
      assertCreateRequestWithinBudget({
        requestJson,
        count: 1,
        idempotencyKey: key,
        toolName: 'workbench_image_task_create',
        budget: { ...loose, maxMcpRequestBytes: measured.mcpRequestBytes - 1 },
      }),
    (error: unknown) => error instanceof CreativeInputError && error.code === 'CREATIVE_INPUT_TOO_LARGE',
  )
  // count>1 的外层 count 计入 MCP 计量：同一预算下 4 张比 1 张更大。
  const withCount = assertCreateRequestWithinBudget({ requestJson, count: 4, idempotencyKey: key, toolName: 'workbench_image_task_create', budget: loose })
  assert.ok(withCount.mcpRequestBytes > measured.mcpRequestBytes)
  // 唯一出路是拒绝或通过，不存在部分接受形态（返回值只有计量结果）。
})

test('错误卫生：校验失败的诊断不含模型值或原始输入', () => {
  const secret = 'doubao-secret-model-name-x'
  try {
    resolveImageSpec(specInput({ model: secret }), 0)
    assert.fail('应拒绝')
  } catch (error) {
    assert.ok(error instanceof CreativeInputError)
    assert.ok(!error.message.includes(secret), 'message 不得回显调用方原值')
    assert.ok(!JSON.stringify(error.details).includes(secret), 'details 不得回显调用方原值')
  }
})

test('解析结果冻结：spec 为不可变对象', () => {
  const spec = defaultSpec()
  assert.equal(Object.isFrozen(spec), true)
  assert.equal(Object.isFrozen(spec.settings), true)
})
