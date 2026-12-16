/**
 * 固定回复与付费动作的本轮证据：从公开 Session 事件读取当前轮的已消费 relay
 * 用户消息与 assistant 批次声明，供入站认领与独占裁决使用。只读取事件，不
 * 判断话意，不写任何状态；读取面缺席或本轮边界不可证明时一切证据不足。
 * @module
 */
import type { ConsumedRelayMessage } from './intake.ts'

/** 工具执行可见的会话读取面；与工具层的 `TurnEventWindow` 结构同形。 */
export interface TurnEventReader {
  /** 会话 id。 */
  readonly id: string
  /** 日志长度；尾部窗口从此倒退。 */
  readonly seq?: number
  /** 尾部事件读取；生产 Session 提供，缺席时证据不足。 */
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly unknown[]>
}

/** 当前轮的证据聚合；`bounded` 为 false 时各聚合为空且不构成任何授权。 */
export interface TurnEvidence {
  /** 本轮已进入 step 的用户消息，按事件顺序；IM relay 之外的一并保留，由认领方过滤。 */
  readonly consumedMessages: readonly ConsumedRelayMessage[]
  /** 当前批次声明的工具调用 id，按声明顺序去重。 */
  readonly declaredCallIds: readonly string[]
  /** 当前批次声明的工具调用总数。 */
  readonly declaredToolCalls: number
  /** 本轮（含先前步骤）是否已有将随轮末输出渲染器发送的正文。 */
  readonly hasText: boolean
  /** 是否在窗口内取得了本轮边界（`turn/start`）；false 时证据不足。 */
  readonly bounded: boolean
}

/** 批次证据的尾部事件窗口大小；覆盖一个 turn 的完整长度。 */
const TURN_EVENT_WINDOW = 128

/**
 * 判断一个未知值是否是普通对象；Session 事件按公开形状窄化读取。
 * @param value - 事件载荷中的节点。
 * @returns 该节点可作为键到未知值的记录读取时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 从窗口内事件提取当前轮证据：取最近一个 `turn/start` 之后的事件聚合
 * `user/message` 载荷（`id` 与 `source`），消费证据覆盖整轮。非空 assistant
 * 正文同样聚合整轮：官方 IM 的回复正文按轮次累积、轮末才经 `yootun-text`
 * 发出，先前步骤的正文仍未发出、将与当前批次一起投递，同样构成独占障碍。
 * 工具调用声明只聚合本轮最后一个 `step/start` 之后声明的 assistant 批次——
 * 先前步骤的调用已经执行完毕，静默的只读调用不阻断当前批次的独占。窗口内
 * 没有 `turn/start` 时本轮边界不可证明，证据为空。
 * @param events - 尾部窗口内的事件快照。
 * @returns 当前轮证据。
 */
function evidenceOf(events: readonly unknown[]): TurnEvidence {
  let boundary = -1
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (isRecord(event) && event.type === 'turn/start') {
      boundary = index
      break
    }
  }
  if (boundary < 0) {
    return { consumedMessages: [], declaredCallIds: [], declaredToolCalls: 0, hasText: false, bounded: false }
  }
  let batchBoundary = boundary
  for (let index = boundary + 1; index < events.length; index += 1) {
    const event = events[index]
    if (isRecord(event) && event.type === 'step/start') batchBoundary = index
  }
  const consumedMessages: ConsumedRelayMessage[] = []
  const declaredCallIds: string[] = []
  let declaredToolCalls = 0
  let hasText = false
  for (let index = boundary + 1; index < events.length; index += 1) {
    const event = events[index]
    if (!isRecord(event) || !isRecord(event.data)) continue
    if (event.type === 'user/message') {
      const { id, source } = event.data
      if (typeof id !== 'string' || !isRecord(source)) continue
      const kind = typeof source.kind === 'string' ? source.kind : ''
      const form = typeof source.form === 'string' ? source.form : ''
      consumedMessages.push({ id, source: { kind, form } })
      continue
    }
    if (event.type !== 'assistant/message') continue
    const message = event.data.message
    const blocks = isRecord(message) && Array.isArray(message.content) ? message.content : []
    for (const block of blocks) {
      if (!isRecord(block)) continue
      // 正文按整轮聚合：轮末 yootun-text 发送的是全轮累积的正文，先前步骤的
      // 正文也尚未发出。
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') hasText = true
      // 工具声明只看当前批次：先前步骤的调用已经执行完毕，不构成独占障碍。
      if (index > batchBoundary && block.type === 'tool-call' && typeof block.id === 'string') {
        declaredToolCalls += 1
        if (!declaredCallIds.includes(block.id)) declaredCallIds.push(block.id)
      }
    }
  }
  return { consumedMessages, declaredCallIds, declaredToolCalls, hasText, bounded: true }
}

/**
 * 读取当前轮证据：读会话尾部窗口并切分本轮。读取面缺席或读取失败时为
 * undefined，按证据不足处理，不发送固定回复、不授权付费。
 * @param session - 工具执行会话。
 * @returns 当前轮证据；读取面缺席或读取失败时为 undefined。
 */
export async function readTurnEvidence(session: TurnEventReader): Promise<TurnEvidence | undefined> {
  const readEvents = session.readEvents
  if (readEvents === undefined) return undefined
  let events: readonly unknown[]
  try {
    const fromSeq = typeof session.seq === 'number' ? Math.max(0, session.seq - TURN_EVENT_WINDOW) : undefined
    events = await readEvents.call(session, fromSeq)
  } catch {
    return undefined
  }
  return evidenceOf(events)
}

/**
 * 判定一次调用是否处在独占的末次工具批次：本轮有边界证据、当前批次恰好只声
 * 明了一次工具调用且就是本次调用、且整轮没有将随轮末 `yootun-text` 一起发送
 * 的正文。先前步骤已完成且无正文的调用不影响本批独占；本轮任何非空正文、
 * 当前批次混批、丢证或其他调用均为 false，调用方不得发送固定回复、不得执行
 * 付费动作。
 * @param evidence - 当前轮证据；undefined 视为证据不足。
 * @param callId - 本次执行的调用 id。
 * @returns 当前批次独占且整轮无正文时为 true。
 */
export function exclusiveBatchOf(evidence: TurnEvidence | undefined, callId: string | undefined): boolean {
  if (evidence === undefined || !evidence.bounded || callId === undefined) return false
  return evidence.declaredToolCalls === 1 && evidence.declaredCallIds.includes(callId) && !evidence.hasText
}
