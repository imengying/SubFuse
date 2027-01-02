import { describe, expect, test } from 'bun:test'
import { parseUserinfo, serializeUserinfo, aggregateUserinfo, buildSubscriptionHeaders } from '../worker/subscription/headers'
import { detectTargetFromUa, isBrowserUa } from '../worker/subscription/ua'
import {
  buildImportDeepLink,
  parseImportTarget,
  sanitizeName,
  targetToSubTarget,
} from '../worker/subscription/import-targets'
import { buildImportLandingPage } from '../worker/subscription/import-landing'

describe('subscription headers', () => {
  test('parses userinfo with seconds and millis expire', () => {
    const info = parseUserinfo('upload=100; download=200; total=1000; expire=1893456000')
    expect(info.upload).toBe(100)
    expect(info.download).toBe(200)
    expect(info.total).toBe(1000)
    expect(info.expire).toBe(1893456000)

    const millis = parseUserinfo('expire=1893456000000')
    expect(millis.expire).toBe(1893456000)
  })

  test('parses userinfo with mixed case, commas, scientific notation, date expire, and negative clamp', () => {
    const mixed = parseUserinfo('Upload=1.5; Download=2.4e3; Total=1.073741824E10; Expire=2027-01-27')
    expect(mixed).toEqual({
      upload: 1,
      download: 2400,
      total: 10737418240,
      expire: Math.floor(Date.parse('2027-01-27T00:00:00Z') / 1000),
    })

    const comma = parseUserinfo('upload=-50, download="200", total=99999999999999999999, expire=2027-01-27 19:56:00')
    expect(comma.upload).toBe(0)
    expect(comma.download).toBe(200)
    expect(comma.total).toBe(Number.MAX_SAFE_INTEGER)
    expect(comma.expire).toBe(Math.floor(Date.parse('2027-01-27T19:56:00Z') / 1000))

    const junk = parseUserinfo('upload=bad; download=; total=100; expire=null; other=1')
    expect(junk).toEqual({ total: 100 })

    const zeroExpire = parseUserinfo('upload=0; download=0; total=500; expire=0')
    expect(zeroExpire).toEqual({ upload: 0, download: 0, total: 500, expire: 0 })
  })

  test('serializes and aggregates', () => {
    expect(serializeUserinfo({ upload: 1, total: 10 })).toBe('upload=1; total=10')
    const agg = aggregateUserinfo([
      { upload: 1, download: 2, total: 10, expire: 100 },
      { upload: 3, download: 4, total: 20, expire: 200 },
    ])
    expect(agg.upload).toBe(4)
    expect(agg.download).toBe(6)
    expect(agg.total).toBe(30)
    expect(agg.expire).toBe(200)
  })

  test('builds standard subscription headers', () => {
    const h = buildSubscriptionHeaders({
      contentType: 'text/yaml; charset=utf-8',
      fileName: '我的订阅',
      updateIntervalSeconds: 6 * 3600,
      userinfo: { total: 100 },
      etag: 'W/"abc"',
    })
    expect(h.get('content-type')).toBe('text/yaml; charset=utf-8')
    expect(h.get('profile-update-interval')).toBe('6')
    expect(h.get('profile-title')).toStartWith('base64:')
    expect(h.get('subscription-userinfo')).toBe('total=100')
    expect(h.get('x-robots-tag')).toBe('noindex')
    expect(h.get('etag')).toBe('W/"abc"')
    expect(h.get('content-disposition')).toContain("filename*=UTF-8''")
  })
})

describe('client UA detection', () => {
  test('detects targets', () => {
    expect(detectTargetFromUa('clash-verge/1.0')).toBe('mihomo')
    expect(detectTargetFromUa('FlClash/0.8')).toBe('mihomo')
    expect(detectTargetFromUa('Egern/2.0')).toBe('mihomo')
    expect(detectTargetFromUa('sing-box 1.14.0')).toBe('singbox')
    expect(detectTargetFromUa('Karing/1.1')).toBe('singbox')
    expect(detectTargetFromUa('Hiddify/2.0')).toBe('singbox')
    expect(detectTargetFromUa('Surge iOS/3000')).toBe('surge')
    expect(detectTargetFromUa('Loon/2.0')).toBe('loon')
    expect(detectTargetFromUa('Quantumult%20X/1.5.5')).toBe('quanx')
    expect(detectTargetFromUa('Shadowrocket/2000')).toBe('v2ray')
    expect(detectTargetFromUa('v2rayN/7.14.0')).toBe('v2ray')
    expect(detectTargetFromUa('v2rayNG/1.9.0')).toBe('v2ray')
    expect(detectTargetFromUa('V2Box/5.0')).toBe('v2ray')
    expect(detectTargetFromUa('Streisand/1.6')).toBe('v2ray')
    expect(detectTargetFromUa('curl/8.0')).toBeNull()
  })

  test('browser detection and query parsing', () => {
    expect(isBrowserUa('Mozilla/5.0 (iPhone) Safari/604.1')).toBe(true)
    expect(isBrowserUa('clash-verge/1.0')).toBe(false)
  })
})

describe('import targets', () => {
  test('parses known tools and rejects unknown', () => {
    expect(parseImportTarget('clash')).toBe('clash')
    expect(parseImportTarget(' MI HOMO ')).toBe(null)
    expect(parseImportTarget('mihomo')).toBe('mihomo')
    expect(parseImportTarget('nope')).toBeNull()
  })

  test('shadowrocket deep link uses standard base64', () => {
    const link = buildImportDeepLink('shadowrocket', { url: 'https://example.com/x', name: '名字' })
    expect(link).toContain('shadowrocket://add/sub://')
    expect(link).toContain('?remark=')
    const b64 = link.slice('shadowrocket://add/sub://'.length, link.indexOf('?remark='))
    expect(b64).not.toContain('-')
    expect(b64).not.toContain('_')
  })

  test('sanitizeName strips CRLF and truncates', () => {
    expect(sanitizeName('a\r\nb')).toBe('a b')
    expect(sanitizeName('x'.repeat(200)).length).toBe(80)
  })

  test('v2rayng and quanx deep links are well-formed', () => {
    const v2 = buildImportDeepLink('v2rayng', { url: 'https://example.com/x?target=v2ray', name: '主力' })
    expect(v2).toStartWith('v2rayng://install-sub?url=')
    expect(v2).toContain('&name=')

    const qx = buildImportDeepLink('quanx', { url: 'https://example.com/x?target=quanx', name: '主力,A' })
    expect(qx).toStartWith('quantumult-x:///add-resource?remote-resource=')
    const decoded = JSON.parse(decodeURIComponent(qx.split('remote-resource=')[1]))
    expect(decoded.server_remote).toEqual(['https://example.com/x?target=quanx, tag=主力，A'])
  })

  test('targetToSubTarget maps correctly', () => {
    expect(targetToSubTarget('shadowrocket')).toBe('v2ray')
    expect(targetToSubTarget('v2rayng')).toBe('v2ray')
    expect(targetToSubTarget('quanx')).toBe('quanx')
    expect(targetToSubTarget('clash')).toBe('mihomo')
    expect(targetToSubTarget('singbox')).toBe('singbox')
  })

  test('landing page escapes html and includes deep link', () => {
    const html = buildImportLandingPage({
      appName: 'SubFuse',
      link: 'https://example.com/t?target=mihomo&a=1',
      name: '<script>alert(1)</script>',
      target: 'mihomo',
    })
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('mihomo://install-config?url=')
    expect(html).toContain('&amp;a=1')
    expect(html).toContain('target%3Dquanx')
    expect(html).toContain('target%3Dv2ray')
    expect(html).toContain('name="robots" content="noindex"')
  })
})
