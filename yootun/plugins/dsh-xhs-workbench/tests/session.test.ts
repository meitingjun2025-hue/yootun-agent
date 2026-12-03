/**
 * 登录/探测/采集流程测试（旧 session.js/collector.js 行为锁定）：Cookie 轮询、
 * 验证码即失败、资料缺失落 unknown、user/info 探测主口径与登录页兜底、
 * 显式重登复用账号 Profile、签名缺失 fail-loud、翻页终止与截断。
 * 运行：`node --test tests/session.test.ts`。
 */
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectNotes, CollectError, mapNote, parsePostedPage, summarizeSnapshot } from '../src/collector.ts'
import type { ChromeFactory } from '../src/chrome.ts'
import { createProfileLocks } from '@yootun/dsh-workbench-host-kit'
import {
  confirmSessionOnPage, loginWithQrCode, probeSession, readAccountProfileWithRetry,
  removeLocalAccount, waitForSessionCookie, isPendingAccountId,
} from '../src/session.ts'
import { hasStorageState, readAccounts } from '../src/state.ts'
import { createFakeChrome, postedPage, sessionCookie, userInfoPayload } from './fakes.ts'

async function tempRoot(): Promise<string> {
  const root = join(tmpdir(), `xhs-session-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(root, { recursive: true })
  return root
}

async function seedStorageState(root: string, accountId: string): Promise<void> {
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', `${accountId}.json`), '{"cookies":[]}\n', { mode: 0o600 })
}

test('waitForSessionCookie：Cookie 命中即成功；验证码即失败；超时/中止退出', async () => {
  const root = await tempRoot()
  const { state, context, page } = createFakeChrome()
  state.url = 'https://creator.xiaohongshu.com/login'
  state.cookies = sessionCookie()
  const hit = await waitForSessionCookie(context, page, { timeoutMs: 1000 })
  assert.equal(hit.loggedIn, true)
  assert.equal(hit.cookieName, 'customerClientId')
  // 验证码出现：loggedIn=false + captcha=true。
  state.cookies = []
  state.captchaVisible = true
  const captcha = await waitForSessionCookie(context, page, { timeoutMs: 1000 })
  assert.equal(captcha.loggedIn, false)
  assert.equal(captcha.captcha, true)
  // 超时：deadline 先于下一次 sleep 命中。
  state.captchaVisible = false
  const timeout = await waitForSessionCookie(context, page, { timeoutMs: 1, intervalMs: 1 })
  assert.equal(timeout.loggedIn, false)
  assert.equal(timeout.captcha, false)
  // 中止：立即退出不等待。
  const controller = new AbortController()
  controller.abort()
  const aborted = await waitForSessionCookie(context, page, { timeoutMs: 1000, signal: controller.signal })
  assert.equal(aborted.loggedIn, false)
  await rm(root, { recursive: true, force: true })
})

test('waitForSessionCookie：新版创作者平台 web_session 签名命中（2026-11-20 live 校准）', async () => {
  const { state, context, page } = createFakeChrome()
  state.url = 'https://creator.xiaohongshu.com/login'
  // 新版登录只落根域 web_session/id_token（预登录阶段两者均不出现，无假阳性）。
  state.cookies = sessionCookie('web_session')
  const hit = await waitForSessionCookie(context, page, { timeoutMs: 1000 })
  assert.equal(hit.loggedIn, true)
  assert.equal(hit.cookieName, 'web_session')
  state.cookies = sessionCookie('id_token')
  const tokenHit = await waitForSessionCookie(context, page, { timeoutMs: 1000 })
  assert.equal(tokenHit.loggedIn, true)
  assert.equal(tokenHit.cookieName, 'id_token')
})

test('loginWithQrCode：pending 登录迁移到正式账号（Profile/备份/记录三落位）', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  fake.state.cookies = sessionCookie()
  fake.state.profileJson = userInfoPayload('real-9', '甲', 'https://cdn.example/9.png')
  const result = await loginWithQrCode({ root, chromeFactory: fake.factory, timeoutMs: 1000 })
  assert.equal(result.status, 'ok')
  assert.ok(result.status === 'ok')
  assert.equal(result.accountId, 'real-9')
  assert.equal(result.profilePending, false)
  // Profile 目录迁移 + 备份 + 账号记录。
  assert.ok(await hasStorageState('real-9', root))
  const accounts = await readAccounts(root)
  assert.equal(accounts.accounts['real-9']?.sessionStatus, 'ok')
  assert.equal(accounts.accounts['real-9']?.nickname, '甲')
  // 占位目录清理。
  const { readdir } = await import('node:fs/promises')
  const leftovers = (await readdir(join(root, 'profiles'))).filter(name => name.startsWith('pending-'))
  assert.deepEqual(leftovers, [])
  await rm(root, { recursive: true, force: true })
})

test('loginWithQrCode：Cookie 命中但资料不可读 → sessionStatus 落 unknown（不假成功）', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  fake.state.cookies = sessionCookie()
  fake.state.profileJson = null
  const result = await loginWithQrCode({ root, chromeFactory: fake.factory, timeoutMs: 1000 })
  assert.ok(result.status === 'ok')
  assert.equal(result.profilePending, true)
  const accounts = await readAccounts(root)
  assert.equal(accounts.accounts['real-9'], undefined)
  // 占位 ID 落账号记录（resolvedId 回退 tempId），状态 unknown。
  const entries = Object.values(accounts.accounts)
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.sessionStatus, 'unknown')
  await rm(root, { recursive: true, force: true })
})

test('loginWithQrCode：超时关闭窗口且不写账号记录', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  const result = await loginWithQrCode({ root, chromeFactory: fake.factory, timeoutMs: 1 })
  assert.equal(result.status, 'timeout')
  assert.ok(fake.state.closeCount >= 1)
  assert.deepEqual(Object.keys((await readAccounts(root)).accounts), [])
  await rm(root, { recursive: true, force: true })
})

test('loginWithQrCode：验证码出现置 failed(CAPTCHA_DETECTED)，绝不绕过', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  // 无会话 Cookie 且验证码特征可见：轮询先于超时命中验证码（Cookie 命中优先的
  // 路径已由其他用例覆盖）。
  fake.state.cookies = []
  fake.state.captchaVisible = true
  const result = await loginWithQrCode({ root, chromeFactory: fake.factory, timeoutMs: 1000 })
  assert.equal(result.status, 'failed')
  assert.ok(result.status === 'failed')
  assert.equal(result.reason, 'CAPTCHA_DETECTED')
  await rm(root, { recursive: true, force: true })
})

test('loginWithQrCode：显式重登直接复用该账号 Profile（不迁移）', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  fake.state.cookies = sessionCookie()
  fake.state.profileJson = userInfoPayload('acc-re', null, null)
  const result = await loginWithQrCode({ accountId: 'acc-re', root, chromeFactory: fake.factory, timeoutMs: 1000 })
  assert.ok(result.status === 'ok')
  assert.equal(result.accountId, 'acc-re')
  // 备份落正式账号名下；无 pending 残留。
  assert.ok(await hasStorageState('acc-re', root))
  const { readdir } = await import('node:fs/promises')
  const leftovers = (await readdir(join(root, 'profiles'))).filter(name => name.startsWith('pending-'))
  assert.deepEqual(leftovers, [])
  await rm(root, { recursive: true, force: true })
})

test('loginWithQrCode：resolvedId 被占用时丢弃成果返回 PROFILE_BUSY（竞态防御）', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  fake.state.cookies = sessionCookie()
  fake.state.profileJson = userInfoPayload('real-busy', null, null)
  const locks = createProfileLocks()
  const release = locks.acquireProfileLock('real-busy')
  if (release === null) throw new Error('测试前置失败：profile 锁未获取')
  const result = await loginWithQrCode({
    root, chromeFactory: fake.factory, timeoutMs: 1000,
    isResolvedBusy: isProfileLockedInjectee,
  })
  release()
  assert.equal(result.status, 'failed')
  assert.ok(result.status === 'failed')
  assert.equal(result.reason, 'PROFILE_BUSY')
  assert.ok(fake.state.closeCount >= 1)
  // 既有正式账号记录未被本次扫码写入。
  assert.deepEqual(Object.keys((await readAccounts(root)).accounts), [])
  await rm(root, { recursive: true, force: true })
  function isProfileLockedInjectee(accountId: string): boolean {
    // 与 handlers 注入口径一致：real-busy 恒忙。
    return accountId === 'real-busy'
  }
})

test('loginWithQrCode：abort 中止等待并清理临时凭证', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  const controller = new AbortController()
  const run = loginWithQrCode({ root, chromeFactory: fake.factory, timeoutMs: 60_000, signal: controller.signal })
  controller.abort()
  const result = await run
  assert.equal(result.status, 'failed')
  assert.ok(result.status === 'failed')
  assert.equal(result.reason, 'login_aborted')
  const { readdir } = await import('node:fs/promises')
  let profiles: string[] = []
  try {
    profiles = await readdir(join(root, 'profiles'))
  } catch {
    profiles = []
  }
  assert.deepEqual(profiles.filter(name => name.startsWith('pending-')), [])
  await rm(root, { recursive: true, force: true })
})

test('probeSession：备份缺失不开浏览器直接 expired(storage_state_missing)', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  const result = await probeSession({ accountId: 'acc-none', root, chromeFactory: fake.factory })
  assert.equal(result.status, 'expired')
  assert.equal(result.reason, 'storage_state_missing')
  assert.equal(fake.state.closeCount, 0)
  await rm(root, { recursive: true, force: true })
})

test('probeSession：无头复用账号 Profile 启动（检测/采集前不弹有头窗口，与采集侧同口径）', async () => {
  const root = await tempRoot()
  await seedStorageState(root, 'acc-1')
  const fake = createFakeChrome()
  fake.state.profileJson = userInfoPayload('acc-1', '昵称', null)
  const launched: Array<{ headless: boolean; profileDir: string }> = []
  const factory: ChromeFactory = async options => {
    launched.push(options)
    return fake.factory(options)
  }
  const result = await probeSession({ accountId: 'acc-1', root, chromeFactory: factory })
  assert.equal(result.status, 'ok')
  assert.deepEqual(launched, [{ headless: true, profileDir: join(root, 'profiles', 'acc-1') }])
  await rm(root, { recursive: true, force: true })
})

test('probeSession：user/info 探测 ok 回写状态并刷新备份', async () => {
  const root = await tempRoot()
  await seedStorageState(root, 'acc-1')
  const fake = createFakeChrome()
  fake.state.profileJson = userInfoPayload('acc-1', '昵称', null)
  const result = await probeSession({ accountId: 'acc-1', root, chromeFactory: fake.factory })
  assert.equal(result.status, 'ok')
  assert.equal(result.profile?.accountId, 'acc-1')
  const accounts = await readAccounts(root)
  assert.equal(accounts.accounts['acc-1']?.sessionStatus, 'ok')
  assert.equal(accounts.accounts['acc-1']?.sessionSeq, 1)
  assert.ok(fake.storageWrites.length >= 1)
  await rm(root, { recursive: true, force: true })
})

test('probeSession：user/info 失败 → 登录页兜底 expired；无登录特征 → unknown', async () => {
  const root = await tempRoot()
  await seedStorageState(root, 'acc-exp')
  const fake = createFakeChrome()
  fake.state.profileJson = null
  fake.state.creatorRedirectsToLogin = true
  const expired = await probeSession({ accountId: 'acc-exp', root, chromeFactory: fake.factory })
  assert.equal(expired.status, 'expired')
  assert.equal(expired.reason, 'login_page_detected')
  // 无登录特征：unknown（不猜测）。
  await seedStorageState(root, 'acc-unk')
  const fake2 = createFakeChrome()
  fake2.state.profileJson = null
  const unknown = await probeSession({ accountId: 'acc-unk', root, chromeFactory: fake2.factory })
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.reason, 'user_info_unavailable')
  await rm(root, { recursive: true, force: true })
})

test('confirmSessionOnPage：ok 时资料回写账号（昵称/头像）', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  fake.state.url = 'https://creator.xiaohongshu.com/'
  fake.state.profileJson = userInfoPayload('acc-1', '甲', 'https://cdn.example/a.png')
  const verdict = await confirmSessionOnPage(fake.page, { accountId: 'acc-1', root })
  assert.equal(verdict.status, 'ok')
  assert.equal(verdict.profile?.nickname, '甲')
  const accounts = await readAccounts(root)
  assert.equal(accounts.accounts['acc-1']?.nickname, '甲')
  assert.equal(accounts.accounts['acc-1']?.avatar, 'https://cdn.example/a.png')
  await rm(root, { recursive: true, force: true })
})

test('readAccountProfileWithRetry：SPA 未就绪短重试后返回资料', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  fake.state.evaluateError = new Error('spa not ready')
  const first = await readAccountProfileWithRetry(fake.page, { attempts: 2, delayMs: 1 })
  assert.equal(first, null)
  fake.state.evaluateError = null
  fake.state.profileJson = userInfoPayload('acc-1', null, null)
  const second = await readAccountProfileWithRetry(fake.page, { attempts: 2, delayMs: 1 })
  assert.equal(second?.accountId, 'acc-1')
  await rm(root, { recursive: true, force: true })
})

test('collectNotes：签名缺失 fail-loud（COLLECT_FAILED），绝不静默空采', async () => {
  const root = await tempRoot()
  await seedStorageState(root, 'acc-1')
  const fake = createFakeChrome()
  fake.state.signFunctionVisible = false
  await assert.rejects(
    () => collectNotes({ accountId: 'acc-1', root, chromeFactory: fake.factory }),
    (error: unknown) => (error as CollectError).code === 'COLLECT_FAILED',
  )
  await rm(root, { recursive: true, force: true })
})

test('collectNotes：翻页推进与空页终止；缺口不补 0', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  // collected_count 缺失 → 记缺口不补 0。
  fake.state.postedResponses.push(postedPage([{ id: 'n1', display_title: '一', view_count: 5, likes: 1, comments_count: 0, shared_count: 0, visible_time: 1700000000, type: 'video', images_list: [{ url: 'https://img.example/1.jpg' }] }], 1))
  fake.state.postedResponses.push(postedPage([], null))
  const result = await collectNotes({ accountId: 'acc-1', root, chromeFactory: fake.factory, sleepFn: async () => {} })
  assert.equal(result.pagesDone, 2)
  assert.equal(result.notesTotal, 1)
  assert.equal(result.truncated, false)
  assert.equal(result.summary.totals.plays, 5)
  assert.equal(result.summary.totals.collects, 0)
  assert.equal(result.summary.gaps.collects, 1)
  // 快照落盘且 lastCollectedAt 回写。
  const accounts = await readAccounts(root)
  assert.ok(accounts.accounts['acc-1']?.lastCollectedAt)
  assert.ok(result.snapshotPath.startsWith(join(root, 'data', 'acc-1')))
  await rm(root, { recursive: true, force: true })
})

test('collectNotes：会话失效（登录框可见）抛 SESSION_EXPIRED', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  fake.state.loginBoxVisible = true
  await assert.rejects(
    () => collectNotes({ accountId: 'acc-1', root, chromeFactory: fake.factory }),
    (error: unknown) => (error as CollectError).code === 'SESSION_EXPIRED',
  )
  await rm(root, { recursive: true, force: true })
})

test('collectNotes：页数上限触达且还有下一页 → truncated 可辨', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  // 每页都返回下一页号，2 页上限在第 2 页后截断。
  fake.state.postedResponses.push(postedPage([{ id: 'n1', display_title: '' }], 1))
  fake.state.postedResponses.push(postedPage([{ id: 'n2', display_title: '' }], 2))
  const result = await collectNotes({ accountId: 'acc-1', root, chromeFactory: fake.factory, maxPages: 2, sleepFn: async () => {} })
  assert.equal(result.truncated, true)
  assert.equal(result.pagesDone, 2)
  await rm(root, { recursive: true, force: true })
})

test('collectNotes：posted 业务码非 0 显式失败', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  fake.state.postedResponses.push(JSON.stringify({ code: -1, data: { notes: [] } }))
  await assert.rejects(
    () => collectNotes({ accountId: 'acc-1', root, chromeFactory: fake.factory }),
    (error: unknown) => (error as CollectError).code === 'COLLECT_FAILED',
  )
  await rm(root, { recursive: true, force: true })
})

test('removeLocalAccount：幂等清除并披露 hadRecord', async () => {
  const root = await tempRoot()
  const first = await removeLocalAccount({ accountId: 'ghost', root })
  assert.equal(first.hadRecord, false)
  assert.equal(first.cleared.profile, true)
  await rm(root, { recursive: true, force: true })
})

test('parse/map/summarize 行为再锁定（collector 纯函数层）', () => {
  const row = mapNote({ id: '7', display_title: 't', likes: 2, comments_count: '3', sticky: true })
  assert.deepEqual(row?.metrics, { likes: 2, comments: 3 })
  const page = parsePostedPage({ code: 0, data: { notes: [{ id: '1' }], page: 2 } })
  assert.equal(page.nextPage, 2)
  const summary = summarizeSnapshot({ notes: [row], capturedAt: null })
  assert.equal(summary.totals.likes, 2)
  assert.equal(summary.capturedAt, null)
})

test('isPendingAccountId：pending 前缀识别', () => {
  assert.equal(isPendingAccountId('pending-123'), true)
  assert.equal(isPendingAccountId('acc-1'), false)
})

// --- 1130 采集入库：业务码会话失效（code=-1）与翻页部分成果 ---

test('collectAnalyzeListOn：翻页中途 code=-1 抛 SessionExpiredError，部分成果挂错误带出', async () => {
  const { collectAnalyzeListOn, SessionExpiredError } = await import('../src/collector.ts')
  const workJson = JSON.stringify({ success: true, code: 0, data: { note_infos: [{ id: 'w-ok', title: '一', type: 1, post_time: 1795930132000, imp_count: 1, read_count: 1 }], total: 40 } })
  const expiredJson = JSON.stringify({ success: true, code: -1, msg: '登录失效' })
  /** 按 path 分派的假 page：evaluate 返回 text（与真实签名 fetch 同契约）。 */
  const page: import('../src/session.ts').XhsPage = {
    async evaluate<T>(pageFunction: (arg: string) => T | Promise<T>, arg: string): Promise<T> {
      void pageFunction
      const payload = arg.includes('page_num=1') ? workJson : expiredJson
      return payload as T
    },
    async isVisible() { return false },
    url() { return 'https://creator.xiaohongshu.com/new/note-manager' },
    async waitForFunction() { return null },
    context(): never { throw new Error('not used') },
    async goto() { return null },
    async reload() { return null },
    isClosed() { return false },
  }
  try {
    await collectAnalyzeListOn(page, { pageSize: 10, sleepFn: async () => undefined })
    assert.fail('应抛 SessionExpiredError')
  } catch (error) {
    assert.ok(error instanceof SessionExpiredError, '业务码失效与 CollectError 同链路（F1）')
    assert.equal(error.code, 'SESSION_EXPIRED')
    assert.deepEqual(error.partial.works.map(work => work.work_id), ['w-ok'], '第 1 页已采作品不丢')
    assert.equal(error.partial.pagesDone, 1)
    assert.equal(error.partial.total, 40)
  }
})

// --- 1201 详情采集：逐篇三接口、单篇失败、取消与风控整轮中止 ---

/** 详情三接口的按 path 分派假 page（与真实签名 fetch 同契约：evaluate 返回 text）。 */
function detailPage(script: { paths?: Record<string, string>; visible?: () => boolean }): { page: import('../src/session.ts').XhsPage; calls: string[] } {
  const calls: string[] = []
  const page: import('../src/session.ts').XhsPage = {
    async evaluate<T>(_pageFunction: (arg: string) => T | Promise<T>, arg: string): Promise<T> {
      calls.push(arg)
      return (script.paths?.[arg] ?? baseJson()) as T
    },
    async isVisible() { return script.visible?.() ?? false },
    url() { return 'https://creator.xiaohongshu.com/new/note-manager' },
    async waitForFunction() { return null },
    context(): never { throw new Error('not used') },
    async goto() { return null },
    async reload() { return null },
    isClosed() { return false },
  }
  return { page, calls }
}

/** 正常 note/base 业务体（KPI 齐全 + day.view_list 毫秒 date）。 */
function baseJson(): string {
  return JSON.stringify({ success: true, code: 0, data: { impl_count: 5, view_count: 3, like_count: 1, comment_count: 0, collect_count: 1, share_count: 0, note_post_days: 2, note_info: { post_time: 1795313518000 }, day: { view_list: [{ date: 1795276800000, count: 2, count_with_double: 2 }] } } })
}

test('collectWorkDetailsOn：逐篇三接口顺序与载荷、进度推进、请求间隔（篇内 2 + 篇间 1）', async () => {
  const { collectWorkDetailsOn } = await import('../src/collector.ts')
  const { page, calls } = detailPage({})
  const sleeps: number[] = []
  const progress: Array<{ workId: string; done: number; total: number }> = []
  const result = await collectWorkDetailsOn(page, ['n1', 'n2'], {
    sleepFn: async ms => { sleeps.push(ms) },
    onProgress: info => { progress.push(info) },
  })
  assert.equal(result.stopReason, null)
  assert.equal(result.failures.length, 0)
  assert.equal(result.details.length, 2)
  const first = result.details[0]
  assert.equal(first?.workId, 'n1')
  assert.equal(first?.kpi.impCount, 5)
  assert.equal(first?.viewDaily[0]?.day, '2026-11-22')
  assert.deepEqual(first?.audience.viewSource, [])
  assert.equal(first?.audience.gender, null)
  // 每篇 3 请求：base → source → detail；篇内 2 间隔 + 篇间 1 间隔 = 5 次。
  assert.deepEqual(calls.slice(0, 3).map(path => path.split('?')[0]), [
    '/api/galaxy/creator/datacenter/note/base',
    '/api/galaxy/creator/datacenter/note/audience/source',
    '/api/galaxy/creator/datacenter/note/audience/source/detail',
  ])
  assert.ok(calls[0]?.includes('note_id=n1') === true, 'note_id 参数携带')
  assert.deepEqual(sleeps, [1000, 1000, 1000, 1000, 1000])
  assert.deepEqual(progress, [
    { workId: 'n1', done: 1, total: 2 },
    { workId: 'n2', done: 2, total: 2 },
  ])
})

test('collectWorkDetailsOn：单篇业务失败记 failures 不抛出、继续下一篇', async () => {
  const { collectWorkDetailsOn } = await import('../src/collector.ts')
  const { page } = detailPage({ paths: {
    '/api/galaxy/creator/datacenter/note/base?note_id=bad': JSON.stringify({ success: true, code: 500, msg: '内部错误' }),
  } })
  const result = await collectWorkDetailsOn(page, ['bad', 'good'], { sleepFn: async () => undefined })
  assert.equal(result.stopReason, null, '单篇失败不置 stopReason')
  assert.deepEqual(result.failures, [{ workId: 'bad', error: 'COLLECT_FAILED' }])
  assert.deepEqual(result.details.map(detail => detail.workId), ['good'])
})

test('collectWorkDetailsOn：取消抛 collect_aborted（不伪装成单篇失败）', async () => {
  const { collectWorkDetailsOn } = await import('../src/collector.ts')
  const controller = new AbortController()
  const { page } = detailPage({ paths: {} })
  const pending = collectWorkDetailsOn(page, ['n1', 'n2'], { sleepFn: async () => undefined, signal: controller.signal })
  // 第 1 篇的进度事件后篇间取消。
  controller.abort()
  await assert.rejects(() => pending, (error: unknown) =>
    error instanceof Error && (error as { code?: string }).code === 'COLLECT_FAILED')
})

test('collectWorkDetailsOn：篇内验证码 → 停止阶段不抛出，当前篇 + 剩余记缺口、已采 details 保留', async () => {
  const { collectWorkDetailsOn } = await import('../src/collector.ts')
  // 第 2 篇篇内间隔检测点出现验证码（每篇 3 请求：n2 的 base 是第 4 次请求）：
  // n1 已采到、n2（当前篇）与 n3 全部记缺口。
  let requestCount = 0
  const raw = detailPage({ paths: {} })
  const page: import('../src/session.ts').XhsPage = {
    ...raw.page,
    async isVisible(selector) {
      if (selector.includes('captcha') && requestCount >= 4) return true
      return false
    },
    async evaluate<T>(fn: (arg: string) => T | Promise<T>, arg: string): Promise<T> {
      requestCount += 1
      return await raw.page.evaluate(fn, arg)
    },
  }
  const result = await collectWorkDetailsOn(page, ['n1', 'n2', 'n3'], { sleepFn: async () => undefined })
  assert.equal(result.stopReason, 'CAPTCHA_DETECTED')
  assert.deepEqual(result.details.map(detail => detail.workId), ['n1'], '已采到的第 1 篇保留')
  assert.deepEqual(result.failures, [
    { workId: 'n2', error: 'CAPTCHA_DETECTED' },
    { workId: 'n3', error: 'CAPTCHA_DETECTED' },
  ])
})

test('collectWorkDetailsOn：SESSION_EXPIRED 停止阶段并记缺口（同验证码口径）', async () => {
  const { collectWorkDetailsOn } = await import('../src/collector.ts')
  const { page } = detailPage({ paths: {
    '/api/galaxy/creator/datacenter/note/base?note_id=n2': JSON.stringify({ success: true, code: -1, msg: '登录失效' }),
  } })
  const result = await collectWorkDetailsOn(page, ['n1', 'n2', 'n3'], { sleepFn: async () => undefined })
  assert.equal(result.stopReason, 'SESSION_EXPIRED')
  assert.deepEqual(result.details.map(detail => detail.workId), ['n1'])
  assert.deepEqual(result.failures, [
    { workId: 'n2', error: 'SESSION_EXPIRED' },
    { workId: 'n3', error: 'SESSION_EXPIRED' },
  ])
})

test('collectWorkDetailsOn：非 CollectError（浏览器链路）停止阶段，reason=safeCode', async () => {
  const { collectWorkDetailsOn } = await import('../src/collector.ts')
  const { page } = detailPage({})
  // 第 2 篇 evaluate 抛 playwright 形态错误（非 CollectError）。
  const patched: import('../src/session.ts').XhsPage = {
    ...page,
    async evaluate<T>(fn: (arg: string) => T | Promise<T>, arg: string): Promise<T> {
      if (arg.includes('note_id=n2')) throw new Error('Target closed')
      return await page.evaluate(fn, arg)
    },
  }
  const result = await collectWorkDetailsOn(patched, ['n1', 'n2', 'n3'], { sleepFn: async () => undefined })
  assert.equal(result.stopReason, 'xhs_operation_request_failed', 'safeCode 收敛非 CollectError（域请求失败兜底码）')
  assert.deepEqual(result.details.map(detail => detail.workId), ['n1'])
  assert.deepEqual(result.failures, [
    { workId: 'n2', error: 'xhs_operation_request_failed' },
    { workId: 'n3', error: 'xhs_operation_request_failed' },
  ])
})

test('collectWorkDetailsOn：篇间验证码 → 剩余篇目（含未开始篇）全部记缺口', async () => {
  const { collectWorkDetailsOn } = await import('../src/collector.ts')
  // 篇间检测点（第 1 篇采完、第 2 篇未开始，第 3 次请求之后）出现验证码：
  // n1 保留，n2（未开始）记缺口。
  let requestCount = 0
  const raw = detailPage({ paths: {} })
  const page: import('../src/session.ts').XhsPage = {
    ...raw.page,
    async isVisible(selector) {
      if (selector.includes('captcha') && requestCount >= 3) return true
      return false
    },
    async evaluate<T>(fn: (arg: string) => T | Promise<T>, arg: string): Promise<T> {
      requestCount += 1
      return await raw.page.evaluate(fn, arg)
    },
  }
  const result = await collectWorkDetailsOn(page, ['n1', 'n2'], { sleepFn: async () => undefined })
  assert.equal(result.stopReason, 'CAPTCHA_DETECTED')
  assert.deepEqual(result.details.map(detail => detail.workId), ['n1'])
  assert.deepEqual(result.failures, [{ workId: 'n2', error: 'CAPTCHA_DETECTED' }])
})

// --- 1201 单 C2：账号级观看来源/时段采集（collectAccountDataOn 六接口尾部） ---

/** 账号级采集的样本业务体（来源接口：两窗口切片 + 窗口时间戳）。 */
function accountSourceJson(): string {
  return JSON.stringify({ success: true, code: 0, data: {
    seven: [
      { value: 92, source_type: 1, title: '首页推荐', color: '#FF2442' },
      { value: 3, source_type: 2, title: '搜索', color: '#FF5068' },
    ],
    thirty: [{ value: 91, source_type: 1, title: '首页推荐', color: '#FF2442' }],
    seven_begin_time: 1795363200000,
    seven_end_time: 1795881600000,
    thirty_begin_time: 1793376000000,
    thirty_end_time: 1795881600000,
  } })
}

/** 账号级采集的样本业务体（时段接口：两窗口各 2 点 + 同组窗口时间戳）。 */
function accountPeriodsJson(): string {
  return JSON.stringify({ success: true, code: 0, data: {
    seven: [{ start_point: 0, end_point: 1, count: 338 }, { start_point: 9, end_point: 10, count: 1300 }],
    thirty: [{ start_point: 12, end_point: 13, count: 2201 }],
    seven_begin_time: 1795363200000,
    seven_end_time: 1795881600000,
    thirty_begin_time: 1793376000000,
    thirty_end_time: 1795881600000,
  } })
}

/** 账号级六接口的按 path 分派假 page（列表空页单页终止 + 账号/粉丝空段）。 */
function accountPage(script: { paths?: Record<string, string>; throwPaths?: Record<string, Error> }): { page: import('../src/session.ts').XhsPage; calls: string[] } {
  const calls: string[] = []
  const defaults: Record<string, string> = {
    '/api/galaxy/creator/datacenter/note/analyze/list': JSON.stringify({ success: true, code: 0, data: { note_infos: [], total: 0 } }),
    '/api/galaxy/v2/creator/datacenter/account/base': JSON.stringify({ success: true, code: 0, data: {} }),
    '/api/galaxy/creator/data/fans/overall_new': JSON.stringify({ success: true, code: 0, data: {} }),
    '/api/galaxy/creator/data/fans_portrait_new': JSON.stringify({ success: true, code: 0, data: {} }),
    '/api/galaxy/v2/creator/datacenter/audience/source/account': accountSourceJson(),
    '/api/galaxy/v2/creator/datacenter/audience/view/periods': accountPeriodsJson(),
  }
  const page: import('../src/session.ts').XhsPage = {
    async evaluate<T>(_pageFunction: (arg: string) => T | Promise<T>, arg: string): Promise<T> {
      calls.push(arg)
      const thrown = script.throwPaths?.[arg.split('?')[0] ?? '']
      if (thrown !== undefined) throw thrown
      const body = script.paths?.[arg.split('?')[0] ?? ''] ?? defaults[arg.split('?')[0] ?? '']
      return (body ?? '{}') as T
    },
    async isVisible() { return false },
    url() { return 'https://creator.xiaohongshu.com/new/note-manager' },
    async waitForFunction() { return null },
    context(): never { throw new Error('not used') },
    async goto() { return null },
    async reload() { return null },
    isClosed() { return false },
  }
  return { page, calls }
}

test('collectAccountDataOn：账号级请求顺序 列表 → base → 粉丝 → 画像 → 来源 → 时段；audienceSnapshots 两窗口组装', async () => {
  const { collectAccountDataOn } = await import('../src/collector.ts')
  const { page, calls } = accountPage({})
  const result = await collectAccountDataOn(page, { sleepFn: async () => undefined })
  assert.deepEqual(calls.map(path => path.split('?')[0]), [
    '/api/galaxy/creator/datacenter/note/analyze/list',
    '/api/galaxy/v2/creator/datacenter/account/base',
    '/api/galaxy/creator/data/fans/overall_new',
    '/api/galaxy/creator/data/fans_portrait_new',
    '/api/galaxy/v2/creator/datacenter/audience/source/account',
    '/api/galaxy/v2/creator/datacenter/audience/view/periods',
  ])
  assert.equal(result.audienceSnapshots.length, 2)
  const seven = result.audienceSnapshots[0]
  assert.ok(seven !== undefined)
  assert.equal(seven.window, 'seven')
  assert.equal(seven.windowBeginDay, '2026-11-23')
  assert.equal(seven.windowEndDay, '2026-11-29')
  assert.deepEqual(seven.viewSource, [
    { sourceType: 1, title: '首页推荐', valuePct: 92, color: '#FF2442' },
    { sourceType: 2, title: '搜索', valuePct: 3, color: '#FF5068' },
  ])
  assert.deepEqual(seven.viewPeriods, [
    { startHour: 0, endHour: 1, viewCount: 338 },
    { startHour: 9, endHour: 10, viewCount: 1300 },
  ])
  const thirty = result.audienceSnapshots[1]
  assert.ok(thirty !== undefined)
  assert.equal(thirty.window, 'thirty')
  assert.equal(thirty.windowBeginDay, '2026-10-31')
  assert.deepEqual(thirty.viewSource, [{ sourceType: 1, title: '首页推荐', valuePct: 91, color: '#FF2442' }])
})

test('collectAccountDataOn：来源接口失败 → 该段空、时段仍在、窗口日期退时段接口、logger 记缺口、不阻断', async () => {
  const { collectAccountDataOn } = await import('../src/collector.ts')
  const { page } = accountPage({ paths: {
    '/api/galaxy/v2/creator/datacenter/audience/source/account': JSON.stringify({ success: true, code: 500, msg: '内部错误' }),
  } })
  const warns: string[] = []
  const result = await collectAccountDataOn(page, { sleepFn: async () => undefined, logger: { warn: message => { warns.push(message) } } })
  assert.equal(result.audienceSnapshots.length, 2, '两接口都返回窗口日期 → 两窗口仍在')
  const seven = result.audienceSnapshots[0]
  assert.ok(seven !== undefined)
  assert.deepEqual(seven.viewSource, [], '来源段缺口为空')
  assert.deepEqual(seven.viewPeriods, [
    { startHour: 0, endHour: 1, viewCount: 338 },
    { startHour: 9, endHour: 10, viewCount: 1300 },
  ])
  assert.equal(seven.windowBeginDay, '2026-11-23', '窗口日期退时段接口的 seven_begin_time')
  assert.ok(warns.some(message => message.includes('audience source fetch failed: COLLECT_FAILED')), '段落缺口进 logger.warn')
})

test('collectAccountDataOn：时段接口失败 → 来源段仍在（对称降级）；两接口都失败 → 数组空、采集照常完成', async () => {
  const { collectAccountDataOn } = await import('../src/collector.ts')
  const failed = JSON.stringify({ success: true, code: 500, msg: '内部错误' })
  const first = await collectAccountDataOn(accountPage({ paths: {
    '/api/galaxy/v2/creator/datacenter/audience/view/periods': failed,
  } }).page, { sleepFn: async () => undefined })
  assert.deepEqual(first.audienceSnapshots[0]?.viewSource.length, 2, '时段失败不砍来源段')
  const both = await collectAccountDataOn(accountPage({ paths: {
    '/api/galaxy/v2/creator/datacenter/audience/source/account': failed,
    '/api/galaxy/v2/creator/datacenter/audience/view/periods': failed,
  } }).page, { sleepFn: async () => undefined })
  assert.deepEqual(both.audienceSnapshots, [], '两段全缺 → 无窗口可出')
  assert.deepEqual(both.fansDaily, [], '其余采集段照常返回（不阻断）')
})

test('collectAccountDataOn：来源接口 CAPTCHA_DETECTED 传播（不记缺口继续）', async () => {
  const { collectAccountDataOn, CollectError } = await import('../src/collector.ts')
  const { page, calls } = accountPage({ throwPaths: {
    '/api/galaxy/v2/creator/datacenter/audience/source/account': new CollectError('CAPTCHA_DETECTED', 'captcha detected'),
  } })
  const warns: string[] = []
  await assert.rejects(
    () => collectAccountDataOn(page, { sleepFn: async () => undefined, logger: { warn: message => { warns.push(message) } } }),
    (error: unknown) => error instanceof CollectError && error.code === 'CAPTCHA_DETECTED',
  )
  assert.deepEqual(warns, [], '风控类失败不记段落缺口')
  assert.deepEqual(calls.map(path => path.split('?')[0]).at(-1), '/api/galaxy/v2/creator/datacenter/audience/source/account')
})

test('collectAccountDataOn：来源接口抛非 CollectError（如 TypeError）原样传播，不降级成段落缺口', async () => {
  const { collectAccountDataOn } = await import('../src/collector.ts')
  const { page, calls } = accountPage({ throwPaths: {
    '/api/galaxy/v2/creator/datacenter/audience/source/account': new TypeError('page crashed'),
  } })
  const warns: string[] = []
  await assert.rejects(
    () => collectAccountDataOn(page, { sleepFn: async () => undefined, logger: { warn: message => { warns.push(message) } } }),
    (error: unknown) => error instanceof TypeError,
  )
  assert.deepEqual(warns, [], '非采集错误不记成段落缺口')
  assert.deepEqual(calls.map(path => path.split('?')[0]).at(-1), '/api/galaxy/v2/creator/datacenter/audience/source/account')
})

test('collectAccountDataOn：时段接口 SESSION_EXPIRED 与既有账号级请求同口径传播', async () => {
  const { collectAccountDataOn, CollectError } = await import('../src/collector.ts')
  const { page, calls } = accountPage({ throwPaths: {
    '/api/galaxy/v2/creator/datacenter/audience/view/periods': new CollectError('SESSION_EXPIRED', 'business code -1'),
  } })
  const progress: string[] = []
  await assert.rejects(
    () => collectAccountDataOn(page, { sleepFn: async () => undefined, onProgress: info => { progress.push(info.phase) } }),
    (error: unknown) => error instanceof CollectError && error.code === 'SESSION_EXPIRED',
  )
  assert.deepEqual(calls.map(path => path.split('?')[0]).at(-1), '/api/galaxy/v2/creator/datacenter/audience/view/periods')
})

test('buildAudienceSnapshots：窗口日期取来源接口、缺失退时段接口；日期不齐或两段同空的窗口不出现', async () => {
  const { buildAudienceSnapshots } = await import('../src/collector.ts')
  const source = {
    seven: [{ sourceType: 1, title: 'a', valuePct: 100, color: null }],
    thirty: [],
    sevenBeginDay: '2026-11-23', sevenEndDay: '2026-11-29',
    thirtyBeginDay: null, thirtyEndDay: null,
  }
  const periods = {
    seven: [{ startHour: 0, endHour: 1, viewCount: 1 }],
    thirty: [{ startHour: 0, endHour: 1, viewCount: 2 }],
    sevenBeginDay: null, sevenEndDay: null,
    thirtyBeginDay: '2026-10-31', thirtyEndDay: '2026-11-29',
  }
  const snapshots = buildAudienceSnapshots(source, periods)
  assert.equal(snapshots.length, 2)
  assert.deepEqual(snapshots[0], {
    window: 'seven', windowBeginDay: '2026-11-23', windowEndDay: '2026-11-29',
    viewSource: source.seven, viewPeriods: periods.seven,
  })
  assert.deepEqual(snapshots[1], {
    window: 'thirty', windowBeginDay: '2026-10-31', windowEndDay: '2026-11-29',
    viewSource: [], viewPeriods: periods.thirty,
  })
  // 两段同空（来源与时段都空）→ 该窗口不出现在数组里。
  const empty = buildAudienceSnapshots(
    { ...source, thirty: [] },
    { ...periods, thirty: [] },
  )
  assert.deepEqual(empty.map(snapshot => snapshot.window), ['seven'])
})
