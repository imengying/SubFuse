/** 订阅链接：列表、编辑、加密设置、重置 token、复制链接、生成配置预览。 */
import { el, icon, ICONS } from '../ui/dom'
import {
  asyncButton,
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
import { shortSubscriptionUrl, subscriptionUrl } from './subscriptions-url'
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
 * `reload()` 会整页重渲染，状态若留在视图里，点一次「停用」面板就会收起。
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
    let encryptMode: ProfileBundle['encrypt_mode'] = profile?.encrypt_mode ?? 'none'
    let enabled = profile ? profile.enabled : true
    let encryptOnly = profile?.encrypt_only ?? false
    let templateMode: 'full' | 'nodes' = profile?.template_mode ?? 'full'
    let userinfoStrategy: ProfileBundle['userinfo_strategy'] = profile?.userinfo_strategy ?? 'passthrough'

    const nameInput = textInput(profile?.name ?? '', '例如：我的订阅')
    const targetSelect = el(
      'select',
      { class: 'select' },
      ...TARGETS.map((t) => el('option', { text: t.label, attrs: { value: t.value } })),
    ) as HTMLSelectElement
    targetSelect.value = profile?.default_target ?? 'mihomo'

    const nameTemplateInput = textInput(profile?.name_template ?? '', '{name} · {sourceName}')

    const encryptSegment = segmented(
      [
        { value: 'none', label: '不加密' },
        { value: 'age_x25519', label: 'age 公钥' },
        { value: 'age_passphrase', label: 'age 口令' },
      ],
      encryptMode,
      (value) => {
        encryptMode = value as ProfileBundle['encrypt_mode']
        syncEncryptFields()
      },
      '加密方式',
    )

    const recipientInput = textInput(profile?.age_recipient ?? '', 'age1...')
    const recipientField = field(
      { label: 'age 收件公钥', hint: '一个或多个 age1… 公钥，用逗号或换行分隔' },
      recipientInput,
    )

    const passphraseInput = textInput('', profile?.has_passphrase ? '（留空表示不修改）' : '口令')
    passphraseInput.type = 'password'
    const passphraseField = field({ label: 'age 口令', hint: '加密输出时用此口令加密，可留空跳过修改' }, passphraseInput)

    const accessKeyInput = textInput('', profile?.has_access_key ? '（留空表示不修改）' : '可选访问口令')
    const clearAccessKey = el('input', { attrs: { type: 'checkbox', 'aria-label': '清除访问口令' } }) as HTMLInputElement
    const clearAccessKeyLabel = el(
      'label',
      { class: 'row text-xs muted' },
      clearAccessKey,
      el('span', { text: '清除已设置的访问口令' }),
    )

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

    const userinfoSelect = el(
      'select',
      { class: 'select' },
      ...[
        { value: 'passthrough', label: '透传首个源的流量信息' },
        { value: 'aggregate', label: '聚合所有源的流量信息' },
        { value: 'none', label: '不输出' },
      ].map((o) => el('option', { text: o.label, attrs: { value: o.value } })),
    ) as HTMLSelectElement
    userinfoSelect.value = userinfoStrategy
    userinfoSelect.addEventListener('change', () => {
      userinfoStrategy = userinfoSelect.value as ProfileBundle['userinfo_strategy']
    })

    const syncEncryptFields = () => {
      recipientField.style.display = encryptMode === 'age_x25519' ? '' : 'none'
      passphraseField.style.display = encryptMode === 'age_passphrase' ? '' : 'none'
    }
    syncEncryptFields()

    const errorHost = el('div')

    openDialog({
      title: profile ? '编辑订阅' : '新建订阅',
      description: profile ? undefined : '每个订阅有独立的 Token 与访问链接，可分别配置目标客户端与加密方式。',
      content: el(
        'div',
        { class: 'stack' },
        field({ label: '订阅名称' }, nameInput),
        field({ label: '默认目标客户端', hint: '未识别出 UA 且未指定 target 时使用' }, targetSelect),
        field({ label: '模板模式' }, modeSegment),
        field({ label: '命名模板', hint: '可选；留空用节点原名。支持 {name} {sourceName} {protocol} {flag} {region} {index}' }, nameTemplateInput),
        field({ label: '流量信息策略' }, userinfoSelect),
        field({ label: '加密方式' }, encryptSegment),
        recipientField,
        passphraseField,
        field({ label: '访问口令', hint: '设置后订阅链接需附带 ?key=… 才能拉取' }, accessKeyInput),
        profile?.has_access_key ? clearAccessKeyLabel : null,
        switchField('启用该订阅', enabled, (value) => {
          enabled = value
        }),
        switchField('只允许加密输出', encryptOnly, (value) => {
          encryptOnly = value
        }, { description: '开启后明文 /sub 请求返回 403，必须带 ?format=age 或 ?format=age-armor' }),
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
            if (encryptMode === 'age_x25519' && !recipientInput.value.trim()) {
              errorHost.append(note('选择 age 公钥加密时必须填写收件公钥', 'danger', { alert: true }))
              throw new Error('validation')
            }
            const body: Record<string, unknown> = {
              name,
              enabled,
              template_mode: templateMode,
              default_target: targetSelect.value,
              name_template: nameTemplateInput.value.trim() || null,
              userinfo_strategy: userinfoStrategy,
              encrypt_mode: encryptMode,
              encrypt_only: encryptOnly,
              age_recipient: encryptMode === 'age_x25519' ? recipientInput.value.trim() || null : null,
            }
            if (passphraseInput.value) body.passphrase = passphraseInput.value
            if (clearAccessKey.checked) body.access_key = ''
            else if (accessKeyInput.value) body.access_key = accessKeyInput.value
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

    const shortControls = el('div', { class: 'row-wrap' })
    if (profile.short_code && profile.short_link) {
      shortControls.append(
        el('button', {
          class: 'btn btn-sm',
          text: '复制短链',
          attrs: { type: 'button' },
          on: {
            click: async () => {
              const ok = await copyText(shortSubscriptionUrl(profile.short_code ?? ''))
              toast(ok ? '已复制短链' : '复制失败，请手动复制', ok ? 'success' : 'danger')
            },
          },
        }),
        asyncButton({
          label: '轮换短链',
          size: 'sm',
          pendingLabel: '轮换中…',
          onClick: async () => {
            try {
              const res = await api.post<{ code: string; short_link: string }>(`/api/profiles/${profile.id}/short-link/rotate`)
              await copyText(res.short_link)
              toast('短链已轮换，旧短链立即失效', 'success')
              await reload()
            } catch (err) {
              toast(apiErrorMessage(err), 'danger')
            }
          },
        }),
        asyncButton({
          label: '吊销短链',
          size: 'sm',
          pendingLabel: '吊销中…',
          onClick: async () => {
            const confirmed = await confirmDialog({
              title: `吊销「${profile.name}」的短链？`,
              description: '短链会立即失效；/sub/<token> 链接不受影响。',
              confirmLabel: '吊销',
              danger: true,
            })
            if (!confirmed) return
            try {
              await api.del(`/api/profiles/${profile.id}/short-link`)
              toast('短链已吊销', 'success')
              await reload()
            } catch (err) {
              toast(apiErrorMessage(err), 'danger')
            }
          },
        }),
      )
    } else {
      shortControls.append(
        asyncButton({
          label: '生成短链',
          size: 'sm',
          pendingLabel: '生成中…',
          onClick: async () => {
            try {
              const res = await api.post<{ code: string; short_link: string }>(`/api/profiles/${profile.id}/short-link`)
              await copyText(res.short_link)
              toast('短链已生成并复制到剪贴板', 'success')
              await reload()
            } catch (err) {
              toast(apiErrorMessage(err), 'danger')
            }
          },
        }),
      )
    }

    const statusBadges = el('div', { class: 'row-wrap' })
    statusBadges.append(
      el('strong', { text: profile.name }),
      profile.enabled ? badge('启用', 'ok') : badge('停用', 'danger'),
      profile.encrypt_mode === 'none'
        ? badge('明文', 'default')
        : badge(profile.encrypt_mode === 'age_x25519' ? 'age 公钥' : 'age 口令', 'primary'),
    )
    if (profile.encrypt_only) statusBadges.append(badge('仅加密', 'warn'))
    if (profile.has_access_key) statusBadges.append(badge('口令', 'default'))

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
          attrs: { type: 'button', title: '重置 Token', 'aria-label': `重置 ${profile.name} Token` },
          on: {
            click: async () => {
              const confirmed = await confirmDialog({
                title: `重置「${profile.name}」的 Token？`,
                description: '旧 Token 的订阅链接会立即失效，已经导入客户端的用户需要重新导入。',
                confirmLabel: '重置',
                danger: true,
              })
              if (!confirmed) return
              try {
                const res = await api.post<{ token: string }>(`/api/profiles/${profile.id}/reset-token`)
                await copyText(subscriptionUrl(res.token))
                toast('新 Token 已生成并复制到剪贴板', 'success')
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
    const shortDisplay = profile.short_code
      ? el('div', { class: 'sub-url sub-url-short mono break-all', text: `短链：${shortSubscriptionUrl(profile.short_code)}` })
      : null

    const cardBody = el(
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
          shortDisplay,
          el('span', {
            class: 'muted-45 text-2xs break-words',
            dataset: { profileMeta: String(profile.id) },
            text: `r${profile.revision} · 默认 ${profile.default_target} · ${profile.template_mode === 'nodes' ? '仅节点' : '完整配置'}`,
          }),
          el('div', { class: 'sub-quick-bar' }, links, shortControls),
        ),
        controls,
      ),
      createProfileNodesPanel({ api, profile, nodes, reload: syncSilent, view }),
      createGroupManager({ api, profile, nodes, reload: syncSilent, view }),
    )
    return cardBody
  })

  const list =
    rows.length === 0
      ? el(
          'div',
          { class: 'empty' },
          el('strong', { text: '还没有订阅链接' }),
          el('span', { text: '创建一个订阅后，客户端即可通过 /sub/<token> 拉取配置。' }),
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
    card('订阅链接', list, '随时修改名称、节点绑定或策略组，链接本身不会变化。', {
      action: addButton,
    }),
  )
}
