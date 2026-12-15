/** 企业首页保留会话组件提供的本地化标语，品牌插件卸载后恢复账号问候语。 */
import { Context } from '@deepseek-ai/cordis'
import { apply as installRenderer } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import { act, render } from '@testing-library/react'
import { expect, it } from 'vitest'
import * as brand from '../../src/client/index.ts'

const slot = 'conversation.hero.headline'

function Home({ renderSlot }: PropsRenderSlots<typeof slot>) {
  return <h1>{renderSlot(slot, {}, { children: <span>企业标语</span> })}<small>预览</small></h1>
}

it.each(['账号优先', '品牌优先'])('%s注册时显示品牌标语，卸载后恢复问候语', async order => {
  const ctx = new Context()
  try {
    await ctx.plugin(installRenderer)
    const empty = { key: undefined, hooks: {}, keyedHooks: {}, props: {} }
    const current = { getSnapshot: () => empty, subscribe: () => () => {} }
    ctx.slots.installScope('session', { current, bindingSource: () => current })
    ctx.slots.register({ name: 'root', children: { [slot]: { kind: 'hoc', scope: 'root', inline: true } } }, Home)
    const greet = () => ctx.slots.register({ name: slot, id: 'account-greeting' }, () => <span>账号问候</span>)
    if (order === '账号优先') greet()
    const plugin = ctx.plugin(brand)
    await plugin
    if (order === '品牌优先') greet()
    const view = render(ctx.slots.renderSlot('root', {}))
    try {
      expect(view.getByRole('heading').textContent).toBe('企业标语预览')
      await act(async () => { await plugin.dispose() })
      expect(view.getByRole('heading').textContent).toBe('账号问候预览')
    } finally {
      view.unmount()
    }
  } finally {
    await ctx.fiber.dispose()
  }
})
