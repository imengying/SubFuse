/**
 * 应用外壳：登录态检查、持久化单行页头与底栏（切主题/刷新数据不拆壳、不闪烁）、页面路由。
 */
import { brandLogo, clear, el, icon, ICONS, ICONS_ACTIVE, mount } from './ui/dom'
import { button } from './ui/components'
import { applyTheme, getCurrentTheme, persistTheme, type ThemeName } from './theme'
import { apiErrorMessage, createApiClient, type ApiClient } from './api'
import { toast } from './ui/toast'
import { renderLogin } from './views/login'
import { renderDashboard } from './views/dashboard'
import { renderSources } from './views/sources'
import { renderNodes, type NodesViewState } from './views/nodes'
import { renderNodeGroups, type NodeGroupsViewState } from './views/node-groups'
import { renderSubscriptions } from './views/subscriptions'
import { renderPreview, type PreviewState } from './views/preview'
import { renderSettings } from './views/settings'
import type { AppState, NodeItem, ProfileBundle } from './types'

type PageId = 'dashboard' | 'sources' | 'nodes' | 'node-groups' | 'subscriptions' | 'preview' | 'settings'

const NAV: { id: PageId; label: string; icon: string; activeIcon: string }[] = [
  { id: 'dashboard', label: '仪表板', icon: ICONS.dashboard, activeIcon: ICONS_ACTIVE.dashboard },
  { id: 'sources', label: '源管理', icon: ICONS.layers, activeIcon: ICONS_ACTIVE.layers },
  { id: 'nodes', label: '节点池', icon: ICONS.nodes, activeIcon: ICONS_ACTIVE.nodes },
  { id: 'node-groups', label: '节点分组', icon: ICONS.folder, activeIcon: ICONS_ACTIVE.folder },
  { id: 'subscriptions', label: '订阅链接', icon: ICONS.link, activeIcon: ICONS_ACTIVE.link },
  { id: 'preview', label: '配置预览', icon: ICONS.code, activeIcon: ICONS_ACTIVE.code },
  { id: 'settings', label: '设置', icon: ICONS.gear, activeIcon: ICONS_ACTIVE.gear },
]

function readPageFromHash(): PageId {
  const hash = window.location.hash.replace(/^#\/?/, '')
  return (NAV.find((item) => item.id === hash)?.id ?? 'dashboard') as PageId
}

interface ShellRefs {
  header: HTMLElement
  main: HTMLElement
  bottomNav: HTMLElement
  brandText: HTMLElement
  themeToggle: HTMLButtonElement
  topButtons: Map<PageId, { btn: HTMLButtonElement; countEl: HTMLElement }>
  bottomButtons: Map<PageId, { btn: HTMLButtonElement; badgeEl: HTMLElement }>
}

export function bootApp(root: HTMLElement): void {
  let state: AppState | null = null
  let nodes: NodeItem[] = []
  let page: PageId = readPageFromHash()
  let appName = 'SubFuse'
  /** 登录页需要的人机验证站点公钥（后端 /api/auth/session 返回；空表示未启用） */
  let turnstileSiteKey = ''
  let shell: ShellRefs | null = null
  let renderedPage: PageId | null = null

  const nodesView: NodesViewState = {
    nodes,
    search: '',
    protocol: '',
    status: '',
    sourceId: 'all',
    selected: new Set(),
    visible: 100,
  }
  const previewView: PreviewState = { profileId: null, target: 'mihomo' }
  // 节点分组页的可折叠区展开状态与订阅筛选：留在 App 层，reload 后不收起
  const nodeGroupsView: NodeGroupsViewState = { profileId: 'all', expandedGroups: new Set<number>(), pending: new Set(), mode: 'bind', sortGroupId: null }

  let stateRequest = 0
  let nodesRequest = 0
  function clearSession() {
    stateRequest++
    nodesRequest++
    state = null
    nodes = nodesView.nodes = []
    nodesView.selected.clear()
    nodesView.search = nodesView.protocol = nodesView.status = ''
    nodesView.sourceId = nodeGroupsView.profileId = 'all'
    nodeGroupsView.expandedGroups.clear()
    nodeGroupsView.mode = 'bind'
    nodeGroupsView.sortGroupId = null
    previewView.profileId = null
  }

  const api: ApiClient = createApiClient({
    onUnauthorized: () => {
      clearSession()
      void api
        .get<{ authenticated: boolean; turnstileSiteKey?: string }>('/api/auth/session')
        .then((session) => {
          turnstileSiteKey = session.turnstileSiteKey ?? ''
        })
        .catch(() => undefined)
        .finally(() => render({ animate: false }))
    },
  })

  async function loadState(): Promise<void> {
    const request = ++stateRequest
    const latest = await api.get<AppState>('/api/state')
    if (request !== stateRequest) return
    state = latest
    appName = state.appName || 'SubFuse'
    document.title = appName
    if (state.turnstileSiteKey !== undefined) {
      turnstileSiteKey = state.turnstileSiteKey
    }
  }

  async function loadNodes(): Promise<void> {
    if (!state) return
    const request = ++nodesRequest
    const res = await api.get<{ nodes: NodeItem[] }>('/api/nodes')
    if (!state || request !== nodesRequest) return
    nodes = res.nodes
    nodesView.nodes = nodes
    const current = new Set(nodes.map((n) => n.node_key))
    for (const key of nodesView.selected) if (!current.has(key)) nodesView.selected.delete(key)
    if (!state.sources.some((source) => source.id === nodesView.sourceId)) nodesView.sourceId = 'all'
    if (nodesView.protocol && !nodes.some((n) => n.protocol === nodesView.protocol)) nodesView.protocol = ''
    if (nodesView.protocol && !nodes.some((n) => n.protocol === nodesView.protocol)) nodesView.protocol = ''
    if (nodesView.protocol && !nodes.some((n) => n.protocol === nodesView.protocol)) nodesView.protocol = ''
    if (nodesView.visible > nodes.length + 100) nodesView.visible = 100
  }

  /** 静默同步全局状态与页头计数，不卸载当前页面 DOM（避免局部操作触发整页屏闪） */
  async function syncStateSilent(): Promise<void> {
    try {
      await loadState()
      syncShell()
    } catch (err) {
      if (err instanceof Error && (err as { status?: number }).status === 401) return
      toast(apiErrorMessage(err), 'danger')
    }
  }

  async function reload(): Promise<void> {
    try {
      await loadState()
      await loadNodes()
      render({ animate: false })
    } catch (err) {
      if (err instanceof Error && (err as { status?: number }).status === 401) return
      toast(apiErrorMessage(err), 'danger')
    }
  }

  function navigate(next: PageId, create = false): void {
    if (page === next) return
    page = next
    window.location.hash = `#/${next}`
    window.scrollTo({ top: 0, behavior: 'auto' })
    render({ animate: true, create })
  }

  function openPreview(profile: ProfileBundle): void {
    previewView.profileId = profile.id
    previewView.target = 'mihomo'
    navigate('preview')
  }

  function openNodeGroups(profile: ProfileBundle): void {
    nodeGroupsView.profileId = profile.id
    navigate('node-groups')
  }

  function navCount(id: PageId): number | null {
    if (!state) return null
    if (id === 'sources' && state.sources.length > 0) return state.sources.length
    if (id === 'node-groups' && state.nodeGroups.length > 0) return state.nodeGroups.length
    if (id === 'subscriptions' && state.profiles.length > 0) return state.profiles.length
    return null
  }

  function syncThemeIcon(btn: HTMLButtonElement): void {
    const dark = getCurrentTheme() === 'dark'
    const label = dark ? '切换到浅色主题' : '切换到深色主题'
    btn.title = label
    btn.setAttribute('aria-label', label)
    btn.replaceChildren(icon(dark ? ICONS.sun : ICONS.moon, 20))
  }

  function createShell(): ShellRefs {
    const brandText = el('span', { text: state?.appName ?? appName })
    const brand = el('div', { class: 'brand' }, brandLogo(28), brandText)

    const topNav = el('nav', { class: 'top-nav', attrs: { 'aria-label': '主导航' } })
    const topButtons = new Map<PageId, { btn: HTMLButtonElement; countEl: HTMLElement }>()
    for (const item of NAV) {
      const countEl = el('span', { class: 'nav-count', attrs: { hidden: true } })
      const iconStack = el(
        'span',
        { class: 'nav-icon-stack' },
        el('span', { class: 'nav-icon-outline' }, icon(item.icon, 18)),
        el('span', { class: 'nav-icon-filled' }, icon(item.activeIcon, 18)),
      )
      const btn = el(
        'button',
        { attrs: { type: 'button' } },
        iconStack,
        el('span', { text: item.label }),
        countEl,
      ) as HTMLButtonElement
      btn.addEventListener('click', () => navigate(item.id))
      topButtons.set(item.id, { btn, countEl })
      topNav.append(btn)
    }

    const themeToggle = button({
      label: '',
      iconPath: getCurrentTheme() === 'dark' ? ICONS.sun : ICONS.moon,
      title: getCurrentTheme() === 'dark' ? '切换到浅色主题' : '切换到深色主题',
      onClick: () => {
        const next: ThemeName = getCurrentTheme() === 'dark' ? 'light' : 'dark'
        persistTheme(next)
        applyTheme(next)
        syncThemeIcon(themeToggle)
      },
    })
    themeToggle.classList.add('btn-quiet', 'btn-icon')

    const logout = button({
      label: '',
      iconPath: ICONS.logout,
      title: '退出登录',
      onClick: async () => {
        try {
          const res = await api.post<{ ok: boolean; turnstileSiteKey?: string }>('/api/auth/logout')
          if (res?.turnstileSiteKey !== undefined) turnstileSiteKey = res.turnstileSiteKey
        } catch {
          // 即使登出请求失败，也把本地状态清掉
        }
        clearSession()
        render({ animate: false })
      },
    })
    logout.classList.add('btn-quiet', 'btn-icon')

    const header = el(
      'header',
      { class: 'header' },
      el(
        'div',
        { class: 'header-inner' },
        brand,
        topNav,
        el('span', { class: 'spacer' }),
        el('div', { class: 'header-actions' }, themeToggle, logout),
      ),
    )

    const bottomNav = el('nav', { class: 'bottom-nav', attrs: { 'aria-label': '主导航' } })
    const bottomButtons = new Map<PageId, { btn: HTMLButtonElement; badgeEl: HTMLElement }>()
    for (const item of NAV) {
      const badgeEl = el('span', { class: 'bottom-nav-badge', attrs: { hidden: true } })
      const iconWrap = el(
        'span',
        { class: 'bottom-nav-icon' },
        el('span', { class: 'nav-icon-outline' }, icon(item.icon, 20)),
        el('span', { class: 'nav-icon-filled' }, icon(item.activeIcon, 20)),
        badgeEl,
      )
      const btn = el(
        'button',
        { attrs: { type: 'button', 'aria-label': item.label } },
        iconWrap,
        el('span', { text: item.label }),
      ) as HTMLButtonElement
      btn.addEventListener('click', () => navigate(item.id))
      bottomButtons.set(item.id, { btn, badgeEl })
      bottomNav.append(btn)
    }

    const main = el('main', { class: 'main' })
    return { header, main, bottomNav, brandText, themeToggle, topButtons, bottomButtons }
  }

  function syncShell(): void {
    if (!shell) return
    shell.brandText.textContent = state?.appName ?? appName
    syncThemeIcon(shell.themeToggle)
    for (const item of NAV) {
      const active = page === item.id
      const count = navCount(item.id)
      const top = shell.topButtons.get(item.id)
      if (top) {
        if (active) top.btn.setAttribute('aria-current', 'page')
        else top.btn.removeAttribute('aria-current')
        if (count !== null) {
          top.countEl.textContent = String(count)
          top.countEl.hidden = false
        } else {
          top.countEl.hidden = true
        }
      }
      const bottom = shell.bottomButtons.get(item.id)
      if (bottom) {
        if (active) bottom.btn.setAttribute('aria-current', 'page')
        else bottom.btn.removeAttribute('aria-current')
        if (count !== null) {
          bottom.badgeEl.textContent = String(count)
          bottom.badgeEl.hidden = false
        } else {
          bottom.badgeEl.hidden = true
        }
      }
    }
  }

  function buildPage(create = false): HTMLElement {
    if (!state) return el('div')
    switch (page) {
      case 'dashboard':
        return renderDashboard(api, { state, nodes }, reload, (next, start) => navigate(next as PageId, start))
      case 'sources':
        return renderSources(api, state, reload, create)
      case 'nodes':
        nodesView.nodes = nodes
        return renderNodes(api, state, nodesView, reload, create)
      case 'node-groups':
        return renderNodeGroups(api, state, nodes, nodeGroupsView, reload, syncStateSilent, (next) =>
          navigate(next as PageId),
        )
      case 'subscriptions':
        return renderSubscriptions(api, state, reload, openPreview, openNodeGroups, create)
      case 'preview':
        return renderPreview(api, state, previewView, (next) => navigate(next as PageId))
      case 'settings':
        return renderSettings(api, syncStateSilent)
    }
  }

  function render(opts: { animate?: boolean; create?: boolean } = {}): void {
    if (!state) {
      shell = null
      renderedPage = null
      mount(
        root,
        renderLogin(api, {
          appName,
          turnstileSiteKey,
          onSuccess: () => void reload(),
        }),
      )
      return
    }
    const isFreshShell = shell === null
    if (!shell) {
      shell = createShell()
      clear(root)
      root.append(shell.header, shell.main, shell.bottomNav)
    }
    syncShell()
    const shouldAnimate = opts.animate ?? (isFreshShell || renderedPage !== page)
    if (nodeGroupsView.pending.size) {
      const target = page
      const waiting = el('div', { class: 'muted text-sm', text: '正在保存分组…', attrs: { role: 'status' } })
      shell.main.replaceChildren(waiting)
      void Promise.allSettled(nodeGroupsView.pending).then(() => {
        if (waiting.isConnected && target === page) render(opts)
      })
      return
    }
    const content = buildPage(opts.create)
    if (shouldAnimate) content.classList.add('animate-page-in')
    shell.main.replaceChildren(content)
    renderedPage = page
  }

  window.addEventListener('hashchange', () => {
    const next = readPageFromHash()
    if (next !== page) {
      page = next
      render({ animate: true })
    }
  })

  // 首个加载：先探会话，再取数据
  void (async () => {
    try {
      const session = await api.get<{ authenticated: boolean; turnstileSiteKey?: string; appName?: string }>('/api/auth/session')
      turnstileSiteKey = session.turnstileSiteKey ?? ''
      if (session.appName) {
        appName = session.appName
        document.title = appName
      }
      if (!session.authenticated) {
        render({ animate: false })
        return
      }
      await loadState()
      await loadNodes()
      render({ animate: true })
    } catch (err) {
      toast(apiErrorMessage(err), 'danger')
      render({ animate: false })
    }
  })()
}
