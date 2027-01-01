/** HTTP 工具：JSON 响应、错误映射、请求体解析、安全头 */

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

export function errorResponse(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status)
}

export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
}

export function withSecurityHeaders(headers: Headers | Record<string, string>): Headers {
  const h = headers instanceof Headers ? new Headers(headers) : new Headers(headers)
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!h.has(k)) h.set(k, v)
  }
  return h
}

export async function readJson<T>(request: Request, maxBytes = 256 * 1024): Promise<T> {
  const text = await request.text()
  if (text.length > maxBytes) {
    throw new Error('请求体过大')
  }
  if (!text.trim()) return {} as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error('请求体不是有效 JSON')
  }
}

export function clientIp(request: Request): string {
  const cf = request.headers.get('cf-connecting-ip')
  if (cf) return cf
  const xff = request.headers.get('x-forwarded-for')
  if (xff) return xff.split(',')[0].trim()
  return '127.0.0.1'
}

export function clientUa(request: Request): string {
  return (request.headers.get('user-agent') ?? '').slice(0, 512)
}
