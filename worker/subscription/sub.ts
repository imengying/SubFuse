/**
 * 根路径订阅 `/<随机密钥>` 主链路：
 *   IP 限流 → 负缓存 → 高熵 Token 鉴权 → 凭据限流 →
 *   Cache API → 预生成产物直取 → 现场渲染回填 → ETag/304 响应
 */
import type { Env } from '../env'
import { parseMasterKey, type MasterKey } from '../crypto'
import { getProfileByToken, type ProfileBundle } from '../db'
import {
  CACHE_ORIGIN,
  negativeCacheKey,
  readNegativeCache,
  resolveCache,
  shortHash,
  toCacheableResponse,
  writeNegativeCache,
} from '../cache'
import { buildSubscriptionHeaders } from './headers'
import { DEFAULT_SUBSCRIPTION_TARGET, detectTargetFromUa } from './ua'
import { SUB_CREDENTIAL_POLICY, SUB_IP_POLICY, consumeRateLimit } from '../rate-limit'
import { clientIp } from '../http'
import { buildRender, variantKey, type BuildResult } from './build'
import { readArtifact, writeArtifact } from '../artifact'

export interface SubParams {
  target?: string | null
  ua?: string | null
}

export interface SubOptions {
  waitUntil?: (promise: Promise<unknown>) => void
}

export async function handleSubscription(
  request: Request,
  env: Env,
  token: string,
  params: SubParams,
  opts: SubOptions = {},
): Promise<Response> {
  const ip = clientIp(request)
  const ipLimit = await consumeRateLimit(env, 'RATE_LIMITER', `sub-ip:${ip}`, SUB_IP_POLICY)
  if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSeconds)

  const cache = resolveCache()
  const credHash = shortHash(token)
  const tokenNegKey = negativeCacheKey('token', credHash)
  const negative = await readNegativeCache(cache, tokenNegKey)
  if (negative === 'not-found') return notFound()

  const masterKey = parseMasterKey(env.MASTER_KEY)
  if (!masterKey) return configError('MASTER_KEY 未配置')

  const found = await getProfileByToken(env, masterKey, token)
  if (!found) {
    await writeNegativeCache(cache, tokenNegKey, 'not-found')
    return notFound()
  }
  const { row, bundle } = found
  if (row.enabled !== 1) return disabled()

  const credLimit = await consumeRateLimit(env, 'RATE_LIMITER', `sub-cred:${credHash}`, SUB_CREDENTIAL_POLICY)
  if (!credLimit.allowed) return rateLimited(credLimit.retryAfterSeconds)

  return serveProfile(request, env, masterKey, cache, credHash, bundle, params, opts)
}

async function serveProfile(
  request: Request,
  env: Env,
  masterKey: MasterKey,
  cache: ReturnType<typeof resolveCache>,
  credHash: string,
  bundle: ProfileBundle,
  params: SubParams,
  opts: SubOptions,
): Promise<Response> {
  const waitUntil = opts.waitUntil
  const target = resolveTarget(params)

  const variant = variantKey(target)
  const cacheKey = `${CACHE_ORIGIN}/sub/v1/p${bundle.id}/r${bundle.revision}/${variant}/${credHash}`

  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) return finalizeResponse(request, hit, true)
  }

  const artifact = await readArtifact(env, masterKey, bundle.id, bundle.revision, variant)
  let built: BuildResult | { ok: false }
  let artifactHit = false
  if (artifact) {
    artifactHit = true
    built = {
      ok: true,
      contentType: artifact.content_type,
      content: artifact.content,
      filtered: artifact.filtered,
      warnings: artifact.warnings,
      nodeCount: artifact.node_count,
      groupCount: 0,
      etag: artifact.etag ?? `W/"${shortHash(artifact.content)}"`,
    }
  } else {
    const started = Date.now()
    built = await buildRender(env, masterKey, bundle, target)
    const buildMs = Date.now() - started
    if (built.ok && variant === variantKey(DEFAULT_SUBSCRIPTION_TARGET)) {
      const backfill = writeArtifact(
        env,
        masterKey,
        bundle.id,
        bundle.revision,
        variant,
        {
          content_type: built.contentType,
          content: built.content,
          filtered: built.filtered,
          warnings: built.warnings,
          node_count: built.nodeCount,
          etag: built.etag,
        },
        buildMs,
      )
      if (waitUntil) waitUntil(backfill)
      else await backfill
    }
  }
  if (!built.ok) return notFound()
  if (built.nodeCount === 0 || !built.content.trim()) {
    return new Response('当前客户端没有兼容的节点，请更换目标格式或检查分组', {
      status: 422,
      headers: { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
    })
  }

  const headers = buildSubscriptionHeaders({
    contentType: built.contentType,
    fileName: bundle.name,
    fileNameSuffix: targetFileSuffix(target, built.contentType),
    updateIntervalSeconds: 12 * 3600,
    etag: built.etag,
  })
  headers.set('vary', 'user-agent')
  headers.set('x-subfuse-artifact', artifactHit ? 'HIT' : 'MISS')
  const response = new Response(built.content, { status: 200, headers })

  if (cache) {
    await cache.put(cacheKey, toCacheableResponse(response.clone()))
  }
  return finalizeResponse(request, response, false)
}

function finalizeResponse(request: Request, response: Response, fromCache: boolean): Response {
  const headers = new Headers(response.headers)
  headers.set('x-subfuse-cache', fromCache ? 'HIT' : 'MISS')
  headers.set('cache-control', 'no-cache')
  const etag = headers.get('etag')
  const ifNoneMatch = request.headers.get('if-none-match')
  if (etag && ifNoneMatch && matchesEtag(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(response.body, { status: response.status, headers })
}

function matchesEtag(ifNoneMatch: string, etag: string): boolean {
  const normalize = (v: string) => v.replace(/^W\//, '').trim()
  return ifNoneMatch
    .split(',')
    .map(normalize)
    .some((candidate) => candidate === '*' || candidate === normalize(etag))
}

function resolveTarget(params: SubParams): string {
  if (params.target) return params.target.toLowerCase()
  const fromUa = detectTargetFromUa(params.ua)
  return fromUa ?? DEFAULT_SUBSCRIPTION_TARGET
}

function targetFileSuffix(target: string, contentType: string): string {
  if (contentType.includes('yaml')) return ''
  if (contentType.includes('json')) return '.json'
  if (target === 'surge' || target === 'loon' || target === 'quanx') return '.conf'
  return '.txt'
}

function notFound(): Response {
  return new Response('订阅不存在', { status: 404, headers: { 'x-robots-tag': 'noindex', 'cache-control': 'no-store' } })
}

function disabled(): Response {
  return new Response('订阅已停用', { status: 403, headers: { 'x-robots-tag': 'noindex', 'cache-control': 'no-store' } })
}

function rateLimited(retryAfter: number): Response {
  return new Response('请求过于频繁', {
    status: 429,
    headers: { 'retry-after': String(retryAfter), 'x-robots-tag': 'noindex' },
  })
}

function configError(message: string): Response {
  return new Response(message, { status: 503 })
}
