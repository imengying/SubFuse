import { describe, expect, test } from 'bun:test'
import { hmacHex, open, parseMasterKeys, randomToken, seal, sha256Hex, timingSafeEqual } from '../worker/crypto'
import { validatePublicHttpUrl } from '../worker/ssrf'
import { API_POLICY, consumeRateLimit, resetMemoryRateLimits } from '../worker/rate-limit'
import type { Env } from '../worker/env'

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)

describe('crypto: HKDF + AES-GCM seal/open', () => {
  test('rejects missing master key', () => {
    expect(parseMasterKeys(undefined).keys.length).toBe(0)
    expect(parseMasterKeys('not-a-key').keys.length).toBe(0)
    expect(parseMasterKeys(KEY_A).keys.length).toBe(1)
  })

  test('round-trips with AAD binding', async () => {
    const ring = parseMasterKeys(KEY_A)
    const ctx = { table: 'nodes', column: 'ir_enc', key: 'node-1' }
    const ct = await seal(ring, '{"a":1}', ctx)
    expect(ct.startsWith('v1:')).toBe(true)
    // kid 必须由单向哈希派生，不能暴露 MASTER_KEY 原始前缀字节
    expect(ct.startsWith(`v1:${KEY_A.slice(0, 16)}:`)).toBe(false)
    expect(await open(ring, ct, ctx)).toBe('{"a":1}')
  })

  test('fails when AAD row/column is tampered', async () => {
    const ring = parseMasterKeys(KEY_A)
    const ct = await seal(ring, 'secret', { table: 'nodes', column: 'ir_enc', key: 'node-1' })
    await expect(open(ring, ct, { table: 'nodes', column: 'ir_enc', key: 'node-2' })).rejects.toThrow()
    await expect(open(ring, ct, { table: 'profiles', column: 'ir_enc', key: 'node-1' })).rejects.toThrow()
  })

  test('ciphertext tampering fails', async () => {
    const ring = parseMasterKeys(KEY_A)
    const ct = await seal(ring, 'secret', { table: 't', column: 'c', key: '1' })
    const prefix = ct.slice(0, -4)
    const broken = prefix + (ct.endsWith('AAAA') ? 'BBBB' : 'AAAA')
    await expect(open(ring, broken, { table: 't', column: 'c', key: '1' })).rejects.toThrow()
  })

  test('supports key rotation: old ciphertext readable by new ring', async () => {
    const oldRing = parseMasterKeys(KEY_A)
    const newRing = parseMasterKeys(`${KEY_B},${KEY_A}`)
    const ctx = { table: 'nodes', column: 'ir_enc', key: 'k' }
    const ct = await seal(oldRing, 'v', ctx)
    expect(await open(newRing, ct, ctx)).toBe('v')
    // 新加密用第一把（B）
    const ct2 = await seal(newRing, 'v2', ctx)
    expect(ct2).not.toBe(ct)
    await expect(open(oldRing, ct2, ctx)).rejects.toThrow()
  })

  test('timingSafeEqual semantics', async () => {
    expect(await timingSafeEqual('abc', 'abc')).toBe(true)
    expect(await timingSafeEqual('abc', 'abd')).toBe(false)
    expect(await timingSafeEqual('abc', 'abcd')).toBe(false)
    expect(await timingSafeEqual('', '')).toBe(true)
  })

  test('sha256Hex + hmacHex + randomToken', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    const ring = parseMasterKeys(KEY_A)
    const sig1 = await hmacHex(ring, 'session', 'msg')
    expect(sig1).toHaveLength(64)
    expect(sig1).toBe(await hmacHex(ring, 'session', 'msg'))
    expect(sig1).not.toBe(await hmacHex(ring, 'other', 'msg'))
    const t = randomToken(16)
    expect(t.length).toBeGreaterThanOrEqual(20)
    expect(/^[A-Za-z0-9_-]+$/.test(t)).toBe(true)
  })
})

describe('ssrf: public URL gate', () => {
  const bad = [
    'http://localhost/x',
    'http://127.0.0.1/x',
    'http://10.0.0.5/x',
    'http://172.16.1.1/x',
    'http://192.168.1.1/x',
    'http://169.254.169.254/latest/meta-data',
    'http://100.64.0.1/x',
    'http://[::1]/x',
    'http://[fe80::1]/x',
    'http://[fc00::1]/x',
    'http://[::ffff:127.0.0.1]/x',
    'http://metadata.google.internal/computeMetadata/v1',
    'http://foo.local/x',
    'http://foo.internal/x',
    'ftp://example.com/x',
    'file:///etc/passwd',
    'gopher://example.com/x',
    'http://example.com:22/x',
  ]
  const good = [
    'https://example.com/sub',
    'https://1.1.1.1/api',
    'http://93.184.216.34/sub?token=1',
    'https://sub.example.com:8443/path',
    'https://[2606:2800:220:1:248:1893:25c8:1946]/x',
  ]

  test('blocks private, loopback, metadata and non-http', () => {
    for (const u of bad) {
      const result = validatePublicHttpUrl(u)
      expect(result.ok).toBe(false)
    }
  })

  test('allows public http(s)', () => {
    for (const u of good) {
      expect(validatePublicHttpUrl(u).ok).toBe(true)
    }
  })

  test('rejects empty / malformed', () => {
    expect(validatePublicHttpUrl('').ok).toBe(false)
    expect(validatePublicHttpUrl('not a url').ok).toBe(false)
  })
})

describe('rate-limit: in-memory fallback', () => {
  test('blocks after exceeding policy and reports retry-after', async () => {
    resetMemoryRateLimits()
    const env = {} as Env
    const policy = { limit: 2, windowSeconds: 60 }
    expect((await consumeRateLimit(env, null, 'k', policy)).allowed).toBe(true)
    expect((await consumeRateLimit(env, null, 'k', policy)).allowed).toBe(true)
    const blocked = await consumeRateLimit(env, null, 'k', policy)
    expect(blocked.allowed).toBe(false)
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0)
    // 其它 key 不受影响
    expect((await consumeRateLimit(env, null, 'other', policy)).allowed).toBe(true)
    resetMemoryRateLimits()
  })

  test('uses binding when present', async () => {
    let calls = 0
    const env = {
      RATE_LIMITER: {
        async limit() {
          calls += 1
          return { success: calls <= 1 }
        },
      },
    } as unknown as Env
    expect((await consumeRateLimit(env, 'RATE_LIMITER', 'x', API_POLICY)).allowed).toBe(true)
    expect((await consumeRateLimit(env, 'RATE_LIMITER', 'x', API_POLICY)).allowed).toBe(false)
  })
})
