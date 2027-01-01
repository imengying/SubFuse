/** 订阅链接：专注管理通用订阅直链（按客户端 UA 自动适配格式）。 */
import { el, icon, ICONS } from '../ui/dom'
import {
  badge,
  button,
  confirmDialog,
  field,
  note,
  openDialog,
  switchField,
  textInput,
} from '../ui/components'
import { card } from '../ui/parts'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import { copyText } from '../ui/clipboard'
import { openShareDialog } from './subscriptions-share'
import { subscriptionUrl } from './subscriptions-url'
import type { AppState, ProfileBundle } from '../types'

export function renderSubscriptions(
  api: ApiClient,
  state: AppState,
  reload: () => Promise<void>,
  openPreview: (profile: ProfileBundle) => void,
  openNodeGroups?: (profile: ProfileBundle) => void,
): HTMLElement {
  const openEditor = (profile: ProfileBundle | null) => {
    let enabled = profile ? profile.enabled : true
    const nameInput = textInput(profile?.name ?? '', '订阅名称')
    const errorHost = el('div')

    openDialog({
      title: profile ? '编辑订阅' : '创建订阅',
      content: el(
        'div',
        { class: 'stack' },
        field({ label: '名称' }, nameInput),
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
              const payload = { name, enabled }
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
          attrs: { type: 'button', title: '配置预览', 'aria-label': `预览 ${profile.name}` },
          on: { click: () => openPreview(profile) },
        },
        icon(ICONS.eye, 16),
      ),
      openNodeGroups
        ? el(
            'button',
            {
              class: 'icon-act',
              attrs: { type: 'button', title: '管理节点分组', 'aria-label': `管理 ${profile.name} 节点分组` },
              on: { click: () => openNodeGroups(profile) },
            },
            icon(ICONS.folder, 16),
          )
        : null,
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
                description: '关联的节点分组与绑定会一并删除。',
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
      { class: 'list-item list-item-sub' },
      el(
        'div',
        { class: 'list-item-main sub-item-main' },
        statusBadges,
        linkDisplay,
        el('span', {
          class: 'muted-45 text-2xs break-words',
          dataset: { profileMeta: String(profile.id) },
          text: `${profile.group_count} 个分组 · ${profile.node_count} 个节点 · r${profile.revision}`,
        }),
      ),
      controls,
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
      : el('div', { class: 'list' }, ...rows)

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
