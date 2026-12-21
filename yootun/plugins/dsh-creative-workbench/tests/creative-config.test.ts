/**
 * 部署配置解析测试（node --test）：未配置（`undefined` 与 `{}`）解析为全默认且
 * 不抛错（未配置不使既有插件启动崩溃）、默认值与既有单元缺省逐项一致（页大
 * 小对照 gallery、卸载预算对照 host-kit、并行抓取对照槽位上限、缩略图两值对
 * 照 index.ts 既有 V1 产品常量（512/80），防默认漂移）、解析产物全层冻结、
 * 显式配置回读且未提供字段回落默认（含缩略图编码值的合法边界 1 与 100）、
 * `stateDir` 空串缺省与显式值原样、批量默认关闭且只有显式 `true` 开启、批准
 * 产物域默认为空（拒绝一切下载）且条目原样保留给下载器装配、`downloads.openaiHost`
 * 缺省为 `null`（openai 通道关闭）、配置时必须精确合法 DNS 主机且命中批准域的
 * 443 端口条目（大小写与尾点规范化后精确匹配）、非法形状（IP 字面量、通配、
 * 单标签、超长、空白、非字符串）与未获批准（不在批准域或无 443 端口）逐项装配
 * 期拒绝、配置了下载超时
 * 但无批准域仍不放行（不静默降级）、预算相互关系（通道 JSON ≤ MCP、action
 * 体 ≥ MCP、退避上限 ≥ 基数、页上限 ≥ 页默认）破坏即装配期拒绝、显式 `null`
 * 一律按类型非法拒绝且绝不回落默认（回落只属于 `undefined`/缺省；段级缺席
 * 回空对象的既有行为一并回归）、取值越界（非整数、小数、NaN、
 * Infinity、越界、布尔冒充数字、字符串冒充数字）与形状非法（非对象、未知顶
 * 层键、未知嵌套键、空端口表、端口越界、空白主机名、非数组批准域）逐项装配
 * 期拒绝且错误消息带模块前缀与字段路径。
 * 运行：`node --test tests/creative-config.test.ts`
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_DISPOSE_BUDGET_MS } from '@yootun/dsh-workbench-host-kit'
import { resolveCreativeConfig } from '../src/host/config.ts'
import { DEFAULT_GALLERY_PAGE_SIZE } from '../src/host/gallery.ts'
import { SLOTS_PER_RUN_MAX } from '../src/host/model.ts'

/** 与既有单元缺省一致的默认配置（逐项对照，防默认漂移）。 */
test('未配置解析为全默认且复用既有单元常量', () => {
  for (const raw of [undefined, {}]) {
    const config = resolveCreativeConfig(raw)
    assert.equal(config.stateDir, '')
    assert.equal(config.batchEnabled, false)
    assert.deepEqual(config.requests, {
      maxActionBodyBytes: 25_165_824,
      budget: { maxChannelJsonBytes: 25_000_000, maxMcpRequestBytes: 25_000_000, mcpOverheadBytes: 1024 },
    })
    assert.deepEqual(config.references, {
      maxBytesPerImage: 4_194_304,
      maxSourceBytesPerImage: 31_457_280,
      compressTargetBytes: 3_145_728,
      maxEdgePixels: 8_192,
      maxDecodedPixels: 16_777_216,
    })
    assert.deepEqual(config.downloads, {
      approvedHosts: [],
      downloadsEnabled: false,
      openaiHost: null,
      openaiEnabled: false,
      connectTimeoutMs: 10_000,
      readTimeoutMs: 60_000,
      maxRedirectHops: 3,
      maxDownloadBytes: 16_777_216,
      maxDecodedPixels: 16_777_216,
      maxParallelFetches: SLOTS_PER_RUN_MAX,
    })
    // 缩略图两值对照 index.ts 既有 V1 产品常量 THUMB_MAX_EDGE_PX=512 /
    // THUMB_JPEG_QUALITY=80（列表缩略图最长边与 JPEG 质量；PNG 原图保持无损
    // PNG），默认行为与既有接线不变。
    assert.deepEqual(config.gallery, { pageSize: { ...DEFAULT_GALLERY_PAGE_SIZE }, closeTimeoutMs: 5_000, thumbMaxEdge: 512, thumbJpegQuality: 80 })
    assert.deepEqual(config.polling, { baseDelayMs: 2_000, maxDelayMs: 30_000, maxBackoffAttempts: 5, jitterRatio: 0.2 })
    assert.equal(config.disposeBudgetMs, DEFAULT_DISPOSE_BUDGET_MS)
  }
})

/** 每一层（含嵌套段与批准域条目）都是冻结对象。 */
test('解析产物全层冻结', () => {
  const config = resolveCreativeConfig({
    downloads: { approvedHosts: [{ host: 'cdn.example.invalid', ports: [443] }] },
  })
  assert.equal(Object.isFrozen(config), true)
  for (const section of [config.requests, config.requests.budget, config.references, config.downloads, config.gallery, config.gallery.pageSize, config.polling]) {
    assert.equal(Object.isFrozen(section), true)
  }
  assert.equal(Object.isFrozen(config.downloads.approvedHosts), true)
  for (const entry of config.downloads.approvedHosts) assert.equal(Object.isFrozen(entry), true)
})

/** 显式值回读；同段未提供字段回落默认（不做全有全无的段级开关）。 */
test('显式配置回读且未提供字段回落默认', () => {
  const config = resolveCreativeConfig({
    stateDir: '/tmp/creative-root',
    batchEnabled: true,
    requests: { maxActionBodyBytes: 30_165_824, budget: { maxMcpRequestBytes: 30_000_000 } },
    polling: { maxBackoffAttempts: 8 },
    gallery: { closeTimeoutMs: 1_000, thumbMaxEdge: 256, thumbJpegQuality: 90 },
    disposeBudgetMs: 40_000,
  })
  assert.equal(config.stateDir, '/tmp/creative-root')
  assert.equal(config.batchEnabled, true)
  assert.equal(config.requests.maxActionBodyBytes, 30_165_824)
  assert.equal(config.requests.budget.maxMcpRequestBytes, 30_000_000)
  assert.equal(config.requests.budget.maxChannelJsonBytes, 25_000_000)
  assert.equal(config.requests.budget.mcpOverheadBytes, 1024)
  assert.equal(config.polling.maxBackoffAttempts, 8)
  assert.equal(config.polling.baseDelayMs, 2_000)
  assert.equal(config.polling.maxDelayMs, 30_000)
  assert.equal(config.gallery.closeTimeoutMs, 1_000)
  assert.equal(config.gallery.thumbMaxEdge, 256)
  assert.equal(config.gallery.thumbJpegQuality, 90)
  assert.deepEqual(config.gallery.pageSize, { ...DEFAULT_GALLERY_PAGE_SIZE })
  assert.equal(config.disposeBudgetMs, 40_000)
})

/** 缩略图编码值的合法边界：codec 工厂范围（正整数；质量整数 1–100）内的极值可回读。 */
test('缩略图编码值合法边界回读', () => {
  const config = resolveCreativeConfig({ gallery: { thumbMaxEdge: 1, thumbJpegQuality: 100 } })
  assert.equal(config.gallery.thumbMaxEdge, 1)
  assert.equal(config.gallery.thumbJpegQuality, 100)
  assert.equal(resolveCreativeConfig({ gallery: { thumbJpegQuality: 1 } }).gallery.thumbJpegQuality, 1)
})

/**
 * 显式 `null` 一律按类型非法拒绝，绝不回落默认：回落只属于 `undefined`/缺省
 * （部署配置写错为 `null` 时 fail loud，而不是静默按默认值启动）。逐个覆盖
 * 全部回落点；段级 `null`（缺席回空对象语义）与嵌套段同口径拒绝一并回归。
 */
test('显式 null 一律拒绝且绝不回落默认', () => {
  const cases: readonly { readonly raw: Record<string, unknown>; readonly path: string }[] = [
    // 实测中曾被 `??` 静默当默认的四个回落点。
    { raw: { downloads: { maxParallelFetches: null } }, path: 'maxParallelFetches' },
    { raw: { gallery: { closeTimeoutMs: null } }, path: 'closeTimeoutMs' },
    { raw: { polling: { baseDelayMs: null } }, path: 'baseDelayMs' },
    { raw: { downloads: { approvedHosts: null } }, path: 'approvedHosts' },
    // 其余全部回落点。
    { raw: { stateDir: null }, path: 'stateDir' },
    { raw: { batchEnabled: null }, path: 'batchEnabled' },
    { raw: { disposeBudgetMs: null }, path: 'disposeBudgetMs' },
    { raw: { requests: { maxActionBodyBytes: null } }, path: 'maxActionBodyBytes' },
    { raw: { requests: { budget: { maxChannelJsonBytes: null } } }, path: 'maxChannelJsonBytes' },
    { raw: { requests: { budget: { maxMcpRequestBytes: null } } }, path: 'maxMcpRequestBytes' },
    { raw: { requests: { budget: { mcpOverheadBytes: null } } }, path: 'mcpOverheadBytes' },
    { raw: { references: { maxBytesPerImage: null } }, path: 'maxBytesPerImage' },
    { raw: { references: { maxDecodedPixels: null } }, path: 'maxDecodedPixels' },
    { raw: { downloads: { connectTimeoutMs: null } }, path: 'connectTimeoutMs' },
    { raw: { downloads: { readTimeoutMs: null } }, path: 'readTimeoutMs' },
    { raw: { downloads: { maxRedirectHops: null } }, path: 'maxRedirectHops' },
    { raw: { downloads: { maxDownloadBytes: null } }, path: 'maxDownloadBytes' },
    { raw: { downloads: { maxDecodedPixels: null } }, path: 'maxDecodedPixels' },
    { raw: { gallery: { pageSize: { defaultPageSize: null } } }, path: 'defaultPageSize' },
    { raw: { gallery: { pageSize: { maxPageSize: null } } }, path: 'maxPageSize' },
    { raw: { gallery: { thumbMaxEdge: null } }, path: 'thumbMaxEdge' },
    { raw: { gallery: { thumbJpegQuality: null } }, path: 'thumbJpegQuality' },
    { raw: { polling: { maxDelayMs: null } }, path: 'maxDelayMs' },
    { raw: { polling: { maxBackoffAttempts: null } }, path: 'maxBackoffAttempts' },
    { raw: { polling: { jitterRatio: null } }, path: 'jitterRatio' },
    // 段级 `null` 与嵌套段：缺席回空对象只属于 `undefined`，`null` 必须拒绝。
    { raw: { requests: null }, path: 'requests' },
    { raw: { references: null }, path: 'references' },
    { raw: { downloads: null }, path: 'downloads' },
    { raw: { gallery: null }, path: 'gallery' },
    { raw: { polling: null }, path: 'polling' },
    { raw: { requests: { budget: null } }, path: 'budget' },
    { raw: { gallery: { pageSize: null } }, path: 'pageSize' },
  ]
  const PREFIX = 'yootun-creative-workbench:'
  for (const { raw, path } of cases) {
    assert.throws(
      () => resolveCreativeConfig(raw),
      (error: unknown) => error instanceof Error && error.message.startsWith(PREFIX) && error.message.includes(path),
      `expected rejection mentioning ${path}`,
    )
  }
})

/** stateDir 只原样透传（路径解析归 partition 的 env/缺省链），空串表示缺省。 */
test('stateDir 显式值原样保留', () => {
  assert.equal(resolveCreativeConfig({ stateDir: 'relative/or/absolute' }).stateDir, 'relative/or/absolute')
  assert.equal(resolveCreativeConfig({ stateDir: '' }).stateDir, '')
})

/** 批量默认关闭；只有显式布尔 `true` 开启（布尔字面量以外一律拒绝）。 */
test('批量受理默认关闭', () => {
  assert.equal(resolveCreativeConfig().batchEnabled, false)
  assert.equal(resolveCreativeConfig({ batchEnabled: true }).batchEnabled, true)
  assert.throws(() => resolveCreativeConfig({ batchEnabled: 'true' }), /batchEnabled/)
  assert.throws(() => resolveCreativeConfig({ batchEnabled: 1 }), /batchEnabled/)
})

/**
 * 默认拒绝一切下载：批准域为空时 `downloadsEnabled` 为假；配置了下载超时也不
 * 放行（不静默降级）；显式批准条目原样保留给下载器装配复核。
 */
test('批准产物域缺省拒绝一切且显式条目原样保留', () => {
  const rejected = resolveCreativeConfig({ downloads: { connectTimeoutMs: 5_000 } })
  assert.equal(rejected.downloads.approvedHosts.length, 0)
  assert.equal(rejected.downloads.downloadsEnabled, false)
  assert.equal(rejected.downloads.connectTimeoutMs, 5_000)

  const entry = { host: 'CDN.Example.Invalid.', ports: [443, 8443] }
  const approved = resolveCreativeConfig({ downloads: { approvedHosts: [entry] } })
  assert.equal(approved.downloads.downloadsEnabled, true)
  assert.deepEqual(approved.downloads.approvedHosts, [{ host: 'CDN.Example.Invalid.', ports: [443, 8443] }])
  // 原样语义：不规范化主机名（规范化归下载器装配），不合并重复条目。
})

/** 预算与节奏的相互关系破坏在装配期拒绝。 */
test('相互关系破坏装配期拒绝', () => {
  assert.throws(
    () => resolveCreativeConfig({ requests: { budget: { maxChannelJsonBytes: 25_000_001 } } }),
    /maxChannelJsonBytes/,
  )
  assert.throws(
    () => resolveCreativeConfig({ requests: { maxActionBodyBytes: 24_999_999 } }),
    /maxActionBodyBytes/,
  )
  assert.throws(
    () => resolveCreativeConfig({ polling: { maxDelayMs: 1_999 } }),
    /maxDelayMs/,
  )
  assert.throws(
    () => resolveCreativeConfig({ gallery: { pageSize: { maxPageSize: 23 } } }),
    /maxPageSize/,
  )
  // 参考图预算的相互关系（1221 实施单）：压缩目标不超过提交字节上限，原文件
  // 上限不低于提交字节上限（处理后图必须能过与已合规上传同一道门）。
  assert.throws(
    () => resolveCreativeConfig({ references: { compressTargetBytes: 5_000_000 } }),
    /compressTargetBytes/,
  )
  assert.throws(
    () => resolveCreativeConfig({ references: { maxSourceBytesPerImage: 1_000_000 } }),
    /maxSourceBytesPerImage/,
  )
})

/** 取值越界与形状非法的逐项拒绝矩阵：错误消息带模块前缀与字段路径。 */
test('取值越界与形状非法装配期拒绝', () => {
  const PREFIX = 'yootun-creative-workbench:'
  /** [描述, 输入, 期望命中的字段路径] */
  const cases: readonly { readonly raw: unknown; readonly path: string | undefined }[] = [
    // 顶层形状。
    { raw: null, path: 'config' },
    { raw: 'creative', path: 'config' },
    { raw: 42, path: 'config' },
    { raw: [], path: 'config' },
    { raw: { unknownKey: 1 }, path: 'unknownKey' },
    { raw: { stateDir: 1 }, path: 'stateDir' },
    { raw: { requests: 'big' }, path: 'requests' },
    { raw: { requests: { unknown: 1 } }, path: 'requests.unknown' },
    { raw: { requests: { maxActionBodyBytes: 0 } }, path: 'maxActionBodyBytes' },
    { raw: { requests: { budget: { maxMcpRequestBytes: -1 } } }, path: 'maxMcpRequestBytes' },
    { raw: { requests: { budget: { maxChannelJsonBytes: 1.5 } } }, path: 'maxChannelJsonBytes' },
    { raw: { requests: { budget: { mcpOverheadBytes: Number.NaN } } }, path: 'mcpOverheadBytes' },
    { raw: { requests: { budget: { mcpOverheadBytes: Number.POSITIVE_INFINITY } } }, path: 'mcpOverheadBytes' },
    { raw: { requests: { budget: { mcpOverheadBytes: '1024' } } }, path: 'mcpOverheadBytes' },
    { raw: { references: { maxBytesPerImage: true } }, path: 'maxBytesPerImage' },
    { raw: { references: { maxSourceBytesPerImage: '30MiB' } }, path: 'maxSourceBytesPerImage' },
    { raw: { references: { compressTargetBytes: 0 } }, path: 'compressTargetBytes' },
    { raw: { references: { maxEdgePixels: 1.5 } }, path: 'maxEdgePixels' },
    { raw: { references: { maxDecodedPixels: 0 } }, path: 'maxDecodedPixels' },
    { raw: { downloads: { approvedHosts: 'cdn.example.invalid' } }, path: 'approvedHosts' },
    { raw: { downloads: { approvedHosts: [] } }, path: undefined },
    { raw: { downloads: { approvedHosts: [{ host: 'cdn.example.invalid' }] } }, path: 'ports' },
    { raw: { downloads: { approvedHosts: [{ ports: [443] }] } }, path: 'host' },
    { raw: { downloads: { approvedHosts: [{ host: '   ', ports: [443] }] } }, path: 'host' },
    { raw: { downloads: { approvedHosts: [{ host: 'cdn.example.invalid', ports: [] }] } }, path: 'ports' },
    { raw: { downloads: { approvedHosts: [{ host: 'cdn.example.invalid', ports: [0] }] } }, path: 'ports' },
    { raw: { downloads: { approvedHosts: [{ host: 'cdn.example.invalid', ports: [65536] }] } }, path: 'ports' },
    { raw: { downloads: { approvedHosts: [{ host: 'cdn.example.invalid', ports: [443.5] }] } }, path: 'ports' },
    { raw: { downloads: { approvedHosts: [{ host: 'cdn.example.invalid', ports: ['443'] }] } }, path: 'ports' },
    { raw: { downloads: { approvedHosts: [{ host: 'cdn.example.invalid', ports: [443], extra: 1 }] } }, path: 'extra' },
    { raw: { downloads: { connectTimeoutMs: 0 } }, path: 'connectTimeoutMs' },
    { raw: { downloads: { readTimeoutMs: -1 } }, path: 'readTimeoutMs' },
    { raw: { downloads: { maxRedirectHops: -1 } }, path: 'maxRedirectHops' },
    { raw: { downloads: { maxDownloadBytes: 0 } }, path: 'maxDownloadBytes' },
    { raw: { downloads: { maxDecodedPixels: 1.5 } }, path: 'maxDecodedPixels' },
    { raw: { downloads: { maxParallelFetches: 0 } }, path: 'maxParallelFetches' },
    { raw: { gallery: 'fast' }, path: 'gallery' },
    { raw: { gallery: { unknown: true } }, path: 'gallery.unknown' },
    { raw: { gallery: { closeTimeoutMs: 0 } }, path: 'closeTimeoutMs' },
    { raw: { gallery: { thumbMaxEdge: 0 } }, path: 'thumbMaxEdge' },
    { raw: { gallery: { thumbMaxEdge: 1.5 } }, path: 'thumbMaxEdge' },
    { raw: { gallery: { thumbMaxEdge: true } }, path: 'thumbMaxEdge' },
    { raw: { gallery: { thumbJpegQuality: 0 } }, path: 'thumbJpegQuality' },
    { raw: { gallery: { thumbJpegQuality: 101 } }, path: 'thumbJpegQuality' },
    { raw: { gallery: { thumbJpegQuality: 80.5 } }, path: 'thumbJpegQuality' },
    { raw: { gallery: { thumbJpegQuality: '80' } }, path: 'thumbJpegQuality' },
    { raw: { gallery: { pageSize: { defaultPageSize: 0 } } }, path: 'defaultPageSize' },
    { raw: { polling: { baseDelayMs: 0 } }, path: 'baseDelayMs' },
    { raw: { polling: { maxBackoffAttempts: 0 } }, path: 'maxBackoffAttempts' },
    { raw: { polling: { jitterRatio: -0.1 } }, path: 'jitterRatio' },
    { raw: { polling: { jitterRatio: 1.1 } }, path: 'jitterRatio' },
    { raw: { polling: { jitterRatio: Number.NaN } }, path: 'jitterRatio' },
    { raw: { polling: { jitterRatio: 0.5, unknown: 1 } }, path: 'unknown' },
    { raw: { disposeBudgetMs: 0 }, path: 'disposeBudgetMs' },
  ]
  for (const { raw, path } of cases) {
    if (path === undefined) {
      // 空批准域是合法配置（拒绝一切下载），不是无效配置。
      assert.equal(resolveCreativeConfig(raw).downloads.downloadsEnabled, false)
      continue
    }
    assert.throws(
      () => resolveCreativeConfig(raw),
      (error: unknown) => error instanceof Error && error.message.startsWith(PREFIX) && error.message.includes(path),
      `expected rejection mentioning ${path}`,
    )
  }
})

// ---------------------------------------------------------------------------
// downloads.openaiHost（openai 通道产物域，1218 实施单增量）。
// ---------------------------------------------------------------------------

const OPENAI_PREFIX = 'yootun-creative-workbench:'

/** `openaiHost` 缺省关闭 openai 通道；配置后规范化并派生只读开关。 */
test('openaiHost 缺省关闭 openai 通道且配置后规范化为精确主机', () => {
  const omitted = resolveCreativeConfig({ downloads: { approvedHosts: [{ host: 'products.example.invalid', ports: [443] }] } })
  assert.equal(omitted.downloads.openaiHost, null)
  assert.equal(omitted.downloads.openaiEnabled, false)

  const configured = resolveCreativeConfig({
    downloads: {
      approvedHosts: [{ host: 'products.example.invalid', ports: [443] }],
      openaiHost: 'PRODUCTS.Example.Invalid.',
    },
  })
  assert.equal(configured.downloads.openaiHost, 'products.example.invalid')
  assert.equal(configured.downloads.openaiEnabled, true)
})

/** openaiHost 非法形状逐项装配期拒绝（misconfiguration fails loud）。 */
test('openaiHost 非法形状装配期拒绝', () => {
  const cases: readonly { readonly raw: unknown; readonly path: string }[] = [
    { raw: { openaiHost: null }, path: 'must be a string' },
    { raw: { openaiHost: 443 }, path: 'must be a string' },
    { raw: { openaiHost: '' }, path: 'must be an exact valid DNS hostname' },
    { raw: { openaiHost: '   ' }, path: 'must be an exact valid DNS hostname' },
    { raw: { openaiHost: '1.2.3.4' }, path: 'must be an exact valid DNS hostname' },
    { raw: { openaiHost: '*.example.invalid' }, path: 'must be an exact valid DNS hostname' },
    { raw: { openaiHost: 'localhost' }, path: 'must be an exact valid DNS hostname' },
    { raw: { openaiHost: '-bad.example.invalid' }, path: 'must be an exact valid DNS hostname' },
    { raw: { openaiHost: 'bad-.example.invalid' }, path: 'must be an exact valid DNS hostname' },
    { raw: { openaiHost: `${'a'.repeat(64)}.example.invalid` }, path: 'must be an exact valid DNS hostname' },
    { raw: { openaiHost: `${'a'.repeat(64)}.example.invalid`.repeat(5) }, path: 'must be an exact valid DNS hostname' },
    { raw: { openaiHost: 'products.example.invalid' }, path: 'must also be an approved downloads host with port 443' },
    { raw: { openaiHost: 'other.example.invalid' }, path: 'must also be an approved downloads host with port 443' },
  ]
  for (const { raw, path } of cases) {
    const downloads = raw as Record<string, unknown>
    // 前两类（不在批准域 / 443）需要先有批准域条目才能验证跨项核对本身。
    downloads['approvedHosts'] = [{ host: 'products.example.invalid', ports: [8443] }]
    assert.throws(
      () => resolveCreativeConfig({ downloads }),
      (error: unknown) => error instanceof Error && error.message.startsWith(OPENAI_PREFIX) && error.message.includes(path),
      `expected rejection mentioning ${path}`,
    )
  }
})

/** 命中批准域但缺 443 端口同样拒绝；补上 443 后放行（规范化精确匹配）。 */
test('openaiHost 必须命中批准域的 443 端口条目', () => {
  assert.throws(
    () => resolveCreativeConfig({
      downloads: { approvedHosts: [{ host: 'products.example.invalid', ports: [8443] }], openaiHost: 'products.example.invalid' },
    }),
    /port 443/,
  )
  const approved = resolveCreativeConfig({
    downloads: {
      approvedHosts: [{ host: 'products.example.invalid.', ports: [8443, 443] }],
      openaiHost: 'products.example.invalid',
    },
  })
  assert.equal(approved.downloads.openaiEnabled, true)
})
