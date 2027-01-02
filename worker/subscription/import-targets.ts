/**
 * 一键导入客户端深链表。
 * 注意：Shadowrocket 的 sub:// 之后必须是**标准 base64**（保留 + / =）。
 */
export type ImportTargetId =
  | 'clash'
  | 'mihomo'
  | 'shadowrocket'
  | 'singbox'
  | 'surge'
  | 'loon'

export interface ImportTarget {
  id: ImportTargetId
  label: string
}

export const IMPORT_TARGETS: readonly ImportTarget[] = [
  { id: 'clash', label: 'Clash / Mihomo' },
  { id: 'mihomo', label: 'Mihomo Party' },
  { id: 'singbox', label: 'sing-box' },
  { id: 'surge', label: 'Surge' },
  { id: 'loon', label: 'Loon' },
  { id: 'shadowrocket', label: 'Shadowrocket' },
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
  }
}

/** 该导入目标对应的订阅输出格式 */
export function targetToSubTarget(target: ImportTargetId): string {
  switch (target) {
    case 'clash':
    case 'mihomo':
    case 'shadowrocket':
      return 'mihomo'
    case 'singbox':
      return 'singbox'
    case 'surge':
      return 'surge'
    case 'loon':
      return 'loon'
  }
}
