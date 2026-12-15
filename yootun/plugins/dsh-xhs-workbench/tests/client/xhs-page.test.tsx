/**
 * client 组件测试（jsdom）：键集、五 tab 布局契约（xhs-work-list §2.7）、爆款
 * 仿写页区域、上传拦截与表单保留行为、稳定码覆盖、样式红线。与 wx-page.test.tsx
 * 同款底盘。
 */
// @vitest-environment jsdom
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HostActionError } from '@yootun/dsh-client-ui-kit/src/host-action.ts'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import { createRewriteStores } from '../../src/client/rewrite-stores.ts'
import { apply, createWorkbenchLocaleSeat, type WorkbenchPageProps } from '../../src/client/index.ts'
import { en, zh, type XhsLocaleKey } from '../../src/client/locales.ts'

const apiMock = vi.hoisted(() => ({
  hostAction: vi.fn(),
  startUploadSession: vi.fn(),
  sendUploadBytes: vi.fn(),
  pollUploadStatus: vi.fn(),
}))

vi.mock('../../src/client/api.ts', () => apiMock)

afterEach(cleanup)

let stores: ReturnType<typeof createRewriteStores>

beforeEach(() => {
  stores = createRewriteStores()
  apiMock.hostAction.mockReset()
  apiMock.startUploadSession.mockReset()
  apiMock.sendUploadBytes.mockReset()
  apiMock.pollUploadStatus.mockReset()
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
    throw new Error(`unexpected action ${action}`)
  })
  // jsdom 缺 objectURL：预览 URL 断言只需稳定字符串。
  Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:mock-preview', writable: true, configurable: true })
})

const t = (key: XhsLocaleKey, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

function makeFile(name: string, mime: string): File {
  return new File(['bytes'], name, { type: mime })
}

async function pickFiles(kind: 'image' | 'video', files: File[]): Promise<void> {
  const label = kind === 'image' ? en['material.addImage'] : en['material.addVideo']
  fireEvent.click(screen.getByRole('button', { name: label }))
  const input = document.querySelector('input[type="file"][accept^="' + (kind === 'image' ? 'image' : 'video') + '"]') as HTMLInputElement
  expect(input).not.toBeNull()
  const first = files[0]
  if (first === undefined) throw new Error('no file')
  // 新链路（流程 b）：先选文件，后建会话（manager.start 内部 pick-file → 字节流）。
  Object.defineProperty(input, 'files', {
    value: Object.assign(files, { item: (index: number) => files[index] ?? null, length: files.length }),
    configurable: true,
  })
  fireEvent.change(input)
  await waitFor(() => expect(apiMock.startUploadSession).toHaveBeenCalled())
}

/** locale 座位假件：快照对象只建一次（引用稳定）；active 与用例 kit 文案口径一致（en）。 */
const localeSnapshot = { active: 'en' }
const locale = {
  subscribe: () => () => undefined,
  getSnapshot: () => localeSnapshot,
}

describe('词典键集', () => {
  it('en 与 zh 键集完全一致', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('R2：路由层拒绝原因（forbidden/unknown_action/method_not_allowed）显示 kit 2.6 文案', async () => {
    const { reasonText } = await import('../../src/client/format.ts')
    const t = (key: XhsLocaleKey): string => en[key] ?? key
    expect(reasonText('forbidden', t)).toBe(`${en['reason.forbidden']}（forbidden）`)
    expect(reasonText('unknown_action', t)).toBe(`${en['reason.unknown_action']}（unknown_action）`)
    expect(reasonText('method_not_allowed', t)).toBe(`${en['reason.method_not_allowed']}（method_not_allowed）`)
  })
})

describe('顶级导航（xhs-work-list §2.7：账号作品 / 账号总览 / 爆款仿写 / 车衣爆款看板 / 报表五 tab）', () => {
  it('tab 数量为 5，顺序冻结，默认选中账号作品', () => {
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    // 顶级导航 tablist 以 panel 名标注；素材区子 tab 是另一个 tablist，不混入。
    const navTabs = screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
    expect(navTabs.length).toBe(5)
    expect(navTabs.map(tab => tab.textContent)).toEqual([
      en['tab.works'], en['tab.overview'], en['tab.rewrite'], en['tab.hotboard'], en['tab.report'],
    ])
    expect(navTabs[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('「素材」「发布」「创作」等泛化命名不是顶级 tab（布局契约铁律）', () => {
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    expect(screen.queryByRole('tab', { name: zh['material.title'] })).toBeNull()
    for (const banned of ['素材', '发布', '创作', '看板']) {
      for (const key of ['tab.works', 'tab.overview', 'tab.rewrite', 'tab.hotboard', 'tab.report'] as const) {
        expect(zh[key] === banned).toBe(false)
      }
    }
    // 词典不提供泛化 tab 键（账号管理已并入账号作品页左栏，无独立 tab）。
    expect('tab.material' in zh).toBe(false)
    expect('tab.publish' in zh).toBe(false)
    expect('tab.accounts' in zh).toBe(false)
  })

  it('默认账号作品页：左栏账号管理栏可达（添加账号按钮），五 tab 全部可用（无置灰提示）', () => {
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    expect(screen.getByRole('button', { name: en['accounts.add'] })).not.toBeNull()
    // 总览与报表两个占位 tab 均已接入解禁：所有 tab 的 label 内都没有置灰提示。
    for (const key of ['tab.works', 'tab.overview', 'tab.rewrite', 'tab.hotboard', 'tab.report'] as const) {
      expect(screen.getByRole('tab', { name: en[key] }).querySelector('span[title]')).toBeNull()
    }
  })
})

describe('爆款仿写页区域（12 册 §3 ↔ 旧 client.js Overlay 仿写区）', () => {
  it('素材区（图片/视频 子 tab、添加、计数上限文案）、对标区、提交行、右栏空态全部可达', () => {
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    // 五 tab 重组后爆款仿写页随 tab 渲染（默认为账号作品页）。
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    expect(screen.getByRole('region', { name: en['material.title'] })).not.toBeNull()
    expect(screen.getByRole('region', { name: en['reference.title'] })).not.toBeNull()
    expect(screen.getByRole('button', { name: en['material.addImage'] })).not.toBeNull()
    expect(screen.getByText(t('material.imageHint', { count: 0 }))).not.toBeNull()
    expect(screen.getByLabelText(en['material.theme'])).not.toBeNull()
    expect(screen.getByLabelText(en['material.direction'])).not.toBeNull()
    expect(screen.getByLabelText(en['reference.note'])).not.toBeNull()
    expect(screen.getByLabelText(en['reference.account'])).not.toBeNull()
    expect(screen.getByRole('button', { name: en['action.submit'] })).not.toBeNull()
    expect(screen.getByRole('button', { name: en['action.cancelTask'] })).not.toBeNull()
    expect(screen.getByText(en['result.empty'])).not.toBeNull()
  })

  it('视频子 tab 显示理解视频开关（仅视频）', () => {
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    expect(screen.queryByRole('switch', { name: en['material.understandVideo'] })).toBeNull()
    fireEvent.click(screen.getByText(en['material.tab.video']))
    expect(screen.getByRole('switch', { name: en['material.understandVideo'] })).not.toBeNull()
  })
})

describe('上传拦截与表单保留（铁律 3：上传失败不丢表单；failed/无 URL 不进创建）', () => {
  // 模块级单例跨页面开关保留（旧 overlay 同型）：完整时序走单用例。
  function taskCreateCalls(): Array<[string, Record<string, unknown>]> {
    return apiMock.hostAction.mock.calls.filter(([action]) => action === 'task.create') as Array<[string, Record<string, unknown>]>
  }

  it('上传中拦截提交 → failed 不进创建且表单保留 → 移除后新素材完成可创建', async () => {
    apiMock.startUploadSession.mockResolvedValue({ uploadId: 'up-1', accept: ['jpg'], maxBytes: 500_000_000 })
    apiMock.sendUploadBytes.mockResolvedValue(true)
    apiMock.pollUploadStatus.mockResolvedValue({ status: 'uploading', progress: 20, bytesSent: 2, bytesTotal: 5, attempt: 0 })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await pickFiles('image', [makeFile('a.jpg', 'image/jpeg')])
    // 上传中：素材组内拦截——按钮可点但置灰，点击出提示，不调 task.create。
    await waitFor(() => expect(screen.getByText('20%')).not.toBeNull(), { timeout: 4000 })
    fireEvent.change(screen.getByLabelText(en['material.theme']), { target: { value: '保留主题' } })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    expect(await screen.findByText(en['material.uploadingBlock'])).not.toBeNull()
    expect(taskCreateCalls()).toHaveLength(0)
    expect((screen.getByLabelText(en['material.theme']) as HTMLInputElement).value).toBe('保留主题')
    // 上传落 failed：提交提示 failed/无 URL，仍不调 task.create，表单保留。
    apiMock.pollUploadStatus.mockResolvedValue({ status: 'failed' })
    await waitFor(() => expect(screen.getAllByText(en['material.uploadFailed']).length).toBeGreaterThan(0), { timeout: 4000 })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    expect(taskCreateCalls()).toHaveLength(0)
    expect((screen.getByLabelText(en['material.theme']) as HTMLInputElement).value).toBe('保留主题')
    // 移除 failed 素材 → 新素材上传直达 done（公网 URL）→ 可创建。
    fireEvent.click(screen.getAllByRole('button', { name: en['material.remove'] })[0] as HTMLButtonElement)
    apiMock.pollUploadStatus.mockResolvedValue({ status: 'done', url: 'https://cdn.example.com/media/b.jpg' })
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'task.create') {
        return { status: 'created', taskId: 'xhst-test', idempotencyKey: 'k', mediaType: 'images', versionCount: 1, taskStatus: 'queued' }
      }
      if (action === 'task.status') return { status: 'ready', taskId: 'xhst-test', taskStatus: 'running', currentStep: 'copywriting' }
      throw new Error(`unexpected action ${action}`)
    })
    fireEvent.click(screen.getByRole('button', { name: en['material.addImage'] }))
    const input = document.querySelector('input[type="file"][accept^="image"]') as HTMLInputElement
    const file = makeFile('b.jpg', 'image/jpeg')
    Object.defineProperty(input, 'files', { value: Object.assign([file], { item: () => file, length: 1 }), configurable: true })
    fireEvent.change(input)
    await waitFor(() => {
      const submit = screen.getByRole('button', { name: en['action.submit'] })
      expect(submit.getAttribute('aria-disabled')).not.toBe('true')
    }, { timeout: 4000 })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    await waitFor(() => {
      const calls = taskCreateCalls()
      expect(calls).toHaveLength(1)
      const args = calls[0]?.[1] as Record<string, unknown>
      // versionCount 是 Host 侧定案（固定 1），client→Host 契约不携带该字段。
      expect(args.versionCount).toBeUndefined()
      expect(args.imageUrls).toEqual(['https://cdn.example.com/media/b.jpg'])
      expect(typeof args.idempotencyKey).toBe('string')
      expect((args.idempotencyKey as string).length).toBeGreaterThan(0)
    }, { timeout: 4000 })
  })
})

describe('意图恢复与取消（XH03/XH05/XH08/LC04：任务机口径的组件投影）', () => {
  function taskCreateCalls(): Array<[string, Record<string, unknown>]> {
    return apiMock.hostAction.mock.calls.filter(([action]) => action === 'task.create') as Array<[string, Record<string, unknown>]>
  }

  /** 准备一个已上传完成的图片素材（会话/字节/轮询全通，公网 URL 直达）。 */
  async function readyMaterial(): Promise<void> {
    apiMock.startUploadSession.mockResolvedValue({ uploadId: 'up-r1', accept: ['jpg'], maxBytes: 500_000_000 })
    apiMock.sendUploadBytes.mockResolvedValue(true)
    apiMock.pollUploadStatus.mockResolvedValue({ status: 'done', url: 'https://cdn.example.com/media/r.jpg' })
  }

  async function readySubmitButton(): Promise<HTMLButtonElement> {
    await waitFor(() => {
      const submit = screen.getByRole('button', { name: en['action.submit'] })
      expect(submit.getAttribute('aria-disabled')).not.toBe('true')
    }, { timeout: 4000 })
    return screen.getByRole('button', { name: en['action.submit'] }) as HTMLButtonElement
  }

  function armTaskActions(extra: (action: string, args?: Record<string, unknown>) => Record<string, unknown> | undefined): void {
    apiMock.hostAction.mockImplementation(async (action: string, args?: Record<string, unknown>) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      const handled = extra(action, args)
      if (handled !== undefined) return handled
      throw new Error(`unexpected action ${action}`)
    })
  }

  it('同一事件循环连点提交只派发一次创建（XH02）', async () => {
    await readyMaterial()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await pickFiles('image', [makeFile('x1.jpg', 'image/jpeg')])
    const submit = await readySubmitButton()
    armTaskActions((action, args) => {
      if (action === 'task.create') return { status: 'created', taskId: 'xhst-x1', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
      if (action === 'task.status') return { status: 'ready', taskId: 'xhst-x1', taskStatus: 'running', currentStep: 'copywriting' }
      return undefined
    })
    fireEvent.click(submit)
    fireEvent.click(submit)
    await waitFor(() => expect(taskCreateCalls()).toHaveLength(1), { timeout: 4000 })
    // 让创建回执的后续微任务全部落定：仍无第二次创建派发。
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(taskCreateCalls()).toHaveLength(1)
    expect(screen.getByText(en['result.processing'])).not.toBeNull()
  })

  it('创建回执不可达时右栏待核对，重试同键同参且不重新上传（XH03）', async () => {
    await readyMaterial()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await pickFiles('image', [makeFile('x2.jpg', 'image/jpeg')])
    await readySubmitButton()
    let creates = 0
    armTaskActions((action, args) => {
      if (action === 'task.create') {
        creates += 1
        if (creates === 1) throw new HostActionError('host_unreachable')
        return { status: 'created', taskId: 'xhst-x2', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
      }
      if (action === 'task.status') return { status: 'ready', taskId: 'xhst-x2', taskStatus: 'running', currentStep: 'copywriting' }
      return undefined
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    expect(await screen.findByText(en['error.machine.createPending'])).not.toBeNull()
    expect(screen.getByText(en['result.pendingHint'])).not.toBeNull()
    const firstKey = taskCreateCalls()[0]?.[1].idempotencyKey as string
    expect(firstKey.length).toBeGreaterThan(0)
    // 待核对期间提交按钮不可新建（意图冻结）。
    expect(screen.getByRole('button', { name: en['action.submit'] }).getAttribute('disabled')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['action.retryCreate'] }))
    await waitFor(() => expect(creates).toBe(2), { timeout: 4000 })
    expect(taskCreateCalls()[1]?.[1].idempotencyKey).toBe(firstKey)
    // 重放不重新上传：上传会话只有首次提交那一次。
    expect(apiMock.startUploadSession).toHaveBeenCalledTimes(1)
    expect(taskCreateCalls()[1]?.[1].imageUrls).toEqual(['https://cdn.example.com/media/r.jpg'])
    await waitFor(() => expect(screen.getByText(en['result.processing'])).not.toBeNull(), { timeout: 4000 })
  })

  it('服务端明确拒绝展示稳定码文案并丢弃意图，修正后重提用新键（XH05）', async () => {
    await readyMaterial()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await pickFiles('image', [makeFile('x3.jpg', 'image/jpeg')])
    await readySubmitButton()
    armTaskActions(action => {
      if (action === 'task.create') throw new HostActionError('VALIDATION_ERROR')
      return undefined
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    expect(await screen.findByText(en['error.machine.createFailed'])).not.toBeNull()
    expect(screen.getByText(`${en['reason.VALIDATION_ERROR']}（VALIDATION_ERROR）`)).not.toBeNull()
    expect(screen.queryByRole('button', { name: en['action.retryCreate'] })).toBeNull()
    // 意图已丢弃：修正后重新提交分配新键（明确新意图）。
    armTaskActions((action, args) => {
      if (action === 'task.create') return { status: 'created', taskId: 'xhst-x3', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
      if (action === 'task.status') return { status: 'ready', taskId: 'xhst-x3', taskStatus: 'running', currentStep: 'copywriting' }
      return undefined
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    await waitFor(() => expect(taskCreateCalls()).toHaveLength(2), { timeout: 4000 })
    expect(taskCreateCalls()[1]?.[1].idempotencyKey).not.toBe(taskCreateCalls()[0]?.[1].idempotencyKey)
    expect(screen.getByText(en['result.processing'])).not.toBeNull()
  })

  it('cancel_requested 回执显示正在取消并关闭再次取消（XH08）', async () => {
    await readyMaterial()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await pickFiles('image', [makeFile('x4.jpg', 'image/jpeg')])
    await readySubmitButton()
    armTaskActions((action, args) => {
      if (action === 'task.create') return { status: 'created', taskId: 'xhst-x4', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
      if (action === 'task.status') return { status: 'ready', taskId: 'xhst-x4', taskStatus: 'running', currentStep: 'copywriting' }
      if (action === 'task.cancel') return { status: 'ready', taskId: 'xhst-x4', taskStatus: 'cancel_requested' }
      return undefined
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    await screen.findByText(en['result.processing'])
    fireEvent.click(screen.getByRole('button', { name: en['action.cancelTask'] }))
    fireEvent.click(screen.getByRole('button', { name: en['action.confirmYes'] }))
    await screen.findByText(en['result.cancelling'])
    expect(screen.getByRole('button', { name: en['action.cancelTask'] }).getAttribute('disabled')).not.toBeNull()
  })

  it('生成成功但结果读取失败时提供只重读入口且不重建（XH11）', async () => {
    await readyMaterial()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await pickFiles('image', [makeFile('x6.jpg', 'image/jpeg')])
    await readySubmitButton()
    let results = 0
    armTaskActions((action, args) => {
      if (action === 'task.create') return { status: 'created', taskId: 'xhst-x6', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
      if (action === 'task.status') return { status: 'ready', taskId: 'xhst-x6', taskStatus: 'succeeded' }
      if (action === 'task.result') {
        results += 1
        if (results === 1) return { status: 'ready', taskId: 'xhst-x6', taskStatus: 'succeeded', versions: [] }
        return {
          status: 'ready', taskId: 'xhst-x6', taskStatus: 'succeeded',
          versions: [{ version: 'A', title: 'Reread title', body: 'Body text', tags: [], coverCopy: '', leadGuide: '' }],
        }
      }
      return undefined
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    expect(await screen.findByText(en['error.machine.resultFailed'])).not.toBeNull()
    expect(screen.getByText(en['result.rereadHint'])).not.toBeNull()
    const createsBefore = taskCreateCalls().length
    fireEvent.click(screen.getByRole('button', { name: en['action.rereadResult'] }))
    await waitFor(() => expect(screen.getByText(en['result.editableBadge'])).not.toBeNull(), { timeout: 4000 })
    expect(taskCreateCalls().length).toBe(createsBefore)
    expect(results).toBe(2)
    expect(screen.getByLabelText(en['result.titleLabel'])).not.toBeNull()
  })

  it('两个插件实例的任务状态互不串、dispose 后无残留（LC04/XH12）', async () => {
    const storesA = createRewriteStores()
    const storesB = createRewriteStores()
    await readyMaterial()
    const pageA = render(<WorkbenchPage t={t} locale={locale} stores={storesA} />)
    const pageB = render(<WorkbenchPage t={t} locale={locale} stores={storesB} />)
    fireEvent.click(within(pageA.container).getByRole('tab', { name: en['tab.rewrite'] }))
    // 实例 A 上传并提交（容器内选择文件，不与 B 混用全局查询）。
    const inputA = pageA.container.querySelector('input[type="file"][accept^="image"]') as HTMLInputElement
    const file = makeFile('a5.jpg', 'image/jpeg')
    Object.defineProperty(inputA, 'files', { value: Object.assign([file], { item: () => file, length: 1 }), configurable: true })
    fireEvent.change(inputA)
    await waitFor(() => {
      const submitA = within(pageA.container).getByRole('button', { name: en['action.submit'] })
      expect(submitA.getAttribute('aria-disabled')).not.toBe('true')
    }, { timeout: 4000 })
    armTaskActions((action, args) => {
      if (action === 'task.create') return { status: 'created', taskId: 'xhst-a5', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
      if (action === 'task.status') return { status: 'ready', taskId: 'xhst-a5', taskStatus: 'running', currentStep: 'copywriting' }
      return undefined
    })
    fireEvent.click(within(pageA.container).getByRole('button', { name: en['action.submit'] }))
    await waitFor(() => expect(taskCreateCalls()).toHaveLength(1), { timeout: 4000 })
    // 实例 B 切入仿写页：空态，不接管 A 的任务或上传。
    fireEvent.click(within(pageB.container).getByRole('tab', { name: en['tab.rewrite'] }))
    expect(within(pageB.container).getByText(en['result.empty'])).not.toBeNull()
    expect(within(pageA.container).getByText(en['result.processing'])).not.toBeNull()
    // A 最终卸载：拒绝新工作；B 状态与可用性不受影响。
    storesA.dispose()
    expect(within(pageB.container).getByText(en['result.empty'])).not.toBeNull()
    expect(within(pageA.container).getByText(en['result.processing'])).not.toBeNull()
    const before = taskCreateCalls().length
    // A 处理中状态点击提交（卸载后 machine 拒绝）：不再派发新创建。
    fireEvent.click(within(pageA.container).getByRole('button', { name: en['action.submitting'] }))
    expect(taskCreateCalls().length).toBe(before)
  })

  it('上一单成功后重新生成遇冲突，切页回来冲突提示保留、旧结果不回填、按钮不串', async () => {
    await readyMaterial()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await pickFiles('image', [makeFile('x7.jpg', 'image/jpeg')])
    await readySubmitButton()
    let creates = 0
    let results = 0
    armTaskActions((action, args) => {
      if (action === 'task.create') {
        creates += 1
        if (creates === 1) return { status: 'created', taskId: 'xhst-x7', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
        throw new HostActionError('IDEMPOTENCY_CONFLICT')
      }
      if (action === 'task.status') return { status: 'ready', taskId: 'xhst-x7', taskStatus: 'succeeded' }
      if (action === 'task.result') {
        results += 1
        return {
          status: 'ready', taskId: 'xhst-x7', taskStatus: 'succeeded',
          versions: [{ version: 'A', title: 'Old title', body: 'Old body', tags: [], coverCopy: '', leadGuide: '' }],
        }
      }
      return undefined
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    await waitFor(() => expect(screen.getByText(en['result.editableBadge'])).not.toBeNull(), { timeout: 4000 })
    expect(results).toBe(1)
    // 明确新意图（重新生成）：创建回执同键冲突——旧结果撤下，冲突提示上场，
    // 冲突形态不提供重试核对（只保留另做一次）。
    fireEvent.click(screen.getByRole('button', { name: en['action.regenerate'] }))
    fireEvent.click(screen.getByRole('button', { name: en['action.confirmYes'] }))
    expect(await screen.findByText(en['result.conflictHint'])).not.toBeNull()
    expect(screen.queryByText(en['result.editableBadge'])).toBeNull()
    expect(screen.queryByRole('button', { name: en['action.retryCreate'] })).toBeNull()
    expect(screen.getByRole('button', { name: en['action.startOver'] })).not.toBeNull()
    // 切页（tab 离开）再回来：恢复观察不重读旧结果，冲突提示与按钮状态保留。
    fireEvent.click(screen.getByRole('tab', { name: en['tab.works'] }))
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(screen.getByText(en['result.conflictHint'])).not.toBeNull()
    expect(screen.queryByText(en['result.editableBadge'])).toBeNull()
    // results 仍为 1：切页回来没有重读旧单结果。
    expect(results).toBe(1)
    expect(screen.queryByRole('button', { name: en['action.retryCreate'] })).toBeNull()
    expect(screen.getByRole('button', { name: en['action.startOver'] })).not.toBeNull()
    // 未决意图期间提交按钮不可新建。
    expect(screen.getByRole('button', { name: en['action.submit'] }).getAttribute('disabled')).not.toBeNull()
  })
})

describe('四次交错回归（实施单 §4.3：组件可见提示与操作）', () => {
  function taskCreateCalls(): Array<[string, Record<string, unknown>]> {
    return apiMock.hostAction.mock.calls.filter(([action]) => action === 'task.create') as Array<[string, Record<string, unknown>]>
  }

  /** 准备一个已上传完成的图片素材（会话/字节/轮询全通，公网 URL 直达）。 */
  async function readyMaterial(): Promise<void> {
    apiMock.startUploadSession.mockResolvedValue({ uploadId: 'up-i1', accept: ['jpg'], maxBytes: 500_000_000 })
    apiMock.sendUploadBytes.mockResolvedValue(true)
    apiMock.pollUploadStatus.mockResolvedValue({ status: 'done', url: 'https://cdn.example.com/media/i.jpg' })
  }

  async function readySubmitButton(): Promise<void> {
    await waitFor(() => {
      const submit = screen.getByRole('button', { name: en['action.submit'] })
      expect(submit.getAttribute('aria-disabled')).not.toBe('true')
    }, { timeout: 4000 })
  }

  function armTaskActions(extra: (action: string, args?: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>> | undefined): void {
    apiMock.hostAction.mockImplementation(async (action: string, args?: Record<string, unknown>) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      const handled = await extra(action, args)
      if (handled !== undefined) return handled
      throw new Error(`unexpected action ${action}`)
    })
  }

  it('首次成功后结果读取挂起，切页回来恢复读取并展示结果', async () => {
    // §4.3 交错一：旧读放行被代次丢弃后按当前代次补读，不停在「读取中」。
    await readyMaterial()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await pickFiles('image', [makeFile('i1.jpg', 'image/jpeg')])
    await readySubmitButton()
    const gate = Promise.withResolvers<Record<string, unknown>>()
    let results = 0
    armTaskActions((action, args) => {
      if (action === 'task.create') return { status: 'created', taskId: 'xhst-i1', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
      if (action === 'task.status') return { status: 'ready', taskId: args?.taskId, taskStatus: 'succeeded' }
      if (action === 'task.result') {
        results += 1
        if (results === 1) return gate.promise
        return {
          status: 'ready', taskId: args?.taskId, taskStatus: 'succeeded',
          versions: [{ version: 'A', title: 'Recovered title', body: 'Body text', tags: [], coverCopy: '', leadGuide: '' }],
        }
      }
      return undefined
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    expect(await screen.findByText(en['result.reading'])).not.toBeNull()
    expect(results).toBe(1)
    // 读取挂起期间切页（tab 离开）再回来，放行旧读：应补读并展示结果。
    fireEvent.click(screen.getByRole('tab', { name: en['tab.works'] }))
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    gate.resolve({ status: 'ready', taskId: 'xhst-i1', taskStatus: 'succeeded' })
    await waitFor(() => expect(screen.getByText(en['result.editableBadge'])).not.toBeNull(), { timeout: 4000 })
    // 旧读放行丢弃后恰好补读一次（旧读 + 当前代次补读）。
    expect(results).toBe(2)
    expect(screen.getByLabelText(en['result.titleLabel'])).not.toBeNull()
  })

  it('上一单成功后重新生成被明确拒绝，切页回来拒绝文案保留、旧结果不回填', async () => {
    // §4.3 交错二：明确拒绝优先于「读取中」展示，原因保留可修正重提。
    await readyMaterial()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await pickFiles('image', [makeFile('i2.jpg', 'image/jpeg')])
    await readySubmitButton()
    let creates = 0
    let results = 0
    armTaskActions((action, args) => {
      if (action === 'task.create') {
        creates += 1
        if (creates === 1) return { status: 'created', taskId: 'xhst-i2', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
        throw new HostActionError('VALIDATION_ERROR')
      }
      if (action === 'task.status') return { status: 'ready', taskId: args?.taskId, taskStatus: 'succeeded' }
      if (action === 'task.result') {
        results += 1
        return {
          status: 'ready', taskId: args?.taskId, taskStatus: 'succeeded',
          versions: [{ version: 'A', title: 'Old title', body: 'Old body', tags: [], coverCopy: '', leadGuide: '' }],
        }
      }
      return undefined
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    await waitFor(() => expect(screen.getByText(en['result.editableBadge'])).not.toBeNull(), { timeout: 4000 })
    expect(results).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: en['action.regenerate'] }))
    fireEvent.click(screen.getByRole('button', { name: en['action.confirmYes'] }))
    expect(await screen.findByText(en['error.machine.createFailed'])).not.toBeNull()
    expect(screen.getByText(`${en['reason.VALIDATION_ERROR']}（VALIDATION_ERROR）`)).not.toBeNull()
    // 切页回来：拒绝文案保留，旧结果不重读回填，不停在「读取中」。
    fireEvent.click(screen.getByRole('tab', { name: en['tab.works'] }))
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await waitFor(() => expect(screen.getByText(en['error.machine.createFailed'])).not.toBeNull(), { timeout: 4000 })
    expect(screen.getByText(`${en['reason.VALIDATION_ERROR']}（VALIDATION_ERROR）`)).not.toBeNull()
    expect(screen.queryByText(en['result.editableBadge'])).toBeNull()
    expect(screen.queryByText(en['result.reading'])).toBeNull()
    expect(results).toBe(1)
    // 可修正重提：提交按钮可用，修正后再提交分配新键接管。
    expect(screen.getByRole('button', { name: en['action.submit'] }).getAttribute('aria-disabled')).not.toBe('true')
    armTaskActions((action, args) => {
      if (action === 'task.create') return { status: 'created', taskId: 'xhst-i3', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
      if (action === 'task.status') return { status: 'ready', taskId: args?.taskId, taskStatus: 'running', currentStep: 'copywriting' }
      return undefined
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    await waitFor(() => expect(taskCreateCalls()).toHaveLength(3), { timeout: 4000 })
    expect(taskCreateCalls()[2]?.[1].idempotencyKey).not.toBe(taskCreateCalls()[1]?.[1].idempotencyKey)
    await waitFor(() => expect(screen.getByText(en['result.processing'])).not.toBeNull(), { timeout: 4000 })
  })

  it('取消响应丢失后实查 running 不再「正在取消」，可再次取消', async () => {
    // §4.3 交错三：响应丢失 ≠ 已受理——实查 running 清除「正在取消」并恢复
    // 取消操作；第二次可信 cancel_requested 受理后恢复防重。
    await readyMaterial()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await pickFiles('image', [makeFile('i4.jpg', 'image/jpeg')])
    await readySubmitButton()
    let cancels = 0
    let statusSeq = 0
    const statuses = ['running', 'running', 'cancel_requested', 'cancelled']
    armTaskActions((action, args) => {
      if (action === 'task.create') return { status: 'created', taskId: 'xhst-i4', idempotencyKey: args?.idempotencyKey, taskStatus: 'queued' }
      if (action === 'task.status') {
        const taskStatus = statuses[statusSeq] ?? 'cancelled'
        statusSeq += 1
        return { status: 'ready', taskId: args?.taskId, taskStatus }
      }
      if (action === 'task.cancel') {
        cancels += 1
        if (cancels === 1) throw new HostActionError('host_unreachable')
        return { status: 'ready', taskId: args?.taskId, taskStatus: 'cancel_requested' }
      }
      return undefined
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.submit'] }))
    await screen.findByText(en['result.processing'])
    fireEvent.click(screen.getByRole('button', { name: en['action.cancelTask'] }))
    fireEvent.click(screen.getByRole('button', { name: en['action.confirmYes'] }))
    await screen.findByText(en['error.machine.cancelFailed'])
    expect(screen.getByRole('button', { name: en['action.cancelTask'] }).getAttribute('disabled')).not.toBeNull()
    // 响应丢失后切页回来：恢复查询实查 running——不再「正在取消」，取消可用。
    fireEvent.click(screen.getByRole('tab', { name: en['tab.works'] }))
    fireEvent.click(screen.getByRole('tab', { name: en['tab.rewrite'] }))
    await waitFor(() => expect(screen.getByText(en['result.processing'])).not.toBeNull(), { timeout: 4000 })
    expect(screen.queryByText(en['result.cancelling'])).toBeNull()
    const cancelAgain = screen.getByRole('button', { name: en['action.cancelTask'] })
    expect(cancelAgain.getAttribute('disabled')).toBeNull()
    // 再次取消：可信 cancel_requested 回执恢复「正在取消」并防重。
    fireEvent.click(cancelAgain)
    fireEvent.click(screen.getByRole('button', { name: en['action.confirmYes'] }))
    await screen.findByText(en['result.cancelling'])
    expect(screen.getByRole('button', { name: en['action.cancelTask'] }).getAttribute('disabled')).not.toBeNull()
    // 仅用户再次取消才第二次派发。
    expect(cancels).toBe(2)
  })
})

describe('样式红线', () => {
  const srcDir = join(process.cwd(), 'src', 'client')
  it('无 !important、无全局选择器、无字面色', () => {
    for (const name of readdirSync(srcDir)) {
      if (!name.endsWith('.module.css')) continue
      const source = readFileSync(join(srcDir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '')
      expect(source).not.toMatch(/!important/u)
      expect(source).not.toMatch(/@tailwind|@apply/u)
      expect(source).not.toMatch(/(^|[}\n,{])(\s*)(body|html|:root|\*)\s*[,{]/u)
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u)
      expect(source).not.toMatch(/\b(rgba?|hsla?|oklch|oklab)\(/u)
    }
  })

  it('无 yxh-* 旧类名迁移、无 <style> 注入、无旧 inline style 技术', () => {
    for (const name of readdirSync(srcDir)) {
      if (!name.endsWith('.module.css') && !name.endsWith('.tsx')) continue
      const source = readFileSync(join(srcDir, name), 'utf8')
      expect(source).not.toMatch(/\byxh-/u)
      expect(source).not.toMatch(/dangerouslySetInnerHTML|document\.createElement\('style'\)/u)
    }
  })

  it('断点与 reduced-motion 覆盖（640 / 880 / 1120 容器档）与两栏布局', () => {
    const css = readFileSync(join(srcDir, 'workbench.module.css'), 'utf8')
    expect(css).toContain('yootun-kit-page')
    expect(css).toContain('max-width: 1119px')
    expect(css).toContain('max-width: 879px')
    expect(css).toContain('max-width: 639px')
    expect(css).toContain('prefers-reduced-motion')
    // 12 册 §6：宽于 1120 两栏按原比例（旧 yxh-body minmax 比例）。
    expect(css).toContain('minmax(460px, 1.15fr) minmax(420px, 0.85fr)')
    expect(css).toContain('minmax(0, 1.15fr) minmax(0, 0.85fr)')
  })

  it('容器查询依赖 PluginPageShell（容器名对齐）', () => {
    const kitDir = join(process.cwd(), '..', '..', 'packages', 'dsh-client-ui-kit', 'src')
    expect(existsSync(join(kitDir, 'page-shell.module.css'))).toBe(true)
  })
})

describe('locale 座位工厂（P2/F：生产接线守卫）', () => {
  it('createWorkbenchLocaleSeat：类实例 face 解构后可用、快照引用稳定；apply 经工厂注入', () => {
    class FakeLocaleFace {
      snapshot = { active: 'zh-CN' }
      readonly listeners = new Set<() => void>()
      // 读 this 的方法形态（生产 ctx.locale 即类实例）：工厂不保 this 就会在此抛错。
      getSnapshot(): { active: string } { return this.snapshot }
      subscribe(fn: () => void): () => void {
        this.listeners.add(fn)
        return () => { this.listeners.delete(fn) }
      }
      publish(next: { active: string }): void {
        this.snapshot = next
        this.listeners.forEach(fn => fn())
      }
    }
    const face = new FakeLocaleFace()
    // 解构即生产现场（useSyncExternalStore(locale.subscribe, locale.getSnapshot)）。
    const { subscribe, getSnapshot } = createWorkbenchLocaleSeat(face)
    let notified = 0
    const unsubscribe = subscribe(() => { notified += 1 })
    const first = getSnapshot()
    expect(first).toBe(face.snapshot)
    face.publish({ active: 'en' })
    expect(notified).toBe(1)
    expect(getSnapshot()).not.toBe(first)
    expect(getSnapshot().active).toBe('en')
    unsubscribe()
    face.publish({ active: 'zh-CN' })
    expect(notified).toBe(1)
    // 源码级兜底：apply 的座位必须经工厂（防改回内联对象或 undefined）。
    const indexSource = readFileSync(join(process.cwd(), 'src', 'client', 'index.ts'), 'utf8')
    expect(indexSource).toContain('const locale = createWorkbenchLocaleSeat(ctx.locale)')
    expect(indexSource).toContain('export function createWorkbenchLocaleSeat')
  })
  it('apply 经 slot 注入的 locale 是基于 ctx.locale 的座位，t 走 bind（接线守卫）', () => {
    class FakeLocaleFace {
      snapshot = { active: 'zh-CN' }
      readonly listeners = new Set<() => void>()
      bind(): (key: XhsLocaleKey, values?: Record<string, string | number>) => string {
        return (key, values) => {
          const text = en[key] ?? key
          if (values === undefined) return text
          return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
        }
      }
      register(): () => void { return () => undefined }
      getSnapshot(): { active: string } { return this.snapshot }
      subscribe(fn: () => void): () => void {
        this.listeners.add(fn)
        return () => { this.listeners.delete(fn) }
      }
      publish(next: { active: string }): void {
        this.snapshot = next
        this.listeners.forEach(fn => fn())
      }
    }
    const localeFace = new FakeLocaleFace()
    const registered: Array<{ name: string; spec: Record<string, unknown> }> = []
    type ApplyCtx = Parameters<typeof apply>[0]
    const applyUnderTest = apply as (ctx: Partial<Record<keyof ApplyCtx, unknown>>) => void
    applyUnderTest({
      locale: localeFace,
      slots: {
        inject: (_name: string, factory: () => unknown) => factory(),
        register: (spec: { name: string }, _component: unknown) => {
          registered.push({ name: String(spec.name), spec })
          return () => undefined
        },
      },
      effect: (fn: () => unknown) => fn(),
      yootunWorkbenchAccess: {
        whileAllowed: (_id: string, register: () => () => void) => register(),
      },
    })
    const mainSpec = registered.find(entry => entry.name === 'main')
    expect(mainSpec).toBeDefined()
    const injected = mainSpec !== undefined ? (mainSpec.spec.inject as () => WorkbenchPageProps)() : undefined
    expect(injected).toBeDefined()
    const { t, locale } = injected!
    // (a) locale 基于 ctx.locale：快照同引用，face 发布即通知座位订阅者。
    const first = locale.getSnapshot()
    expect(first).toBe(localeFace.snapshot)
    let notified = 0
    const unsubscribe = locale.subscribe(() => { notified += 1 })
    localeFace.publish({ active: 'en' })
    expect(notified).toBe(1)
    expect(locale.getSnapshot().active).toBe('en')
    unsubscribe()
    // (b) t 经 bind 读词典。
    expect(t('panel')).toBe(en['panel'])
  })
})
