/**
 * 变更驱动预生成：数据一变就把 Profile 的默认渲染产物算好落库。
 */
import type { Env } from './env'
import { parseMasterKey, type MasterKey } from './crypto'
import { getProfile, listProfiles } from './db'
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

/** 为单个 Profile 预生成默认变体产物 */
export async function pregenerateProfile(
  env: Env,
  masterKey: MasterKey,
  profileId: number,
): Promise<PregenerateResult | null> {
  const row = await getProfile(env, profileId)
  if (!row) return null
  if (row.enabled !== 1) return null

  const variant = variantKey(DEFAULT_SUBSCRIPTION_TARGET)
  const started = Date.now()
  const bundle = {
    id: row.id,
    name: row.name,
    token: '',
    enabled: row.enabled === 1,
    revision: row.revision,
    sort_order: row.sort_order,
    group_count: 0,
    node_count: 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }

  const built = await buildRender(env, masterKey, bundle, DEFAULT_SUBSCRIPTION_TARGET)
  const ms = Date.now() - started
  if (!built.ok) {
    await pruneArtifacts(env, profileId, row.revision)
    return { profile_id: profileId, variant, revision: row.revision, stored: false, bytes: 0, ms, reason: 'empty' }
  }

  const stored = await writeArtifact(
    env,
    masterKey,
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
  const masterKey = parseMasterKey(env.MASTER_KEY)
  if (!masterKey) return []
  const unique = [...new Set(profileIds)].filter((id) => Number.isFinite(id) && id > 0)
  const out: PregenerateResult[] = []
  for (const id of unique) {
    try {
      const res = await pregenerateProfile(env, masterKey, id)
      if (res) out.push(res)
    } catch {
      // 单个 Profile 失败不影响其他
    }
  }
  return out
}

export async function pregenerateAll(env: Env): Promise<PregenerateResult[]> {
  const masterKey = parseMasterKey(env.MASTER_KEY)
  if (!masterKey) return []
  const profiles = await listProfiles(env, masterKey)
  return pregenerateProfiles(
    env,
    profiles.filter((p) => p.enabled).map((p) => p.id),
  )
}
