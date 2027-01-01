/**
 * 渲染产物表（D1）：变更驱动预生成 + 读路径直取。
 */
import type { Env } from './env'
import { open, seal, type MasterKey } from './crypto'

/** 超过这个大小的产物不落库（D1 单行 2 MiB 上限，留一半余量） */
export const ARTIFACT_MAX_BYTES = 1024 * 1024

export interface ArtifactPayload {
  content_type: string
  content: string
  filtered: { node_key: string; name: string; protocol: string; reason: string }[]
  warnings: string[]
  node_count: number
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
  masterKey: MasterKey,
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
    const text = await open(masterKey, row.entry_enc, ctx(profileId, revision, variant))
    return JSON.parse(text) as ArtifactPayload
  } catch {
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
  masterKey: MasterKey,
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
    const enc = await seal(masterKey, text, ctx(profileId, revision, variant))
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
