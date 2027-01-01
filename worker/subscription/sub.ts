/**
 * `/sub/:token` 与 `/s/:code` 主链路：
 *   鉴权（token/short-code / 可选 access_key）→ 限流 → 负缓存 →
 *   产物直取（预生成命中即返回）→ 未命中则现场渲染 → Cache API → 响应头（ETag/304）
 *
 * 加密输出（encrypt_mode）走 age：每次随机，不发 ETag、不进缓存。
 */
import type { Env } from '../env'
import { open, parseMasterKeys, sha256Hex, timingSafeEqual, type KeyRing } from '../crypto'
import { getProfileByToken, getProfile, recordProfileCacheKey, type ProfileBundle } from '../db'
import {
  CACHE_ORIGIN,
  invalidateProfileCache,
  negativeCacheKey,
  readNegativeCache,
  resolveCache,
  shortHash,
  toCacheableResponse,
  writeNegativeCache,
} from '../cache'
import { buildSubscriptionHeaders } from './headers'
import { detectTargetFromUa, parseMode, parseSbVer } from './ua'
import { wasmAgeEncrypt } from '../wasm/glue'
import { SUB_CREDENTIAL_POLICY, SUB_IP_POLICY, consumeRateLimit } from '../rate-limit'
import { clientIp } from '../http'
import { buildRender, variantKey, type BuildResult } from './build'
import { readArtifact, writeArtifact } from '../artifact'
import { resolveShortCode } from '../short-code'

export interface SubParams {
  target?: string | null
  mode?: string | null
  sbVer?: string | null
  format?: string | null
  key?: string | null
  ua?: string | null
}

export interface SubOptions {
  /** 后台任务调度器（Worker 的 ctx.waitUntil）；缺省时回填任务不阻塞请求也不等待 */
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

  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) return configError('MASTER_KEY 未配置')

  const found = await getProfileByToken(env, ring, token)
  if (!found) {
    await writeNegativeCache(cache, tokenNegKey, 'not-found')
    return notFound()
  }
  const { row, bundle } = found
  if (row.enabled !== 1) return disabled()

  const credLimit = await consumeRateLimit(env, 'RATE_LIMITER', `sub-cred:${credHash}`, SUB_CREDENTIAL_POLICY)
  if (!credLimit.allowed) return rateLimited(credLimit.retryAfterSeconds)

  // 可选访问口令
  if (row.access_key_hash) {
    const provided = params.key ?? ''
    if (!provided) return notAuthorized()
    if (!(await timingSafeEqual(await sha256Hex(provided), row.access_key_hash))) return notAuthorized()
  }

  return serveProfile(request, env, ring, cache, credHash, row, bundle, params, opts)
}

/**
 * `/s/:code` 短码入口：解析出 profile 后复用同一条输出链路。
 * 短码与 token 等价（同一份配置），但可以单独吊销/轮换而不动 token。
 */
export async function handleShortCode(
  request: Request,
  env: Env,
  code: string,
  params: SubParams,
  opts: SubOptions = {},
): Promise<Response> {
  const ip = clientIp(request)
  const ipLimit = await consumeRateLimit(env, 'RATE_LIMITER', `sub-ip:${ip}`, SUB_IP_POLICY)
  if (!ipLimit.allowed) return rateLimited(ipLimit.retryAfterSeconds)

  const cache = resolveCache()
  const credHash = shortHash(`code:${code}`)
  const negKey = negativeCacheKey('short-code', credHash)
  if ((await readNegativeCache(cache, negKey)) === 'not-found') return notFound()

  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) return configError('MASTER_KEY 未配置')

  const profileId = await resolveShortCode(env, code)
  if (profileId === null) {
    await writeNegativeCache(cache, negKey, 'not-found')
    return notFound()
  }
  const row = await getProfile(env, profileId)
  if (!row) return notFound()
  if (row.enabled !== 1) return disabled()

  const bundle: ProfileBundle = {
    id: row.id,
    name: row.name,
    token: '',
    enabled: true,
    template_mode: row.template_mode,
    default_target: row.default_target,
    name_template: row.name_template,
    encrypt_mode: row.encrypt_mode,
    encrypt_only: row.encrypt_only === 1,
    age_recipient: row.age_recipient,
    has_passphrase: Boolean(row.passphrase_enc),
    has_access_key: Boolean(row.access_key_hash),
    userinfo_strategy: row.userinfo_strategy,
    revision: row.revision,
    sort_order: row.sort_order,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }

  const credLimit = await consumeRateLimit(env, 'RATE_LIMITER', `sub-cred:${credHash}`, SUB_CREDENTIAL_POLICY)
  if (!credLimit.allowed) return rateLimited(credLimit.retryAfterSeconds)

  if (row.access_key_hash) {
    const provided = params.key ?? ''
    if (!provided) return notAuthorized()
    if (!(await timingSafeEqual(await sha256Hex(provided), row.access_key_hash))) return notAuthorized()
  }

  return serveProfile(request, env, ring, cache, credHash, row, bundle, params, opts)
}

type ProfileRowLike = NonNullable<Awaited<ReturnType<typeof getProfile>>>

async function serveProfile(
  request: Request,
  env: Env,
  ring: KeyRing,
  cache: ReturnType<typeof resolveCache>,
  credHash: string,
  row: ProfileRowLike,
  bundle: ProfileBundle,
  params: SubParams,
  opts: SubOptions,
): Promise<Response> {
  const waitUntil = opts.waitUntil
  const wantsAge = params.format === 'age' || params.format === 'age-armor'
  if (bundle.encrypt_only && !wantsAge) {
    return new Response('仅允许加密订阅', { status: 403, headers: { 'x-robots-tag': 'noindex' } })
  }

  const target = resolveTarget(bundle, params)
  const mode = parseMode(params.mode ?? null) ?? bundle.template_mode
  const sbVer = parseSbVer(params.sbVer ?? null)

  if (wantsAge) {
    return renderAgeOutput(env, ring, bundle, row.passphrase_enc, target, mode, sbVer, params.format === 'age-armor')
  }

  const variant = variantKey(target, mode, sbVer)
  const cacheKey = `${CACHE_ORIGIN}/sub/v1/p${bundle.id}/r${bundle.revision}/${variant}/${credHash}`

  if (cache) {
    const hit = await cache.match(cacheKey)
    if (hit) return finalizeResponse(request, hit, true)
  }

  // 预生成产物直取：命中时跳过「解密 500 行 + JSON 往返 + WASM 渲染」
  const artifact = await readArtifact(env, ring, bundle.id, bundle.revision, variant)
  let built: BuildResult | { ok: false }
  let artifactHit = false
  if (artifact) {
    built = {
      ok: true,
      contentType: artifact.content_type,
      content: artifact.content,
      filtered: artifact.filtered,
      warnings: artifact.warnings,
      userinfo: artifact.userinfo,
      nodeCount: artifact.node_count,
      etag: artifact.etag ?? `W/"${shortHash(artifact.content)}"`,
    }
    artifactHit = true
  } else {
    built = await buildRender(env, ring, bundle, target, mode, sbVer)
    // 默认变体（UA 自适应主路径）现场渲染出来后回填产物，下次就只剩一条 SELECT。
    // 放后台（waitUntil）不增加本次延迟；非默认变体不回填，否则表会按变体数膨胀。
    if (built.ok && variant === variantKey(bundle.default_target, bundle.template_mode, null)) {
      const payload = {
        content_type: built.contentType,
        content: built.content,
        filtered: built.filtered,
        warnings: built.warnings,
        userinfo: built.userinfo,
        node_count: built.nodeCount,
        etag: built.etag,
      }
      const task = writeArtifact(env, ring, bundle.id, bundle.revision, variant, payload).then(() => undefined)
      if (waitUntil) waitUntil(task)
      else void task.catch(() => undefined)
    }
  }
  if (!built.ok) {
    await writeNegativeCache(cache, negativeCacheKey('empty', `${bundle.id}:${variant}`), 'empty')
    return notFound()
  }

  const etag = built.etag
  const headers = buildSubscriptionHeaders({
    contentType: built.contentType,
    fileName: bundle.name,
    fileNameSuffix: contentTypeSuffix(built.contentType),
    updateIntervalSeconds: 12 * 3600,
    userinfo: built.userinfo,
    etag,
  })
  // 同一 URL 会因 UA / 查询参数输出不同内容，缓存必须按 UA 分桶
  headers.set('vary', 'user-agent')
  headers.set('x-subfuse-artifact', artifactHit ? 'HIT' : 'MISS')
  const response = new Response(built.content, { status: 200, headers })

  if (cache) {
    await invalidateProfileCache(cache, [cacheKey])
    await cache.put(cacheKey, toCacheableResponse(response.clone()))
    await recordProfileCacheKey(env, bundle.id, cacheKey)
  }
  return finalizeResponse(request, response, false)
}


function finalizeResponse(request: Request, response: Response, fromCache: boolean): Response {
  const headers = new Headers(response.headers)
  headers.set('x-subfuse-cache', fromCache ? 'HIT' : 'MISS')
  // 缓存副本带 s-maxage 才能进 Cache API；对客户端始终是 no-cache + ETag 复验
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

function resolveTarget(bundle: ProfileBundle, params: SubParams): string {
  if (params.target) return params.target.toLowerCase()
  const fromUa = detectTargetFromUa(params.ua)
  return fromUa ?? bundle.default_target
}

function contentTypeSuffix(contentType: string): string {
  if (contentType.includes('yaml')) return ''
  if (contentType.includes('json')) return '.json'
  return '.txt'
}

// ---------------------------------------------------------------------------
// age 加密输出
// ---------------------------------------------------------------------------

async function renderAgeOutput(
  env: Env,
  ring: KeyRing,
  bundle: ProfileBundle,
  passphraseEnc: string | null,
  target: string,
  mode: string,
  sbVer: string | null,
  armor: boolean,
): Promise<Response> {
  if (bundle.encrypt_mode === 'none') {
    return new Response('未启用加密输出', { status: 404, headers: { 'x-robots-tag': 'noindex' } })
  }
  const built = await buildRender(env, ring, bundle, target, mode, sbVer)
  if (!built.ok) return notFound()

  let ageReq: Record<string, unknown>
  if (bundle.encrypt_mode === 'age_x25519') {
    const recipients = (bundle.age_recipient ?? '')
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (recipients.length === 0) {
      return new Response('age 公钥未配置', { status: 503 })
    }
    ageReq = {
      mode: 'x25519',
      recipients,
      encoding: 'utf8',
      data: built.content,
      armor,
    }
  } else {
    if (!passphraseEnc) {
      return new Response('age 口令未配置', { status: 503 })
    }
    const passphrase = await open(ring, passphraseEnc, {
      table: 'profiles',
      column: 'passphrase_enc',
      key: String(bundle.id),
    })
    ageReq = {
      mode: 'passphrase',
      passphrase,
      encoding: 'utf8',
      data: built.content,
      armor,
    }
  }

  const aged = wasmAgeEncrypt(ageReq)
  if (!aged.ok || !aged.ciphertext) {
    return new Response(aged.error?.message ?? '加密失败', { status: 500 })
  }

  let body: string
  if (armor) {
    body = aged.ciphertext
  } else {
    // base64 → 二进制
    const bin = atob(aged.ciphertext)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const headers = new Headers({
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${bundle.name.replace(/[^\x20-\x7E]/g, '').replace(/"/g, '') || 'config'}.yaml.age"`,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
    })
    return new Response(bytes, { status: 200, headers })
  }

  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-disposition': `attachment; filename="${bundle.name.replace(/[^\x20-\x7E]/g, '').replace(/"/g, '') || 'config'}.yaml.age"`,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
    },
  })
}

// ---------------------------------------------------------------------------
// 错误响应
// ---------------------------------------------------------------------------

function notFound(): Response {
  return new Response('订阅不存在', { status: 404, headers: { 'x-robots-tag': 'noindex', 'cache-control': 'no-store' } })
}

function disabled(): Response {
  return new Response('订阅已停用', { status: 403, headers: { 'x-robots-tag': 'noindex', 'cache-control': 'no-store' } })
}

function notAuthorized(): Response {
  return new Response('缺少或错误的访问口令', { status: 401, headers: { 'x-robots-tag': 'noindex' } })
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
