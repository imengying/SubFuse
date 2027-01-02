/** 基础组件：按钮、对话框、提示条、空状态、徽标、开关、分段控件。 */
import { el, icon, ICONS } from './dom'
import { protocolClass } from './format'

// ---------------------------------------------------------------------------
// 按钮
// ---------------------------------------------------------------------------

export interface ButtonOptions {
  label: string
  onClick?: (event: MouseEvent) => void | Promise<void>
  variant?: 'outline' | 'primary' | 'tonal' | 'danger' | 'quiet'
  size?: 'sm' | 'md'
  iconPath?: string
  title?: string
  type?: 'button' | 'submit'
  disabled?: boolean
}

export function button(options: ButtonOptions): HTMLButtonElement {
  const classes = ['btn']
  if (options.variant && options.variant !== 'outline') classes.push(`btn-${options.variant}`)
  if (options.size === 'sm') classes.push('btn-sm')
  if (options.iconPath && !options.label) classes.push('btn-icon')
  const node = el('button', {
    class: classes.join(' '),
    attrs: {
      type: options.type ?? 'button',
      title: options.title ?? (options.iconPath && !options.label ? options.label : undefined),
      'aria-label': options.iconPath && !options.label ? (options.title ?? '') : undefined,
      disabled: options.disabled ?? false,
    },
  })
  if (options.iconPath) node.append(icon(options.iconPath, !options.label ? 20 : options.size === 'sm' ? 16 : 18))
  if (options.label) node.append(el('span', { text: options.label }))
  if (options.onClick) {
    // 调用方自行控制 disabled；这里不自动改状态，避免与外部状态竞争
    node.addEventListener('click', (event) => {
      if (node.disabled) return
      void options.onClick?.(event as MouseEvent)
    })
  }
  return node
}

export function iconButton(iconPath: string, label: string, onClick: () => void | Promise<void>): HTMLButtonElement {
  return button({ label: '', iconPath, title: label, variant: 'quiet', onClick })
}

/** 异步动作按钮：执行期间禁用并显示等待文案，避免重复点击 */
export function asyncButton(options: ButtonOptions & { pendingLabel?: string }): HTMLButtonElement {
  const node = button({ ...options, onClick: undefined })
  const labelNode = node.querySelector('span')
  const originalLabel = options.label
  node.addEventListener('click', async () => {
    if (node.disabled) return
    node.disabled = true
    node.setAttribute('aria-busy', 'true')
    if (labelNode) labelNode.textContent = options.pendingLabel ?? `${originalLabel}中…`
    try {
      await options.onClick?.(new MouseEvent('click'))
    } finally {
      node.disabled = false
      node.removeAttribute('aria-busy')
      if (labelNode) labelNode.textContent = originalLabel
    }
  })
  return node
}

// ---------------------------------------------------------------------------
// 提示条 / 徽标 / 空状态
// ---------------------------------------------------------------------------

export function note(
  text: string,
  tone: 'warning' | 'danger' | 'success' | 'info' = 'info',
  options: { plain?: boolean; alert?: boolean } = {},
): HTMLElement {
  const classes = ['note']
  if (tone !== 'info') classes.push(`note-${tone}`)
  if (options.plain) classes.push('note-plain')
  return el('div', {
    class: classes.join(' '),
    text,
    attrs: { role: options.alert ? 'alert' : undefined },
  })
}

export function badge(
  text: string,
  tone: 'default' | 'ok' | 'warn' | 'danger' | 'primary' = 'default',
  extraClass?: string,
): HTMLElement {
  const classes = ['badge']
  if (tone !== 'default') classes.push(`badge-${tone}`)
  if (extraClass) classes.push(extraClass)
  return el('span', { class: classes.join(' '), text })
}

/** 协议徽标：按协议着色（色系移植自 subboost 的 ProtocolBadge） */
export function protocolBadge(protocol: string): HTMLElement {
  return badge(protocol, 'default', protocolClass(protocol))
}

export function emptyState(title: string, hint: string, action?: HTMLElement): HTMLElement {
  const node = el('div', { class: 'empty' }, el('strong', { text: title }), el('span', { text: hint }))
  if (action) node.append(action)
  return node
}

// ---------------------------------------------------------------------------
// 开关
// ---------------------------------------------------------------------------

export function switchField(
  label: string,
  checked: boolean,
  onChange: (value: boolean) => void,
  options: { description?: string; id?: string } = {},
): HTMLElement {
  const id = options.id ?? `sw-${Math.random().toString(36).slice(2, 8)}`
  const input = el('input', {
    attrs: { type: 'checkbox', id, checked },
  })
  input.checked = checked
  input.addEventListener('change', () => onChange(input.checked))
  const control = el(
    'label',
    { class: 'switch', attrs: { for: id } },
    input,
    el('span', { class: 'switch-track' }, el('span', { class: 'switch-knob' })),
    el('span', { class: 'label-text', text: label }),
  )
  if (!options.description) return control
  return el('div', { class: 'field' }, control, el('span', { class: 'field-hint', text: options.description }))
}

// ---------------------------------------------------------------------------
// 分段控件（role=tablist）
// ---------------------------------------------------------------------------

export interface SegmentOption<T extends string> {
  value: T
  label: string
}

export function segmented<T extends string>(
  options: SegmentOption<T>[],
  current: T,
  onSelect: (value: T) => void,
  ariaLabel: string,
): HTMLElement {
  const host = el('div', { class: 'segmented', attrs: { role: 'tablist', 'aria-label': ariaLabel } })
  for (const option of options) {
    const check = el('span', { class: 'seg-check' }, icon(ICONS.check, 16))
    const btn = el(
      'button',
      {
        attrs: {
          type: 'button',
          role: 'tab',
          'aria-selected': option.value === current ? 'true' : 'false',
        },
      },
      check,
      el('span', { text: option.label }),
    )
    btn.addEventListener('click', () => {
      for (const tab of host.querySelectorAll('button[role="tab"]')) {
        tab.setAttribute('aria-selected', tab === btn ? 'true' : 'false')
      }
      onSelect(option.value)
    })
    host.append(btn)
  }
  return host
}

// ---------------------------------------------------------------------------
// 对话框
// ---------------------------------------------------------------------------

export interface DialogAction {
  label: string
  variant?: ButtonOptions['variant']
  onClick: () => void | boolean | Promise<void | boolean>
  closeOnClick?: boolean
}

export interface DialogOptions {
  title: string
  description?: string
  content?: Node
  actions?: DialogAction[]
  dialogClass?: string
  onClose?: () => void
}

export function openDialog(options: DialogOptions): { close: () => void; dialog: HTMLElement } {
  const opener = document.activeElement
  const overlay = el('div', { class: 'dialog-overlay' })
  const dialog = el('div', {
    class: options.dialogClass ? `dialog ${options.dialogClass}` : 'dialog',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title },
  })
  const close = () => {
    if (!overlay.isConnected) return
    overlay.remove()
    options.onClose?.()
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    document.removeEventListener('keydown', onKey)
  }
  const closeBtn = el(
    'button',
    {
      class: 'icon-act dialog-close',
      attrs: { type: 'button', title: '关闭', 'aria-label': '关闭对话框' },
      on: { click: close },
    },
    icon(ICONS.x, 20),
  )
  dialog.append(
    el('div', { class: 'dialog-head' }, el('h2', { class: 'dialog-title', text: options.title }), closeBtn),
  )
  if (options.description || options.content) {
    const bodyWrap = el('div', { class: 'dialog-body' })
    if (options.description) bodyWrap.append(el('p', { class: 'dialog-desc', text: options.description }))
    if (options.content) bodyWrap.append(options.content)
    dialog.append(bodyWrap)
  }

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') close()
    if (event.key !== 'Tab') return
    const fields = [...dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], summary, [tabindex]')]
      .filter((node) => node.tabIndex >= 0 && !node.matches(':disabled') && node.getClientRects().length)
    const first = fields[0]
    const last = fields.at(-1)
    if (!first || !last) return
    if (document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault()
      const target = event.shiftKey ? last : first
      target.focus()
    }
  }
  document.addEventListener('keydown', onKey)
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) close()
  })

  const actions = options.actions ?? []
  if (actions.length > 0) {
    const row = el('div', { class: 'dialog-actions' })
    for (const action of actions) {
      const btn = asyncButton({
        label: action.label,
        variant: action.variant ?? 'quiet',
        onClick: async () => {
          const accepted = await action.onClick()
          if (accepted !== false && action.closeOnClick !== false) close()
        },
      })
      row.append(btn)
    }
    dialog.append(row)
  }

  overlay.append(dialog)
  document.body.append(overlay)
  const firstField = [...dialog.querySelectorAll<HTMLElement>('input:not([type=checkbox]), textarea, select')]
    .find((node) => !node.matches(':disabled') && node.getClientRects().length)
  const initial = firstField ?? dialog.querySelector<HTMLElement>('.btn') ?? closeBtn
  initial.focus()
  return { close, dialog }
}

export function confirmDialog(options: {
  title: string
  description: string
  confirmLabel?: string
  danger?: boolean
}): Promise<boolean> {
  return new Promise((resolve) => {
    openDialog({
      title: options.title,
      description: options.description,
      onClose: () => resolve(false),
      actions: [
        { label: '取消', onClick: () => resolve(false) },
        {
          label: options.confirmLabel ?? '确定',
          variant: options.danger ? 'danger' : 'primary',
          onClick: () => resolve(true),
        },
      ],
    })
  })
}

// ---------------------------------------------------------------------------
// 字段包装
// ---------------------------------------------------------------------------

export interface FieldOptions {
  label: string
  hint?: string
  id?: string
}

export function field(options: FieldOptions, control: HTMLElement): HTMLElement {
  const id = options.id ?? `f-${Math.random().toString(36).slice(2, 8)}`
  const label = el('label', { class: 'label-text', text: options.label, attrs: { for: id } })
  // 给控件设置 id，让 label 的 for 能正确关联（可访问名）
  control.id = id
  const node = el('div', { class: 'field' }, label, control)
  if (options.hint) node.append(el('span', { class: 'field-hint', text: options.hint }))
  return node
}

export function textInput(value = '', placeholder?: string): HTMLInputElement {
  const input = el('input', { class: 'input', attrs: { type: 'text', placeholder: placeholder ?? undefined } })
  input.value = value
  return input
}

export function textareaInput(value = '', placeholder?: string): HTMLTextAreaElement {
  const input = el('textarea', { class: 'textarea', attrs: { placeholder: placeholder ?? undefined } })
  input.value = value
  return input
}

