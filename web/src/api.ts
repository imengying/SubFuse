/**
 * 统一 API 客户端：所有请求走这里。
 * - cookie 会话（credentials: same-origin）
 * - cache: 'no-store'
 * - 401 → 触发统一的登出回调
 * - 错误消息统一从 `{error:{code,message}}` 里解析
 */

export interface ApiErrorShape {
  code?: string
  message?: string
}

export class ApiRequestError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiRequestError'
    this.status = status
    this.code = code
  }
}

export interface ApiClientOptions {
  onUnauthorized?: () => void
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 30_000

export function createApiClient(options: ApiClientOptions = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    try {
      response = await fetch(path, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...((init.headers as Record<string, string> | undefined) ?? {}),
        },
      })
    } catch (err) {
      clearTimeout(timer)
      if (err instanceof Error && err.name === 'AbortError') {
        throw new ApiRequestError(0, 'TIMEOUT', '请求超时，请稍后重试')
      }
      throw new ApiRequestError(0, 'NETWORK', '网络异常，请检查连接')
    }
    clearTimeout(timer)

    if (!response.ok) {
      // 只读一次响应体：message 与 code 都在同一个 JSON 里，读两遍会因 body 已消耗而抛错
      const { message, code } = await readErrorPayload(response)
      if (response.status === 401) options.onUnauthorized?.()
      throw new ApiRequestError(response.status, code, message)
    }
    if (response.status === 204) return undefined as T
    const text = await response.text()
    if (!text) return undefined as T
    try {
      return JSON.parse(text) as T
    } catch {
      throw new ApiRequestError(response.status, 'BAD_RESPONSE', '服务端返回了无法解析的内容')
    }
  }

  return {
    get: <T>(path: string) => request<T>(path),
    post: <T>(path: string, body?: unknown) =>
      request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }),
    put: <T>(path: string, body?: unknown) =>
      request<T>(path, { method: 'PUT', body: body === undefined ? undefined : JSON.stringify(body) }),
    del: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
    request,
  }
}

export type ApiClient = ReturnType<typeof createApiClient>

/** 一次读完错误响应体，同时取出人类可读的 message 与机器可读的 code */
async function readErrorPayload(response: Response): Promise<{ message: string; code: string }> {
  const fallbackMessage = fallbackByStatus(response.status)
  try {
    const text = await response.text()
    if (!text) return { message: fallbackMessage, code: 'UNKNOWN' }
    try {
      const payload = JSON.parse(text) as { error?: ApiErrorShape; message?: string }
      return {
        message: payload.error?.message ?? payload.message ?? fallbackMessage,
        code: payload.error?.code ?? 'UNKNOWN',
      }
    } catch {
      return { message: text.slice(0, 200) || fallbackMessage, code: 'UNKNOWN' }
    }
  } catch {
    return { message: fallbackMessage, code: 'UNKNOWN' }
  }
}

function fallbackByStatus(status: number): string {
  switch (status) {
    case 400:
      return '请求参数有误'
    case 401:
      return '未登录或会话已失效'
    case 403:
      return '没有权限执行该操作'
    case 404:
      return '资源不存在'
    case 429:
      return '请求过于频繁，请稍后再试'
    case 502:
    case 503:
      return '上游服务暂时不可用'
    default:
      return `请求失败（${status}）`
  }
}

export function apiErrorMessage(err: unknown): string {
  if (err instanceof ApiRequestError) return err.message
  if (err instanceof Error) return err.message
  return '未知错误'
}
