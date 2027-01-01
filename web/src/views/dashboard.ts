/** 仪表板：SubBoost 风格顶部状态横幅 + 4 卡 KPI + 协议进度条 + 源健康 + 快捷操作。 */
import { el, icon, ICONS } from '../ui/dom'
import { asyncButton, attachSpotlight, badge, card, emptyState } from '../ui/parts'
import { protocolBadge } from '../ui/components'
import { formatRelative } from '../ui/format'
import { summarizeUsage } from '../ui/usage'
import { usageLine } from '../ui/usage-dom'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import type { AppState, NodeItem } from '../types'

export interface DashboardData {
  state: AppState
  nodes: NodeItem[]
}

export function renderDashboard(
  api: ApiClient,
  data: DashboardData,
  reload: () => Promise<void>,
  navigate: (page: string, create?: boolean) => void,
): HTMLElement {
  const { state, nodes } = data
  const enabledSources = state.sources.filter((s) => s.enabled === 1)
  const remoteSources = state.sources.filter((s) => s.kind === 'remote')
  const manualSources = state.sources.filter((s) => s.kind === 'manual')
  const failedSources = state.sources.filter((s) => s.enabled === 1 && s.last_error && s.last_error.length > 0)
  const enabledIds = new Set(enabledSources.map((s) => s.id))
  const activeNodes = nodes.filter((n) => n.status === 'active' && enabledIds.has(n.source_id))
  const canRefresh = enabledSources.some((s) => s.kind === 'remote')
  const staleNodes = nodes.filter((n) => n.status === 'stale')
  const disabledNodes = nodes.filter((n) => n.status === 'disabled')
  const enabledProfiles = state.profiles.filter((p) => p.enabled)

  const latestRefreshAt = state.sources.reduce<number | null>((acc, s) => {
    if (!s.last_refresh_at) return acc
    return acc === null || s.last_refresh_at > acc ? s.last_refresh_at : acc
  }, null)

  const protocolCounts = new Map<string, number>()
  for (const node of activeNodes) {
    protocolCounts.set(node.protocol, (protocolCounts.get(node.protocol) ?? 0) + 1)
  }

  const refreshAll = asyncButton({
    label: canRefresh ? '立即刷新' : !state.sources.length ? '添加源' : enabledSources.length ? '导入节点' : '管理源',
    variant: 'primary',
    iconPath: canRefresh ? ICONS.refresh : ICONS.plus,
    pendingLabel: '刷新中…',
    onClick: async () => {
      if (!canRefresh) {
        if (!state.sources.length) navigate('sources', true)
        else if (enabledSources.length) navigate('nodes', true)
        else navigate('sources')
        return
      }
      try {
        const res = await api.post<{ results: { ok: boolean; error?: string }[] }>('/api/sources/refresh')
        const failed = res.results.filter((r) => !r.ok)
        if (failed.length > 0) {
          toast(`${failed.length} 个源刷新失败`, 'warning')
        } else {
          toast(`已刷新 ${res.results.length} 个源`, 'success')
        }
        await reload()
      } catch (err) {
        toast(apiErrorMessage(err), 'danger')
      }
    },
  })

  // 顶部状态横幅卡
  const health =
    failedSources.length > 0
      ? { label: '需要处理', tone: 'danger' as const, iconPath: ICONS.alertCircle }
      : activeNodes.length === 0
        ? { label: '待配置', tone: 'default' as const, iconPath: ICONS.sparkles }
        : { label: '运行正常', tone: 'ok' as const, iconPath: ICONS.checkCircle }

  const healthPill = el(
    'span',
    { class: `badge ${health.tone !== 'default' ? `badge-${health.tone}` : ''} hero-badge` },
    icon(health.iconPath, 12),
    el('span', { text: health.label }),
  )

  const heroTitle =
    activeNodes.length > 0
      ? `${new Set(activeNodes.map((n) => n.source_id)).size} 个源正在提供节点`
      : enabledSources.length ? '还没有可用节点'
      : state.sources.length > 0
        ? '所有源均已停用'
        : '先添加一个源开始聚合'

  const heroMeta = el(
    'p',
    { class: 'hero-meta' },
    el('span', { class: 'hero-meta-item' }, icon(ICONS.clock, 13), el('span', { text: `最近刷新 ${formatRelative(latestRefreshAt)}` })),
    el('span', { text: `远端 ${remoteSources.length} / 手工 ${manualSources.length}` }),
    el('span', { text: `可用节点 ${activeNodes.length}` }),
  )

  const gotoSubs = el(
    'button',
    {
      class: 'btn',
      attrs: { type: 'button' },
      on: { click: () => navigate(state.sources.length ? 'subscriptions' : 'nodes', !state.sources.length || !state.profiles.length) },
    },
    el('span', { text: !state.sources.length ? '导入节点' : !state.profiles.length ? '创建订阅' : '订阅链接' }),
    icon(ICONS.arrowRight, 15),
  )

  const heroCard = el(
    'section',
    { class: 'card hero-card' },
    el(
      'div',
      { class: 'spotlight-content hero-layout' },
      el(
        'div',
        { class: 'hero-info' },
        el('div', { class: 'row-wrap' }, healthPill, el('span', { class: 'muted-45 text-xs', text: state.appName || 'SubFuse' })),
        el('h1', { class: 'hero-heading', text: heroTitle }),
        heroMeta,
      ),
      el('div', { class: 'hero-actions' }, refreshAll, gotoSubs),
    ),
  )
  attachSpotlight(heroCard, failedSources.length > 0 ? 'var(--glow-warning)' : undefined)

  // 4 张 KPI 指标卡（可点击直达对应管理页）
  const statCard = (opts: {
    label: string
    value: number
    hint: string
    iconPath: string
    accentClass: string
    targetPage: string
  }): HTMLElement => {
    const inner = el(
      'button',
      {
        class: 'spotlight-content stat-btn',
        attrs: { type: 'button' },
        on: { click: () => navigate(opts.targetPage) },
      },
      el(
        'div',
        { class: 'stat-head' },
        el('span', { class: 'stat-label', text: opts.label }),
        el('span', { class: `stat-icon ${opts.accentClass}` }, icon(opts.iconPath, 18)),
      ),
      el('div', { class: 'stat-value', text: String(opts.value) }),
      el('div', { class: 'stat-hint', text: opts.hint }),
    )
    const box = el('div', { class: 'card stat-card' }, inner)
    attachSpotlight(box)
    return box
  }

  const stats = el(
    'div',
    { class: 'stats-grid-4' },
    statCard({
      label: '源',
      value: state.sources.length,
      hint: `${enabledSources.length} 启用 · ${remoteSources.length} 远端 / ${manualSources.length} 手工`,
      iconPath: ICONS.server,
      accentClass: 'accent-primary',
      targetPage: 'sources',
    }),
    statCard({
      label: '订阅链接',
      value: state.profiles.length,
      hint: `${enabledProfiles.length} 条已启用`,
      iconPath: ICONS.link,
      accentClass: 'accent-indigo',
      targetPage: 'subscriptions',
    }),
    statCard({
      label: '可用节点',
      value: activeNodes.length,
      hint: staleNodes.length > 0 || disabledNodes.length > 0
        ? `失效 ${staleNodes.length} · 停用 ${disabledNodes.length}`
        : '来自启用源的活跃节点',
      iconPath: ICONS.nodes,
      accentClass: 'accent-success',
      targetPage: 'nodes',
    }),
    statCard({
      label: '刷新失败源',
      value: failedSources.length,
      hint: failedSources.length > 0 ? '点击前往源管理查看错误' : latestRefreshAt ? '上次刷新全部成功' : '尚未刷新',
      iconPath: ICONS.gauge,
      accentClass: failedSources.length > 0 ? 'accent-danger' : 'accent-muted',
      targetPage: 'sources',
    }),
  )

  // 左卡：协议分布（SubBoost 风格彩色横向进度条）
  const totalActive = activeNodes.length
  const sortedProtocols = [...protocolCounts.entries()].sort((a, b) => b[1] - a[1])
  const protocolBody =
    sortedProtocols.length === 0
      ? emptyState('还没有节点数据', '在「源管理」添加源或手工导入节点后即可查看协议分布。')
      : el(
          'div',
          { class: 'proto-list' },
          ...sortedProtocols.map(([protocol, count]) => {
            const pct = totalActive > 0 ? Math.round((count / totalActive) * 100) : 0
            const barWidth = totalActive > 0 ? Math.max(3, pct) : 0
            return el(
              'div',
              { class: 'proto-row' },
              el(
                'div',
                { class: 'proto-meta' },
                el(
                  'span',
                  { class: 'row' },
                  protocolBadge(protocol),
                  el('span', { class: 'muted text-xs', text: `${count} 个节点` }),
                ),
                el('span', { class: 'muted-45 text-xs mono', text: `${pct}%` }),
              ),
              el(
                'div',
                { class: 'proto-track' },
                el('div', { class: 'proto-fill', style: `width: ${barWidth}%` }),
              ),
            )
          }),
        )

  // 右卡：源健康（SubBoost 风格圆点状态 + 节点计数胶囊）
  const healthBody =
    state.sources.length === 0
      ? emptyState('还没有源', '点击「管理源」添加远端或手工源。')
      : el(
          'div',
          { class: 'health-list' },
          ...state.sources.map((source) => {
            const hasErr = Boolean(source.last_error && source.last_error.length > 0)
            const dotClass =
              source.enabled === 0
                ? 'status-dot dot-muted'
                : hasErr
                  ? 'status-dot dot-danger'
                  : 'status-dot dot-ok'
            const subLine =
              source.kind === 'remote'
                ? `远端 · 每 ${source.fetch_interval_minutes} 分钟 · 最近刷新 ${formatRelative(source.last_refresh_at)}`
                : source.enabled === 0
                  ? '手工 · 已停用'
                  : '手工维护'
            const usage = summarizeUsage({
              upload: source.userinfo_upload,
              download: source.userinfo_download,
              total: source.userinfo_total,
              expire: source.userinfo_expire,
            })
            return el(
              'button',
              {
                class: 'health-row',
                attrs: { type: 'button' },
                on: { click: () => navigate('sources') },
              },
              el('span', { class: dotClass, attrs: { 'aria-hidden': 'true' } }),
              el(
                'span',
                { class: 'health-main' },
                el('span', { class: 'health-name', text: source.name }),
                el('span', { class: 'health-sub', text: subLine }),
                usage ? usageLine(usage) : null,
                hasErr ? el('span', { class: 'health-err', text: `错误：${source.last_error}` }) : null,
              ),
              badge(String(source.node_count), hasErr ? 'danger' : 'default'),
            )
          }),
        )

  const manageSourcesBtn = el(
    'button',
    {
      class: 'btn btn-quiet btn-sm',
      attrs: { type: 'button' },
      on: { click: () => navigate('sources') },
    },
    el('span', { text: '管理源' }),
    icon(ICONS.arrowRight, 14),
  )

  return el(
    'div',
    { class: 'stack' },
    heroCard,
    stats,
    el(
      'div',
      { class: 'dashboard-split' },
      card('协议分布', protocolBody, '活跃节点协议占比', {
        iconPath: ICONS.waypoints,
        action: badge(`${sortedProtocols.length} 种`, 'default'),
      }),
      card('源健康', healthBody, '节点数与刷新状态', {
        iconPath: ICONS.layers,
        action: manageSourcesBtn,
      }),
    ),
  )
}
