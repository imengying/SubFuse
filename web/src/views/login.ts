/** 登录页：用户名/密码 + 可选的人机验证（Turnstile）；失败内联报错（role=alert）。 */
import { el } from '../ui/dom'
import { asyncButton, field, note, textInput } from '../ui/components'
import { createTurnstileWidget, type TurnstileWidget } from '../ui/turnstile'
import { apiErrorMessage, type ApiClient } from '../api'
import { getCurrentTheme } from '../theme'

export interface LoginOptions {
  /** 后端 /api/auth/session 返回的 Turnstile 站点公钥；空字符串表示未启用 */
  turnstileSiteKey?: string
  onSuccess: () => void
}

export function renderLogin(api: ApiClient, opts: LoginOptions): HTMLElement {
  const siteKey = (opts.turnstileSiteKey ?? '').trim()

  const username = textInput('', 'admin')
  username.autocomplete = 'username'
  const password = textInput()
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

  const form = el('form', {
    class: 'login-card stack',
    attrs: { novalidate: true },
    on: {
      submit: (event) => {
        event.preventDefault()
        submit.click()
      },
    },
  })
  form.append(
    el('div', { class: 'row' }, el('span', { class: 'brand-mark', text: 'S' }), el('strong', { text: 'SubFuse' })),
    el('p', { class: 'muted text-sm', text: '登录后管理源、节点与订阅链接。' }),
    field({ label: '用户名' }, username),
    field({ label: '密码' }, password),
  )
  if (widget) form.append(widget.element, el('p', { class: 'muted text-2xs', text: '登录前需要完成人机验证。' }))
  form.append(errorHost, submit)

  const wrap = el('div', { class: 'login-wrap animate-page-in' }, form)
  queueMicrotask(() => username.focus())
  return wrap
}
