/**
 * 人机验证（Cloudflare Turnstile）集成测试。
 *
 * 配置存在 settings 表里（界面「设置」页改），不再走 Worker 环境变量 ——
 * 换域名就要换 key，改一次不该要求重新部署。
 *
 * 关键约定：
 *   1. 未启用 → 登录不做人机验证
 *   2. 勾了启用但 key 不全 → 503 CONFIGURATION_ERROR，绝不静默跳过
 *   3. 启用且配齐 → 登录要求 turnstile_token；缺令牌/令牌被拒 → 403 TURNSTILE_FAILED
 *   4. 校验通过 → 正常登录；请求打到 challenges.cloudflare.com/turnstile/v0/siteverify
 *   5. 上游异常 → 503 TURNSTILE_UNAVAILABLE（不当作通过）
 *   6. 人机验证先于口令校验：错误口令也先被 403 拦，不给免费口令试探口
 *   7. /api/auth/session 返回 turnstileSiteKey，供前端决定是否渲染组件
 *   8. 设置接口永不回传私钥明文，只回 has_secret
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Miniflare } from 'miniflare'
import { createTestWorker, resetOutboundHandler, setOutboundHandler, type TestCredentials } from './miniflare'

type WorkerFetcher = Awaited<ReturnType<Miniflare['getWorker']>>

const BASE = 'https://subfuse.test'
const VALID_TOKEN = 'valid-token'

const CREDS: TestCredentials = {
  MASTER_KEY: 'cd'.repeat(32),
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD: 'test-password-only',
}

const SITE_KEY = 'site-key-abc'
const SECRET_KEY = 'secret-key-xyz'

interface Harness {
  mf: Miniflare
  worker: WorkerFetcher
  cookie: string
  calls: { url: string; body: string }[]
  dispose(): Promise<void>
}

async function applyMigrations(db: Awaited<ReturnType<Miniflare['getD1Database']>>): Promise<void> {
  const dir = resolve(import.meta.dirname, '../migrations')
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    const sql = readFileSync(resolve(dir, file), 'utf8')
    for (const statement of sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)) {
      await db.prepare(statement).run()
    }
  }
}

/** 起一套 worker；siteverify 由 outbound 桩模拟，可指定返回状态 */
async function boot(siteverifyStatus = 200): Promise<Harness> {
  const calls: { url: string; body: string }[] = []
  setOutboundHandler(async (request) => {
    const url = new URL(request.url)
    if (url.hostname === 'challenges.cloudflare.com' && url.pathname === '/turnstile/v0/siteverify') {
      const body = await request.text()
      calls.push({ url: request.url, body })
      if (siteverifyStatus !== 200) return new Response('upstream error', { status: siteverifyStatus })
      const form = new URLSearchParams(body)
      if (form.get('secret') !== SECRET_KEY) {
        return Response.json({ success: false, 'error-codes': ['invalid-input-secret'] })
      }
      return Response.json({ success: form.get('response') === VALID_TOKEN })
    }
    return new Response('unhandled outbound', { status: 500 })
  })
  const mf = createTestWorker(CREDS)
  const worker = await mf.getWorker()
  const db = await mf.getD1Database('DB')
  await applyMigrations(db)

  // 登录一次拿会话 cookie（此时还没启用人机验证）
  const loginRes = await worker.fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: CREDS.ADMIN_USERNAME, password: CREDS.ADMIN_PASSWORD }),
  } as Parameters<typeof worker.fetch>[1])
  const cookie = ((loginRes as unknown as Response).headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  await (loginRes as unknown as Response).text()

  return { mf, worker, cookie, calls, dispose: () => mf.dispose() }
}

async function api(h: Harness, path: string, init: RequestInit = {}): Promise<Response> {
  const res = await h.worker.fetch(`${BASE}${path}`, {
    ...init,
    headers: { cookie: h.cookie, 'content-type': 'application/json', ...((init.headers as Record<string, string>) ?? {}) },
  } as Parameters<typeof h.worker.fetch>[1])
  return res as unknown as Response
}

async function login(h: Harness, body: Record<string, unknown>): Promise<Response> {
  return (await h.worker.fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  } as Parameters<typeof h.worker.fetch>[1])) as unknown as Response
}

async function setTurnstile(h: Harness, body: Record<string, unknown>): Promise<Response> {
  return api(h, '/api/settings', { method: 'PUT', body: JSON.stringify({ turnstile: body }) })
}

async function sessionSiteKey(h: Harness): Promise<string> {
  const res = await h.worker.fetch(`${BASE}/api/auth/session`)
  const body = (await (res as unknown as Response).json()) as { turnstileSiteKey: string }
  return body.turnstileSiteKey
}

let harness: Harness | null = null

afterEach(async () => {
  await harness?.dispose()
  harness = null
  resetOutboundHandler()
})

describe('设置接口', () => {
  test('未配置时：设置返回空 turnstile 状态，登录不需要令牌', async () => {
    const h = (harness = await boot())
    const settings = (await (await api(h, '/api/settings')).json()) as {
      site_name: string
      turnstile: { enabled: boolean; site_key: string; has_secret: boolean }
    }
    expect(settings.turnstile.enabled).toBe(false)
    expect(settings.turnstile.site_key).toBe('')
    expect(settings.turnstile.has_secret).toBe(false)
    expect(settings.site_name).toBe('SubFuse')
    expect(await sessionSiteKey(h)).toBe('')

    const res = await login(h, { username: CREDS.ADMIN_USERNAME, password: CREDS.ADMIN_PASSWORD })
    expect(res.status).toBe(200)
    expect(h.calls.length).toBe(0)
  })

  test('保存后立刻生效：settings 返回新值，且永不回传私钥明文', async () => {
    const h = (harness = await boot())
    const saved = await setTurnstile(h, { enabled: true, site_key: SITE_KEY, secret_key: SECRET_KEY })
    expect(saved.status).toBe(200)
    const savedBody = (await saved.json()) as { turnstile_state: string; turnstile: Record<string, unknown> }
    expect(savedBody.turnstile_state).toBe('required')
    // 私钥不出现在任何响应里
    expect(JSON.stringify(savedBody)).not.toContain(SECRET_KEY)
    expect(savedBody.turnstile.has_secret).toBe(true)

    const settings = (await (await api(h, '/api/settings')).json()) as Record<string, unknown>
    expect(JSON.stringify(settings)).not.toContain(SECRET_KEY)
    expect((settings.turnstile as { site_key: string }).site_key).toBe(SITE_KEY)
    expect(await sessionSiteKey(h)).toBe(SITE_KEY)

    const state = (await (await api(h, '/api/state')).json()) as { turnstileSiteKey?: string }
    expect(state.turnstileSiteKey).toBe(SITE_KEY)
    const logout = (await (await api(h, '/api/auth/logout', { method: 'POST' })).json()) as { turnstileSiteKey?: string }
    expect(logout.turnstileSiteKey).toBe(SITE_KEY)
  })

  test('不传 secret_key 时保持原私钥不变（不必每次保存都重填）', async () => {
    const h = (harness = await boot())
    await setTurnstile(h, { enabled: true, site_key: SITE_KEY, secret_key: SECRET_KEY })
    // 只改 site_key，不传 secret_key
    const res = await setTurnstile(h, { enabled: true, site_key: 'new-site-key' })
    const body = (await res.json()) as { turnstile: { has_secret: boolean; site_key: string }; turnstile_state: string }
    expect(body.turnstile.has_secret).toBe(true)
    expect(body.turnstile.site_key).toBe('new-site-key')
    expect(body.turnstile_state).toBe('required')
  })

  test('clear_secret 可以清掉私钥', async () => {
    const h = (harness = await boot())
    await setTurnstile(h, { enabled: true, site_key: SITE_KEY, secret_key: SECRET_KEY })
    const res = await setTurnstile(h, { enabled: false, clear_secret: true })
    const body = (await res.json()) as { turnstile: { has_secret: boolean } }
    expect(body.turnstile.has_secret).toBe(false)
  })

  test('站点名可以改，并反映到 /api/state', async () => {
    const h = (harness = await boot())
    const res = await api(h, '/api/settings', { method: 'PUT', body: JSON.stringify({ site_name: '我的订阅站' }) })
    expect(res.status).toBe(200)
    const state = (await (await api(h, '/api/state')).json()) as { appName: string }
    expect(state.appName).toBe('我的订阅站')
    // 清空回到默认
    await api(h, '/api/settings', { method: 'PUT', body: JSON.stringify({ site_name: '' }) })
    const state2 = (await (await api(h, '/api/state')).json()) as { appName: string }
    expect(state2.appName).toBe('SubFuse')
  })
})

describe('人机验证：已启用', () => {
  test('拒绝启用不完整的配置，原设置保持不变', async () => {
    const h = (harness = await boot())
    for (const partial of [{ site_key: SITE_KEY }, { secret_key: SECRET_KEY }]) {
      const saved = await setTurnstile(h, { enabled: true, ...partial })
      expect(saved.status).toBe(400)
      expect(await sessionSiteKey(h)).toBe('')
    }
    const settings = await (await api(h, '/api/settings')).json() as { turnstile_state: string }
    expect(settings.turnstile_state).toBe('disabled')
    await setTurnstile(h, { enabled: true, site_key: SITE_KEY, secret_key: SECRET_KEY })
    expect((await setTurnstile(h, { clear_secret: true })).status).toBe(400)
    expect(await sessionSiteKey(h)).toBe(SITE_KEY)
  })

  test('库中启用的配置不完整时设置页持续告警且登录返回 503', async () => {
    const h = (harness = await boot())
    const db = await h.mf.getD1Database('DB')
    await db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('turnstile.enabled', '1', 1)").run()
    const settings = await (await api(h, '/api/settings')).json() as { turnstile_state: string }
    expect(settings.turnstile_state).toBe('broken')
    const res = await login(h, { username: CREDS.ADMIN_USERNAME, password: CREDS.ADMIN_PASSWORD })
    expect(res.status).toBe(503)
    expect((await res.json() as { error: { code: string } }).error.code).toBe('CONFIGURATION_ERROR')
  })

  test('配齐后：缺令牌 → 403 TURNSTILE_FAILED（不打上游）', async () => {
    const h = (harness = await boot())
    await setTurnstile(h, { enabled: true, site_key: SITE_KEY, secret_key: SECRET_KEY })
    h.calls.length = 0

    const res = await login(h, { username: CREDS.ADMIN_USERNAME, password: CREDS.ADMIN_PASSWORD })
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('TURNSTILE_FAILED')
    expect(h.calls.length).toBe(0)
  })

  test('令牌被拒绝 → 403，且上报 secret 与 response', async () => {
    const h = (harness = await boot())
    await setTurnstile(h, { enabled: true, site_key: SITE_KEY, secret_key: SECRET_KEY })
    h.calls.length = 0

    const res = await login(h, {
      username: CREDS.ADMIN_USERNAME,
      password: CREDS.ADMIN_PASSWORD,
      turnstile_token: 'wrong-token',
    })
    expect(res.status).toBe(403)
    expect(h.calls.length).toBe(1)
    const sent = new URLSearchParams(h.calls[0]!.body)
    expect(sent.get('secret')).toBe(SECRET_KEY)
    expect(sent.get('response')).toBe('wrong-token')
  })

  test('令牌通过 → 正常登录，remoteip 一并上报', async () => {
    const h = (harness = await boot())
    await setTurnstile(h, { enabled: true, site_key: SITE_KEY, secret_key: SECRET_KEY })
    h.calls.length = 0

    const res = await login(h, {
      username: CREDS.ADMIN_USERNAME,
      password: CREDS.ADMIN_PASSWORD,
      turnstile_token: VALID_TOKEN,
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; turnstileSiteKey: string }
    expect(body.ok).toBe(true)
    expect(body.turnstileSiteKey).toBe(SITE_KEY)
    expect(res.headers.get('set-cookie')).toContain('subfuse_session=')
    const sent = new URLSearchParams(h.calls[0]?.body ?? '')
    expect(sent.get('remoteip')).toBe('127.0.0.1')
  })

  test('人机验证先于口令校验：口令错 + 令牌缺 → 403 而不是 401', async () => {
    const h = (harness = await boot())
    await setTurnstile(h, { enabled: true, site_key: SITE_KEY, secret_key: SECRET_KEY })

    const noToken = await login(h, { username: CREDS.ADMIN_USERNAME, password: 'wrong-password' })
    expect(noToken.status).toBe(403)

    const withToken = await login(h, {
      username: CREDS.ADMIN_USERNAME,
      password: 'wrong-password',
      turnstile_token: VALID_TOKEN,
    })
    expect(withToken.status).toBe(401)
  })
})

describe('人机验证：上游异常', () => {
  test('siteverify 返回 500 → 503 TURNSTILE_UNAVAILABLE（不放行）', async () => {
    const h = (harness = await boot(500))
    await setTurnstile(h, { enabled: true, site_key: SITE_KEY, secret_key: SECRET_KEY })
    const res = await login(h, {
      username: CREDS.ADMIN_USERNAME,
      password: CREDS.ADMIN_PASSWORD,
      turnstile_token: VALID_TOKEN,
    })
    expect(res.status).toBe(503)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('TURNSTILE_UNAVAILABLE')
  })
})
