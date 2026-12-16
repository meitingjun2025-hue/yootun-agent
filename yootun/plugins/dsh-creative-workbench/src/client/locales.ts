/**
 * 创作台 locale 词典：zh 为键集事实源，en 全量同步（plugin-ui-ux §七）。
 * 当前仅开放入口与身份识别，词条如实说明开放范围；业务词条随后续版本扩充。
 * @module
 */
import { NS } from '../constants.ts'

export { NS }

export const zh = {
  'panel': '创作台',
  'panel.subtitle': '图片生成与本地图库（分阶段开放）',
  'identity.title': '当前员工',
  'identity.resolving': '正在确认身份…',
  'identity.account': '账号 {account}',
  'state.preparing': '创作台准备中',
  'state.preparingDetail': '图片生成与本地图库将在后续版本开放；当前版本仅开放入口与身份识别。',
} satisfies Record<string, string>

export type CreativeLocaleKey = keyof typeof zh

export const en: Record<CreativeLocaleKey, string> = {
  'panel': 'Creative workbench',
  'panel.subtitle': 'Image generation and local gallery (rolling out in stages)',
  'identity.title': 'Signed-in employee',
  'identity.resolving': 'Confirming identity…',
  'identity.account': 'Account {account}',
  'state.preparing': 'The creative workbench is being prepared',
  'state.preparingDetail': 'Image generation and the local gallery arrive in a later release; this version opens the entry and identity recognition only.',
}
