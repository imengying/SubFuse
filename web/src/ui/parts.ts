/** MD3 卡片容器（标题 / 图标 / 副标题 / 右上操作区）。 */
import { el, icon } from './dom'

export interface CardOptions {
  action?: HTMLElement
  iconPath?: string
  iconClass?: string
}

export function card(title: string, content: Node, subtitle?: string, options: CardOptions = {}): HTMLElement {
  const titleNode = options.iconPath
    ? el(
        'h2',
        { class: 'card-title card-title-icon' },
        el('span', { class: `card-icon ${options.iconClass ?? 'accent-primary'}` }, icon(options.iconPath, 19)),
        el('span', { text: title }),
      )
    : el('h2', { class: 'card-title', text: title })

  const head = el(
    'div',
    { class: 'card-head' },
    el('div', { class: 'card-head-text' }, titleNode, subtitle ? el('p', { class: 'card-subtitle', text: subtitle }) : null),
  )
  if (options.action) {
    head.append(el('div', { class: 'row' }, options.action))
  }

  return el('section', { class: 'card' }, head, content)
}

export {
  badge,
  asyncButton,
  emptyState,
  note,
  button,
  iconButton,
  confirmDialog,
  openDialog,
  field,
  textInput,
  textareaInput,
  switchField,
  segmented,
} from './components'
