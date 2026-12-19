import type { ImageOffloadTarget } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import type { Session } from '@deepseek-ai/dsh-session'

/**
 * 重启后到达登记不在内存中。只卸载比当前素材最早消息还早的微信图片，未知编号和同条消息中的图片一起保留。
 * @param session - 视频预设当前会话。
 * @param retired - 已确认退出草稿的入站消息。
 * @param active - 草稿、候选、在途和待判图片的媒体编号。
 * @returns 从模型上下文卸载的图片数；原始事件仍保留。
 */
export function offloadRetiredImages(session: Session, retired: ReadonlySet<string>, active?: ReadonlySet<string>): number {
  let first = Infinity
  for (const id of active ?? []) {
    if (!/^\d+\.\d+$/u.test(id)) {
      first = 0
      break
    }
    first = Math.min(first, Number(id.split('.')[0]))
  }
  if (!Number.isFinite(first)) first = 0
  if (!retired.size && !first) return 0
  const targets: ImageOffloadTarget[] = []
  let removed = 0
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message'
      || event.data.source.kind !== 'im' || event.data.source.form !== 'relay') continue
    if (!event.data.content.some(block => block.type === 'image')) continue
    if (!retired.has(event.data.id)) {
      if (!first) continue
      const text = event.data.content[0]
      if (text?.type !== 'text') continue
      const envelopes = [...text.text.matchAll(/<im-message seq="(\d+)"/gu)]
      const labels = [...text.text.matchAll(/\[图片 #(\d+)\.\d+\]/gu)]
      if (envelopes.length !== 1 || Number(envelopes[0]?.[1]) >= first
        || labels.length !== event.data.content.filter(block => block.type === 'image').length
        || labels.some(match => match[1] !== envelopes[0]?.[1])) continue
    }
    const projected = session.deriveEventMessage(event)
    if (!projected) continue
    const imageIndexes: number[] = []
    let index = 0
    for (const block of projected.content) {
      if (block.type !== 'image') continue
      if (!block.offloaded) imageIndexes.push(index)
      index += 1
    }
    if (imageIndexes.length) {
      targets.push({ seq, imageIndexes })
      removed += imageIndexes.length
    }
  }
  if (targets.length) session.append('image/offload', { targets })
  return removed
}
