/**
 * `@yootun/dsh-im-bots` 的欢迎语投递：绑定成功且机器人在线后，先发文本、再发可选的
 * 示例图。两步各自收敛失败并经返回值交出——欢迎语是辅助动作，不重试、不抛出，
 * 不影响绑定与后续使用。
 * @module
 */
import { h, type Fragment, type Target } from '@deepseek-ai/cordis-plugin-im-core'

/** The send face the welcome delivery needs: a platform bot's `send` without its options. */
export type WelcomeSender = (target: Target, content: Fragment) => Promise<unknown>

/** One welcome message: the text plus an optional example image address. */
export interface WelcomeMessage {
  /** Text sent as the first message. */
  readonly text: string
  /** https address of the image sent as the second message; absent sends the text only. */
  readonly imageUrl?: string | undefined
}

/** Outcome of one welcome delivery; a refused step never throws. */
export interface WelcomeDelivery {
  /** Whether the text was delivered. */
  readonly text: 'sent' | 'failed'
  /** Whether the image was delivered, refused, or not configured. */
  readonly image: 'skipped' | 'sent' | 'failed'
}

/**
 * Deliver one welcome to a direct chat.
 * @param bot - The connected platform bot.
 * @param chatId - The platform chat id of the binding user.
 * @param welcome - The configured text and the optional image.
 * @returns The per-step outcome.
 */
export async function deliverWelcome(bot: { readonly send: WelcomeSender }, chatId: string, welcome: WelcomeMessage): Promise<WelcomeDelivery> {
  const target = { chat: { id: chatId, type: 'direct' as const } }
  const textSent = await bot.send(target, h('message', h.text(welcome.text))).then(() => true, () => false)
  const text = textSent ? 'sent' : 'failed'
  if (welcome.imageUrl === undefined) return { text, image: 'skipped' }
  const imageSent = await bot.send(target, h('message', h('img', { src: welcome.imageUrl }))).then(() => true, () => false)
  return { text, image: imageSent ? 'sent' : 'failed' }
}
