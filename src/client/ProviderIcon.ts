import { createElement, type ReactNode } from 'react'

/** One source-to-exits mark for both navigation and the settings header. */
export function ProviderIcon({ size }: { size: number }): ReactNode {
  return createElement('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.6,
    strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: false,
  },
  createElement('path', { d: 'M6 12C11 12 11 5 16 5M6 12H16M6 12C11 12 11 19 16 19' }),
  ...[[4, 12], [18, 5], [18, 12], [18, 19]].map(([cx, cy], index) =>
    createElement('circle', { key: index, cx, cy, r: 2 })),
  )
}
