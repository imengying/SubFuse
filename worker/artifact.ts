/**
 * 渲染产物表（D1）：变更驱动预生成 + 读路径直取。
 *
 * 为什么放 D1 而不是 KV：
 *   1. 项目红线只有 Workers + D1 + Static Assets + Cache API，没有 KV；
 *   2. 产物按 (profile_id, revision, variant) 唯一，随 revision 自然失效，不需要额外清理；
 *   3. 单行上限 2 MiB：超过 1 MiB 的产物不落库，回退到现场渲染。
 *
 * 注意：产物里含凭据（节点明文），落库前用 MASTER_KEY 加密，AAD 绑定三元组。
 */
import type { Env } from './env'
import { open, seal, type KeyRing } from './crypto'
import type { SubscriptionUserinfo } from './subscription/headers'

/** 超过这个大小的产物不落库（D1 单行 2 MiB 上限，留一半余量） */
export const ARTIFACT_MAX_BYTES = 1024 * 1024

export interface ArtifactPayload {
  content_type: string
  content: string
  filtered: { node_key: string; name: string; protocol: string; reason: string }[]
  warnings: string[]
  userinfo: SubscriptionUserinfo | null
  node_count: number
  /**
   * 预生成时算好的 ETag（W/"<fnv>"）。
   * 存进产物是为了省掉「每次请求对整份正文再做一次哈希」——
   * 143KB 正文的 FNV 循环实测 1.4–3ms，是预生成路径上最大的一笔可省 CPU。
   */
  etag?: string
}

interface ArtifactRow {
  entry_enc: string
  bytes: number
  node_count: number
}

function ctx(profileId: number, revision: number, variant: string) {
  return { table: 'rendered_artifacts', column: 'entry_enc', key: `${profileId}:${revision}:${variant}` }
}

export async function readArtifact(
  env: Env,
  ring: KeyRing,
  profileId: number,
  revision: number,
  variant: string,
): Promise<ArtifactPayload | null> {
  const row = await env.DB.prepare(
    'SELECT entry_enc, bytes, node_count FROM rendered_artifacts WHERE profile_id = ? AND revision = ? AND variant = ?',
  )
    .bind(profileId, revision, variant)
    .first<ArtifactRow>()
  if (!row) return null
  try {
    const text = await open(ring, row.entry_enc, ctx(profileId, revision, variant))
    return JSON.parse(text) as ArtifactPayload
  } catch {
    // 解密失败（MASTER_KEY 轮换 / 数据损坏）：当作未命中，让调用方现场重建
    return null
  }
}

export interface WriteArtifactResult {
  stored: boolean
  bytes: number
  reason?: string
}

export async function writeArtifact(
  env: Env,
  ring: KeyRing,
  profileId: number,
  revision: number,
  variant: string,
  payload: ArtifactPayload,
  buildMs = 0,
): Promise<WriteArtifactResult> {
  const text = JSON.stringify(payload)
  const bytes = text.length
  if (bytes > ARTIFACT_MAX_BYTES) {
    return { stored: false, bytes, reason: 'artifact_too_large' }
  }
  try {
    const enc = await seal(ring, text, ctx(profileId, revision, variant))
    await env.DB.prepare(
      `INSERT OR REPLACE INTO rendered_artifacts
         (profile_id, revision, variant, entry_enc, bytes, node_count, build_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(profileId, revision, variant, enc, bytes, payload.node_count, buildMs, Date.now())
      .run()
    return { stored: true, bytes }
  } catch (err) {
    return { stored: false, bytes, reason: err instanceof Error ? err.message : 'write_failed' }
  }
}

/** 清掉该 profile 的所有旧 revision 产物（revision 递增后调用，防止表无限增长） */
export async function pruneArtifacts(env: Env, profileId: number, keepRevision: number): Promise<void> {
  try {
    await env.DB.prepare('DELETE FROM rendered_artifacts WHERE profile_id = ? AND revision <> ?')
      .bind(profileId, keepRevision)
      .run()
  } catch {
    // 清理失败不影响主流程
  }
}
