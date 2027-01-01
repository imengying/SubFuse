/** 登录页：居中品牌 Logo + 用户名/密码 + 可选的人机验证（Turnstile）；失败内联报错（role=alert）。 */
import { brandLogo, el, ICONS } from '../ui/dom'
import { asyncButton, button, field, note, textInput } from '../ui/components'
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

  const errorHost = el('div')
  const showError = (message: string): void => {
    errorHost.replaceChildren(note(message, 'danger', { alert: true }))
  }

  let widget: TurnstileWidget | null = null
  if (siteKey) {
    widget = createTurnstileWidget({
      siteKey,
      theme: getCurrentTheme(),
      onError: (message) => showError(message),
    })
  }

  const submit = asyncButton({
    label: '登录',
    variant: 'primary',
    pendingLabel: '登录中…',
    type: 'submit',
    onClick: async () => {
      errorHost.replaceChildren()
      const name = username.value.trim()
      const pass = password.value
      if (!name || !pass) {
        showError('请填写用户名和密码')
        return
      }
      // 还没拿到人机验证令牌：先触发一次校验，而不是直接把空令牌提交上去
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
        // 人机验证令牌是一次性的：失败后必须重置，否则重试一定还是同一个错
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
    variant: 'quiet',
    onClick: () => {
      const next: ThemeName = getCurrentTheme() === 'dark' ? 'light' : 'dark'
      persistTheme(next)
      applyTheme(next)
      widget?.destroy()
      opts.onThemeChange?.()
    },
  })
  themeToggle.classList.add('login-theme-toggle')

  const brand = el(
    'div',
    { class: 'login-brand' },
    el('div', { class: 'login-logo' }, brandLogo(52)),
    el('h1', { class: 'login-title', text: appName }),
  )

  const form = el('form', {
    class: 'login-card',
    attrs: { novalidate: true },
    on: {
      submit: (event) => {
        event.preventDefault()
        submit.click()
      },
    },
  })
  form.append(
    brand,
    el(
      'div',
      { class: 'login-fields' },
      field({ label: '用户名' }, username),
      field({ label: '密码' }, password),
    ),
  )
  if (widget) form.append(widget.element)
  form.append(errorHost, submit)

  const wrap = el('div', { class: 'login-wrap animate-page-in' }, themeToggle, form)
  queueMicrotask(() => username.focus())
  return wrap
}
