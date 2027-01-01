/** Worker 运行时环境绑定 */
export interface Env {
  DB: D1Database
  ASSETS: Fetcher
  /** 32 字节主密钥（openssl rand -hex 32 生成的 64 位十六进制字符） */
  MASTER_KEY?: string
  ADMIN_USERNAME?: string
  ADMIN_PASSWORD?: string
  APP_NAME?: string
  LOG_LEVEL?: string
  RATE_LIMITER?: RateLimitBinding
  RATE_LIMITER_AUTH?: RateLimitBinding
}

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export class ApiError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}
