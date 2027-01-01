/**
 * `?target=` 的浏览器落地页（无脚本、自包含，防反射 XSS）。
 */
import { IMPORT_TARGETS, buildImportDeepLink, importTargetLabel, sanitizeName, type ImportTargetId } from './import-targets'

export interface ImportLandingOptions {
  appName: string
  link: string
  name: string
  target: ImportTargetId
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function buildImportLandingPage(options: ImportLandingOptions): string {
  const deepLink = (target: ImportTargetId): string =>
    escapeHtml(buildImportDeepLink(target, { url: options.link, name: options.name }))

  const appName = escapeHtml(options.appName.trim() || 'SubFuse')
  const subscriptionName = escapeHtml(sanitizeName(options.name) || '未命名订阅')
  const label = escapeHtml(importTargetLabel(options.target))
  const plainLink = escapeHtml(options.link)
  const others = IMPORT_TARGETS.filter((t) => t.id !== options.target)
    .map((t) => `        <li><a href="${deepLink(t.id)}">${escapeHtml(t.label)}</a></li>`)
    .join('\n')

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>在 ${label} 中打开订阅 · ${appName}</title>
<style>
:root {
  color-scheme: light dark;
  --bg: Canvas;
  --card: Canvas;
  --fg: CanvasText;
  --muted: GrayText;
  --line: color-mix(in srgb, CanvasText 16%, Canvas);
  --accent: CanvasText;
  --accent-fg: Canvas;
}
@supports (color: light-dark(#fff, #000)) {
  :root {
    --bg: light-dark(#f5f5f4, #0b0b0d);
    --card: light-dark(#ffffff, #17171a);
    --fg: light-dark(#18181b, #f4f4f5);
    --muted: light-dark(#6b7280, #a1a1aa);
    --line: light-dark(#e4e4e7, #2a2a2f);
    --accent: light-dark(#18181b, #f4f4f5);
    --accent-fg: light-dark(#fafafa, #18181b);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--bg);
  color: var(--fg);
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif;
  font-size: 15px;
  line-height: 1.6;
  -webkit-text-size-adjust: 100%;
}
main { width: 100%; max-width: 30rem; padding: 28px 24px; background: var(--card); border: 1px solid var(--line); border-radius: 16px; }
.brand { margin: 0 0 18px; font-size: 11px; letter-spacing: 0.16em; text-transform: uppercase; color: var(--muted); }
h1 { margin: 0 0 6px; font-size: 20px; line-height: 1.3; }
p { margin: 0 0 18px; color: var(--muted); font-size: 14px; }
.button {
  display: flex; align-items: center; justify-content: center; gap: 8px;
  min-height: 44px; padding: 10px 16px; border-radius: 10px;
  background: var(--accent); color: var(--accent-fg); text-decoration: none;
  font-weight: 600; font-size: 15px; border: 1px solid var(--accent);
}
.button:hover { opacity: 0.9; }
.hint { margin: 14px 0 0; padding: 10px 12px; border-radius: 10px; background: color-mix(in srgb, CanvasText 6%, Canvas); color: var(--muted); font-size: 13px; }
.link { margin-top: 16px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line); word-break: break-all; font-size: 12px; font-family: ui-monospace, monospace; }
ul { margin: 16px 0 0; padding: 0; list-style: none; display: grid; gap: 8px; }
ul a { display: block; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line); text-decoration: none; color: var(--fg); font-size: 14px; }
ul a:hover { border-color: var(--accent); }
details { margin-top: 16px; color: var(--muted); font-size: 13px; }
summary { cursor: pointer; }
</style>
</head>
<body>
<main>
  <p class="brand">${appName}</p>
  <h1>在 ${label} 中打开订阅</h1>
  <p>${subscriptionName}</p>
  <a class="button" href="${deepLink(options.target)}">打开 ${label}</a>
  <p class="hint">微信、QQ 等应用内浏览器可能拦截自定义协议；无法拉起时请复制下方链接手动导入。</p>
  <div class="link">${plainLink}</div>
  <details>
    <summary>其他客户端</summary>
    <ul>
${others}
    </ul>
  </details>
</main>
</body>
</html>`
}
