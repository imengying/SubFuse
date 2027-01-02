/**
 * `?target=` 的浏览器落地页（无脚本、自包含，防反射 XSS）。
 */
import { IMPORT_TARGETS, buildImportDeepLink, importTargetLabel, sanitizeName, targetToSubTarget, type ImportTargetId } from './import-targets'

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

function linkForTarget(baseLink: string, target: ImportTargetId): string {
  try {
    const url = new URL(baseLink)
    url.searchParams.set('target', targetToSubTarget(target))
    return url.toString()
  } catch {
    return baseLink
  }
}

export function buildImportLandingPage(options: ImportLandingOptions): string {
  const deepLink = (target: ImportTargetId): string =>
    escapeHtml(buildImportDeepLink(target, { url: linkForTarget(options.link, target), name: options.name }))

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
  --bg: #f0f4f9;
  --card: #ffffff;
  --well: #f8fafd;
  --fg: #1f1f1f;
  --muted: #5f6368;
  --line: #dce2ec;
  --primary: #0b57d0;
  --on-primary: #ffffff;
  --tonal: #d3e3fd;
  --on-tonal: #041e49;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111318;
    --card: #1b1e25;
    --well: #151820;
    --fg: #e3e3e3;
    --muted: #a8adb3;
    --line: #303540;
    --primary: #a8c7fa;
    --on-primary: #062e6f;
    --tonal: #004a77;
    --on-tonal: #c2e7ff;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
  background: var(--bg);
  color: var(--fg);
  font-family: "Google Sans Text", "Roboto", ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
  font-size: 15px;
  line-height: 1.55;
  -webkit-text-size-adjust: 100%;
}
main {
  width: 100%;
  max-width: 28rem;
  padding: 28px 24px;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 28px;
}
.brand {
  display: inline-block;
  margin: 0 0 16px;
  padding: 4px 12px;
  border-radius: 9999px;
  background: var(--tonal);
  color: var(--on-tonal);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
}
h1 { margin: 0 0 4px; font-size: 22px; font-weight: 500; line-height: 1.3; letter-spacing: -0.01em; }
p { margin: 0 0 20px; color: var(--muted); font-size: 14px; }
.button {
  display: flex; align-items: center; justify-content: center; gap: 8px;
  min-height: 44px; padding: 10px 20px; border-radius: 9999px;
  background: var(--primary); color: var(--on-primary); text-decoration: none;
  font-weight: 500; font-size: 15px;
}
.button:hover { opacity: 0.92; }
.hint {
  margin: 14px 0 0; padding: 10px 14px; border-radius: 12px;
  background: var(--well); border: 1px solid var(--line);
  color: var(--muted); font-size: 13px;
}
.link {
  margin-top: 14px; padding: 10px 14px; border-radius: 12px;
  border: 1px solid var(--line); background: var(--well);
  word-break: break-all; font-size: 12px; user-select: all;
  font-family: "Roboto Mono", ui-monospace, monospace;
}
details { margin-top: 18px; color: var(--muted); font-size: 13px; }
summary { cursor: pointer; font-weight: 500; color: var(--fg); }
ul {
  margin: 12px 0 0; padding: 0; list-style: none;
  border-radius: 14px; border: 1px solid var(--line); background: var(--well); overflow: hidden;
}
ul li { border-bottom: 1px solid var(--line); }
ul li:last-child { border-bottom: 0; }
ul a {
  display: block; padding: 11px 14px;
  text-decoration: none; color: var(--fg); font-size: 14px; font-weight: 500;
}
ul a:hover { background: color-mix(in srgb, var(--primary) 8%, transparent); color: var(--primary); }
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
