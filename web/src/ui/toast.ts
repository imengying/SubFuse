/** 全局 Toast：失败/成功/提示统一反馈，role=alert 只用于需要立即朗读的内容。 */
import { el } from './dom'

export type ToastTone = 'info' | 'success' | 'warning' | 'danger'

let viewport: HTMLElement | null = null

function ensureViewport(): HTMLElement {
  if (viewport && viewport.isConnected) return viewport
  const node = el('div', { class: 'toast-viewport', attrs: { 'aria-live': 'polite', 'aria-atomic': 'true' } })
  document.body.append(node)
  viewport = node
  return node
}

export function toast(message: string, tone: ToastTone = 'info', durationMs = 3500): void {
  const host = ensureViewport()
  const card = el('div', {
    class: `toast${tone === 'info' ? '' : ` toast-${tone}`}`,
    text: message,
    attrs: { role: tone === 'danger' ? 'alert' : 'status' },
  })
  host.append(card)
  setTimeout(() => {
    card.remove()
  }, durationMs)
}
