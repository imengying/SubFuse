import { describe, expect, test } from 'bun:test'
import { parseUserinfo, serializeUserinfo, aggregateUserinfo, buildSubscriptionHeaders } from '../worker/subscription/headers'
import { detectTargetFromUa, isBrowserUa, parseMode, parseSbVer } from '../worker/subscription/ua'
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
    expect(detectTargetFromUa('sing-box 1.12.0')).toBe('singbox')
    expect(detectTargetFromUa('Surge iOS/3000')).toBe('surge')
    expect(detectTargetFromUa('Loon/2.0')).toBe('loon')
    expect(detectTargetFromUa('Shadowrocket/2000')).toBe('uri')
    expect(detectTargetFromUa('curl/8.0')).toBeNull()
  })

  test('browser detection and query parsing', () => {
    expect(isBrowserUa('Mozilla/5.0 (iPhone) Safari/604.1')).toBe(true)
    expect(isBrowserUa('clash-verge/1.0')).toBe(false)
    expect(parseMode('nodes')).toBe('nodes')
    expect(parseMode('bad')).toBeNull()
    expect(parseSbVer('1.11')).toBe('1.11')
    expect(parseSbVer('2')).toBeNull()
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
    const link = buildImportDeepLink('shadowrocket', { url: 'https://example.com/sub/x', name: '名字' })
    expect(link).toContain('shadowrocket://add/sub://')
    expect(link).toContain('?remark=')
    const b64 = link.slice('shadowrocket://add/sub://'.length, link.indexOf('?remark='))
    expect(b64).not.toContain('-')
    expect(b64).not.toContain('_')
  })

  test('v2rayng deep link forces format=b64', () => {
    const link = buildImportDeepLink('v2rayng', { url: 'https://example.com/sub/x', name: 'n' })
    expect(decodeURIComponent(link)).toContain('format=b64')
  })

  test('sanitizeName strips CRLF and truncates', () => {
    expect(sanitizeName('a\r\nb')).toBe('a b')
    expect(sanitizeName('x'.repeat(200)).length).toBe(80)
  })

  test('targetToSubTarget maps correctly', () => {
    expect(targetToSubTarget('v2rayng')).toBe('uri')
    expect(targetToSubTarget('clash')).toBe('mihomo')
    expect(targetToSubTarget('singbox')).toBe('singbox')
  })

  test('landing page escapes html and includes deep link', () => {
    const html = buildImportLandingPage({
      appName: 'SubFuse',
      link: 'https://example.com/sub/t?target=mihomo&a=1',
      name: '<script>alert(1)</script>',
      target: 'mihomo',
    })
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('mihomo://install-config?url=')
    expect(html).toContain('&amp;a=1')
    expect(html).toContain('name="robots" content="noindex"')
  })
})
