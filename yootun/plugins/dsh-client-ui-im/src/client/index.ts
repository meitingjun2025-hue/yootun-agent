/**
 * `@yootun/dsh-client-ui-im` 浏览器半：设置页「消息渠道」分区。机器人列表与
 * 状态灯（5 秒可见性驱动轮询同源状态路由）、扫码接入区块（1 秒轮询同源 setup
 * 路由，attempt 终态即停）——两组轮询器随分区挂载创建、卸载释放（挂载即拉取；
 * 解绑 / 绑定成功与扫码 succeeded 时主动刷新）、数据驱动的绑定表单（平台下拉
 * 与字段来自 `platforms` 投影，secret 字段密码框，提交前经 verify 校验）、解
 * 绑；固定文案走类型化词典与 `t`，平台名与指引按平台 id 从词典推导（design
 * spec 7.4）。
 * @module @yootun/dsh-client-ui-im/client
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots/client'
import { ImSection } from './section.tsx'
import {
  bindBot, cancelImSetup, startImSetup, unbindBot, verifyBinding,
  type BindingInput, type SetupStartInput, type VerifyAnswerView,
} from './routes.ts'
import { createImSetupPoller, createImStatusPoller, documentVisibility } from './status.ts'
import { NS, en, zh } from './locales.ts'

/** Required services (cordis fiber inject). */
export const inject = ['slots', 'locale']

/**
 * Mount the message-channels settings section.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yootun-ui-im: dictionaries')
  // 平台名与指引按平台 id 推导词条（动态键，取未定域的 bind 形态）；目录外
  // 平台回落原始 id / 空指引。
  const raw: Translate = ctx.locale.bind(NS as string)
  const platformName = (id: string): string => raw(`platform.${id}`)
  const platformHint = (id: string): string => raw(`platform.${id}.hint`)
  // 手动接入标题与按钮文案按 `manualTitle.<id>` / `manualButton.<id>` 推导；
  // 词典未收录该平台时回落 `prefix` 通用词条（缺失键返回键本身，即以此判别）。
  const platformWord = (id: string, prefix: 'manualTitle' | 'manualButton'): string => {
    const specific = raw(`${prefix}.${id}`)
    return specific === `${prefix}.${id}` ? raw(prefix) : specific
  }
  const manualTitle = (id: string): string => platformWord(id, 'manualTitle')
  const manualButton = (id: string): string => platformWord(id, 'manualButton')
  // 绑定表单的主键字段标签按 `field.<key>` 词条取词；目录外键回落原始键。
  const fieldLabel = (key: string): string => raw(`field.${key}`)
  ctx.effect(
    () => ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section',
      id: NS,
      order: 21,
      label: () => t('nav'),
      locale: NS,
      inject: () => ({
        t,
        platformName,
        platformHint,
        manualTitle,
        manualButton,
        fieldLabel,
        // 轮询器由区块组件在挂载时经工厂创建、卸载时释放：注册期共享实例会在
        // 区块关闭后被 dispose，再次打开设置页将永不再拉取（真机列表不刷新根因）。
        createStatus: () => createImStatusPoller({ visibility: documentVisibility() }),
        createSetup: () => createImSetupPoller({ visibility: documentVisibility() }),
        bind: async (input: BindingInput): Promise<boolean> => await bindBot(input).catch(() => false),
        unbind: async (id: string): Promise<boolean> => await unbindBot(id).catch(() => false),
        startSetup: async (input: SetupStartInput): Promise<boolean> => await startImSetup(input).catch(() => false),
        cancelSetup: async (): Promise<boolean> => await cancelImSetup().catch(() => false),
        verify: async (input): Promise<VerifyAnswerView> => await verifyBinding(input),
      }),
    }, ImSection)),
    'yootun-ui-im: settings section',
  )
}
