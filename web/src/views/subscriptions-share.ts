/**
 * 订阅分享弹窗：SubBoost 风格居中二维码台面 + 订阅链接框 + 琥珀安全提示 + 底部操作栏。
 */
import { el, ICONS } from '../ui/dom'
import { button, note, openDialog } from '../ui/components'
import { copyText } from '../ui/clipboard'
import { toast } from '../ui/toast'
import { qrDataUrl, qrSvgElement } from '../ui/qr-dom'
import { shortSubscriptionUrl, subscriptionUrl } from './subscriptions-url'
import type { ProfileBundle } from '../types'

const TARGETS = [
  { value: '', label: '默认（按客户端 UA 自动适配）' },
  { value: 'mihomo', label: 'mihomo / Clash' },
  { value: 'singbox', label: 'sing-box' },
  { value: 'uri', label: '分享链接' },
  { value: 'surge', label: 'Surge' },
  { value: 'loon', label: 'Loon' },
] as const

export function openShareDialog(profile: ProfileBundle): void {
  let target = ''

  const qrHost = el('div', { class: 'qr-host' })
  const linkPanel = el('div', { class: 'link-panel' })
  const targetSelect = el(
    'select',
    { class: 'select', attrs: { 'aria-label': '目标格式' } },
    ...TARGETS.map((t) => el('option', { text: t.label, attrs: { value: t.value } })),
  ) as HTMLSelectElement
  targetSelect.addEventListener('change', () => {
    target = targetSelect.value
    renderLink()
  })

  const currentLink = (): string =>
    profile.short_code && !target
      ? shortSubscriptionUrl(profile.short_code)
      : subscriptionUrl(profile.token, target || undefined)

  function renderLink(): void {
    const link = currentLink()
    linkPanel.textContent = link
    qrHost.replaceChildren()
    try {
      qrHost.append(qrSvgElement(link))
    } catch {
      qrHost.append(el('div', { class: 'muted text-2xs', text: '二维码生成失败，请手动复制链接' }))
    }
  }

  const actionRow = el(
    'div',
    { class: 'qr-actions' },
    button({
      label: '保存二维码',
      iconPath: ICONS.download,
      onClick: () => {
        const url = qrDataUrl(currentLink())
        if (!url) {
          toast('二维码生成失败', 'danger')
          return
        }
        const a = el('a', {
          attrs: { href: url, download: `subfuse-${profile.name || 'qr'}.png` },
        }) as HTMLAnchorElement
        document.body.append(a)
        a.click()
        a.remove()
      },
    }),
    button({
      label: '打开链接',
      iconPath: ICONS.external,
      onClick: () => { window.open(currentLink(), '_blank', 'noopener,noreferrer') },
    }),
    button({
      label: '复制链接',
      variant: 'primary',
      iconPath: ICONS.copy,
      onClick: async () => {
        const ok = await copyText(currentLink())
        toast(ok ? '已复制订阅链接' : '复制失败，请手动复制', ok ? 'success' : 'danger')
      },
    }),
  )

  const content = el(
    'div',
    { class: 'stack' },
    el('div', { class: 'qr-stage' }, el('div', { class: 'qr-frame' }, qrHost)),
    el(
      'div',
      { class: 'field' },
      el('span', { class: 'label-text', text: '订阅链接' }),
      el('div', { class: 'qr-target' }, targetSelect),
      linkPanel,
      profile.short_code
        ? el('span', { class: 'muted-45 text-2xs break-all', text: `原始链接：${subscriptionUrl(profile.token)}` })
        : null,
    ),
    note('链接等同于访问凭据，拿到即可拉取订阅，请只分享给本人设备。', 'warning'),
    actionRow,
  )

  openDialog({
    title: `分享订阅 · ${profile.name}`,
    description: '用手机客户端扫描二维码，或复制链接手动导入。',
    content,
  })

  renderLink()
}
