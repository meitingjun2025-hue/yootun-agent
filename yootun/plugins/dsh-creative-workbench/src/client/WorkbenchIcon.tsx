/**
 * 侧栏入口图标（几何对齐官方 16px 图标盒；无品牌素材）：画布与笔触。
 * @module
 */
import type { ReactNode } from 'react'

/**
 * The sidebar row icon.
 * @param props.size - the sidebar's icon size (16px box).
 * @param props.active - whether the panel is selected.
 * @returns decorative creative-studio panel icon.
 */
export function WorkbenchIcon(props: { size: number; active: boolean }): ReactNode {
  const size = props.size
  return (
    <svg width={size} height={size} viewBox='0 0 16 16' fill='none' aria-hidden='true'>
      <rect x='1.5' y='2.5' width='13' height='11' rx='2' stroke='currentColor' />
      <path d='M5.2 10.8 9.4 6.6l-1-1-4.2 4.2v1h1Z' stroke='currentColor' strokeWidth='1.1' strokeLinejoin='round' />
      <path d='M10.4 4.9a.9.9 0 0 1 1.3 1.3l-.7.7-1.3-1.3.7-.7Z' fill='currentColor' fillOpacity='0.55' />
    </svg>
  )
}
