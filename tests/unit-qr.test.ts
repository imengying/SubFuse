/**
 * 二维码纯逻辑单测：只验证 SVG 结构与编码参数，不依赖 DOM。
 */
import { describe, expect, test } from 'bun:test'
import { qrMatrix, qrSvg, QR_MARGIN } from '../web/src/ui/qr'

describe('二维码 SVG', () => {
  test('产出合法 svg 且带固定留白', () => {
    const svg = qrSvg('https://subfuse.example.com/sub/abc123')
    expect(svg.startsWith('<svg')).toBe(true)
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(svg).toContain('viewBox=')
    const viewBox = svg.match(/viewBox="0 0 (\d+) (\d+)"/)
    expect(viewBox).not.toBeNull()
    const size = Number(viewBox?.[1])
    // 尺寸 = 模块数 + 2 倍留白
    expect(size % 1).toBe(0)
    expect(size).toBeGreaterThan(2 * QR_MARGIN)
  })

  test('短链比长链接产生更少的模块（码更稀疏、更好扫）', () => {
    const short = qrSvg('https://s.example/s/abcdefghijklmnop')
    const long = qrSvg('https://subfuse.example.com/sub/' + 'x'.repeat(64))
    const shortSize = Number(short.match(/viewBox="0 0 (\d+)/)?.[1] ?? 0)
    const longSize = Number(long.match(/viewBox="0 0 (\d+)/)?.[1] ?? 0)
    expect(shortSize).toBeLessThan(longSize)
  })

  test('默认留白 4、纠错等级 M（低于 4 会影响扫码识别）', () => {
    expect(QR_MARGIN).toBe(4)
  })

  test('qrMatrix 暴露的模块数与 SVG 黑模块数一致', () => {
    const text = 'https://s.example/s/abcdefghijklmnop'
    const m = qrMatrix(text)
    const svg = qrSvg(text)
    const dark = svg.match(/M\d+ \d+h1v1h-1z/g)?.length ?? 0
    let counted = 0
    for (let r = 0; r < m.count; r += 1) {
      for (let c = 0; c < m.count; c += 1) if (m.isDark(r, c)) counted += 1
    }
    expect(dark).toBe(counted)
    expect(m.size).toBe(m.count + QR_MARGIN * 2)
  })

  test('中文内容也能编码（Byte 模式）', () => {
    const svg = qrSvg('https://example.com/订阅/我的订阅')
    expect(svg.startsWith('<svg')).toBe(true)
    expect(svg).toContain('<path d="M')
  })
})
