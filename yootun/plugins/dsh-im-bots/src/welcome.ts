/**
 * `@yootun/dsh-im-bots` 的欢迎语投递：绑定人的第一条消息到达时，先发文本、再发可选的
 * 示例图（https 地址，或随插件分发的内置示例图）。两步各自收敛失败并经返回值交出——欢迎语是辅助动作，不重试、不抛出，
 * 不影响绑定与后续使用。
 * @module
 */
import { readFileSync } from 'node:fs'
import { h, type Element, type Fragment, type Target } from '@deepseek-ai/cordis-plugin-im-core'

/** `imageUrl` 的内置取值：使用随本插件分发的示例图。 */
const BUILTIN_IMAGE = 'builtin'

/** 随插件分发的内置示例图（包内 `assets/car-angles.png`）的内嵌数据。文件缺失说明安装包不完整，加载即失败。 */
const BUILTIN_IMAGE_URL = `data:image/png;base64,${readFileSync(new URL('../assets/car-angles.png', import.meta.url)).toString('base64')}`

/**
 * Whether one message carries an image element anywhere in its content tree.
 * @param content - The content tree of the message.
 * @returns True when an `img` element appears.
 */
export function carriesImage(content: Element): boolean {
  const visit = (node: Element): boolean => node.type === 'img' || node.children.some(visit)
  return visit(content)
}

/** The send face the welcome delivery needs: a platform bot's `send` without its options. */
export type WelcomeSender = (target: Target, content: Fragment) => Promise<unknown>

/** One welcome message: the text plus an optional example image address. */
export interface WelcomeMessage {
  /** Text sent as the first message. */
  readonly text: string
  /** The image sent as the second message: an https address, or `builtin` for the image bundled with this plugin; absent sends the text only. */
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
 * Resolve one welcome image address to its sendable source: `builtin` becomes
 * the data URL of the image bundled with this plugin.
 * @param imageUrl - The configured image address, or `builtin`.
 * @returns The sendable source.
 */
export function welcomeImageSrc(imageUrl: string): string
/**
 * The same resolution over an optional address; absent sends nothing.
 * @param imageUrl - The configured image address, `builtin`, or undefined.
 * @returns The sendable source, or undefined when no image is configured.
 */
export function welcomeImageSrc(imageUrl: string | undefined): string | undefined
export function welcomeImageSrc(imageUrl: string | undefined): string | undefined {
  if (imageUrl === undefined) return undefined
  return imageUrl === BUILTIN_IMAGE ? BUILTIN_IMAGE_URL : imageUrl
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
  const imageSent = await bot.send(target, h('message', h('img', { src: welcomeImageSrc(welcome.imageUrl) }))).then(() => true, () => false)
  return { text, image: imageSent ? 'sent' : 'failed' }
}
