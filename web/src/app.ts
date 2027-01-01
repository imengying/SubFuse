/**
 * 应用外壳：登录态检查、页头、导航（桌面顶部 / 移动底栏互斥）、主题切换、页面路由。
 */
import { brandLogo, clear, el, icon, ICONS, mount } from './ui/dom'
import { button } from './ui/components'
import { applyTheme, getCurrentTheme, persistTheme, type ThemeName } from './theme'
import { apiErrorMessage, createApiClient, type ApiClient } from './api'
import { toast } from './ui/toast'
import { renderLogin } from './views/login'
import { renderDashboard } from './views/dashboard'
import { renderSources } from './views/sources'
import { renderNodes, type NodesViewState } from './views/nodes'
import { renderSubscriptions, type SubscriptionsViewState } from './views/subscriptions'
import { renderPreview, type PreviewState } from './views/preview'
import { renderSettings } from './views/settings'
import type { AppState, NodeItem, ProfileBundle } from './types'

type PageId = 'dashboard' | 'sources' | 'nodes' | 'subscriptions' | 'preview' | 'settings'

const NAV: { id: PageId; label: string; icon: string }[] = [
  { id: 'dashboard', label: '仪表板', icon: ICONS.dashboard },
  { id: 'sources', label: '源管理', icon: ICONS.layers },
  { id: 'nodes', label: '节点池', icon: ICONS.nodes },
  { id: 'subscriptions', label: '订阅链接', icon: ICONS.link },
  { id: 'preview', label: '生成配置', icon: ICONS.settings },
  { id: 'settings', label: '设置', icon: ICONS.gear },
]

function readPageFromHash(): PageId {
  const hash = window.location.hash.replace(/^#\/?/, '')
  return (NAV.find((item) => item.id === hash)?.id ?? 'dashboard') as PageId
}

export function bootApp(root: HTMLElement): void {
  let state: AppState | null = null
  let nodes: NodeItem[] = []
  let page: PageId = readPageFromHash()
  let appName = 'SubFuse'
  /** 登录页需要的人机验证站点公钥（后端 /api/auth/session 返回；空表示未启用） */
  let turnstileSiteKey = ''

  const nodesView: NodesViewState = {
    nodes,
    search: '',
    status: '',
    sourceId: 'all',
    selected: new Set(),
    visible: 100,
  }
  const previewView: PreviewState = { profileId: null, target: 'mihomo', mode: 'full', result: null, error: null, loading: false }
  // 订阅页的可折叠区展开状态：reload() 会整页重渲染，状态留在 App 层才不会点一次就收起
  const subscriptionsView: SubscriptionsViewState = { expandedPanels: new Set<number>(), expandedGroups: new Set<number>() }

  const api: ApiClient = createApiClient({
    onUnauthorized: () => {
      state = null
      void api
        .get<{ authenticated: boolean; turnstileSiteKey?: string }>('/api/auth/session')
        .then((session) => {
          turnstileSiteKey = session.turnstileSiteKey ?? ''
        })
        .catch(() => undefined)
        .finally(() => render())
    },
  })

  async function loadState(): Promise<void> {
    state = await api.get<AppState>('/api/state')
    appName = state.appName || 'SubFuse'
    document.title = appName
    if (state.turnstileSiteKey !== undefined) {
      turnstileSiteKey = state.turnstileSiteKey
    }
  }

  async function loadNodes(): Promise<void> {
    if (!state) return
    const res = await api.get<{ nodes: NodeItem[] }>('/api/nodes')
    nodes = res.nodes
    nodesView.nodes = nodes
    // 数据变少（如清理后）时不保留过大的展开量
    if (nodesView.visible > nodes.length + 100) nodesView.visible = 100
  }

  async function reload(): Promise<void> {
    try {
      await loadState()
      await loadNodes()
      render()
    } catch (err) {
      if (err instanceof Error && (err as { status?: number }).status === 401) return
      toast(apiErrorMessage(err), 'danger')
    }
  }

  function navigate(next: PageId): void {
    if (page === next) return
    page = next
    window.location.hash = `#/${next}`
    window.scrollTo({ top: 0, behavior: 'auto' })
    render()
  }

  function openPreview(profile: ProfileBundle): void {
    previewView.profileId = profile.id
    previewView.target = profile.default_target || 'mihomo'
    previewView.mode = profile.template_mode === 'nodes' ? 'nodes' : 'full'
    previewView.result = null
    previewView.error = null
    previewView.loading = false
    navigate('preview')
  }

  function renderHeader(): HTMLElement {
    const brand = el(
      'div',
      { class: 'brand' },
      brandLogo(26),
      el('span', { text: state?.appName ?? appName }),
    )

    const topNav = el('nav', { class: 'top-nav', attrs: { 'aria-label': '主导航' } })
    for (const item of NAV) {
      const button = el('button', { text: item.label, attrs: { type: 'button', 'aria-current': page === item.id ? 'page' : undefined } })
      button.addEventListener('click', () => navigate(item.id))
      topNav.append(button)
    }

    const themeToggle = button({
      label: '',
      iconPath: getCurrentTheme() === 'dark' ? ICONS.sun : ICONS.moon,
      title: getCurrentTheme() === 'dark' ? '切换到浅色主题' : '切换到深色主题',
      onClick: () => {
        const next: ThemeName = getCurrentTheme() === 'dark' ? 'light' : 'dark'
        persistTheme(next)
        applyTheme(next)
        render()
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
        state = null
        render()
      },
    })
    logout.classList.add('btn-quiet', 'btn-icon')

    const head = el(
      'header',
      { class: 'header' },
      el(
        'div',
        { class: 'header-inner' },
        brand,
        topNav,
        el('span', { class: 'spacer' }),
        themeToggle,
        logout,
      ),
    )
    return head
  }

  function renderBottomNav(): HTMLElement {
    const nav = el('nav', { class: 'bottom-nav', attrs: { 'aria-label': '主导航' } })
    for (const item of NAV) {
      const btn = el('button', {
        attrs: { type: 'button', 'aria-current': page === item.id ? 'page' : undefined, 'aria-label': item.label },
      })
      btn.append(icon(item.icon, 20), el('span', { text: item.label }))
      btn.addEventListener('click', () => navigate(item.id))
      nav.append(btn)
    }
    return nav
  }

  function renderPage(): HTMLElement {
    if (!state) return el('div')
    switch (page) {
      case 'dashboard':
        return renderDashboard(api, { state, nodes }, reload, (next) => navigate(next as PageId))
      case 'sources':
        return renderSources(api, state, reload)
      case 'nodes':
        // 每次渲染前同步最新节点
        nodesView.nodes = nodes
        return renderNodes(api, state, nodesView, reload)
      case 'subscriptions':
        return renderSubscriptions(api, state, nodes, reload, openPreview, subscriptionsView)
      case 'preview':
        return renderPreview(api, state, previewView, () => render(), (next) => navigate(next as PageId))
      case 'settings':
        return renderSettings(api, reload)
    }
  }

  function render(): void {
    if (!state) {
      mount(
        root,
        renderLogin(api, {
          appName,
          turnstileSiteKey,
          onSuccess: () => void reload(),
          onThemeChange: () => render(),
        }),
      )
      return
    }
    clear(root)
    root.append(
      renderHeader(),
      el('main', { class: 'main' }, renderPage()),
      renderBottomNav(),
    )
  }

  window.addEventListener('hashchange', () => {
    const next = readPageFromHash()
    if (next !== page) {
      page = next
      render()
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
        render()
        return
      }
      await loadState()
      await loadNodes()
      render()
    } catch (err) {
      toast(apiErrorMessage(err), 'danger')
      render()
    }
  })()
}
