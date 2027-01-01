/**
 * 设置页：站点名称与登录人机验证（Cloudflare Turnstile）。
 */
import { el } from '../ui/dom'
import { badge, field, note, switchField, textInput } from '../ui/components'
import { card } from '../ui/parts'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'

interface SettingsResponse {
  site_name: string
  turnstile: { enabled: boolean; site_key: string; has_secret: boolean }
  turnstile_state?: 'disabled' | 'broken' | 'required'
  turnstile_warning?: string | null
}

export function renderSettings(api: ApiClient, reload: () => Promise<void>): HTMLElement {
  const host = el('div', { class: 'stack' })
  const body = el('div', { class: 'stack' }, el('div', { class: 'muted text-xs', text: '加载设置…' }))
  host.append(
    card('系统设置', body, '配置站点名称与登录人机验证。'),
  )

  const render = (settings: SettingsResponse): void => {
    const { turnstile } = settings

    const siteName = textInput(settings.site_name, 'SubFuse')
    const enabled = switchField('启用登录人机验证', turnstile.enabled, () => undefined, {
      description: '勾选后登录必须先通过 Cloudflare Turnstile 校验；配置不完整时登录会被拒绝，不会静默跳过',
      id: 'turnstile-enabled',
    })
    const enabledInput = enabled.querySelector<HTMLInputElement>('input[type=checkbox]')

    const siteKey = textInput(turnstile.site_key, '0x4AAAAAAA…')
    const secret = textInput('', turnstile.has_secret ? '留空不变' : 'Secret Key')
    secret.type = 'password'
    secret.autocomplete = 'off'

    const secretBadge = badge(turnstile.has_secret ? '已配置' : '未配置', turnstile.has_secret ? 'ok' : 'default')
    const statusHost = el('div')
    const drawStatus = (state: string | undefined, warning: string | null | undefined): void => {
      statusHost.replaceChildren()
      if (state === 'required') {
        statusHost.append(note('人机验证已启用，登录时会要求完成校验。', 'success'))
      } else if (state === 'broken') {
        statusHost.append(note(warning ?? '人机验证配置不完整，登录会被拒绝。', 'danger', { alert: true }))
      }
    }
    drawStatus(settings.turnstile_state, settings.turnstile_warning)

    const errorHost = el('div')
    const saveButton = el('button', { class: 'btn btn-primary', text: '保存设置', attrs: { type: 'button' } })
    saveButton.addEventListener('click', async () => {
      errorHost.replaceChildren()
      saveButton.disabled = true
      saveButton.textContent = '保存中…'
      try {
        const payload = {
          site_name: siteName.value.trim(),
          turnstile: {
            enabled: enabledInput?.checked ?? false,
            site_key: siteKey.value.trim(),
            ...(secret.value.trim() ? { secret_key: secret.value.trim() } : {}),
          },
        }
        const saved = await api.put<SettingsResponse>('/api/settings', payload)
        secret.value = ''
        secret.placeholder = saved.turnstile.has_secret ? '留空不变' : 'Secret Key'
        secretBadge.textContent = saved.turnstile.has_secret ? '已配置' : '未配置'
        secretBadge.className = saved.turnstile.has_secret ? 'badge badge-ok' : 'badge'
        clearSecret.disabled = !saved.turnstile.has_secret
        drawStatus(saved.turnstile_state, saved.turnstile_warning)
        toast(
          saved.turnstile_state === 'broken' ? '已保存，但配置不完整，登录会被拒绝' : '设置已保存',
          saved.turnstile_state === 'broken' ? 'warning' : 'success',
        )
        await reload()
      } catch (err) {
        errorHost.replaceChildren(note(apiErrorMessage(err), 'danger', { alert: true }))
      } finally {
        saveButton.disabled = false
        saveButton.textContent = '保存设置'
      }
    })

    const clearSecret = el('button', {
      class: 'btn btn-sm btn-danger',
      text: '清除私钥',
      attrs: { type: 'button', disabled: !turnstile.has_secret },
    })
    clearSecret.addEventListener('click', async () => {
      errorHost.replaceChildren()
      try {
        const saved = await api.put<SettingsResponse>('/api/settings', { turnstile: { clear_secret: true } })
        secret.placeholder = 'Secret Key'
        secretBadge.textContent = '未配置'
        secretBadge.className = 'badge'
        clearSecret.disabled = true
        drawStatus(saved.turnstile_state, saved.turnstile_warning)
        toast('已清除私钥', 'success')
        await reload()
      } catch (err) {
        errorHost.replaceChildren(note(apiErrorMessage(err), 'danger', { alert: true }))
      }
    })

    body.replaceChildren(
      el(
        'div',
        { class: 'settings-section' },
        field({ label: '站点名称', hint: '显示在标题栏、登录页与导入落地页；留空则用默认值' }, siteName),
      ),
      el('div', { class: 'settings-divider' }),
      el(
        'div',
        { class: 'settings-section' },
        el('h2', { class: 'settings-title', text: '登录人机验证（Cloudflare Turnstile）' }),
        enabled,
        el(
          'div',
          { class: 'form-grid form-grid-2' },
          field({ label: '站点公钥', hint: '在 Cloudflare 控制台 Turnstile 页面获取（Site Key）' }, siteKey),
          field({ label: '私钥', hint: '加密存储，永不回传；留空表示不修改' }, secret),
        ),
        el(
          'div',
          { class: 'settings-secret-row' },
          el('span', { class: 'muted text-xs', text: '当前私钥状态：' }),
          secretBadge,
          el('span', { class: 'spacer' }),
          clearSecret,
        ),
        statusHost,
      ),
      errorHost,
      el('div', { class: 'settings-actions' }, saveButton),
    )
  }

  void api
    .get<SettingsResponse>('/api/settings')
    .then(render)
    .catch((err) => {
      body.replaceChildren(note(apiErrorMessage(err), 'danger', { alert: true }))
    })

  return host
}
