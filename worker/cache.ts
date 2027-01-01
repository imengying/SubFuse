/**
 * Cache API：订阅产物的边缘缓存与精确失效。
 * key 内嵌 `r<revision>`：即使旧 key 删除失败也立刻不可达。
 */
import { createHash } from './hash'

export const CACHE_ORIGIN = 'https://subfuse-cache.internal'
export const CACHE_TTL_SECONDS = 600

export interface CacheLike {
  match(key: string): Promise<Response | undefined>
  put(key: string, response: Response): Promise<void>
  delete(key: string): Promise<boolean>
}

export function resolveCache(): CacheLike | null {
  const anyCaches = (globalThis as unknown as { caches?: { default?: CacheLike } }).caches
  return anyCaches?.default ?? null
}

export function negativeCacheKey(kind: string, credential: string): string {
  return `${CACHE_ORIGIN}/negative/v1/${kind}/${encodeURIComponent(credential)}`
}

/** 把输入哈希成短串，避免 Cache key 里直接出现 token / 长 query */
export function shortHash(input: string): string {
  return createHash(input)
}

export async function readNegativeCache(cache: CacheLike | null, key: string): Promise<string | null> {
  if (!cache) return null
  try {
    const hit = await cache.match(key)
    if (!hit) return null
    return (await hit.text()).trim() || null
  } catch {
    return null
  }
}

export async function writeNegativeCache(
  cache: CacheLike | null,
  key: string,
  kind: string,
  ttlSeconds = 60,
): Promise<void> {
  if (!cache) return
  try {
    await cache.put(
      key,
      new Response(kind, { headers: { 'cache-control': `public, max-age=${ttlSeconds}` } }),
    )
  } catch {
    // Cache API 不可用时静默降级
  }
}

/**
 * Cache API 只保存「可缓存」响应：`no-cache` 的 TTL 为 0，put 后立刻不可命中。
 * 因此写入缓存的副本用 `s-maxage` 给出正 TTL；返回给客户端的响应仍是
 * `no-cache` + ETag 重新验证。
 */
export function toCacheableResponse(response: Response, ttlSeconds = CACHE_TTL_SECONDS): Response {
  const headers = new Headers(response.headers)
  headers.set('cache-control', `public, s-maxage=${ttlSeconds}, max-age=0`)
  return new Response(response.body, { status: response.status, headers })
}

export async function invalidateProfileCache(cache: CacheLike | null, keys: string[]): Promise<void> {
  if (!cache) return
  await Promise.all(keys.map((k) => cache.delete(k).catch(() => false)))
}
