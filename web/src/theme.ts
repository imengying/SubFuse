/** 主题读写（深浅双主题），首屏脚本与运行时共用同一套键名与查询串。 */

export type ThemeName = 'dark' | 'light'

export const THEME_STORAGE_KEY = 'subfuse-theme'
export const THEME_ATTRIBUTE = 'data-theme'
export const DEFAULT_THEME: ThemeName = 'dark'
export const SYSTEM_THEME_QUERY = '(prefers-color-scheme: light)'
export const THEME_META_COLORS: Record<ThemeName, string> = {
  dark: '#0a0a0a',
  light: '#eef2f8',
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

/** 注入到 <head> 的同步脚本：首屏绘制前定好主题，防止闪白/闪黑 */
export const THEME_INIT_SCRIPT = `(function(){try{var t;try{t=window.localStorage.getItem(${JSON.stringify(
  THEME_STORAGE_KEY,
)});}catch(e){}if(t!=='light'&&t!=='dark'){t=${JSON.stringify(DEFAULT_THEME)};try{if(window.matchMedia(${JSON.stringify(
  SYSTEM_THEME_QUERY,
)}).matches)t='light';}catch(e){}}var d=document.documentElement;d.setAttribute(${JSON.stringify(
  THEME_ATTRIBUTE,
)},t);var m=document.querySelector('meta[name="theme-color"]');if(m)m.setAttribute('content',t==='light'?${JSON.stringify(
  THEME_META_COLORS.light,
)}:${JSON.stringify(THEME_META_COLORS.dark)});}catch(e){}})();`
