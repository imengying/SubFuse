/**
 * SubFuse Cloudflare Worker 入口
 * ============================================================================
 * 路由：
 *   /api/*        → 管理 REST API（登录、源管理、节点池、订阅、策略组、预览）
 *   /import/:tok  → 客户端一键导入落地页 / 深链重定向
 *   /<随机密钥>   → 订阅输出（UA 自适应 + ?target=/mode=/format=b64）
 *   其余静态资源  → Static Assets（前端 SPA 与 favicon）
 *
 * 定时触发：
 *   scheduled     → 按间隔刷新到期远端源并重建受影响 Profile 的预生成产物
 */
import type { Env } from './env'
import { handleApi } from './api'
import { handleSubscription, type SubParams } from './subscription/sub'
import { runScheduledRefresh } from './cron'
import { withSecurityHeaders, clientIp } from './http'
import { parseMasterKeys } from './crypto'
import { getProfileByToken, resolveAppName } from './db'
import { SUB_CREDENTIAL_POLICY, SUB_IP_POLICY, consumeRateLimit } from './rate-limit'
import { shortHash } from './cache'
import { isBrowserUa } from './subscription/ua'
import {
  buildImportDeepLink,
  importTargetLabel,
  parseImportTarget,
  sanitizeName,
  targetToSubTarget,
} from './subscription/import-targets'
import { buildImportLandingPage } from './subscription/import-landing'

/** 根路径单段订阅密钥判定（排除 /、/assets/*、带扩展名的静态文件与多段路径） */
function extractRootToken(pathname: string): string | null {
  if (pathname === '/' || pathname.startsWith('/assets/')) return null
  const trimmed = pathname.slice(1)
  if (!trimmed || trimmed.includes('/') || trimmed.includes('.')) return null
  try {
    return decodeURIComponent(trimmed)
  } catch {
    return null
  }
}

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledRefresh(env).then(() => undefined).catch(() => undefined))
  },

  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const waitUntil = ctx?.waitUntil ? (p: Promise<unknown>) => ctx.waitUntil(p) : undefined
    try {
      if (url.pathname.startsWith('/api/')) {
        const res = await handleApi(request, env, url)
        return new Response(res.body, { status: res.status, headers: withSecurityHeaders(res.headers) })
      }
      if (url.pathname.startsWith('/import/')) {
        return await routeImport(request, env, url)
      }
      const rootToken = extractRootToken(url.pathname)
      if (rootToken && (request.method === 'GET' || request.method === 'HEAD')) {
        return await routeSub(request, env, url, rootToken, waitUntil)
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
  token: string,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const q = url.searchParams
  const params: SubParams = {
    target: q.get('target'),
    mode: q.get('mode'),
    format: q.get('format'),
    ua: request.headers.get('user-agent'),
  }
  const response = await handleSubscription(request, env, token, params, { waitUntil })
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

  // 深链/落地页里的订阅地址直接指向根路径 /<token>，并带对应目标格式
  const plain = new URL(url.toString())
  if (plain.hostname !== 'localhost' && plain.hostname !== '127.0.0.1') {
    plain.protocol = 'https:'
  }
  plain.pathname = `/${encodeURIComponent(token)}`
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
