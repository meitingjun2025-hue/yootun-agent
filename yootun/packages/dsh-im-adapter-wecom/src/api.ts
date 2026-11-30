/**
 * 出站命令通道：帧写出、`req_id` 关联回执、超时分类（设计规格 5.4/5.6）。所有
 * 出站命令（订阅、心跳、回复、推送、上传三步）都经 {@link WecomApi.request} /
 * {@link WecomApi.send}，回执由长连接层转交 {@link WecomApi.resolve}；非 0 回执
 * 经 errors.ts 按 errcode / errmsg 分类（订阅回执的 fatal 判定仍由 ws.ts 按
 * `code` 作出）。
 * @module @yootun/cordis-plugin-im-adapter-wecom/api
 */
import { PlatformError, type WebSocket } from '@deepseek-ai/cordis-plugin-im-core'
import { classifyReceipt } from './errors.ts'
import { reqid } from './reqid.ts'

/** One client request frame (JSON text on the wire). */
export interface WecomRequestFrame {
  cmd: string
  headers: { req_id: string }
  body?: unknown
}

/** One server receipt; the platform echoes the request's `req_id` and answers `errcode` / `errmsg`. */
export interface WecomReceipt {
  headers: { req_id: string }
  errcode: number
  errmsg?: string
  body?: unknown
}

/** One awaited receipt: settle callbacks plus the deadline timer. */
interface PendingReceipt {
  cmd: string
  resolve: (receipt: WecomReceipt) => void
  reject: (error: PlatformError) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * The one command channel of a bot. The socket reference changes per (re)connect:
 * {@link attach} swaps it in, {@link detach} fails every awaited receipt so no
 * caller outlives the connection.
 */
export class WecomApi {
  private socket: WebSocket | undefined
  private readonly pending = new Map<string, PendingReceipt>()

  /**
   * Route requests and receipts through one open socket.
   * @param socket - the socket this connection uses.
   */
  attach(socket: WebSocket): void {
    this.socket = socket
  }

  /**
   * Drop the socket and fail every awaited receipt as retryable, so callers
   * re-run their command on the next connection.
   */
  detach(): void {
    this.socket = undefined
    for (const [reqId, pending] of [...this.pending]) {
      this.forget(reqId, pending, new PlatformError('retryable', `wecom ${pending.cmd} aborted: the long connection closed`, { published: 'no' }))
    }
  }

  /** Awaited receipts not settled yet. */
  get pendingCount(): number {
    return this.pending.size
  }

  /**
   * Write one command without awaiting its receipt (the heartbeat uses this).
   * @param cmd - the `cmd` field of the frame.
   * @param body - the frame body, when the command carries one.
   * @param reqId - the id to correlate the receipt with; generated when omitted.
   * @returns the `req_id` written.
   */
  send(cmd: string, body?: unknown, reqId: string = reqid('req')): string {
    this.write({ cmd, headers: { req_id: reqId }, ...body === undefined ? {} : { body } })
    return reqId
  }

  /**
   * Write one command and await its correlated receipt.
   * @param cmd - the `cmd` field of the frame.
   * @param body - the frame body, when the command carries one.
   * @param timeoutMs - receipt deadline; a missed receipt rejects retryable.
   * @param reqId - the id to correlate the receipt with; generated when omitted.
   * @returns the platform receipt.
   */
  async request(cmd: string, body: unknown, timeoutMs: number, reqId: string = reqid('req')): Promise<WecomReceipt> {
    const promise = new Promise<WecomReceipt>((resolve, reject) => {
      const pending: PendingReceipt = {
        cmd,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.forget(reqId, pending, new PlatformError('retryable', `wecom ${cmd} timed out after ${timeoutMs} ms (req_id ${reqId})`, { published: 'no' }))
        }, timeoutMs),
      }
      this.pending.set(reqId, pending)
    })
    this.send(cmd, body, reqId)
    return await promise
  }

  /**
   * Hand one received frame here: a receipt for an awaited command settles it,
   * anything else is ignored (late receipts after a timeout have no waiter). A
   * non-0 receipt rejects with the errors.ts classification (its `code` carries
   * the errcode, which is how the WebSocket layer tells the fatal subscription
   * refusal from a retryable one).
   * @param frame - the received receipt.
   * @returns whether the frame settled an awaited command.
   */
  resolve(frame: WecomReceipt): boolean {
    const pending = this.pending.get(frame.headers.req_id)
    if (pending === undefined) return false
    clearTimeout(pending.timer)
    this.pending.delete(frame.headers.req_id)
    if (frame.errcode === 0) pending.resolve(frame)
    else pending.reject(classifyReceipt(pending.cmd, frame.errcode, frame.errmsg ?? ''))
    return true
  }

  /** Write one frame to the attached socket; a dead socket rejects every waiter retryable. */
  private write(frame: WecomRequestFrame): void {
    const socket = this.socket
    if (socket === undefined) {
      throw new PlatformError('retryable', `wecom ${frame.cmd} aborted: the long connection is not open`, { published: 'no' })
    }
    socket.send(JSON.stringify(frame))
  }

  /**
   * Forget one waiter and reject it.
   * @param reqId - the correlated id.
   * @param pending - the waiter.
   * @param error - the rejection.
   */
  private forget(reqId: string, pending: PendingReceipt, error: PlatformError): void {
    clearTimeout(pending.timer)
    this.pending.delete(reqId)
    pending.reject(error)
  }
}

/** One platform callback frame (`aibot_msg_callback` / `aibot_event_callback`), JSON text on the wire. */
export interface WecomCallbackFrame {
  cmd: string
  headers: { req_id: string }
  body?: unknown
}

/**
 * Parse one received text frame into a receipt (a frame carrying `errcode`, which carries no `cmd`) or a callback
 * frame (a `cmd` plus its body).
 * @param data - the received JSON text.
 * @returns the parsed frame, or `undefined` for anything without the required string `headers.req_id` and, for a
 *   callback, a `cmd`.
 */
export function parseFrame(data: string): WecomReceipt | WecomCallbackFrame | undefined {
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return undefined
  }
  if (value === null || typeof value !== 'object') return undefined
  const frame = value as Partial<WecomReceipt & WecomCallbackFrame>
  if (typeof frame.headers?.req_id !== 'string') return undefined
  const headers = { req_id: frame.headers.req_id }
  if (frame.body !== undefined && typeof frame.body !== 'object') return undefined
  if (typeof frame.errcode === 'number') {
    return {
      headers,
      errcode: frame.errcode,
      ...typeof frame.errmsg === 'string' ? { errmsg: frame.errmsg } : {},
      ...frame.body === undefined ? {} : { body: frame.body },
    }
  }
  if (typeof frame.cmd !== 'string') return undefined
  return { cmd: frame.cmd, headers, ...frame.body === undefined ? {} : { body: frame.body } }
}
