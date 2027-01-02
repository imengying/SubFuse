/**
 * 按 User-Agent 自动识别客户端格式（可被 ?target= 显式覆盖）。
 */

export const DEFAULT_SUBSCRIPTION_TARGET = 'mihomo'

export function detectTargetFromUa(ua: string | null | undefined): string | null {
  const lower = (ua ?? '').toLowerCase()
  if (!lower) return null
  if (
    lower.includes('sing-box') ||
    lower.includes('sfa/') ||
    lower.includes('sfi/') ||
    lower.includes('sfm/') ||
    lower.includes('sft/') ||
    lower.includes('nekobox') ||
    lower.includes('hiddify') ||
    lower.includes('karing')
  ) {
    return 'singbox'
  }
  if (
    lower.includes('clash') ||
    lower.includes('mihomo') ||
    lower.includes('stash') ||
    lower.includes('flclash') ||
    lower.includes('nyanpasu') ||
    lower.includes('egern')
  ) {
    return 'mihomo'
  }
  if (lower.includes('surge')) return 'surge'
  if (lower.includes('loon')) return 'loon'
  if (lower.includes('quantumult')) return 'quanx'
  if (
    lower.includes('shadowrocket') ||
    lower.includes('v2rayn') ||
    lower.includes('v2rayng') ||
    lower.includes('v2box') ||
    lower.includes('streisand') ||
    lower.includes('foxray') ||
    lower.includes('nekoray') ||
    lower.includes('passwall') ||
    lower.includes('v2raya')
  ) {
    return 'v2ray'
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
