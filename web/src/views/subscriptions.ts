/** 订阅链接：通用高熵直链（按客户端 UA 自动适配）、节点绑定与策略组。 */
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

export interface SubscriptionsViewState {
  expandedPanels: Set<number>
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

    const nameInput = textInput(profile?.name ?? '', '订阅名称')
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
      content: el(
        'div',
        { class: 'stack' },
        field({ label: '名称' }, nameInput),
        field({ label: '模板模式' }, modeSegment),
        switchField('启用', enabled, (value) => {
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
            try {
              const payload = { name, enabled, template_mode: templateMode }
              if (profile) await api.put(`/api/profiles/${profile.id}`, payload)
              else await api.post('/api/profiles', payload)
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
          attrs: { type: 'button', title: '复制通用订阅链接', 'aria-label': `复制 ${profile.name} 链接` },
          on: {
            click: async () => {
              const ok = await copyText(subscriptionUrl(profile.token))
              toast(ok ? '已复制订阅链接' : '复制失败', ok ? 'success' : 'danger')
            },
          },
        },
        icon(ICONS.copy, 16),
      ),
      el(
        'button',
        {
          class: 'icon-act',
          attrs: { type: 'button', title: '预览配置', 'aria-label': `预览 ${profile.name}` },
          on: { click: () => openPreview(profile) },
        },
        icon(ICONS.eye, 16),
      ),
      el(
        'button',
        {
          class: 'icon-act',
          attrs: { type: 'button', title: '编辑', 'aria-label': `编辑 ${profile.name}` },
          on: { click: () => openEditor(profile) },
        },
        icon(ICONS.edit, 16),
      ),
      el(
        'button',
        {
          class: 'icon-act',
          attrs: { type: 'button', title: '重置密钥', 'aria-label': `重置 ${profile.name} 密钥` },
          on: {
            click: async () => {
              const confirmed = await confirmDialog({
                title: `重置「${profile.name}」的订阅密钥？`,
                description: '旧链接将立即失效，已导入设备需重新更新。',
                confirmLabel: '重置',
                danger: true,
              })
              if (!confirmed) return
              try {
                const res = await api.post<{ token: string }>(`/api/profiles/${profile.id}/reset-token`)
                await copyText(subscriptionUrl(res.token))
                toast('新链接已复制', 'success')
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
          attrs: { type: 'button', title: '删除', 'aria-label': `删除 ${profile.name}` },
          on: {
            click: async () => {
              const confirmed = await confirmDialog({
                title: `删除订阅「${profile.name}」？`,
                description: '关联的节点绑定与策略组会一并删除。',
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
            text: `r${profile.revision} · 通用订阅 · ${profile.template_mode === 'nodes' ? '仅节点' : '完整配置'}`,
          }),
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
          el('span', { text: '点击右上角创建，链接按客户端 UA 自动适配格式。' }),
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
    card('订阅链接', list, '通用直链，按客户端 UA 自动适配格式', {
      action: addButton,
    }),
  )
}
