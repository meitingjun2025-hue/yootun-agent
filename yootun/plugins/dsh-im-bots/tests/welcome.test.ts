/**
 * 欢迎语投递用例（node --test）：文本与示例图各发到绑定人的私聊、内置示例图以内嵌数据发出、
 * 未配置示例图时只发文本、任一步被平台拒绝时另一步照常尝试且结果如实返回、投递不抛出。
 * 运行：`pnpm --filter @yootun/dsh-im-bots test`。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Fragment, Target } from '@deepseek-ai/cordis-plugin-im-core'
import { deliverWelcome, type WelcomeSender } from '../src/welcome.ts'

interface Recorded {
  target: Target
  content: Fragment
}

/**
 * A stand-in bot recording every send; `refused` names the step the platform turns down.
 * @param refused - The refused step, or `none`.
 * @returns The bot and its recorded sends.
 */
function standIn(refused: 'none' | 'text' | 'image' = 'none'): { bot: { send: WelcomeSender }; sends: Recorded[] } {
  const sends: Recorded[] = []
  return {
    sends,
    bot: {
      send: async (target: Target, content: Fragment) => {
        const step = sends.length === 0 ? 'text' : 'image'
        sends.push({ target, content })
        if (step === refused) throw new Error('weixin rejected the message')
        return undefined
      },
    },
  }
}

const IMAGE = 'https://example.test/guide.png'

test('the text then the image reach the direct chat of the binding user', async () => {
  const { bot, sends } = standIn()
  const result = await deliverWelcome(bot, 'user:owner-1', { text: '您好，我是您的视频生成助手', imageUrl: IMAGE })
  assert.deepEqual(result, { text: 'sent', image: 'sent' })
  assert.equal(sends.length, 2)
  assert.deepEqual(sends[0]?.target, { chat: { id: 'user:owner-1', type: 'direct' } })
  assert.equal(JSON.stringify(sends[0]?.content).includes('您好，我是您的视频生成助手'), true)
  assert.deepEqual(sends[1]?.target, { chat: { id: 'user:owner-1', type: 'direct' } })
  assert.equal(JSON.stringify(sends[1]?.content).includes(IMAGE), true)
})

test('the built-in image is sent as embedded data matching the packaged file', async () => {
  const { bot, sends } = standIn()
  assert.deepEqual(await deliverWelcome(bot, 'user:owner-1', { text: '您好', imageUrl: 'builtin' }), { text: 'sent', image: 'sent' })
  assert.equal(sends.length, 2)
  const payload = /data:image\/png;base64,([A-Za-z0-9+/=]+)/u.exec(JSON.stringify(sends[1]?.content))?.[1]
  assert.ok(payload !== undefined, '内置示例图必须以内嵌数据发出')
  assert.deepEqual(Buffer.from(payload, 'base64'), readFileSync(new URL('../assets/car-angles.png', import.meta.url)))
})

test('without an image address only the text is sent', async () => {
  const { bot, sends } = standIn()
  assert.deepEqual(await deliverWelcome(bot, 'user:owner-1', { text: '您好' }), { text: 'sent', image: 'skipped' })
  assert.equal(sends.length, 1)
})

test('a refused text is reported and the image is still attempted', async () => {
  const { bot, sends } = standIn('text')
  assert.deepEqual(await deliverWelcome(bot, 'user:owner-1', { text: '您好', imageUrl: IMAGE }), { text: 'failed', image: 'sent' })
  assert.equal(sends.length, 2)
})

test('a refused image is reported after the text went out', async () => {
  const { bot, sends } = standIn('image')
  assert.deepEqual(await deliverWelcome(bot, 'user:owner-1', { text: '您好', imageUrl: IMAGE }), { text: 'sent', image: 'failed' })
  assert.equal(sends.length, 2)
})
