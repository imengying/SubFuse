/**
 * SubFuse Worker 入口
 * ============================================================================
 * 路由：
 *   /api/*      → 管理 REST API（鉴权内置）
 *   /sub/:token → 订阅输出（UA 自适应 + ?target=/mode=/sb_ver=/format=）
 *   /import/:token → 浏览器导入落地页 / 非浏览器 302 深链（?target=）
 *   /s/:code    → 短码入口（与 /sub/:token 等价输出，可单独轮换/吊销）
 *   其余        → ASSETS（静态资源，SPA 回退）
 */
import type { Env } from './env'
import { handleApi } from './api'
import { handleShortCode, handleSubscription, type SubParams } from './subscription/sub'
import { buildImportLandingPage } from './subscription/import-landing'
import { buildImportDeepLink, importTargetLabel, parseImportTarget, sanitizeName, targetToSubTarget } from './subscription/import-targets'
import { isBrowserUa } from './subscription/ua'
import { parseMasterKeys, sha256Hex, timingSafeEqual } from './crypto'
import { getProfileByToken, resolveAppName } from './db'
import { clientIp, withSecurityHeaders } from './http'
import { shortHash } from './cache'
import { SUB_CREDENTIAL_POLICY, SUB_IP_POLICY, consumeRateLimit } from './rate-limit'
import { runScheduledRefresh } from './cron'

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runScheduledRefresh(env).then(() => undefined).catch(() => undefined),
    )
  },

  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const waitUntil = ctx ? (promise: Promise<unknown>) => ctx.waitUntil(promise) : undefined
    try {
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(request, env, url)
      }
      if (url.pathname.startsWith('/sub/')) {
        return await routeSub(request, env, url, '/sub/', waitUntil)
      }
      if (url.pathname.startsWith('/s/')) {
        return await routeSub(request, env, url, '/s/', waitUntil)
      }
      if (url.pathname.startsWith('/import/')) {
        return await routeImport(request, env, url)
      }
      return env.ASSETS.fetch(request)
    } catch (err) {
      const message = err instanceof Error ? err.message : '内部错误'
      return new Response(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message } }), {
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }
  },
}

async function routeSub(
  request: Request,
  env: Env,
  url: URL,
  prefix: '/sub/' | '/s/',
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const credential = decodeURIComponent(url.pathname.slice(prefix.length).split('/')[0] ?? '')
  if (!credential) return new Response('订阅不存在', { status: 404, headers: { 'x-robots-tag': 'noindex' } })
  const q = url.searchParams
  const params: SubParams = {
    target: q.get('target'),
    mode: q.get('mode'),
    sbVer: q.get('sb_ver'),
    format: q.get('format'),
    key: q.get('key'),
    ua: request.headers.get('user-agent'),
  }
  // /s/:code 短码与 /sub/:token 等价输出，仅凭据来源不同
  const response =
    prefix === '/s/'
      ? await handleShortCode(request, env, credential, params, { waitUntil })
      : await handleSubscription(request, env, credential, params, { waitUntil })
  return new Response(response.body, { status: response.status, headers: withSecurityHeaders(response.headers) })
}

async function routeImport(request: Request, env: Env, url: URL): Promise<Response> {
  const ip = clientIp(request)
  const ipLimit = await consumeRateLimit(env, 'RATE_LIMITER', `sub-ip:${ip}`, SUB_IP_POLICY)
  if (!ipLimit.allowed) {
    return new Response('请求过于频繁', {
      status: 429,
      headers: { 'retry-after': String(ipLimit.retryAfterSeconds), 'x-robots-tag': 'noindex' },
    })
  }

  const token = decodeURIComponent(url.pathname.slice('/import/'.length).split('/')[0] ?? '')
  if (!token) return new Response('订阅不存在', { status: 404, headers: { 'x-robots-tag': 'noindex' } })
  const targetId = parseImportTarget(url.searchParams.get('target'))
  if (!targetId) {
    return new Response('缺少或无效的 target 参数', { status: 400, headers: { 'x-robots-tag': 'noindex' } })
  }
  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) return new Response('MASTER_KEY 未配置', { status: 503 })
  const found = await getProfileByToken(env, ring, token)
  if (!found) return new Response('订阅不存在', { status: 404, headers: { 'x-robots-tag': 'noindex' } })
  const { row, bundle } = found
  if (row.enabled !== 1) return new Response('订阅已停用', { status: 403, headers: { 'x-robots-tag': 'noindex' } })

  const credLimit = await consumeRateLimit(env, 'RATE_LIMITER', `sub-cred:${shortHash(token)}`, SUB_CREDENTIAL_POLICY)
  if (!credLimit.allowed) {
    return new Response('请求过于频繁', {
      status: 429,
      headers: { 'retry-after': String(credLimit.retryAfterSeconds), 'x-robots-tag': 'noindex' },
    })
  }

  if (row.access_key_hash) {
    const provided = url.searchParams.get('key') ?? ''
    if (!provided || !(await timingSafeEqual(await sha256Hex(provided), row.access_key_hash))) {
      return new Response('缺少或错误的访问口令', { status: 401, headers: { 'x-robots-tag': 'noindex' } })
    }
  }

  if (bundle.encrypt_only) {
    return new Response('仅允许加密订阅', { status: 403, headers: { 'x-robots-tag': 'noindex' } })
  }

  // 深链/落地页里的订阅地址必须指向 /sub/（不是当前 /import/），并带本客户端对应的输出目标
  const plain = new URL(url.toString())
  if (plain.hostname !== 'localhost' && plain.hostname !== '127.0.0.1') {
    plain.protocol = 'https:'
  }
  plain.pathname = `/sub/${encodeURIComponent(token)}`
  plain.searchParams.delete('target')
  plain.searchParams.set('target', targetToSubTarget(targetId))
  const link = plain.toString()

  if (isBrowserUa(request.headers.get('user-agent'))) {
    const html = buildImportLandingPage({
      appName: await resolveAppName(env),
      link,
      name: bundle.name,
      target: targetId,
    })
    return new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex',
        'x-content-type-options': 'nosniff',
      },
    })
  }

  const deepLink = buildImportDeepLink(targetId, { url: link, name: sanitizeName(bundle.name) })
  void importTargetLabel(targetId)
  return new Response(null, {
    status: 302,
    headers: {
      location: deepLink,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
    },
  })
}
