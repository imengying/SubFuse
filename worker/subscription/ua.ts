/**
 * 按 User-Agent 自动识别客户端格式（可被 ?target= 显式覆盖）。
 */

export const DEFAULT_SUBSCRIPTION_TARGET = 'mihomo'

export function detectTargetFromUa(ua: string | null | undefined): string | null {
  const lower = (ua ?? '').toLowerCase()
  if (!lower) return null
  if (lower.includes('sing-box') || lower.includes('sfa/') || lower.includes('sfi/') || lower.includes('nekobox')) {
    return 'singbox'
  }
  if (lower.includes('clash') || lower.includes('mihomo') || lower.includes('stash') || lower.includes('flclash')) {
    return 'mihomo'
  }
  if (lower.includes('surge')) return 'surge'
  if (lower.includes('loon')) return 'loon'
  if (
    lower.includes('shadowrocket') ||
    lower.includes('v2rayng') ||
    lower.includes('hiddify') ||
    lower.includes('v2rayn') ||
    lower.includes('quantumult') ||
    lower.includes('streisand') ||
    lower.includes('v2box') ||
    lower.includes('nekoray')
  ) {
    return 'uri'
  }
  return null
}

/** 请求是否来自浏览器（用于 /import/:token 决定返回落地页还是 302） */
export function isBrowserUa(ua: string | null | undefined): boolean {
  const lower = (ua ?? '').toLowerCase()
  if (!lower) return false
  return lower.includes('mozilla/') || lower.includes('chrome/') || lower.includes('safari/')
    || lower.includes('firefox/') || lower.includes('edge/') || lower.includes('opera/')
}

export function parseMode(value: string | null): 'full' | 'nodes' | null {
  if (value === 'full' || value === 'nodes') return value
  return null
}
