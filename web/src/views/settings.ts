/**
 * 设置页：站点名称与 Cloudflare Turnstile。
 */
import { el } from '../ui/dom'
import { confirmDialog, field, note, switchField, textInput } from '../ui/components'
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
  const body = el('div', { class: 'stack' }, el('div', { class: 'muted text-xs', text: '加载中…' }))
  host.append(card('系统设置', body, '站点名称与登录人机验证'))

  const render = (settings: SettingsResponse): void => {
    const { turnstile } = settings

    const siteName = textInput(settings.site_name, 'SubFuse')
    const enabled = switchField('启用', turnstile.enabled, () => undefined, {
      id: 'turnstile-enabled',
    })
    const enabledInput = enabled.querySelector<HTMLInputElement>('input[type=checkbox]')

    const siteKey = textInput(turnstile.site_key, '0x4AAAAAAA…')
    const secret = textInput('', turnstile.has_secret ? '已配置（留空不变）' : 'Secret Key')
    secret.type = 'password'
    secret.autocomplete = 'off'

    const statusHost = el('div', { attrs: { hidden: true } })
    const drawStatus = (state: string | undefined, warning: string | null | undefined): void => {
      statusHost.replaceChildren()
      if (state === 'required') {
        statusHost.hidden = false
        statusHost.append(note('人机验证已生效。', 'success'))
      } else if (state === 'broken') {
        statusHost.hidden = false
        statusHost.append(note(warning ?? 'Turnstile 密钥不完整，登录将被拒绝。', 'danger', { alert: true }))
      } else {
        statusHost.hidden = true
      }
    }
    drawStatus(settings.turnstile_state, settings.turnstile_warning)

    const errorHost = el('div', { attrs: { hidden: true } })
    const clearSecret = el('button', {
      class: 'btn btn-sm btn-danger',
      text: '清除私钥',
      attrs: { type: 'button', disabled: !turnstile.has_secret },
    }) as HTMLButtonElement

    const saveButton = el('button', {
      class: 'btn btn-primary',
      text: '保存设置',
      attrs: { type: 'button' },
    }) as HTMLButtonElement

    saveButton.addEventListener('click', async () => {
      errorHost.replaceChildren()
      errorHost.hidden = true
      if (enabledInput?.checked && (!siteKey.value.trim() || (!turnstile.has_secret && !secret.value.trim()))) {
        errorHost.hidden = false
        errorHost.append(note('请先填写 Site Key 和 Secret Key，再启用人机验证。', 'danger', { alert: true }))
        return
      }
      clearSecret.disabled = true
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
        secret.placeholder = saved.turnstile.has_secret ? '已配置（留空不变）' : 'Secret Key'
        Object.assign(turnstile, saved.turnstile)
        drawStatus(saved.turnstile_state, saved.turnstile_warning)
        toast(
          saved.turnstile_state === 'broken' ? '已保存，但密钥不完整' : '设置已保存',
          saved.turnstile_state === 'broken' ? 'warning' : 'success',
        )
        await reload()
      } catch (err) {
        errorHost.hidden = false
        errorHost.replaceChildren(note(apiErrorMessage(err), 'danger', { alert: true }))
      } finally {
        saveButton.disabled = false
        clearSecret.disabled = !turnstile.has_secret
        saveButton.textContent = '保存设置'
      }
    })

    clearSecret.addEventListener('click', async () => {
      if (!await confirmDialog({
        title: '确认清除私钥？',
        description: '清除后会同时关闭登录人机验证。重新启用需要再次填写私钥。',
        danger: true, confirmLabel: '关闭并清除',
      })) return
      clearSecret.disabled = saveButton.disabled = true
      errorHost.replaceChildren()
      errorHost.hidden = true
      try {
        const saved = await api.put<SettingsResponse>('/api/settings', { turnstile: { enabled: false, clear_secret: true } })
        Object.assign(turnstile, saved.turnstile)
        if (enabledInput) enabledInput.checked = false
        secret.value = ''
        secret.placeholder = 'Secret Key'
        clearSecret.disabled = true
        drawStatus(saved.turnstile_state, saved.turnstile_warning)
        toast('已关闭人机验证并清除私钥', 'success')
        await reload()
      } catch (err) {
        errorHost.hidden = false
        errorHost.replaceChildren(note(apiErrorMessage(err), 'danger', { alert: true }))
      } finally {
        clearSecret.disabled = !turnstile.has_secret
        saveButton.disabled = false
      }
    })

    // 启用开关与清除私钥同行，且开关 label 仅包裹自身文字，点击中间空白不会误触
    const turnstileBar = el(
      'div',
      { class: 'settings-turnstile-bar' },
      enabled,
      el('span', { class: 'spacer' }),
      clearSecret,
    )

    body.replaceChildren(
      el('div', { class: 'settings-section' }, field({ label: '站点名称' }, siteName)),
      el('div', { class: 'settings-divider' }),
      el(
        'div',
        { class: 'settings-section' },
        el('h2', { class: 'settings-title', text: 'Cloudflare Turnstile' }),
        el(
          'div',
          { class: 'form-grid form-grid-2' },
          field({ label: 'Site Key' }, siteKey),
          field({ label: 'Secret Key' }, secret),
        ),
        turnstileBar,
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
