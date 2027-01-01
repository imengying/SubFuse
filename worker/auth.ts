/**
 * 管理员鉴权：登录 → 会话 Cookie（HMAC 签名 + D1 sessions 表），管理 API 用 Bearer/Cookie 皆可。
 * 恒定时间比较；登录失败走独立限流（每 IP 5 次/分钟）。
 */
import { ApiError, type Env } from './env'
import { hmacHex, parseMasterKeys, randomToken, timingSafeEqual } from './crypto'
import { clientIp, clientUa, json } from './http'
import { AUTH_POLICY, consumeRateLimit } from './rate-limit'
import { turnstileGate, turnstileSiteKey, verifyTurnstile } from './turnstile'

export const SESSION_COOKIE = 'subfuse_session'
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

async function readSessionCookie(request: Request): Promise<string | null> {
  const cookie = request.headers.get('cookie') ?? ''
  for (const part of cookie.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === SESSION_COOKIE) return rest.join('=') || null
  }
  return null
}

/** 登录：校验用户名/密码，创建会话并下发 HttpOnly Cookie */
export async function handleLogin(request: Request, env: Env): Promise<Response> {
  const ip = clientIp(request)
  const limit = await consumeRateLimit(env, 'RATE_LIMITER_AUTH', `login:${ip}`, AUTH_POLICY)
  if (!limit.allowed) {
    return json({ error: { code: 'RATE_LIMITED', message: '尝试次数过多' } }, 429, {
      'retry-after': String(limit.retryAfterSeconds),
    })
  }

  const expectedUsername = env.ADMIN_USERNAME?.trim()
  const expectedPassword = env.ADMIN_PASSWORD
  if (!expectedUsername || !expectedPassword) {
    throw new ApiError(503, 'CONFIGURATION_ERROR', 'ADMIN_USERNAME / ADMIN_PASSWORD 未配置')
  }

  let body: { username?: string; password?: string; turnstile_token?: string }
  try {
    body = (await request.json()) as { username?: string; password?: string; turnstile_token?: string }
  } catch {
    body = {}
  }
  const username = String(body.username ?? '')
  const password = String(body.password ?? '')

  // 人机验证先于口令校验：避免把「密码对不对」当成免费的口令测试口
  const gate = await turnstileGate(env)
  if (gate.state === 'broken') {
    throw new ApiError(503, 'CONFIGURATION_ERROR', gate.message)
  }
  if (gate.state === 'required') {
    const passed = await verifyTurnstile(env, String(body.turnstile_token ?? ''), ip)
    if (!passed) {
      throw new ApiError(403, 'TURNSTILE_FAILED', '人机验证未通过，请刷新页面后重试')
    }
  }

  const okUser = await timingSafeEqual(username, expectedUsername)
  const okPass = await timingSafeEqual(password, expectedPassword)
  if (!okUser || !okPass) {
    throw new ApiError(401, 'UNAUTHORIZED', '用户名或密码错误')
  }

  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) {
    throw new ApiError(503, 'CONFIGURATION_ERROR', 'MASTER_KEY 未配置')
  }
  const sid = randomToken(24)
  const now = Date.now()
  const expiresAt = now + SESSION_TTL_MS
  await env.DB.prepare(
    'INSERT INTO sessions (sid, ip, ua, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(sid, ip, clientUa(request), now, now, expiresAt)
    .run()
  const signature = await hmacHex(ring, 'session', sid)
  const cookieValue = `${sid}.${signature}`
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : ''
  return json(
    { ok: true, expiresAt, turnstileSiteKey: await turnstileSiteKey(env) },
    200,
    {
      'set-cookie': `${SESSION_COOKIE}=${cookieValue}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
    },
  )
}

export async function handleLogout(request: Request, env: Env): Promise<Response> {
  const sid = await verifySession(request, env)
  if (sid) {
    await env.DB.prepare('DELETE FROM sessions WHERE sid = ?').bind(sid).run()
  }
  return json({ ok: true, turnstileSiteKey: await turnstileSiteKey(env) }, 200, {
    'set-cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
  })
}

/** 校验会话；失败抛 401。返回 sid */
export async function requireAdmin(request: Request, env: Env): Promise<string> {
  if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD) {
    throw new ApiError(503, 'CONFIGURATION_ERROR', '管理员凭据未配置')
  }
  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) throw new ApiError(503, 'CONFIGURATION_ERROR', 'MASTER_KEY 未配置')

  const sid = await verifySession(request, env)
  if (sid) return sid
  throw new ApiError(401, 'UNAUTHORIZED', '未登录或会话已失效')
}

async function verifySession(request: Request, env: Env): Promise<string | null> {
  const raw = await readSessionCookie(request)
  if (!raw) return null
  const [sid, signature] = raw.split('.')
  if (!sid || !signature) return null
  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) return null
  const expected = await hmacHex(ring, 'session', sid)
  if (!(await timingSafeEqual(signature, expected))) return null

  const row = await env.DB.prepare(
    'SELECT sid, expires_at FROM sessions WHERE sid = ?',
  )
    .bind(sid)
    .first<{ sid: string; expires_at: number }>()
  if (!row) return null
  if (row.expires_at <= Date.now()) {
    await env.DB.prepare('DELETE FROM sessions WHERE sid = ?').bind(sid).run()
    return null
  }
  await env.DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE sid = ?')
    .bind(Date.now(), sid)
    .run()
  return sid
}
