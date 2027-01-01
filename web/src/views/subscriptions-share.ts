/**
 * 订阅分享弹窗：无滚动条居中二维码卡片 + 通用直链 + 一键操作。
 */
import { el, ICONS } from '../ui/dom'
import { button, openDialog } from '../ui/components'
import { copyText } from '../ui/clipboard'
import { toast } from '../ui/toast'
import { qrDataUrl, qrSvgElement } from '../ui/qr-dom'
import { subscriptionUrl } from './subscriptions-url'
import type { ProfileBundle } from '../types'

export function openShareDialog(profile: ProfileBundle): void {
  const link = subscriptionUrl(profile.token)
  const qrHost = el('div', { class: 'qr-host' })
  try {
    qrHost.append(qrSvgElement(link))
  } catch {
    qrHost.append(el('div', { class: 'muted text-2xs', text: '二维码生成失败' }))
  }

  const actionRow = el(
    'div',
    { class: 'qr-actions' },
    button({
      label: '保存图片',
      iconPath: ICONS.download,
      onClick: () => {
        const url = qrDataUrl(link)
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
      label: '打开',
      iconPath: ICONS.external,
      onClick: () => {
        window.open(link, '_blank', 'noopener,noreferrer')
      },
    }),
    button({
      label: '复制链接',
      variant: 'primary',
      iconPath: ICONS.copy,
      onClick: async () => {
        const ok = await copyText(link)
        toast(ok ? '已复制订阅链接' : '复制失败', ok ? 'success' : 'danger')
      },
    }),
  )

  const content = el(
    'div',
    { class: 'qr-modal-body' },
    el('div', { class: 'qr-stage' }, el('div', { class: 'qr-frame' }, qrHost)),
    el('div', { class: 'qr-link-box mono break-all', text: link }),
    el('p', { class: 'qr-hint', text: '通用订阅链接，按客户端自动适配 · 请勿外传' }),
    actionRow,
  )

  openDialog({
    title: profile.name,
    content,
    dialogClass: 'dialog-qr',
  })
}
