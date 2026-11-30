/**
 * 进程内假企微平台（设计规格 5.11）：本身就是一个 EventTarget 占位 socket，经
 * `http/websocket` 钩子交付给适配器；解析适配器发出的 JSON 文本帧，自动回执
 * 订阅 / 心跳 / 回复 / 推送 / 上传三步命令；`push` 注入回调，`kick` 模拟被另
 * 一部署踢下线，`media` 产出密文与 per-URL aeskey 供 `http/fetch` 钩子返回。
 * 所有命令帧记录在 `sent(cmd)` 可查。
 * @module
 */
import { randomBytes } from 'node:crypto'
import { encryptWecomMedia } from './wecom-crypto.ts'

/** One command the adapter sent, with its `req_id` and body. */
export interface RecordedCommand {
  cmd: string
  reqId: string
  body?: unknown
}

/** A media asset the platform handed out: its download URL, per-URL aeskey (base64) and lifetime. */
export interface FakeMedia {
  url: string
  aeskey: string
}

/**
 * The stand-in platform socket. The adapter opens the protocol as soon as the
 * transport fires `open`; every received frame is a JSON text payload of a
 * `message` event.
 */
export class FakeWecomPlatform extends EventTarget {
  url = 'wss://openws.work.weixin.qq.com'
  protocol = ''
  readyState: 0 | 1 | 2 | 3 = 1
  binaryType: 'blob' | 'arraybuffer' = 'arraybuffer'
  bufferedAmount = 0
  extensions = ''
  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSING = 2
  readonly CLOSED = 3
  onopen: ((event: Event) => unknown) | null = null
  onmessage: ((event: MessageEvent) => unknown) | null = null
  onerror: ((event: Event) => unknown) | null = null
  onclose: ((event: CloseEvent) => unknown) | null = null

  /** Test-internal state, kept public so the platform stays structurally comparable with the socket type. */
  readonly commands: RecordedCommand[] = []
  readonly ciphertexts = new Map<string, Buffer>()
  subscribeError: { errcode: number; errmsg: string } | undefined
  /** Set by {@link withholdSubscribe}: `aibot_subscribe` frames get no receipt at all. */
  holdSubscribe = false
  mediaCount = 0
  closed = false

  /** The transport is open; the adapter starts the protocol as soon as it is. */
  open(): void {
    this.dispatchEvent(new Event('open'))
  }

  /**
   * One frame the adapter sent. Commands are recorded and answered in place:
   * every `aibot_*` command gets an `errcode` 0 receipt (a `setSubscribeError`
   * failure replaces the subscription receipt).
   * @param data - what the adapter wrote; must be JSON text.
   */
  send(data: unknown): void {
    if (typeof data !== 'string') throw new TypeError('wecom platform frames are JSON text')
    let frame: { cmd?: unknown; headers?: { req_id?: unknown }; body?: unknown }
    try {
      frame = JSON.parse(data) as typeof frame
    } catch {
      throw new TypeError(`wecom platform received a non-JSON frame: ${data.slice(0, 100)}`)
    }
    const cmd = typeof frame.cmd === 'string' ? frame.cmd : ''
    const reqId = typeof frame.headers?.req_id === 'string' ? frame.headers.req_id : ''
    this.commands.push({ cmd, reqId, body: frame.body })
    if (cmd.startsWith('aibot_')) {
      if (cmd === 'aibot_subscribe') {
        if (this.holdSubscribe) return
        const error = this.subscribeError
        this.push({
          headers: { req_id: reqId },
          errcode: error?.errcode ?? 0,
          errmsg: error?.errmsg ?? 'ok',
        })
        return
      }
      this.push({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' })
    }
  }

  /**
   * Deliver one callback frame to the adapter (`aibot_msg_callback` /
   * `aibot_event_callback`).
   * @param frame - the frame; a missing `headers.req_id` is filled in.
   */
  push(frame: Record<string, unknown>): void {
    const headers = frame.headers as { req_id?: unknown } | undefined
    const complete = {
      ...frame,
      headers: { req_id: `evt-${this.commands.length}-${randomBytes(4).toString('hex')}`, ...headers },
    }
    this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(complete) }))
  }

  /** Simulate a transport loss: the socket reports closed and the adapter's close handler runs. */
  close(code = 1000, reason = ''): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason }))
  }

  /** Kick this deployment: push `disconnected_event`, then close the socket (design §4.1). */
  kick(): void {
    this.push({ cmd: 'aibot_event_callback', headers: { req_id: `kick-${randomBytes(4).toString('hex')}` }, body: { event: { eventtype: 'disconnected_event' } } })
    this.close(1000, 'displaced by another deployment')
  }

  /**
   * Fail the next subscription receipt (bad credentials) with `fatal` semantics.
   * @param errcode - the platform errcode.
   * @param errmsg - the platform message.
   */
  setSubscribeError(errcode: number, errmsg: string): void {
    this.subscribeError = { errcode, errmsg }
  }

  /**
   * Withhold the subscription receipt: the platform never answers `aibot_subscribe`, so the adapter's request runs
   * into its deadline (transient-loss semantics, no platform errcode).
   */
  withholdSubscribe(): void {
    this.holdSubscribe = true
  }

  /** Clear both subscription faults, restoring the always-`ok` receipt. */
  resetSubscribeFaults(): void {
    this.holdSubscribe = false
    this.subscribeError = undefined
  }

  /**
   * Register one media asset the platform serves: the ciphertext is bound to a fresh download URL, the per-URL aeskey
   * rides in the returned record (a message body would carry both).
   * @param plaintext - the clear bytes an inbound message's media decodes to.
   * @returns the download URL and the base64 aeskey.
   */
  media(plaintext: Buffer): FakeMedia {
    this.mediaCount += 1
    const url = `https://openws.work.weixin.qq.com/wwmedia/fake-${String(this.mediaCount).padStart(4, '0')}`
    const aeskey = randomBytes(44)
    this.ciphertexts.set(url, encryptWecomMedia(plaintext, aeskey))
    return { url, aeskey: aeskey.toString('base64') }
  }

  /**
   * Answer one adapter media fetch through the `http/fetch` hook: the registered ciphertext bytes.
   * @param url - the URL the adapter fetches.
   * @returns the ciphertext response, or a 404 for an unknown/expired URL.
   */
  respondFetch(url: string): Response {
    const ciphertext = this.ciphertexts.get(url)
    if (ciphertext === undefined) return new Response('media not found', { status: 404 })
    return new Response(new Uint8Array(ciphertext))
  }

  /**
   * The recorded commands of one kind, in order.
   * @param cmd - the `cmd` to filter by.
   * @returns the recorded frames.
   */
  sent(cmd: string): RecordedCommand[] {
    return this.commands.filter(command => command.cmd === cmd)
  }
}
