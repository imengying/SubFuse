/** 卡片容器（带 SubBoost 风格聚光灯鼠标跟随光斑 + 标题/图标/副标题/操作区）。 */
import { el, icon } from './dom'

export interface CardOptions {
  action?: HTMLElement
  iconPath?: string
  iconClass?: string
  glowColor?: string
  spotlight?: boolean
}

/**
 * 为卡片挂载鼠标跟随聚光灯浮层（纯 CSS 变量更新，不触发重排与合成层常驻）。
 */
export function attachSpotlight(cardEl: HTMLElement, glowColor?: string): void {
  cardEl.classList.add('spotlight-card')
  const glow = el('div', {
    class: 'spotlight-glow',
    attrs: { 'aria-hidden': 'true' },
  })
  if (glowColor) glow.style.setProperty('--spotlight-color', glowColor)
  cardEl.prepend(glow)

  cardEl.addEventListener('pointermove', (event) => {
    const rect = cardEl.getBoundingClientRect()
    glow.style.setProperty('--spotlight-x', `${event.clientX - rect.left}px`)
    glow.style.setProperty('--spotlight-y', `${event.clientY - rect.top}px`)
  })
  cardEl.addEventListener('pointerenter', () => {
    glow.style.setProperty('--spotlight-opacity', '1')
  })
  cardEl.addEventListener('pointerleave', () => {
    glow.style.setProperty('--spotlight-opacity', '0')
  })
}

export function card(title: string, content: Node, subtitle?: string, options: CardOptions = {}): HTMLElement {
  const titleNode = options.iconPath
    ? el(
        'h2',
        { class: 'card-title card-title-icon' },
        el('span', { class: `card-icon ${options.iconClass ?? 'accent-primary'}` }, icon(options.iconPath, 17)),
        el('span', { text: title }),
      )
    : el('h2', { class: 'card-title', text: title })

  const head = el(
    'div',
    { class: 'card-head' },
    el('div', { class: 'card-head-text' }, titleNode, subtitle ? el('p', { class: 'card-subtitle', text: subtitle }) : null),
  )
  if (options.action) {
    const actionRow = el('div', { class: 'row' }, options.action)
    head.append(actionRow)
  }

  const inner = el('div', { class: 'spotlight-content' }, head, content)
  const section = el('section', { class: 'card' }, inner)
  if (options.spotlight !== false) {
    attachSpotlight(section, options.glowColor)
  }
  return section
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
