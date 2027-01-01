/** 仪表板：源/节点/订阅概览 + 节点分布 + 最近刷新 + 全部刷新。 */
import { el } from '../ui/dom'
import { asyncButton, badge, card, emptyState } from '../ui/parts'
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
  navigate: (page: string) => void,
): HTMLElement {
  const { state, nodes } = data
  const activeNodes = nodes.filter((n) => n.status === 'active')
  const staleNodes = nodes.filter((n) => n.status === 'stale')
  const disabledNodes = nodes.filter((n) => n.status === 'disabled')
  const enabledProfiles = state.profiles.filter((p) => p.enabled)

  const protocolCounts = new Map<string, number>()
  for (const node of activeNodes) {
    protocolCounts.set(node.protocol, (protocolCounts.get(node.protocol) ?? 0) + 1)
  }
  const sourceCounts = new Map<string, number>()
  for (const node of activeNodes) {
    const name = node.source_name ?? `源 #${node.source_id}`
    sourceCounts.set(name, (sourceCounts.get(name) ?? 0) + 1)
  }

  const refreshAll = asyncButton({
    label: '刷新全部源',
    iconPath: 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6',
    pendingLabel: '刷新中…',
    onClick: async () => {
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

  const statCard = (label: string, value: string, hint?: string): HTMLElement =>
    el(
      'div',
      { class: 'card' },
      el('div', { class: 'muted text-xs', text: label }),
      el('div', { text: value, class: 'stat-value' }),
      hint ? el('div', { class: 'muted-45 text-2xs', text: hint }) : null,
    )

  const stats = el(
    'div',
    { class: 'grid stats-grid' },
    statCard('上游源', String(state.sources.length), `${state.sources.filter((s) => s.enabled === 1).length} 个启用`),
    statCard('活跃节点', String(activeNodes.length), `失效 ${staleNodes.length} · 停用 ${disabledNodes.length}`),
    statCard('订阅链接', String(state.profiles.length), `${enabledProfiles.length} 个启用`),
  )

  const protocolList =
    protocolCounts.size === 0
      ? emptyState('还没有活跃节点', '先去「源管理」添加源并刷新，或在「节点池」手工导入。')
      : el(
          'div',
          { class: 'list' },
          ...[...protocolCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([protocol, count]) =>
              el(
                'div',
                { class: 'list-item' },
                el(
                  'div',
                  { class: 'row-wrap' },
                  protocolBadge(protocol),
                  el('span', { class: 'spacer' }),
                  el('span', { class: 'mono text-xs muted', text: `${count} 个` }),
                ),
              ),
            ),
        )

  const sourceList =
    sourceCounts.size === 0
      ? emptyState('还没有节点来源', '添加一个上游订阅源后刷新即可。')
      : el(
          'div',
          { class: 'list' },
          ...[...sourceCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([name, count]) =>
              el(
                'div',
                { class: 'list-item' },
                el(
                  'div',
                  { class: 'row-wrap' },
                  el('span', { class: 'break-words', text: name }),
                  el('span', { class: 'spacer' }),
                  el('span', { class: 'mono text-xs muted', text: `${count} 个` }),
                ),
              ),
            ),
        )

  const profileSummary =
    state.profiles.length === 0
      ? emptyState('还没有订阅链接', '创建订阅链接后，客户端即可通过 /sub/<token> 拉取配置。')
      : el(
          'div',
          { class: 'list' },
          ...state.profiles.map((profile) => {
            const status = profile.enabled ? badge('启用', 'ok') : badge('停用', 'danger')
            const encrypt =
              profile.encrypt_mode === 'none'
                ? badge('明文', 'default')
                : badge(profile.encrypt_mode === 'age_x25519' ? 'age 公钥' : 'age 口令', 'primary')
            const btn = el('button', {
              class: 'btn btn-sm',
              text: '打开',
              attrs: { type: 'button' },
              on: { click: () => navigate('subscriptions') },
            })
            return el(
              'div',
              { class: 'list-item' },
              el(
                'div',
                { class: 'list-item-main' },
                el('div', { class: 'row-wrap' }, el('strong', { text: profile.name }), status, encrypt),
                el('span', {
                  class: 'muted text-xs break-all mono',
                  text: `r${profile.revision} · ${profile.default_target} · ${profile.template_mode}`,
                }),
              ),
              btn,
            )
          }),
        )

  const lastRefresh =
    state.sources.length === 0
      ? emptyState('还没有源', '添加源后会在这里显示最近刷新时间。')
      : el(
          'div',
          { class: 'list' },
          ...state.sources.map((source) => {
            const kindBadge = source.kind === 'remote' ? badge('远端', 'default') : badge('手工', 'default')
            const errBadge =
              source.last_error && source.last_error.length > 0 ? badge('失败', 'danger') : badge('正常', 'ok')
            const usage = summarizeUsage({
              upload: source.userinfo_upload,
              download: source.userinfo_download,
              total: source.userinfo_total,
              expire: source.userinfo_expire,
            })
            return el(
              'div',
              { class: 'list-item' },
              el(
                'div',
                { class: 'list-item-main' },
                el('div', { class: 'row-wrap' }, el('strong', { text: source.name }), kindBadge, errBadge),
                el('span', {
                  class: 'muted text-2xs break-words',
                  text: `最近刷新：${formatRelative(source.last_refresh_at)} · 节点 ${source.node_count}（失效 ${
                    source.stale_count
                  }）`,
                }),
                usage ? usageLine(usage) : null,
                source.last_error
                  ? el('span', { class: 'text-2xs break-words', text: `错误：${source.last_error}` })
                  : null,
              ),
              el('span', { class: 'text-2xs muted', text: source.kind === 'remote' ? `每 ${source.fetch_interval_minutes} 分钟` : '手工维护' }),
            )
          }),
        )

  return el(
    'div',
    { class: 'stack animate-page-in' },
    el(
      'div',
      { class: 'page-head' },
      el('h1', { class: 'page-title', text: '仪表板' }),
      refreshAll,
    ),
    stats,
    el(
      'div',
      { class: 'dashboard-split' },
      card('协议分布', protocolList, '按活跃节点的协议统计'),
      card('来源分布', sourceList, '按上游源统计活跃节点'),
    ),
    card('订阅链接', profileSummary, '多个输出可各自独立 Token', {
      action: el('button', {
        class: 'btn btn-sm',
        text: '管理订阅',
        attrs: { type: 'button' },
        on: { click: () => navigate('subscriptions') },
      }),
    }),
    card('最近刷新', lastRefresh, '远端源按抓取间隔自动刷新'),
  )
}
