/**
 * 订阅分享弹窗：二维码 + 复制链接 + 打开链接 + 保存二维码 PNG + 安全提示。
 *
 * 二维码优先用短链（有短链时），因为短链更短、码更稀疏、易扫；
 * 原始 token 链接仍然完整展示并保留「复制」，方便已在用的客户端继续用。
 */
import { el } from '../ui/dom'
import { openDialog } from '../ui/components'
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
    { class: 'select' },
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

  const copyRow = el('div', { class: 'row-wrap' })
  copyRow.append(
    el('button', {
      class: 'btn btn-sm btn-primary',
      text: '复制链接',
      attrs: { type: 'button' },
      on: {
        click: async () => {
          const ok = await copyText(currentLink())
          toast(ok ? '已复制订阅链接' : '复制失败，请手动复制', ok ? 'success' : 'danger')
        },
      },
    }),
    el('button', {
      class: 'btn btn-sm',
      text: '打开链接',
      attrs: { type: 'button' },
      on: {
        click: () => window.open(currentLink(), '_blank', 'noopener,noreferrer'),
      },
    }),
    el('button', {
      class: 'btn btn-sm',
      text: '保存二维码',
      attrs: { type: 'button' },
      on: {
        click: () => {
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
      },
    }),
  )

  const content = el(
    'div',
    { class: 'stack' },
    el('div', { class: 'qr-frame' }, qrHost),
    el('div', { class: 'muted text-2xs', text: profile.short_code ? '当前二维码指向短链（可单独轮换/吊销）' : '当前二维码指向订阅链接（含 token，请勿外传）' }),
    el('div', { class: 'qr-target' }, targetSelect),
    linkPanel,
    copyRow,
    el('div', {
      class: 'text-2xs muted',
      text: '提示：二维码与链接等价于订阅凭据，请只在可信设备上保存；泄露后立刻重置 Token 或吊销短链。',
    }),
  )

  openDialog({
    title: `分享「${profile.name}」`,
    description: '扫码导入客户端，或复制链接。',
    content,
    actions: [{ label: '关闭', onClick: () => undefined }],
  })

  renderLink()
}
