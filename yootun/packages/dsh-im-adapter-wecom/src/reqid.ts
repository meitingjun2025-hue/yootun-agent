/**
 * `req_id` / `stream_id` 生成：进程内单调序列加时间戳，同一长连接内唯一即可
 * （服务端按原值回传，不做全局唯一性要求）。
 * @module @yootun/cordis-plugin-im-adapter-wecom/reqid
 */

let sequence = 0

/**
 * Build one protocol id for the given scope (`req` for commands, `stream` for
 * streamed replies).
 * @param scope - id namespace, used as the readable prefix.
 * @returns an id unique within this process.
 */
export function reqid(scope: string): string {
  sequence = (sequence + 1) % Number.MAX_SAFE_INTEGER
  return `${scope}_${Date.now().toString(36)}_${sequence.toString(36)}`
}
