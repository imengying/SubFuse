/**
 * `/s/:code` 短码解析与管理。
 *
 * 设计取舍：
 *   短码只是「profile_id 的另一把钥匙」，与 token 等价输出同一份配置，
 *   但可以单独轮换/吊销而不影响 token 链接（适合贴到公开场合、临时分享）。
 *   短码 16 字符 base64url（96 bit 熵），足够抗枚举；查不到时进负缓存。
 */
import type { Env } from './env'
import { randomBytes, toBase64Url } from './crypto'

function generateCode(): string {
  return toBase64Url(randomBytes(12))
}

/** 解析短码 → profile_id（查不到返回 null） */
export async function resolveShortCode(env: Env, code: string): Promise<number | null> {
  if (!code || code.length > 64) return null
  const row = await env.DB.prepare('SELECT profile_id FROM profile_short_codes WHERE code = ?')
    .bind(code)
    .first<{ profile_id: number }>()
  return row?.profile_id ?? null
}

export async function getShortCodeForProfile(env: Env, profileId: number): Promise<string | null> {
  const row = await env.DB.prepare('SELECT code FROM profile_short_codes WHERE profile_id = ?')
    .bind(profileId)
    .first<{ code: string }>()
  return row?.code ?? null
}

/** 幂等签发：已有短码就返回现有值（与 rotate 区分） */
export async function ensureShortCode(env: Env, profileId: number): Promise<string> {
  const existing = await getShortCodeForProfile(env, profileId)
  if (existing) return existing
  return issueFreshCode(env, profileId)
}

/** 轮换：替换为新短码，旧码立即失效 */
export async function rotateShortCode(env: Env, profileId: number): Promise<string> {
  return issueFreshCode(env, profileId)
}

async function issueFreshCode(env: Env, profileId: number): Promise<string> {
  // 冲突概率极低（96 bit），仍然重试几次以免同码挤掉别的订阅
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = generateCode()
    const exists = await env.DB.prepare('SELECT 1 AS x FROM profile_short_codes WHERE code = ?')
      .bind(code)
      .first<{ x: number }>()
    if (exists) continue
    await env.DB.prepare(
      `INSERT INTO profile_short_codes (code, profile_id, created_at) VALUES (?, ?, ?)
       ON CONFLICT (profile_id) DO UPDATE SET code = excluded.code, created_at = excluded.created_at`,
    )
      .bind(code, profileId, Date.now())
      .run()
    return code
  }
  throw new Error('短码签发失败（多次冲突）')
}

export async function revokeShortCode(env: Env, profileId: number): Promise<void> {
  await env.DB.prepare('DELETE FROM profile_short_codes WHERE profile_id = ?').bind(profileId).run()
}
