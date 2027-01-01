/**
 * 按 User-Agent 识别客户端（可被 ?target= 覆盖）。
 * 返回 Target 字符串，与 Rust capability.rs 的解析口径一致。
 */

export function detectTargetFromUa(ua: string | null | undefined): string | null {
  const lower = (ua ?? '').toLowerCase()
  if (!lower) return null
  if (lower.includes('sing-box')) return 'singbox'
  if (lower.includes('clash') || lower.includes('mihomo') || lower.includes('stash')) return 'mihomo'
  if (lower.includes('surge')) return 'surge'
  if (lower.includes('loon')) return 'loon'
  if (lower.includes('shadowrocket') || lower.includes('v2rayng') || lower.includes('hiddify') || lower.includes('v2rayn')) {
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

export function parseSbVer(value: string | null): '1.11' | '1.12' | null {
  if (value === '1.11' || value === '1.12') return value
  return null
}
