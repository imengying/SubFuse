/** 配置预览：选择订阅与目标客户端，局部原地刷新完整配置输出，不整页重绘、不闪烁。 */
import { el, ICONS } from '../ui/dom'
import { badge, button, segmented } from '../ui/components'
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
}

export function renderPreview(
  api: ApiClient,
  state: AppState,
  selection: PreviewState,
  navigate?: (page: string) => void,
): HTMLElement {
  // 只持久化选择。每次挂载重新读取，旧页的异步响应只能更新旧页。
  const view = { ...selection, result: null as PreviewResult | null, error: null as string | null, loading: false }
  const hasProfiles = state.profiles.length > 0
  if (hasProfiles && !state.profiles.some((p) => p.id === view.profileId)) {
    view.profileId = state.profiles[0].id
  }
  if (!hasProfiles) {
    view.profileId = null
  }

  selection.profileId = view.profileId
  const bodyHost = el('div', { class: 'stack preview-body' })
  // 持久复用的结果区元素：切换客户端时只更新文本与徽标，避免销毁 <pre> 引起屏闪与高度塌陷
  let mountedResultRoot: HTMLElement | null = null
  let statsHost: HTMLElement | null = null
  let noticesHost: HTMLElement | null = null
  let codeEl: HTMLPreElement | null = null
  let reqSeq = 0

  const syncBusyVisual = (busy: boolean) => {
    bodyHost.classList.toggle('is-refreshing', busy && mountedResultRoot !== null)
    for (const btn of bodyHost.querySelectorAll('button')) btn.disabled = busy || !view.result?.stats.nodes
    refreshButton.disabled = !hasProfiles || busy
    refreshButton.setAttribute('aria-busy', busy ? 'true' : 'false')
    const labelSpan = refreshButton.querySelector('span')
    if (labelSpan) labelSpan.textContent = busy ? '加载中…' : '刷新预览'
  }

  const ensureResultShell = (): void => {
    if (mountedResultRoot) return
    statsHost = el('div', { class: 'row-wrap' })
    noticesHost = el('div', { class: 'stack' })
    codeEl = el('pre', { class: 'code-panel' }) as HTMLPreElement

    const actions = el(
      'div',
      { class: 'row-wrap' },
      el('button', {
        class: 'btn btn-tonal btn-sm',
        text: '复制内容',
        attrs: { type: 'button' },
        on: {
          click: async () => {
            const ok = await copyText(view.result?.content ?? '')
            toast(ok ? '已复制配置内容' : '复制失败', ok ? 'success' : 'danger')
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

    mountedResultRoot = el(
      'div',
      { class: 'stack' },
      el('div', { class: 'row-wrap' }, statsHost, el('span', { class: 'spacer' }), actions),
      noticesHost,
      codeEl,
    )
    bodyHost.replaceChildren(mountedResultRoot)
  }

  const renderBody = (): void => {
    if (!hasProfiles) {
      mountedResultRoot = null
      const empty = el(
        'div',
        { class: 'empty' },
        el('strong', { text: '还没有订阅链接' }),
        el('span', { text: '先到「订阅链接」创建订阅，再回来预览配置。' }),
      )
      if (navigate) {
        empty.append(
          el('button', {
            class: 'btn btn-primary btn-sm',
            text: '前往订阅链接',
            attrs: { type: 'button' },
            on: { click: () => navigate('subscriptions') },
          }),
        )
      }
      bodyHost.replaceChildren(empty)
      return
    }

    if (view.error) {
      mountedResultRoot = null
      bodyHost.replaceChildren(el('div', { class: 'note note-danger', text: view.error, attrs: { role: 'alert' } }))
      return
    }

    if (view.result) {
      ensureResultShell()
      statsHost?.replaceChildren(
        badge(`节点 ${view.result.stats.nodes}`, 'primary'),
        badge(`分组 ${view.result.stats.groups}`, 'ok'),
        badge(view.result.content_type, 'default'),
      )

      const notices: HTMLElement[] = []
      if (!view.result.stats.nodes) {
        for (const btn of bodyHost.querySelectorAll('button')) btn.disabled = true
        notices.push(el('div', { class: 'note note-warning', text: '当前格式没有可用节点，直链不会下发空配置。请更换客户端或调整节点分组。' }))
      }
      if (view.result.filtered.length > 0) {
        notices.push(
          el(
            'div',
            { class: 'note note-warning' },
            `有 ${view.result.filtered.length} 个节点因客户端能力限制被过滤：${view.result.filtered
              .slice(0, 5)
              .map((f) => `${f.name}（${f.reason}）`)
              .join('、')}${view.result.filtered.length > 5 ? ' …' : ''}`,
          ),
        )
      }
      if (view.result.warnings.length > 0) {
        notices.push(el('div', { class: 'note note-warning', text: `提示：${view.result.warnings.slice(0, 3).join('；')}` }))
      }
      if (noticesHost) {
        noticesHost.replaceChildren(...notices)
        noticesHost.hidden = notices.length === 0
      }
      if (codeEl) {
        codeEl.textContent = view.result.content
      }
      return
    }

    if (view.loading) {
      mountedResultRoot = null
      bodyHost.replaceChildren(el('div', { class: 'skeleton preview-skeleton' }))
      return
    }

    mountedResultRoot = null
    bodyHost.replaceChildren(el('div', { class: 'muted text-sm', text: '点击「刷新预览」查看当前订阅配置。' }))
  }

  const runPreview = async (): Promise<void> => {
    const profile = state.profiles.find((p) => p.id === view.profileId)
    if (!profile) {
      renderBody()
      return
    }
    const seq = ++reqSeq
    view.loading = true
    view.error = null
    if (!view.result) renderBody()
    syncBusyVisual(true)
    try {
      const result = await api.post<PreviewResult>(`/api/profiles/${profile.id}/preview`, {
        target: view.target,
      })
      if (seq !== reqSeq) return
      view.result = result
    } catch (err) {
      if (seq !== reqSeq) return
      view.result = null
      view.error = apiErrorMessage(err)
    } finally {
      if (seq === reqSeq) {
        view.loading = false
        syncBusyVisual(false)
        renderBody()
      }
    }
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
    selection.profileId = view.profileId = profileSelect.value ? Number(profileSelect.value) : null
    void runPreview()
  })

  const targetSegment = segmented(
    TARGETS.map((t) => ({ value: t.value, label: t.label })),
    view.target,
    (value) => {
      if (view.target === value) return
      selection.target = view.target = value
      if (hasProfiles) void runPreview()
    },
    '目标客户端',
  )

  const refreshButton = button({
    label: '刷新预览',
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
    el('span', { class: 'spacer' }),
    refreshButton,
  )

  if (hasProfiles) void runPreview()
  else renderBody()

  return el(
    'div',
    { class: 'stack' },
    card('配置预览', el('div', { class: 'stack' }, toolbar, bodyHost), '实时预览各客户端完整配置'),
  )
}
