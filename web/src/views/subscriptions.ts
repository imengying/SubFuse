/** 订阅链接：高熵密钥直链（域名/<密钥>）、多格式快捷复制、重置密钥、节点绑定与策略组。 */
import { el, icon, ICONS } from '../ui/dom'
import {
  badge,
  button,
  confirmDialog,
  field,
  note,
  openDialog,
  segmented,
  switchField,
  textInput,
} from '../ui/components'
import { card } from '../ui/parts'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import { copyText } from '../ui/clipboard'
import { createGroupManager } from './groups'
import { openShareDialog } from './subscriptions-share'
import { subscriptionUrl } from './subscriptions-url'
import { createProfileNodesPanel } from './profile-nodes'
import type { AppState, NodeItem, ProfileBundle } from '../types'

const TARGETS = [
  { value: 'mihomo', label: 'mihomo / Clash' },
  { value: 'singbox', label: 'sing-box' },
  { value: 'uri', label: '分享链接' },
  { value: 'surge', label: 'Surge' },
  { value: 'loon', label: 'Loon' },
] as const

/**
 * 订阅页的展开状态。放在 App 层而不是视图内部：
 * `reload()` 会更新页面，状态留在 App 层才不会收起。
 */
export interface SubscriptionsViewState {
  /** 已展开「节点绑定」面板的 profile id */
  expandedPanels: Set<number>
  /** 已展开的策略组卡片（用 group id 标识） */
  expandedGroups: Set<number>
}

export function renderSubscriptions(
  api: ApiClient,
  state: AppState,
  nodes: NodeItem[],
  reload: () => Promise<void>,
  openPreview: (profile: ProfileBundle) => void,
  view: SubscriptionsViewState = { expandedPanels: new Set(), expandedGroups: new Set() },
  syncSilent: () => Promise<void> = reload,
): HTMLElement {
  const openEditor = (profile: ProfileBundle | null) => {
    let enabled = profile ? profile.enabled : true
    let templateMode: 'full' | 'nodes' = profile?.template_mode ?? 'full'

    const nameInput = textInput(profile?.name ?? '', '例如：我的订阅')
    const targetSelect = el(
      'select',
      { class: 'select' },
      ...TARGETS.map((t) => el('option', { text: t.label, attrs: { value: t.value } })),
    ) as HTMLSelectElement
    targetSelect.value = profile?.default_target ?? 'mihomo'

    const nameTemplateInput = textInput(profile?.name_template ?? '', '{name} · {sourceName}')

    const modeSegment = segmented(
      [
        { value: 'full', label: '完整配置' },
        { value: 'nodes', label: '仅节点' },
      ],
      templateMode,
      (value) => {
        templateMode = value as 'full' | 'nodes'
      },
      '模板模式',
    )

    const errorHost = el('div')

    openDialog({
      title: profile ? '编辑订阅' : '创建订阅',
      description: profile ? undefined : '每个订阅分配独立高熵随机密钥，链接形如「域名/<密钥>」，随时可重置密钥。',
      content: el(
        'div',
        { class: 'stack' },
        field({ label: '订阅名称' }, nameInput),
        field({ label: '默认目标客户端', hint: '未识别出 UA 且未指定 target 时使用' }, targetSelect),
        field({ label: '模板模式' }, modeSegment),
        field({ label: '命名模板', hint: '可选；留空用节点原名。支持 {name} {sourceName} {protocol} {flag} {region} {index}' }, nameTemplateInput),
        switchField('启用该订阅', enabled, (value) => {
          enabled = value
        }),
        errorHost,
      ),
      actions: [
        { label: '取消', onClick: () => undefined },
        {
          label: profile ? '保存' : '创建',
          variant: 'primary',
          onClick: async () => {
            errorHost.replaceChildren()
            const name = nameInput.value.trim()
            if (!name) {
              errorHost.append(note('订阅名称不能为空', 'danger', { alert: true }))
              throw new Error('validation')
            }
            const body: Record<string, unknown> = {
              name,
              enabled,
              template_mode: templateMode,
              default_target: targetSelect.value,
              name_template: nameTemplateInput.value.trim() || null,
            }
            try {
              if (profile) await api.put(`/api/profiles/${profile.id}`, body)
              else await api.post('/api/profiles', body)
              toast(profile ? '订阅已保存' : '订阅已创建', 'success')
              await reload()
            } catch (err) {
              const message = apiErrorMessage(err)
              errorHost.append(note(message, 'danger', { alert: true }))
              throw new Error(message)
            }
          },
        },
      ],
    })
  }

  const rows = state.profiles.map((profile) => {
    const links = el('div', { class: 'row-wrap' })
    for (const target of TARGETS) {
      const btn = el('button', {
        class: 'btn btn-sm',
        text: `复制 ${target.label.split(' ')[0]}`,
        attrs: { type: 'button' },
        on: {
          click: async () => {
            const url = subscriptionUrl(profile.token, target.value)
            const ok = await copyText(url)
            toast(ok ? `已复制 ${target.label} 链接` : '复制失败，请手动复制', ok ? 'success' : 'danger')
          },
        },
      })
      links.append(btn)
    }

    const statusBadges = el(
      'div',
      { class: 'row-wrap' },
      el('strong', { text: profile.name }),
      profile.enabled ? badge('启用', 'ok') : badge('停用', 'danger'),
    )

    const controls = el(
      'div',
      { class: 'list-item-actions sub-icon-actions' },
      el(
        'button',
        {
          class: 'icon-act',
          attrs: { type: 'button', title: '二维码与分享', 'aria-label': `分享 ${profile.name}` },
          on: { click: () => openShareDialog(profile) },
        },
        icon(ICONS.qr, 16),
      ),
      el(
        'button',
        {
          class: 'icon-act',
          attrs: { type: 'button', title: '复制默认订阅链接', 'aria-label': `复制 ${profile.name} 链接` },
          on: {
            click: async () => {
              const ok = await copyText(subscriptionUrl(profile.token))
              toast(ok ? '已复制订阅链接' : '复制失败，请手动复制', ok ? 'success' : 'danger')
            },
          },
        },
        icon(ICONS.copy, 16),
      ),
      el(
        'button',
        {
          class: 'icon-act',
          attrs: { type: 'button', title: '预览生成配置', 'aria-label': `预览 ${profile.name}` },
          on: { click: () => openPreview(profile) },
        },
        icon(ICONS.eye, 16),
      ),
      el(
        'button',
        {
          class: 'icon-act',
          attrs: { type: 'button', title: '编辑订阅', 'aria-label': `编辑 ${profile.name}` },
          on: { click: () => openEditor(profile) },
        },
        icon(ICONS.edit, 16),
      ),
      el(
        'button',
        {
          class: 'icon-act',
          attrs: { type: 'button', title: '重置密钥链接', 'aria-label': `重置 ${profile.name} 密钥` },
          on: {
            click: async () => {
              const confirmed = await confirmDialog({
                title: `重置「${profile.name}」的订阅密钥？`,
                description: '旧订阅链接会立即失效，已经导入客户端的设备需要重新导入新链接。',
                confirmLabel: '重置',
                danger: true,
              })
              if (!confirmed) return
              try {
                const res = await api.post<{ token: string }>(`/api/profiles/${profile.id}/reset-token`)
                await copyText(subscriptionUrl(res.token))
                toast('新订阅链接已生成并复制到剪贴板', 'success')
                await reload()
              } catch (err) {
                toast(apiErrorMessage(err), 'danger')
              }
            },
          },
        },
        icon(ICONS.refresh, 16),
      ),
      el(
        'button',
        {
          class: 'icon-act icon-act-danger',
          attrs: { type: 'button', title: '删除订阅', 'aria-label': `删除 ${profile.name}` },
          on: {
            click: async () => {
              const confirmed = await confirmDialog({
                title: `删除订阅「${profile.name}」？`,
                description: '该订阅的节点选择与策略组配置会一并被删除，且不可恢复。',
                confirmLabel: '删除',
                danger: true,
              })
              if (!confirmed) return
              try {
                await api.del(`/api/profiles/${profile.id}`)
                toast('订阅已删除', 'success')
                await reload()
              } catch (err) {
                toast(apiErrorMessage(err), 'danger')
              }
            },
          },
        },
        icon(ICONS.trash, 16),
      ),
    )

    const linkDisplay = el('div', {
      class: 'sub-url mono break-all',
      text: subscriptionUrl(profile.token),
    })

    return el(
      'div',
      { class: 'sub-card-block' },
      el(
        'div',
        { class: 'list-item list-item-sub' },
        el(
          'div',
          { class: 'list-item-main sub-item-main' },
          statusBadges,
          linkDisplay,
          el('span', {
            class: 'muted-45 text-2xs break-words',
            dataset: { profileMeta: String(profile.id) },
            text: `r${profile.revision} · 默认 ${profile.default_target} · ${profile.template_mode === 'nodes' ? '仅节点' : '完整配置'}`,
          }),
          el('div', { class: 'sub-quick-bar' }, links),
        ),
        controls,
      ),
      createProfileNodesPanel({ api, profile, nodes, reload: syncSilent, view }),
      createGroupManager({ api, profile, nodes, reload: syncSilent, view }),
    )
  })

  const list =
    rows.length === 0
      ? el(
          'div',
          { class: 'empty' },
          el('strong', { text: '还没有订阅链接' }),
          el('span', { text: '创建一个订阅后，即可获得独立的「域名/<密钥>」订阅链接。' }),
        )
      : el('div', { class: 'stack' }, ...rows)

  const addButton = button({
    label: '创建订阅',
    variant: 'primary',
    iconPath: ICONS.plus,
    onClick: () => openEditor(null),
  })

  return el(
    'div',
    { class: 'stack' },
    card('订阅链接', list, '每个订阅使用独立高熵密钥链接；修改名称、节点或策略组不会改变链接地址。', {
      action: addButton,
    }),
  )
}
