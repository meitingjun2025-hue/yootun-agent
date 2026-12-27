/**
 * 创作台部署配置（实施单 §2.9）：插件全部部署可调项的严格解析与默认值集中
 * 点。{@linkcode resolveCreativeConfig} 是唯一入口——入口接线在 `apply` 首行
 * 调用它，之后任何单元都不得再补默认值；解析产物冻结，段结构对齐各单元既有
 * 注入面（{@linkcode CreativeRequestBudget} 透传 runs、
 * {@linkcode CreativeReferenceLimits} 透传 references、批准域条目透传
 * download 装配、页大小与缩略图编码值透传 gallery、轮询四值透传 tracker、
 * 卸载预算透传 task-registry），不另立并行类型。安全不变量：未配置
 * （`undefined`/`{}`）解析为全默认，不使既有插件启动崩溃；显式 `null` 不是
 * 未配置——回落只属于 `undefined`/缺省，显式 `null` 一律按类型非法拒绝
 * （部署写错 fail loud，绝不静默按默认启动）；批准产物域默认为空——部署未批准任何
 * 下载来源时 {@linkcode CreativeDownloadsConfig.downloadsEnabled} 为假，一切
 * 下载都必须失败或不可装配，绝不放行任意来源，也绝不因配置了超时等其他下载
 * 参数而静默放行；`downloads.openaiHost` 缺省即 openai 通道整体关闭（GPT 新建
 * 与产物下载都不放行），配置时必须精确命中批准域列表中的 443 端口条目，非空
 * 但不合法在装配期明确报错；批量受理默认关闭（实施单 §3.9：批量写默认关闭）；禁止推测
 * 生产域。无效配置（形状、类型、越界、未知键、相互关系破坏）在装配期抛出带
 * `yootun-creative-workbench:` 前缀与字段路径的错误（misconfiguration fails
 * loud），绝不静默回落。
 *
 * 默认值依据与待联调确认项（部署实测前不宣称对应能力可用）：
 * - 轮询节奏 2000/30000/5/0.2 与 tracker 既有缺省一致；页大小 24/60 取
 *   gallery 的 {@linkcode DEFAULT_GALLERY_PAGE_SIZE}（实施单 §2.7）；关闭预算
 *   5000ms 与 gallery dispose 缺省一致；卸载预算取 host-kit 的
 *   {@linkcode DEFAULT_DISPOSE_BUDGET_MS}；并行抓取缺省为槽位上限
 *   {@linkcode SLOTS_PER_RUN_MAX}。
 * - 缩略图最长边 512 与 JPEG 质量 80 取入口装配的既有 V1 产品常量
 *   （`THUMB_MAX_EDGE_PX`/`THUMB_JPEG_QUALITY`：列表缩略图最长边与 JPEG 质量，
 *   PNG 原图的缩略图保持无损 PNG；仓内无其他图库组件持有同类常量），默认即
 *   既有接线值、行为不变；校验范围与 codec 工厂
 *   （{@linkcode CreativeImageCodecOptions}）同口径：最长边正整数，质量整数
 *   1–100。
 * - 请求预算：MCP 层 25_000_000 字节是 Tools `mcp_max_request_bytes` 的已核对
 *   仓库值（实施单 §2.9，比 24 MiB 小）；通道 JSON 上限默认与 MCP 层同值——
 *   Tools 通道层当前配置 25_165_824 字节与 MCP/网关层（`client_max_body_size
 *   25m`）不一致，Host 默认取已核对的最小层，待测试环境带 MCP 包装实测
 *   有/无 Content-Length 两种路径后按实际最小容量回填；action 体默认
 *   25_165_824 字节（24 MiB，§1.4 编码总预算量级），仅作同源防滥用门。
 * - 协议开销余量 1024 字节：§8.8 实测同批请求通道 JSON 与完整 MCP 请求差约
 *   220 字节，默认按量级预留，联调按真实网关回填。
 * - 参考图预算（1221 实施单）：原文件上限 31_457_280 字节（30 MiB，与微信视频
 *   插件同口径）由客户端/图库两条路径的安全预处理共同内化——处理目标
 *   compressTargetBytes 默认 3_145_728 字节（3 MiB）、最长边 maxEdgePixels 默认
 *   8192，处理后单张仍受既有 maxBytesPerImage（默认 4 MiB，Host 独立校验）
 *   约束；参考张数上限 10（契约 1.0）不豁免字节防线——满载 10 张按处理目标
 *   3 MiB 计的编码会超出 MCP 请求预算，大批次实际可受理张数由两层字节预算
 *   独立裁决，通道 JSON 与 MCP 请求预算不因参考图放宽上调。
 * - 解码像素 16_777_216（宽×高）与产物下载字节 16_777_216 覆盖 §1.4 像素表
 *   全部档位（最大面积 4_624_220）并留余量；解码组件与下载超时（连接 10s、
 *   读取 60s）、重定向跳数（3）须按 §3.9 在目标打包环境确认后回填。
 * @module
 */
import { DEFAULT_DISPOSE_BUDGET_MS } from '@yootun/dsh-workbench-host-kit'
import type { CreativeRequestBudget } from './catalog.ts'
import type { CreativeImageCodecOptions } from './codec.ts'
import type { CreativeApprovedHost } from './download.ts'
import { DEFAULT_GALLERY_PAGE_SIZE, type GalleryPageSizeConfig } from './gallery.ts'
import { SLOTS_PER_RUN_MAX } from './model.ts'
import type { CreativeReferenceLimits } from './references.ts'

/** 请求预算配置：同源 action 体门与通道/MCP 两层字节预算。 */
export interface CreativeRequestsConfig {
  /**
   * 同源 action 请求体的字节上限（透传 route 装配的 `maxBodyBytes`；正整数）。
   * 只作本机防滥用门：必须不小于 MCP 层预算，保证业务预算能先给出可修复的
   * 逐项拒绝而不是先撞 413。
   */
  readonly maxActionBodyBytes: number
  /** 通道 JSON 与完整 MCP 请求的两层 UTF-8 字节预算（透传 catalog/runs）。 */
  readonly budget: CreativeRequestBudget
}

/** 参考图输入预算（即 references.ts 的 {@linkcode CreativeReferenceLimits}）。 */
export type CreativeReferencesConfig = CreativeReferenceLimits

/** 产物下载配置：批准来源、端口与时长预算、解码与下载体积预算。 */
export interface CreativeDownloadsConfig {
  /**
   * 显式批准的产物域列表（条目形状与语义归 download 装配复核；本层只收窄类
   * 型）。默认为空——部署未批准任何下载来源时一切下载都被拒绝，绝不推测生产
   * 域；列表为空但配置了其他下载参数仍不放行。
   */
  readonly approvedHosts: readonly CreativeApprovedHost[]
  /**
   * 是否存在已批准的下载来源（`approvedHosts.length > 0` 的派生只读值）。
   * 接线据此显式分支：为假时下载器不可装配（download 装配对空列表报错），
   * 不得以任何缺省域静默降级。
   */
  readonly downloadsEnabled: boolean
  /**
   * `openai` 通道产物的唯一批准下载主机（精确 DNS 主机名，规范化后小写）；
   * `null` 表示本部署未开放 openai 通道——GPT 新建在付费动作前拒绝、bootstrap
   * 不暴露 GPT 档案，openai 通道产物下载一律失败。配置时必须同时出现在
   * {@linkcode CreativeDownloadsConfig.approvedHosts} 且端口含 443（解析期
   * 跨项核对，破坏即装配失败）；GPT 产物下载只允许该精确主机、443 与
   * `openai_image_<32hex>` 任务 ID 的原始产物路径（download/files 装配复核）。
   */
  readonly openaiHost: string | null
  /**
   * openai 通道是否开放（`openaiHost !== null` 的派生只读值）：接线据此过滤
   * bootstrap 模型投影与 create 的付费前置拒绝，绝不以任何缺省域静默放行。
   */
  readonly openaiEnabled: boolean
  /** 单跳建立连接（头部到手）的时限毫秒（正整数）。 */
  readonly connectTimeoutMs: number
  /** 单跳主体读取的时限毫秒（正整数）。 */
  readonly readTimeoutMs: number
  /** 允许的重定向次数（非负整数；0 禁止重定向）。 */
  readonly maxRedirectHops: number
  /** 单次产物下载的字节上限（正整数；透传文件管线的 `maxDownloadBytes`）。 */
  readonly maxDownloadBytes: number
  /** 产物解码像素上限（宽×高；透传文件管线的 `maxDecodedPixels`）。 */
  readonly maxDecodedPixels: number
  /** 同时在途的产物抓取数上限（正整数；缺省为单批槽位上限）。 */
  readonly maxParallelFetches: number
}

/** 图库读取面配置：列表页大小、实例关闭预算与缩略图编码值。 */
export interface CreativeGalleryConfig {
  /** 列表页大小（实施单 §2.7：默认 24、最大 60；透传 gallery 装配）。 */
  readonly pageSize: GalleryPageSizeConfig
  /** dispose 等待活跃读取租约释放的预算毫秒（正整数；与 gallery 缺省一致）。 */
  readonly closeTimeoutMs: number
  /**
   * 列表缩略图最长边像素（正整数；透传 codec 工厂 `thumbMaxEdge`，小于约束的
   * 原图不放大）。默认 512，取入口装配的既有 V1 产品常量。
   */
  readonly thumbMaxEdge: number
  /**
   * 列表缩略图 JPEG 质量（整数 1–100；透传 codec 工厂 `thumbJpegQuality`，PNG
   * 原图的缩略图保持无损 PNG）。默认 80，取入口装配的既有 V1 产品常量。
   */
  readonly thumbJpegQuality: number
}

/** 查询轮询节奏与失败预算（字段与 tracker 的注入缝同名，全值必填）。 */
export interface CreativePollingConfig {
  /** 退避基数毫秒（成功轮的常规间隔）。 */
  readonly baseDelayMs: number
  /** 单次退避上限毫秒（必须不小于基数）。 */
  readonly maxDelayMs: number
  /** 连续失败/违例预算：达到即进 `paused` 并停止轮询（成功轮重置）。 */
  readonly maxBackoffAttempts: number
  /** 抖动比例，闭区间 [0,1]；0 关闭抖动。 */
  readonly jitterRatio: number
}

/** 插件解析后的部署配置（全字段必填、全层冻结）。 */
export interface CreativeConfig {
  /**
   * 本机数据根覆盖；空串表示走 partition 的缺省链
   * （`YOOTUN_CREATIVE_WORKBENCH_STATE_DIR` env 覆盖或
   * `~/.dofe/dsh-yootun-creative-workbench`）。显式值原样透传，本层不做路径
   * 加工；生产与测试根由此分开（实施单 §3.6）。
   */
  readonly stateDir: string
  /**
   * 批量受理开关（实施单默认关闭）：仅决定工作台是否接受多张意图的本地受理；
   * 远端未开放批量时创建仍会收到 `MEDIA_BATCH_DISABLED`，本开关绝不绕过。
   */
  readonly batchEnabled: boolean
  readonly requests: CreativeRequestsConfig
  readonly references: CreativeReferencesConfig
  readonly downloads: CreativeDownloadsConfig
  readonly gallery: CreativeGalleryConfig
  readonly polling: CreativePollingConfig
  /** 卸载等待登记任务 settle 的预算毫秒（正整数；透传 task-registry）。 */
  readonly disposeBudgetMs: number
}

/** 模块前缀的装配错误：消息只含静态字段路径与期望，不含调用方值。 */
function fail(what: string): never {
  throw new Error(`yootun-creative-workbench: ${what}`)
}

/** 记录形状收窄：仅普通对象（非数组、非 null）；否则按 `what` 指认拒绝。 */
function requireRecord(raw: unknown, what: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail(`${what} must be an object`)
  return raw as Record<string, unknown>
}

/** 未知键拒绝（配置面封闭；防拼写错误静默失效）。 */
function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) fail(`${what}.${key} is not a recognized config field`)
  }
}

/** 段收窄：缺席（未配置）回空对象（整段走默认），在场则必须是普通对象。 */
function sectionOf(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  return raw[key] === undefined ? {} : requireRecord(raw[key], key)
}

/** 严格布尔。 */
function narrowBoolean(raw: unknown, what: string): boolean {
  if (typeof raw !== 'boolean') fail(`${what} must be a boolean`)
  return raw
}

/**
 * 字符串原样收窄（不做 trim 加工）：仅 `stateDir` 使用——空串是合法值（走
 * partition 缺省链），显式相对/绝对路径原样透传，路径加工不发生在本层。
 */
function narrowString(raw: unknown, what: string): string {
  if (typeof raw !== 'string') fail(`${what} must be a string`)
  return raw
}

/** 非空字符串（空白字符串按无效拒绝）。 */
function narrowNonEmptyString(raw: unknown, what: string): string {
  const value = narrowString(raw, what)
  if (value.trim() === '') fail(`${what} must not be blank`)
  return value
}

/** 严格整数（有限；不接受数字字符串、布尔、小数）；`min`/`max` 为闭区间。 */
function narrowInteger(raw: unknown, what: string, min: number, max: number = Number.MAX_SAFE_INTEGER): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || !Number.isFinite(raw)) fail(`${what} must be an integer`)
  if (raw < min || raw > max) fail(`${what} ${String(raw)} is outside the allowed range [${String(min)}, ${String(max)}]`)
  return raw
}

/** 有限数（闭区间；供比例类非整数值）。 */
function narrowFiniteNumber(raw: unknown, what: string, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) fail(`${what} must be a finite number`)
  if (raw < min || raw > max) fail(`${what} ${String(raw)} is outside the allowed range [${String(min)}, ${String(max)}]`)
  return raw
}

/**
 * 唯一回落形式：仅未配置（`undefined`）回落默认；显式 `null` 原样交还，由
 * 收窄函数按类型拒绝。禁止以 `??` 回落——`??` 会把显式 `null` 静默当默认。
 */
function valueOrDefault(raw: unknown, fallback: unknown): unknown {
  return raw === undefined ? fallback : raw
}

/** 顶层输入的允许键。 */
const TOP_LEVEL_KEYS = ['stateDir', 'batchEnabled', 'requests', 'references', 'downloads', 'gallery', 'polling', 'disposeBudgetMs'] as const

/** deep-freeze 解析产物（输入对象不受影响：只冻结本层新建的对象）。 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value)) deepFreeze(entry)
    Object.freeze(value)
  }
  return value
}

/** 解析 `requests` 段（含 action 体门与通道/MCP 预算的相互关系校验）。 */
function resolveRequests(raw: Record<string, unknown>): CreativeRequestsConfig {
  const record = sectionOf(raw, 'requests')
  rejectUnknownKeys(record, ['maxActionBodyBytes', 'budget'], 'requests')
  const budgetRecord = record['budget'] === undefined ? {} : requireRecord(record['budget'], 'requests.budget')
  rejectUnknownKeys(budgetRecord, ['maxChannelJsonBytes', 'maxMcpRequestBytes', 'mcpOverheadBytes'], 'requests.budget')
  const maxActionBodyBytes = narrowInteger(valueOrDefault(record['maxActionBodyBytes'], 25_165_824), 'requests.maxActionBodyBytes', 1)
  const maxChannelJsonBytes = narrowInteger(valueOrDefault(budgetRecord['maxChannelJsonBytes'], 25_000_000), 'requests.budget.maxChannelJsonBytes', 1)
  const maxMcpRequestBytes = narrowInteger(valueOrDefault(budgetRecord['maxMcpRequestBytes'], 25_000_000), 'requests.budget.maxMcpRequestBytes', 1)
  const mcpOverheadBytes = narrowInteger(valueOrDefault(budgetRecord['mcpOverheadBytes'], 1024), 'requests.budget.mcpOverheadBytes', 0)
  if (maxChannelJsonBytes > maxMcpRequestBytes) {
    fail('requests.budget.maxChannelJsonBytes must not exceed requests.budget.maxMcpRequestBytes: the channel body is a strict subset of the MCP request')
  }
  if (maxActionBodyBytes < maxMcpRequestBytes) {
    fail('requests.maxActionBodyBytes must not be below requests.budget.maxMcpRequestBytes: a request the MCP budget accepts must first pass the same-origin body gate')
  }
  return deepFreeze({
    maxActionBodyBytes,
    budget: { maxChannelJsonBytes, maxMcpRequestBytes, mcpOverheadBytes },
  })
}

/** 解析 `references` 段（参考图输入预算；透传 references 解析器）。 */
function resolveReferences(raw: Record<string, unknown>): CreativeReferencesConfig {
  const record = sectionOf(raw, 'references')
  rejectUnknownKeys(record, ['maxBytesPerImage', 'maxSourceBytesPerImage', 'compressTargetBytes', 'maxEdgePixels', 'maxDecodedPixels'], 'references')
  const maxBytesPerImage = narrowInteger(valueOrDefault(record['maxBytesPerImage'], 4_194_304), 'references.maxBytesPerImage', 1)
  const maxSourceBytesPerImage = narrowInteger(valueOrDefault(record['maxSourceBytesPerImage'], 31_457_280), 'references.maxSourceBytesPerImage', 1)
  const compressTargetBytes = narrowInteger(valueOrDefault(record['compressTargetBytes'], 3_145_728), 'references.compressTargetBytes', 1)
  const maxEdgePixels = narrowInteger(valueOrDefault(record['maxEdgePixels'], 8_192), 'references.maxEdgePixels', 1)
  if (compressTargetBytes > maxBytesPerImage) {
    fail('references.compressTargetBytes must not exceed references.maxBytesPerImage: the compression target is the per-image admission the Host re-verifies')
  }
  if (maxSourceBytesPerImage < maxBytesPerImage) {
    fail('references.maxSourceBytesPerImage must not be below references.maxBytesPerImage: a processed image must pass the same admission as an already-compliant upload')
  }
  return deepFreeze({
    maxBytesPerImage,
    maxSourceBytesPerImage,
    compressTargetBytes,
    maxEdgePixels,
    maxDecodedPixels: narrowInteger(valueOrDefault(record['maxDecodedPixels'], 16_777_216), 'references.maxDecodedPixels', 1),
  })
}

/** 解析一条批准域条目：只收窄类型与基本形状，主机规范化与端口语义归 download 装配。 */
function resolveApprovedHost(raw: unknown, index: number): CreativeApprovedHost {
  const record = requireRecord(raw, `downloads.approvedHosts[${String(index)}]`)
  rejectUnknownKeys(record, ['host', 'ports'], `downloads.approvedHosts[${String(index)}]`)
  const host = narrowNonEmptyString(record['host'], `downloads.approvedHosts[${String(index)}].host`)
  if (!Array.isArray(record['ports'])) fail(`downloads.approvedHosts[${String(index)}].ports must be an array of port numbers`)
  const ports = (record['ports'] as readonly unknown[]).map((port, portIndex) =>
    narrowInteger(port, `downloads.approvedHosts[${String(index)}].ports[${String(portIndex)}]`, 1, 65_535),
  )
  if (ports.length === 0) fail(`downloads.approvedHosts[${String(index)}].ports must list at least one port`)
  return deepFreeze({ host, ports })
}

/**
 * 主机名规范化（与 download 装配的批准匹配同一口径）：去两端空白、小写、去
 * 根尾点。
 */
function normalizeDnsHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/u, '')
}

/** 一个 DNS 主机名的标签形状（1–63 字符，字母数字与连字符，连字符不居边）。 */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u

/**
 * `host` 是否是精确的合法 DNS 主机名：至少两段标签（FQDN）、每段 1–63 字符、
 * 总长 ≤ 253；拒绝 IP 字面量与通配（末段全数字的 IPv4 形状与任意 `*` 都不是
 * 本项的合法值——GPT 产物域只能是可 TLS 校验的具体 DNS 名称）。
 */
function isValidDnsHost(host: string): boolean {
  if (host === '' || host.length > 253 || host.includes('*')) return false
  const labels = host.split('.')
  if (labels.length < 2) return false
  return labels.every((label) => DNS_LABEL.test(label) && !/^\d+$/u.test(label))
}

/** 解析 `downloads.openaiHost`：未配置为 `null`（openai 通道关闭）；非空但不
 * 合法或未获批准一律装配期报错（misconfiguration fails loud）。 */
function resolveOpenaiHost(record: Record<string, unknown>, approvedHosts: readonly CreativeApprovedHost[]): string | null {
  const raw = record['openaiHost']
  if (raw === undefined) return null
  if (typeof raw !== 'string') fail('downloads.openaiHost must be a string or omitted')
  const host = normalizeDnsHost(raw)
  if (!isValidDnsHost(host)) fail('downloads.openaiHost must be an exact valid DNS hostname (no IP literal, no wildcard)')
  const approved = approvedHosts.some((entry) => normalizeDnsHost(entry.host) === host && entry.ports.includes(443))
  if (!approved) fail('downloads.openaiHost must also be an approved downloads host with port 443 in downloads.approvedHosts')
  return host
}

/** 解析 `downloads` 段：批准域默认为空（拒绝一切下载），派生只读开关随之。 */
function resolveDownloads(raw: Record<string, unknown>): CreativeDownloadsConfig {
  const record = sectionOf(raw, 'downloads')
  rejectUnknownKeys(record, ['approvedHosts', 'openaiHost', 'connectTimeoutMs', 'readTimeoutMs', 'maxRedirectHops', 'maxDownloadBytes', 'maxDecodedPixels', 'maxParallelFetches'], 'downloads')
  const approvedHostsRaw = valueOrDefault(record['approvedHosts'], [])
  if (!Array.isArray(approvedHostsRaw)) fail('downloads.approvedHosts must be an array of approved host entries')
  const approvedHosts = (approvedHostsRaw as readonly unknown[]).map(resolveApprovedHost)
  const openaiHost = resolveOpenaiHost(record, approvedHosts)
  return deepFreeze({
    approvedHosts,
    downloadsEnabled: approvedHosts.length > 0,
    openaiHost,
    openaiEnabled: openaiHost !== null,
    connectTimeoutMs: narrowInteger(valueOrDefault(record['connectTimeoutMs'], 10_000), 'downloads.connectTimeoutMs', 1),
    readTimeoutMs: narrowInteger(valueOrDefault(record['readTimeoutMs'], 60_000), 'downloads.readTimeoutMs', 1),
    maxRedirectHops: narrowInteger(valueOrDefault(record['maxRedirectHops'], 3), 'downloads.maxRedirectHops', 0),
    maxDownloadBytes: narrowInteger(valueOrDefault(record['maxDownloadBytes'], 16_777_216), 'downloads.maxDownloadBytes', 1),
    maxDecodedPixels: narrowInteger(valueOrDefault(record['maxDecodedPixels'], 16_777_216), 'downloads.maxDecodedPixels', 1),
    maxParallelFetches: narrowInteger(valueOrDefault(record['maxParallelFetches'], SLOTS_PER_RUN_MAX), 'downloads.maxParallelFetches', 1),
  })
}

/** 解析 `gallery` 段（页大小关系校验与 gallery 装配同口径；缩略图两值与 codec 工厂同口径）。 */
function resolveGallery(raw: Record<string, unknown>): CreativeGalleryConfig {
  const record = sectionOf(raw, 'gallery')
  rejectUnknownKeys(record, ['pageSize', 'closeTimeoutMs', 'thumbMaxEdge', 'thumbJpegQuality'], 'gallery')
  const pageSizeRecord = record['pageSize'] === undefined ? {} : requireRecord(record['pageSize'], 'gallery.pageSize')
  rejectUnknownKeys(pageSizeRecord, ['defaultPageSize', 'maxPageSize'], 'gallery.pageSize')
  const defaultPageSize = narrowInteger(valueOrDefault(pageSizeRecord['defaultPageSize'], DEFAULT_GALLERY_PAGE_SIZE.defaultPageSize), 'gallery.pageSize.defaultPageSize', 1)
  const maxPageSize = narrowInteger(valueOrDefault(pageSizeRecord['maxPageSize'], DEFAULT_GALLERY_PAGE_SIZE.maxPageSize), 'gallery.pageSize.maxPageSize', 1)
  if (maxPageSize < defaultPageSize) {
    fail('gallery.pageSize.maxPageSize must not be below gallery.pageSize.defaultPageSize')
  }
  return deepFreeze({
    pageSize: { defaultPageSize, maxPageSize },
    closeTimeoutMs: narrowInteger(valueOrDefault(record['closeTimeoutMs'], 5_000), 'gallery.closeTimeoutMs', 1),
    thumbMaxEdge: narrowInteger(valueOrDefault(record['thumbMaxEdge'], 512), 'gallery.thumbMaxEdge', 1),
    thumbJpegQuality: narrowInteger(valueOrDefault(record['thumbJpegQuality'], 80), 'gallery.thumbJpegQuality', 1, 100),
  })
}

/** 解析 `polling` 段（查询失败预算与退避节奏；关系校验在装配期完成）。 */
function resolvePolling(raw: Record<string, unknown>): CreativePollingConfig {
  const record = sectionOf(raw, 'polling')
  rejectUnknownKeys(record, ['baseDelayMs', 'maxDelayMs', 'maxBackoffAttempts', 'jitterRatio'], 'polling')
  const baseDelayMs = narrowInteger(valueOrDefault(record['baseDelayMs'], 2_000), 'polling.baseDelayMs', 1)
  const maxDelayMs = narrowInteger(valueOrDefault(record['maxDelayMs'], 30_000), 'polling.maxDelayMs', 1)
  if (maxDelayMs < baseDelayMs) fail('polling.maxDelayMs must not be below polling.baseDelayMs')
  return deepFreeze({
    baseDelayMs,
    maxDelayMs,
    maxBackoffAttempts: narrowInteger(valueOrDefault(record['maxBackoffAttempts'], 5), 'polling.maxBackoffAttempts', 1),
    jitterRatio: narrowFiniteNumber(valueOrDefault(record['jitterRatio'], 0.2), 'polling.jitterRatio', 0, 1),
  })
}

/**
 * 解析创作台部署配置（唯一默认值入口；装配期 fail loud）。
 * @param raw - loader 透传的原始配置对象；`undefined` 与空对象等价于全默认
 *   （未配置不使既有插件启动崩溃），其他非对象形状一律拒绝。
 * @returns the frozen resolved config.
 * @throws 当形状、类型、取值、未知键或相互关系非法时（错误消息带
 *   `yootun-creative-workbench:` 前缀与字段路径）。
 */
export function resolveCreativeConfig(raw?: unknown): CreativeConfig {
  if (raw === undefined) return resolveCreativeConfig({})
  const record = requireRecord(raw, 'config')
  rejectUnknownKeys(record, TOP_LEVEL_KEYS, 'config')
  return deepFreeze({
    stateDir: record['stateDir'] === undefined ? '' : narrowString(record['stateDir'], 'stateDir'),
    batchEnabled: record['batchEnabled'] === undefined ? false : narrowBoolean(record['batchEnabled'], 'batchEnabled'),
    requests: resolveRequests(record),
    references: resolveReferences(record),
    downloads: resolveDownloads(record),
    gallery: resolveGallery(record),
    polling: resolvePolling(record),
    disposeBudgetMs: narrowInteger(valueOrDefault(record['disposeBudgetMs'], DEFAULT_DISPOSE_BUDGET_MS), 'disposeBudgetMs', 1),
  })
}
