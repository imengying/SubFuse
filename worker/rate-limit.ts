/**
 * 限流：优先 Workers 原生 Rate Limiting binding，其次进程内固定窗口回退（带键数上限防泄漏）。
 * 策略常量与 wrangler.toml binding 的 limit/period 保持一致。
 */
import type { Env } from './env'

export interface RateLimitPolicy {
  limit: number
  windowSeconds: number
}

export const API_POLICY: RateLimitPolicy = { limit: 60, windowSeconds: 60 }
export const AUTH_POLICY: RateLimitPolicy = { limit: 5, windowSeconds: 60 }
// 订阅与凭据维度共用 RATE_LIMITER binding（wrangler.toml：60/60s）
export const SUB_IP_POLICY: RateLimitPolicy = { limit: 60, windowSeconds: 60 }
export const SUB_CREDENTIAL_POLICY: RateLimitPolicy = { limit: 60, windowSeconds: 60 }

export interface RateLimitResult {
  allowed: boolean
  retryAfterSeconds: number
}

const MAX_MEMORY_BUCKETS = 10_000
const memoryBuckets = new Map<string, { count: number; resetAt: number }>()

function pruneMemoryBuckets(now: number): void {
  if (memoryBuckets.size < MAX_MEMORY_BUCKETS) return
  for (const [k, v] of memoryBuckets) {
    if (v.resetAt <= now) memoryBuckets.delete(k)
  }
  while (memoryBuckets.size >= MAX_MEMORY_BUCKETS) {
    const oldest = memoryBuckets.keys().next().value
    if (oldest === undefined) break
    memoryBuckets.delete(oldest)
  }
}

function memoryHit(key: string, policy: RateLimitPolicy): RateLimitResult {
  const now = Date.now()
  const entry = memoryBuckets.get(key)
  if (!entry || entry.resetAt <= now) {
    pruneMemoryBuckets(now)
    memoryBuckets.set(key, { count: 1, resetAt: now + policy.windowSeconds * 1000 })
    return { allowed: true, retryAfterSeconds: 0 }
  }
  entry.count += 1
  if (entry.count > policy.limit) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) }
  }
  return { allowed: true, retryAfterSeconds: 0 }
}

export async function consumeRateLimit(
  env: Env,
  binding: 'RATE_LIMITER' | 'RATE_LIMITER_AUTH' | null,
  key: string,
  policy: RateLimitPolicy,
): Promise<RateLimitResult> {
  const limiter = binding ? env[binding] : undefined
  if (limiter && typeof limiter === 'object' && 'limit' in limiter) {
    try {
      const result = await limiter.limit({ key })
      if (!result.success) {
        return { allowed: false, retryAfterSeconds: policy.windowSeconds }
      }
      return { allowed: true, retryAfterSeconds: 0 }
    } catch {
      // binding 抛错时退回内存计数，不静默放行
    }
  }
  return memoryHit(key, policy)
}

export function resetMemoryRateLimits(): void {
  memoryBuckets.clear()
}
