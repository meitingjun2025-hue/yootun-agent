/**
 * 固定回复与付费动作的本轮证据：从公开 Session 事件读取当前轮的已消费 relay
 * 用户消息与 assistant 批次声明，供入站认领与资格裁决使用。只读取事件，不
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
  /** 当前入站段（最后一个含用户消息的 step 起）的消息，按事件顺序；IM relay 之外的一并保留，由认领方过滤。 */
  readonly consumedMessages: readonly ConsumedRelayMessage[]
  /** 当前批次声明的工具调用 id，按声明顺序去重。 */
  readonly declaredCallIds: readonly string[]
  /** 当前批次声明的工具调用总数。 */
  readonly declaredToolCalls: number
  /** 当前入站段内是否已有将随轮末输出渲染器发送的正文。 */
  readonly hasText: boolean
  /** 整轮（含先前入站段）是否仍有未随轮末渲染发出的正文。 */
  readonly hasUnsentText: boolean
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
 * 从窗口内事件提取当前轮证据：取最近一个 `turn/start` 之后的事件，以最后一个
 * 含用户消息的 step 为当前入站段——用户在轮中插入的独立新入站 step 开启新段，
 * 先前段（旧消息与对旧消息的响应正文）不构成当前授权段的证据或障碍；同一段
 * 内的全部消息保留，混合入站交认领方拒绝。载荷形状无效的消息同样开启新段
 * （它不能授权，认领方按证据不足拒绝）。当前段聚合 `user/message` 载荷（`id`
 * 与 `source`）与非空 assistant 正文；整轮非空正文另聚合为 `hasUnsentText`，
 * 供收场前核对未发出的先前段回答。工具调用声明只聚合本轮最后一个 `step/start`
 * 之后声明的 assistant 批次——先前步骤的调用已经执行完毕，静默的只读调用不
 * 阻断当前批次。窗口内没有 `turn/start` 时本轮边界不可证明，证据为空。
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
    return { consumedMessages: [], declaredCallIds: [], declaredToolCalls: 0, hasText: false, hasUnsentText: false, bounded: false }
  }
  // 入站段锚：最后一个含用户消息的 step 的起点；消息先于任何 step 到达时按
  // 消息自身位置锚定。同一 step 的多条消息同段保留，跨 step 的旧入站被隔离。
  let segmentStart = boundary
  let batchBoundary = boundary
  for (let index = boundary + 1; index < events.length; index += 1) {
    const event = events[index]
    if (!isRecord(event)) continue
    if (event.type === 'step/start') batchBoundary = index
    if (event.type === 'user/message') segmentStart = Math.min(batchBoundary, index)
  }
  const consumedMessages: ConsumedRelayMessage[] = []
  const declaredCallIds: string[] = []
  let declaredToolCalls = 0
  let hasText = false
  let hasUnsentText = false
  for (let index = boundary + 1; index < events.length; index += 1) {
    const event = events[index]
    if (!isRecord(event) || !isRecord(event.data)) continue
    if (event.type === 'user/message' && index >= segmentStart) {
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
      // 正文按所在入站段聚合：段内正文将与当前批次的固定回复一起投递，取消付
      // 费与固定发送资格；先前段的正文属于对旧消息的回答，只计入整轮未发正文。
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        if (index > segmentStart) hasText = true
        hasUnsentText = true
      }
      // 工具声明只看当前批次：先前步骤的调用已经执行完毕，不构成资格障碍。
      if (index > batchBoundary && block.type === 'tool-call' && typeof block.id === 'string') {
        declaredToolCalls += 1
        if (!declaredCallIds.includes(block.id)) declaredCallIds.push(block.id)
      }
    }
  }
  return { consumedMessages, declaredCallIds, declaredToolCalls, hasText, hasUnsentText, bounded: true }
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
 * 明了一次工具调用且就是本次调用、且当前入站段没有将随轮末输出渲染器一起发
 * 送的正文。段内正文与确认、补发等付费动作同轮投递会造成混淆，取消资格；重
 * 复占用另由入站授权的一次性认领与幂等键防护。跨 step 独立新入站开启的新段
 * 不带先前段的正文与调用——旧回答不阻断新入站后的确认。当前批次混批、丢证、
 * 无边界或段内有正文均为 false，调用方不得发送固定回复、不得执行付费动作。
 * @param evidence - 当前轮证据；undefined 视为证据不足。
 * @param callId - 本次执行的调用 id。
 * @returns 当前批次独占且段内无正文时为 true。
 */
export function exclusiveBatchOf(evidence: TurnEvidence | undefined, callId: string | undefined): boolean {
  if (evidence === undefined || !evidence.bounded || callId === undefined) return false
  return evidence.declaredToolCalls === 1 && evidence.declaredCallIds.includes(callId) && !evidence.hasText
}

/**
 * 判定一次调用在受控交付后能否结束回合：发送资格成立且整轮没有仍会随轮末渲
 * 染发出的正文（含先前段）。收场后轮次立即进入终态，先前段的回答会在受理通
 * 知之后才孤立发出、把旧事实误报成最新结论；带整轮正文的批次只发送不收场，
 * 让正文按轮次连贯发出。
 * @param evidence - 当前轮证据；undefined 视为证据不足。
 * @param callId - 本次执行的调用 id。
 * @returns 可在不迟发先前段回答的前提下结束回合时为 true。
 */
export function settleBatchOf(evidence: TurnEvidence | undefined, callId: string | undefined): boolean {
  return exclusiveBatchOf(evidence, callId) && evidence?.hasUnsentText === false
}
