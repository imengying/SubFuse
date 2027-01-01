/**
 * 二维码的 DOM 部分：把编码结果变成可保存的 PNG、可插入 DOM 的 `<svg>` 元素。
 * 与 `qr.ts` 分开：根 tsconfig 不含 DOM lib，纯逻辑要给集成测试直接引入。
 */
import { qrMatrix, qrSvg, type QrOptions } from './qr'

/** 生成 PNG data URL（用于「保存二维码」——直接给 `<a download>` 一个 href） */
export function qrDataUrl(text: string, options: QrOptions & { cellSize?: number } = {}): string {
  const cellSize = options.cellSize ?? 8
  const m = qrMatrix(text, options)
  const size = m.size * cellSize
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, size, size)
  ctx.fillStyle = '#000000'
  for (let row = 0; row < m.count; row += 1) {
    for (let col = 0; col < m.count; col += 1) {
      if (!m.isDark(row, col)) continue
      ctx.fillRect((col + m.margin) * cellSize, (row + m.margin) * cellSize, cellSize, cellSize)
    }
  }
  return canvas.toDataURL('image/png')
}

/** 把 SVG 字符串转成 `<svg>` 元素（走 DOMParser，不碰 innerHTML） */
export function qrSvgElement(text: string, options: QrOptions = {}): SVGElement {
  const parsed = new DOMParser().parseFromString(qrSvg(text, options), 'image/svg+xml')
  const root = parsed.documentElement
  if (root.tagName.toLowerCase() !== 'svg') throw new Error('二维码 SVG 解析失败')
  return document.importNode(root, true) as unknown as SVGElement
}
