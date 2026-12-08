/**
 * 侧栏入口与行内状态图标（几何对齐官方 16px 图标盒；无品牌素材、无文字）：
 * 主图标用盾牌内对勾表达系统管理；Eye / EyeOff 供 Key 列与弹窗的显隐按钮。
 * @module
 */
import type { ReactNode } from 'react'

/**
 * The sidebar row icon.
 * @param props.size - the sidebar's icon size (16px box).
 * @param props.active - whether the panel is selected.
 * @returns decorative shield panel icon.
 */
export function WorkbenchIcon(props: { size: number; active: boolean }): ReactNode {
  const size = props.size
  return (
    <svg width={size} height={size} viewBox='0 0 16 16' fill='none' aria-hidden='true'>
      <path d='M8 1.75 13 3.4v4.2c0 3.2-2.05 5.35-5 6.65-2.95-1.3-5-3.45-5-6.65V3.4L8 1.75Z' stroke='currentColor' />
      <path d='m5.7 7.95 1.65 1.7 3-3.3' stroke='currentColor' strokeLinecap='round' strokeLinejoin='round' />
    </svg>
  )
}

/**
 * A 16px linear eye icon for revealing a masked key.
 * @returns decorative reveal icon.
 */
export function EyeIcon(): ReactNode {
  return (
    <svg width='16' height='16' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
      <path d='M1.5 8S3.85 3.75 8 3.75 14.5 8 14.5 8 12.15 12.25 8 12.25 1.5 8 1.5 8Z' stroke='currentColor' strokeWidth='1.5' strokeLinejoin='round' />
      <circle cx='8' cy='8' r='2' stroke='currentColor' strokeWidth='1.5' />
    </svg>
  )
}

/**
 * A 16px linear eye-off icon for hiding a revealed key.
 * @returns decorative conceal icon.
 */
export function EyeOffIcon(): ReactNode {
  return (
    <svg width='16' height='16' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
      <path d='M2.6 4.8A11.6 11.6 0 0 0 1.5 8s2.35 4.25 6.5 4.25c1.37 0 2.54-.39 3.53-.94M6.2 3.99A5.8 5.8 0 0 1 8 3.75C12.15 3.75 14.5 8 14.5 8a12 12 0 0 1-1.1 1.53' stroke='currentColor' strokeWidth='1.5' strokeLinecap='round' />
      <circle cx='8' cy='8' r='2' stroke='currentColor' strokeWidth='1.5' />
      <path d='M2.5 13.5 13.5 2.5' stroke='currentColor' strokeWidth='1.5' strokeLinecap='round' />
    </svg>
  )
}

/**
 * A 16px linear image icon for media output type placeholders.
 * @returns decorative image icon.
 */
export function MediaImageIcon(): ReactNode {
  return (
    <svg width='16' height='16' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
      <rect x='2.25' y='3.25' width='11.5' height='9.5' rx='1.5' stroke='currentColor' strokeWidth='1.5' />
      <circle cx='6' cy='7' r='1.25' stroke='currentColor' strokeWidth='1.2' />
      <path d='m4 11.5 2.8-2.6 2.2 1.8 2.1-2.2 2.7 3' stroke='currentColor' strokeWidth='1.3' strokeLinecap='round' strokeLinejoin='round' />
    </svg>
  )
}

/**
 * A 16px linear video icon for media output type placeholders.
 * @returns decorative video icon.
 */
export function MediaVideoIcon(): ReactNode {
  return (
    <svg width='16' height='16' viewBox='0 0 16 16' fill='none' aria-hidden='true'>
      <rect x='2.25' y='4.25' width='8.5' height='7.5' rx='1.5' stroke='currentColor' strokeWidth='1.5' />
      <path d='m10.75 7.35 3-2v5.3l-3-2Z' stroke='currentColor' strokeWidth='1.4' strokeLinejoin='round' />
    </svg>
  )
}
