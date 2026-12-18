/**
 * 产物下载器测试（node --test）：H08 的下载侧——批准域外零触网（协议、主机、
 * 端口、嵌入凭证）、解析地址与实际连接一致且全部公网（含 IPv4 私网/环回/
 * 链路本地/文档段与 IPv6 ULA/映射/兼容/NAT64/6to4 嵌入的表驱动）、重定向
 * 每跳复核（相对/绝对、未批准主机、降级 http、跳数预算）、连接与读取预算
 * 经注入调度器确定触发、外部取消在开始前与在途中都清理、断流与真实字节超
 * 预算争用（sink 错误传回传输断开）、staging 独占 0600 创建与既有文件不覆
 * 盖、失败/超限/取消只清理自己创建的半成品、稳定错误不携带 URL/路径/主机
 * 名、无写权限与独占冲突按 IO 投影、默认装配签名对非批准目标零网络副作用。
 * 全程内存假传输 + 假地址解析 + 独占真实临时目录，无外网、无真实凭证、无睡
 * 眠等待。
 * 运行：`node --test tests/creative-download.test.ts`
 */
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { CreativeHttpHop, CreativeHttpTransport, CreativeDownloaderOptions } from '../src/host/download.ts'
import { assertOpenAiProductUrl, createCreativeFileDownloader, type CreativeAddressLookup, type CreativeHopResponse, type CreativeTimeoutSchedule } from '../src/host/download.ts'
import { parseRemoteTaskId } from '../src/host/ids.ts'
import { CreativeFileError } from '../src/host/files.ts'

/** 合成批准产物域（示例域，绝不指生产真实域）。 */
const PRIMARY_HOST = 'content.example.test'
/** 第二批准域（绝对重定向目标）。 */
const SECONDARY_HOST = 'mirror.example.test'
/** 合成临时产物 URL（含查询串，断言错误不携带）。 */
const PRIMARY_URL = `https://${PRIMARY_HOST}/outputs/a.png?sig=secret-signature-value&x=1`
/** 合成原始字节数据。 */
const ORIGINAL_BYTES = Buffer.from('synthetic-image-bytes-0123456789abcdef', 'utf8')

/** 一次程序化跳的替身规格。 */
interface ProgrammedHop {
  readonly status: number
  readonly location?: string
  readonly declaredBytes?: number
  readonly chunks?: readonly Buffer[]
  /** 主体块全部交给 sink 后抛出的传输错误（模拟断流）。 */
  readonly throwWhileReading?: Error
  /** readBody 挂起直到信号中止（模拟慢速读取）。 */
  readonly hangReadUntilAbort?: boolean
  /** transport promise 挂起直到信号中止（模拟连接建立卡住）。 */
  readonly hangConnect?: boolean
}

/** 一次实际跳的替身记录。 */
interface HopRecord {
  readonly hop: CreativeHttpHop
  disposed: boolean
  readStarted: boolean
  /** sink 抛出的错误（传输断开契约的证据）。 */
  readonly sinkFailures: unknown[]
}

/** 假远端：按序弹出程序化跳，记录每跳目标与解析调用。 */
interface FakeRemote {
  readonly transport: CreativeHttpTransport
  readonly lookup: CreativeAddressLookup
  readonly hops: readonly HopRecord[]
  readonly lookups: readonly string[]
}

/** 挂起直到信号中止（替身内；中止即拒绝，不占用真实时间）。 */
function hangUntilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const onAbort = (): void => reject(new Error('the fake transport was aborted'))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}

function fakeRemote(addresses: ReadonlyMap<string, readonly string[]>, program: readonly ProgrammedHop[]): FakeRemote {
  const hops: HopRecord[] = []
  const lookups: string[] = []
  let next = 0
  const transport: CreativeHttpTransport = async (hop) => {
    const spec = program[next]
    next += 1
    if (spec === undefined) throw new Error(`unexpected hop #${next} to ${hop.host}${hop.path}`)
    const record: HopRecord = { hop, disposed: false, readStarted: false, sinkFailures: [] }
    hops.push(record)
    if (spec.hangConnect === true) {
      return new Promise<CreativeHopResponse>((_resolve, reject) => {
        void hangUntilAborted(hop.signal).catch(reject)
      })
    }
    const response: CreativeHopResponse = {
      status: spec.status,
      location: spec.location ?? null,
      declaredBytes: spec.declaredBytes ?? null,
      async readBody(sink) {
        record.readStarted = true
        for (const chunk of spec.chunks ?? []) {
          if (hop.signal.aborted) throw new Error('the fake transport was aborted')
          try {
            await sink(chunk)
          } catch (error: unknown) {
            record.sinkFailures.push(error)
            throw error
          }
        }
        if (spec.throwWhileReading !== undefined) throw spec.throwWhileReading
        if (spec.hangReadUntilAbort === true) await hangUntilAborted(hop.signal)
      },
      dispose() {
        record.disposed = true
      },
    }
    return response
  }
  const lookup: CreativeAddressLookup = async (host) => {
    lookups.push(host)
    const found = addresses.get(host)
    if (found === undefined) {
      throw Object.assign(new Error('the fake lookup has no record'), { code: 'ENOTFOUND' })
    }
    return [...found]
  }
  return { transport, lookup, hops, lookups }
}

/** 立即触发的调度器替身：预算排程即耗尽，无真实等待。 */
function immediateSchedule(): CreativeTimeoutSchedule {
  return (_ms, fn) => {
    fn()
    return () => {}
  }
}

/** 独占临时目录舞台：用毕整目录删除。 */
async function withStage(run: (stage: string) => Promise<void>): Promise<void> {
  const stage = await mkdtemp(join(tmpdir(), 'creative-download-'))
  try {
    await run(stage)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

/** 组装批准两域、默认预算、注入假远端的工厂选项。 */
function baseOptions(env: FakeRemote, overrides?: Partial<Omit<CreativeDownloaderOptions, 'approvedHosts'>>): CreativeDownloaderOptions {
  return {
    approvedHosts: [
      { host: PRIMARY_HOST, ports: [443] },
      { host: SECONDARY_HOST, ports: [443] },
    ],
    connectTimeoutMs: 5_000,
    readTimeoutMs: 5_000,
    maxRedirectHops: 3,
    transport: env.transport,
    lookup: env.lookup,
    ...overrides,
  }
}

/** 拒绝表驱动：解析出非公网地址的目标（含常见绕过嵌入形式）。 */
const NON_PUBLIC_ADDRESSES: readonly string[] = [
  '10.1.2.3',
  '172.16.0.9',
  '172.31.255.1',
  '192.168.10.10',
  '127.0.0.1',
  '169.254.3.4',
  '100.64.0.1',
  '0.0.0.0',
  '198.18.0.1',
  '192.0.2.1',
  '198.51.100.7',
  '203.0.113.9',
  '224.0.0.5',
  '240.0.0.1',
  '255.255.255.255',
  '::',
  '::1',
  'fe80::1',
  'fc00::1',
  'fd12:3456::1',
  'ff02::1',
  '2001:db8::1',
  '2001::1',
  '::ffff:10.0.0.1',
  '::ffff:127.0.0.1',
  '64:ff9b::10.0.0.1',
  '2002:a00:1::',
]

/** 放行表驱动：可路由公网地址。 */
const PUBLIC_ADDRESSES: readonly string[] = ['8.8.8.8', '9.9.9.9', '2606:4700:4700::1111', '2001:4860:4860::8888']

/** 断言一次下载失败：稳定码、可选 ioCode、文案包含指定片段且不携带敏感串。 */
async function assertDownloadFailure(
  running: Promise<unknown>,
  want: {
    readonly code: string
    readonly ioCode?: string
    readonly messageIncludes?: string
    readonly secrets: readonly string[]
  },
): Promise<void> {
  await assert.rejects(running, (error: unknown) => {
    assert.ok(error instanceof CreativeFileError, `expected CreativeFileError, got ${String(error)}`)
    assert.equal(error.code, want.code)
    if (want.ioCode !== undefined) assert.equal(error.details.ioCode, want.ioCode)
    for (const secret of want.secrets) {
      assert.ok(!error.message.includes(secret), `message must not carry ${secret}`)
      assert.ok(!String(error).includes(secret), `stringified error must not carry ${secret}`)
    }
    if (want.messageIncludes !== undefined) {
      assert.ok(error.message.includes(want.messageIncludes), `message should mention ${want.messageIncludes}, got: ${error.message}`)
    }
    return true
  })
}

// ---------------------------------------------------------------------------
// 装配（misconfiguration fails loud）。
// ---------------------------------------------------------------------------

test('工厂在批准列表为空时拒绝装配', async () => {
  assert.throws(
    () =>
      createCreativeFileDownloader({
        approvedHosts: [],
        connectTimeoutMs: 5_000,
        readTimeoutMs: 5_000,
        maxRedirectHops: 3,
      }),
    (error: unknown) => error instanceof CreativeFileError && error.code === 'CREATIVE_FILE_INVALID',
  )
})

test('工厂拒绝非法预算、非法跳数与非法批准条目', async () => {
  const env = fakeRemote(new Map(), [])
  const variants: readonly CreativeDownloaderOptions[] = [
    { ...baseOptions(env), connectTimeoutMs: 0 },
    { ...baseOptions(env), connectTimeoutMs: -1 },
    { ...baseOptions(env), connectTimeoutMs: 1.5 },
    { ...baseOptions(env), readTimeoutMs: 0 },
    { ...baseOptions(env), maxRedirectHops: -1 },
    { ...baseOptions(env), maxRedirectHops: 2.5 },
    { ...baseOptions(env), approvedHosts: [{ host: PRIMARY_HOST, ports: [] }] },
    { ...baseOptions(env), approvedHosts: [{ host: '', ports: [443] }] },
    { ...baseOptions(env), approvedHosts: [{ host: PRIMARY_HOST, ports: [0] }] },
    { ...baseOptions(env), approvedHosts: [{ host: PRIMARY_HOST, ports: [70_000] }] },
    { ...baseOptions(env), approvedHosts: [{ host: PRIMARY_HOST, ports: [443.5] }] },
  ]
  for (const options of variants) {
    assert.throws(
      () => createCreativeFileDownloader(options),
      (error: unknown) => error instanceof CreativeFileError && error.code === 'CREATIVE_FILE_INVALID',
      `expected CREATIVE_FILE_INVALID for ${JSON.stringify(options)}`,
    )
  }
})

// ---------------------------------------------------------------------------
// 目标校验：批准域外的目标零触网。
// ---------------------------------------------------------------------------

test('拒绝非 https 与不可解析目标且零解析零连接', async () => {
  const env = fakeRemote(new Map(), [])
  const downloader = createCreativeFileDownloader(baseOptions(env))
  for (const url of ['http://content.example.test/a.png', 'file:///etc/hosts', 'not-a-url']) {
    await withStage(async (stage) => {
      const targetPath = join(stage, 'orig.part')
      await assertDownloadFailure(downloader.download({ url, targetPath, maxBytes: 100, signal: new AbortController().signal }), {
        code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
        secrets: [targetPath],
      })
    })
  }
  assert.equal(env.lookups.length, 0, 'no lookup may run for unapproved targets')
  assert.equal(env.hops.length, 0, 'no connection may run for unapproved targets')
})

test('拒绝携带嵌入凭证的 https 目标', async () => {
  const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [])
  const downloader = createCreativeFileDownloader(baseOptions(env))
  await assertDownloadFailure(downloader.download({ url: 'https://user:pass@content.example.test/a.png', targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: ['pass'],
  })
  assert.equal(env.lookups.length, 0)
  assert.equal(env.hops.length, 0)
})

test('拒绝未批准主机', async () => {
  const env = fakeRemote(new Map(), [])
  const downloader = createCreativeFileDownloader(baseOptions(env))
  const otherUrl = 'https://other.example.test/a.png'
  await assertDownloadFailure(downloader.download({ url: otherUrl, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: [otherUrl],
  })
  assert.equal(env.lookups.length, 0)
  assert.equal(env.hops.length, 0)
})

test('未批准端口拒绝且缺省端口按 443 复核', async () => {
  const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [])
  const options = baseOptions(env)
  const downloader = createCreativeFileDownloader({ ...options, approvedHosts: [{ host: PRIMARY_HOST, ports: [8443] }] })
  // 显式 8443 虽在批准列表，但该 URL 的缺省端口 443 不在列表内 → 拒绝。
  await assertDownloadFailure(downloader.download({ url: `https://${PRIMARY_HOST}/a.png`, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: [PRIMARY_URL],
  })
  assert.equal(env.lookups.length, 0)
  assert.equal(env.hops.length, 0)
})

test('解析失败按稳定错误拒绝', async () => {
  const env = fakeRemote(new Map(), [])
  const downloader = createCreativeFileDownloader(baseOptions(env))
  await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    ioCode: 'ENOTFOUND',
    secrets: [PRIMARY_URL, PRIMARY_HOST],
  })
  assert.equal(env.lookups.length, 1)
  assert.equal(env.hops.length, 0)
})

test('拒绝解析出非公网地址且零连接（表驱动）', async () => {
  const downloaderCases = NON_PUBLIC_ADDRESSES.map((address) => {
    const env = fakeRemote(new Map([[PRIMARY_HOST, [address]]]), [])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    return { address, env, running: downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }) }
  })
  for (const { address, env, running } of downloaderCases) {
    await assertDownloadFailure(running, {
      code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
      secrets: [PRIMARY_URL],
      messageIncludes: 'public internet address',
    })
    assert.equal(env.hops.length, 0, `no connection may target ${address}`)
    assert.equal(env.lookups.length, 1)
  }
})

test('放行公网地址并直连复核过的解析地址（表驱动）', async () => {
  for (const address of PUBLIC_ADDRESSES) {
    await withStage(async (stage) => {
      const env = fakeRemote(new Map([[PRIMARY_HOST, [address]]]), [{ status: 200, chunks: [ORIGINAL_BYTES] }])
      const downloader = createCreativeFileDownloader(baseOptions(env))
      const targetPath = join(stage, 'orig.part')
      const result = await downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 1_000, signal: new AbortController().signal })
      assert.equal(result.bytes, ORIGINAL_BYTES.byteLength)
      assert.equal(env.hops[0]?.hop.address, address, 'the connection must dial the vetted resolved address')
      assert.equal(env.hops[0]?.hop.host, PRIMARY_HOST)
      assert.equal(env.hops[0]?.hop.port, 443)
    })
  }
})

test('混合地址记录中任一非公网即拒绝', async () => {
  const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8', '10.0.0.1']]]), [])
  const downloader = createCreativeFileDownloader(baseOptions(env))
  await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: [PRIMARY_URL],
  })
  assert.equal(env.hops.length, 0)
})

test('全公网多地址取首个地址连接', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8', '9.9.9.9']]]), [{ status: 200, chunks: [ORIGINAL_BYTES] }])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const targetPath = join(stage, 'orig.part')
    await downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 1_000, signal: new AbortController().signal })
    assert.equal(env.hops[0]?.hop.address, '8.8.8.8')
  })
})

// ---------------------------------------------------------------------------
// 成功落盘：0600 独占、真实字节、请求面最小（无凭证载体）。
// ---------------------------------------------------------------------------

test('成功下载落盘 0600、字节一致且请求结构无凭证载体', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, chunks: [ORIGINAL_BYTES.slice(0, 10), ORIGINAL_BYTES.slice(10)] }])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const targetPath = join(stage, 'orig.part')
    const result = await downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 1_000, signal: new AbortController().signal })
    assert.equal(result.bytes, ORIGINAL_BYTES.byteLength)
    assert.deepEqual(await readFile(targetPath), ORIGINAL_BYTES)
    const info = await stat(targetPath)
    assert.equal(info.mode & 0o777, 0o600, 'the staging file must be created 0600')
    const record = env.hops[0]
    assert.ok(record !== undefined)
    assert.deepEqual(
      Object.keys(record.hop).sort(),
      ['address', 'host', 'path', 'port', 'servername', 'signal'],
      'the hop carries no credential-like fields at all',
    )
    assert.equal(record.hop.path, '/outputs/a.png?sig=secret-signature-value&x=1')
    assert.equal(record.hop.servername, PRIMARY_HOST)
  })
})

test('URL 主机名大小写规范化后匹配批准列表', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, chunks: [ORIGINAL_BYTES] }])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const targetPath = join(stage, 'orig.part')
    await downloader.download({ url: `https://CONTENT.EXAMPLE.TEST/a.png`, targetPath, maxBytes: 1_000, signal: new AbortController().signal })
    assert.equal(env.hops[0]?.hop.host, PRIMARY_HOST)
  })
})

// ---------------------------------------------------------------------------
// 体积预算与状态码。
// ---------------------------------------------------------------------------

test('声明体积超预算时不读主体并释放连接', async () => {
  const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, declaredBytes: 10, chunks: [Buffer.alloc(5, 1)] }])
  const downloader = createCreativeFileDownloader(baseOptions(env))
  await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 5, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: [PRIMARY_URL],
    messageIncludes: 'declared response size',
  })
  const record = env.hops[0]
  assert.equal(record?.disposed, true)
  assert.equal(record?.readStarted, false)
})

test('真实字节超预算中止写入、断开传输并清理半成品', async () => {
  const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, declaredBytes: 5, chunks: [Buffer.alloc(10, 1)] }])
  const downloader = createCreativeFileDownloader(baseOptions(env))
  await withStage(async (stage) => {
    const targetPath = join(stage, 'orig.part')
    await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 5, signal: new AbortController().signal }), {
      code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
      secrets: [PRIMARY_URL, targetPath],
      messageIncludes: 'byte budget',
    })
  })
  const record = env.hops[0]
  assert.equal(record?.readStarted, true)
  assert.equal(record?.sinkFailures.length, 1, 'the budget breach must propagate to the transport as a sink failure')
  await withStage(async (stage) => {
    // 同一故障形态下真实落盘的半成品必须被清理。
    const retry = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, declaredBytes: 5, chunks: [Buffer.alloc(10, 1)] }])
    const targetPath = join(stage, 'orig.part')
    const downloader = createCreativeFileDownloader(baseOptions(retry))
    await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 5, signal: new AbortController().signal }), {
      code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
      secrets: [PRIMARY_URL, targetPath],
    })
    await assert.rejects(stat(targetPath), /ENOENT/u, 'the half-written staging file must be removed')
  })
})

test('非 2xx 状态拒绝并释放连接且不落盘', async () => {
  for (const status of [404, 500]) {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status, chunks: [Buffer.alloc(4, 1)] }])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
      code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
      secrets: [PRIMARY_URL],
      messageIncludes: 'success status',
    })
    assert.equal(env.hops[0]?.disposed, true)
  }
})

test('空主体拒绝并清理已创建的半成品', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, chunks: [] }])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const targetPath = join(stage, 'orig.part')
    await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 100, signal: new AbortController().signal }), {
      code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
      secrets: [PRIMARY_URL, targetPath],
      messageIncludes: 'no bytes',
    })
    await assert.rejects(stat(targetPath), /ENOENT/u)
  })
})

// ---------------------------------------------------------------------------
// 重定向：每跳复核。
// ---------------------------------------------------------------------------

test('相对重定向逐跳复核后完成下载', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(
      new Map([[PRIMARY_HOST, ['8.8.8.8']]]),
      [
        { status: 302, location: '/second.png?a=b' },
        { status: 200, chunks: [ORIGINAL_BYTES] },
      ],
    )
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const targetPath = join(stage, 'orig.part')
    const result = await downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 1_000, signal: new AbortController().signal })
    assert.equal(result.bytes, ORIGINAL_BYTES.byteLength)
    assert.deepEqual(env.lookups, [PRIMARY_HOST, PRIMARY_HOST], 'every hop must re-resolve and re-check')
    assert.equal(env.hops[0]?.hop.path, '/outputs/a.png?sig=secret-signature-value&x=1')
    assert.equal(env.hops[1]?.hop.path, '/second.png?a=b')
    assert.equal(env.hops[0]?.disposed, true)
  })
})

test('绝对重定向到另一批准主机成功', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(
      new Map([
        [PRIMARY_HOST, ['8.8.8.8']],
        [SECONDARY_HOST, ['9.9.9.9']],
      ]),
      [
        { status: 302, location: `https://${SECONDARY_HOST}/v2/x.png` },
        { status: 200, chunks: [ORIGINAL_BYTES] },
      ],
    )
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const targetPath = join(stage, 'orig.part')
    await downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 1_000, signal: new AbortController().signal })
    assert.deepEqual(env.lookups, [PRIMARY_HOST, SECONDARY_HOST])
    assert.equal(env.hops[1]?.hop.host, SECONDARY_HOST)
    assert.equal(env.hops[1]?.hop.address, '9.9.9.9')
  })
})

test('重定向到未批准主机在解析前拒绝', async () => {
  const env = fakeRemote(
    new Map([[PRIMARY_HOST, ['8.8.8.8']]]),
    [{ status: 302, location: 'https://evil.example.test/x.png' }],
  )
  const downloader = createCreativeFileDownloader(baseOptions(env))
  await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: [PRIMARY_URL],
  })
  assert.equal(env.lookups.length, 1, 'only the first hop may resolve')
  assert.equal(env.hops.length, 1)
  assert.equal(env.hops[0]?.disposed, true)
})

test('重定向降级 http 拒绝', async () => {
  const env = fakeRemote(
    new Map([[PRIMARY_HOST, ['8.8.8.8']]]),
    [{ status: 302, location: `http://${PRIMARY_HOST}/a.png` }],
  )
  const downloader = createCreativeFileDownloader(baseOptions(env))
  await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: [PRIMARY_URL],
  })
  assert.equal(env.hops.length, 1)
})

test('跳数预算耗尽拒绝且不发起超预算连接', async () => {
  const env = fakeRemote(
    new Map([[PRIMARY_HOST, ['8.8.8.8']]]),
    [
      { status: 302, location: '/first' },
      { status: 302, location: '/second' },
      { status: 200, chunks: [ORIGINAL_BYTES] },
    ],
  )
  const options = baseOptions(env)
  const downloader = createCreativeFileDownloader({ ...options, maxRedirectHops: 1 })
  await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: [PRIMARY_URL],
    messageIncludes: 'redirect hop budget',
  })
  assert.equal(env.hops.length, 2, 'exactly the initial hop plus one redirect may connect')
})

test('maxRedirectHops 为 0 时禁止任何重定向', async () => {
  const env = fakeRemote(
    new Map([[PRIMARY_HOST, ['8.8.8.8']]]),
    [
      { status: 302, location: '/second' },
      { status: 200, chunks: [ORIGINAL_BYTES] },
    ],
  )
  const options = baseOptions(env)
  const downloader = createCreativeFileDownloader({ ...options, maxRedirectHops: 0 })
  await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: [PRIMARY_URL],
  })
  assert.equal(env.hops.length, 1)
})

test('无 Location 的重定向拒绝', async () => {
  const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 302 }])
  const downloader = createCreativeFileDownloader(baseOptions(env))
  await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 100, signal: new AbortController().signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: [PRIMARY_URL],
  })
  assert.equal(env.hops[0]?.disposed, true)
})

// ---------------------------------------------------------------------------
// 预算与取消（注入调度器，无真实等待）。
// ---------------------------------------------------------------------------

test('连接预算超时中止在途跳且不影响外部信号', async () => {
  const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, hangConnect: true }])
  const options = baseOptions(env)
  const downloader = createCreativeFileDownloader({ ...options, connectTimeoutMs: 1, schedule: immediateSchedule() })
  const outer = new AbortController()
  await withStage(async (stage) => {
    const targetPath = join(stage, 'orig.part')
    await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 100, signal: outer.signal }), {
      code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
      secrets: [PRIMARY_URL, targetPath],
      messageIncludes: 'connection time budget',
    })
    await assert.rejects(stat(targetPath), /ENOENT/u)
  })
  assert.equal(outer.signal.aborted, false, 'the internal deadline must not abort the caller signal')
  assert.equal(env.hops.length, 1)
})

test('读取预算超时中止并清理半成品', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, hangReadUntilAbort: true }])
    const options = baseOptions(env)
    const downloader = createCreativeFileDownloader({ ...options, readTimeoutMs: 1, schedule: immediateSchedule() })
    const targetPath = join(stage, 'orig.part')
    await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 100, signal: new AbortController().signal }), {
      code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
      secrets: [PRIMARY_URL, targetPath],
      messageIncludes: 'read time budget',
    })
    await assert.rejects(stat(targetPath), /ENOENT/u, 'the half-written staging file must be removed')
  })
})

test('下载开始前已中止的信号零解析零连接', async () => {
  const env = fakeRemote(new Map(), [])
  const downloader = createCreativeFileDownloader(baseOptions(env))
  const controller = new AbortController()
  controller.abort()
  await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath: 'unused.part', maxBytes: 100, signal: controller.signal }), {
    code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
    secrets: [PRIMARY_URL],
    messageIncludes: 'aborted',
  })
  assert.equal(env.lookups.length, 0)
  assert.equal(env.hops.length, 0)
})

test('外部取消中止在途读取并清理半成品', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, chunks: [Buffer.alloc(4, 1)], hangReadUntilAbort: true }])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const targetPath = join(stage, 'orig.part')
    const controller = new AbortController()
    const running = downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 100, signal: controller.signal })
    // 让读取挂起后取消：先让出微任务队列直至替身挂起。
    for (let tick = 0; tick < 10; tick += 1) await new Promise<void>((resolve) => setImmediate(resolve))
    controller.abort()
    await assertDownloadFailure(running, {
      code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
      secrets: [PRIMARY_URL, targetPath],
      messageIncludes: 'aborted',
    })
    await assert.rejects(stat(targetPath), /ENOENT/u)
    assert.equal(env.hops[0]?.hop.signal.aborted, true, 'the in-flight hop signal must observe the outer abort')
  })
})

test('断流清理半成品并按下载失败投影', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(
      new Map([[PRIMARY_HOST, ['8.8.8.8']]]),
      [{ status: 200, chunks: [Buffer.alloc(6, 1)], throwWhileReading: new Error('connection reset mid-body') }],
    )
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const targetPath = join(stage, 'orig.part')
    await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 100, signal: new AbortController().signal }), {
      code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
      secrets: [PRIMARY_URL, targetPath],
      messageIncludes: 'interrupted',
    })
    await assert.rejects(stat(targetPath), /ENOENT/u)
  })
})

// ---------------------------------------------------------------------------
// staging 文件系统语义。
// ---------------------------------------------------------------------------

test('staging 独占冲突不覆盖既有文件并按 IO 投影', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, chunks: [ORIGINAL_BYTES] }])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const targetPath = join(stage, 'orig.part')
    await writeFile(targetPath, 'keep')
    await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 1_000, signal: new AbortController().signal }), {
      code: 'CREATIVE_SAVE_IO',
      ioCode: 'EEXIST',
      secrets: [PRIMARY_URL, targetPath],
    })
    assert.equal(await readFile(targetPath, 'utf8'), 'keep', 'the exclusive create must not touch the existing file')
    assert.equal(env.hops[0]?.readStarted, false, 'the body must not be read when the target cannot be created')
    assert.equal(env.hops[0]?.disposed, true)
  })
})

test('无写权限按 IO 投影（EACCES）且不清理他人文件', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, chunks: [ORIGINAL_BYTES] }])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const subdir = join(stage, 'locked')
    await mkdir(subdir)
    const bystander = join(subdir, 'bystander.part')
    await writeFile(bystander, 'keep')
    const targetPath = join(subdir, 'orig.part')
    await chmod(subdir, 0o500)
    try {
      await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 1_000, signal: new AbortController().signal }), {
        code: 'CREATIVE_SAVE_IO',
        ioCode: 'EACCES',
        secrets: [PRIMARY_URL, targetPath],
      })
      assert.equal(await readFile(bystander, 'utf8'), 'keep')
    } finally {
      await chmod(subdir, 0o700)
    }
    assert.equal(env.hops[0]?.disposed, true)
  })
})

test('目标父目录缺失按 IO 投影（ENOENT）', async () => {
  await withStage(async (stage) => {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [{ status: 200, chunks: [ORIGINAL_BYTES] }])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    const targetPath = join(stage, 'missing', 'orig.part')
    await assertDownloadFailure(downloader.download({ url: PRIMARY_URL, targetPath, maxBytes: 1_000, signal: new AbortController().signal }), {
      code: 'CREATIVE_SAVE_IO',
      ioCode: 'ENOENT',
      secrets: [PRIMARY_URL, targetPath],
    })
  })
})

// ---------------------------------------------------------------------------
// 默认装配签名（后续接入面）。
// ---------------------------------------------------------------------------

test('默认装配对非批准目标拒绝且零网络副作用', async () => {
  await withStage(async (stage) => {
    const downloader = createCreativeFileDownloader({
      approvedHosts: [{ host: PRIMARY_HOST, ports: [443] }],
      connectTimeoutMs: 1_000,
      readTimeoutMs: 1_000,
      maxRedirectHops: 1,
    })
    const targetPath = join(stage, 'orig.part')
    await assertDownloadFailure(downloader.download({ url: 'http://content.example.test/a.png', targetPath, maxBytes: 100, signal: new AbortController().signal }), {
      code: 'CREATIVE_SAVE_DOWNLOAD_FAILED',
      secrets: [targetPath],
      messageIncludes: 'https',
    })
    await assert.rejects(stat(targetPath), /ENOENT/u)
  })
})

// ---------------------------------------------------------------------------
// openai 通道产物的目标校验（assertOpenAiProductUrl；1218 实施单增量）。
// ---------------------------------------------------------------------------

/** 合成 openai 产物域与完整任务 ID（32 位小写 hex；绝不指生产真实域）。 */
const OPENAI_HOST = 'tos-openai.example.test'
const OPENAI_TASK = 'openai_image_00112233445566778899aabbccddeeff'

/** 构造一个形状完整的 TOS 签名 URL（含桶前缀路径与全部 SigV4 查询参数）。 */
function openaiUrl(overrides: { readonly host?: string; readonly port?: string; readonly path?: string; readonly params?: Record<string, string | null> } = {}): string {
  const path = overrides.path ?? `/bucket-a/media-generation/openai/${OPENAI_TASK}/original`
  const params = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': 'tos/20261218/cn-beijing/tos/request',
    'X-Amz-Date': '20261218T083000Z',
    'X-Amz-Expires': '3600',
    'X-Amz-SignedHeaders': 'host',
    'X-Amz-Signature': 'a'.repeat(64),
    ...overrides.params,
  })
  for (const [name, value] of Object.entries(overrides.params ?? {})) {
    if (value === null) params.delete(name)
    else params.set(name, value)
  }
  const host = overrides.host === undefined ? OPENAI_HOST : overrides.host + (overrides.port ?? '')
  return `https://${host}${path}?${params.toString()}`
}

test('openai 产物 URL：精确主机、443、受理任务原始路径与签名参数齐全时放行', () => {
  const remoteId = parseRemoteTaskId(OPENAI_TASK)
  assertOpenAiProductUrl({ url: openaiUrl(), remoteId, host: OPENAI_HOST })
  // 显式 443 端口与大小写/尾点规范化主机同样精确命中。
  assertOpenAiProductUrl({ url: openaiUrl({ host: 'TOS-Openai.Example.Test.', port: ':443' }), remoteId, host: OPENAI_HOST })
})

test('openai 产物 URL：主机、端口、协议与凭证逐项拒绝且不携带 URL', async () => {
  const remoteId = parseRemoteTaskId(OPENAI_TASK)
  const rejects: readonly string[] = [
    openaiUrl({ host: 'other.example.test' }),
    openaiUrl({ host: OPENAI_HOST, port: ':8443' }),
    openaiUrl().replace('https://', 'http://'),
    openaiUrl().replace('https://', 'https://user:pass@'),
  ]
  for (const url of rejects) {
    assert.throws(
      () => assertOpenAiProductUrl({ url, remoteId, host: OPENAI_HOST }),
      (error: unknown) => {
        assert.ok(error instanceof CreativeFileError)
        assert.equal(error.code, 'CREATIVE_SAVE_DOWNLOAD_FAILED')
        assert.ok(!error.message.includes(url) && !error.message.includes(OPENAI_HOST), 'message must not carry the url or host')
        return true
      },
    )
  }
})

test('openai 产物 URL：路径必须绑定本 run 受理的完整任务 ID', () => {
  const remoteId = parseRemoteTaskId(OPENAI_TASK)
  const rejects: readonly [string, string][] = [
    ['其他任务 ID', openaiUrl({ path: `/bucket-a/media-generation/openai/${'openai_image_' + 'f'.repeat(32)}/original` })],
    ['截断的任务 ID', openaiUrl({ path: '/bucket-a/media-generation/openai/openai_image_0011/original' })],
    ['缺 original 段', openaiUrl({ path: `/bucket-a/media-generation/openai/${OPENAI_TASK}` })],
    ['其他产物名', openaiUrl({ path: `/bucket-a/media-generation/openai/${OPENAI_TASK}/thumb` })],
    ['缺桶前缀之外的路径骨架', openaiUrl({ path: `/other/${OPENAI_TASK}/original` })],
  ]
  for (const [name, url] of rejects) {
    assert.throws(() => assertOpenAiProductUrl({ url, remoteId, host: OPENAI_HOST }), CreativeFileError, name)
  }
  // 登记侧无完整任务 ID（未受理或形状不符）一律拒绝，绝不猜测。
  assert.throws(() => assertOpenAiProductUrl({ url: openaiUrl(), remoteId: null, host: OPENAI_HOST }), CreativeFileError)
  assert.throws(() => assertOpenAiProductUrl({ url: openaiUrl(), remoteId: parseRemoteTaskId('ark_image_single_00000000000000000000000000000001'), host: OPENAI_HOST }), CreativeFileError)
})

test('openai 产物 URL：签名参数缺失或形状非法逐项拒绝', () => {
  const remoteId = parseRemoteTaskId(OPENAI_TASK)
  const rejects: readonly [string, Record<string, string | null>][] = [
    ['缺 algorithm', { 'X-Amz-Algorithm': null }],
    ['算法不符', { 'X-Amz-Algorithm': 'AWS4-HMAC-SHA1' }],
    ['缺 credential', { 'X-Amz-Credential': null }],
    ['credential 空白', { 'X-Amz-Credential': '   ' }],
    ['缺 date', { 'X-Amz-Date': null }],
    ['date 形状非法', { 'X-Amz-Date': '2026-12-18T08:30:00Z' }],
    ['缺 expires', { 'X-Amz-Expires': null }],
    ['expires 非数字', { 'X-Amz-Expires': '1h' }],
    ['缺 signedHeaders', { 'X-Amz-SignedHeaders': null }],
    ['signedHeaders 空白', { 'X-Amz-SignedHeaders': '' }],
    ['缺 signature', { 'X-Amz-Signature': null }],
    ['signature 形状非法', { 'X-Amz-Signature': 'A'.repeat(64) }],
    ['signature 长度不足', { 'X-Amz-Signature': 'a'.repeat(32) }],
  ]
  for (const [name, params] of rejects) {
    assert.throws(() => assertOpenAiProductUrl({ url: openaiUrl({ params }), remoteId, host: OPENAI_HOST }), CreativeFileError, name)
  }
})

test('逐请求跳数预算覆盖：只能收紧，0 禁止任何重定向', async () => {
  // 装配预算 3 跳，但本请求覆盖为 0：重定向响应直接失败且不发起第二跳。
  const blocked = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [
    { status: 302, location: `https://${SECONDARY_HOST}/b.png` },
  ])
  const blockedDownloader = createCreativeFileDownloader(baseOptions(blocked))
  await withStage(async (stage) => {
    await assertDownloadFailure(blockedDownloader.download({
      url: PRIMARY_URL,
      targetPath: join(stage, 'orig.part'),
      maxBytes: 100,
      signal: new AbortController().signal,
      maxRedirectHops: 0,
    }), { code: 'CREATIVE_SAVE_DOWNLOAD_FAILED', secrets: [PRIMARY_URL] })
  })
  assert.equal(blocked.hops.length, 1, 'override 0 must not follow the redirect')
  assert.equal(blocked.hops[0]?.readStarted, false)

  // 覆盖值非法（超出装配预算、负数、小数）按稳定失败拒绝且零触网。
  for (const override of [4, -1, 1.5]) {
    const env = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']]]), [])
    const downloader = createCreativeFileDownloader(baseOptions(env))
    await withStage(async (stage) => {
      await assertDownloadFailure(downloader.download({
        url: PRIMARY_URL,
        targetPath: join(stage, 'orig.part'),
        maxBytes: 100,
        signal: new AbortController().signal,
        maxRedirectHops: override,
      }), { code: 'CREATIVE_SAVE_DOWNLOAD_FAILED', secrets: [PRIMARY_URL] })
    })
    assert.equal(env.hops.length, 0, 'an invalid override must not connect')
  }

  // 收紧到 1 的覆盖允许一跳重定向（与既有绝对重定向语义一致，仅预算收紧）。
  const allowed = fakeRemote(new Map([[PRIMARY_HOST, ['8.8.8.8']], [SECONDARY_HOST, ['9.9.9.9']]]), [
    { status: 302, location: `https://${SECONDARY_HOST}/b.png` },
    { status: 200, chunks: [ORIGINAL_BYTES] },
  ])
  const allowedDownloader = createCreativeFileDownloader(baseOptions(allowed))
  await withStage(async (stage) => {
    const result = await allowedDownloader.download({
      url: PRIMARY_URL,
      targetPath: join(stage, 'orig.part'),
      maxBytes: 100,
      signal: new AbortController().signal,
      maxRedirectHops: 1,
    })
    assert.equal(result.bytes, ORIGINAL_BYTES.byteLength)
  })
  assert.equal(allowed.hops.length, 2)
})
