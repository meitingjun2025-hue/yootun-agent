/** 微信视频只允许向本代会话的可写默认聊天投递。 */
import type { ImApi, ImChatKey, ImSessionRecord } from '@deepseek-ai/dsh-im'

/**
 * 读取路由登记的目标；旧版未能唯一映射的记录没有默认聊天。
 * @param record - 当前代次的会话记录。
 * @returns 可写聊天键，未绑定或只读时为空。
 */
export function writableChat(record: ImSessionRecord | undefined): ImChatKey | undefined {
  return record?.meta?.yootunWritable === false ? undefined : record?.chat
}

/**
 * 在发送前检查当前来源及会话代次；审批期间重置或目标变化均拒绝发送。
 * @param im - 当前挂载的 IM 服务。
 * @param args - 目标聊天、消息和发起会话。
 * @returns 未获准时明确未发送，否则保留平台回执。
 */
export async function publishToSession(im: ImApi, ...args: Parameters<ImApi['send']>): ReturnType<ImApi['send']> {
  const [chat, , options] = args
  const id = options?.session
  const refused = { status: 'failed', error: 'no writable home binding' } as const
  if (id === undefined) return refused
  const record = im.sessions.get(id)
  if (record === undefined || record.sessionId !== id || writableChat(record) !== chat) return refused
  try {
    const resolved = await im.resolveChat({ session: record, kind: 'write', purpose: 'yootun-weixin-video' })
    if (resolved.key !== chat) return refused
  } catch (error: unknown) {
    // 授权尚未完成，平台没有收到发送请求。
    return { status: 'failed', error: error instanceof Error ? error.name : 'chat access denied' }
  }
  const current = im.sessions.get(id)
  if (current?.sessionId !== id || current.generation !== record.generation || current.key !== record.key
    || current.owner !== record.owner || writableChat(current) !== chat || options?.signal?.aborted) return refused
  return im.send(...args)
}
