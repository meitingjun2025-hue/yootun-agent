/**
 * yootun 接入的 locale 词典：zh 为 key-set source of truth，en 跟随键集
 * （分册 05 第 4 节）。产品名与品牌眉标经构建环境内联（分册 06 的
 * onboarding 词条同款机制），官方构建链不注入时回退官方名。
 */

/** 产品名：构建环境注入的品牌名，官方构建回退官方产品名。 */
const PRODUCT_NAME = process.env.YOOTUN_BRAND_PRODUCT_NAME ?? 'DeepSeek Harness'

/** 品牌眉标：构建环境注入（官方构建为空串，不渲染落款）。 */
export const BRAND_EYEBROW = process.env.YOOTUN_BRAND_EYEBROW ?? ''

export const zh = {
  nav: 'Yootun 接入',
  title: `激活 ${PRODUCT_NAME}`,
  intro: `输入Key并选择默认模型，验证通过后即可使用 ${PRODUCT_NAME}`,
  key: 'Model API Key',
  keyPlaceholder: '输入 Key',
  showKey: '显示 Key',
  hideKey: '隐藏 Key',
  load: '获取可用模型',
  loading: '正在获取…',
  modelsLoaded: '已获取 {count} 个可用模型',
  model: '默认模型',
  modelPlaceholder: '输入 Key 后获取模型列表',
  submit: '验证并进入',
  saving: '正在验证…',
  remove: '移除 Key',
  confirmRemove: '确认移除',
  cancel: '取消',
  removeWarning: '移除后将退出当前授权状态，需要重新输入 Key 才能继续使用',
  help: '获取Key，请联系优惠豚 AI 部凯文',
  statusTitle: '激活状态',
  statusActive: '已激活，当前模型 {model}',
  statusInactive: '未激活',
  statusUnknown: '激活状态未核实',
  changeKey: '更换 Key',
  removeKey: '移除 Key',
  invalid: 'Key 验证失败，请检查后重试',
  tenantMismatch: '该 Key 不属于本产品租户，请使用管理员分配的 model_api_key',
  tenantUnavailable: '暂时无法确认该 Key 的租户归属，请稍后重试',
  networkUnavailable: '暂时无法连接模型服务，请检查网络后重试',
  modelError: '无法获取模型列表，请检查 Key 与模型服务',
  modelReselect: '所选模型已不在可用列表中，请重新选择',
  saveError: '保存失败，请检查配置后重试',
  saveCredentialFailed: 'Key 未能保存，激活未完成，请稍后重试',
  credentialUnverified: '无法确认 Key 是否已保存，请重新验证后继续',
  saveDefaultModelFailed: '默认模型未能保存，激活未完成，请重试',
  saveAuthorizeFailed: '配置已保存，但授权未能更新，请重试完成激活',
  resume: '继续设置',
  resumeHint: '部分配置已保存；继续时将重新验证并只补全未完成的步骤',
  resumeHintUnverified: '当前没有已确认保存的配置；继续时将重新验证并重做未完成的步骤',
  catalogSyncFailed: '模型目录未能同步，当前使用内置目录',
  modelNotAvailable: '该模型当前不可用，请选择其他模型',
  removeError: '移除失败，请稍后重试',
  'agent.title': '智能体工具',
  'agent.connected': '已连接，共 {count} 个工具可用',
  'agent.connecting': '正在连接（第 {attempt} 次）',
  'agent.failed': '连接失败，{seconds} 秒后自动重试',
  'agent.disabled': '未激活，激活后可用',
  'agent.waitingCredentials': '等待密钥',
  'agent.notLoaded': '未加载，请重启应用',
} as const

export type AccessLocaleKey = keyof typeof zh

export const en: Record<AccessLocaleKey, string> = {
  nav: 'Yootun access',
  title: `Activate ${PRODUCT_NAME}`,
  intro: `Enter your key and choose a default model to start using ${PRODUCT_NAME}`,
  key: 'Model API Key',
  keyPlaceholder: 'Enter your key',
  showKey: 'Show key',
  hideKey: 'Hide key',
  load: 'Load available models',
  loading: 'Loading…',
  modelsLoaded: '{count} models available',
  model: 'Default model',
  modelPlaceholder: 'Load models after entering the key',
  submit: 'Verify and enter',
  saving: 'Verifying…',
  remove: 'Remove key',
  confirmRemove: 'Confirm removal',
  cancel: 'Cancel',
  removeWarning: 'Removing the key signs you out; you will need to enter it again to continue',
  help: 'For a key, contact Kevin from the Yootun AI team',
  statusTitle: 'Activation',
  statusActive: 'Activated, current model {model}',
  statusInactive: 'Not activated',
  statusUnknown: 'Activation status unverified',
  changeKey: 'Change key',
  removeKey: 'Remove key',
  invalid: 'The key could not be verified',
  tenantMismatch: 'This key belongs to a different tenant; use the model_api_key your administrator assigned',
  tenantUnavailable: 'The key tenant could not be confirmed; try again shortly',
  networkUnavailable: 'Could not reach the model service; check the network and retry',
  modelError: 'Could not load models; check the key and the model service',
  modelReselect: 'The chosen model is no longer in the available list; choose another',
  saveError: 'Could not save the configuration',
  saveCredentialFailed: 'The key could not be saved; activation stopped, try again later',
  credentialUnverified: 'Could not confirm whether the key was saved; verify again to continue',
  saveDefaultModelFailed: 'The default model could not be saved; activation stopped, retry',
  saveAuthorizeFailed: 'The configuration was saved, but authorization was not updated; retry to finish activation',
  resume: 'Continue setup',
  resumeHint: 'Part of the configuration was saved; continuing verifies again and completes only the remaining steps',
  resumeHintUnverified: 'Nothing is confirmed as saved yet; continuing verifies again and redoes the unfinished steps',
  catalogSyncFailed: 'The model list could not be synced; using the built-in list',
  modelNotAvailable: 'That model is not available now; choose another',
  removeError: 'Could not remove the key',
  'agent.title': 'Agent tools',
  'agent.connected': 'Connected, {count} tools available',
  'agent.connecting': 'Connecting (attempt {attempt})',
  'agent.failed': 'Connection failed, retrying in {seconds}s',
  'agent.disabled': 'Not activated; available after activation',
  'agent.waitingCredentials': 'Waiting for the key',
  'agent.notLoaded': 'Not loaded, restart the app',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** yootun activation and gate copy. */
    'yootun.access': AccessLocaleKey
  }
}

/** Dictionary namespace owned by this plugin. */
export const NS = 'yootun.access'
