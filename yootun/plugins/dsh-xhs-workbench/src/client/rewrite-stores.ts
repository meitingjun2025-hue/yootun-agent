/**
 * 仿写页插件实例级存储：任务机、上传机与订阅座位
 * 一个工作台插件实例一份，从模块级单例移入本工厂——页面切走不停实例（跨页面
 * 开关保留），页面挂载 resume、卸载 stop；插件最终卸载 dispose 同步拒绝新工作、
 * 停轮询、撤销订阅座位并释放对象 URL，随后中止本实例在途的本地传输并等待已接
 * 工作结算（可等待收尾）；不因卸载取消远端任务，也不新发请求。实例之间不共享，
 * 不落浏览器存储；进程重启后不自动找回未知写入。
 * @module
 */
import { hostAction, pollUploadStatus, sendUploadBytes, startUploadSession } from './api.ts'
import { createTaskMachine, type TaskMachine, type TaskVersion } from './task-machine.ts'
import { createUploadManager, type UploadMachine } from '../upload-machine.ts'

/** 订阅座位（uSES 消费；set 时通知监听集合）。 */
class RefCounted<T> {
  private readonly listeners = new Set<() => void>()
  private value: T

  constructor(value: T) {
    this.value = value
  }

  get(): T {
    return this.value
  }

  set(value: T): void {
    this.value = value
    for (const listener of this.listeners) listener()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 撤销座位：重置值并丢弃全部监听（不通知——插件最终卸载随页面销毁）。 */
  clear(next: T): void {
    this.value = next
    this.listeners.clear()
  }
}

/** 一个插件实例持有的仿写页存储（任务机 + 上传机 + 订阅座位）。 */
export interface RewriteStores {
  /** 仿写任务状态机（实例级；页面挂载 resume、卸载 stop）。 */
  readonly taskMachine: TaskMachine
  /** 素材上传管理器（实例级；页面卸载 stopAll，插件卸载 dispose）。 */
  readonly upload: UploadMachine
  /** 任务机快照订阅座位（useSyncExternalStore）。 */
  taskSubscribe(listener: () => void): () => void
  /** 上传变更订阅座位（版本号递增驱动页面刷新）。 */
  uploadSubscribe(listener: () => void): () => void
  /**
   * 插件最终卸载：同步拒绝新工作、撤销订阅座位并释放快照与对象 URL，中止本
   * 实例在途本地传输后等待已接工作真正结算（不响应中止的等其自然放行）；不
   * 取消远端任务、不新发请求。重复调用共享同一收尾，页面暂离不走此路径。
   */
  dispose(): Promise<void>
}

/**
 * Create one plugin-instance rewrite store（任务机端口绑定本工作台同源路由）。
 * @returns the store.
 */
export function createRewriteStores(): RewriteStores {
  // 卸载收口：实例级中止器与在途登记表。tracked 覆盖任务与上传整个链路，顺序
  // 固定为「查置位 → 登记 → 启动」：卸载置位直接拒绝（请求不出本进程，机器
  // 自身 disposed 守卫丢弃后继动作、上传机归一置 failed）；未置位则先登记结算
  // promise 再启动传输，传输入口同步触发的卸载展开在途集合时已含本请求。最终
  // 卸载同步置位拒绝新工作、中止本地传输，再等待全部登记 promise 结算（收尾
  // 集合已定：卸载后的拒绝调用不再登记）。
  let disposed = false
  let disposal: Promise<void> | null = null
  const controller = new AbortController()
  const inFlight = new Set<Promise<unknown>>()
  const tracked = <T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (disposed) return Promise.reject(new Error('rewrite stores disposed'))
    const settled = Promise.withResolvers<T>()
    const promise = settled.promise
    inFlight.add(promise)
    const drop = (): void => { inFlight.delete(promise) }
    promise.then(drop, drop)
    run(controller.signal).then(settled.resolve, settled.reject)
    return promise
  }

  const taskHolder = new RefCounted<TaskMachine | null>(null)
  const uploadVersion = new RefCounted<number>(0)
  const upload = createUploadManager({
    startSession: kind => tracked(signal => startUploadSession(kind, { signal })),
    sendBytes: input => tracked(signal => sendUploadBytes(input, { signal })),
    pollStatus: ({ uploadId }) => tracked(signal => pollUploadStatus(uploadId, { signal })),
    onChange: () => { uploadVersion.set(uploadVersion.get() + 1) },
  })
  const machine = createTaskMachine({
    // 缺 ID 的判定由任务机统一拥有（成功包缺 ID = 待核对），适配层只做传输投影。
    createTask: input => tracked(async signal => {
      const res = await hostAction('task.create', { ...input }, { signal })
      return {
        taskId: typeof res.taskId === 'string' ? res.taskId : '',
        taskStatus: typeof res.taskStatus === 'string' ? res.taskStatus : 'queued',
        ...(typeof res.idempotencyKey === 'string' ? { idempotencyKey: res.idempotencyKey } : {}),
      }
    }),
    queryStatus: taskId => tracked(async signal => {
      const res = await hostAction('task.status', { taskId }, { signal })
      return {
        // 响应任务 ID 一并透传：任务机按查询目标校验归属，不采信他任务状态。
        taskId: typeof res.taskId === 'string' ? res.taskId : undefined,
        taskStatus: String(res.taskStatus ?? 'unknown'),
        currentStep: typeof res.currentStep === 'string' ? res.currentStep : undefined,
        nextStep: typeof res.nextStep === 'string' ? res.nextStep : undefined,
        errorCode: typeof res.errorCode === 'string' ? res.errorCode : undefined,
        errorMessage: typeof res.errorMessage === 'string' ? res.errorMessage : undefined,
      }
    }),
    queryResult: taskId => tracked(async signal => {
      const res = await hostAction('task.result', { taskId }, { signal })
      return {
        versions: Array.isArray(res.versions) ? res.versions as TaskVersion[] : [],
        taskId: typeof res.taskId === 'string' ? res.taskId : undefined,
        taskStatus: typeof res.taskStatus === 'string' ? res.taskStatus : undefined,
      }
    }),
    // 取消回执不再丢弃：Host 动作、taskId 投影交任务机校验目标一致。
    cancelTask: (taskId, idempotencyKey) => tracked(async signal => {
      const res = await hostAction('task.cancel', { taskId, idempotencyKey }, { signal })
      return {
        taskId: typeof res.taskId === 'string' ? res.taskId : '',
        taskStatus: typeof res.taskStatus === 'string' ? res.taskStatus : '',
      }
    }),
    onChange: () => { taskHolder.set(taskHolder.get()) },
  })
  taskHolder.set(machine)
  return {
    taskMachine: machine,
    upload,
    taskSubscribe: taskHolder.subscribe,
    uploadSubscribe: uploadVersion.subscribe,
    dispose: () => {
      // 重复 dispose 共享同一收尾；收尾 promise 先于任何同步清理回调发布——
      // 中止监听器内同步触发的重入 dispose 拿到的也是这一份，不重复清理。
      if (disposal !== null) return disposal
      disposed = true
      const settled = Promise.withResolvers<void>()
      disposal = settled.promise
      // 同步段：两机先拒绝新工作并停观察，撤销订阅座位并释放快照/素材/对象
      // URL；随后中止本实例全部在途本地传输（不取消远端任务、不新发请求）。
      machine.dispose()
      upload.dispose()
      taskHolder.clear(null)
      uploadVersion.clear(0)
      controller.abort()
      // 等待段：已接工作（含不响应中止的）逐一结算后收尾才完成；迟到回执由
      // 机器 disposed 守卫丢弃，不发通知。
      void Promise.allSettled([...inFlight]).then(() => { settled.resolve() })
      return disposal
    },
  }
}
