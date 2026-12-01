/**
 * 平台切换 tablist：WAI-ARIA tabs 语义（role=tablist/tab、aria-selected、
 * aria-controls、方向键 / Home / End 漫游、roving tabindex、焦点跟随选择）与
 * 等宽滑动指示器均对齐官方 `SegmentedControl` 的实现口径；段内 logo 与在线
 * 计数徽标是本组件相对官方组件的扩展（官方 `label: string` 契约不接受段内
 * ReactNode，官方目录禁止改动，故按工单原型自绘）。
 * @module
 */
import { useEffect, useRef } from 'react'
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'
import css from './im.module.css'

/** One platform tab. */
export interface PlatformTabOption {
  /** The platform id the owner receives when this tab is chosen. */
  value: string
  /** Localized platform name. */
  label: string
  /** Bound-bot count badge of this platform. */
  count: number
  /** The platform glyph (a display asset); absent renders a letter placeholder. */
  glyph?: ReactNode | undefined
}

/** The keys that walk the tablist, per the WAI-ARIA tabs pattern. */
type WalkKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End'

function isWalkKey(key: string): key is WalkKey {
  return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown'
    || key === 'Home' || key === 'End'
}

/**
 * The option a walk key lands on from the selected one: arrows step and wrap,
 * Home and End jump to the ends.
 * @param options - the tabs in display order.
 * @param from - the selected index.
 * @param key - the walk key.
 * @returns the target option.
 */
function walk(options: readonly PlatformTabOption[], from: number, key: WalkKey): PlatformTabOption | undefined {
  if (key === 'Home') return options[0]
  if (key === 'End') return options[options.length - 1]
  const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1
  const count = options.length
  for (let offset = 1; offset < count; offset += 1) {
    const candidate = options[((from + step * offset) % count + count) % count]
    if (candidate !== undefined) return candidate
  }
  return undefined
}

/**
 * Render the platform tablist.
 * @param props.id - the owner's base id: each tab is `<id>-<value>` and names
 * `<id>-<value>-panel` as the panel it controls.
 * @param props.value - the selected platform; the control is fully controlled.
 * @param props.options - the platform tabs in display order; at least two.
 * @param props.onChange - called with the platform a click or a walk key asks
 * for, never with the platform already selected.
 * @param props.label - localized accessible name of the tablist.
 * @returns the tablist element.
 */
export function PlatformTabs({ id, value, options, onChange, label }: {
  id: string
  value: string
  options: readonly PlatformTabOption[]
  onChange: (next: string) => void
  label: string
}): ReactNode {
  const list = useRef<HTMLDivElement>(null)
  const selected = options.findIndex(option => option.value === value)

  // A walk key reports the next platform and the owner re-renders with it; the
  // keyboard then follows the selection so the roving tabindex stays usable.
  useEffect(() => {
    const root = list.current
    /* v8 ignore next -- the ref is attached to the always-rendered root before any effect runs. */
    if (root === null) return
    if (!root.contains(document.activeElement)) return
    root.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus()
  }, [value])

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!isWalkKey(event.key)) return
    event.preventDefault()
    const target = walk(options, selected, event.key)
    if (target !== undefined && target.value !== value) onChange(target.value)
  }

  const indicator = {
    '--dsh-segment-count': String(options.length),
    '--dsh-segment-index': String(selected),
  } as CSSProperties

  return (
    <div ref={list} role="tablist" aria-label={label} className={css.tabs} style={indicator}>
      <span aria-hidden="true" className={css.tabIndicator} />
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            id={`${id}-${option.value}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`${id}-${option.value}-panel`}
            tabIndex={active ? 0 : -1}
            className={css.tab}
            onClick={() => { if (!active) onChange(option.value) }}
            onKeyDown={onKeyDown}
          >
            <span aria-hidden="true" className={css.logo}>
              {option.glyph ?? option.label.charAt(0).toUpperCase()}
            </span>
            {option.label}
            <span className={css.tabCount}>{option.count}</span>
          </button>
        )
      })}
    </div>
  )
}
