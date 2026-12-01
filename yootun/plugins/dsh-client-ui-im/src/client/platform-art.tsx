/**
 * 平台显示资产：tab 与机器人卡头像的官方 glyph（SVG path 取自工单下发原型
 * `im-ui-mock-v2.html` 的 `<symbol>` 定义）。本文件是 `dsh-client-ui-im` 里
 * 平台身份的显示出口（与 `locales.ts` 同一豁免口径：平台中立扫描豁免本文件）；
 * 目录外平台回落 `undefined`，由调用方渲染文字占位。
 * @module
 */
import type { ReactNode } from 'react'

/** 平台 id → tab / 头像 glyph；表键即适配器目录的平台 id。 */
const GLYPHS: Record<string, ReactNode> = {
  lark: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#00D6B9" d="M7.2 4.5h7.6c1.2 0 2.1.55 2.7 1.58 1.05 1.8 1.55 3.45 1.58 4.95-2.04-.62-4.2-.15-6.22 1.45C11.3 9.7 9.42 7.04 7.2 4.5Z" />
      <path fill="#1456B8" d="M10.8 13.55c3.3-2.93 5.72-4.24 9.47-2.52-1.2 1.45-2.27 4.18-3.86 5.43-1.67 1.31-3.9.5-5.61-.64v-2.27Z" />
      <path fill="#3370FF" d="M4.4 8.35c3.47 3.61 7.25 6.1 10.33 5.7 1.06-.14 2.2-.72 3.4-1.72-1.04 2.65-2.6 4.8-5.06 6-2.46 1.2-5.56.52-7.42-.72A2.76 2.76 0 0 1 4.4 15.3V8.35Z" />
    </svg>
  ),
  wecom: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path fill="none" stroke="#3370FF" strokeWidth="2.35" strokeLinecap="round" strokeLinejoin="round" d="M17.7 14.5c1.05-1.12 1.65-2.52 1.65-4.03 0-3.82-3.58-6.92-8-6.92s-8 3.1-8 6.92 3.58 6.92 8 6.92c1.17 0 2.28-.22 3.28-.62" />
      <path fill="#07C160" d="M16.1 15.15c.7-.7 1.83-.7 2.53 0s.7 1.83 0 2.53-1.83.7-2.53 0-.7-1.83 0-2.53Z" />
      <path fill="#FFB800" d="M19.25 13.45a1.36 1.36 0 1 1 1.92 1.92 1.36 1.36 0 0 1-1.92-1.92Z" />
      <path fill="#FF7A00" d="M19.55 18.05a1.16 1.16 0 1 1 1.64 1.64 1.16 1.16 0 0 1-1.64-1.64Z" />
      <path fill="#3370FF" d="M15.25 18.75a.92.92 0 1 1 1.3 1.3.92.92 0 0 1-1.3-1.3Z" />
    </svg>
  ),
}

/**
 * The platform glyph of one platform id.
 * @param platform - the platform id (an adapter-catalog key).
 * @returns the glyph, or `undefined` for a platform outside the display assets.
 */
export function platformGlyph(platform: string): ReactNode | undefined {
  return GLYPHS[platform]
}
