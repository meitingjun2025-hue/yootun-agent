/**
 * 「消息渠道」分区的 locale 词典：zh 为 key-set source of truth，en 跟随键集。
 * 平台名与各平台的绑定指引只存在于本文件（platform-neutral 红线豁免本文件），
 * 组件按 `platform.<id>` / `platform.<id>.hint` 动态取词；目录外的平台 id 回落
 * 显示原始 id（见 section 的 platformName）。
 */

export const zh = {
  nav: '消息渠道',
  sectionIntro: '绑定飞书或企业微信机器人后，聊天消息会进入托管会话并由智能体回复。',
  listTitle: '机器人',
  bindTitle: '绑定机器人',
  platform: '平台',
  platformPlaceholder: '选择平台',
  secret: 'Secret',
  secretPlaceholder: '输入 Secret',
  principalPlaceholder: '输入 App ID 或 Bot ID',
  'field.appId': 'App ID',
  'field.botId': 'Bot ID',
  bind: '绑定',
  binding: '正在绑定…',
  unbind: '解绑',
  unbinding: '正在解绑…',
  bindError: '绑定失败，请检查平台与 Secret 后重试',
  unbindError: '解绑失败，请稍后重试',
  notLoaded: '状态未加载，请重启应用',
  noBots: '尚未绑定机器人',
  botDisabled: '已停用',
  reasonPrefix: '原因',
  stateOnline: '在线',
  stateConnecting: '连接中',
  stateOffline: '离线',
  stateDisplaced: '被其他设备接管，稍后自动恢复',
  stateFatal: '连接失败，请重新生成 Secret 后重新绑定',
  'platform.lark': '飞书',
  'platform.wecom': '企业微信',
  'platform.lark.hint': '需在开放平台应用中开启长连接、订阅 im.message.receive_v1 事件、开通所需权限并发布应用版本。',
  'platform.wecom.hint': '需在企业微信管理后台为智能机器人开启 API 模式并选择长连接；后续版本将提供扫码授权链接。',
} as const

export type ImLocaleKey = keyof typeof zh

export const en: Record<ImLocaleKey, string> = {
  nav: 'Message channels',
  sectionIntro: 'Bind a Feishu or WeCom bot and its chat messages reach a hosted session answered by the agent.',
  listTitle: 'Bots',
  bindTitle: 'Bind a bot',
  platform: 'Platform',
  platformPlaceholder: 'Choose a platform',
  secret: 'Secret',
  secretPlaceholder: 'Enter the secret',
  principalPlaceholder: 'Enter the app ID or bot ID',
  'field.appId': 'App ID',
  'field.botId': 'Bot ID',
  bind: 'Bind',
  binding: 'Binding…',
  unbind: 'Unbind',
  unbinding: 'Unbinding…',
  bindError: 'The binding failed; check the platform and the secret and retry',
  unbindError: 'Unbinding failed; try again shortly',
  notLoaded: 'Status not loaded, restart the app',
  noBots: 'No bot bound yet',
  botDisabled: 'Disabled',
  reasonPrefix: 'Reason',
  stateOnline: 'Online',
  stateConnecting: 'Connecting',
  stateOffline: 'Offline',
  stateDisplaced: 'Taken over by another device; recovering automatically',
  stateFatal: 'Connection failed; regenerate the secret and bind again',
  'platform.lark': 'Feishu',
  'platform.wecom': 'WeCom',
  'platform.lark.hint': 'Enable the long connection on the open-platform application, subscribe to im.message.receive_v1, grant the required scopes and publish the app version.',
  'platform.wecom.hint': 'Enable API mode with the long connection for the smart bot in the WeCom admin console; a QR authorization link arrives in a later release.',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Message-channel settings copy. */
    'yootun.im': ImLocaleKey
  }
}

/** Dictionary namespace owned by this plugin. */
export const NS = 'yootun.im'
