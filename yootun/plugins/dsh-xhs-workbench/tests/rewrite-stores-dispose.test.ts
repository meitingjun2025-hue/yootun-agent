/**
 * 仿写页实例存储最终卸载测试：dispose 清空任务机快照（任务/版本/未决意图）并
 * 撤销订阅座位，页面监听不再被卸载后的回调唤醒；上传素材与对象 URL 的释放由
 * upload-machine 自有测试覆盖。挂起在途的收口回归（等待结算、中止本地传输、
 * 不取消远端、无迟到通知）与同步重入回归（订阅通知与传输入口触发的卸载）均
 * 与验收脚本同口径。
 * 运行：`node --test tests/rewrite-stores-dispose.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createRewriteStores } from '../src/client/rewrite-stores.ts'

test('rewrite stores dispose clears the snapshot and drops page listeners', async () => {
  const stores = createRewriteStores()
  let notifications = 0
  const unsubscribe = stores.taskSubscribe(() => { notifications += 1 })
  // 端口绑定本工作台同源路由：Node 下相对地址 fetch 必然传输失败，提交按受理
  // 不明保留待核对意图（快照非空），足以验证卸载清空。
  await stores.taskMachine.submit({ mediaType: 'images', imageUrls: ['a'] })
  assert.notEqual(stores.taskMachine.get().pending, null, '卸载前待核对意图在快照')
  const before = notifications
  await stores.dispose()
  await stores.dispose() // 幂等
  assert.equal(stores.taskMachine.get().pending, null, '待核对意图随最终卸载清空')
  assert.equal(stores.taskMachine.get().task, null)
  assert.equal(stores.taskMachine.get().versions, null)
  await stores.taskMachine.submit({ mediaType: 'images', imageUrls: ['a'] })
  assert.equal(notifications, before, '卸载后回调不再唤醒页面监听')
  unsubscribe()
})

// --- 最终卸载收口（确定性回归，与验收脚本同口径）：挂起创建 / 上传会话 /
// 受理后的首查三态下，dispose 不提前返回、中止本地传输、等已接工作真正结算，
// 放行后无迟到通知、不取消远端也不新发请求。 ---

/** 一个宏任务边界（与验收脚本同轮次：dispose 同步段之后、gate 放行之前）。 */
const turn = (): Promise<void> => setImmediate()

type DrainMode = 'create' | 'upload' | 'query'

/**
 * 挂起式假 fetch：请求登记进 calls；首查模式下第一发（创建）立即放行；
 * 其余请求在 gate 放行前保持挂起，且不响应中止（abort 只记标志不提前结算，
 * 以此验证 dispose 等待的是真正结算而非中止即返回）。
 */
async function hangingFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  calls.push(input)
  if (drainMode === 'query' && calls.length === 1) {
    return Response.json({ status: 'created', taskId: 'test', taskStatus: 'queued' })
  }
  init?.signal?.addEventListener('abort', () => { aborted = true }, { once: true })
  await gate.promise
  return Response.json(drainMode === 'upload' ? { uploadId: 'test', maxBytes: 20 } : { status: 'created', taskId: 'test', taskStatus: 'queued' })
}

let drainMode: DrainMode = 'create'
let calls: unknown[] = []
let gate = Promise.withResolvers<void>()
let aborted = false

/** 三态共用断言：dispose 等待在途结算，收口语义逐项核对。 */
async function assertDisposeDrains(mode: DrainMode): Promise<void> {
  const nativeFetch = globalThis.fetch
  drainMode = mode
  calls = []
  gate = Promise.withResolvers()
  aborted = false
  let notifications = 0
  globalThis.fetch = hangingFetch
  try {
    const stores = createRewriteStores()
    stores.taskSubscribe(() => { notifications += 1 })
    stores.uploadSubscribe(() => { notifications += 1 })
    const first = mode === 'upload'
      ? stores.upload.start({ kind: 'image', name: 'image.png', size: 3, mime: 'image/png', previewUrl: 'blob:test', file: new File(['abc'], 'image.png') })
      : stores.taskMachine.submit({ mediaType: 'images', imageUrls: ['test'] })
    await turn()
    const before = notifications
    let done = false
    const disposing = stores.dispose().then(() => { done = true })
    await turn()
    assert.equal(done, false, 'dispose 等待在途工作结算，不在放行前返回')
    assert.equal(stores.taskMachine.get().task, null, 'dispose 同步段已清空快照（等待期间即失效）')
    gate.resolve()
    await Promise.all([disposing, first])
    await turn()
    assert.equal(aborted, true, '在途本地传输已收到中止信号')
    assert.equal(notifications, before, '放行后无迟到通知')
    assert.equal(calls.length, mode === 'query' ? 2 : 1, '卸载不取消远端也不新发请求')
  } finally {
    gate.resolve()
    globalThis.fetch = nativeFetch
  }
}

test('dispose 挂起的创建：等待结算、中止本地传输、不发新请求、无迟到通知', async () => {
  await assertDisposeDrains('create')
})

test('dispose 挂起的上传会话：等待结算、中止本地传输、不发新请求、无迟到通知', async () => {
  await assertDisposeDrains('upload')
})

test('dispose 受理后的首查：等待结算、中止本地传输、仅创建加首查两发、无迟到通知', async () => {
  await assertDisposeDrains('query')
})

test('中止监听器内同步重入 dispose：内外同一收尾，重入不重复执行清理', async () => {
  const nativeFetch = globalThis.fetch
  calls = []
  gate = Promise.withResolvers()
  aborted = false
  let nested: Promise<void> | null = null
  let early = false
  const stores = createRewriteStores()
  globalThis.fetch = async (input, init) => {
    calls.push(input)
    // 已接收请求的中止监听器内同步重入 dispose：此刻外层收尾 promise 若尚未
    // 发布，重入会创建第二个收尾并重复执行清理回调（历史缺陷）。
    init?.signal?.addEventListener('abort', () => {
      nested = stores.dispose()
      void nested.then(() => { early = true })
    }, { once: true })
    await gate.promise
    return Response.json({ status: 'created', taskId: 'test', taskStatus: 'queued' })
  }
  try {
    const submit = stores.taskMachine.submit({ mediaType: 'images', imageUrls: ['test'] })
    await turn()
    const completion = stores.dispose()
    await turn()
    assert.notEqual(nested, null, '中止监听器内的重入 dispose 已执行')
    assert.equal(nested, completion, '重入与外层共享同一收尾 promise')
    assert.equal(stores.dispose(), completion, '三次 dispose 同一收尾')
    assert.equal(early, false, '重入收尾同样等待在途结算，不提前完成')
    gate.resolve()
    await Promise.all([submit, completion, nested])
    assert.equal(calls.length, 1, '清理不重复中止也不新发请求')
  } finally {
    gate.resolve()
    globalThis.fetch = nativeFetch
  }
})

test('重复 dispose 共享同一收尾，两次调用同点等待在途结算', async () => {
  const nativeFetch = globalThis.fetch
  drainMode = 'create'
  calls = []
  gate = Promise.withResolvers()
  globalThis.fetch = hangingFetch
  try {
    const stores = createRewriteStores()
    const first = stores.taskMachine.submit({ mediaType: 'images', imageUrls: ['test'] })
    await turn()
    const disposal = stores.dispose()
    assert.equal(stores.dispose(), disposal, '重复 dispose 返回同一收尾 promise')
    gate.resolve()
    await Promise.all([disposal, stores.dispose(), first])
    assert.equal(calls.length, 1, '共享收尾不产生第二次中止或新请求')
  } finally {
    gate.resolve()
    globalThis.fetch = nativeFetch
  }
})

// --- 同步重入回归（与验收脚本 rewrite-reentrant 同口径）：端口启动必须先查
// 卸载置位再登记再传输——订阅通知中触发的卸载拦下同一调用链的后续传输（停止
// 后拒绝新传输），传输入口同步触发的卸载等到该请求结算才完成（登记先于启动）。 ---

/** 一发挂起式 fetch：请求计数后挂起直至放行，返回创建回执。 */
async function reentrantFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  calls.push(input)
  init?.signal?.addEventListener('abort', () => { aborted = true }, { once: true })
  await gate.promise
  return Response.json({ status: 'created', taskId: 'test', taskStatus: 'queued' })
}

/** 同步重入用例的公共准备：换入挂起 fetch 并重置共享状态。 */
function armReentrantFetch(): void {
  calls = []
  gate = Promise.withResolvers()
  aborted = false
  globalThis.fetch = reentrantFetch
}

test('任务通知中同步卸载：同一提交不再发出创建请求，重复卸载共用同一收尾', async () => {
  const nativeFetch = globalThis.fetch
  armReentrantFetch()
  try {
    const stores = createRewriteStores()
    let disposal: Promise<void> | null = null
    stores.taskSubscribe(() => { disposal = stores.dispose() })
    const submit = stores.taskMachine.submit({ mediaType: 'images', imageUrls: ['test'] })
    await turn()
    assert.notEqual(disposal, null, '提交的同步通知已触发卸载')
    assert.equal(calls.length, 0, '卸载置位后创建请求不再出网')
    assert.equal(stores.dispose(), disposal, '重复卸载共用同一收尾')
    gate.resolve()
    await Promise.all([submit, disposal])
  } finally {
    gate.resolve()
    globalThis.fetch = nativeFetch
  }
})

test('上传通知中同步卸载：同一素材不再发出会话请求', async () => {
  const nativeFetch = globalThis.fetch
  armReentrantFetch()
  try {
    const stores = createRewriteStores()
    let disposal: Promise<void> | null = null
    stores.uploadSubscribe(() => { disposal = stores.dispose() })
    const start = stores.upload.start({ kind: 'image', name: 'image.png', size: 3, mime: 'image/png', previewUrl: 'blob:test', file: new File(['abc'], 'image.png') })
    await turn()
    assert.notEqual(disposal, null, '上传入册的同步通知已触发卸载')
    assert.equal(calls.length, 0, '卸载置位后会话请求不再出网')
    gate.resolve()
    await Promise.all([start, disposal])
  } finally {
    gate.resolve()
    globalThis.fetch = nativeFetch
  }
})

test('传输入口同步卸载：卸载等待该请求结算才完成，迟到回执不唤醒监听', async () => {
  const nativeFetch = globalThis.fetch
  armReentrantFetch()
  let early = false
  let notifications = 0
  const stores = createRewriteStores()
  stores.taskSubscribe(() => { notifications += 1 })
  globalThis.fetch = async (input, init) => {
    calls.push(input)
    // 中止监听先于入口触发登记（真实传输发起时信号已绑定）：入口同步 dispose
    // 的中止发生在同一同步栈，后注册的监听收不到已分发的事件。
    init?.signal?.addEventListener('abort', () => { aborted = true }, { once: true })
    void stores.dispose().then(() => { early = true })
    await gate.promise
    return Response.json({ status: 'created', taskId: 'test', taskStatus: 'queued' })
  }
  try {
    const submit = stores.taskMachine.submit({ mediaType: 'images', imageUrls: ['test'] })
    await turn()
    const before = notifications
    assert.equal(calls.length, 1, '创建请求已进入传输')
    assert.equal(early, false, '卸载等待在途请求结算，不提前完成')
    gate.resolve()
    await Promise.all([submit, stores.dispose()])
    await turn()
    assert.equal(early, true, '在途请求结算后卸载才完成')
    assert.equal(aborted, true, '传输入口触发的卸载仍中止本地传输')
    assert.equal(notifications, before, '放行后的迟到回执不唤醒页面监听')
  } finally {
    gate.resolve()
    globalThis.fetch = nativeFetch
  }
})
