/**
 * 小红书创作者中心接口探测与 fixture 落盘（1130/features/xhs-creator-api-probe.md）：
 * 用系统 Chrome 有头登录创作者中心（用户扫码），自动发现 `/new/*` 页面，收集页面
 * 自然发出的 JSON 响应（URL / 方法 / 参数 / 请求头名 / 状态 / 响应体），脱敏后
 * 写到插件 `tests/fixtures/creator-api/<page>/<method>-<path-slug>-<n>.sample.json`
 * 并产出 `manifest.json`。只浏览、不主动构造接口请求、不写业务数据、不触碰生产
 * 状态目录；检测到验证码特征即停止。
 * 产出格式、脱敏规则与分类规则以实施单第 2 节为准。
 *
 * 前置条件：Node ≥ 24（入口直接 import host-kit 的 .ts 源码，依赖默认类型剥离）、
 * 系统 Chrome、Linux 下已设置 `DISPLAY` 或 `WAYLAND_DISPLAY`、`playwright-core`
 * 已安装（从 `plugins/dsh-xhs-workbench/package.json` 解析）。
 * 运行：`node yootun/scripts/probe-xhs-creator-api.mjs [--out <dir>] [--profile <dir>] [--pages <json>] [--login-timeout-ms <n>] [--no-wait]`
 *    或 `node yootun/scripts/probe-xhs-creator-api.mjs --explore [--out <dir>] [--profile <dir>]`（交互探索：复用 profile 登录态，
 *    逐条执行 goto / click / hover / sidebar / texts / links / shot，每步截图并收集接口，done 后落盘）
 * 退出码：0 成功；1 参数 / 前置 / 流程失败；2 检测到验证码；3 扫码超时。已有样本时
 * 失败前仍落盘。
 *
 * 本模块可被导入：脱敏、分类、manifest、CLI 解析等纯函数供本地核对使用；
 * 只有作为入口直接运行才执行主流程。
 * @module
 */
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, platform as osPlatform } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ChromeMissingError, LAUNCH_ARGS, resolveSystemChrome } from '../packages/dsh-workbench-host-kit/src/chrome.ts'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const yootunRoot = join(repositoryRoot, 'yootun')
/** playwright-core 的解析基准：它是该插件的既有依赖，分区脚本不新增包。 */
const PLUGIN_PACKAGE_JSON = join(yootunRoot, 'plugins', 'dsh-xhs-workbench', 'package.json')
/** 产出目录缺省值：插件测试资产下的 creator-api。 */
export const DEFAULT_OUT_DIR = join(yootunRoot, 'plugins', 'dsh-xhs-workbench', 'tests', 'fixtures', 'creator-api')
/**
 * 生产状态目录（accounts.json / profiles / storage-state 所在）；探测 profile 与
 * 产出目录禁止指向此处。与生产 state.ts 同口径：`XHS_OPERATION_STATE_DIR` 优先。
 * @param env - environment (test seam).
 * @returns the absolute production state root.
 */
export function productionStateDir(env = process.env) {
  const override = env.XHS_OPERATION_STATE_DIR
  return override ? resolve(override) : join(homedir(), '.dofe', 'dsh-yootun-xhs-operation')
}
/** 生产状态目录（按当前环境求值；测试用 productionStateDir(env) 注入）。 */
export const PRODUCTION_STATE_DIR = productionStateDir()
/** 探测专用浏览器 profile 目录缺省值（独立于生产目录）。 */
export const DEFAULT_PROFILE_DIR = join(homedir(), '.dofe', 'dsh-yootun-xhs-operation-probe', 'profile')
/** 扫码等待上限缺省值（与生产 LOGIN_TIMEOUT_MS 同为 10 分钟）。 */
export const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000

const CREATOR_ORIGIN = 'https://creator.xiaohongshu.com'
const LOGIN_URL = `${CREATOR_ORIGIN}/login`
const HOME_URL = `${CREATOR_ORIGIN}/new/home`
const NOTE_MANAGER_URL = `${CREATOR_ORIGIN}/new/note-manager`
/** 登录成功信号 Cookie（与生产 session.ts 的六个名字同集合；只比对名，不记录值）。 */
const SESSION_COOKIE_NAMES = ['web_session', 'id_token', 'customerClientId', 'galaxy_creator_session_id', 'access-token-creator.xiaohongshu.com', 'customer-sso-sid']
/** 验证码特征选择器（与生产 session.ts 同口径）。 */
const CAPTCHA_SELECTOR = '[class*="redcaptcha"], iframe[src*="redcaptcha"], iframe[src*="captcha"]'
const LOGIN_POLL_INTERVAL_MS = 2000
const NAV_TIMEOUT_MS = 60_000
const NETWORK_IDLE_TIMEOUT_MS = 30_000
const SETTLE_MS = 3000
const SCROLL_SETTLE_MS = 2000
const CLICK_TIMEOUT_MS = 5000
const POPUP_WAIT_MS = 15_000
const POST_DATA_MAX_BYTES = 64 * 1024
const HTML_MAX_BYTES = 2 * 1024 * 1024
const PATH_SLUG_MAX = 80
const TOP_LEVEL_KEYS_MAX = 32
/** 子 tab 文本匹配（数据中心各子页入口）。 */
const SUB_TAB_PATTERN = '笔记|粉丝|数据|流量|互动|主页'
/** 笔记管理页进入单篇数据详情的入口文本。 */
const DETAIL_ENTRY_PATTERN = '数据|详情|分析'
const DEFAULT_DATA_ROUTE_PATTERN = /data|dashboard|analysis|fans|数据|粉丝|笔记|流量|互动|主页/iu
/** 页面短名白名单：字母数字、中文、`._-`；其余替换为 `_`，拒绝 `..` 与空名。 */
const PAGE_NAME_ALLOWED = /[^\p{L}\p{N}._-]/gu

/** 对象键名子串命中即脱敏其字符串值（宁多勿少：`tel` 会命中 `hotel` 一类键，可接受）。 */
const SENSITIVE_KEY_PATTERN = /phone|mobile|tel|email|token|session|cookie|passwd|password|secret|id_?card|identity|address|real_?name|union_?id|openid|customerclientid|sso_?sid|galaxy_creator/iu
/** URL query / hash 中值被替换为占位的键名（子串匹配）。 */
const REDACTED_QUERY_PATTERN = /x-?s$|x-?t$|xsec|signature|sign|token|session|cookie|sso|customerclientid/iu
/** 占位值，替换所有被脱敏的字符串。 */
export const REDACTED = '<redacted>'
const UNPARSEABLE_URL = '<unparseable-url>'

/**
 * Whether one object key is sensitive (its string values are redacted;
 * substring match on the lowercased key).
 * @param key - the raw JSON key.
 * @returns `true` when the key names a credential or personal field.
 */
export function isSensitiveKey(key) {
  return SENSITIVE_KEY_PATTERN.test(key)
}

/**
 * Redact signed query (and hash query) values in one URL.
 * @param url - the request URL.
 * @returns the URL with signature-like query values replaced; `<unparseable-url>` when it does not parse.
 */
export function redactUrl(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch (error) {
    void error // 非 URL 字符串（如 about:blank 之外的异常值）：整体占位，不猜测内容。
    return UNPARSEABLE_URL
  }
  const redactQuery = query => {
    if (query === '' || !query.includes('=')) return query
    const pairs = query.slice(1).split('&').map(pair => {
      const index = pair.indexOf('=')
      if (index < 0) return pair
      const key = pair.slice(0, index)
      return REDACTED_QUERY_PATTERN.test(safeDecode(key)) ? `${key}=${encodeURIComponent(REDACTED)}` : pair
    })
    return `?${pairs.join('&')}`
  }
  const hashIndex = parsed.hash.indexOf('?')
  const hash = hashIndex >= 0 ? `${parsed.hash.slice(0, hashIndex)}${redactQuery(parsed.hash.slice(hashIndex))}` : parsed.hash
  return `${parsed.origin}${parsed.pathname}${redactQuery(parsed.search)}${hash}`
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text)
  } catch (error) {
    void error // 非法编码的键：按原串判定。
    return text
  }
}

/**
 * Recursively redact sensitive string values in a JSON-like value. Non-string
 * values under sensitive keys are kept; arrays map item by item; shared
 * references resolve to the same redacted copy; circular ones are cut with a
 * marker so the result stays serializable.
 * @param value - the parsed JSON value.
 * @param memo - visited map (internal).
 * @returns a redacted copy; primitives are returned as is.
 */
export function redactJson(value, memo = new WeakMap()) {
  if (Array.isArray(value)) {
    const existing = memo.get(value)
    if (existing !== undefined) return '<circular>'
    const copy = []
    memo.set(value, copy)
    for (const item of value) copy.push(redactJson(item, memo))
    return copy
  }
  if (value === null || typeof value !== 'object') return value
  const existing = memo.get(value)
  if (existing !== undefined) return '<circular>'
  const copy = {}
  memo.set(value, copy)
  for (const [key, inner] of Object.entries(value)) {
    // defineProperty 承载 `__proto__` 等键，避免赋值改写原型而丢键。
    Object.defineProperty(copy, key, { value: isSensitiveKey(key) && typeof inner === 'string' ? REDACTED : redactJson(inner, memo), enumerable: true, writable: true, configurable: true })
  }
  return copy
}

/**
 * Redact one request body: parse and redact when it is JSON (whatever its
 * size); keep the text otherwise, truncating past the cap.
 * @param text - the raw post body (or null).
 * @returns the stored value plus whether it was truncated.
 */
export function redactPostData(text) {
  if (text === null || text === undefined) return { value: null, truncated: false }
  try {
    return { value: redactJson(JSON.parse(text)), truncated: false }
  } catch (error) {
    void error // 非 JSON 体（表单等）：保留原文，脱敏交给落盘后的 grep 复核。
    if (Buffer.byteLength(text, 'utf8') <= POST_DATA_MAX_BYTES) return { value: text, truncated: false }
    return { value: `${text.slice(0, POST_DATA_MAX_BYTES)}…__truncated`, truncated: true }
  }
}

/**
 * Lowercase, deduplicate and sort header names; values never enter here.
 * @param headers - the request headers record.
 * @returns the sorted names.
 */
export function safeHeaderNames(headers) {
  return [...new Set(Object.keys(headers ?? {}).map(name => name.toLowerCase()))].sort()
}

/**
 * Build a filesystem-safe slug from one URL's pathname.
 * @param url - the URL.
 * @returns the slug (`root` for an empty pathname).
 */
export function pathSlug(url) {
  let pathname
  try {
    pathname = new URL(url).pathname
  } catch (error) {
    void error // 解析失败按原串处理，非法字符仍会被替换。
    pathname = String(url)
  }
  const segments = pathname.split('/').filter(Boolean).map(segment => segment.replace(/[^A-Za-z0-9._-]/gu, '_'))
  return (segments.length > 0 ? segments.join('-') : 'root').slice(0, PATH_SLUG_MAX)
}

/**
 * Normalize a page (or tab) name into a safe directory / file stem.
 * @param name - the raw name from `--pages` or a tab text.
 * @returns the safe name, or null when nothing usable remains.
 */
export function safePageName(name) {
  if (typeof name !== 'string') return null
  const trimmed = name.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\')) return null
  const cleaned = trimmed.replace(PAGE_NAME_ALLOWED, '_').slice(0, 64)
  return cleaned
}

/** Endpoint kinds in probe order; the first match wins. */
export const ENDPOINT_KINDS = ['note-list', 'note-detail', 'fans', 'account-dashboard', 'other']

/**
 * Classify one pathname heuristically so the manifest and acceptance can count
 * the four probed surfaces. Real use is confirmed per sample when later
 * implementation notes are written.
 * @param path - the pathname (lowercased here).
 * @returns the kind.
 */
export function classifyEndpoint(path) {
  const p = path.toLowerCase()
  if (p.includes('/note/user/posted') || (p.includes('note') && p.includes('list'))) return 'note-list'
  if (p.includes('note') && (p.includes('detail') || p.includes('analysis') || p.includes('statistic') || p.includes('data'))) return 'note-detail'
  if (p.includes('fans') || p.includes('follower')) return 'fans'
  if (p.includes('dashboard') || p.includes('overview') || p.includes('data_center') || p.includes('datacenter') || (p.includes('creator/') && p.includes('data'))) return 'account-dashboard'
  return 'other'
}

/**
 * Heuristic business-success flag for the manifest (not a business decision).
 * @param json - the response body.
 * @returns `true` / `false` for objects, `null` for anything else.
 */
export function businessOkOf(json) {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return null
  if (json.code === 0 || json.success === true || 'data' in json) return true
  return false
}

/**
 * Top-level keys of an object body (capped).
 * @param json - the response body.
 * @returns the keys, or an empty array.
 */
export function topLevelKeysOf(json) {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return []
  return Object.keys(json).slice(0, TOP_LEVEL_KEYS_MAX)
}

/**
 * Whether a response content-type carries JSON.
 * @param contentType - the header value.
 * @returns `true` for `application/json` and `+json` types.
 */
export function contentTypeIsJson(contentType) {
  return typeof contentType === 'string' && contentType.toLowerCase().includes('json')
}

/**
 * Assemble one fixture sample in the implementation-note shape (§2.1).
 * @param input - capturedAt, kind, page, request, response.
 * @returns the sample object.
 */
export function buildSample({ capturedAt, kind, page, request, response }) {
  const searchParams = {}
  try {
    for (const [key, value] of new URL(request.url).searchParams) searchParams[key] = value
  } catch (error) {
    void error // 已脱敏为占位的 URL 不含参数：保持空对象。
  }
  return {
    capturedAt,
    kind,
    page,
    request: { url: request.url, method: request.method, searchParams, postData: request.postData ?? null, headerNames: request.headerNames },
    response,
  }
}

/**
 * Aggregate samples into the manifest shape (§2.4).
 * @param samples - the collected samples (already carrying `sampleFile`).
 * @param meta - probe metadata: capturedAt, chromePath, profileDir, pages.
 * @returns the manifest.
 */
export function buildManifest(samples, meta) {
  const groups = new Map()
  for (const sample of samples) {
    const path = pathnameOf(sample.request.url)
    const key = `${sample.kind}|${sample.request.method}|${path}`
    let group = groups.get(key)
    if (group === undefined) {
      group = { kind: sample.kind, method: sample.request.method, path, count: 0, sampleFiles: [], topLevelKeys: topLevelKeysOf(sample.response.json), businessOk: null }
      groups.set(key, group)
    }
    group.count += 1
    group.sampleFiles.push(sample.sampleFile)
    const ok = businessOkOf(sample.response.json)
    if (ok === true) group.businessOk = true
    else if (ok === false && group.businessOk !== true) group.businessOk = false
  }
  return {
    capturedAt: meta.capturedAt,
    probe: { script: 'yootun/scripts/probe-xhs-creator-api.mjs', chrome: meta.chromePath, profileDir: meta.profileDir },
    pages: meta.pages,
    endpoints: [...groups.values()],
    redaction: {
      sensitiveKeyPattern: SENSITIVE_KEY_PATTERN.source,
      redactedQueryPattern: REDACTED_QUERY_PATTERN.source,
      headerValuesStored: false,
    },
  }
}

/**
 * Write samples and the manifest under `outDir`; returns the manifest.
 * Same page + method + path samples are numbered from 0 and overwrite only
 * their own file name. Nothing else in the directory is touched.
 * @param outDir - the fixture root.
 * @param samples - the collected samples.
 * @param meta - probe metadata for the manifest.
 * @returns the manifest that was written.
 */
export async function writeFixtureSet(outDir, samples, meta) {
  mkdirSync(outDir, { recursive: true })
  const counters = new Map()
  for (const sample of samples) {
    const slug = pathSlug(sample.request.url)
    const pageName = safePageName(sample.page.name) ?? 'page'
    const key = `${pageName}|${sample.request.method}|${pathnameOf(sample.request.url)}`
    const n = counters.get(key) ?? 0
    counters.set(key, n + 1)
    const dir = join(outDir, pageName)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${sample.request.method}-${slug}-${n}.sample.json`)
    sample.sampleFile = toPosix(relative(outDir, file))
    sample._note = `${pageName} 页面收集的接口样本；${meta.capturedAt.slice(0, 10)} 探测；分类 ${sample.kind}；请求头值与敏感字段已脱敏`
    writeFileSync(file, `${JSON.stringify(sample, null, 2)}\n`, 'utf8')
  }
  // manifest 覆盖目录内全部样本（多轮探测累积；同文件名以本轮为准），不只本轮。
  const merged = new Map()
  for (const existing of readExistingSamples(outDir)) merged.set(existing.sampleFile, existing)
  for (const sample of samples) merged.set(sample.sampleFile, sample)
  const seenPages = new Map()
  for (const page of meta.pages) seenPages.set(page.name, page)
  for (const sample of merged.values()) {
    if (sample.page !== undefined && sample.page !== null && !seenPages.has(sample.page.name)) seenPages.set(sample.page.name, sample.page)
  }
  const manifest = buildManifest([...merged.values()], { ...meta, pages: [...seenPages.values()] })
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

/**
 * Read every sample file already under `outDir` (one directory level).
 * @param outDir - the fixture root.
 * @returns the parsed samples; unreadable files are skipped.
 */
export function readExistingSamples(outDir) {
  const out = []
  let entries
  try {
    entries = readdirSync(outDir, { withFileTypes: true })
  } catch (error) {
    void error // 目录尚不存在：无既有样本。
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    for (const file of readdirSync(join(outDir, entry.name))) {
      if (!file.endsWith('.sample.json')) continue
      try {
        out.push(JSON.parse(readFileSync(join(outDir, entry.name, file), 'utf8')))
      } catch (error) {
        void error // 损坏或非样本文件：跳过，不阻断本轮落盘。
      }
    }
  }
  return out
}

/**
 * Parse the CLI (§2.6); returns an error string instead of throwing.
 * @param argv - the arguments after the script path.
 * @returns the options, or an error message.
 */
export function parseCli(argv) {
  const options = { out: DEFAULT_OUT_DIR, profile: DEFAULT_PROFILE_DIR, pages: null, loginTimeoutMs: DEFAULT_LOGIN_TIMEOUT_MS, noWait: false, explore: false, fresh: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = () => {
      const next = argv[i + 1]
      if (next === undefined) throw new Error(`${arg} 缺少取值`)
      i += 1
      return next
    }
    try {
      switch (arg) {
        case '--help':
        case '-h':
          options.help = true
          return options
        case '--out':
          options.out = resolve(value())
          break
        case '--profile':
          options.profile = resolve(value())
          break
        case '--pages': {
          const parsed = JSON.parse(value())
          if (!Array.isArray(parsed)) return '--pages 必须是 JSON 数组'
          if (parsed.length === 0) return '--pages 不能为空数组（不传则使用自动发现的候选页）'
          for (const [index, entry] of parsed.entries()) {
            if (entry === null || typeof entry !== 'object') return `--pages[${String(index)}] 必须是对象`
            if (safePageName(entry.name) === null) return `--pages[${String(index)}].name 非法：只允许字母、数字、中文与 ._ -`
            if (typeof entry.url !== 'string' || !/^https:\/\/creator\.xiaohongshu\.com\//u.test(entry.url)) return `--pages[${String(index)}].url 必须是 https://creator.xiaohongshu.com/ 下的地址`
            if (entry.subTabs !== undefined && typeof entry.subTabs !== 'string') return `--pages[${String(index)}].subTabs 必须是正则字符串（如 "笔记|粉丝"）`
            if (entry.interact !== undefined && typeof entry.interact !== 'boolean') return `--pages[${String(index)}].interact 必须是布尔`
          }
          options.pages = parsed
          break
        }
        case '--login-timeout-ms': {
          const n = Number(value())
          if (!Number.isInteger(n) || n < 1000) return '--login-timeout-ms 必须是不小于 1000 的整数'
          options.loginTimeoutMs = n
          break
        }
        case '--no-wait':
          options.noWait = true
          break
        case '--explore':
          options.explore = true
          break
        case '--fresh':
          options.fresh = true
          break
        default:
          return `未知参数 ${arg}`
      }
    } catch (error) {
      if (error instanceof SyntaxError) return `--pages 不是合法 JSON：${error.message}`
      return error instanceof Error ? error.message : String(error)
    }
  }
  return options
}

/**
 * Whether a directory is the production state root or inside it. Existing
 * paths are compared after `realpath` so a symlink cannot bypass the check.
 * @param profileDir - the profile or output directory.
 * @param env - environment (test seam) for `XHS_OPERATION_STATE_DIR`.
 * @returns `true` when the probe must refuse it.
 */
export function isForbiddenProfileDir(profileDir, env = process.env) {
  const target = realPathOf(resolve(profileDir))
  const production = realPathOf(productionStateDir(env))
  return target === production || target.startsWith(production + sep)
}

function realPathOf(path) {
  try {
    return realpathSync(path)
  } catch (error) {
    void error // 路径尚不存在：对最近的现存祖先求真实路径后拼回剩余段。
    const parent = dirname(path)
    if (parent === path) return path
    return join(realPathOf(parent), basename(path))
  }
}

/**
 * The pathname of one URL, or the raw string when it does not parse.
 * @param url - the URL.
 * @returns the pathname.
 */
function pathnameOf(url) {
  try {
    return new URL(url).pathname
  } catch (error) {
    void error // 占位或异常串：按原样作分组键。
    return url
  }
}

/**
 * Remove the previous probe output (sample directories, screenshots, manifest,
 * discovered routes) while keeping hand-written docs and local HTML.
 * @param outDir - the fixture root.
 */
export function freshOutDir(outDir) {
  mkdirSync(outDir, { recursive: true })
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      rmSync(join(outDir, entry.name), { recursive: true, force: true })
      continue
    }
    if (entry.name === 'OVERVIEW.md') continue
    rmSync(join(outDir, entry.name), { force: true })
  }
}

function toPosix(path) {
  return path.split(sep).join('/')
}

const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))

/**
 * Resolve playwright-core through the plugin package (the dependency owner).
 * @returns the playwright-core module.
 */
export async function loadPlaywright() {
  const require = createRequire(PLUGIN_PACKAGE_JSON)
  const entry = require.resolve('playwright-core')
  const esmEntry = join(dirname(entry), 'index.mjs')
  return await import(pathToFileURL(esmEntry).href)
}

/** Usage text, mirrored by --help and argument errors. */
export const USAGE = [
  '用法：node yootun/scripts/probe-xhs-creator-api.mjs [--out <dir>] [--profile <dir>] [--pages <json>] [--login-timeout-ms <n>] [--no-wait]',
  '  --out                 产出目录（缺省 yootun/plugins/dsh-xhs-workbench/tests/fixtures/creator-api）',
  '  --profile             独立浏览器 profile 目录（缺省 ~/.dofe/dsh-yootun-xhs-operation-probe/profile；禁止指向生产目录）',
  '  --pages               JSON 数组覆盖默认候选页：[{"name":"data-center","url":"https://creator.xiaohongshu.com/new/…","subTabs":"笔记|粉丝","interact":false}]',
  '  --login-timeout-ms    扫码等待上限毫秒（缺省 600000）',
  '  --no-wait             落盘后不等待 Enter，直接关闭浏览器',
  '  --explore             交互探索模式（复用 profile 登录态；命令见启动后提示）',
  '  --fresh               落盘前清理产出目录里上一轮的样本目录、截图与 manifest（保留 OVERVIEW.md）',
  '  --help                本用法',
  '退出码：0 成功；1 参数 / 前置 / 流程失败；2 检测到验证码；3 扫码超时',
].join('\n')

async function detectCaptcha(page) {
  try {
    return await page.isVisible(CAPTCHA_SELECTOR)
  } catch (error) {
    void error // 页面导航中查询失败：按未检测到处理，下一轮再查。
    return false
  }
}

/**
 * Whether the creator-center login cookies are present (same rule as the
 * production `waitForSessionCookie`: a known cookie name with a non-empty
 * value). No request is issued from here.
 * @param context - the persistent context.
 * @returns the hit cookie names (never their values).
 */
async function loginCookiesPresent(context) {
  const cookies = await context.cookies()
  return cookies.filter(cookie => SESSION_COOKIE_NAMES.includes(cookie.name) && cookie.value !== '').map(cookie => cookie.name)
}

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: NETWORK_IDLE_TIMEOUT_MS }).catch(() => undefined)
  await sleep(SETTLE_MS)
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => undefined)
  await sleep(SCROLL_SETTLE_MS)
}

/**
 * Attach the JSON response collector to a page; returns the detach function.
 * @param page - the page to listen on.
 * @param sink - the array samples are pushed to.
 * @param pageInfo - the `{ name, url }` the samples carry.
 * @returns a function that removes the listener.
 */
function attachCollector(page, sink, pageInfo) {
  const handler = async response => {
    try {
      const contentType = response.headers()['content-type']
      if (!contentTypeIsJson(contentType)) return
      const status = response.status()
      if (status >= 400) return
      const request = response.request()
      const text = await response.text()
      let json
      try {
        json = JSON.parse(text)
      } catch (error) {
        void error // content-type 声称 JSON 但体不是：跳过该响应。
        return
      }
      const url = redactUrl(response.url())
      sink.push(buildSample({
        capturedAt: new Date().toISOString(),
        kind: classifyEndpoint(pathnameOf(url)),
        page: pageInfo,
        request: { url, method: request.method(), postData: redactPostData(request.postData()).value, headerNames: safeHeaderNames(request.headers()) },
        response: { status, contentType, json: redactJson(json) },
      }))
    } catch (error) {
      void error // 响应流已关闭或页面已销毁：该响应不可读，跳过。
    }
  }
  page.on('response', handler)
  return () => { page.off('response', handler) }
}

async function savePageArtifacts(page, outDir, name, pageInfo) {
  const stem = safePageName(name) ?? 'page'
  try {
    const screenshot = `${stem}.png`
    await page.screenshot({ path: join(outDir, screenshot), fullPage: false })
    pageInfo.screenshot = screenshot
  } catch (error) {
    void error // 截图失败不影响样本收集。
  }
  try {
    const html = await page.content()
    if (Buffer.byteLength(html, 'utf8') <= HTML_MAX_BYTES) {
      writeFileSync(join(outDir, `${stem}.html`), html, 'utf8')
      pageInfo.html = `${stem}.html`
    } else {
      pageInfo.htmlSkipped = 'over_2mb'
    }
  } catch (error) {
    void error // DOM 读取失败不影响样本收集。
  }
}

async function findSubTabs(page, pattern) {
  const matcher = new RegExp(pattern, 'u')
  const handles = await page.$$('[role="tab"], [class*="tab"] button, [class*="tab"] a, [class*="tab-item"], [class*="segment"] [class*="item"]')
  const seen = new Set()
  const tabs = []
  for (const handle of handles) {
    const text = (await handle.innerText().catch(() => '')).trim()
    if (text === '' || !matcher.test(text) || seen.has(text)) continue
    seen.add(text)
    tabs.push({ handle, text })
  }
  return tabs
}

/**
 * Collect one page: navigate, settle, walk sub tabs, screenshot + HTML.
 * @param context - the persistent context.
 * @param spec - `{ name, url, subTabs, interact }`.
 * @param outDir - the fixture root.
 * @param log - progress logger.
 * @returns the collected samples plus the page info.
 */
async function capturePage(context, spec, outDir, log) {
  const page = await context.newPage()
  const samples = []
  const pageInfo = { name: spec.name, url: redactUrl(spec.url) }
  // 当前生效的 collector 解绑函数：页面级 → 逐 tab 切换，任一时刻只挂一个。
  let detachActive = attachCollector(page, samples, pageInfo)
  try {
    await page.goto(spec.url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS })
    await settle(page)
    pageInfo.url = redactUrl(page.url())
    pageInfo.title = await page.title().catch(() => '')
    await savePageArtifacts(page, outDir, spec.name, pageInfo)
    const tabs = await findSubTabs(page, spec.subTabs ?? SUB_TAB_PATTERN)
    for (const tab of tabs) {
      // 子 tab 独立 pageInfo：样本目录为「页面__tab」，便于后续按数据面定位。
      detachActive()
      detachActive = attachCollector(page, samples, { name: `${spec.name}__${tab.text}`, url: pageInfo.url })
      try {
        await tab.handle.click({ timeout: CLICK_TIMEOUT_MS })
        await settle(page)
        log(`  子 tab「${tab.text}」已点击，累计 ${String(samples.length)} 个响应`)
      } catch (error) {
        void error // 入口被遮挡或不可点击：跳过该 tab。
      }
    }
    return { samples, pageInfo, page }
  } catch (error) {
    await page.close().catch(() => undefined)
    throw error
  } finally {
    detachActive()
  }
}

/**
 * Walk the note manager for the first note's data entry, then collect the
 * detail page or popup that opens. Every failure yields no samples.
 * @param context - the persistent context.
 * @param notePage - the note manager page (already settled).
 * @param outDir - the fixture root.
 * @param log - progress logger.
 * @returns the collected samples plus the page info, or null when no entry was found.
 */
async function probeNoteDetail(context, notePage, outDir, log) {
  const matcher = new RegExp(DETAIL_ENTRY_PATTERN, 'u')
  // 限定在笔记行内找入口，避免点到顶部导航的「数据」。
  const handles = await notePage.$$('[class*="note"] button, [class*="note"] a, [class*="note"] [role="button"], tr button, tr a')
  for (const handle of handles) {
    const text = (await handle.innerText().catch(() => '')).trim()
    if (text === '' || !matcher.test(text)) continue
    const popupPromise = context.waitForEvent('page', { timeout: POPUP_WAIT_MS }).catch(() => null)
    const urlBefore = notePage.url()
    try {
      await handle.click({ timeout: CLICK_TIMEOUT_MS })
    } catch (error) {
      void error // 入口不可点击：尝试下一个。
      continue
    }
    const popup = await popupPromise
    const target = popup ?? notePage
    const samples = []
    const pageInfo = { name: 'note-detail', url: redactUrl(target.url()) }
    const detach = attachCollector(target, samples, pageInfo)
    try {
      await settle(target)
      if (target.url() === urlBefore && popup === null) {
        await sleep(SETTLE_MS)
      }
      const tabs = await findSubTabs(target, SUB_TAB_PATTERN)
      for (const tab of tabs) {
        try {
          await tab.handle.click({ timeout: CLICK_TIMEOUT_MS })
          await settle(target)
          if (await detectCaptcha(target)) throw new Error('captcha')
        } catch (error) {
          if (error instanceof Error && error.message === 'captcha') throw error
          void error // 子 tab 不可点击：跳过。
        }
      }
      pageInfo.url = redactUrl(target.url())
      pageInfo.title = await target.title().catch(() => '')
      await savePageArtifacts(target, outDir, 'note-detail', pageInfo)
      log(`  笔记数据入口「${text}」已打开，收集 ${String(samples.length)} 个响应`)
      return { samples, pageInfo }
    } catch (error) {
      if (error instanceof Error && error.message === 'captcha') throw error
      void error // 详情页打开后读取失败：放弃该入口。
      return null
    } finally {
      detach()
      if (popup !== null) await popup.close().catch(() => undefined)
    }
  }
  log('  未找到笔记数据详情入口，跳过交互探测')
  return null
}

/**
 * Collect `/new/*` routes from the home page's anchors.
 * @param page - a logged-in page.
 * @returns the routes with their link texts.
 */
async function discoverRoutes(page) {
  await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS })
  await settle(page)
  const links = await page.$$eval('a[href]', anchors => anchors.map(anchor => ({ href: anchor.getAttribute('href') ?? '', text: (anchor.textContent ?? '').trim() })))
  const routes = new Map()
  for (const { href, text } of links) {
    let url
    try {
      url = new URL(href, HOME_URL)
    } catch (error) {
      void error // 非法 href：忽略。
      continue
    }
    if (url.origin !== CREATOR_ORIGIN || !url.pathname.startsWith('/new/')) continue
    const existing = routes.get(url.pathname) ?? { path: url.pathname, texts: [] }
    if (text !== '' && !existing.texts.includes(text)) existing.texts.push(text)
    routes.set(url.pathname, existing)
  }
  return [...routes.values()].sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * Default candidate pages after discovery: the note manager plus every
 * discovered route whose path or link text looks data-related.
 * @param routes - the discovered routes.
 * @returns the page specs.
 */
export function defaultPages(routes) {
  const dataRoutes = routes
    .filter(route => DEFAULT_DATA_ROUTE_PATTERN.test(`${route.path} ${route.texts.join(' ')}`))
    .sort((a, b) => `${a.texts[0] ?? ''} ${a.path}`.localeCompare(`${b.texts[0] ?? ''} ${b.path}`, 'zh-Hans-CN'))
  return [
    { name: 'note-manager', url: NOTE_MANAGER_URL, interact: true },
    ...dataRoutes.map((route, index) => ({ name: `data-${String(index)}-${pathSlug(route.path).slice(-24)}`, url: `${CREATOR_ORIGIN}${route.path}`, interact: false })),
  ]
}

function redactHome(path) {
  const home = homedir()
  return path === home || path.startsWith(home + sep) ? `<redacted-home>${path.slice(home.length)}` : path
}

function printSummary(manifest) {
  const byKind = new Map()
  for (const endpoint of manifest.endpoints) {
    const entry = byKind.get(endpoint.kind) ?? { endpoints: 0, samples: 0, ok: 0 }
    entry.endpoints += 1
    entry.samples += endpoint.count
    if (endpoint.businessOk === true) entry.ok += endpoint.count
    byKind.set(endpoint.kind, entry)
  }
  console.log('\n==== 探测摘要 ====')
  for (const kind of ENDPOINT_KINDS) {
    const entry = byKind.get(kind)
    if (entry === undefined) continue
    console.log(`  ${kind.padEnd(18)} 接口 ${String(entry.endpoints)} 个，样本 ${String(entry.samples)} 个，业务成功 ${String(entry.ok)} 个`)
  }
}

async function waitEnter() {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  await new Promise(resolvePromise => {
    rl.question('按 Enter 关闭浏览器…', () => {
      rl.close()
      resolvePromise()
    })
  })
}

/**
 * Entry flow (§A1): CLI → preflight → launch → login → discover → capture →
 * note detail → write → summary. Samples collected before a failure are still
 * written.
 * @returns the exit code.
 */
/**
 * Preflight: display, production-directory guards, Chrome and playwright
 * resolution. Returns the resolved handles, or an error message.
 * @param parsed - CLI options.
 * @returns `{ chrome, playwright }` or an error string.
 */
export async function preflight(parsed) {
  if (osPlatform() === 'linux' && process.env.DISPLAY === undefined && process.env.WAYLAND_DISPLAY === undefined) {
    return '未设置 DISPLAY 或 WAYLAND_DISPLAY：有头 Chrome 需要图形显示（WSLg 通常为 DISPLAY=:0）'
  }
  if (isForbiddenProfileDir(parsed.profile)) return '--profile 指向生产状态目录，拒绝运行：探测 profile 必须独立'
  if (isForbiddenProfileDir(parsed.out)) return '--out 指向生产状态目录，拒绝运行：产出目录必须独立'
  let chrome
  try {
    chrome = await resolveSystemChrome()
  } catch (error) {
    if (error instanceof ChromeMissingError) return '未找到系统 Chrome，请先安装 Google Chrome'
    return `系统 Chrome 探测失败：${describeError(error)}`
  }
  let playwright
  try {
    playwright = await loadPlaywright()
  } catch (error) {
    return `playwright-core 不可用（请先在仓库根执行 pnpm install）：${describeError(error)}`
  }
  return { chrome, playwright }
}

/**
 * Launch the persistent context the same way the production plugin does.
 * @param playwright - the playwright-core module.
 * @param chrome - the resolved system Chrome.
 * @param parsed - CLI options (profile directory).
 * @returns the persistent context.
 */
export async function launchContext(playwright, chrome, parsed) {
  return await playwright.chromium.launchPersistentContext(parsed.profile, {
    headless: false,
    channel: chrome.channel,
    executablePath: chrome.path,
    args: [...LAUNCH_ARGS],
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: null,
  })
}

/**
 * Block until the login cookies appear (reusing a persisted profile returns
 * at once), a captcha shows, or the timeout elapses.
 * @param context - the persistent context.
 * @param page - the login page (for captcha detection and status output).
 * @param parsed - CLI options (login timeout).
 * @param log - progress logger.
 * @returns 0 when logged in; 2 captcha; 3 timeout.
 */
export async function waitLogin(context, page, parsed, log) {
  const hits = await loginCookiesPresent(context)
  if (hits.length > 0) {
    log(`profile 已有登录态（${hits.join(', ')}），跳过扫码`)
    return 0
  }
  console.log(`\n>>> 请用小红书 App 扫描浏览器窗口中的二维码登录（${String(Math.round(parsed.loginTimeoutMs / 60_000))} 分钟内）<<<\n`)
  const deadline = Date.now() + parsed.loginTimeoutMs
  let lastStatusAt = 0
  for (;;) {
    if (await detectCaptcha(page)) {
      console.error('检测到验证码，探测停止')
      return 2
    }
    const found = await loginCookiesPresent(context)
    if (found.length > 0) {
      log(`检测到登录 Cookie（${found.join(', ')}），等待页面跳转`)
      await sleep(SETTLE_MS)
      log('登录成功')
      return 0
    }
    if (Date.now() > deadline) {
      console.error('扫码登录超时')
      return 3
    }
    if (Date.now() - lastStatusAt >= 30_000) {
      lastStatusAt = Date.now()
      log(`等待扫码… 当前页面 ${redactUrl(page.url())}；登录 Cookie：无`)
    }
    await sleep(LOGIN_POLL_INTERVAL_MS)
  }
}

const EXPLORE_HELP = [
  'explore 命令：',
  '  goto <url>        打开页面并收集接口（截图 <seq>-goto-<slug>.png）',
  '  click <text>      精确文本点击第一个匹配元素，收集接口并截图',
  '  hover <text>      精确文本 hover 第一个匹配元素（用于显示行内隐藏按钮）',
  '  sidebar           打印左侧导航容器的文本行',
  '  texts             打印页面可点击元素的短文本（去重，≤80 条）',
  '  links             打印页面所有 [href] 的 href 与文本',
  '  shot <name>       截图 <name>.png',
  '  done              结束探索并落盘',
].join('\n')

/**
 * Interactive exploration on top of a persisted login: each command is
 * collected, screenshotted and attributed to its own page name, so a data
 * surface reached by JS navigation (no anchors) can still be probed step by
 * step. Samples are written on `done` (or Ctrl+D).
 * @returns the exit code.
 */
async function exploreMain() {
  const parsed = parseCli(process.argv.slice(2))
  if (typeof parsed === 'string') {
    console.error(parsed)
    console.error(USAGE)
    return 1
  }
  if (parsed.help) {
    console.log(USAGE)
    return 0
  }
  const ready = await preflight(parsed)
  if (typeof ready === 'string') {
    console.error(ready)
    return 1
  }
  const log = message => { console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`) }
  const samples = []
  const pages = []
  let exitCode = 0
  let context
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'explore> ' })
  const question = () => new Promise(resolvePromise => rl.question('explore> ', resolvePromise))
  try {
    context = await launchContext(ready.playwright, ready.chrome, parsed)
    const page = context.pages()[0] ?? await context.newPage()
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS })
    const loginCode = await waitLogin(context, page, parsed, log)
    if (loginCode !== 0) return loginCode
    if (parsed.fresh) freshOutDir(parsed.out)
    else mkdirSync(parsed.out, { recursive: true })
    await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS })
    await settle(page)
    console.log(EXPLORE_HELP)
    let seq = 0
    let collecting = null
    for (;;) {
      const line = (await question())?.trim()
      if (line === undefined || line === '' ) {
        if (line === undefined) break
        continue
      }
      const [cmd, ...rest] = line.split(/\s+/u)
      const arg = rest.join(' ')
      const before = samples.length
      try {
        if (cmd === 'done') break
        if (cmd === 'goto') {
          if (!/^https:\/\/creator\.xiaohongshu\.com\//u.test(arg)) { console.log('  只接受 creator.xiaohongshu.com 下的地址'); continue }
          collecting?.()
          const info = { name: `${String(seq++).padStart(2, '0')}-goto-${pathSlug(arg).slice(-40) || 'root'}`, url: redactUrl(arg) }
          collecting = attachCollector(page, samples, info)
          await page.goto(arg, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS })
          await settle(page)
          info.url = redactUrl(page.url())
          info.title = await page.title().catch(() => '')
          await savePageArtifacts(page, parsed.out, info.name, info)
          pages.push(info)
          console.log(`  → ${info.url}  收集 ${String(samples.length - before)} 个响应`)
        } else if (cmd === 'click' || cmd === 'hover') {
          if (arg === '') { console.log('  缺少文本'); continue }
          collecting?.()
          const info = { name: `${String(seq++).padStart(2, '0')}-${cmd}-${safePageName(arg) ?? 'item'}`, url: redactUrl(page.url()) }
          collecting = attachCollector(page, samples, info)
          // 点击可能打开新标签页（如笔记「分析详情」）：popup 挂同一 collector 口径并单独截图。
          const popupPromise = cmd === 'click' ? context.waitForEvent('page', { timeout: POPUP_WAIT_MS }).catch(() => null) : Promise.resolve(null)
          const target = page.getByText(arg, { exact: true }).first()
          if (cmd === 'click') await target.click({ timeout: CLICK_TIMEOUT_MS })
          else await target.hover({ timeout: CLICK_TIMEOUT_MS })
          const popup = await popupPromise
          if (popup !== null) {
            const popupInfo = { name: `${info.name}-popup`, url: redactUrl(popup.url()) }
            const detachPopup = attachCollector(popup, samples, popupInfo)
            try {
              await settle(popup)
              popupInfo.url = redactUrl(popup.url())
              popupInfo.title = await popup.title().catch(() => '')
              await savePageArtifacts(popup, parsed.out, popupInfo.name, popupInfo)
              pages.push(popupInfo)
              console.log(`  → 新标签页 ${popupInfo.url}  截图 ${popupInfo.name}.png`)
            } finally {
              detachPopup()
            }
          }
          await settle(page)
          info.url = redactUrl(page.url())
          info.title = await page.title().catch(() => '')
          await savePageArtifacts(page, parsed.out, info.name, info)
          pages.push(info)
          console.log(`  → ${info.url}  收集 ${String(samples.length - before)} 个响应`)
        } else if (cmd === 'sidebar') {
          const text = await page.evaluate(() => {
            const leaf = [...document.querySelectorAll('*')].find(el => el.children.length === 0 && el.textContent?.trim() === '首页')
            const box = leaf?.closest('aside, nav, [class*="side"], [class*="menu"], [class*="nav"]')
            return (box ?? document.body).innerText
          })
          console.log(text.split('\n').map(l => l.trim()).filter(Boolean).slice(0, 60).map(l => `  | ${l}`).join('\n'))
        } else if (cmd === 'texts') {
          const texts = await page.$$eval('a, button, [role="menuitem"], [role="tab"], li, [class*="tab"], [class*="item"], [class*="menu"] *', els =>
            [...new Set(els.map(e => (e.innerText ?? '').trim()).filter(t => t !== '' && t.length < 30))].slice(0, 80))
          console.log(texts.map(t => `  | ${t}`).join('\n'))
        } else if (cmd === 'links') {
          const links = await page.$$eval('[href]', els => els.map(e => `${e.getAttribute('href')}  ${(e.textContent ?? '').trim().slice(0, 40)}`))
          console.log([...new Set(links)].slice(0, 60).map(l => `  | ${l}`).join('\n'))
        } else if (cmd === 'shot') {
          const stem = safePageName(arg) ?? `shot-${String(seq++)}`
          await page.screenshot({ path: join(parsed.out, `${stem}.png`), fullPage: false })
          console.log(`  → ${stem}.png`)
        } else {
          console.log(`  未知命令 ${cmd}\n${EXPLORE_HELP}`)
        }
      } catch (error) {
        console.log(`  失败：${describeError(error)}`)
      }
    }
  } catch (error) {
    console.error(`探索失败：${describeError(error)}`)
    exitCode = 1
  } finally {
    rl.close()
    if (samples.length > 0) {
      try {
        mkdirSync(parsed.out, { recursive: true })
        const manifest = await writeFixtureSet(parsed.out, samples, { capturedAt: new Date().toISOString(), chromePath: ready.chrome.path, profileDir: redactHome(parsed.profile), pages })
        printSummary(manifest)
        console.log(`\n样本与 manifest 已写入 ${parsed.out}`)
      } catch (error) {
        console.error(`落盘失败：${describeError(error)}`)
        exitCode = exitCode === 0 ? 1 : exitCode
      }
    } else {
      console.error('没有收集到任何样本，未写盘')
    }
    if (context !== undefined) await context.close().catch(() => undefined)
  }
  return exitCode
}

async function main() {
  const parsed = parseCli(process.argv.slice(2))
  if (typeof parsed === 'string') {
    console.error(parsed)
    console.error(USAGE)
    return 1
  }
  if (parsed.help) {
    console.log(USAGE)
    return 0
  }
  const ready = await preflight(parsed)
  if (typeof ready === 'string') {
    console.error(ready)
    return 1
  }
  const { chrome, playwright } = ready
  const log = message => { console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`) }
  const samples = []
  const pages = []
  let routes = []
  let exitCode = 0
  let context
  let step = '启动浏览器'
  try {
    context = await launchContext(playwright, chrome, parsed)
    const loginPage = context.pages()[0] ?? await context.newPage()
    step = '打开登录页'
    await loginPage.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS })
    step = '等待扫码登录'
    const loginCode = await waitLogin(context, loginPage, parsed, log)
    if (loginCode !== 0) return loginCode
    await loginPage.close().catch(() => undefined)
    log('登录成功')
    if (parsed.fresh) freshOutDir(parsed.out)
    else mkdirSync(parsed.out, { recursive: true })
    step = '发现页面'
    routes = await discoverRoutes(loginPage)
    mkdirSync(parsed.out, { recursive: true })
    writeFileSync(join(parsed.out, 'discovered-routes.json'), `${JSON.stringify({ capturedAt: new Date().toISOString(), homeUrl: HOME_URL, routes }, null, 2)}\n`, 'utf8')
    const specs = parsed.pages ?? defaultPages(routes)
    log(`发现 ${String(routes.length)} 个 /new/ 路径，候选页 ${String(specs.length)} 个`)
    for (const route of routes) log(`  ${route.path}  ${route.texts.join(' / ')}`)
    for (const spec of specs) {
      step = `采集页面 ${spec.name}`
      log(`采集 ${spec.name}：${redactUrl(spec.url)}`)
      const captured = await capturePage(context, spec, parsed.out, log)
      samples.push(...captured.samples)
      pages.push(captured.pageInfo)
      log(`  收集 ${String(captured.samples.length)} 个 JSON 响应`)
      if (await detectCaptcha(captured.page)) {
        console.error(`检测到验证码，探测停止（已保留 ${String(samples.length)} 个样本）`)
        exitCode = 2
        await captured.page.close().catch(() => undefined)
        break
      }
      if (spec.interact === true && exitCode === 0) {
        step = '笔记数据详情交互探测'
        try {
          const detail = await probeNoteDetail(context, captured.page, parsed.out, log)
          if (detail !== null) {
            samples.push(...detail.samples)
            pages.push(detail.pageInfo)
          }
        } catch (error) {
          if (error instanceof Error && error.message === 'captcha') {
            console.error(`检测到验证码，探测停止（已保留 ${String(samples.length)} 个样本）`)
            exitCode = 2
          } else {
            void error // 交互探测失败不影响已收集样本。
            log('  交互探测失败，继续下一页')
          }
        }
      }
      await captured.page.close().catch(() => undefined)
    }
  } catch (error) {
    console.error(`探测失败（${step}）：${describeError(error)}`)
    exitCode = 1
  } finally {
    if (samples.length > 0) {
      try {
        mkdirSync(parsed.out, { recursive: true })
        const manifest = await writeFixtureSet(parsed.out, samples, { capturedAt: new Date().toISOString(), chromePath: chrome.path, profileDir: redactHome(parsed.profile), pages })
        printSummary(manifest)
        console.log(`\n样本与 manifest 已写入 ${parsed.out}`)
      } catch (error) {
        console.error(`落盘失败：${describeError(error)}`)
        exitCode = exitCode === 0 ? 1 : exitCode
      }
    } else if (exitCode === 0) {
      console.error('没有收集到任何样本，未写盘')
      exitCode = 1
    }
    if (context !== undefined) {
      if (exitCode === 0 && !parsed.noWait && process.stdin.isTTY) await waitEnter()
      await context.close().catch(() => undefined)
    }
  }
  return exitCode
}

/** 终端错误描述：只含错误类名与脱敏后的消息（Playwright 超时消息常含完整 URL）。 */
function describeError(error) {
  const name = error instanceof Error ? error.name : typeof error
  const raw = error instanceof Error ? error.message : String(error)
  const message = raw.replace(/https?:\/\/[^\s'")]+/gu, match => redactUrl(match))
  return `${name}: ${message}`
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const explore = process.argv.slice(2).includes('--explore')
  process.exitCode = await (explore ? exploreMain() : main())
}
