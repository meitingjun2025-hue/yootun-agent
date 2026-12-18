/**
 * 创作台装配常量（无副作用模块）：工作台 id、面板 id、侧栏顺位与词典命名空间。
 * bundle 装配测试直接消费本模块核对真实常量，不从 client 入口导入（入口带
 * React 与样式表副作用）。
 * @module
 */
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'

/** 本工作台在可见性枚举中的 id（与 tools 的 `CREATIVE_WORKBENCH_ID` 同名）。 */
export const WORKBENCH_ID = 'creative' as const

/** 中央面板 id（branded）。 */
export const PANEL_ID = 'creative-workbench' as MainPanelId

/** sidebar 入口 order：沿既有最大顺位 54 后追加，不改原面板排序。 */
export const PANEL_ORDER = 55

/** 词典命名空间（locale seat 与 slots 注册共用）。 */
export const NS = 'yootun.creativeWorkbench'
