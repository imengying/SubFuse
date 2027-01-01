/** 卡片容器（内容 + 标题 + 副标题 + 可选操作区）。 */
import { el } from './dom'

export interface CardOptions {
  action?: HTMLElement
}

export function card(title: string, content: Node, subtitle?: string, options: CardOptions = {}): HTMLElement {
  const head = el(
    'div',
    { class: 'card-head' },
    el('div', {}, el('h2', { class: 'card-title', text: title }), subtitle ? el('p', { class: 'card-subtitle', text: subtitle }) : null),
  )
  if (options.action) {
    const actionRow = el('div', { class: 'row' }, options.action)
    head.append(actionRow)
  }
  return el('section', { class: 'card' }, head, content)
}

export { badge, asyncButton, emptyState, note, button, iconButton, confirmDialog, openDialog, field, textInput, textareaInput, switchField, segmented } from './components'
