/**
 * 带 SSRF 防护与体积上限的文本抓取。
 * `timeoutMs` 是整次调用总预算：重试与退避都从同一预算里扣。
 * 重定向逐跳复验 DNS/IP（每跳重新 validatePublicHttpUrl）。
 */
import { validatePublicHttpUrl } from './ssrf'

export class FetchBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FetchBlockedError'
  }
}

export class TooManyRedirectsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TooManyRedirectsError'
  }
}

export class ResponseTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ResponseTooLargeError'
  }
}

export interface SafeFetchOptions {
  userAgent: string
  timeoutMs?: number
  maxRedirects?: number
  maxBytes?: number
  maxRetries?: number
  headers?: Record<string, string>
}

export interface SafeFetchResult {
  status: number
  headers: Record<string, string>
  text: string
  finalUrl: string
}

const DEFAULT_TIMEOUT_MS = 15000
const DEFAULT_MAX_REDIRECTS = 3
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_RETRIES = 2
const RETRYABLE_STATUS = new Set([500, 502, 503, 504, 429])
const ACCEPT_HEADER = 'text/plain, application/yaml, application/x-yaml, */*;q=0.8'
const RESERVED_REQUEST_HEADERS = new Set(['user-agent', 'accept'])

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {}
  headers.forEach((value, key) => {
    record[key.toLowerCase()] = value
  })
  return record
}

function buildRequestHeaders(custom: Record<string, string> | undefined, userAgent: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(custom ?? {})) {
    if (RESERVED_REQUEST_HEADERS.has(name.toLowerCase())) continue
    headers[name] = value
  }
  headers['User-Agent'] = userAgent
  headers.Accept = ACCEPT_HEADER
  return headers
}

async function readBodyWithLimit(response: Response, budget: { remainingBytes: number }): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    totalBytes += value.byteLength
    if (totalBytes > budget.remainingBytes) {
      await reader.cancel('response too large').catch(() => undefined)
      throw new ResponseTooLargeError('响应超过大小上限')
    }
    chunks.push(value)
  }
  budget.remainingBytes -= totalBytes
  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

export function resolveAttemptTimeoutMs(deadlineMs: number, nowMs: number): number | null {
  const remaining = deadlineMs - nowMs
  return remaining > 0 ? remaining : null
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function safeFetchText(inputUrl: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const validation = validatePublicHttpUrl(inputUrl)
  if (!validation.ok) throw new FetchBlockedError(validation.reason)

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const budget = { remainingBytes: options.maxBytes ?? DEFAULT_MAX_BYTES }
  const deadline = Date.now() + timeoutMs

  let lastError: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (attempt > 0) {
      const backoff = Math.min(1000, 200 * attempt)
      const remaining = resolveAttemptTimeoutMs(deadline, Date.now())
      if (remaining === null) break
      await sleep(Math.min(backoff, remaining))
    }
    const attemptTimeout = resolveAttemptTimeoutMs(deadline, Date.now())
    if (attemptTimeout === null) break

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), attemptTimeout)
    try {
      const result = await fetchFollowingRedirects(inputUrl, {
        controller,
        maxRedirects,
        budget,
        headers: buildRequestHeaders(options.headers, options.userAgent),
      })
      clearTimeout(timer)
      if (RETRYABLE_STATUS.has(result.status) && attempt < maxRetries) {
        lastError = new Error(`上游返回 ${result.status}`)
        continue
      }
      return result
    } catch (err) {
      clearTimeout(timer)
      if (err instanceof FetchBlockedError || err instanceof TooManyRedirectsError || err instanceof ResponseTooLargeError) {
        throw err
      }
      lastError = err
      if (attempt >= maxRetries) break
    }
  }
  throw lastError instanceof Error ? lastError : new Error('上游抓取失败')
}

interface RedirectContext {
  controller: AbortController
  maxRedirects: number
  budget: { remainingBytes: number }
  headers: Record<string, string>
}

async function fetchFollowingRedirects(startUrl: string, ctx: RedirectContext): Promise<SafeFetchResult> {
  let currentUrl = startUrl
  for (let hop = 0; hop <= ctx.maxRedirects; hop += 1) {
    const check = validatePublicHttpUrl(currentUrl)
    if (!check.ok) throw new FetchBlockedError(check.reason)

    const response = await fetch(currentUrl, {
      method: 'GET',
      headers: ctx.headers,
      redirect: 'manual',
      signal: ctx.controller.signal,
    })

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) throw new FetchBlockedError('重定向缺少 Location')
      if (hop === ctx.maxRedirects) throw new TooManyRedirectsError('重定向次数过多')
      const next = new URL(location, currentUrl).toString()
      const nextCheck = validatePublicHttpUrl(next)
      if (!nextCheck.ok) throw new FetchBlockedError(`重定向目标被拒绝: ${nextCheck.reason}`)
      currentUrl = next
      await response.body?.cancel().catch(() => undefined)
      continue
    }

    const text = await readBodyWithLimit(response, ctx.budget)
    return {
      status: response.status,
      headers: headersToRecord(response.headers),
      text,
      finalUrl: currentUrl,
    }
  }
  throw new TooManyRedirectsError('重定向次数过多')
}
