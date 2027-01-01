/**
 * D1 仓储：订阅源、节点池（含刷新继承）、Profile、节点分组（含 db.batch 级联清理）。
 * 所有敏感列以 `*_enc` 加密存储，读写走 crypto.seal / open。
 */
import { ApiError, type Env } from './env'
import { open, randomToken, seal, sha256Hex, type MasterKey } from './crypto'
import { chunked, placeholders } from './sql'

export interface SourceRow {
  id: number
  name: string
  kind: 'remote' | 'manual'
  enabled: number
  sort_order: number
  fetch_interval_minutes: number
  url_enc: string | null
  user_agent: string | null
  last_refresh_at: number | null
  last_success_at: number | null
  last_error: string | null
  last_warnings_json: string
  userinfo_upload: number | null
  userinfo_download: number | null
  userinfo_total: number | null
  userinfo_expire: number | null
  node_count: number
  stale_count: number
  created_at: number
  updated_at: number
}

export interface ProfileRow {
  id: number
  name: string
  token_hash: string
  token_enc: string
  enabled: number
  revision: number
  sort_order: number
  created_at: number
  updated_at: number
}

export interface NodeGroupRow {
  id: number
  profile_id: number
  name: string
  position: number
  created_at: number
  updated_at: number
}

export interface NodeGroupNodeRow {
  group_id: number
  node_key: string
  position: number
  name_override: string | null
  enabled: number
}

export interface NodeGroupBundle extends NodeGroupRow {
  profile_name: string
  nodes: NodeGroupNodeRow[]
}

export interface NodeRow {
  node_key: string
  source_id: number
  protocol: string
  server: string
  port: number
  credential_id: string
  transport_identity: string
  content_hash: string
  name: string
  display_name: string | null
  status: string
  refresh_state: string
  ir_enc: string
  cred_enc: string
  parse_warning: string | null
  edited: number
  first_seen_at: number
  last_seen_at: number
  updated_at: number
}

/** 解密后的节点（供 WASM 与前端使用） */
export interface NodeBundle {
  node_key: string
  ir: Record<string, unknown>
  cred: Record<string, unknown>
  name: string
  display_name: string | null
  protocol: string
  server: string
  port: number
  status: string
  refresh_state: string
  source_id: number
  source_name?: string
  parse_warning: string | null
  /** 人工编辑过：刷新不会覆盖（见 refreshSourceNodes） */
  edited: boolean
}

const sourceCtx = (id: number | string) => ({ table: 'sources', column: 'url_enc', key: String(id) })
const tokenCtx = (id: number | string) => ({ table: 'profiles', column: 'token_enc', key: String(id) })
const irCtx = (key: string) => ({ table: 'nodes', column: 'ir_enc', key })
const credCtx = (key: string) => ({ table: 'nodes', column: 'cred_enc', key })

// ---------------------------------------------------------------------------
// sources
// ---------------------------------------------------------------------------

export interface SourceInput {
  name: string
  kind: 'remote' | 'manual'
  url?: string
  enabled?: boolean
  sort_order?: number
  fetch_interval_minutes?: number
  user_agent?: string | null
}

export async function listSources(env: Env): Promise<SourceRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM sources ORDER BY sort_order ASC, id ASC',
  ).all<SourceRow>()
  return results ?? []
}

export async function getSource(env: Env, id: number): Promise<SourceRow | null> {
  return env.DB.prepare('SELECT * FROM sources WHERE id = ?').bind(id).first<SourceRow>()
}

export async function getSourceUrl(_env: Env, masterKey: MasterKey, row: SourceRow): Promise<string | null> {
  if (!row.url_enc) return null
  return open(masterKey, row.url_enc, sourceCtx(row.id))
}

export async function createSource(env: Env, masterKey: MasterKey, input: SourceInput): Promise<number> {
  const now = Date.now()
  const urlEnc = input.url ? await seal(masterKey, input.url, sourceCtx(0)) : null
  const res = await env.DB.prepare(
    `INSERT INTO sources (name, kind, url_enc, enabled, sort_order, fetch_interval_minutes, user_agent, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      input.name.trim(),
      input.kind,
      urlEnc,
      input.enabled === false ? 0 : 1,
      input.sort_order ?? 0,
      input.fetch_interval_minutes ?? 720,
      input.user_agent ?? null,
      now,
      now,
    )
    .run()
  const id = Number(res.meta?.last_row_id ?? 0)
  if (urlEnc && input.url) {
    const fixed = await seal(masterKey, input.url, sourceCtx(id))
    await env.DB.prepare('UPDATE sources SET url_enc = ? WHERE id = ?').bind(fixed, id).run()
  }
  return id
}

export async function updateSource(env: Env, masterKey: MasterKey, source: SourceRow, input: SourceInput): Promise<number[]> {
  const id = source.id
  const now = Date.now()
  const urlEnc = input.url ? await seal(masterKey, input.url, sourceCtx(id)) : null
  const sets: string[] = ['name = ?', 'enabled = ?', 'updated_at = ?']
  const binds: unknown[] = [input.name.trim(), input.enabled === false ? 0 : 1, now]
  if (urlEnc) {
    sets.push('url_enc = ?')
    binds.push(urlEnc)
  }
  if (input.fetch_interval_minutes !== undefined) {
    sets.push('fetch_interval_minutes = ?')
    binds.push(input.fetch_interval_minutes)
  }
  if (input.user_agent !== undefined) {
    sets.push('user_agent = ?')
    binds.push(input.user_agent)
  }
  if (input.sort_order !== undefined) {
    sets.push('sort_order = ?')
    binds.push(input.sort_order)
  }
  binds.push(id)
  const statements = [env.DB.prepare(`UPDATE sources SET ${sets.join(', ')} WHERE id = ?`).bind(...binds)]
  const ids: number[] = []
  // 来源名称用于重名消歧，停用源只暂停输出，原节点和绑定留待恢复。
  if (source.name !== input.name.trim() || source.enabled !== (input.enabled === false ? 0 : 1)) {
    const { results } = await env.DB.prepare(
      `SELECT DISTINCT g.profile_id FROM nodes n
         JOIN node_group_nodes b ON n.node_key = b.node_key
         JOIN node_groups g ON g.id = b.group_id WHERE n.source_id = ?`,
    ).bind(id).all<{ profile_id: number }>()
    for (const { profile_id } of results) {
      ids.push(profile_id)
      statements.push(bumpProfileRevision(env, profile_id, now))
    }
  }
  await env.DB.batch(statements)
  return ids
}

// ---------------------------------------------------------------------------
// nodes
// ---------------------------------------------------------------------------

export interface ParsedNodeFromWasm {
  node_key: string
  content_hash: string
  credential_id: string
  transport_identity: string
  origin_name: string
  protocol: string
  server: string
  port: number
  ir: Record<string, unknown>
}

export interface RefreshStats {
  added: number
  updated: number
  staled: number
  restored: number
  warnings: number
  affectedProfileIds: number[]
}

function splitCred(ir: Record<string, unknown>): Record<string, unknown> {
  const keys = ['uuid', 'password', 'private_key', 'public_key', 'preshared_key']
  const cred: Record<string, unknown> = {}
  for (const k of keys) {
    if (typeof ir[k] === 'string' && ir[k]) cred[k] = ir[k]
  }
  return cred
}

function syncSourceCounts(env: Env, sourceId: number, now: number): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE sources SET
       node_count = (SELECT COUNT(*) FROM nodes WHERE source_id = ? AND status = 'active'),
       stale_count = (SELECT COUNT(*) FROM nodes WHERE source_id = ? AND status = 'stale'),
       updated_at = ?
     WHERE id = ?`,
  ).bind(sourceId, sourceId, now, sourceId)
}

/** 全量刷新和明确选择按名称替换的手工导入可继承唯一同名节点的绑定。 */
export async function refreshSourceNodes(
  env: Env,
  masterKey: MasterKey,
  sourceId: number,
  parsed: ParsedNodeFromWasm[],
  warnings: unknown[],
  mode: 'replace' | 'merge' | 'merge_by_name' = 'replace',
): Promise<RefreshStats> {
  const now = Date.now()
  const existing = await env.DB.prepare(
    'SELECT node_key, content_hash, name, display_name, status, edited FROM nodes WHERE source_id = ?',
  )
    .bind(sourceId)
    .all<{ node_key: string; content_hash: string; name: string; display_name: string | null; status: string; edited: number }>()
  const byKey = new Map((existing.results ?? []).map((r) => [r.node_key, r]))

  const aliasMap = new Map<string, string>()
  if (mode === 'replace') {
    const { results } = await env.DB.prepare(
      'SELECT origin_name, node_key FROM source_node_aliases WHERE source_id = ?',
    ).bind(sourceId).all<{ origin_name: string; node_key: string }>()
    for (const row of results) aliasMap.set(row.origin_name, row.node_key)
  }

  const statements: D1PreparedStatement[] = []
  const seenKeys = new Set(parsed.map((node) => node.node_key))
  const incomingNames = new Map<string, number>()
  const liveNames = new Map<string, number>()
  for (const { origin_name } of parsed) incomingNames.set(origin_name, (incomingNames.get(origin_name) ?? 0) + 1)
  for (const row of byKey.values()) {
    if (row.status === 'stale') continue
    liveNames.set(row.name, (liveNames.get(row.name) ?? 0) + 1)
    if (mode === 'merge_by_name') aliasMap.set(row.name, row.node_key)
  }

  const replacedKeys = new Set<string>()
  const changed = new Set<string>()
  let added = 0
  let updated = 0
  let restored = 0
  let staled = 0
  for (const p of parsed) {
    const key = p.node_key
    const prev = byKey.get(key)
    if (prev?.edited) {
      statements.push(env.DB.prepare('UPDATE nodes SET last_seen_at = ? WHERE node_key = ?').bind(now, key))
      continue
    }

    // 已经见过的历史节点也可能是本轮替换目标，例如地址 A → B → A。
    const alias = aliasMap.get(p.origin_name)
    const candidate = alias && !seenKeys.has(alias) ? byKey.get(alias) : undefined
    const unique = incomingNames.get(p.origin_name) === 1
    const inherited = unique && candidate && !candidate.edited &&
      candidate.name === p.origin_name && (liveNames.get(p.origin_name) ?? 0) <= 1 &&
      (!prev || prev.status === 'stale') ? candidate : undefined
    const status = (inherited ?? prev)?.status === 'disabled' ? 'disabled' : 'active'
    const displayName = inherited ? inherited.display_name : prev?.display_name ?? null

    if (!prev || prev.content_hash !== p.content_hash) {
      const irEnc = await seal(masterKey, JSON.stringify(p.ir), irCtx(key))
      const credEnc = await seal(masterKey, JSON.stringify(splitCred(p.ir)), credCtx(key))
      statements.push(env.DB.prepare(
        `INSERT INTO nodes
          (node_key, source_id, protocol, server, port, credential_id, transport_identity, content_hash,
           name, display_name, status, refresh_state, ir_enc, cred_enc, first_seen_at, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_key) DO UPDATE SET
           content_hash = excluded.content_hash, name = excluded.name, server = excluded.server,
           display_name = excluded.display_name, status = excluded.status, refresh_state = excluded.refresh_state,
           ir_enc = excluded.ir_enc, cred_enc = excluded.cred_enc,
           last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at`,
      ).bind(key, sourceId, p.protocol, p.server, p.port, p.credential_id, p.transport_identity, p.content_hash,
        p.origin_name, displayName, status, inherited ? 'updated' : 'stable', irEnc, credEnc, now, now, now))
      if (prev) changed.add(key)
      if (!inherited) {
        if (prev) updated++
        else added++
      }
    } else if (prev.status === 'stale') {
      statements.push(env.DB.prepare(
        `UPDATE nodes SET status = ?, display_name = ?, refresh_state = ?, last_seen_at = ?, updated_at = ? WHERE node_key = ?`,
      ).bind(status, displayName, inherited ? 'updated' : 'stable', now, now, key))
      changed.add(key)
      if (!inherited) restored++
    } else {
      statements.push(env.DB.prepare('UPDATE nodes SET last_seen_at = ? WHERE node_key = ?').bind(now, key))
    }

    if (inherited) {
      const old = inherited.node_key
      replacedKeys.add(old)
      changed.add(old)
      // 新行先于绑定写入，旧绑定最后释放。目标已在组内时保留其显式设置。
      statements.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO node_group_nodes (group_id, node_key, position, name_override, enabled, added_at, updated_at)
           SELECT group_id, ?, position, name_override, enabled, added_at, ? FROM node_group_nodes WHERE node_key = ?`,
        ).bind(key, now, old),
        env.DB.prepare('DELETE FROM node_group_nodes WHERE node_key = ?').bind(old),
        env.DB.prepare("UPDATE nodes SET status = 'stale', updated_at = ? WHERE node_key = ?").bind(now, old),
      )
      updated++
    }

    if (mode === 'replace') {
      if (unique && alias !== key) {
        statements.push(env.DB.prepare(
          'INSERT OR REPLACE INTO source_node_aliases (source_id, origin_name, node_key, updated_at) VALUES (?, ?, ?, ?)',
        ).bind(sourceId, p.origin_name, key, now))
      } else if (!unique && alias) {
        statements.push(env.DB.prepare('DELETE FROM source_node_aliases WHERE source_id = ? AND origin_name = ?')
          .bind(sourceId, p.origin_name))
        aliasMap.delete(p.origin_name)
      }
    }
  }

  if (mode === 'replace') {
    for (const row of byKey.values()) {
      if (seenKeys.has(row.node_key) || replacedKeys.has(row.node_key)) continue
      if (row.status !== 'active' || row.edited) continue
      statements.push(env.DB.prepare("UPDATE nodes SET status = 'stale', updated_at = ? WHERE node_key = ?")
        .bind(now, row.node_key))
      changed.add(row.node_key)
      staled++
    }
  }

  // 在迁移前按旧绑定查询，批量获取需要换版本的订阅。
  const affected = new Set<number>()
  for (const part of chunked([...changed])) {
    const { results } = await env.DB.prepare(
      `SELECT DISTINCT g.profile_id FROM node_group_nodes b JOIN node_groups g ON g.id = b.group_id
         WHERE b.node_key IN (${placeholders(part.length)})`,
    ).bind(...part).all<{ profile_id: number }>()
    for (const row of results) affected.add(row.profile_id)
  }

  // 手工追加到远端源时，只更新计数，不推迟抓取或覆盖上一次上游错误。
  statements.push(
    syncSourceCounts(env, sourceId, now),
    env.DB.prepare(
      `UPDATE sources SET last_refresh_at = ?, last_success_at = ?, last_error = NULL, last_warnings_json = ?
         WHERE id = ? AND (kind = 'manual' OR ? = 'replace')`,
    ).bind(now, now, JSON.stringify(warnings), sourceId, mode),
  )

  for (const pid of affected) {
    statements.push(bumpProfileRevision(env, pid, now))
  }

  if (statements.length > 0) {
    await env.DB.batch(statements)
  }
  return {
    added,
    updated,
    staled,
    restored,
    warnings: warnings.length,
    affectedProfileIds: [...affected],
  }
}

export async function profilesReferencing(env: Env, nodeKey: string): Promise<number[]> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT g.profile_id
       FROM node_group_nodes ngn
       JOIN node_groups g ON g.id = ngn.group_id
      WHERE ngn.node_key = ?`,
  )
    .bind(nodeKey)
    .all<{ profile_id: number }>()
  return (results ?? []).map((r) => r.profile_id)
}

function bumpProfileRevision(env: Env, profileId: number, now: number): D1PreparedStatement {
  return env.DB.prepare('UPDATE profiles SET revision = revision + 1, updated_at = ? WHERE id = ?').bind(now, profileId)
}

export async function listNodes(env: Env, masterKey: MasterKey, filter: { sourceId?: number; status?: string; search?: string } = {}): Promise<NodeBundle[]> {
  const clauses: string[] = []
  const binds: unknown[] = []
  if (filter.sourceId !== undefined) {
    clauses.push('source_id = ?')
    binds.push(filter.sourceId)
  }
  if (filter.status) {
    clauses.push('status = ?')
    binds.push(filter.status)
  }
  if (filter.search) {
    clauses.push('name LIKE ?')
    binds.push(`%${filter.search}%`)
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  const { results } = await env.DB.prepare(
    `SELECT n.*, s.name AS source_name FROM nodes n JOIN sources s ON s.id = n.source_id ${where} ORDER BY n.source_id ASC, n.name ASC`,
  )
    .bind(...binds)
    .all<NodeRow & { source_name: string }>()

  const out: NodeBundle[] = []
  for (const row of results ?? []) {
    out.push(await decryptNode(masterKey, row))
  }
  return out
}

export async function decryptNode(masterKey: MasterKey, row: NodeRow & { source_name?: string }): Promise<NodeBundle> {
  const ir = JSON.parse(await open(masterKey, row.ir_enc, irCtx(row.node_key))) as Record<string, unknown>
  const cred = JSON.parse(await open(masterKey, row.cred_enc, credCtx(row.node_key))) as Record<string, unknown>
  return {
    node_key: row.node_key,
    ir,
    cred,
    name: row.name,
    display_name: row.display_name,
    protocol: row.protocol,
    server: row.server,
    port: row.port,
    status: row.status,
    refresh_state: row.refresh_state,
    source_id: row.source_id,
    source_name: row.source_name,
    parse_warning: row.parse_warning,
    edited: row.edited === 1,
  }
}

export async function getNodeRow(env: Env, nodeKey: string): Promise<NodeRow | null> {
  return env.DB.prepare('SELECT * FROM nodes WHERE node_key = ?').bind(nodeKey).first<NodeRow>()
}

// ---------------------------------------------------------------------------
// 节点编辑
// ---------------------------------------------------------------------------

export interface NodeEditPatch {
  ir: Record<string, unknown>
  identity: {
    node_key: string
    credential_id: string
    transport_identity: string
    content_hash: string
    protocol: string
    server: string
    port: number
    origin_name: string
  }
  display_name: string | null
  status: 'active' | 'stale' | 'disabled'
}

export interface NodeEditResult {
  node_key: string
  previous_node_key: string
  rekeyed: boolean
  affected_profile_ids: number[]
  conflict?: string
}

/**
 * 保存一次节点编辑；node_key 变化时原子迁移 node_group_nodes 与 source_node_aliases。
 */
export async function editNode(
  env: Env,
  masterKey: MasterKey,
  previousKey: string,
  patch: NodeEditPatch,
): Promise<NodeEditResult | null> {
  const row = await getNodeRow(env, previousKey)
  if (!row) return null

  const now = Date.now()
  const nextKey = patch.identity.node_key
  const rekeyed = nextKey !== previousKey
  const edited = patch.identity.content_hash !== row.content_hash ? 1 : row.edited

  if (rekeyed) {
    const clash = await env.DB.prepare('SELECT 1 AS x FROM nodes WHERE node_key = ?').bind(nextKey).first<{ x: number }>()
    if (clash) return { node_key: previousKey, previous_node_key: previousKey, rekeyed: false, affected_profile_ids: [], conflict: nextKey }
  }

  const irEnc = await seal(masterKey, JSON.stringify(patch.ir), irCtx(nextKey))
  const credEnc = await seal(masterKey, JSON.stringify(splitCred(patch.ir)), credCtx(nextKey))

  const statements: D1PreparedStatement[] = []
  const affected = new Set<number>()

  if (rekeyed) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO nodes
          (node_key, source_id, protocol, server, port, credential_id, transport_identity, content_hash,
           name, display_name, status, refresh_state, ir_enc, cred_enc, parse_warning, edited,
           first_seen_at, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      ).bind(
        nextKey,
        row.source_id,
        patch.identity.protocol,
        patch.identity.server,
        patch.identity.port,
        patch.identity.credential_id,
        patch.identity.transport_identity,
        patch.identity.content_hash,
        patch.identity.origin_name,
        patch.display_name,
        patch.status,
        row.refresh_state,
        irEnc,
        credEnc,
        edited,
        row.first_seen_at,
        now,
        now,
      ),
    )

    const groupRows = await env.DB.prepare(
      `SELECT ngn.group_id, ngn.position, ngn.name_override, ngn.enabled, ngn.added_at, g.profile_id
         FROM node_group_nodes ngn
         JOIN node_groups g ON g.id = ngn.group_id
        WHERE ngn.node_key = ?`,
    )
      .bind(previousKey)
      .all<{
        group_id: number
        position: number
        name_override: string | null
        enabled: number
        added_at: number
        profile_id: number
      }>()
    for (const r of groupRows.results ?? []) {
      statements.push(
        env.DB.prepare(
          'INSERT INTO node_group_nodes (group_id, node_key, position, name_override, enabled, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).bind(r.group_id, nextKey, r.position, r.name_override, r.enabled, r.added_at, now),
      )
      affected.add(r.profile_id)
    }

    statements.push(
      env.DB.prepare('UPDATE source_node_aliases SET node_key = ?, updated_at = ? WHERE node_key = ?').bind(
        nextKey,
        now,
        previousKey,
      ),
    )
    statements.push(env.DB.prepare('DELETE FROM node_group_nodes WHERE node_key = ?').bind(previousKey))
    statements.push(env.DB.prepare('DELETE FROM nodes WHERE node_key = ?').bind(previousKey))
  } else {
    statements.push(
      env.DB.prepare(
        `UPDATE nodes SET protocol = ?, server = ?, port = ?, credential_id = ?, transport_identity = ?,
           content_hash = ?, name = ?, display_name = ?, status = ?, ir_enc = ?, cred_enc = ?, edited = ?,
           updated_at = ? WHERE node_key = ?`,
      ).bind(
        patch.identity.protocol,
        patch.identity.server,
        patch.identity.port,
        patch.identity.credential_id,
        patch.identity.transport_identity,
        patch.identity.content_hash,
        patch.identity.origin_name,
        patch.display_name,
        patch.status,
        irEnc,
        credEnc,
        edited,
        now,
        previousKey,
      ),
    )
    const ids = await profilesReferencing(env, previousKey)
    for (const pid of ids) affected.add(pid)
  }

  if (patch.status !== row.status) {
    statements.push(syncSourceCounts(env, row.source_id, now))
  }
  for (const pid of affected) {
    statements.push(bumpProfileRevision(env, pid, now))
  }

  await env.DB.batch(statements)

  return {
    node_key: nextKey,
    previous_node_key: previousKey,
    rekeyed,
    affected_profile_ids: [...affected],
  }
}

// ---------------------------------------------------------------------------
// 级联清理
// ---------------------------------------------------------------------------

export type CleanupAction = 'delete' | 'disable' | 'purge_stale' | 'source_disable' | 'source_delete'

export interface CleanupRequest {
  action: CleanupAction
  node_keys?: string[]
  source_id?: number
}

export interface ImpactPreview {
  profiles: { id: number; name: string; removed_nodes: number; emptied_groups: string[] }[]
  groups: { id: number; name: string; profile_id: number; removed_members: number; remaining_members: number }[]
  removed_bindings: number
  will_delete_nodes: number
}

/** 只读预览：列出会被改动的订阅与节点分组 */
export async function previewImpact(env: Env, req: CleanupRequest): Promise<ImpactPreview> {
  const keys = await resolveTargetNodeKeys(env, req)
  if (keys.length === 0) return { profiles: [], groups: [], removed_bindings: 0, will_delete_nodes: 0 }

  const profileNames = new Map<number, string>()
  const preserve = req.action === 'disable' || req.action === 'source_disable'
  const profileKeys = new Map<number, Set<string>>()
  const groupAgg = new Map<
    number,
    { id: number; name: string; profile_id: number; removed: number; total: number }
  >()
  let removedBindings = 0

  for (const part of chunked(keys)) {
    const ph = placeholders(part.length)
    const rows = await env.DB.prepare(
      `SELECT g.id AS group_id, g.name AS group_name, g.profile_id AS profile_id,
              p.name AS profile_name, ngn.node_key AS node_key
         FROM node_group_nodes ngn
         JOIN node_groups g ON g.id = ngn.group_id
         JOIN profiles p ON p.id = g.profile_id
        WHERE ngn.node_key IN (${ph})`,
    )
      .bind(...part)
      .all<{ group_id: number; group_name: string; profile_id: number; profile_name: string; node_key: string }>()

    for (const row of rows.results ?? []) {
      removedBindings += 1
      profileNames.set(row.profile_id, row.profile_name)
      let set = profileKeys.get(row.profile_id)
      if (!set) {
        set = new Set<string>()
        profileKeys.set(row.profile_id, set)
      }
      set.add(row.node_key)

      const prev = groupAgg.get(row.group_id)
      if (prev) prev.removed += 1
      else groupAgg.set(row.group_id, { id: row.group_id, name: row.group_name, profile_id: row.profile_id, removed: 1, total: 0 })
    }
  }

  for (const g of groupAgg.values()) {
    const row = await env.DB.prepare('SELECT COUNT(*) AS total FROM node_group_nodes WHERE group_id = ?')
      .bind(g.id)
      .first<{ total: number }>()
    g.total = row?.total ?? 0
  }

  const emptiedByProfile = new Map<number, string[]>()
  const groups: ImpactPreview['groups'] = []
  for (const g of groupAgg.values()) {
    const remaining = preserve ? g.total : Math.max(0, g.total - g.removed)
    groups.push({
      id: g.id,
      name: g.name,
      profile_id: g.profile_id,
      removed_members: preserve ? 0 : g.removed,
      remaining_members: remaining,
    })
    if (remaining === 0) {
      const list = emptiedByProfile.get(g.profile_id) ?? []
      list.push(g.name)
      emptiedByProfile.set(g.profile_id, list)
    }
  }

  const profiles = [...profileKeys.entries()].map(([id, set]) => ({
    id,
    name: profileNames.get(id) ?? '',
    removed_nodes: preserve ? 0 : set.size,
    emptied_groups: emptiedByProfile.get(id) ?? [],
  }))

  if (preserve) {
    return { profiles, groups, removed_bindings: 0, will_delete_nodes: 0 }
  }
  return { profiles, groups, removed_bindings: removedBindings, will_delete_nodes: keys.length }
}

export interface CleanupResult extends ImpactPreview {
  affected_profile_ids: number[]
}

/**
 * 执行级联清理：单个 db.batch 事务内同步清理 node_group_nodes、
 * 删除或停用节点/源、同步源计数，并递增受影响订阅 revision。
 */
export async function executeCleanup(env: Env, req: CleanupRequest): Promise<CleanupResult> {
  const preview = await previewImpact(env, req)
  const keys = await resolveTargetNodeKeys(env, req)

  const now = Date.now()
  const affectedProfileIds = [...new Set(preview.profiles.map((p) => p.id))]
  const statements: D1PreparedStatement[] = []
  const affectedSourceIds = new Set<number>()

  if (keys.length > 0 && req.action !== 'source_disable') {
    const parts = chunked(keys)
    if (req.action !== 'source_delete') {
      for (const part of parts) {
        const { results } = await env.DB.prepare(
          `SELECT DISTINCT source_id FROM nodes WHERE node_key IN (${placeholders(part.length)})`,
        )
          .bind(...part)
          .all<{ source_id: number }>()
        for (const r of results ?? []) affectedSourceIds.add(r.source_id)
      }
    }

    switch (req.action) {
      case 'delete':
      case 'purge_stale':
      case 'source_delete':
        for (const part of parts) {
          const ph = placeholders(part.length)
          statements.push(env.DB.prepare(`DELETE FROM node_group_nodes WHERE node_key IN (${ph})`).bind(...part))
          statements.push(env.DB.prepare(`DELETE FROM nodes WHERE node_key IN (${ph})`).bind(...part))
          statements.push(env.DB.prepare(`DELETE FROM source_node_aliases WHERE node_key IN (${ph})`).bind(...part))
        }
        break
      case 'disable':
        for (const part of parts) {
          const ph = placeholders(part.length)
          statements.push(
            env.DB.prepare(`UPDATE nodes SET status = 'disabled', updated_at = ? WHERE node_key IN (${ph})`).bind(
              now,
              ...part,
            ),
          )
        }
        break
    }
  }

  if (req.action === 'source_delete' && req.source_id !== undefined) {
    statements.push(env.DB.prepare('DELETE FROM sources WHERE id = ?').bind(req.source_id))
    affectedSourceIds.delete(req.source_id)
  }
  if (req.action === 'source_disable' && req.source_id !== undefined) {
    statements.push(env.DB.prepare('UPDATE sources SET enabled = 0, updated_at = ? WHERE id = ?').bind(now, req.source_id))
    affectedSourceIds.add(req.source_id)
  }

  for (const sid of affectedSourceIds) {
    statements.push(syncSourceCounts(env, sid, now))
  }
  for (const pid of affectedProfileIds) {
    statements.push(bumpProfileRevision(env, pid, now))
  }

  if (statements.length === 0) return { ...preview, affected_profile_ids: [] }
  await env.DB.batch(statements)
  return { ...preview, affected_profile_ids: affectedProfileIds }
}

async function resolveTargetNodeKeys(env: Env, req: CleanupRequest): Promise<string[]> {
  if (req.action === 'purge_stale') {
    const { results } = await env.DB.prepare(`SELECT node_key FROM nodes WHERE status = 'stale'`).all<{ node_key: string }>()
    return (results ?? []).map((r) => r.node_key)
  }
  if (req.action === 'source_disable' || req.action === 'source_delete') {
    if (req.source_id === undefined) return []
    const { results } = await env.DB.prepare('SELECT node_key FROM nodes WHERE source_id = ?')
      .bind(req.source_id)
      .all<{ node_key: string }>()
    return (results ?? []).map((r) => r.node_key)
  }
  return [...new Set(req.node_keys ?? [])]
}

// ---------------------------------------------------------------------------
// profiles
// ---------------------------------------------------------------------------

export interface ProfileInput {
  name: string
  enabled?: boolean
  sort_order?: number
}

export interface ProfileBundle {
  id: number
  name: string
  token: string
  enabled: boolean
  revision: number
  sort_order: number
  group_count: number
  node_count: number
  created_at: number
  updated_at: number
}

export async function listProfiles(env: Env, masterKey: MasterKey): Promise<ProfileBundle[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.*,
            (SELECT COUNT(*) FROM node_groups g WHERE g.profile_id = p.id) AS group_count,
            (SELECT COUNT(DISTINCT ngn.node_key)
               FROM node_group_nodes ngn
               JOIN node_groups g ON g.id = ngn.group_id
               JOIN nodes n ON n.node_key = ngn.node_key
               JOIN sources s ON s.id = n.source_id AND s.enabled = 1
              WHERE g.profile_id = p.id AND ngn.enabled = 1 AND n.status = 'active') AS node_count
       FROM profiles p
      ORDER BY p.sort_order ASC, p.id ASC`,
  ).all<ProfileRow & { group_count: number; node_count: number }>()
  return Promise.all((results ?? []).map((r) => decryptProfile(masterKey, r)))
}

async function decryptProfile(
  masterKey: MasterKey,
  row: ProfileRow & { group_count?: number; node_count?: number },
): Promise<ProfileBundle> {
  const token = await open(masterKey, row.token_enc, tokenCtx(row.id))
  return {
    id: row.id,
    name: row.name,
    token,
    enabled: row.enabled === 1,
    revision: row.revision,
    sort_order: row.sort_order,
    group_count: Number(row.group_count ?? 0),
    node_count: Number(row.node_count ?? 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

export async function getProfileByToken(
  env: Env,
  masterKey: MasterKey,
  token: string,
): Promise<{ row: ProfileRow; bundle: ProfileBundle } | null> {
  const hash = await sha256Hex(token)
  const row = await env.DB.prepare('SELECT * FROM profiles WHERE token_hash = ?').bind(hash).first<ProfileRow>()
  if (!row) return null
  return { row, bundle: await decryptProfile(masterKey, row) }
}

export async function getProfile(env: Env, id: number): Promise<ProfileRow | null> {
  return env.DB.prepare('SELECT * FROM profiles WHERE id = ?').bind(id).first<ProfileRow>()
}

export async function createProfile(env: Env, masterKey: MasterKey, input: ProfileInput): Promise<number> {
  const now = Date.now()
  const token = randomToken(24)
  const hash = await sha256Hex(token)
  const res = await env.DB.prepare(
    `INSERT INTO profiles (name, token_hash, token_enc, enabled, revision, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
  )
    .bind(
      input.name.trim(),
      hash,
      await seal(masterKey, token, tokenCtx(0)),
      input.enabled === false ? 0 : 1,
      input.sort_order ?? 0,
      now,
      now,
    )
    .run()
  const id = Number(res.meta?.last_row_id ?? 0)
  const tokenEnc = await seal(masterKey, token, tokenCtx(id))
  await env.DB.prepare('UPDATE profiles SET token_enc = ? WHERE id = ?').bind(tokenEnc, id).run()
  return id
}

export async function updateProfile(env: Env, id: number, input: ProfileInput): Promise<void> {
  const now = Date.now()
  await env.DB.prepare(
    `UPDATE profiles
        SET name = ?, enabled = ?, revision = revision + 1, updated_at = ?
      WHERE id = ?`,
  )
    .bind(input.name.trim(), input.enabled === false ? 0 : 1, now, id)
    .run()
}

export async function deleteProfile(env: Env, id: number): Promise<void> {
  await env.DB.prepare('DELETE FROM profiles WHERE id = ?').bind(id).run()
}

export async function resetProfileToken(env: Env, masterKey: MasterKey, id: number): Promise<string> {
  const token = randomToken(24)
  const hash = await sha256Hex(token)
  const enc = await seal(masterKey, token, tokenCtx(id))
  await env.DB.prepare(
    'UPDATE profiles SET token_hash = ?, token_enc = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
  )
    .bind(hash, enc, Date.now(), id)
    .run()
  return token
}

// ---------------------------------------------------------------------------
// node_groups / node_group_nodes
// ---------------------------------------------------------------------------

export interface NodeSelectionInput {
  node_key: string
  position: number
  name_override?: string | null
  enabled?: boolean
}

export async function listNodeGroups(env: Env, profileId?: number): Promise<NodeGroupBundle[]> {
  const query =
    profileId !== undefined
      ? env.DB.prepare(
          `SELECT g.*, p.name AS profile_name
             FROM node_groups g
             JOIN profiles p ON p.id = g.profile_id
            WHERE g.profile_id = ?
            ORDER BY g.position ASC, g.id ASC`,
        ).bind(profileId)
      : env.DB.prepare(
          `SELECT g.*, p.name AS profile_name
             FROM node_groups g
             JOIN profiles p ON p.id = g.profile_id
            ORDER BY p.sort_order ASC, p.id ASC, g.position ASC, g.id ASC`,
        )

  const { results } = await query.all<NodeGroupRow & { profile_name: string }>()
  const groups = results ?? []
  if (groups.length === 0) return []

  const groupIds = groups.map((g) => g.id)
  const membersByGroup = new Map<number, NodeGroupNodeRow[]>()
  for (const part of chunked(groupIds)) {
    const { results: memberRows } = await env.DB.prepare(
      `SELECT group_id, node_key, position, name_override, enabled
         FROM node_group_nodes
        WHERE group_id IN (${placeholders(part.length)})
        ORDER BY position ASC, added_at ASC`,
    )
      .bind(...part)
      .all<NodeGroupNodeRow>()
    for (const row of memberRows ?? []) {
      const list = membersByGroup.get(row.group_id) ?? []
      list.push(row)
      membersByGroup.set(row.group_id, list)
    }
  }

  return groups.map((g) => ({
    ...g,
    nodes: membersByGroup.get(g.id) ?? [],
  }))
}

export async function getNodeGroup(env: Env, id: number): Promise<NodeGroupRow | null> {
  return env.DB.prepare('SELECT * FROM node_groups WHERE id = ?').bind(id).first<NodeGroupRow>()
}

// 新建分组只能选择可用节点。已有分组保存整份快照时可以恢复暂停输出的绑定。
async function validateInitialMembers(env: Env, selections: NodeSelectionInput[]) {
  const keys = selections.map((m) => m.node_key)
  if (new Set(keys).size !== keys.length) throw new ApiError(409, 'CONFLICT', '分组成员重复')
  for (const part of chunked(keys)) {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM nodes n JOIN sources s ON s.id = n.source_id
        WHERE n.node_key IN (${placeholders(part.length)})
          AND n.status = 'active' AND s.enabled = 1`,
    ).bind(...part).first<{ count: number }>()
    if (row?.count !== part.length) throw new ApiError(409, 'CONFLICT', '所选节点已不可用，请刷新后重试')
  }
}

export async function createNodeGroup(
  env: Env,
  input: { profile_id: number; name: string; position?: number; selections?: NodeSelectionInput[] },
): Promise<number> {
  const now = Date.now()
  let position = input.position
  if (position === undefined) {
    const maxRow = await env.DB.prepare(
      'SELECT COALESCE(MAX(position), -1) AS max_pos FROM node_groups WHERE profile_id = ?',
    )
      .bind(input.profile_id)
      .first<{ max_pos: number }>()
    position = Number(maxRow?.max_pos ?? -1) + 1
  }
  if (input.selections) await validateInitialMembers(env, input.selections)
  // (profile_id, name) 唯一，子查询可在同一批事务中引用刚插入的分组。
  const name = input.name.trim()
  const statements = [
    env.DB.prepare(
      'INSERT INTO node_groups (profile_id, name, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(input.profile_id, name, position, now, now),
  ]
  for (const [index, member] of (input.selections ?? []).entries()) {
    statements.push(env.DB.prepare(
      `INSERT INTO node_group_nodes (group_id, node_key, position, name_override, enabled, added_at, updated_at)
       VALUES ((SELECT id FROM node_groups WHERE profile_id = ? AND name = ?), ?, ?, ?, ?, ?, ?)`,
    ).bind(input.profile_id, name, member.node_key, member.position ?? index, member.name_override ?? null,
      member.enabled === false ? 0 : 1, now, now))
  }
  statements.push(bumpProfileRevision(env, input.profile_id, now))
  const [created] = await saveGroupBatch(env, statements)
  return Number(created.meta.last_row_id)
}

async function saveGroupBatch(env: Env, statements: D1PreparedStatement[]) {
  try {
    return await env.DB.batch(statements)
  } catch (err) {
    const message = err instanceof Error ? err.message : ''
    if (/FOREIGN KEY constraint failed/i.test(message)) {
      throw new ApiError(409, 'CONFLICT', '节点或订阅已不存在，请刷新后重试')
    }
    if (/UNIQUE constraint failed/i.test(message)) {
      throw new ApiError(409, 'CONFLICT', '分组名称或成员重复')
    }
    throw err
  }
}

export async function updateNodeGroup(
  env: Env,
  id: number,
  input: {
    name?: string
    profile_id?: number
    position?: number
    selections?: NodeSelectionInput[]
  },
): Promise<{ affectedProfileIds: number[] } | null> {
  const existing = await getNodeGroup(env, id)
  if (!existing) return null

  const now = Date.now()
  const nextProfileId = input.profile_id ?? existing.profile_id
  const nextName = input.name !== undefined ? input.name.trim() : existing.name
  let nextPosition = input.position ?? existing.position
  if (input.position === undefined && nextProfileId !== existing.profile_id) {
    const maxRow = await env.DB.prepare(
      'SELECT COALESCE(MAX(position), -1) AS max_pos FROM node_groups WHERE profile_id = ?',
    )
      .bind(nextProfileId)
      .first<{ max_pos: number }>()
    nextPosition = Number(maxRow?.max_pos ?? -1) + 1
  }

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE node_groups SET name = ?, profile_id = ?, position = ?, updated_at = ? WHERE id = ?`,
    ).bind(nextName, nextProfileId, nextPosition, now, id),
  ]

  if (input.selections !== undefined) {
    // 同批事务中的外键和唯一约束会拒绝已删除的节点或重复成员，失败时原绑定不变。
    statements.push(env.DB.prepare('DELETE FROM node_group_nodes WHERE group_id = ?').bind(id))
    for (const [index, s] of input.selections.entries()) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO node_group_nodes (group_id, node_key, position, name_override, enabled, added_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).bind(id, s.node_key, s.position ?? index, s.name_override ?? null, s.enabled === false ? 0 : 1, now, now),
      )
    }
  }

  const affected = new Set<number>([existing.profile_id, nextProfileId])
  for (const pid of affected) {
    statements.push(bumpProfileRevision(env, pid, now))
  }
  await saveGroupBatch(env, statements)
  return { affectedProfileIds: [...affected] }
}

export async function reorderNodeGroups(
  env: Env,
  profileId: number,
  groupIds: number[],
): Promise<void> {
  const now = Date.now()
  const statements: D1PreparedStatement[] = []
  groupIds.forEach((gid, index) => {
    statements.push(
      env.DB.prepare('UPDATE node_groups SET position = ?, updated_at = ? WHERE id = ? AND profile_id = ?').bind(
        index,
        now,
        gid,
        profileId,
      ),
    )
  })
  statements.push(bumpProfileRevision(env, profileId, now))
  await env.DB.batch(statements)
}

export async function deleteNodeGroup(env: Env, id: number): Promise<number | null> {
  const existing = await getNodeGroup(env, id)
  if (!existing) return null
  await env.DB.batch([
    env.DB.prepare('DELETE FROM node_groups WHERE id = ?').bind(id),
    bumpProfileRevision(env, existing.profile_id, Date.now()),
  ])
  return existing.profile_id
}

// ---------------------------------------------------------------------------
// settings（KV 形式的可在线修改配置）
// ---------------------------------------------------------------------------

export const SETTING_SITE_NAME = 'site.name'

export async function resolveAppName(env: Env): Promise<string> {
  const fromDb = await getSetting(env, SETTING_SITE_NAME)
  return fromDb?.trim() || env.APP_NAME?.trim() || 'SubFuse'
}

export async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string | null }>()
  return row?.value ?? null
}

export async function getSecretSetting(env: Env, masterKey: MasterKey, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value_enc FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value_enc: string | null }>()
  if (!row?.value_enc) return null
  return open(masterKey, row.value_enc, { table: 'settings', column: 'value_enc', key })
}

export function settingStatement(env: Env, key: string, value: string | null, secret = false): D1PreparedStatement {
  const trimmed = value?.trim()
  if (!trimmed) return env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key)
  return env.DB.prepare(
    `INSERT INTO settings (key, value, value_enc, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, value_enc = excluded.value_enc, updated_at = excluded.updated_at`,
  ).bind(key, secret ? null : trimmed, secret ? trimmed : null, Date.now())
}

export async function secretSettingStatement(env: Env, masterKey: MasterKey, key: string, value: string | null) {
  const encrypted = value?.trim()
    ? await seal(masterKey, value.trim(), { table: 'settings', column: 'value_enc', key })
    : null
  return settingStatement(env, key, encrypted, true)
}
