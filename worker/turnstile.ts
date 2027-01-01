/**
 * Cloudflare Turnstile 人机验证（只用于登录）。
 *
 * 配置存在 D1 的 `settings` 表里，在界面「设置」页改：
 *   turnstile.site_key   站点公钥（前端渲染组件用，明文）
 *   turnstile.secret_key 私钥（服务端 siteverify 用，加密存储）
 *
 * 为什么不放 Worker 环境变量：这两项是**会变的运营配置**（换域名就要换 key），
 * 改一次不该要求重新部署。引导期凭据（MASTER_KEY / ADMIN_USERNAME / ADMIN_PASSWORD）
 * 才留在环境变量 —— 没有它们读不了库里的密文。
 *
 * 启用条件是「勾选了启用 + 两个 key 都有」：
 *   - 未勾选启用 → 登录不做人机验证
 *   - 勾选了但 key 不全 → 503 CONFIGURATION_ERROR，绝不静默跳过
 *     （静默跳过会让人以为校验开着）
 */
import { ApiError, type Env } from './env'
import { parseMasterKeys } from './crypto'
import { getSecretSetting, getSetting } from './db'

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const VERIFY_TIMEOUT_MS = 8_000

/** settings 表里的键 */
export const SETTING_TURNSTILE_ENABLED = 'turnstile.enabled'
export const SETTING_TURNSTILE_SITE_KEY = 'turnstile.site_key'
export const SETTING_TURNSTILE_SECRET_KEY = 'turnstile.secret_key'

export type TurnstileGate =
  | { state: 'disabled' }
  | { state: 'broken'; message: string }
  | { state: 'required'; siteKey: string; secretKey: string }

export interface TurnstileSettings {
  enabled: boolean
  siteKey: string
  hasSecret: boolean
}

async function readConfig(env: Env) {
  const ring = parseMasterKeys(env.MASTER_KEY)
  const [enabled, siteKey, secret] = await Promise.all([
    getSetting(env, SETTING_TURNSTILE_ENABLED),
    getSetting(env, SETTING_TURNSTILE_SITE_KEY),
    ring.keys.length > 0 ? getSecretSetting(env, ring, SETTING_TURNSTILE_SECRET_KEY) : Promise.resolve(null),
  ])
  return { enabled: enabled === '1', siteKey: siteKey ?? '', secret }
}

/** 读当前配置（设置页用，不返回私钥明文） */
export async function readTurnstileSettings(env: Env): Promise<TurnstileSettings> {
  const { enabled, siteKey, secret } = await readConfig(env)
  return { enabled, siteKey, hasSecret: Boolean(secret) }
}

export function validateTurnstile(settings: TurnstileSettings): string | null {
  if (!settings.enabled) return null
  if (!settings.siteKey) return '启用人机验证需要填写站点公钥'
  if (!settings.hasSecret) return '启用人机验证需要填写私钥'
  return null
}

/** 运行时若数据库配置不完整，继续拒绝登录。 */
export async function turnstileGate(env: Env): Promise<TurnstileGate> {
  const { enabled, siteKey, secret } = await readConfig(env)
  if (!enabled) return { state: 'disabled' }
  const message = validateTurnstile({ enabled, siteKey, hasSecret: Boolean(secret) })
  if (message || !secret) return { state: 'broken', message: message ?? '缺少私钥' }
  return { state: 'required', siteKey, secretKey: secret }
}

/** 给前端的站点公钥；未启用（或配置不完整）时返回空字符串 */
export async function turnstileSiteKey(env: Env): Promise<string> {
  const gate = await turnstileGate(env)
  return gate.state === 'required' ? gate.siteKey : ''
}

/** 校验令牌。返回 true 才放行；上游异常抛 503，不当作通过 */
export async function verifyTurnstile(env: Env, token: string, remoteIp?: string | null): Promise<boolean> {
  const gate = await turnstileGate(env)
  if (gate.state === 'disabled') return true
  if (gate.state === 'broken') throw new ApiError(503, 'CONFIGURATION_ERROR', gate.message)

  const trimmed = token.trim()
  if (!trimmed) return false

  const form = new URLSearchParams({ secret: gate.secretKey, response: trimmed })
  if (remoteIp) form.set('remoteip', remoteIp)

  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    })
    if (!res.ok) {
      throw new ApiError(503, 'TURNSTILE_UNAVAILABLE', `人机校验服务返回 HTTP ${res.status}`)
    }
    const data = (await res.json()) as { success?: boolean; 'error-codes'?: string[] }
    return data.success === true
  } catch (err) {
    if (err instanceof ApiError) throw err
    throw new ApiError(503, 'TURNSTILE_UNAVAILABLE', '人机校验服务暂时不可用')
  }
}
