/**
 * Shared client React UI primitives (`RedmineIcon`, `StyleSheet`).
 */
import { CLIENT_EXTRA_CSS } from './constants.js';

export function makeClientUiPrimitives(React, tokensCss = '') {
  const h = React.createElement;
  const resolvedTokensCss = typeof tokensCss === 'string' ? tokensCss : '';

  function RedmineIcon({ size = 18 }) {
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 3 }),
      h('line', { x1: 3, y1: 9, x2: 21, y2: 9 }),
      h('line', { x1: 9, y1: 9, x2: 9, y2: 20 }),
      h('line', { x1: 15, y1: 9, x2: 15, y2: 20 })
    );
  }

  function StyleSheet() {
    return h('style', null, `${resolvedTokensCss}\n${CLIENT_EXTRA_CSS}`);
  }

  return { RedmineIcon, StyleSheet };
}
