/**
 * 产物下载器（实施单 §3.6「抓取」）：{@linkcode CreativeFileDownloader} 的真
 * 实 HTTPS 下载实现。只消费上层已验证的本人产物 URL 与管线派生的 staging 目
 * 标路径；目标必须命中工厂注入的批准主机+端口列表（批准列表为空在装配时失
 * 败，绝不推测任何生产域），逐跳重新校验协议、主机、端口、嵌入凭证与解析地
 * 址。解析与连接保持一致：每跳先解析全部地址并要求全部为公网（拒绝私网、环
 * 回、链路本地、文档与保留段，含 IPv4 映射/兼容、NAT64、6to4 嵌入形式），再
 * 直连已复核的那个地址——传输接缝收到的就是该地址，不经任何代理，请求头只含
 * Host 与 Accept，不携带用户或环境凭证。连接与读取分别受注入预算限时（注入
 * 调度器，缺省 setTimeout），字节按真实流量对请求预算争用（Content-Length
 * 仅用于提前拒绝，不作为事实），空主体拒绝；staging 以 `wx` 独占 0600 新建，
 * 失败、超限、断流与中断只清理自己成功创建的半成品。错误一律投影为
 * {@linkcode CreativeFileError}：文案是稳定诊断短句，绝不携带 URL、查询参
 * 数、主机名或路径。默认传输用 `node:https` 直连（agent 关闭、证书按主机名
 * 校验、无代理），仅在目标打包环境确认前以注入替身参与确定性测试，真实网关
 * 连通性留给联调验证。全部状态在工厂闭包内（模块顶层无可变状态）。
 * @module
 */
import { open, unlink } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { RemoteTaskId } from './ids.ts'
import { CreativeFileError } from './files.ts'
import type { CreativeFileDownloadRequest, CreativeFileDownloadResult, CreativeFileDownloader } from './files.ts'

// ---------------------------------------------------------------------------
// 注入面：批准条目、传输一跳的契约与调度/解析/传输缺省实现。
// ---------------------------------------------------------------------------

/** 一条显式批准的产物域：主机名（ASCII/punycode，精确匹配）与允许端口集合。 */
export interface CreativeApprovedHost {
  /** 主机名小写精确匹配；带尾点会一并规范化。 */
  readonly host: string
  /** 允许的端口（URL 省略端口时按 443 复核）。 */
  readonly ports: readonly number[]
}

/**
 * 传输接缝的一跳：全部目标字段都已由本模块复核，实现必须直连 `address`（不
 * 得再次解析或经代理），TLS 证书按 `servername` 校验，绝不添加凭证头。
 */
export interface CreativeHttpHop {
  /** 已复核的连接地址（公网）；与实际连接必须一致。 */
  readonly address: string
  readonly port: number
  /** TLS SNI 与证书校验主机名；URL 主机为 IP 字面量时也按该字面量校验。 */
  readonly servername: string | undefined
  /** Host 头取值与批准匹配的主机名。 */
  readonly host: string
  /** 请求定位（pathname+search，含签名查询串；绝不进错误与日志）。 */
  readonly path: string
  /** 取消信号：外层取消与本模块的连接/读取预算超时都会触发中止。 */
  readonly signal: AbortSignal
}

/** 传输接缝的一跳响应：头部事实加受控的主体读取。 */
export interface CreativeHopResponse {
  readonly status: number
  /** 3xx 的 Location 原文（相对或绝对）；其余跳为 null。 */
  readonly location: string | null
  /** Content-Length 声明值；缺失或不可解析为 null。仅用于提前拒绝。 */
  readonly declaredBytes: number | null
  /**
   * 将主体逐块交给 sink；sink 抛错或信号中止时必须销毁底层连接并把该错误传
   * 播给调用方。逐块等待天然背压，内存有界。
   */
  readBody(sink: (chunk: Buffer) => Promise<void>): Promise<void>
  /** 不读主体时释放底层连接（重定向跳与非 2xx 提前拒绝）。 */
  dispose(): void
}

/** 传输接缝：向已复核的 `(address, port, host, path)` 发起一跳 GET。 */
export type CreativeHttpTransport = (hop: CreativeHttpHop) => Promise<CreativeHopResponse>

/** 地址解析接缝：返回主机名的全部解析地址（测试注入；缺省系统解析器）。 */
export type CreativeAddressLookup = (host: string) => Promise<readonly string[]>

/** 定时调度接缝：返回取消函数（注入即时触发以做确定性测试）。 */
export type CreativeTimeoutSchedule = (ms: number, fn: () => void) => () => void

/** 下载器组装选项：部署参数全部显式注入（misconfiguration fails loud）。 */
export interface CreativeDownloaderOptions {
  /** 批准产物域列表；为空在装配时抛 `CREATIVE_FILE_INVALID`。 */
  readonly approvedHosts: readonly CreativeApprovedHost[]
  /** 单跳建立连接（头部到手）的时限（毫秒，正整数）。 */
  readonly connectTimeoutMs: number
  /** 单跳主体读取的时限（毫秒，正整数）。 */
  readonly readTimeoutMs: number
  /** 允许的重定向次数（非负整数；0 禁止重定向）。 */
  readonly maxRedirectHops: number
  /** 传输接缝；缺省 `node:https` 直连（生产面，联调验证）。 */
  readonly transport?: CreativeHttpTransport
  /** 地址解析接缝；缺省 `node:dns` 查询全部记录。 */
  readonly lookup?: CreativeAddressLookup
  /** 定时调度接缝；缺省 setTimeout。 */
  readonly schedule?: CreativeTimeoutSchedule
}

/** HTTPS 缺省端口（协议常量，非部署可调项）。 */
const DEFAULT_HTTPS_PORT = 443

/** 视为重定向的状态码（保持方法与语义的子集）。 */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

// ---------------------------------------------------------------------------
// 稳定错误构造：文案只描述状态，绝不携带 URL、查询参数、主机名或路径。
// ---------------------------------------------------------------------------

/** 目标未通过批准/校验类的下载失败。 */
function rejectedTarget(message: string): CreativeFileError {
  return new CreativeFileError('CREATIVE_SAVE_DOWNLOAD_FAILED', message)
}

/** 连接/解析/传输层的下载失败；errno 记入 details.ioCode。 */
function transportFailure(error: unknown, message: string): CreativeFileError {
  if (error instanceof CreativeFileError) return error
  const ioCode = (error as NodeJS.ErrnoException).code
  return ioCode === undefined
    ? new CreativeFileError('CREATIVE_SAVE_DOWNLOAD_FAILED', message)
    : new CreativeFileError('CREATIVE_SAVE_DOWNLOAD_FAILED', message, { ioCode })
}

/** staging 文件创建/写入失败：按文件系统错误投影并携带 errno。 */
function stagingFailure(error: unknown, message: string): CreativeFileError {
  const ioCode = (error as NodeJS.ErrnoException).code
  return ioCode === undefined
    ? new CreativeFileError('CREATIVE_SAVE_IO', message)
    : new CreativeFileError('CREATIVE_SAVE_IO', message, { ioCode })
}

/** 外层取消信号已中止。 */
function abortedFailure(): CreativeFileError {
  return rejectedTarget('the download was aborted before completion')
}

/** 连接预算超时。 */
function connectDeadlineFailure(): CreativeFileError {
  return rejectedTarget('the download exceeded the configured connection time budget')
}

/** 读取预算超时。 */
function readDeadlineFailure(): CreativeFileError {
  return rejectedTarget('the download exceeded the configured read time budget')
}

/** 兜底投影：未分类失败按下载失败折叠，errno 归文件系统错误。 */
function projectDownloadError(error: unknown): CreativeFileError {
  if (error instanceof CreativeFileError) return error
  const ioCode = (error as NodeJS.ErrnoException).code
  return ioCode === undefined
    ? new CreativeFileError('CREATIVE_SAVE_DOWNLOAD_FAILED', 'the download failed')
    : new CreativeFileError('CREATIVE_SAVE_IO', 'the download failed', { ioCode })
}

// ---------------------------------------------------------------------------
// openai 通道产物的目标校验（独立于批准列表的逐项约束；files 管线在下载前调用）。
// ---------------------------------------------------------------------------

/** openai 通道远端任务的完整 ID 形状：`openai_image_` + 32 位小写 hex。 */
const OPENAI_TASK_ID = /^openai_image_[0-9a-f]{32}$/u

/** TOS 私有对象签名（SigV4 风格）查询参数的形状表；全部必填、只取最后一个值。 */
const OPENAI_SIGNATURE_PARAMS = {
  algorithm: 'X-Amz-Algorithm',
  credential: 'X-Amz-Credential',
  date: 'X-Amz-Date',
  expires: 'X-Amz-Expires',
  signedHeaders: 'X-Amz-SignedHeaders',
  signature: 'X-Amz-Signature',
} as const

/** `X-Amz-Date` 的 SigV4 紧凑形状（`YYYYMMDD'T'HHMMSS'Z'`）。 */
const AMZ_DATE = /^\d{8}T\d{6}Z$/u
/** `X-Amz-Signature` 的小写 hex 签名形状。 */
const AMZ_SIGNATURE = /^[0-9a-f]{64}$/u

/**
 * 校验一个 openai 通道产物的临时下载地址（files 管线在调用下载器前执行；
 * 下载器的批准列表复核与此正交、仍然生效）。全部约束逐项判定，任一不符即
 * 稳定下载失败——openai 产物是限时签名的 TOS 私有对象：只允许部署配置的
 * `downloads.openaiHost` 精确 HTTPS 主机与 443 端口、路径以
 * `/media-generation/openai/<完整 openai_image_32hex 任务 ID>/original` 结尾
 * （任务 ID 必须等于本 run 受理登记的远端 ID——跨任务、跨桶前缀的路径一律
 * 拒绝），并携带形状完整的 TOS 签名查询参数（`X-Amz-Signature` 等；本模块只
 * 校验形状，不持有也不校验签名密钥）。诊断是静态短句，绝不携带 URL、主机名
 * 或查询参数。
 * @param input - the candidate url, the run's accepted remote id and the configured host.
 * @throws `CreativeFileError`（`CREATIVE_SAVE_DOWNLOAD_FAILED`）当任一约束不符。
 */
export function assertOpenAiProductUrl(input: { readonly url: string; readonly remoteId: RemoteTaskId | null; readonly host: string }): void {
  let url: URL
  try {
    url = new URL(input.url)
  } catch (_unparsable: unknown) {
    throw rejectedTarget('the openai product url is not a valid absolute url')
  }
  if (url.protocol !== 'https:') throw rejectedTarget('the openai product url is not an https endpoint')
  if (url.username !== '' || url.password !== '') throw rejectedTarget('the openai product url carries embedded credentials')
  if (normalizeHost(url.hostname) !== normalizeHost(input.host)) {
    throw rejectedTarget('the openai product host is not the configured openai host')
  }
  const port = url.port === '' ? DEFAULT_HTTPS_PORT : Number(url.port)
  if (port !== DEFAULT_HTTPS_PORT) throw rejectedTarget('the openai product port is not 443')
  if (input.remoteId === null || !OPENAI_TASK_ID.test(input.remoteId)) {
    throw rejectedTarget('the run has no complete openai task id to bind the product path to')
  }
  if (!url.pathname.endsWith(`/media-generation/openai/${input.remoteId}/original`)) {
    throw rejectedTarget('the openai product path does not match the accepted task original')
  }
  for (const name of Object.values(OPENAI_SIGNATURE_PARAMS)) {
    const value = url.searchParams.get(name)
    if (value === null) throw rejectedTarget('the openai product url is missing a required signature parameter')
    if (name === OPENAI_SIGNATURE_PARAMS.algorithm && value !== 'AWS4-HMAC-SHA256') {
      throw rejectedTarget('the openai product signature algorithm is not supported')
    }
    if (name === OPENAI_SIGNATURE_PARAMS.date && !AMZ_DATE.test(value)) {
      throw rejectedTarget('the openai product signature date is malformed')
    }
    if (name === OPENAI_SIGNATURE_PARAMS.expires && !/^\d+$/u.test(value)) {
      throw rejectedTarget('the openai product signature expiry is malformed')
    }
    if ((name === OPENAI_SIGNATURE_PARAMS.credential || name === OPENAI_SIGNATURE_PARAMS.signedHeaders) && value.trim() === '') {
      throw rejectedTarget('the openai product signature scope is empty')
    }
    if (name === OPENAI_SIGNATURE_PARAMS.signature && !AMZ_SIGNATURE.test(value)) {
      throw rejectedTarget('the openai product signature is malformed')
    }
  }
}

// ---------------------------------------------------------------------------
// 目标校验与地址复核。
// ---------------------------------------------------------------------------

/** 批准映射：主机名（规范化）→ 允许端口集合。 */
type ApprovalMap = ReadonlyMap<string, ReadonlySet<number>>

/** 主机名规范化：去两端空白、小写、去根尾点。 */
function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/u, '')
}

/** 构造期装配校验：批准列表非空、条目形状合法（fail loud）。 */
function buildApprovalMap(entries: readonly CreativeApprovedHost[]): ApprovalMap {
  if (entries.length === 0) {
    throw new CreativeFileError('CREATIVE_FILE_INVALID', 'the approved download host list is empty')
  }
  const map = new Map<string, Set<number>>()
  for (const entry of entries) {
    const host = normalizeHost(entry.host)
    if (host === '') {
      throw new CreativeFileError('CREATIVE_FILE_INVALID', 'an approved download host is empty')
    }
    let ports = map.get(host)
    if (ports === undefined) {
      ports = new Set()
      map.set(host, ports)
    }
    for (const port of entry.ports) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new CreativeFileError('CREATIVE_FILE_INVALID', 'an approved download port is outside the valid port range')
      }
      ports.add(port)
    }
    if (ports.size === 0) {
      throw new CreativeFileError('CREATIVE_FILE_INVALID', 'an approved download host carries no port')
    }
  }
  return map
}

/** 一跳的已复核目标。 */
interface ApprovedTarget {
  /** 原始 URL（重定向相对 Location 的解析基）。 */
  readonly url: URL
  readonly host: string
  readonly port: number
  /** 请求定位：pathname + search（fragment 已被 URL 语义丢弃）。 */
  readonly path: string
}

/** 校验一跳目标：绝对 https、无嵌入凭证、主机与端口命中批准列表。 */
function parseApprovedTarget(approvals: ApprovalMap, input: string | URL): ApprovedTarget {
  let url: URL
  try {
    url = input instanceof URL ? input : new URL(input)
  } catch (_invalid: unknown) {
    throw rejectedTarget('the download url is not a valid absolute url')
  }
  if (url.protocol !== 'https:') {
    throw rejectedTarget('the download url is not an https endpoint')
  }
  if (url.username !== '' || url.password !== '') {
    throw rejectedTarget('the download url carries embedded credentials')
  }
  const host = normalizeHost(url.hostname)
  const ports = approvals.get(host)
  if (ports === undefined) {
    throw rejectedTarget('the download host is not in the approved allowlist')
  }
  const port = url.port === '' ? DEFAULT_HTTPS_PORT : Number(url.port)
  if (!ports.has(port)) {
    throw rejectedTarget('the download port is not approved for this host')
  }
  return { url, host, port, path: `${url.pathname}${url.search}` }
}

/** 点分 IPv4 解析；形状非法返回 null。 */
function parseIpv4(text: string): [number, number, number, number] | null {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    octets.push(value)
  }
  return [octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0]
}

/** 16 位组的 hex 解析；形状非法返回 null。 */
function parseIpv6Word(word: string): number | null {
  if (!/^[0-9a-fA-F]{1,4}$/u.test(word)) return null
  return Number.parseInt(word, 16)
}

/**
 * IPv6 解析为 8 组 16 位整数；支持 `::` 压缩与 IPv4 尾缀（`::ffff:a.b.c.d`）。
 * 形状非法返回 null。
 */
function parseIpv6(input: string): number[] | null {
  let text = input
  const colonDot = text.lastIndexOf(':')
  if (colonDot !== -1 && text.slice(colonDot + 1).includes('.')) {
    const octets = parseIpv4(text.slice(colonDot + 1))
    if (octets === null) return null
    const high = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0)
    const low = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)
    text = `${text.slice(0, colonDot + 1)}${high.toString(16)}:${low.toString(16)}`
  }
  const doubleColon = text.indexOf('::')
  let words: string[]
  if (doubleColon !== -1) {
    if (text.indexOf('::', doubleColon + 1) !== -1) return null
    const headText = text.slice(0, doubleColon)
    const tailText = text.slice(doubleColon + 2)
    const head = headText === '' ? [] : headText.split(':')
    const tail = tailText === '' ? [] : tailText.split(':')
    const missing = 8 - head.length - tail.length
    if (missing < 1) return null
    words = [...head, ...Array.from({ length: missing }, () => '0'), ...tail]
  } else {
    words = text.split(':')
  }
  if (words.length !== 8) return null
  const groups: number[] = []
  for (const word of words) {
    const value = parseIpv6Word(word)
    if (value === null) return null
    groups.push(value)
  }
  return groups
}

/** IPv4 公网判定：拒绝本网络、私网、CGNAT、环回、链路本地、文档与保留段。 */
function isPublicIpv4(octets: readonly number[]): boolean {
  const first = octets[0] ?? 0
  const second = octets[1] ?? 0
  const third = octets[2] ?? 0
  if (first === 0 || first === 10 || first === 127) return false
  if (first === 169 && second === 254) return false
  if (first === 172 && second >= 16 && second <= 31) return false
  if (first === 192 && second === 168) return false
  if (first === 100 && second >= 64 && second <= 127) return false
  if (first === 192 && second === 0 && (third === 0 || third === 2)) return false
  if (first === 198 && (second === 18 || second === 19)) return false
  if (first === 198 && second === 51 && third === 100) return false
  if (first === 203 && second === 0 && third === 113) return false
  if (first >= 224) return false
  return true
}

/** IPv6 公网判定：拒绝未指定、环回、ULA、链路本地、组播、文档与保留段；
 * 嵌入 IPv4 的映射/兼容/NAT64/6to4 形式解包后按 IPv4 复核。 */
function isPublicIpv6(groups: readonly number[]): boolean {
  const first = groups[0] ?? 0
  const second = groups[1] ?? 0
  const third = groups[2] ?? 0
  const fourth = groups[3] ?? 0
  const fifth = groups[4] ?? 0
  const sixth = groups[5] ?? 0
  const seventh = groups[6] ?? 0
  const eighth = groups[7] ?? 0
  if (groups.every((group) => group === 0)) return false
  if (groups.slice(0, 7).every((group) => group === 0) && eighth === 1) return false
  if ((first & 0xfe00) === 0xfc00) return false
  if ((first & 0xffc0) === 0xfe80) return false
  if ((first >>> 8) === 0xff) return false
  if (first === 0x2001 && second === 0x0db8) return false
  if (first === 0x2001 && second === 0) return false
  if (first === 0x0100 && second === 0 && third === 0 && fourth === 0) return false
  // ::/96（IPv4 兼容）与 ::ffff:0:0/96（IPv4 映射）：前 80 位全零，嵌入 IPv4 在末 32 位。
  if (first === 0 && second === 0 && third === 0 && fourth === 0 && fifth === 0) {
    if (sixth === 0 || sixth === 0xffff) {
      return isPublicIpv4([(seventh >>> 8) & 0xff, seventh & 0xff, (eighth >>> 8) & 0xff, eighth & 0xff])
    }
    // 其余 ::x:… 形式落在保留的低位空间，不放行。
    return false
  }
  // 64:ff9b::/96（NAT64）：0x64:0xff9b 前缀，嵌入 IPv4 在末 32 位。
  if (first === 0x0064 && second === 0xff9b && third === 0 && fourth === 0 && fifth === 0 && sixth === 0) {
    return isPublicIpv4([(seventh >>> 8) & 0xff, seventh & 0xff, (eighth >>> 8) & 0xff, eighth & 0xff])
  }
  // 2002::/16（6to4）：嵌入 IPv4 占第 2–4 组。
  if (first === 0x2002) {
    return isPublicIpv4([(second >>> 8) & 0xff, second & 0xff, (third >>> 8) & 0xff, third & 0xff])
  }
  return true
}

/** 下载允许的连接地址判定：必须是可路由公网地址。 */
function isPublicInternetAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const octets = parseIpv4(address)
    return octets !== null && isPublicIpv4(octets)
  }
  if (isIP(address) === 6) {
    const groups = parseIpv6(address)
    return groups !== null && isPublicIpv6(groups)
  }
  return false
}

// ---------------------------------------------------------------------------
// 缺省实现：系统解析与 node:https 直连（生产面；确定性测试注入替身）。
// ---------------------------------------------------------------------------

/** 缺省地址解析：全部记录（解析失败按系统错误抛出，由调用方投影）。 */
async function systemLookup(host: string): Promise<readonly string[]> {
  const records = await dnsLookup(host, { all: true })
  return records.map((record) => record.address)
}

/** 缺省定时调度。 */
function defaultSchedule(ms: number, fn: () => void): () => void {
  const timer = setTimeout(fn, ms)
  return () => clearTimeout(timer)
}

/**
 * 缺省传输：`node:https` 直连复核过的地址（`host` 只做 TLS 证书校验与 Host
 * 头），`agent: false` 禁止连接复用与任何代理；请求头仅 Host 与 Accept，不
 * 携带任何用户或环境凭证。signal 中止即销毁请求。
 */
function createHttpsTransport(): CreativeHttpTransport {
  return (hop) =>
    new Promise<CreativeHopResponse>((resolve, reject) => {
      const request = httpsRequest(
        {
          host: hop.address,
          port: hop.port,
          servername: hop.servername,
          path: hop.path,
          method: 'GET',
          agent: false,
          headers: { host: hop.host, accept: 'image/png, image/jpeg' },
          signal: hop.signal,
        },
        (response) => {
          const location = response.headers.location
          const declaredHeader = response.headers['content-length']
          const declaredText = Array.isArray(declaredHeader) ? (declaredHeader[0] ?? '') : (declaredHeader ?? '')
          const declared = Number.parseInt(declaredText, 10)
          resolve({
            status: response.statusCode ?? 0,
            location: typeof location === 'string' ? location : (location?.[0] ?? null),
            declaredBytes: Number.isFinite(declared) && declared >= 0 ? declared : null,
            async readBody(sink) {
              try {
                for await (const chunk of response) {
                  await sink(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
                }
              } finally {
                response.destroy()
              }
            },
            dispose() {
              response.destroy()
            },
          })
        },
      )
      request.on('error', reject)
      request.end()
    })
}

// ---------------------------------------------------------------------------
// 工厂：编排校验、每跳复核、预算争用与 staging 半成品所有权。
// ---------------------------------------------------------------------------

/** 构造期预算校验。 */
function requirePositiveInteger(value: number, what: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new CreativeFileError('CREATIVE_FILE_INVALID', `${what} must be a positive integer`)
  }
  return value
}

/** 跳数预算校验：允许 0（禁止重定向）。 */
function requireNonNegativeInteger(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new CreativeFileError('CREATIVE_FILE_INVALID', `${what} must be a non-negative integer`)
  }
  return value
}

/** 组装产物下载器。批准列表为空或预算非法在装配时抛 `CREATIVE_FILE_INVALID`。 */
export function createCreativeFileDownloader(options: CreativeDownloaderOptions): CreativeFileDownloader {
  const approvals = buildApprovalMap(options.approvedHosts)
  const connectTimeoutMs = requirePositiveInteger(options.connectTimeoutMs, 'connectTimeoutMs')
  const readTimeoutMs = requirePositiveInteger(options.readTimeoutMs, 'readTimeoutMs')
  const maxRedirectHops = requireNonNegativeInteger(options.maxRedirectHops, 'maxRedirectHops')
  const transport = options.transport ?? createHttpsTransport()
  const lookup = options.lookup ?? systemLookup
  const schedule = options.schedule ?? defaultSchedule

  /** 给挂起中的操作加预算：到期回调先中止本次下载的内部信号再拒绝竞速。 */
  function raceWithDeadline<T>(pending: Promise<T>, budgetMs: number, deadline: () => CreativeFileError): Promise<T> {
    let cancel: (() => void) | undefined
    const timer = new Promise<never>((_resolve, reject) => {
      cancel = schedule(budgetMs, () => reject(deadline()))
    })
    return Promise.race([pending, timer]).finally(() => cancel?.())
  }

  /** 发起一跳并受连接预算约束；输家在预算先到时已随内部信号销毁。 */
  async function openHop(internal: AbortController, hop: CreativeHttpHop, signal: AbortSignal): Promise<CreativeHopResponse> {
    try {
      const pending = transport(hop)
      pending.catch((_raced: unknown) => {
        // 连接预算先到时该跳已被内部信号中止；迟到的失败在此吞没，避免未处理拒绝。
      })
      return await raceWithDeadline(pending, connectTimeoutMs, () => {
        internal.abort()
        return connectDeadlineFailure()
      })
    } catch (error: unknown) {
      // 外部取消优先投影为中止；随后才是预算超时与连接层失败。
      if (signal.aborted) throw abortedFailure()
      throw transportFailure(error, 'the download connection failed')
    }
  }

  /** 解析一跳主机并要求全部地址为公网；返回首个（即实际连接的）地址。 */
  async function resolvePublicAddress(host: string): Promise<string> {
    let addresses: readonly string[]
    try {
      addresses = await lookup(host)
    } catch (error: unknown) {
      throw transportFailure(error, 'the download endpoint could not be resolved')
    }
    if (addresses.length === 0) {
      throw rejectedTarget('the download endpoint could not be resolved')
    }
    for (const address of addresses) {
      if (!isPublicInternetAddress(address)) {
        throw rejectedTarget('the resolved download endpoint is not a public internet address')
      }
    }
    return addresses[0] ?? ''
  }

  /**
   * 读取主体并按真实流量争用请求预算；staging 只在本跳确认可写后以 `wx` 独占
   * 0600 新建。返回成功写入的字节数。
   */
  async function writeBody(internal: AbortController, request: CreativeFileDownloadRequest, response: CreativeHopResponse, stagingCreated: { value: boolean }): Promise<number> {
    let handle
    try {
      handle = await open(request.targetPath, 'wx', 0o600)
    } catch (error: unknown) {
      response.dispose()
      throw stagingFailure(error, 'the staging file could not be created')
    }
    stagingCreated.value = true
    let received = 0
    const sink = async (chunk: Buffer): Promise<void> => {
      if (request.signal.aborted) throw abortedFailure()
      const next = received + chunk.byteLength
      if (next > request.maxBytes) {
        throw rejectedTarget('the download exceeded the configured byte budget')
      }
      received = next
      try {
        await handle.writeFile(chunk)
      } catch (error: unknown) {
        throw stagingFailure(error, 'the staging file write failed')
      }
    }
    try {
      try {
        await raceWithDeadline(response.readBody(sink), readTimeoutMs, () => {
          internal.abort()
          return readDeadlineFailure()
        })
      } catch (error: unknown) {
        // 外部取消优先投影为中止；随后才是读取预算超时与断流。
        if (request.signal.aborted) throw abortedFailure()
        throw transportFailure(error, 'the download stream was interrupted')
      }
    } finally {
      try {
        await handle.close()
      } catch (_closed: unknown) {
        // close 失败不改变下载语义：失败路径按半成品清理，成功路径字节已完整落盘。
      }
    }
    if (request.signal.aborted) throw abortedFailure()
    if (received === 0) throw rejectedTarget('the download produced no bytes')
    if (received > request.maxBytes) throw rejectedTarget('the download exceeded the configured byte budget')
    return received
  }

  return {
    async download(request: CreativeFileDownloadRequest): Promise<CreativeFileDownloadResult> {
      const internal = new AbortController()
      const forwardAbort = (): void => internal.abort()
      request.signal.addEventListener('abort', forwardAbort)
      /** 只标记本模块成功创建的 staging 文件；清理绝不触碰他人文件。 */
      const stagingCreated = { value: false }
      // 逐请求跳数预算覆盖：只能收紧（整数且不超装配期预算），非法值按稳定
      // 下载失败拒绝（openai 产物恒传 0，禁止任何跨跳）。
      const redirectBudget = request.maxRedirectHops === undefined
        ? maxRedirectHops
        : (Number.isInteger(request.maxRedirectHops) && request.maxRedirectHops >= 0 && request.maxRedirectHops <= maxRedirectHops
          ? request.maxRedirectHops
          : -1)
      try {
        if (redirectBudget < 0) throw rejectedTarget('the per-request redirect budget is invalid')
        if (request.signal.aborted) throw abortedFailure()
        let target = parseApprovedTarget(approvals, request.url)
        let redirectCount = 0
        for (;;) {
          if (redirectCount > redirectBudget) {
            throw rejectedTarget('the download exceeded the configured redirect hop budget')
          }
          if (request.signal.aborted) throw abortedFailure()
          const address = await resolvePublicAddress(target.host)
          if (request.signal.aborted) throw abortedFailure()
          const hop: CreativeHttpHop = {
            address,
            port: target.port,
            servername: target.host,
            host: target.host,
            path: target.path,
            signal: internal.signal,
          }
          const response = await openHop(internal, hop, request.signal)
          if (REDIRECT_STATUSES.has(response.status)) {
            response.dispose()
            if (response.location === null) {
              throw rejectedTarget('the redirect response carried no location')
            }
            target = parseApprovedTarget(approvals, new URL(response.location, target.url))
            redirectCount += 1
            continue
          }
          if (response.status < 200 || response.status > 299) {
            response.dispose()
            throw rejectedTarget('the download endpoint did not return a success status')
          }
          if (response.declaredBytes !== null && response.declaredBytes > request.maxBytes) {
            response.dispose()
            throw rejectedTarget('the declared response size exceeds the download byte budget')
          }
          if (request.signal.aborted) {
            response.dispose()
            throw abortedFailure()
          }
          const bytes = await writeBody(internal, request, response, stagingCreated)
          return { bytes }
        }
      } catch (error: unknown) {
        if (stagingCreated.value) {
          try {
            await unlink(request.targetPath)
          } catch (_gone: unknown) {
            // 半成品已被并发收尾时 ENOENT 即目标达成；清理失败不遮蔽原始下载错误。
          }
        }
        throw projectDownloadError(error)
      } finally {
        request.signal.removeEventListener('abort', forwardAbort)
        // 本次下载已结束：中止内部信号，释放仍在途的连接与挂起的调度。
        internal.abort()
      }
    },
  }
}
