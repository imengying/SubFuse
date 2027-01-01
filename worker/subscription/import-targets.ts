/**
 * 一键导入客户端深链表（语义与 subboost-worker-lite 一致）。
 * 注意：Shadowrocket 的 sub:// 之后必须是**标准 base64**（保留 + / =）。
 */
export type ImportTargetId =
  | 'clash'
  | 'mihomo'
  | 'shadowrocket'
  | 'singbox'
  | 'surge'
  | 'loon'
  | 'v2rayng'

export interface ImportTarget {
  id: ImportTargetId
  label: string
}

export const IMPORT_TARGETS: readonly ImportTarget[] = [
  { id: 'clash', label: 'Clash / Mihomo' },
  { id: 'mihomo', label: 'Mihomo Party' },
  { id: 'shadowrocket', label: 'Shadowrocket' },
  { id: 'singbox', label: 'sing-box' },
  { id: 'surge', label: 'Surge' },
  { id: 'loon', label: 'Loon' },
  { id: 'v2rayng', label: 'v2rayNG' },
]

const IDS = new Set<string>(IMPORT_TARGETS.map((t) => t.id))
const MAX_NAME_LENGTH = 80

export function parseImportTarget(value: string | null | undefined): ImportTargetId | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return IDS.has(normalized) ? (normalized as ImportTargetId) : null
}

export function importTargetLabel(id: ImportTargetId): string {
  return IMPORT_TARGETS.find((t) => t.id === id)?.label ?? id
}

export function sanitizeName(name: string): string {
  return name.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_NAME_LENGTH)
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export interface ImportDeepLinkOptions {
  url: string
  name: string
}

function withShareLinkFormat(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    parsed.searchParams.set('format', 'b64')
    return parsed.toString()
  } catch {
    return rawUrl
  }
}

export function buildImportDeepLink(target: ImportTargetId, options: ImportDeepLinkOptions): string {
  const url = encodeURIComponent(options.url)
  const name = encodeURIComponent(sanitizeName(options.name))
  switch (target) {
    case 'clash':
      return `clash://install-config?url=${url}`
    case 'mihomo':
      return `mihomo://install-config?url=${url}&name=${name}`
    case 'shadowrocket':
      return `shadowrocket://add/sub://${toBase64(options.url)}?remark=${name}`
    case 'singbox':
      return `sing-box://import-remote-profile?url=${url}#${name}`
    case 'surge':
      return `surge://install-config?url=${url}`
    case 'loon':
      return `loon://import?url=${url}`
    case 'v2rayng':
      return `v2rayng://install-sub?url=${encodeURIComponent(withShareLinkFormat(options.url))}#${name}`
  }
}

/** 该导入目标对应的 /sub 输出形态（用于落地页说明与深链） */
export function targetToSubTarget(target: ImportTargetId): string {
  switch (target) {
    case 'clash':
    case 'mihomo':
      return 'mihomo'
    case 'singbox':
      return 'singbox'
    case 'surge':
      return 'surge'
    case 'loon':
      return 'loon'
    case 'v2rayng':
    case 'shadowrocket':
      return 'uri'
  }
}
