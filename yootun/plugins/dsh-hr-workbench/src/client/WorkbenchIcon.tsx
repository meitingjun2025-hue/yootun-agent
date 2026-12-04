/**
 * 侧栏入口图标（几何对齐官方 16px 图标盒；无品牌素材）：日历页 + 调休
 * 「休」格语义（日历格中一枚对角划线的空格），全部几何元素、无文字。
 * @module
 */
import type { ReactNode } from 'react'

/**
 * The sidebar row icon.
 * @param props.size - the sidebar's icon size (16px box).
 * @param props.active - whether the panel is selected.
 * @returns decorative calendar panel icon.
 */
export function WorkbenchIcon(props: { size: number; active: boolean }): ReactNode {
  const size = props.size
  return (
    <svg width={size} height={size} viewBox='0 0 16 16' fill='none' aria-hidden='true'>
      <rect x='1.5' y='2.5' width='13' height='11' rx='2' stroke='currentColor' />
      <path d='M1.5 5.5h13' stroke='currentColor' strokeOpacity='0.55' />
      <path d='M5 1.5v2M11 1.5v2' stroke='currentColor' strokeLinecap='round' />
      <rect x='8.2' y='7.7' width='3.6' height='3.6' rx='0.8' stroke='currentColor' strokeWidth='1.1' />
      <path d='M8.6 10.9l2.8-2.8' stroke='currentColor' strokeWidth='1.1' strokeLinecap='round' />
    </svg>
  )
}
