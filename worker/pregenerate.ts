/**
 * 变更驱动预生成：数据一变就把 Profile 的默认渲染产物算好落库。
 */
import type { Env } from './env'
import { parseMasterKeys, type KeyRing } from './crypto'
import { getProfile, listProfiles, type ProfileRow } from './db'
import { buildRender, variantKey } from './subscription/build'
import { DEFAULT_SUBSCRIPTION_TARGET } from './subscription/ua'
import { writeArtifact, pruneArtifacts } from './artifact'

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
  return variantKey(DEFAULT_SUBSCRIPTION_TARGET, row.template_mode)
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
  const bundle = {
    id: row.id,
    name: row.name,
    token: '',
    enabled: row.enabled === 1,
    template_mode: row.template_mode,
    revision: row.revision,
    sort_order: row.sort_order,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }

  const built = await buildRender(env, ring, bundle, DEFAULT_SUBSCRIPTION_TARGET, row.template_mode)
  const ms = Date.now() - started
  if (!built.ok) {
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
      node_count: built.nodeCount,
      etag: built.etag,
    },
    ms,
  )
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

export async function pregenerateAll(env: Env): Promise<PregenerateResult[]> {
  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) return []
  const profiles = await listProfiles(env, ring)
  return pregenerateProfiles(
    env,
    profiles.filter((p) => p.enabled).map((p) => p.id),
  )
}
