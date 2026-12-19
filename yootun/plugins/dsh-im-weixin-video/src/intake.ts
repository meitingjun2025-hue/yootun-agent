/**
 * 微信视频工作流的入站登记：真实文字确认必须来自经路由投递的平台用户消息。
 * 路由在投递前登记到达事实，投递成功补全、失败撤销；确认时一次性消费。
 * 确认资格由本轮已消费的 relay 用户消息认领（`claimArrival`），不读最新
 * trigger；派发前用 `hasNewerInbound` 检验有无更新入站。登记上下文保存到达
 * 时的草稿身份、托管会话代次与收图状态：真实私聊键按键内原用户核对发送者，
 * 收图未静时到达版本不可凭信。展示完成把当次身份锁定为展示授权
 * （`markDisplayed`），登记与消费都按同一派生核对：展示后登记前漂移、登记
 * 期间双主、借父或无精确记录的到达不携带授权。不依赖展示锁的动作（补发、取
 * 链接）改按会话身份门消费：到达身份四项成分齐全时固化进登记，消费时与当前
 * 身份全项比较。图片登记的收集终局由收图流程
 * 经 `markCollected` 标记，`uncollectedIdsOf` 供确认侧同步读取在途图片。
 * 本模块只保存确认资格所需的最小字段，不保存对话正文，不判断话意；展示授权
 * 只存进程内，不落持久化。
 * @module
 */
import { writableChat } from './session-chat.ts'
import { createHash } from 'node:crypto'
import type { Element } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImMessage, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { imageIdsOf } from './collect.ts'
import { sessionOwnershipOf, type OperationOwnership } from './operation-store.ts'

/** 一条已登记入站的最小事实；`shownRevisionAtArrival` 是登记瞬间草稿已展示的版本。 */
export interface ArrivalRecord {
  /** 原始消息键；确认时按它消费。 */
  readonly messageKey: string
  /** 真实投递的用户消息 id：`im-` 加 `sha256(sessionId + "|" + deliveryId)` 的十六进制前 32 位。 */
  readonly deliveryMessageId: string
  /** 平台发送者 id。 */
  readonly senderId: string
  /** 到达时的聊天键；认领时与原主聊天核对。 */
  readonly chatKey: string
  /** 消息来源通道。 */
  readonly via: string
  /** 是否平台自身回声。 */
  readonly self: boolean
  /** 消息种类；只有引文外带本人独立正文、无媒体的文字消息才可能成为确认。 */
  readonly textual: boolean
  /** 独立选图指令中的发送序号，复合请求不登记。 */
  readonly selectionOrdinal?: number | undefined
  /** 有独立文字但不是单一的按序号选图指令。 */
  readonly needsFollowup?: boolean
  readonly quickReply?: 'progress' | 'current' | 'resend' | 'link' | 'templates' | undefined
  /** 会话内到达顺序；首次登记时分配，同键重投复用原记录不重排。 */
  readonly arrivalSeq: number
  /** 登记时草稿已展示的版本；未展示或到达时收图未静（`collectUnsettled`）时为 undefined。 */
  readonly shownRevisionAtArrival: number | undefined
  /** 到达时的草稿 id；注册上下文未提供（草稿身份不可考）时为 undefined。 */
  readonly draftId: string | undefined
  /** 到达时的托管会话代次；注册方不是精确托管会话记录时为 undefined。 */
  readonly generation: number | undefined
  /** 消息携带的图片媒体 id，按出现顺序；无图片的消息为空。 */
  readonly mediaIds: readonly string[]
  /** 登记时与展示锁定核对相符的展示授权；展示前登记、身份漂移期间登记或无精确记录时为 undefined，不可凭信。 */
  readonly authority: DisplayAuthority | undefined
  /** 到达时固化的完整会话身份；登记上下文任一成分缺席（借父、双主、归属不全）时为 undefined，不可凭信。 */
  readonly identity: ArrivalIdentity | undefined
  /** 投递已成功；补全之前登记不可消费。 */
  admitted: boolean
  /** 图片收集已终局：进入收图账本或登记失败撤销；图片在途期间为 false。 */
  collected: boolean
  /** 是否已被一次确认消费。 */
  consumed: boolean
}

/**
 * 一次展示的授权锁定：展示完成时按当次精确会话记录与草稿固化，登记与消费按
 * 同一派生核对。任一成分变化即不相符——宁可拒绝授权，不向漂移后的身份放行。
 */
export interface DisplayAuthority {
  /** 展示时的草稿 id。 */
  readonly draftId: string
  /** 展示授予的版本。 */
  readonly revision: number
  /** 展示时的托管会话代次。 */
  readonly generation: number
  /** 展示时的唯一可写主聊天键。 */
  readonly chat: string
  /** 展示时的微信机器人 id。 */
  readonly botId: string
  /** 展示时固化的归属材料（所有者、工作区与稳定键摘要及预设）。 */
  readonly ownership: OperationOwnership
}

/**
 * 到达时固化的会话身份：登记上下文四项成分齐全时按当次精确记录固化，与展示
 * 授权无关。任一成分缺席（借父、双主、归属不全）都不固化——身份不可考的到达
 * 不得在身份恢复后冒充有效登记。
 */
export interface ArrivalIdentity {
  /** 到达时的托管会话代次。 */
  readonly generation: number
  /** 到达时的唯一可写主聊天键。 */
  readonly chat: string
  /** 到达时的微信机器人 id。 */
  readonly botId: string
  /** 到达时固化的归属材料。 */
  readonly ownership: OperationOwnership
}

/** 一次登记或消费可依据的会话身份事实；成分缺席表示该轴不可核实，不参与赋权。 */
export interface SessionIdentity {
  /** 精确记录的托管会话代次；借到的父记录或无记录时为 undefined。 */
  readonly generation: number | undefined
  /** 唯一可写主绑定聊天键；没有或多条并存时为 undefined。 */
  readonly chat: string | undefined
  /** 唯一可写主聊天对应的微信机器人 id；聊天不可考时为 undefined。 */
  readonly botId: string | undefined
  /** 归属材料；所有者、稳定键、工作区或预设缺席时不固化。 */
  readonly ownership: OperationOwnership | undefined
}

/** 登记一次到达时可提供的上下文事实；全部成员可选，与三参调用兼容。 */
export interface ArrivalContext {
  /** 到达时的草稿 id；由调用方从草稿账本读取。 */
  readonly draftId?: string | undefined
  /** 到达时的托管会话代次；只允许精确托管会话记录（`record.sessionId === sessionId`）提供。 */
  readonly generation?: number | undefined
  /** 到达时的唯一可写主聊天键；可解析出原用户段（`|user:` 之后整段）时，发送者不符的登记被拒绝。 */
  readonly homeChat?: string | undefined
  /** 到达时的微信机器人 id；由调用方从唯一可写主聊天键解析。 */
  readonly botId?: string | undefined
  /** 到达时从精确会话记录固化的归属材料；任一成分缺席时不提供。 */
  readonly ownership?: OperationOwnership | undefined
  /** 到达时收图流程未静（在途图片、待判定图片或未结清轮次）；置位后到达版本不可凭信。 */
  readonly collectUnsettled?: boolean | undefined
}

/** 一次登记的完成句柄；路由按投递结果补全或撤销，只影响本次登记。 */
export interface ArrivalHandle {
  /** 投递成功后补全：登记进入可消费集合。 */
  complete(): void
  /** 投递失败后撤销：只撤销本次预占，不影响其他重投已成功的登记。 */
  revoke(): void
}

/**
 * 本轮已消费的一条用户消息证据，取自公开 Session `user/message` 事件载荷
 * （`packages/llm/llm/src/message.ts` 的 `UserMessage`）：`id` 是事件载荷的
 * `message.id`，`source` 是载荷的 `message.source`。IM 投递写入的真实入站是
 * `kind='im'` 且 `form='relay'`（`packages/experimental/im/src/sessions.ts`）。
 */
export interface ConsumedRelayMessage {
  /** Session 事件载荷的 `message.id`。 */
  readonly id: string
  /** Session 事件载荷的 `message.source`。 */
  readonly source: { readonly kind: string; readonly form: string }
}

/** 认领一次确认资格所需的证据：本轮已消费的用户消息与所有权记录的身份。 */
export interface RelayClaimInput {
  /** 本轮已消费的用户消息事件，按消费顺序；由调用方从当前轮的会话投影取得，不收旧轮或最新 trigger。 */
  readonly events: readonly ConsumedRelayMessage[]
  /** 原主聊天键，来自所有权记录；与登记的到达聊天不符即拒绝。 */
  readonly homeChat: string
  /** 原用户发送者 id，来自所有权记录；与登记的发送者不符即拒绝。 */
  readonly senderId: string
  /**
   * 当前精确会话记录的身份事实；提供时认领还核对登记携带的展示授权，登记无
   * 授权或身份已漂移都拒绝。缺省与旧调用方兼容，不做展示授权核对。
   */
  readonly authority?: SessionIdentity | undefined
  /**
   * 与展示授权无关的会话身份门；提供时认领要求登记携带到达时固化的完整身份，
   * 且与它全项一致（代次、唯一主聊天、机器人、归属材料）。供不依赖草稿展示锁
   * 的动作（补发、取链接）消费：双主、借父或归属不全期间到达的登记没有固化
   * 身份，身份恢复后也不放行。
   */
  readonly sessionGate?: ArrivalIdentity | undefined
}

/** 认领被拒绝的稳定原因；文案与处置由上层映射。 */
export type RelayClaimRejection =
  /** 证据清单为空。 */
  | 'empty_evidence'
  /** 事件不是 im relay 来源（直接注入、召回、系统信号等）。 */
  | 'not_relay'
  /** relay 事件 id 不映射任何登记（判图投递、未登记 relay、映射失配）。 */
  | 'unknown_message'
  /** 证据映射到多个登记，或可映射与不可映射混杂：意图不明。 */
  | 'ambiguous'
  /** 存在到达顺序更晚的登记：证据已不是最新输入，先停派发。 */
  | 'superseded'
  /** 匹配的登记尚未补全（投递未确认）。 */
  | 'not_admitted'
  /** 匹配的登记不带独立正文（图片、媒体标签、回声）。 */
  | 'non_textual'
  /** 登记的发送者与原用户不符。 */
  | 'sender_mismatch'
  /** 登记的聊天与原主聊天不符。 */
  | 'chat_mismatch'
  /** 登记已被一次确认消费。 */
  | 'already_consumed'
  /** 登记没有携带展示授权：展示前登记、身份漂移期间登记、临时双主或无精确记录。 */
  | 'authority_missing'
  /** 登记曾携带展示授权，但当前会话身份与锁定不符：登记之后归属或绑定漂移。 */
  | 'authority_drifted'
  /** 登记未携带到达代次：登记方不是精确托管会话记录，到达身份不可考。 */
  | 'arrival_identity_missing'
  /** 登记的到达代次与当前代次不一致：登记之后托管会话已换代。 */
  | 'arrival_identity_drifted'

/** 认领结果：唯一有效登记，或带稳定原因的拒绝。 */
export type RelayClaim =
  | { readonly outcome: 'claimed'; readonly record: ArrivalRecord }
  | { readonly outcome: 'rejected'; readonly reason: RelayClaimRejection }

/**
 * 计算真实投递的用户消息 id；映射口径与官方 IM 投递实现一致
 * （`packages/experimental/im/src/sessions.ts` 的 `deliveryMessageId`），集中在本
 * 适配器并由真实投递的契约测试锁定。映射改变即拒绝付费。
 * @param sessionId - 托管会话 id。
 * @param deliveryId - 投递幂等键（真实消息键）。
 * @returns `im-` 前缀的用户消息 id。
 */
export function relayUserMessageIdOf(sessionId: string, deliveryId: string): string {
  return `im-${createHash('sha256').update(`${sessionId}|${deliveryId}`).digest('hex').slice(0, 32)}`
}

/** 仅媒体标签的摘要文本（如 `[图片 #12.1]`）不是独立正文。 */
const MEDIA_TAG_ONLY = /^\s*(?:\[[^\]]*#[^\]]*\]\s*)+$/u

/**
 * 微信适配器解码占位的固定词面（`packages/dsh-im-adapter-weixin/src/decode.ts`
 * 契约）：没有任何可发送项的消息填 `[空消息]`，媒体密钥或下载地址解析失败的
 * 项替换为 `[媒体解密失败]`。它们是适配器注入的错误占位，不是发送者本人输入。
 */
const DECODE_PLACEHOLDER_TEXTS: ReadonlySet<string> = new Set(['[空消息]', '[媒体解密失败]'])

/** 未识别项占位的词面：`[不支持的消息类型 <type>]`，`<type>` 是 wire 值的字符串化。 */
const UNSUPPORTED_TYPE_TEXT = /^\[不支持的消息类型 [^\]]*\]$/u

/**
 * 判断独立正文是否恰好只由适配器解码占位组成；占位混入真实文字时不剥占位，
 * 话意交给模型。用户手动发送占位词面会被一并拒绝，方向从严不误授权。
 * @param text - 引文与媒体之外的独立正文。
 * @returns 正文不含本人输入时为 true。
 */
function placeholderOnlyText(text: string): boolean {
  const trimmed = text.trim()
  return DECODE_PLACEHOLDER_TEXTS.has(trimmed) || UNSUPPORTED_TYPE_TEXT.test(trimmed)
}

/** 参与官方媒体编号的内容元素；带图、带附件的消息不承载同意（正文交给判图轮次理解）。 */
const MEDIA_ELEMENT_TYPES = new Set(['img', 'file', 'audio', 'video'])

/**
 * 读取引文与媒体元素之外的独立正文；存在引文外媒体元素时返回 undefined。
 * 引文内部与媒体占位携带的文本是转述或渲染摘要，不是发送者本人的独立正文；
 * 引文外仍有本人正文的消息保留确认资格，不做任何词面识别。
 * @param content - 消息内容树。
 * @returns 独立正文文本；带引文外媒体时为 undefined。
 */
function independentTextOf(content: Element<'message'>): string | undefined {
  let hasMedia = false
  let text = ''
  const visit = (node: Element, quoted: boolean): void => {
    if (node.type === 'quote') {
      for (const child of node.children) visit(child, true)
      return
    }
    if (MEDIA_ELEMENT_TYPES.has(node.type) && !quoted) hasMedia = true
    if (node.type === 'text' && !quoted) {
      const value = node.attrs.content
      if (typeof value === 'string') text += value
    }
    for (const child of node.children) visit(child, quoted)
  }
  visit(content, false)
  return hasMedia ? undefined : text
}

const QUICK_REPLIES = new Map<string, NonNullable<ArrivalRecord['quickReply']>>([
  ['查询进度', 'progress'], ['查进度', 'progress'], ['查看进度', 'progress'],
  ['查看核对单', 'current'], ['重新发送核对单', 'current'], ['查看汇总', 'current'],
  ['补发视频', 'resend'], ['补发原视频', 'resend'], ['发我原片链接', 'link'],
  ['获取原片链接', 'link'], ['原片链接', 'link'], ['查看模板', 'templates'], ['模板列表', 'templates'],
])

function standaloneText(message: ImMessage): string | undefined {
  if (message.via !== 'platform' || message.sender.self || message.quote || message.command || message.chat.ref.type === 'thread') return undefined
  const plain = (node: Element): boolean => node.type === 'text'
    || ((node.type === 'message' || node.type === 'p') && node.children.every(plain))
  if (!plain(message.content)) return undefined
  const text = independentTextOf(message.content)?.trim()
  if (!text || text !== message.text.trim()) return undefined
  return text
}

/** 只识别完整的单一选图指令，不把模板、角度、确认或提问当成照片选择。 */
function selectedOrdinal(text: string): number | undefined {
  const match = /^(?:请|就)?(?:用|选|选择)\s*第?\s*([1-9]\d*|[一二三四五六七八九十])\s*张[。！!]?$/u.exec(text)
  if (!match) return undefined
  const value = Number(match[1]) || '一二三四五六七八九十'.indexOf(match[1]!) + 1
  return Number.isSafeInteger(value) ? value : undefined
}

/** 判定一条消息是否可能承载用户同意：平台原文、非回声、引文外有本人独立正文（适配器占位不算）。 */
function admitsConsent(message: ImMessage): boolean {
  if (message.via !== 'platform' || message.sender.self !== false) return false
  const text = independentTextOf(message.content)
  return text !== undefined
    && text.trim() !== ''
    && MEDIA_TAG_ONLY.test(text) === false
    && placeholderOnlyText(text) === false
}

/** 主聊天键中 `|user:` 段的原用户分隔符；段后整段是原用户 id。 */
const HOME_USER_SEPARATOR = '|user:'

/**
 * 从主聊天键解析原用户 id：取第一个 `|user:` 分隔符之后的整段，包含其中可能
 * 出现的冒号与竖线，不做二次切分。真实微信私聊键 `weixin:<bot>|user:<userId>`
 * 的原用户来自键本身；合成键没有该段，解析结果为 undefined，不据此核对身份。
 * @param chatKey - 原主聊天键。
 * @returns 原用户 id；键没有 `|user:` 段时为 undefined。
 */
export function homeChatUserOf(chatKey: string): string | undefined {
  const at = chatKey.indexOf(HOME_USER_SEPARATOR)
  return at < 0 ? undefined : chatKey.slice(at + HOME_USER_SEPARATOR.length)
}

/** 微信机器人 id 在聊天键 bot 段中的平台前缀。 */
const WEIXIN_BOT_PREFIX = 'weixin:'

/**
 * 从聊天键解析微信机器人 id：取 `weixin:<botId>|…` 的 bot 段去平台前缀。
 * @param chatKey - 聊天键。
 * @returns 机器人 id；非微信键或 bot 段缺失时为 undefined。
 */
export function weixinBotIdOfChat(chatKey: string): string | undefined {
  const bot = chatKey.split('|')[0] ?? ''
  return bot.startsWith(WEIXIN_BOT_PREFIX) && bot.length > WEIXIN_BOT_PREFIX.length ? bot.slice(WEIXIN_BOT_PREFIX.length) : undefined
}

/**
 * 读取唯一的可写主绑定聊天键：没有或多条并存时返回 undefined——从中挑选一条
 * 会凭空认定出站身份，展示授权与消费核对都不得在歧义绑定上进行。
 * @param record - 托管会话记录。
 * @returns 唯一的可写主绑定聊天键；记录缺席、没有或多条并存时为 undefined。
 */
export function soleWritableHomeChatOf(record: ImSessionRecord | undefined): string | undefined {
  return writableChat(record)
}

/**
 * 从精确会话记录固化一次登记或消费可依据的身份事实：代次、唯一可写主聊天与
 * 机器人、归属材料。借到的父记录（`record.sessionId` 不等于请求会话）由调用方
 * 先行排除；记录缺席、双主并存或归属成分不全的轴记为 undefined，不参与赋权。
 * @param record - 精确托管会话记录；缺席时身份全空。
 * @returns 身份事实。
 */
export function sessionIdentityOf(record: ImSessionRecord | undefined): SessionIdentity {
  if (record === undefined) return { generation: undefined, chat: undefined, botId: undefined, ownership: undefined }
  const chat = soleWritableHomeChatOf(record)
  const composition = record.composition
  return {
    generation: record.generation,
    chat,
    botId: chat === undefined ? undefined : weixinBotIdOfChat(chat),
    ownership: record.owner === undefined || record.key === undefined || composition?.cwd === undefined || composition?.agentPreset === undefined
      ? undefined
      : sessionOwnershipOf(record),
  }
}

/**
 * 核对两份固化的归属材料是否同源：所有者、工作区与稳定键摘要及预设全项一致。
 * @param left - 一份归属材料。
 * @param right - 另一份归属材料。
 * @returns 全项一致时为 true。
 */
function sameOwnershipOf(left: OperationOwnership, right: OperationOwnership): boolean {
  return left.ownerDigest === right.ownerDigest
    && left.cwdDigest === right.cwdDigest
    && left.keyDigest === right.keyDigest
    && left.agentPreset === right.agentPreset
}

/** 按会话隔离的入站登记账本；只保存资格字段，容量按会话有界。 */
export class ArrivalLedger {
  retiredImageMessages(sessionId: string, draftId: string, active: ReadonlySet<string>): Set<string> {
    const retired = new Set<string>()
    for (const record of this.#arrivals.get(sessionId) ?? []) {
      if (record.admitted && record.collected && record.draftId !== undefined && record.draftId !== draftId
        && record.mediaIds.length > 0 && record.mediaIds.every(id => !active.has(id))) {
        retired.add(record.deliveryMessageId)
      }
    }
    return retired
  }

  /** 只匹配本轮已送达且尚未消费的真实消息。 */
  selectionFor(sessionId: string, deliveryId: string): number | undefined {
    const record = this.#arrivals.get(sessionId)?.find(item => item.deliveryMessageId === deliveryId)
    return record?.admitted && !record.consumed ? record.selectionOrdinal : undefined
  }

  /** 带其他文字要求的选图需要保留模型补答。 */
  hasSupplement(sessionId: string, deliveryId: string): boolean {
    return this.#arrivals.get(sessionId)?.some(item => item.deliveryMessageId === deliveryId && item.needsFollowup) === true
  }

  quickReplyFor(sessionId: string, deliveryId: string): ArrivalRecord['quickReply'] {
    const record = this.#arrivals.get(sessionId)?.at(-1)
    return record?.deliveryMessageId === deliveryId && record.admitted && !record.consumed ? record.quickReply : undefined
  }

  /** 每会话的登记队列；投递成功补全的记录才可消费。 */
  readonly #arrivals = new Map<string, ArrivalRecord[]>()
  /** 每会话已消费键的墓碑；修剪后旧键重投不得再次获得授权。 */
  readonly #consumedKeys = new Map<string, Set<string>>()
  /** 每会话保留的登记上限；超出先丢弃最旧的已消费记录。 */
  readonly #capacity: number
  /** 每会话的到达顺序计数器；只增不减，撤销不回收号码。 */
  readonly #seqCounters = new Map<string, number>()
  /** 每会话见过的最大消息 seq；更旧 seq 的键重投是早到旧输入的回放，不得复活。 */
  readonly #seqWatermarks = new Map<string, number>()
  /** 每条记录的在途预占份额；同键多次登记各持一份，全部失败才取消记录。 */
  readonly #inFlight = new Map<ArrivalRecord, number>()
  /** 每会话最近一次展示的授权锁定；只存进程内，登记与消费按它核对，不落持久化。 */
  readonly #displayed = new Map<string, DisplayAuthority>()

  /**
   * 创建登记账本。
   * @param capacity - 单会话最大登记数。
   */
  constructor(capacity = 64) {
    this.#capacity = capacity
  }

  /** 分配会话内下一个到达顺序号。 */
  #nextArrivalSeq(sessionId: string): number {
    const next = (this.#seqCounters.get(sessionId) ?? 0) + 1
    this.#seqCounters.set(sessionId, next)
    return next
  }

  /** 登记被拒绝时返回的空句柄；补全与撤销都无效果。 */
  readonly #rejected: ArrivalHandle = { complete: () => undefined, revoke: () => undefined }

  /**
   * 记录一次展示的授权锁定；展示完成（两条分件确证送达且资格复核通过）时由
   * 调用方按当次精确会话记录与草稿固化。同会话新展示覆盖旧锁定；会话退役时
   * 随登记一并清除。锁定只存进程内。
   * @param sessionId - 托管会话 id。
   * @param authority - 展示授权锁定。
   * @returns nothing。
   */
  markDisplayed(sessionId: string, authority: DisplayAuthority): void {
    this.#displayed.set(sessionId, authority)
  }

  /**
   * 读取一个会话当前的展示授权锁定；只读，不改变资格。
   * @param sessionId - 托管会话 id。
   * @returns 展示授权锁定；本会话尚未展示或锁定已清除时为 undefined。
   */
  displayedAuthorityOf(sessionId: string): DisplayAuthority | undefined {
    return this.#displayed.get(sessionId)
  }

  /**
   * 在投递前登记一条消息；登记处于预占态，投递成功前不可消费。已消费键的墓碑
   * 拒绝重新登记。会话已见过更晚消息（真实 IM 的 seq 每聊天单调、存储时分配）
   * 时，更旧 seq 的键不在登记队列中就是被修剪或从未授权的旧输入回放，不得借
   * 新版本复活；seq 不小于水位的新键正常登记。上下文给出可解析原用户段的主
   * 聊天键时，发送者与原用户不符的登记被拒绝；收图未静时到达版本不可凭信，
   * `shownRevisionAtArrival` 记为 undefined。同键重投复用原件，上下文不更新
   * 已登记事实。会话存在展示授权锁定时，登记核对到达事实与锁定，全项相符才
   * 在记录上携带授权；漂移或歧义期间到达不携带授权，但到达事实照常保存。
   * @param sessionId - 托管会话 id。
   * @param message - 尚未投递的 IM 消息。
   * @param shownRevision - 登记时草稿已展示的版本。
   * @param context - 到达时的草稿、代次、主聊天与收图状态；缺省与三参调用兼容。
   * @returns 登记句柄。
   */
  register(sessionId: string, message: ImMessage, shownRevision: number | undefined, context: ArrivalContext = {}): ArrivalHandle {
    if (this.#consumedKeys.get(sessionId)?.has(message.key) === true) return this.#rejected
    // 真实私聊键的原用户来自键本身：发送者不是键内原用户的消息不登记，也不推
    // 进 seq 水位。合成键解析不出原用户段，不据此核对。
    const homeUser = context.homeChat === undefined ? undefined : homeChatUserOf(context.homeChat)
    if (homeUser !== undefined && message.sender.id !== homeUser) return this.#rejected
    const list = this.#arrivals.get(sessionId) ?? []
    // 同一消息键重投不产生第二条记录；旧记录保持原版本与原顺序，不更新到新登记。
    const existing = list.find(candidate => candidate.messageKey === message.key)
    if (existing !== undefined) {
      this.#inFlight.set(existing, (this.#inFlight.get(existing) ?? 0) + 1)
      return this.#handleOf(sessionId, existing)
    }
    const watermark = this.#seqWatermarks.get(sessionId)
    if (watermark !== undefined && message.seq < watermark) return this.#rejected
    // 展示授权只在登记与最近一次展示锁定全项相符时成立：同稿同版、代次、唯一
    // 可写主聊天与机器人、归属材料一致。借父、双主、归属不全或漂移期间到达的
    // 文字不携带授权，但登记仍保存到达版本、草稿与顺序事实，只拒绝确认资格。
    const lock = this.#displayed.get(sessionId)
    const authority = lock !== undefined
      && context.collectUnsettled !== true
      && shownRevision === lock.revision
      && context.draftId === lock.draftId
      && context.generation !== undefined && context.generation === lock.generation
      && context.homeChat !== undefined && context.homeChat === lock.chat
      && context.botId !== undefined && context.botId === lock.botId
      && context.ownership !== undefined && sameOwnershipOf(context.ownership, lock.ownership)
      ? lock
      : undefined
    // 到达身份在四项成分齐全时固化，与展示授权无关：借父、双主或归属不全期间
    // 的到达不固化，身份恢复后也不得借这些登记放行。
    const identity: ArrivalIdentity | undefined = context.generation !== undefined
      && context.homeChat !== undefined && context.botId !== undefined && context.ownership !== undefined
      ? { generation: context.generation, chat: context.homeChat, botId: context.botId, ownership: context.ownership }
      : undefined
    const text = standaloneText(message)
    const selectionOrdinal = text === undefined ? undefined : selectedOrdinal(text)
    const record: ArrivalRecord = {
      messageKey: message.key,
      deliveryMessageId: relayUserMessageIdOf(sessionId, message.key),
      senderId: message.sender.id,
      chatKey: message.chat.key,
      via: message.via,
      self: message.sender.self,
      textual: admitsConsent(message),
      quickReply: text === undefined ? undefined : QUICK_REPLIES.get(text),
      selectionOrdinal,
      needsFollowup: selectionOrdinal === undefined && admitsConsent(message),
      arrivalSeq: this.#nextArrivalSeq(sessionId),
      shownRevisionAtArrival: context.collectUnsettled === true ? undefined : shownRevision,
      draftId: context.draftId,
      generation: context.generation,
      authority,
      identity,
      mediaIds: imageIdsOf(message),
      collected: false,
      admitted: false,
      consumed: false,
    }
    this.#seqWatermarks.set(sessionId, Math.max(watermark ?? 0, message.seq))
    this.#inFlight.set(record, 1)
    list.push(record)
    this.#trim(sessionId, list)
    this.#arrivals.set(sessionId, list)
    return this.#handleOf(sessionId, record)
  }

  /** 构造一次登记的补全与撤销句柄；只作用于本次登记的记录，各自只结算一次。 */
  #handleOf(sessionId: string, record: ArrivalRecord): ArrivalHandle {
    let revoked = false
    let completed = false
    return {
      complete: () => {
        // 已撤销或已脱离账本（被取消、被修剪）的预占不复活资格；补全只把预占态
        // 改为可消费，重投不更新已登记版本。补全后撤销幂等，份额不再参与判定。
        if (revoked || completed) return
        if (this.#arrivals.get(sessionId)?.includes(record) !== true) return
        completed = true
        record.admitted = true
        this.#inFlight.delete(record)
      },
      revoke: () => {
        // 只撤销本次预占：已补全的原件属于先前成功投递，不得删除；记录已脱离
        // 账本或本句柄已结算时撤销幂等。全部在途份额都失败才取消登记。
        if (revoked || completed) return
        if (record.admitted) {
          revoked = true
          return
        }
        const current = this.#arrivals.get(sessionId)
        if (current?.includes(record) !== true) return
        revoked = true
        const remaining = (this.#inFlight.get(record) ?? 0) - 1
        if (remaining > 0) {
          this.#inFlight.set(record, remaining)
          return
        }
        this.#inFlight.delete(record)
        const at = current.indexOf(record)
        if (at >= 0) current.splice(at, 1)
      },
    }
  }

  /**
   * 读取一条投递成功、未消费且可能承载同意的登记。
   * @param sessionId - 托管会话 id。
   * @param messageKey - 原始消息键。
   * @returns 登记记录；缺席、未补全或已消费时为 undefined。
   */
  pending(sessionId: string, messageKey: string): ArrivalRecord | undefined {
    const record = this.#arrivals.get(sessionId)?.find(candidate => candidate.messageKey === messageKey)
    if (record === undefined || !record.admitted || record.consumed || !record.textual) return undefined
    return record
  }

  /**
   * 一次性消费一条登记；重复消费返回 undefined。
   * @param sessionId - 托管会话 id。
   * @param messageKey - 原始消息键。
   * @returns 被消费的记录；无资格时为 undefined。
   */
  consume(sessionId: string, messageKey: string): ArrivalRecord | undefined {
    const record = this.pending(sessionId, messageKey)
    if (record === undefined) return undefined
    record.consumed = true
    return record
  }

  /**
   * 标记一条登记的图片收集终局：图片已进入收图账本，或登记失败被撤销。由收集
   * 流程在投递成功后的登记点调用，成功与撤销都算终局；幂等，登记缺席时无效果。
   * @param sessionId - 托管会话 id。
   * @param messageKey - 原始消息键。
   * @returns nothing。
   */
  markCollected(sessionId: string, messageKey: string): void {
    const record = this.#arrivals.get(sessionId)?.find(candidate => candidate.messageKey === messageKey)
    if (record !== undefined) record.collected = true
  }

  /**
   * 读取收集尚未终局的图片媒体 id：预占未完成（投递未确认）或已投递成功但尚未
   * 进入收图账本，按到达顺序。进入账本、登记失败撤销或预占撤销的图片不再计入，
   * 不与收图账本的待判定集合重复计数。
   * @param sessionId - 托管会话 id。
   * @returns 在途图片媒体 id，按到达顺序。
   */
  uncollectedIdsOf(sessionId: string): string[] {
    const ids: string[] = []
    for (const record of this.#arrivals.get(sessionId) ?? []) {
      if (record.collected || record.mediaIds.length === 0) continue
      ids.push(...record.mediaIds)
    }
    return ids
  }

  /**
   * 用本轮已消费的用户消息认领唯一有效的真实登记：事件必须是 im relay 来源并
   * 映射到一条登记，且它是该会话最新到达的输入。判图投递、未登记 relay、旧轮
   * 消息、混合或不足的证据、未补全、非正文、发送者或聊天与所有权记录不符、
   * 已消费，均拒绝；主聊天键可解析出原用户段时，所有权身份与登记发送者都须与
   * 键内原用户一致。提供当前会话身份事实（`input.authority`）时还核对登记携带
   * 的展示授权：登记无授权（展示前、漂移期间、双主或借父登记）拒绝
   * `authority_missing`，登记后身份漂移拒绝 `authority_drifted`；缺省不核对。
   * 提供会话身份门（`input.sessionGate`）时核对登记固化的到达身份：登记未固化
   * 身份（借父、双主或归属不全期间到达）拒绝 `arrival_identity_missing`，固化
   * 身份与门任一成分不符拒绝 `arrival_identity_drifted`；它与展示授权无关，
   * 缺省不核对。本方法不读消息正文，不判断话意。
   * @param sessionId - 托管会话 id。
   * @param input - 本轮已消费的 relay 用户消息事件与原主聊天、原用户发送者。
   * @returns 认领的唯一登记，或带稳定原因的拒绝。
   */
  claimArrival(sessionId: string, input: RelayClaimInput): RelayClaim {
    if (input.events.length === 0) return { outcome: 'rejected', reason: 'empty_evidence' }
    // 真实私聊的原用户来自键本身：所有权身份与键内段矛盾时从严拒绝，合成键
    // （无 `|user:` 段）不适用此核对，身份仍由所有权记录核对。
    const homeUser = homeChatUserOf(input.homeChat)
    if (homeUser !== undefined && input.senderId !== homeUser) {
      return { outcome: 'rejected', reason: 'sender_mismatch' }
    }
    const list = this.#arrivals.get(sessionId)
    const matched: ArrivalRecord[] = []
    let notRelay = false
    let unknown = false
    for (const event of input.events) {
      if (event.source.kind !== 'im' || event.source.form !== 'relay') {
        notRelay = true
        continue
      }
      const record = list?.find(candidate => candidate.deliveryMessageId === event.id)
      if (record === undefined) {
        unknown = true
        continue
      }
      if (!matched.includes(record)) matched.push(record)
    }
    if (matched.length > 1 || (matched.length === 1 && (notRelay || unknown))) {
      return { outcome: 'rejected', reason: 'ambiguous' }
    }
    if (matched.length === 0) return { outcome: 'rejected', reason: notRelay ? 'not_relay' : 'unknown_message' }
    const record = matched[0]
    if (record === undefined) return { outcome: 'rejected', reason: 'unknown_message' }
    // 顺序门：存在到达更晚的登记（含未补全、图片或可能的取消）时，证据已不是
    // 最新输入；被撤销删除的预占不在此列，先前认领恢复有效。
    if (list?.some(candidate => candidate.arrivalSeq > record.arrivalSeq) === true) {
      return { outcome: 'rejected', reason: 'superseded' }
    }
    if (!record.admitted) return { outcome: 'rejected', reason: 'not_admitted' }
    if (!record.textual) return { outcome: 'rejected', reason: 'non_textual' }
    if (record.senderId !== input.senderId) return { outcome: 'rejected', reason: 'sender_mismatch' }
    if (homeUser !== undefined && record.senderId !== homeUser) {
      return { outcome: 'rejected', reason: 'sender_mismatch' }
    }
    if (record.chatKey !== input.homeChat) return { outcome: 'rejected', reason: 'chat_mismatch' }
    if (record.consumed) return { outcome: 'rejected', reason: 'already_consumed' }
    // 会话身份门（与展示授权无关）：登记须携带到达时固化的完整身份，且与当前
    // 身份全项一致——代次、唯一主聊天、机器人与归属材料任一变化都拒绝。到达
    // 聊天与发送者已在上面按所有权记录与键内原用户核对；补发、取链接这类不依
    // 赖草稿展示锁的动作按此门消费，双主或归属不全期间到达的登记身份恢复后也
    // 不放行。
    if (input.sessionGate !== undefined) {
      const arrival = record.identity
      if (arrival === undefined) return { outcome: 'rejected', reason: 'arrival_identity_missing' }
      if (arrival.generation !== input.sessionGate.generation
        || arrival.chat !== input.sessionGate.chat
        || arrival.botId !== input.sessionGate.botId
        || sameOwnershipOf(arrival.ownership, input.sessionGate.ownership) !== true) {
        return { outcome: 'rejected', reason: 'arrival_identity_drifted' }
      }
    }
    // 消费再核对展示授权：登记必须携带与展示锁定相符的授权，且当前会话身份仍
    // 与锁定一致。登记时缺失或漂移的归属不得在消费时冒用；缺省输入不核对。
    if (input.authority !== undefined) {
      const lock = record.authority
      if (lock === undefined) return { outcome: 'rejected', reason: 'authority_missing' }
      const facts = input.authority
      if (facts.generation !== lock.generation
        || facts.chat !== lock.chat
        || facts.botId !== lock.botId
        || facts.ownership === undefined
        || sameOwnershipOf(facts.ownership, lock.ownership) !== true) {
        return { outcome: 'rejected', reason: 'authority_drifted' }
      }
    }
    return { outcome: 'claimed', record }
  }

  /**
   * 检验一条登记之后有无更新入站：登记顺序晚于它的一切登记都计入，包括投递
   * 尚未补全的预占、图片与非正文消息；消费与修剪不改变顺序事实。调用方在上传
   * 完成后核对，发现更新入站先停派发，交由模型理解后再处置。
   * @param sessionId - 登记所属的托管会话 id。
   * @param record - 同一会话登记的记录（通常来自 `claimArrival`）。
   * @returns 存在更新入站时为 true。
   */
  hasNewerInbound(sessionId: string, record: ArrivalRecord): boolean {
    return this.#arrivals.get(sessionId)?.some(candidate => candidate.arrivalSeq > record.arrivalSeq) === true
  }

  /**
   * 判断一条消息是否已被某个确认消费；重投的旧键不得再次授权。已消费记录被
   * 修剪后按墓碑继续成立。
   * @param sessionId - 托管会话 id。
   * @param messageKey - 原始消息键。
   * @returns 已消费时为 true。
   */
  isConsumed(sessionId: string, messageKey: string): boolean {
    if (this.#consumedKeys.get(sessionId)?.has(messageKey) === true) return true
    return this.#arrivals.get(sessionId)?.some(candidate => candidate.messageKey === messageKey && candidate.consumed) === true
  }

  /**
   * 会话退役时丢弃全部登记与展示授权锁定；调用方须先确认身份不再延续。
   * @param sessionId - 托管会话 id。
   * @returns nothing。
   */
  drop(sessionId: string): void {
    this.#arrivals.delete(sessionId)
    this.#consumedKeys.delete(sessionId)
    this.#seqCounters.delete(sessionId)
    this.#seqWatermarks.delete(sessionId)
    this.#displayed.delete(sessionId)
  }

  /** 修剪单会话队列：先丢已消费（键入墓碑），再丢最旧记录，保持容量有界。 */
  #trim(sessionId: string, list: ArrivalRecord[]): void {
    while (list.length > this.#capacity) {
      const consumedAt = list.findIndex(candidate => candidate.consumed)
      const at = consumedAt >= 0 ? consumedAt : 0
      const removed = list[at]
      list.splice(at, 1)
      if (removed !== undefined) {
        // 被修剪的记录脱离账本，其份额句柄此后补全与撤销都无效。
        this.#inFlight.delete(removed)
        if (removed.consumed) {
          const tombstones = this.#consumedKeys.get(sessionId) ?? new Set<string>()
          tombstones.add(removed.messageKey)
          // 墓碑与登记队列同界：超出丢弃最旧墓碑，该键的资格重新由登记表决定。
          if (tombstones.size > this.#capacity) {
            const oldest = tombstones.values().next().value
            if (oldest !== undefined) tombstones.delete(oldest)
          }
          this.#consumedKeys.set(sessionId, tombstones)
        }
      }
    }
  }
}

/** 品牌化的托管会话 id 形参；运行时就是字符串。 */
export type ArrivalSessionId = SessionId | string
