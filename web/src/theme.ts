/** 主题读写（深浅双主题），首屏脚本与运行时共用同一套键名与查询串。 */

export type ThemeName = 'dark' | 'light'

export const THEME_STORAGE_KEY = 'subfuse-theme'
export const THEME_ATTRIBUTE = 'data-theme'
export const DEFAULT_THEME: ThemeName = 'dark'
export const THEME_META_COLORS: Record<ThemeName, string> = {
  dark: '#111318',
  light: '#f0f4f9',
}

export function parseTheme(value: unknown): ThemeName | null {
  return value === 'dark' || value === 'light' ? value : null
}

export function persistTheme(theme: ThemeName): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // 隐私模式 / 禁用存储时，选择只在本页生效
  }
}

export function applyTheme(theme: ThemeName): void {
  document.documentElement.setAttribute(THEME_ATTRIBUTE, theme)
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_META_COLORS[theme])
}

export function getCurrentTheme(): ThemeName {
  return parseTheme(document.documentElement.getAttribute(THEME_ATTRIBUTE)) ?? DEFAULT_THEME
}

