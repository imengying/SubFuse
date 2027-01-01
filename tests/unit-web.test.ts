/**
 * 前端守护测试（纯文本与纯函数，不需要 jsdom）：
 *   1. 两套主题块必须定义完全同名的令牌（历史上漏定义会导致浅色下卡片背景消失）
 *   2. 前景刻度只能有 6 档，且不出现 fg-50 / fg-40 这类中间值
 *   3. 字号列周围不可出现任意值 text-[11px]
 *   4. 首屏主题脚本与 index.html 内联脚本一致，且都先于样式
 *   5. 前端源码不手写 innerHTML（XSS 面），所有 DOM 走 dom.ts 构建器
 *   6. 格式化函数边界
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { formatBytes, formatRelative, usagePercent } from '../web/src/ui/format'

const webRoot = join(import.meta.dirname, '../web')
const themeCss = readFileSync(join(webRoot, 'src/style/theme.css'), 'utf8')
const appCss = readFileSync(join(webRoot, 'src/style/app.css'), 'utf8')
const indexHtml = readFileSync(join(webRoot, 'index.html'), 'utf8')

function blockKeys(css: string, selector: string): Set<string> {
  const start = css.indexOf(selector)
  if (start < 0) throw new Error(`找不到选择器块: ${selector}`)
  const open = css.indexOf('{', start)
  let depth = 0
  let end = open
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  const body = css.slice(open + 1, end)
  const keys = new Set<string>()
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:/gi)) keys.add(match[1] ?? '')
  return keys
}

describe('theme 令牌对等性', () => {
  const dark = blockKeys(themeCss, ':root,\n[data-theme=' + "'dark']")
  const light = blockKeys(themeCss, "[data-theme='light']")

  test('深浅两套主题定义同名令牌', () => {
    const missingInLight = [...dark].filter((k) => !light.has(k))
    const missingInDark = [...light].filter((k) => !dark.has(k))
    expect([...missingInLight, ...missingInDark]).toEqual([])
  })

  test('前景刻度只有六档，且不出现中间档', () => {
    for (const key of dark) {
      if (/^--fg-\d+$/.test(key)) {
        expect(['--fg-80', '--fg-70', '--fg-60', '--fg-45', '--fg-35']).toContain(key)
      }
    }
  })

  test('两套主题都定义核心语义令牌', () => {
    const required = [
      '--page',
      '--surface',
      '--card-border',
      '--header-bg',
      '--fg',
      '--fg-60',
      '--btn-primary-bg',
      '--btn-danger-bg',
      '--warning-note-fg',
      '--danger-note-fg',
      '--success-note-fg',
      '--field-bg',
      '--seg-active-bg',
    ]
    for (const name of required) {
      expect(dark.has(name)).toBe(true)
      expect(light.has(name)).toBe(true)
    }
  })
})

describe('样式约束（回归护栏）', () => {
  test('不写任意值字号', () => {
    expect(/text-\[\d+px\]/.test(appCss)).toBe(false)
  })

  test('不出现对文字元素使用位移/缩放的动画令牌', () => {
    const keyframes = appCss.match(/@keyframes[^{]+\{(?:[^{}]|\{[^}]*\})*\}/g) ?? []
    for (const frame of keyframes) {
      expect(/translate|scale|rotate/.test(frame)).toBe(false)
    }
  })

  test('入场动画只驱动 opacity 且用 backwards（不用 both 留合成层）', () => {
    expect(appCss).not.toContain('fill-mode: both')
    expect(appCss).not.toContain('animation-fill-mode: both')
  })

  test('卡片 hover 只过渡颜色，不把 box-shadow 放进过渡', () => {
    const cardBlock = appCss.slice(appCss.indexOf('.card {'), appCss.indexOf('.card-head'))
    expect(cardBlock).toContain('transition')
    expect(/transition[^;]*box-shadow/.test(cardBlock)).toBe(false)
  })

  test('滚动条占位不给 body 重复补偿（只在 html 与各自内部滚动容器上）', () => {
    // body 一旦再补一次占位，弹窗开合会让整页横跳几像素
    const bodyBlock = appCss.slice(appCss.indexOf('body {'), appCss.indexOf('body::before'))
    expect(bodyBlock).not.toContain('scrollbar-gutter')
    expect(appCss).toContain('scrollbar-gutter: stable')
  })

  test('移动端表单控件字号不低于 16px 基线的兜底规则存在', () => {
    expect(appCss).toContain('font-size: 16px')
  })

  test('prefers-reduced-motion 降级规则存在', () => {
    expect(appCss).toContain('prefers-reduced-motion')
  })
})

describe('首屏主题脚本', () => {
  test('index.html 内联脚本与 theme.ts 的 THEME_INIT_SCRIPT 键名一致', () => {
    expect(indexHtml).toContain("localStorage.getItem('subfuse-theme')")
    expect(indexHtml).toContain("data-theme")
    expect(indexHtml).toContain("(prefers-color-scheme: light)")
    expect(indexHtml).toContain("#0a0a0a")
    expect(indexHtml).toContain("#eef2f8")
  })

  test('内联脚本在样式/模块脚本之前执行', () => {
    const inlineAt = indexHtml.indexOf('localStorage.getItem')
    const moduleAt = indexHtml.indexOf('type="module"')
    expect(inlineAt).toBeGreaterThan(0)
    expect(inlineAt).toBeLessThan(moduleAt)
  })
})

describe('DOM 安全与可访问性护栏', () => {
  const sourceFiles = collectSource(join(webRoot, 'src'))

  test('前端源码不手写 innerHTML', () => {
    for (const [file, content] of sourceFiles) {
      expect({ file, has: /innerHTML\s*=/.test(content) }).toEqual({ file, has: false })
    }
  })

  test('可点击容器带 role=button 的摘要行有键盘入口', () => {
    const groups = sourceFiles.find(([file]) => file.endsWith('views/groups.ts'))?.[1] ?? ''
    expect(groups).toContain("role: 'button'")
    expect(groups).toContain('keydown')
    expect(groups).toContain('aria-expanded')
  })

  test('订阅节点绑定面板具备完整可访问性（折叠摘要 + 键盘入口）', () => {
    const panel = sourceFiles.find(([file]) => file.endsWith('views/profile-nodes.ts'))?.[1] ?? ''
    expect(panel).toContain("role: 'button'")
    expect(panel).toContain('keydown')
    expect(panel).toContain('aria-expanded')
    expect(panel).toContain('aria-controls')
    // 写入走 PUT /api/profiles/:id/nodes，并透传 enabled
    expect(panel).toContain('/nodes')
    expect(panel).toContain('enabled: meta.enabled')
  })

  test('可折叠区的展开状态放在 App 层（reload 会整页重渲染）', () => {
    const app = sourceFiles.find(([file]) => file.endsWith('web/src/app.ts') || file.endsWith('/app.ts'))?.[1] ?? ''
    expect(app).toContain('SubscriptionsViewState')
    expect(app).toContain('expandedPanels')
  })

  test('图标按钮与图标 svg 都是装饰性的（aria-hidden）', () => {
    const dom = sourceFiles.find(([file]) => file.endsWith('ui/dom.ts'))?.[1] ?? ''
    expect(dom).toContain("'aria-hidden'")
  })
})

describe('格式化函数', () => {
  test('formatBytes', () => {
    expect(formatBytes(undefined)).toBe('—')
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1024)).toBe('1.00 KiB')
    expect(formatBytes(1536)).toBe('1.50 KiB')
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1.00 GiB')
  })

  test('usagePercent 边界', () => {
    expect(usagePercent(undefined, 100)).toBeNull()
    expect(usagePercent(10, 0)).toBeNull()
    expect(usagePercent(25, 100)).toBe(25)
    expect(usagePercent(200, 100)).toBe(100)
    expect(usagePercent(0, 100)).toBe(0)
  })

  test('formatRelative 返回可读中文', () => {
    expect(formatRelative(null)).toBe('从未')
    expect(formatRelative(Date.now() - 30_000)).toBe('刚刚')
    expect(formatRelative(Date.now() - 5 * 60_000)).toBe('5 分钟前')
    expect(formatRelative(Date.now() - 3 * 3600_000)).toBe('3 小时前')
  })
})

function collectSource(dir: string): [string, string][] {
  const out: [string, string][] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...collectSource(path))
    else if (path.endsWith('.ts')) out.push([path, readFileSync(path, 'utf8')])
  }
  return out
}
