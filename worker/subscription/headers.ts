/**
 * 订阅响应头：Profile-Title / Profile-Update-Interval / Content-Disposition /
 * Subscription-Userinfo / X-Robots-Tag / ETag / 304。
 */

export interface SubscriptionUserinfo {
  upload?: number
  download?: number
  total?: number
  expire?: number
}

export function parseUserinfo(header: string | null | undefined): SubscriptionUserinfo {
  const info: SubscriptionUserinfo = {}
  if (!header) return info
  for (const part of header.split(/[;,]/)) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim().toLowerCase()
    const rawValue = part.slice(eq + 1).trim()
    if (!rawValue) continue
    const value = decodeURIComponentSafe(rawValue).replace(/^["']|["']$/g, '').trim()
    if (!value) continue

    if (key === 'expire') {
      const numeric = parseNonNegativeInt(value)
      const parsed = numeric !== undefined ? normalizeExpire(numeric) ?? numeric : parseExpireDate(value)
      if (parsed !== undefined) info.expire = parsed
    } else if (key === 'upload' || key === 'download' || key === 'total') {
      const bytes = parseTrafficBytes(value)
      if (bytes !== undefined) info[key] = bytes
    }
  }
  return info
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function parseNonNegativeInt(value: string): number | undefined {
  if (!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) return undefined
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return undefined
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER)
}

function parseTrafficBytes(value: string): number | undefined {
  if (!/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) return undefined
  if (n <= 0) return 0
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER)
}

const MIN_EXPIRE_S = 946684800
const MAX_EXPIRE_S = 253402300799

function normalizeExpire(value: number): number | undefined {
  const n = Math.floor(value)
  if (n > MIN_EXPIRE_S && n <= MAX_EXPIRE_S) return n
  if (n > MIN_EXPIRE_S * 1000 && n <= MAX_EXPIRE_S * 1000) return Math.floor(n / 1000)
  return undefined
}

function parseExpireDate(value: string): number | undefined {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(value)
  if (!m) return undefined
  const [, y, mo, d, hh = '00', mm = '00', ss = '00', tz = 'Z'] = m
  const iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:${ss.padStart(2, '0')}${tz.toUpperCase()}`
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return undefined
  return normalizeExpire(Math.floor(ms / 1000))
}

export function serializeUserinfo(info: SubscriptionUserinfo): string | null {
  const parts: string[] = []
  if (info.upload !== undefined) parts.push(`upload=${info.upload}`)
  if (info.download !== undefined) parts.push(`download=${info.download}`)
  if (info.total !== undefined) parts.push(`total=${info.total}`)
  if (info.expire !== undefined) parts.push(`expire=${info.expire}`)
  return parts.length > 0 ? parts.join('; ') : null
}

export function aggregateUserinfo(list: SubscriptionUserinfo[]): SubscriptionUserinfo {
  let upload = 0
  let download = 0
  let total = 0
  let expire = 0
  let hasUpload = false
  let hasTotal = false
  let hasExpire = false
  for (const info of list) {
    if (info.upload !== undefined) {
      upload += info.upload
      hasUpload = true
    }
    if (info.download !== undefined) {
      download += info.download
      hasUpload = true
    }
    if (info.total !== undefined) {
      total += info.total
      hasTotal = true
    }
    if (info.expire !== undefined) {
      expire = Math.max(expire, info.expire)
      hasExpire = true
    }
  }
  return {
    upload: hasUpload ? upload : undefined,
    download: hasUpload ? download : undefined,
    total: hasTotal ? total : undefined,
    expire: hasExpire ? expire : undefined,
  }
}

function normalizeFileNameBase(name: string): string {
  return (
    String(name || 'config')
      .trim()
      .replace(/[\r\n"]/g, '')
      .replace(/\.(?:ya?ml)$/i, '')
      .slice(0, 80) || 'config'
  )
}

function normalizeAsciiFileName(name: string): string {
  return (
    name
      .replace(/[^\x20-\x7E]+/g, '')
      .replace(/[<>:"/\\|?*]+/g, '')
      .trim()
      .replace(/\s+/g, '_')
      .slice(0, 60) || 'config'
  )
}

function buildContentDisposition(name: string, suffix = ''): string {
  const base = `${normalizeFileNameBase(name)}${suffix}`
  const ascii = normalizeAsciiFileName(base)
  const encoded = encodeURIComponent(base)
  if (ascii === base) {
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
  }
  return `attachment; filename*=UTF-8''${encoded}`
}

export interface ResponseHeaderOptions {
  contentType: string
  fileName?: string
  fileNameSuffix?: string
  updateIntervalSeconds?: number | null
  userinfo?: SubscriptionUserinfo | null
  cacheControl?: string
  etag?: string | null
}

export function buildSubscriptionHeaders(options: ResponseHeaderOptions): Headers {
  const headers = new Headers()
  headers.set('content-type', options.contentType)
  headers.set('content-disposition', buildContentDisposition(options.fileName ?? 'config', options.fileNameSuffix ?? ''))
  headers.set('cache-control', options.cacheControl ?? 'no-cache')
  headers.set('x-robots-tag', 'noindex')
  headers.set('x-content-type-options', 'nosniff')
  if (typeof options.updateIntervalSeconds === 'number' && Number.isFinite(options.updateIntervalSeconds)) {
    headers.set('profile-update-interval', String(Math.max(1, Math.ceil(options.updateIntervalSeconds / 3600))))
  }
  if (options.fileName) {
    headers.set('profile-title', encodeProfileTitle(options.fileName))
  }
  if (options.userinfo) {
    const serialized = serializeUserinfo(options.userinfo)
    if (serialized) headers.set('subscription-userinfo', serialized)
  }
  if (options.etag) headers.set('etag', options.etag)
  return headers
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim()
}

/** Clash 生态约定：非 ASCII 标题用 `base64:<utf8-b64>`，ASCII 直接放明文 */
export function encodeProfileTitle(value: string): string {
  const clean = sanitizeHeaderValue(value)
  if (/^[\x20-\x7E]+$/.test(clean)) return clean
  const bytes = new TextEncoder().encode(clean)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return `base64:${btoa(binary)}`
}
