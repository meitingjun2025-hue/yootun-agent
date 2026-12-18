import type { ImageOffloadTarget } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import type { Session } from '@deepseek-ai/dsh-session'

export function offloadRetiredImages(session: Session, retired: ReadonlySet<string>): number {
  if (!retired.size) return 0
  const targets: ImageOffloadTarget[] = []
  let removed = 0
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message' || !retired.has(event.data.id)
      || event.data.source.kind !== 'im' || event.data.source.form !== 'relay') continue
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
