/** 展示用格式化：字节、时间、相对时间、流量条、协议徽标色。 */

export function formatBytes(value: number | undefined): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let n = value
  let unit = 0
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024
    unit += 1
  }
  return `${n.toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`
}

export function formatDate(ms: number | null | undefined): string {
  if (!ms) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function formatDateTime(ms: number | null | undefined): string {
  if (!ms) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${formatDate(ms)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function formatRelative(ms: number | null | undefined): string {
  if (!ms) return '从未'
  const delta = Date.now() - ms
  if (delta < 0) return '刚刚'
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  return `${days} 天前`
}

/** 进度百分比（0-100），用于流量条 */
export function usagePercent(used: number | undefined, total: number | undefined): number | null {
  if (used === undefined || total === undefined || total <= 0) return null
  return Math.max(0, Math.min(100, Math.round((used / total) * 100)))
}

/**
 * 协议徽标色系（移植自 subboost 的 ProtocolBadge）。
 * 返回 CSS class 后缀（proto-xxx），颜色在 theme.css 里按两套主题分别定义。
 */
const PROTOCOL_TONES: Record<string, string> = {
  ss: 'blue',
  ssr: 'blue',
  vmess: 'purple',
  vless: 'emerald',
  trojan: 'red',
  anytls: 'teal',
  tsubasa: 'violet',
  hysteria2: 'orange',
  hy2: 'orange',
  tuic: 'cyan',
  socks5: 'slate',
  socks4: 'slate',
  http: 'amber',
  https: 'amber',
  ssh: 'pink',
  relay: 'violet',
}

/**
 * 可选协议列表。必须与 Rust 的 `KNOWN_PROTOCOLS`（src/ir.rs）保持一致 ——
 * 由 tests/unit-protocols.test.ts 校验，改一边不改另一边会红。
 */
export const PROTOCOLS = ['vless', 'vmess', 'trojan', 'ss', 'hysteria2', 'tuic', 'anytls', 'tsubasa', 'wireguard', 'socks5', 'http'] as const

export function protocolClass(protocol: string | undefined): string {
  const key = (protocol ?? '').trim().toLowerCase()
  return `proto-${PROTOCOL_TONES[key] ?? 'slate'}`
}

export function statusLabel(status: string): { text: string; tone: 'ok' | 'warn' | 'danger' | 'default' } {
  switch (status) {
    case 'active':
      return { text: '活跃', tone: 'ok' }
    case 'stale':
      return { text: '已失效', tone: 'warn' }
    case 'disabled':
      return { text: '已停用', tone: 'danger' }
    default:
      return { text: status, tone: 'default' }
  }
}
