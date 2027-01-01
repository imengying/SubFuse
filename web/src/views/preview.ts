/** 生成配置（预览）：选择订阅与目标客户端，实时调用后端预览接口查看输出。 */
import { el, ICONS } from '../ui/dom'
import { asyncButton, badge, segmented } from '../ui/components'
import { card } from '../ui/parts'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import { copyText } from '../ui/clipboard'
import type { AppState, PreviewResult } from '../types'

const TARGETS = [
  { value: 'mihomo', label: 'mihomo / Clash' },
  { value: 'singbox', label: 'sing-box' },
  { value: 'uri', label: '分享链接' },
  { value: 'surge', label: 'Surge' },
  { value: 'loon', label: 'Loon' },
] as const

export interface PreviewState {
  profileId: number | null
  target: string
  mode: 'full' | 'nodes'
  result: PreviewResult | null
  error: string | null
  loading: boolean
}

export function renderPreview(
  api: ApiClient,
  state: AppState,
  view: PreviewState,
  rerender: () => void,
  navigate?: (page: string) => void,
): HTMLElement {
  const hasProfiles = state.profiles.length > 0
  if (hasProfiles && !state.profiles.some((p) => p.id === view.profileId)) {
    view.profileId = state.profiles[0].id
  }
  if (!hasProfiles) {
    view.profileId = null
  }

  const runPreview = async () => {
    const profile = state.profiles.find((p) => p.id === view.profileId)
    if (!profile) {
      rerender()
      return
    }
    view.loading = true
    view.error = null
    rerender()
    try {
      const result = await api.post<PreviewResult>(`/api/profiles/${profile.id}/preview`, {
        target: view.target,
        mode: view.mode,
      })
      view.result = result
    } catch (err) {
      view.result = null
      view.error = apiErrorMessage(err)
    } finally {
      view.loading = false
      rerender()
    }
  }

  // 首次进入（有订阅且还没有结果）自动生成一次，别让用户对着空面板猜
  if (hasProfiles && !view.loading && !view.result && !view.error && view.profileId !== null) {
    queueMicrotask(() => void runPreview())
  }

  const profileSelect = el(
    'select',
    {
      class: 'select preview-select',
      attrs: { 'aria-label': '选择订阅', disabled: !hasProfiles },
    },
    ...(hasProfiles
      ? state.profiles.map((p) => el('option', { text: p.name, attrs: { value: String(p.id) } }))
      : [el('option', { text: '暂无订阅（请先创建）', attrs: { value: '' } })]),
  ) as HTMLSelectElement
  profileSelect.value = view.profileId !== null ? String(view.profileId) : ''
  profileSelect.addEventListener('change', () => {
    view.profileId = profileSelect.value ? Number(profileSelect.value) : null
    void runPreview()
  })

  const targetSegment = segmented(
    TARGETS.map((t) => ({ value: t.value, label: t.label })),
    view.target,
    (value) => {
      view.target = value
      if (hasProfiles) void runPreview()
      else rerender()
    },
    '目标客户端',
  )

  const modeSegment = segmented(
    [
      { value: 'full', label: '完整配置' },
      { value: 'nodes', label: '仅节点' },
    ],
    view.mode,
    (value) => {
      view.mode = value as 'full' | 'nodes'
      if (hasProfiles) void runPreview()
      else rerender()
    },
    '模板模式',
  )

  const regenerateButton = asyncButton({
    label: '重新生成',
    variant: 'primary',
    iconPath: ICONS.refresh,
    disabled: !hasProfiles,
    onClick: runPreview,
  })

  const toolbar = el(
    'div',
    { class: 'toolbar' },
    profileSelect,
    targetSegment,
    modeSegment,
    el('span', { class: 'spacer' }),
    regenerateButton,
  )

  const bodyHost = el('div', { class: 'stack' })

  if (!hasProfiles) {
    const empty = el(
      'div',
      { class: 'empty' },
      el('strong', { text: '还没有订阅链接' }),
      el('span', { text: '先到「订阅链接」创建一个订阅，再回来预览生成结果。' }),
    )
    if (navigate) {
      empty.append(
        el('button', {
          class: 'btn btn-primary btn-sm',
          text: '前往新建订阅',
          attrs: { type: 'button' },
          on: { click: () => navigate('subscriptions') },
        }),
      )
    }
    bodyHost.append(empty)
  } else if (view.loading) {
    bodyHost.append(el('div', { class: 'skeleton skeleton-block' }))
  } else if (view.error) {
    bodyHost.append(el('div', { class: 'note note-danger', text: view.error, attrs: { role: 'alert' } }))
  } else if (view.result) {
    const stats = el(
      'div',
      { class: 'row-wrap' },
      badge(`节点 ${view.result.stats.nodes}`, 'primary'),
      badge(`策略组 ${view.result.stats.groups}`, 'ok'),
      badge(view.result.content_type, 'default'),
    )
    const actions = el(
      'div',
      { class: 'row-wrap' },
      el('button', {
        class: 'btn btn-sm',
        text: '复制内容',
        attrs: { type: 'button' },
        on: {
          click: async () => {
            const ok = await copyText(view.result?.content ?? '')
            toast(ok ? '已复制生成结果' : '复制失败', ok ? 'success' : 'danger')
          },
        },
      }),
      el('button', {
        class: 'btn btn-sm',
        text: '下载到文件',
        attrs: { type: 'button' },
        on: {
          click: () => {
            const profile = state.profiles.find((p) => p.id === view.profileId)
            const blob = new Blob([view.result?.content ?? ''], { type: view.result?.content_type ?? 'text/plain' })
            const link = document.createElement('a')
            link.href = URL.createObjectURL(blob)
            const ext =
              view.target === 'singbox'
                ? 'json'
                : view.target === 'surge' || view.target === 'loon'
                  ? 'conf'
                  : view.target === 'uri'
                    ? 'txt'
                    : 'yaml'
            link.download = `${profile?.name ?? 'config'}.${ext}`
            link.click()
            URL.revokeObjectURL(link.href)
          },
        },
      }),
    )

    const filteredNote =
      view.result.filtered.length > 0
        ? el(
            'div',
            { class: 'note note-warning' },
            `有 ${view.result.filtered.length} 个节点因客户端能力限制被过滤：${view.result.filtered
              .slice(0, 5)
              .map((f) => `${f.name}（${f.reason}）`)
              .join('、')}${view.result.filtered.length > 5 ? ' …' : ''}`,
          )
        : null

    const warningsNote =
      view.result.warnings.length > 0
        ? el('div', { class: 'note note-warning', text: `告警：${view.result.warnings.slice(0, 3).join('；')}` })
        : null

    bodyHost.append(el('div', { class: 'row-wrap' }, stats, el('span', { class: 'spacer' }), actions))
    for (const node of [filteredNote, warningsNote]) {
      if (node) bodyHost.append(node)
    }
    bodyHost.append(el('pre', { class: 'code-panel', text: view.result.content }))
  } else {
    bodyHost.append(el('div', { class: 'muted text-sm', text: '点击「重新生成」查看当前订阅的输出。' }))
  }

  return el(
    'div',
    { class: 'stack animate-page-in' },
    card('生成配置', el('div', { class: 'stack' }, toolbar, bodyHost), '与 /sub/<token> 使用同一套解析与渲染逻辑，可即时切换客户端格式。'),
  )
}
