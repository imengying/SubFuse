/**
 * D1 仓储：订阅源、节点池（含刷新继承）、Profile、节点分组（含 db.batch 级联清理）。
 * 所有敏感列以 `*_enc` 加密存储，读写走 crypto.seal / open。
 */
import type { Env } from './env'
import { open, randomToken, seal, sha256Hex, type KeyRing } from './crypto'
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

export async function getSourceUrl(_env: Env, ring: KeyRing, row: SourceRow): Promise<string | null> {
  if (!row.url_enc) return null
  return open(ring, row.url_enc, sourceCtx(row.id))
}

export async function createSource(env: Env, ring: KeyRing, input: SourceInput): Promise<number> {
  const now = Date.now()
  const urlEnc = input.url ? await seal(ring, input.url, sourceCtx(0)) : null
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
    const fixed = await seal(ring, input.url, sourceCtx(id))
    await env.DB.prepare('UPDATE sources SET url_enc = ? WHERE id = ?').bind(fixed, id).run()
  }
  return id
}

export async function updateSource(env: Env, ring: KeyRing, id: number, input: SourceInput): Promise<void> {
  const now = Date.now()
  const urlEnc = input.url ? await seal(ring, input.url, sourceCtx(id)) : null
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
  await env.DB.prepare(`UPDATE sources SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run()
}

// ---------------------------------------------------------------------------
// nodes
// ---------------------------------------------------------------------------

interface ParsedNodeFromWasm {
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

/**
 * 刷新/合并单个源的节点池：
 * 1) 先按 node_key 命中；content_hash 相同不写
 * 2) 未命中但 (source_id, origin_name) 命中别名 → 先插新节点再迁 node_group_nodes 绑定（满足外键顺序），标 updated
 * 3) mode='replace'（远端全量刷新）时，本次未出现的未编辑节点标 stale；
 *    mode='merge'（手工导入）时保留原有节点不标 stale
 */
export async function refreshSourceNodes(
  env: Env,
  ring: KeyRing,
  sourceId: number,
  parsed: ParsedNodeFromWasm[],
  warnings: unknown[],
  mode: 'replace' | 'merge' = 'replace',
): Promise<RefreshStats> {
  const now = Date.now()
  const existing = await env.DB.prepare(
    'SELECT node_key, content_hash, name, status, edited FROM nodes WHERE source_id = ?',
  )
    .bind(sourceId)
    .all<{ node_key: string; content_hash: string; name: string; status: string; edited: number }>()
  const byKey = new Map((existing.results ?? []).map((r) => [r.node_key, r]))

  const aliases = await env.DB.prepare(
    'SELECT origin_name, node_key FROM source_node_aliases WHERE source_id = ?',
  )
    .bind(sourceId)
    .all<{ origin_name: string; node_key: string }>()
  const aliasMap = new Map((aliases.results ?? []).map((r) => [r.origin_name, r.node_key]))

  const statements: D1PreparedStatement[] = []
  const seenKeys = new Set<string>()
  const replacedKeys = new Set<string>()
  let added = 0
  let updated = 0
  let restored = 0
  const affected = new Set<number>()

  for (const p of parsed) {
    seenKeys.add(p.node_key)
    const prev = byKey.get(p.node_key)
    if (prev) {
      if (prev.edited === 1) {
        statements.push(
          env.DB.prepare('UPDATE nodes SET last_seen_at = ? WHERE node_key = ?').bind(now, p.node_key),
        )
        continue
      }
      if (prev.content_hash !== p.content_hash) {
        const irEnc = await seal(ring, JSON.stringify(p.ir), irCtx(p.node_key))
        const credEnc = await seal(ring, JSON.stringify(splitCred(p.ir)), credCtx(p.node_key))
        statements.push(
          env.DB.prepare(
            `UPDATE nodes SET content_hash = ?, name = ?, ir_enc = ?, cred_enc = ?, status = 'active',
               refresh_state = 'stable', last_seen_at = ?, updated_at = ? WHERE node_key = ?`,
          ).bind(p.content_hash, p.origin_name, irEnc, credEnc, now, now, p.node_key),
        )
        updated += 1
        const ids = await profilesReferencing(env, p.node_key)
        ids.forEach((id) => affected.add(id))
      } else if (prev.status === 'stale') {
        statements.push(
          env.DB.prepare(
            `UPDATE nodes SET status = 'active', last_seen_at = ?, updated_at = ? WHERE node_key = ?`,
          ).bind(now, now, p.node_key),
        )
        restored += 1
        const ids = await profilesReferencing(env, p.node_key)
        ids.forEach((id) => affected.add(id))
      } else {
        statements.push(
          env.DB.prepare('UPDATE nodes SET last_seen_at = ? WHERE node_key = ?').bind(now, p.node_key),
        )
      }
      continue
    }

    const aliasKey = aliasMap.get(p.origin_name)
    const candidate = aliasKey && aliasKey !== p.node_key ? byKey.get(aliasKey) : undefined
    const inherited = candidate && candidate.edited !== 1 ? candidate : undefined

    const irEnc = await seal(ring, JSON.stringify(p.ir), irCtx(p.node_key))
    const credEnc = await seal(ring, JSON.stringify(splitCred(p.ir)), credCtx(p.node_key))

    // 外键约束要求：先插新节点行，再迁移 node_group_nodes 绑定
    statements.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO nodes
          (node_key, source_id, protocol, server, port, credential_id, transport_identity, content_hash,
           name, display_name, status, refresh_state, ir_enc, cred_enc, parse_warning, first_seen_at, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', ?, ?, ?, NULL, ?, ?, ?)`,
      ).bind(
        p.node_key,
        sourceId,
        p.protocol,
        p.server,
        p.port,
        p.credential_id,
        p.transport_identity,
        p.content_hash,
        p.origin_name,
        inherited ? 'updated' : 'stable',
        irEnc,
        credEnc,
        now,
        now,
        now,
      ),
    )

    if (inherited && aliasKey) {
      replacedKeys.add(aliasKey)
      const groupRows = await env.DB.prepare(
        `SELECT ngn.group_id, ngn.position, ngn.name_override, ngn.enabled, ngn.added_at, g.profile_id
           FROM node_group_nodes ngn
           JOIN node_groups g ON g.id = ngn.group_id
          WHERE ngn.node_key = ?`,
      )
        .bind(aliasKey)
        .all<{
          group_id: number
          position: number
          name_override: string | null
          enabled: number
          added_at: number
          profile_id: number
        }>()
      for (const row of groupRows.results ?? []) {
        statements.push(
          env.DB.prepare('DELETE FROM node_group_nodes WHERE node_key = ? AND group_id = ?').bind(aliasKey, row.group_id),
        )
        statements.push(
          env.DB.prepare(
            'INSERT OR REPLACE INTO node_group_nodes (group_id, node_key, position, name_override, enabled, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          ).bind(row.group_id, p.node_key, row.position, row.name_override, row.enabled, row.added_at, now),
        )
        affected.add(row.profile_id)
      }
      statements.push(
        env.DB.prepare(`UPDATE nodes SET status = 'stale', updated_at = ? WHERE node_key = ?`).bind(now, aliasKey),
      )
      updated += 1
    } else {
      added += 1
    }

    statements.push(
      env.DB.prepare(
        'INSERT OR REPLACE INTO source_node_aliases (source_id, origin_name, node_key, updated_at) VALUES (?, ?, ?, ?)',
      ).bind(sourceId, p.origin_name, p.node_key, now),
    )
  }

  let staled = 0
  if (mode === 'replace') {
    for (const row of existing.results ?? []) {
      if (seenKeys.has(row.node_key)) continue
      if (replacedKeys.has(row.node_key)) continue
      if (row.status === 'stale') continue
      if (row.edited === 1) continue
      statements.push(
        env.DB.prepare(`UPDATE nodes SET status = 'stale', updated_at = ? WHERE node_key = ?`).bind(now, row.node_key),
      )
      staled += 1
      const ids = await profilesReferencing(env, row.node_key)
      ids.forEach((id) => affected.add(id))
    }
  }

  statements.push(
    env.DB.prepare(
      `UPDATE sources SET last_refresh_at = ?, last_success_at = ?, last_error = NULL, last_warnings_json = ?,
         node_count = (SELECT COUNT(*) FROM nodes WHERE source_id = ? AND status = 'active'),
         stale_count = (SELECT COUNT(*) FROM nodes WHERE source_id = ? AND status = 'stale'),
         updated_at = ? WHERE id = ?`,
    ).bind(now, now, JSON.stringify(warnings), sourceId, sourceId, now, sourceId),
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

export async function listNodes(env: Env, ring: KeyRing, filter: { sourceId?: number; status?: string; search?: string } = {}): Promise<NodeBundle[]> {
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
    out.push(await decryptNode(ring, row))
  }
  return out
}

export async function decryptNode(ring: KeyRing, row: NodeRow & { source_name?: string }): Promise<NodeBundle> {
  const ir = JSON.parse(await open(ring, row.ir_enc, irCtx(row.node_key))) as Record<string, unknown>
  const cred = JSON.parse(await open(ring, row.cred_enc, credCtx(row.node_key))) as Record<string, unknown>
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
  ring: KeyRing,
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

  const irEnc = await seal(ring, JSON.stringify(patch.ir), irCtx(nextKey))
  const credEnc = await seal(ring, JSON.stringify(splitCred(patch.ir)), credCtx(nextKey))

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
          'INSERT OR REPLACE INTO node_group_nodes (group_id, node_key, position, name_override, enabled, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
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
    const remaining = Math.max(0, g.total - g.removed)
    groups.push({
      id: g.id,
      name: g.name,
      profile_id: g.profile_id,
      removed_members: g.removed,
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
    removed_nodes: set.size,
    emptied_groups: emptiedByProfile.get(id) ?? [],
  }))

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

  if (keys.length > 0) {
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

    for (const part of parts) {
      const ph = placeholders(part.length)
      statements.push(env.DB.prepare(`DELETE FROM node_group_nodes WHERE node_key IN (${ph})`).bind(...part))
    }

    switch (req.action) {
      case 'delete':
      case 'purge_stale':
      case 'source_delete':
        for (const part of parts) {
          const ph = placeholders(part.length)
          statements.push(env.DB.prepare(`DELETE FROM nodes WHERE node_key IN (${ph})`).bind(...part))
          statements.push(env.DB.prepare(`DELETE FROM source_node_aliases WHERE node_key IN (${ph})`).bind(...part))
        }
        break
      case 'disable':
      case 'source_disable':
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
  return req.node_keys ?? []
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

export async function listProfiles(env: Env, ring: KeyRing): Promise<ProfileBundle[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.*,
            (SELECT COUNT(*) FROM node_groups g WHERE g.profile_id = p.id) AS group_count,
            (SELECT COUNT(DISTINCT ngn.node_key)
               FROM node_group_nodes ngn
               JOIN node_groups g ON g.id = ngn.group_id
               JOIN nodes n ON n.node_key = ngn.node_key
              WHERE g.profile_id = p.id AND ngn.enabled = 1 AND n.status = 'active') AS node_count
       FROM profiles p
      ORDER BY p.sort_order ASC, p.id ASC`,
  ).all<ProfileRow & { group_count: number; node_count: number }>()
  return Promise.all((results ?? []).map((r) => decryptProfile(ring, r)))
}

async function decryptProfile(
  ring: KeyRing,
  row: ProfileRow & { group_count?: number; node_count?: number },
): Promise<ProfileBundle> {
  const token = await open(ring, row.token_enc, tokenCtx(row.id))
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
  ring: KeyRing,
  token: string,
): Promise<{ row: ProfileRow; bundle: ProfileBundle } | null> {
  const hash = await sha256Hex(token)
  const row = await env.DB.prepare('SELECT * FROM profiles WHERE token_hash = ?').bind(hash).first<ProfileRow>()
  if (!row) return null
  return { row, bundle: await decryptProfile(ring, row) }
}

export async function getProfile(env: Env, id: number): Promise<ProfileRow | null> {
  return env.DB.prepare('SELECT * FROM profiles WHERE id = ?').bind(id).first<ProfileRow>()
}

export async function createProfile(env: Env, ring: KeyRing, input: ProfileInput): Promise<number> {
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
      await seal(ring, token, tokenCtx(0)),
      input.enabled === false ? 0 : 1,
      input.sort_order ?? 0,
      now,
      now,
    )
    .run()
  const id = Number(res.meta?.last_row_id ?? 0)
  const tokenEnc = await seal(ring, token, tokenCtx(id))
  await env.DB.prepare('UPDATE profiles SET token_enc = ? WHERE id = ?').bind(tokenEnc, id).run()
  return id
}

export async function updateProfile(env: Env, _ring: KeyRing, id: number, input: ProfileInput): Promise<void> {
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

export async function resetProfileToken(env: Env, ring: KeyRing, id: number): Promise<string> {
  const token = randomToken(24)
  const hash = await sha256Hex(token)
  const enc = await seal(ring, token, tokenCtx(id))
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
  const res = await env.DB.prepare(
    `INSERT INTO node_groups (profile_id, name, position, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(input.profile_id, input.name.trim(), position, now, now)
    .run()
  const id = Number(res.meta?.last_row_id ?? 0)

  const statements: D1PreparedStatement[] = []
  for (const [index, s] of (input.selections ?? []).entries()) {
    statements.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO node_group_nodes (group_id, node_key, position, name_override, enabled, added_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, s.node_key, s.position ?? index, s.name_override ?? null, s.enabled === false ? 0 : 1, now, now),
    )
  }
  statements.push(bumpProfileRevision(env, input.profile_id, now))
  await env.DB.batch(statements)
  return id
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
    statements.push(env.DB.prepare('DELETE FROM node_group_nodes WHERE group_id = ?').bind(id))
    for (const [index, s] of input.selections.entries()) {
      statements.push(
        env.DB.prepare(
          `INSERT OR REPLACE INTO node_group_nodes (group_id, node_key, position, name_override, enabled, added_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).bind(id, s.node_key, s.position ?? index, s.name_override ?? null, s.enabled === false ? 0 : 1, now, now),
      )
    }
  }

  const affected = new Set<number>([existing.profile_id, nextProfileId])
  for (const pid of affected) {
    statements.push(bumpProfileRevision(env, pid, now))
  }
  await env.DB.batch(statements)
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

export async function getSecretSetting(env: Env, ring: KeyRing, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value_enc FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value_enc: string | null }>()
  if (!row?.value_enc) return null
  return open(ring, row.value_enc, { table: 'settings', column: 'value_enc', key })
}

export async function setSetting(env: Env, key: string, value: string | null): Promise<void> {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) {
    await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run()
    return
  }
  await env.DB.prepare(
    `INSERT INTO settings (key, value, value_enc, updated_at) VALUES (?, ?, NULL, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, value_enc = NULL, updated_at = excluded.updated_at`,
  )
    .bind(key, trimmed, Date.now())
    .run()
}

export async function setSecretSetting(env: Env, ring: KeyRing, key: string, value: string | null): Promise<void> {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) {
    await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run()
    return
  }
  const encrypted = await seal(ring, trimmed, { table: 'settings', column: 'value_enc', key })
  await env.DB.prepare(
    `INSERT INTO settings (key, value, value_enc, updated_at) VALUES (?, NULL, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = NULL, value_enc = excluded.value_enc, updated_at = excluded.updated_at`,
  )
    .bind(key, encrypted, Date.now())
    .run()
}
