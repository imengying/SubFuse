/** 登录页：居中品牌 Logo + SubBoost 聚光灯卡片 + 用户名/密码 + 可选 Turnstile。 */
import { brandLogo, el, icon, ICONS } from '../ui/dom'
import { asyncButton, button, field, note, textInput } from '../ui/components'
import { attachSpotlight } from '../ui/parts'
import { createTurnstileWidget, type TurnstileWidget } from '../ui/turnstile'
import { apiErrorMessage, type ApiClient } from '../api'
import { applyTheme, getCurrentTheme, persistTheme, type ThemeName } from '../theme'

export interface LoginOptions {
  /** 站点名称（默认 SubFuse） */
  appName?: string
  /** 后端 /api/auth/session 返回的 Turnstile 站点公钥；空字符串表示未启用 */
  turnstileSiteKey?: string
  onSuccess: () => void
  onThemeChange?: () => void
}

export function renderLogin(api: ApiClient, opts: LoginOptions): HTMLElement {
  const siteKey = (opts.turnstileSiteKey ?? '').trim()
  const appName = opts.appName?.trim() || 'SubFuse'

  const username = textInput('', '请输入用户名')
  username.autocomplete = 'username'
  const password = textInput('', '请输入密码')
  password.type = 'password'
  password.autocomplete = 'current-password'

  const errorHost = el('div', { attrs: { hidden: true } })
  const clearError = (): void => {
    errorHost.replaceChildren()
    errorHost.hidden = true
  }
  const showError = (message: string): void => {
    errorHost.hidden = false
    errorHost.replaceChildren(note(message, 'danger', { alert: true }))
  }

  let widget: TurnstileWidget | null = null
  if (siteKey) {
    widget = createTurnstileWidget({
      siteKey,
      theme: getCurrentTheme(),
      onError: (message) => showError(message),
      onVerified: () => clearError(),
    })
  }

  const submit = asyncButton({
    label: '进入管理台',
    variant: 'primary',
    pendingLabel: '登录中…',
    type: 'submit',
    onClick: async () => {
      clearError()
      const name = username.value.trim()
      const pass = password.value
      if (!name || !pass) {
        showError('请填写用户名和密码')
        return
      }
      if (widget) {
        const token = widget.token()
        if (!token) {
          if (widget.failed()) {
            widget.reset()
            showError('正在重新进行人机验证，请完成后再次登录')
          } else {
            widget.retry()
            showError('请先完成人机验证')
          }
          return
        }
      }
      try {
        await api.post('/api/auth/login', {
          username: name,
          password: pass,
          turnstile_token: widget?.token() ?? '',
        })
        widget?.destroy()
        opts.onSuccess()
      } catch (err) {
        widget?.reset()
        showError(apiErrorMessage(err))
      }
    },
  })
  submit.classList.add('login-submit')

  const themeToggle = button({
    label: '',
    iconPath: getCurrentTheme() === 'dark' ? ICONS.sun : ICONS.moon,
    title: getCurrentTheme() === 'dark' ? '切换到浅色主题' : '切换到深色主题',
    variant: 'outline',
    onClick: () => {
      const next: ThemeName = getCurrentTheme() === 'dark' ? 'light' : 'dark'
      persistTheme(next)
      applyTheme(next)
      const label = next === 'dark' ? '切换到浅色主题' : '切换到深色主题'
      themeToggle.title = label
      themeToggle.setAttribute('aria-label', label)
      themeToggle.replaceChildren(icon(next === 'dark' ? ICONS.sun : ICONS.moon, 16))
      if (widget && siteKey) {
        const oldEl = widget.element
        widget.destroy()
        widget = createTurnstileWidget({
          siteKey,
          theme: next,
          onError: (message) => showError(message),
          onVerified: () => clearError(),
        })
        oldEl.replaceWith(widget.element)
      }
    },
  })
  themeToggle.classList.add('login-theme-toggle', 'btn-icon')

  const brand = el(
    'div',
    { class: 'login-brand' },
    el('div', { class: 'login-logo' }, brandLogo(56)),
    el('h1', { class: 'login-title', text: appName }),
  )

  const formInner = el(
    'div',
    { class: 'spotlight-content login-fields' },
    field({ label: '用户名' }, username),
    field({ label: '密码' }, password),
    widget ? widget.element : null,
    errorHost,
    submit,
  )

  const form = el(
    'form',
    {
      class: 'card login-card',
      attrs: { novalidate: true },
      on: {
        submit: (event) => {
          event.preventDefault()
          submit.click()
        },
      },
    },
    formInner,
  )
  attachSpotlight(form)

  const column = el('div', { class: 'login-column' }, brand, form)
  const wrap = el('div', { class: 'login-wrap animate-page-in' }, themeToggle, column)
  queueMicrotask(() => username.focus())
  return wrap
}
