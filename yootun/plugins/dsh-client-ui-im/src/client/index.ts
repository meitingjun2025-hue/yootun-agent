/**
 * `@yootun/dsh-client-ui-im` 浏览器半：设置页「消息渠道」分区。机器人列表与
 * 状态灯（5 秒可见性驱动轮询同源状态路由）、扫码接入区块（1 秒轮询按平台的
 * setup 路由，attempt 终态即停；要求接入名的平台先展开接入表单填客户名称、
 * `awaiting_input` 渲染配对码输入）——两组轮询器随分区挂载创建、卸载释放，
 * setup 轮询器随平台 tab 切换重建（挂载即拉取；解绑 / 绑定成功与扫码
 * succeeded 时主动刷新）、按平台的接入动作与机器人设置卡（常用配置：工作区 /
 * 模型 / 智能体预设覆写经 upsert 保存）、数据驱动的手动绑定表单（字段来自 `platforms`
 * 投影，secret 字段密码框，提交前经 verify 校验）、解绑；固定文案走类型化词
 * 典与 `t`，平台相关词按平台 id 从词典推导（design spec 7.4）。
 * @module @yootun/dsh-client-ui-im/client
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the remote service merge (ctx.remote for the model catalog).
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots/client'
// Type-only: pulls the uiWorkspace service merge (optional read, directory picker).
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { ImSection, type AgentPresetOption, type ModelCatalogFace } from './section.tsx'
import {
  bindBot, cancelImSetup, fetchImSetup, saveBotConfig, startImSetup, submitImSetupCode, unbindBot, verifyBinding,
  type BindingInput, type BotConfigInput, type SetupStartInput, type SetupSubmitOutcome, type VerifyAnswerView,
} from './routes.ts'
import { createImSetupPoller, createImStatusPoller, documentVisibility } from './status.ts'
import { NS, en, zh } from './locales.ts'

/** Required services (cordis fiber inject). */
export const inject = ['slots', 'locale', 'remote', 'remote.session', 'remote.agentPresets']

/**
 * Project the selectable preset rows: broken presets cannot compose a session,
 * published names remain render-time display data, and Host roster order is
 * preserved.
 * @param presets - the Host roster.
 * @returns the selectable options.
 */
export function agentPresetOptions(
  presets: readonly { id: string; name?: string; broken?: string }[],
): AgentPresetOption[] {
  return presets.filter(preset => preset.broken === undefined)
    .map(preset => ({ id: preset.id, ...(preset.name !== undefined ? { name: preset.name } : {}) }))
}

/**
 * Project one roster Remote result: an unavailable optional preset registry is
 * an empty roster, while another refusal or transport failure is unreadable.
 * @param result - the `agentPresets.list()` result.
 * @returns the selectable options, or `undefined` for an unreadable roster.
 */
export function agentPresetsFromResult(
  result: { ok: true; value: { presets: readonly { id: string; name?: string; broken?: string }[] } }
    | { ok: false; error: { code: string } },
): AgentPresetOption[] | undefined {
  if (result.ok) return agentPresetOptions(result.value.presets)
  return result.error.code === 'gateway/invocation-unavailable' ? [] : undefined
}

/**
 * Mount the message-channels settings section.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yootun-ui-im: dictionaries')
  // 平台名与指引按平台 id 推导词条（动态键，取未定域的 bind 形态）；目录外
  // 平台回落原始 id / 空指引（缺失键返回键本身，即以此判别）。
  const raw: Translate = ctx.locale.bind(NS as string)
  const platformName = (id: string): string => {
    const specific = raw(`platform.${id}`)
    return specific === `platform.${id}` ? id : specific
  }
  const platformHint = (id: string): string => {
    const specific = raw(`platform.${id}.hint`)
    return specific === `platform.${id}.hint` ? '' : specific
  }
  // 手动接入标题与按钮文案按 `manualTitle.<id>` / `manualButton.<id>` 推导；
  // 词典未收录该平台时回落 `prefix` 通用词条（缺失键返回键本身，即以此判别）。
  const platformWord = (id: string, prefix: 'manualTitle' | 'manualButton'): string => {
    const specific = raw(`${prefix}.${id}`)
    return specific === `${prefix}.${id}` ? raw(prefix) : specific
  }
  const manualTitle = (id: string): string => platformWord(id, 'manualTitle')
  const manualButton = (id: string): string => platformWord(id, 'manualButton')
  // 平台专属词条按 `prefix.<id>` 推导（扫码标题、三步指引、fatal 原因行）；
  // 词典未收录该平台时回落通用词条（同上判别）。
  const setupWord = (id: string, prefix: 'setupQrHeading' | 'setupStep1' | 'setupStep2' | 'setupStep3' | 'stateFatal'): string => {
    const specific = raw(`${prefix}.${id}`)
    return specific === `${prefix}.${id}` ? raw(prefix) : specific
  }
  // 绑定表单的主键字段标签按 `field.<key>` 词条取词；目录外键回落原始键。
  const fieldLabel = (key: string): string => raw(`field.${key}`)
  // Host 原生目录选择器：uiWorkspace 可能晚于本插件就绪，apply 期读一次会永远拿到
  // undefined（真机「选择目录」按钮从不出现）；按调用 / 渲染时刻延迟读取。
  const pickDirectory = (): Promise<string | null> => ctx.get('uiWorkspace')?.pickDirectory() ?? Promise.resolve(null)
  const canPickDirectory = (): boolean => ctx.get('uiWorkspace') !== undefined
  // 模型目录：区块模型行展开时读取一次；读不到（远端缺席 / 目录失败）返回
  // undefined，模型行只显示「跟随 DSH 默认」。
  const modelCatalog = async (): Promise<ModelCatalogFace | undefined> => {
    const response = await ctx.remote.session.modelCatalog()
    if (!response.ok) return undefined
    return {
      default: { provider: response.value.default.provider, model: response.value.default.model },
      groups: response.value.groups.map(group => ({
        id: group.id,
        name: group.name,
        models: group.models.map(model => ({ id: model.id, name: model.name })),
      })),
    }
  }
  // 智能体预设：区块挂载时读取、首次失败后展开兜底重试；不可组成的 preset 不
  // 进入选择器。preset registry 是可选远端，缺席按空 roster 呈现「跟随默认」。
  const agentPresets = async (): Promise<AgentPresetOption[] | undefined> => {
    const response = await ctx.remote.agentPresets.list()
    return agentPresetsFromResult(response)
  }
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
        setupWord,
        fieldLabel,
        // 轮询器由区块组件在挂载时经工厂创建、卸载时释放：注册期共享实例会在
        // 区块关闭后被 dispose，再次打开设置页将永不再拉取（真机列表不刷新根因）。
        // setup 轮询器按平台路由创建（平台的 setup.route 前缀），fetch 绑定该路由。
        createStatus: () => createImStatusPoller({ visibility: documentVisibility() }),
        createSetup: (route: string) => createImSetupPoller({
          visibility: documentVisibility(),
          fetch: (signal: AbortSignal) => fetchImSetup(signal, route),
        }),
        bind: async (input: BindingInput): Promise<boolean> => await bindBot(input).catch(() => false),
        unbind: async (id: string): Promise<boolean> => await unbindBot(id).catch(() => false),
        startSetup: async (route: string, input: SetupStartInput): Promise<boolean> => await startImSetup(route, input).catch(() => false),
        cancelSetup: async (route: string): Promise<boolean> => await cancelImSetup(route).catch(() => false),
        submitSetupCode: async (route: string, input: { platform: string; code: string }): Promise<SetupSubmitOutcome> => await submitImSetupCode(route, input).catch(() => 'unreachable'),
        verify: async (input): Promise<VerifyAnswerView> => await verifyBinding(input),
        // 常用配置（工作区 / 模型 / 智能体预设）：保存走 upsert 更新（不需 secret）；目录
        // 选择器服务缺席为 undefined。
        saveConfig: async (input: BotConfigInput): Promise<boolean> => await saveBotConfig(input).catch(() => false),
        pickDirectory,
        canPickDirectory,
        modelCatalog: () => modelCatalog().catch(() => undefined),
        agentPresets: () => agentPresets().catch(() => undefined),
      }),
    }, ImSection)),
    'yootun-ui-im: settings section',
  )
}
