/**
 * 变更驱动预生成：数据一变就把 Profile 的渲染产物算好落库。
 *
 * 触发点：
 *   1. 管理端改动（节点绑定、策略组、订阅设置、改名、清理）之后 —— 走 `pregenerateProfiles`
 *   2. Cron 刷新之后 —— 刷新会递增受影响 Profile 的 revision，顺带重建
 *
 * 只预生成「默认变体」（profile.default_target × template_mode × 无 sb_ver），
 * 因为这是 UA 自适应命中的主路径；其余 target 覆盖仍走现场渲染。
 */
import type { Env } from './env'
import { parseMasterKeys, type KeyRing } from './crypto'
import { getProfile, listProfiles, type ProfileRow } from './db'
import { buildRender, variantKey } from './subscription/build'
import { writeArtifact, pruneArtifacts } from './artifact'
import type { SubscriptionUserinfo } from './subscription/headers'

export interface PregenerateResult {
  profile_id: number
  variant: string
  revision: number
  stored: boolean
  bytes: number
  ms: number
  reason?: string
}

function defaultVariant(row: ProfileRow): string {
  return variantKey(row.default_target, row.template_mode, null)
}

/** 为单个 Profile 预生成默认变体产物 */
export async function pregenerateProfile(
  env: Env,
  ring: KeyRing,
  profileId: number,
): Promise<PregenerateResult | null> {
  const row = await getProfile(env, profileId)
  if (!row) return null
  if (row.enabled !== 1) return null

  const variant = defaultVariant(row)
  const started = Date.now()
  // 渲染链路不需要明文 token，这里不解密（省一次 AES-256-GCM 解密）
  const bundle = {
    id: row.id,
    name: row.name,
    token: '',
    enabled: row.enabled === 1,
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

  const built = await buildRender(env, ring, bundle, row.default_target, row.template_mode, null)
  const ms = Date.now() - started
  if (!built.ok) {
    // 空订阅：删掉旧产物，让 /sub 走负缓存路径
    await pruneArtifacts(env, profileId, row.revision)
    return { profile_id: profileId, variant, revision: row.revision, stored: false, bytes: 0, ms, reason: 'empty' }
  }

  const stored = await writeArtifact(
    env,
    ring,
    profileId,
    row.revision,
    variant,
    {
      content_type: built.contentType,
      content: built.content,
      filtered: built.filtered,
      warnings: built.warnings,
      userinfo: built.userinfo as SubscriptionUserinfo | null,
      node_count: built.nodeCount,
      etag: built.etag,
    },
    ms,
  )
  // 只保留当前 revision 的产物，防止表随 revision 增长
  await pruneArtifacts(env, profileId, row.revision)
  return {
    profile_id: profileId,
    variant,
    revision: row.revision,
    stored: stored.stored,
    bytes: stored.bytes,
    ms,
    reason: stored.reason,
  }
}

/** 预生成指定 Profile 列表（去重；失败不抛，返回明细） */
export async function pregenerateProfiles(env: Env, profileIds: number[]): Promise<PregenerateResult[]> {
  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) return []
  const unique = [...new Set(profileIds)].filter((id) => Number.isFinite(id) && id > 0)
  const out: PregenerateResult[] = []
  for (const id of unique) {
    try {
      const res = await pregenerateProfile(env, ring, id)
      if (res) out.push(res)
    } catch {
      // 单个 Profile 失败不影响其他
    }
  }
  return out
}

/** 预生成所有启用的 Profile（Cron 刷新后调用） */
export async function pregenerateAll(env: Env): Promise<PregenerateResult[]> {
  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) return []
  const profiles = await listProfiles(env, ring)
  return pregenerateProfiles(
    env,
    profiles.filter((p) => p.enabled).map((p) => p.id),
  )
}
