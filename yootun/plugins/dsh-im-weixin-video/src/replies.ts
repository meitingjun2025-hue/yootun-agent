/**
 * 微信视频工作流的用户可见固定文案：全部是纯函数，只消费显式入参，不读取全局
 * 状态；宿主直接发送这些文本，模型不参与拼装。中文整句不携带错误码与英文。
 * @module
 */

/** 需要说明的一张未使用或失败图片。 */
export interface PictureNote {
  /** 用户发送顺序里的展示号，从 1 起。 */
  readonly ordinal: number
  /** 模型给出的画面描述。 */
  readonly looksLike: string
}

/** 强引用形态：带「第」或 `#` 前缀的媒体 id，前缀本身就是明确的引用意图，直接替换。 */
const STRONG_MEDIA_REF_PATTERN = /(?<![A-Za-z\d.#])(?:第|#)(\d+\.\d+)(?![\d.])张?[ \t]?/gu

/**
 * 裸媒体 id 形态：没有引用前缀的 `序号.序号`。数值语境一律不动——后随字母
 * （`62.1T` 这类车型与英文单位）、`%`/`°`，或空格后接常见计量单位（`66.1 米`）
 * 的都不是引用；与车型撞形的 `P66.1` 由前置字母边界挡住。
 */
const BARE_MEDIA_REF_PATTERN = /(?<![A-Za-z\d.#])(\d+\.\d+)(?![\d.A-Za-z%‰°])(?! ?(?:米|厘米|毫米|公里|千米|秒|分钟|小时|度|吨|公斤|千克|克|升|毫升|圈|帧|倍))张?[ \t]?/gu

/**
 * 把模型文案里的已知媒体 id 替换为用户发送序号说明：用户读不懂 `#66.1` 这类
 * 工具面引用，只认「您发的第 N 张」。只替换序号账内的已知 id——未知引用保持
 * 原样。带「第」或 `#` 前缀的强引用直接替换；裸 id 只在非数值语境（后随不是
 * 字母、百分号、度符号或计量单位）替换，保护车长、时长与车型这类数字。前导
 * 词、量词「张」与紧随空格一并吞掉，避免「第您发的第 2 张张」式叠词。模型可
 * 见快照不经此函数，回指用的原始 id 保留。
 * @param text - 面向用户的模型文案。
 * @param ordinals - 媒体 id 到用户发送展示号的映射。
 * @returns 替换后的文案。
 */
export function ordinalizeMediaRefs(text: string, ordinals: ReadonlyMap<string, number>): string {
  const swap = (matched: string, id: string): string => {
    const ordinal = ordinals.get(id)
    return ordinal === undefined ? matched : `您发的第 ${ordinal} 张`
  }
  // 先替换强引用：吞掉「第」/`#` 前缀后，裸 id 扫描不会再在它们身上产生叠词。
  return text.replace(STRONG_MEDIA_REF_PATTERN, swap).replace(BARE_MEDIA_REF_PATTERN, swap)
}

/** 一个角度槽位的核对项。 */
export interface ReviewSlotLine {
  /** 槽位展示序号，与模板 steps 顺序一致。 */
  readonly index: number
  /** 槽位标签，例如「图1 场景图」。 */
  readonly label: string
  /** 占用该槽位的图片展示号，从 1 起。 */
  readonly ordinal: number
}

/** 汇总核对单的完整入参。 */
export interface ReviewSummaryInput {
  /** 槽位行，按模板顺序。 */
  readonly slots: readonly ReviewSlotLine[]
  /** 参数行；由宿主从冻结 defaults 渲染。 */
  readonly parameterLine: string
  /** 未使用图片说明。 */
  readonly unused: readonly PictureNote[]
  /** 读取失败图片说明。 */
  readonly failed: readonly PictureNote[]
  /** 车型/车色/徽标一致性提醒。 */
  readonly notices: readonly string[]
}

/** 汇总正文长度上限；与旧工具同一约束，超长按入参不合法处理。 */
export const SUMMARY_TEXT_MAX_LENGTH = 4000

/** 确认行固定文案；汇总正文与确认行分两条消息发送。 */
export const SUMMARY_CONFIRM_LINE = '回复【确认】开始生成；回复【取消】放弃'

/** 生成中通知固定首句；时长按实测留余量，压住用户在等待期重复发送。 */
export const GENERATING_NOTICE_TEXT = '您的作品正在生成，预计 5–8 分钟，完成后会自动发送给您，期间请勿重复发送。'

/** 剩余次数为 0 时另起一行的文案。 */
export const GENERATING_NOTICE_LAST_QUOTA_TEXT = '本次是最后一次生成，额度已用完。'

/** 费用与取消说明，汇总正文的收尾行。 */
export const SUMMARY_COST_LINE = '确认后约 5–8 分钟出视频，完成后自动发给您。提交后不能取消，会产生模型费用，请确认后再提交。'

/** 换图提示，汇总正文的固定行。 */
export const SUMMARY_SWAP_HINT = '想换图：补发一张，说一句「这张换图2」。'

/**
 * 把工作流默认参数渲染成参数行；ratio 为 9:16 时写「竖屏」，其他比值原样。
 * @param duration - 时长秒。
 * @param resolution - 分辨率。
 * @param ratio - 画面比例。
 * @param generateAudio - 是否生成音频。
 * @param watermark - 是否有水印。
 * @returns 形如「视频：15 秒 · 720p · 竖屏 · 带声音 · 无水印」的一行。
 */
export function parameterLineOf(
  duration: number,
  resolution: string,
  ratio: string,
  generateAudio: boolean,
  watermark: boolean,
): string {
  const ratioText = ratio === '9:16' ? '竖屏' : ratio
  const audioText = generateAudio ? '带声音' : '不带声音'
  const watermarkText = watermark ? '有水印' : '无水印'
  return `视频：${duration} 秒 · ${resolution} · ${ratioText} · ${audioText} · ${watermarkText}`
}

/**
 * 渲染一张未使用图片的说明行。
 * @param note - 图片展示号与画面描述。
 * @returns 一行说明。
 */
function unusedLineOf(note: PictureNote): string {
  return `第 ${note.ordinal} 张（${note.looksLike}）不在需要的角度里，这次没用上；判断错了就回复「第 ${note.ordinal} 张当图M」。`
}

/**
 * 渲染一张读取失败图片的说明行。
 * @param note - 图片展示号与画面描述。
 * @returns 一行说明。
 */
function failedLineOf(note: PictureNote): string {
  return `第 ${note.ordinal} 张读取失败，无法整理；需要的话请重新发送这一张。`
}

/**
 * 渲染汇总核对单正文；顺序按实施单：槽位行、参数行、未用图、失败图、提醒、换图与费用说明。
 * @param input - 核对单内容。
 * @returns 完整正文（不含确认行）。
 */
export function reviewSummaryText(input: ReviewSummaryInput): string {
  const lines: string[] = [`${input.slots.length} 个角度都收齐了，给您核对一下：`]
  for (const slot of input.slots) lines.push(`· ${slot.label}：您发的第 ${slot.ordinal} 张`)
  lines.push(`· ${input.parameterLine}`)
  for (const note of input.unused) lines.push(unusedLineOf(note))
  for (const note of input.failed) lines.push(failedLineOf(note))
  for (const notice of input.notices) lines.push(notice)
  lines.push(SUMMARY_SWAP_HINT)
  lines.push(SUMMARY_COST_LINE)
  return lines.join('\n')
}

/** 缺口清单里一个候选角度的说明。 */
export interface CandidateNote {
  /** 槽位标签，例如「图3 侧视图」。 */
  readonly label: string
  /** 该角度的候选展示号，按提交顺序。 */
  readonly ordinals: readonly number[]
}

/** 缺口清单里一个待补角度的说明。 */
export interface MissingNote {
  /** 槽位标签，例如「图5 后视图」。 */
  readonly label: string
  /** 拍摄要点。 */
  readonly hint: string
}

/** 缺口清单的完整入参。 */
export interface MissingListInput {
  /** 当前组尚未开始时的一次性发图指引。 */
  readonly guide?: string
  /** 已整理槽位行，按模板顺序。 */
  readonly slots: readonly ReviewSlotLine[]
  /** 尚缺角度，按模板顺序。 */
  readonly missing: readonly MissingNote[]
  /** 候选角度，按模板顺序。 */
  readonly candidates: readonly CandidateNote[]
  /** 未使用图片说明。 */
  readonly unused: readonly PictureNote[]
  /** 读取失败图片说明。 */
  readonly failed: readonly PictureNote[]
  /** 一致性提醒。 */
  readonly notices: readonly string[]
}

/**
 * 渲染缺图时的缺口清单：已整理项、缺少项与拍摄要点、候选号、未使用图与失败图；
 * 不发确认行，不渲染参数与费用说明。
 * @param input - 缺口清单内容。
 * @returns 完整正文（单条发送）。
 */
export function missingListText(input: MissingListInput): string {
  const lines: string[] = ['收到，目前的整理进度：']
  for (const slot of input.slots) lines.push(`· ${slot.label}：您发的第 ${slot.ordinal} 张`)
  if (input.guide !== undefined) lines.push(input.guide)
  for (const item of input.missing) lines.push(`· 还缺「${item.label}」：${item.hint}，请补发一张`)
  for (const candidate of input.candidates) {
    lines.push(`· ${candidate.label}收到 ${candidate.ordinals.length} 张候选（第 ${candidate.ordinals.join('、')} 张），请回复「用第 N 张」`)
  }
  for (const note of input.unused) lines.push(unusedLineOf(note))
  for (const note of input.failed) lines.push(failedLineOf(note))
  for (const notice of input.notices) lines.push(notice)
  return lines.join('\n')
}

/**
 * 生成中通知的实际文案：固定首句后按额度快照另起一行；不合规快照不附次数。
 * @param balance - 机器人剩余次数；快照缺失或不合规时为 undefined。
 * @returns 发送给用户的完整文本。
 */
export function generatingNoticeText(balance: number | undefined): string {
  if (balance === undefined) return GENERATING_NOTICE_TEXT
  const quota = balance === 0 ? GENERATING_NOTICE_LAST_QUOTA_TEXT : `您还可以生成 ${balance} 次。`
  return `${GENERATING_NOTICE_TEXT}\n${quota}`
}

/** 暂存缺失或过期时请用户补发的固定整句。 */
export const MEDIA_RESEND_REQUIRED_TEXT = '图片已过期，请重新发送对应角度的照片后再确认。'

/** 上传链路临时失败的固定整句；图片保留，用户可用新消息重试。 */
export const UPLOAD_RETRY_TEXT = '图片上传失败，图片已保留，请稍后回复「确认」重试。'

/** 上传服务未配置的固定整句。 */
export const UPLOADER_NOT_CONFIGURED_TEXT = '上传服务未配置，请联系业务员。'

/** 提交结果不明的固定整句。 */
export const SUBMISSION_UNCERTAIN_TEXT = '暂时无法确认任务是否受理，可能已占用生成次数。请先核对，不要重复提交。'

/** 生成中提示送达失败时写给用户的兜底句；事实不重复播报，只提示稍候。 */
export const NOTICE_UNDELIVERED_TEXT = '任务已受理，正在生成；完成后会自动发送给您。'

/**
 * 按服务端错误码给出创建被拒的中文整句；错误码文案的唯一事实来源是
 * failure-reasons 的 canonical 表，本模块不再持有第二份码表。
 * @param code - 服务端错误码，没有时为 undefined。
 * @returns 中文整句。
 */
export { createFailureReply as createFailureReplyOf } from './failure-reasons.ts'

/**
 * 任务终态的用户可见整句。
 * @param status - 服务端任务终态。
 * @param reason - 服务端错误码；仅 failed 时使用。
 * @returns 中文整句。
 */
export function taskTerminalText(status: 'succeeded' | 'failed' | 'cancelled' | 'expired' | 'unknown', reason?: string): string {
  if (status === 'succeeded') return '视频已生成完毕。'
  if (status === 'failed') {
    const known: Readonly<Record<string, string>> = {
      MEDIA_REQUEST_REJECTED: '生成服务拒绝了本次请求',
      MEDIA_CHANNEL_UNAVAILABLE: '生成服务暂时不可用',
      MEDIA_RATE_LIMITED: '请求太频繁',
      MEDIA_TASK_CANCELLED: '任务已被取消',
      MEDIA_TASK_EXPIRED: '任务已过期',
    }
    const cause = (reason !== undefined ? known[reason] : undefined) ?? '这次没有生成成功'
    return `视频生成失败（${cause}）。如需重试请回复「重新生成」。`
  }
  if (status === 'cancelled') return '这个视频任务已被取消，不会继续生成。'
  if (status === 'expired') return '这个视频任务已过期，无法再取回结果。'
  return '任务结果暂时未知，可能已产生费用；请稍后回复「查进度」核对，不要重复提交。'
}

/**
 * 文件已交付后的收尾句；只有拿得到可信用时才带用时。
 * @param elapsedMinutes - 生成用时分钟数；缺失时为 undefined。
 * @returns 中文整句。
 */
export function videoReceiptText(elapsedMinutes: number | undefined): string {
  const timing = elapsedMinutes === undefined ? '' : `（用时约 ${elapsedMinutes} 分钟）`
  return `视频已生成${timing}，请查收上方的视频文件。`
}

/**
 * 文件未直接发送时按中文原因给出带链接的兜底句。
 * @param cause - 五类原因之一；结果不明时不断言失败，用「未能确认文件是否送达」。
 * @param url - 原视频公网链接。
 * @returns 中文整句。
 */
export function videoLinkFallbackText(
  cause: '视频文件太大，无法直接发送' | '视频下载未成功' | '文件上传未成功' | '文件发送未成功' | '未能确认文件是否送达',
  url: string,
): string {
  return `视频已生成，${cause}；请点击链接查看（以生成方页面的有效期为准）：${url}`
}

/**
 * 主动提供原视频链接的整句；不带失败原因，只按用户要求给出链接。
 * @param url - 原视频公网链接。
 * @returns 中文整句。
 */
export function originalVideoLinkText(url: string): string {
  return `这是您视频的查看链接（以生成方页面的有效期为准）：${url}`
}

/** 产物不可用时说明已生成但暂时无法取回的整句。 */
export const VIDEO_UNAVAILABLE_TEXT = '视频已生成，但暂时无法取得有效文件；请稍后回复「查进度」核对。'

/** 到限暂停时说明任务仍在后台、可主动查询的整句。 */
export const POLL_LIMIT_TEXT = '任务已提交，暂未拿到最终结果；可稍后回复「查进度」，我会再帮您核对。'

/** 查询得到仍在排队或生成时的一次性说明。 */
export const STILL_RUNNING_TEXT = '视频仍在生成中，请耐心等待，完成后会自动发送给您。'

/**
 * 进度回答：按任务状态给出一句可核实的现状。
 * @param status - 最近一次已知状态。
 * @param elapsedMinutes - 受理至今的分钟数；缺失时省略。
 * @returns 中文整句。
 */
export function progressText(status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired' | 'unknown', elapsedMinutes: number | undefined): string {
  const timing = elapsedMinutes === undefined ? '' : `（已等待约 ${elapsedMinutes} 分钟）`
  switch (status) {
    case 'queued': return `任务在排队中${timing}，完成后会自动发送给您。`
    case 'running': return `视频正在生成${timing}，完成后会自动发送给您。`
    case 'succeeded': return videoReceiptText(undefined)
    case 'failed': return taskTerminalText('failed')
    case 'cancelled': return taskTerminalText('cancelled')
    case 'expired': return taskTerminalText('expired')
    case 'unknown': return taskTerminalText('unknown')
  }
}

/** 重复确认时按已受理事实回答的整句。 */
export const DUPLICATE_CONFIRM_TEXT = '已经在生成中了，完成后会自动发送给您，无需重复确认。'

/** 取消一个未派发草稿后的整句。 */
export const DRAFT_CANCELLED_TEXT = '已取消，已整理的图片已清空。需要时请重新发送。'

/** 已派发任务无法取消的整句。 */
export const DISPATCH_NOT_CANCELLABLE_TEXT = '任务已提交，无法取消。视频生成后会自动发送文件，请稍候。'

/** 文字指引固定文案；示例图只随欢迎语发送。 */
export const GUIDE_TEXT = '请一次性发送 5 个角度的照片，顺序不限，可以多发；发完稍等几秒，我会把整理结果发给您确认。'
