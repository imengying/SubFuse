/**
 * 二维码编码（纯逻辑，不碰 DOM）。
 *
 * 用 `qrcode-generator`（MIT，gzip 后约 11 KB）而不是自己写编码器：
 * QR 编码（Reed-Solomon 纠错、掩码选择、版本容量表）细节极多，自研必出错。
 *
 * DOM 相关部分（转 PNG data URL、字符串转 `<svg>` 元素）在 `qr-dom.ts`。
 * 拆开的原因：根 `tsconfig.json` 不含 DOM lib，纯逻辑放这里才能被集成测试直接引入。
 */
import qrcode from 'qrcode-generator'

export interface QrOptions {
  /** 纠错等级：L/M/Q/H。链接类内容用 M 足够，H 会让码变密 */
  level?: 'L' | 'M' | 'Q' | 'H'
  /** 留白模块数，默认 4（低于 4 部分扫码器识别不了） */
  margin?: number
}

export const QR_MARGIN = 4

/** 模块矩阵：`size` 含留白，坐标 (row, col) 已归一化到 0..size-1 */
export interface QrMatrix {
  size: number
  count: number
  margin: number
  isDark(row: number, col: number): boolean
}

/** 把文本编码成模块矩阵（不做任何渲染） */
export function qrMatrix(text: string, options: QrOptions = {}): QrMatrix {
  const qr = qrcode(0, options.level ?? 'M')
  qr.addData(text)
  qr.make()
  const count = qr.getModuleCount()
  const margin = options.margin ?? QR_MARGIN
  return {
    size: count + margin * 2,
    count,
    margin,
    isDark: (row, col) => qr.isDark(row, col),
  }
}

/** 生成内联 SVG 字符串（无外部请求、可无损缩放） */
export function qrSvg(text: string, options: QrOptions = {}): string {
  const m = qrMatrix(text, options)
  const parts: string[] = []
  for (let row = 0; row < m.count; row += 1) {
    for (let col = 0; col < m.count; col += 1) {
      if (!m.isDark(row, col)) continue
      parts.push(`M${col + m.margin} ${row + m.margin}h1v1h-1z`)
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${m.size} ${m.size}" shape-rendering="crispEdges" role="img" aria-label="订阅二维码">` +
    `<rect width="${m.size}" height="${m.size}" fill="#ffffff"/>` +
    `<path d="${parts.join('')}" fill="#000000"/>` +
    `</svg>`
  )
}
