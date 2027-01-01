/**
 * 流量/到期信息的 DOM 渲染（与纯逻辑 usage.ts 分开，根 tsconfig 不含 DOM lib）。
 */
import { el } from './dom'
import type { UsageSummary } from './usage'

/** 一行流量文字 + 可选的用量条；已过期时文字标红 */
export function usageLine(usage: UsageSummary): HTMLElement {
  const row = el(
    'div',
    { class: 'usage-line' },
    el('span', {
      class: `text-2xs break-words ${usage.expired ? 'usage-expired' : 'muted'}`,
      text: `流量：${usage.text}`,
    }),
    usage.percent !== null
      ? el(
          'div',
          { class: 'usage-bar', attrs: { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(usage.percent), 'aria-label': `流量已用 ${usage.percent}%` } },
          el('div', { class: 'usage-bar-fill', style: `width:${usage.percent}%` }),
        )
      : null,
  )
  return row
}
