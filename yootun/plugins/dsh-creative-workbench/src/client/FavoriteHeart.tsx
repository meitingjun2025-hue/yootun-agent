/** 空心和实心分别表示未收藏和已收藏，按钮提供可访问名称。 */
import type { ReactNode } from 'react'

/**
 * 与收藏按钮的按压态同步。
 * @param props - 当前收藏状态。
 * @returns 不参与读屏的心形图标。
 */
export function FavoriteHeart(props: { active: boolean }): ReactNode {
  return (
    <svg color={props.active ? 'var(--dsw-alias-state-error-primary)' : undefined} width='19' height='19' viewBox='0 0 24 24' aria-hidden='true' fill={props.active ? 'currentColor' : 'none'} stroke='currentColor' strokeWidth='1.8' strokeLinejoin='round'>
      <path d='M12 21C9 18 2 13.6 2 8a5.3 5.3 0 0 1 10-2.4A5.3 5.3 0 0 1 22 8c0 5.6-7 10-10 13Z' />
    </svg>
  )
}
