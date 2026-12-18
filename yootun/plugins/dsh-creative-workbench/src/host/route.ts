/**
 * 创作台同源路由组装（实施单 §2.7）：在 kit `createActionRoute` 的方法、同源、
 * 体积与 action 白名单防线之上，为每个 action 绑定授权代次——开工前经注入的
 * {@linkcode CreativeRouteAccess} 即时领票，结果交付前复核票据；等待期间换人
 * （代次递增）或撤权的旧操作一律以稳定 `CREATIVE_ACCESS_UNAVAILABLE` 结束，
 * 旧结果绝不跟随新连接交付。业务 handlers 与文件读取源是**按调用票据选取**的
 * 注入面（{@linkcode CreativeHandlerSelection} / {@linkcode
 * CreativeFileSourceSelection}）：路由把开工 verify 签发的原票交给注入工厂，
 * 由装配层按该票打开对应员工代次的会话——路由层与工厂之间绝不重取当前授权，
 * 因此等待期间的换人不可能让旧请求跟随新身份执行。本模块不做任何业务裁决、
 * 不知道员工根与上游地址。二进制路由（`POST .../file`）消费真实图库租约接口：
 * 写流前完成身份与所有权校验并返回稳定 JSON；成功以当前变体实际字节数、真实
 * MIME、no-store 与 nosniff 头流式返回，`download` 变体附租约派生的安全文件
 * 名；客户端中断中止流并释放句柄；租约释放失败被消费为内部诊断，绝不成为
 * unhandled rejection。
 * @module
 */
import {
  createActionRoute,
  permitted,
  readJsonBody,
  RouteBodyTooLargeError,
  sendJson,
  type ActionHandler as KitActionHandler,
  type RouteRequest,
  type RouteResponse,
} from '@yootun/dsh-workbench-host-kit'
import type { CreativeAccessTicket } from '../identity.ts'
import { isAssetId, type AssetId } from './ids.ts'
import type { GalleryFileVariant, GalleryReadLease } from './gallery.ts'
import {
  ACTION_SCHEMAS,
  CreativeRouteError,
  FILE_BODY_LIMIT_BYTES,
  FILE_ROUTE_PATH,
  FILE_VARIANTS,
  isStableCode,
  ROUTE_CODE_PREFIX,
  ROUTE_PATH,
  safeCode,
  validateActionArgs,
  type CreativeFileSource,
  type CreativeHandlerPayload,
  type CreativeRouteAccess,
  type CreativeRouteHandlers,
  type StableErrorCode,
  type ValidatedActionArgs,
} from './protocol.ts'

/** kit 响应码组实例（路由层结构性拒绝收敛到 ROUTE_ 段）。 */
const ROUTE_CODES = {
  invalidRequest: 'CREATIVE_ROUTE_INVALID_REQUEST',
  payloadTooLarge: 'CREATIVE_ROUTE_PAYLOAD_TOO_LARGE',
  routeCodePrefix: ROUTE_CODE_PREFIX,
} as const

/** kit 自身拒绝的固定响应体（不带 detail）。 */
function refusal(reason: 'method_not_allowed' | 'forbidden' | 'unknown_action'): { status: 'error'; reason: string } {
  return { status: 'error', reason }
}

/** 校验路由组装配置：misconfiguration fails loud（装配期拒绝）。 */
function requirePositiveBytes(value: number, what: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`creative route assembly: ${what} must be a positive integer`)
  }
  return value
}

/** 文件路由的变体收窄（与图库变体常量同一事实来源）。 */
function isGalleryVariant(value: unknown): value is GalleryFileVariant {
  return typeof value === 'string' && (FILE_VARIANTS as readonly string[]).includes(value)
}

/**
 * 按调用票据选取业务 handlers 的工厂：入参是开工 verify 签发的**原票**，工厂
 * 据此打开（或合并）该票对应员工代次的会话并返回绑定该会话的 handlers。工厂
 * 内部不得重取当前授权——等待期间换人时原票已失效，工厂应以其自有口径拒绝
 * （抛稳定码错误），旧请求绝不跟随新身份执行。选取失败的稳定拒绝由 kit 经
 * `safeCode` 投影为响应。
 */
export type CreativeHandlerSelection = (ticket: CreativeAccessTicket) => CreativeRouteHandlers | Promise<CreativeRouteHandlers>

/** 按调用票据选取受控读取源的工厂（与 handlers 同一原票口径）。 */
export type CreativeFileSourceSelection = (ticket: CreativeAccessTicket) => CreativeFileSource | Promise<CreativeFileSource>

/** action 路由的依赖注入面。 */
export interface CreativeActionRouteDeps {
  /** 敏感动作的授权缝（生产为 `CreativeAccessService`，结构兼容）。 */
  readonly access: CreativeRouteAccess
  /** 按原票选取业务 handlers 的工厂（10 action 封闭分发表由工厂按会话组装）。 */
  readonly handlers: CreativeHandlerSelection
  /** action 请求体字节上限（来自插件 Config；正整数，装配期校验）。 */
  readonly maxBodyBytes: number
}

/** 文件路由的依赖注入面。 */
export interface CreativeFileRouteDeps {
  /** 读取开工前的授权缝（与 action 路由同一口径）。 */
  readonly access: CreativeRouteAccess
  /** 按原票选取受控读取源的工厂（归属校验在租约内完成）。 */
  readonly files: CreativeFileSourceSelection
  /** 内部诊断缝：句柄释放失败等非请求失败的事实；缺省静默。 */
  readonly onDiagnostic?: ((message: string) => void) | undefined
}

/**
 * 文件路由的响应面（真实 `ServerResponse` 结构兼容）。二进制体需要流式写与
 * 连接事件，比 kit JSON 面多出 write/end()/事件与可写状态。
 */
export interface CreativeFileRouteResponse {
  /** HTTP status code. */
  statusCode: number
  /** Set one response header. */
  setHeader(name: string, value: string): void
  /** Write one JSON payload（写流前的稳定错误投影）。 */
  end(payload: string): void
  /** Finish the body（二进制流结束）。 */
  end(): void
  /** Write one body chunk。 */
  write(chunk: Uint8Array): boolean
  /** Subscribe to a connection event（客户端中断、完成与背压恢复判定）。 */
  on(event: 'close' | 'finish' | 'drain', listener: () => void): unknown
  /** `end()` 是否已被调用（中断判定：close 且未 writableEnded 即客户端中断）。 */
  readonly writableEnded: boolean
  /** 强制终止底层连接（中断时丢弃剩余响应）。 */
  destroy(): void
}

/** The file route's request face（kit RouteRequest 同面：IncomingMessage 结构兼容）。 */
export type CreativeFileRouteRequest = RouteRequest

/** 消费一个租约释放结果：失败是内部事实，经诊断缝可见，绝不成 unhandled rejection。 */
async function releaseLease(lease: GalleryReadLease, deps: CreativeFileRouteDeps): Promise<void> {
  try {
    await lease.close()
  } catch (error: unknown) {
    const ioCode = (error as NodeJS.ErrnoException).code
    const suffix = typeof ioCode === 'string' ? ` (${ioCode})` : ''
    deps.onDiagnostic?.(`creative file route: read lease release failed${suffix}`)
  }
}

/** 写流前的稳定错误 JSON：状态映射与 action 路由同口径（ROUTE_ 段 400、超体积 413、其余 200）。 */
function sendStableError(res: CreativeFileRouteResponse, error: unknown): void {
  const reason = safeCode(error)
  const status = reason === ROUTE_CODES.payloadTooLarge ? 413 : reason.startsWith(ROUTE_CODE_PREFIX) ? 400 : 200
  sendJson(res, status, { status: 'error', reason })
}

/** 把按票选取工厂包装成带代次绑定的 kit 分发表。 */
function bindHandlers(selectHandlers: CreativeHandlerSelection, access: CreativeRouteAccess): Record<string, KitActionHandler<'ok', StableErrorCode, ValidatedActionArgs>> {
  const accessUnavailable = (): CreativeHandlerPayload => ({ status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE' })
  /** 按判别键分发到强类型 handler（联合自动收窄，无断言）。 */
  const invoke = async (handlers: CreativeRouteHandlers, args: ValidatedActionArgs): Promise<CreativeHandlerPayload> => {
    switch (args.action) {
      case 'bootstrap': return handlers.bootstrap()
      case 'create': return handlers.create(args)
      case 'recent': return handlers.recent(args)
      case 'run': return handlers.run(args)
      case 'resumeQuery': return handlers.resumeQuery(args)
      case 'retrySave': return handlers.retrySave(args)
      case 'gallery': return handlers.gallery(args)
      case 'asset': return handlers.asset(args)
      case 'setFavorite': return handlers.setFavorite(args)
      case 'deleteAsset': return handlers.deleteAsset(args)
      case 'removeRun': return handlers.removeRun(args)
      case 'imageTaskLookup': return handlers.imageTaskLookup(args)
    }
  }
  const bound: Record<string, KitActionHandler<'ok', StableErrorCode, ValidatedActionArgs>> = {}
  for (const action of Object.keys(ACTION_SCHEMAS)) {
    bound[action] = async (args) => {
      const ticket = await access.verify()
      if (ticket === null) return accessUnavailable()
      // 按开工原票选取 handlers：装配层据此打开该票的员工代次会话（选取失败
      // 的稳定拒绝由 kit 按白名单投影；绝不重取当前授权跟随换人）。
      const payload = await invoke(await selectHandlers(ticket), args)
      // 结果交付前复核发起票据：等待期间代次变化（换员工/撤权/卸载）的旧操作
      // 不得把本人结果交给新连接。
      if (!ticket.isCurrent()) return accessUnavailable()
      return payload
    }
  }
  return bound
}

/**
 * 组装同源 action 路由（`POST {@linkcode ROUTE_PATH}`）：kit 的方法/同源/体
 * 积/action 白名单防线 + 封闭参数校验 + 每动作授权代次绑定。
 * @param expectedOrigin - 本 webServer 绑定的精确 origin 提供器。
 * @param deps - 授权缝、业务 handlers 与请求体上限。
 * @returns the webServer route handler.
 */
export function createCreativeRouteHandler(expectedOrigin: () => string, deps: CreativeActionRouteDeps): (req: RouteRequest, res: RouteResponse) => Promise<void> {
  const maxBodyBytes = requirePositiveBytes(deps.maxBodyBytes, 'maxBodyBytes')
  return createActionRoute<'ok', StableErrorCode, ValidatedActionArgs>({
    expectedOrigin,
    actionSchemas: ACTION_SCHEMAS,
    validate: (action, body) => validateActionArgs(action, body),
    handlers: bindHandlers(deps.handlers, deps.access),
    codes: ROUTE_CODES,
    safeCode,
    isStableCode,
    maxBodyBytes,
  })
}

/**
 * 组装同源二进制路由（`POST {@linkcode FILE_ROUTE_PATH}`）：与 action 路由同
 * 口径校验方法、同源、体积、封闭形状与身份，再经真实图库租约接口流式返回当
 * 前变体字节。成功头 `no-store` + `nosniff` + 真实 MIME + 当前变体实际字节
 * 数；`download` 附安全下载名；写流后出错只中断并释放句柄，不再写 JSON。
 * @param expectedOrigin - 本 webServer 绑定的精确 origin 提供器。
 * @param deps - 授权缝、受控读取源与诊断缝。
 * @returns the webServer route handler.
 */
export function createCreativeFileRouteHandler(expectedOrigin: () => string, deps: CreativeFileRouteDeps): (req: CreativeFileRouteRequest, res: CreativeFileRouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, refusal('method_not_allowed'))
      return
    }
    if (!permitted(req, expectedOrigin())) {
      sendJson(res, 403, refusal('forbidden'))
      return
    }
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req, { maxBytes: FILE_BODY_LIMIT_BYTES })
    } catch (error: unknown) {
      if (error instanceof RouteBodyTooLargeError) {
        sendJson(res, 413, { status: 'error', reason: ROUTE_CODES.payloadTooLarge })
        return
      }
      throw error
    }
    const assetIdRaw = body['assetId']
    const variantRaw = body['variant']
    if (typeof assetIdRaw !== 'string' || !isAssetId(assetIdRaw)) {
      sendStableError(res, new CreativeRouteError('file assetId fails the expected format'))
      return
    }
    if (!isGalleryVariant(variantRaw)) {
      sendStableError(res, new CreativeRouteError('file variant is not an allowed value'))
      return
    }
    const variant: GalleryFileVariant = variantRaw
    const assetId: AssetId = assetIdRaw
    const ticket = await deps.access.verify()
    if (ticket === null) {
      sendJson(res, 200, { status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE' })
      return
    }
    let lease: GalleryReadLease
    try {
      // 按开工原票选取受控读取源：装配层据此打开该票员工代次的图库租约接口
      // （绝不重取当前授权跟随换人）。
      const files = await deps.files(ticket)
      lease = await files.openRead(assetId, variant)
    } catch (error: unknown) {
      // 归属、删除标记与缺件都在租约内裁决：写流前的稳定 JSON，绝不泄露存在性之外的事实。
      sendStableError(res, error)
      return
    }
    // 打开租约的等待期间票据失效：关闭句柄并按暂停访问结束，旧读取不跟随新连接。
    if (!ticket.isCurrent()) {
      await releaseLease(lease, deps)
      sendJson(res, 200, { status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE' })
      return
    }
    try {
      res.statusCode = 200
      res.setHeader('cache-control', 'no-store')
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('content-type', lease.mime)
      res.setHeader('content-length', String(lease.bytes))
      if (variant === 'download') {
        res.setHeader('content-disposition', `attachment; filename="${lease.downloadName}"`)
      }
      const stream = lease.handle.createReadStream({ autoClose: false })
      // 手动背压泵：write 的 false 返回暂停读，drain 恢复；句柄关闭由租约统一
      // 负责（autoClose:false，消费完成后流不再有 close 事件）。流消费完成
      // （end）即显式结束响应：keep-alive 连接据此复用、租约在 finally 释放——
      // 遗漏 end 会让 Content-Length 到齐而响应不结束，租约被占用直到收尾预算
      // 强制关闭。完成、客户端中断与读错误都只触发一次收尾。
      await new Promise<void>((resolve) => {
        let settled = false
        const done = (): void => { if (!settled) { settled = true; resolve() } }
        res.on('close', () => {
          // 客户端中断（close 且未正常结束）：中止流，句柄统一在 finally 释放。
          if (!res.writableEnded) stream.destroy()
          done()
        })
        res.on('finish', done)
        res.on('drain', () => { stream.resume() })
        stream.on('error', () => {
          if (!res.writableEnded) res.destroy()
          done()
        })
        stream.on('end', () => {
          if (!res.writableEnded) res.end()
        })
        stream.on('close', done)
        stream.on('data', (chunk) => {
          if (typeof chunk === 'string') {
            // createReadStream 未设编码：字符串块不可达；防御性折叠为错误终态。
            stream.destroy()
            done()
            return
          }
          if (!res.write(chunk)) stream.pause()
        })
      })
    } finally {
      await releaseLease(lease, deps)
    }
  }
}

export { FILE_BODY_LIMIT_BYTES, FILE_ROUTE_PATH, ROUTE_PATH, validateActionArgs }
export { ACTION_SCHEMAS, isStableCode, safeCode, STABLE_ERROR_CODES } from './protocol.ts'
export type { ActionSchema, CreativeHandlerPayload, CreativeRouteAccess, CreativeFileSource, CreativeRouteHandlers, StableErrorCode, ValidatedActionArgs } from './protocol.ts'
