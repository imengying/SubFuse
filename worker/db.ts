/**
 * D1 仓储：订阅源、节点池（含刷新继承）、Profile（含 db.batch 级联清理）。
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
  template_mode: 'full' | 'nodes'
  default_target: string
  name_template: string | null
  encrypt_mode: string
  encrypt_only: number
  age_recipient: string | null
  passphrase_enc: string | null
  access_key_hash: string | null
  userinfo_strategy: string
  revision: number
  sort_order: number
  created_at: number
  updated_at: number
}

export interface GroupRow {
  id: number
  profile_id: number
  name: string
  type: string
  position: number
  test_url: string | null
  interval_seconds: number | null
  strategy: string | null
  lazy: number
  filter_json: string
  created_at: number
  updated_at: number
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
const passphraseCtx = (id: number | string) => ({ table: 'profiles', column: 'passphrase_enc', key: String(id) })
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
  // 先插入拿到 id，再用 id 作 AAD 重新加密（AAD 绑定主键）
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

/** 提取凭据字段，与 ir 分列加密（ir 里也保留，便于出站渲染） */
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
 * 2) 未命中但 (source_id, origin_name) 命中别名 → 先插新节点再迁 profile/group 绑定（满足外键顺序），标 updated
 * 3) mode='replace'（远端全量刷新）时，本次未出现的未编辑节点标 stale；
 *    mode='merge'（手工导入）时保留原有节点不标 stale
 * 在单个 db.batch 中完成，并递增受影响 profile revision（revision 内嵌于缓存 key，旧缓存立即不可达）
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
      // 人工编辑过的节点：只更新「最后见到」时间，绝不覆盖 ir/名字/状态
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

    // 未命中主指纹：尝试按原始名继承（仅在原节点未被人工编辑且未在本次出现时迁移）
    const aliasKey = aliasMap.get(p.origin_name)
    const candidate = aliasKey && aliasKey !== p.node_key ? byKey.get(aliasKey) : undefined
    const inherited = candidate && candidate.edited !== 1 ? candidate : undefined

    const irEnc = await seal(ring, JSON.stringify(p.ir), irCtx(p.node_key))
    const credEnc = await seal(ring, JSON.stringify(splitCred(p.ir)), credCtx(p.node_key))

    // 外键约束要求：必须先插入新节点行，再迁移 profile_nodes / proxy_group_nodes 绑定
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
      // 主指纹变动但原名一致：迁移 profile_nodes / proxy_group_nodes 绑定到新 key
      const profileRows = await env.DB.prepare(
        'SELECT profile_id, position, name_override, enabled, added_at FROM profile_nodes WHERE node_key = ?',
      )
        .bind(aliasKey)
        .all<{ profile_id: number; position: number; name_override: string | null; enabled: number; added_at: number }>()
      for (const row of profileRows.results ?? []) {
        statements.push(
          env.DB.prepare('DELETE FROM profile_nodes WHERE node_key = ? AND profile_id = ?').bind(aliasKey, row.profile_id),
        )
        statements.push(
          env.DB.prepare(
            'INSERT OR REPLACE INTO profile_nodes (profile_id, node_key, position, name_override, enabled, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          ).bind(row.profile_id, p.node_key, row.position, row.name_override, row.enabled, row.added_at, now),
        )
        affected.add(row.profile_id)
      }
      const groupRows = await env.DB.prepare(
        'SELECT group_id, position FROM proxy_group_nodes WHERE node_key = ?',
      )
        .bind(aliasKey)
        .all<{ group_id: number; position: number }>()
      for (const row of groupRows.results ?? []) {
        statements.push(
          env.DB.prepare('DELETE FROM proxy_group_nodes WHERE node_key = ? AND group_id = ?').bind(aliasKey, row.group_id),
        )
        statements.push(
          env.DB.prepare('INSERT OR REPLACE INTO proxy_group_nodes (group_id, node_key, position) VALUES (?, ?, ?)').bind(
            row.group_id,
            p.node_key,
            row.position,
          ),
        )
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

  // 全量刷新模式：本次未出现的未编辑节点 → stale（合并导入模式保留原有节点）
  let staled = 0
  if (mode === 'replace') {
    for (const row of existing.results ?? []) {
      if (seenKeys.has(row.node_key)) continue
      if (replacedKeys.has(row.node_key)) continue
      if (row.status === 'stale') continue
      // 人工编辑过的节点不被上游「消失」判定成 stale：用户可能就是为了保留它
      if (row.edited === 1) continue
      statements.push(
        env.DB.prepare(`UPDATE nodes SET status = 'stale', updated_at = ? WHERE node_key = ?`).bind(now, row.node_key),
      )
      staled += 1
      const ids = await profilesReferencing(env, row.node_key)
      ids.forEach((id) => affected.add(id))
    }
  }

  // 源元数据：用子查询回写精确的活跃/失效节点总数，告警始终以数组 JSON 存储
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
  const { results } = await env.DB.prepare('SELECT DISTINCT profile_id FROM profile_nodes WHERE node_key = ?')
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
  /** 编辑后的完整 NodeIR（补丁合并与校验由 Rust 的 edit_node 完成） */
  ir: Record<string, unknown>
  /** 由 WASM 按同一套规则重算的身份；server/port/protocol/凭据都可能变 */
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
  /** node_key 变了（协议/地址/端口/凭据/传输层被改动）：绑定已迁移到新 key */
  rekeyed: boolean
  affected_profile_ids: number[]
  /** 新 key 撞上了同源另一个已有节点：拒绝，返回该 key 供 API 报错 */
  conflict?: string
}

/**
 * 保存一次节点编辑。
 *
 * node_key 由「源 + 协议 + 服务器 + 端口 + 凭据 + 传输身份」散列而来，因此改这些字段
 * 会让 key 变化：此时必须在同一个 batch 里把 profile_nodes / proxy_group_nodes /
 * source_node_aliases 的绑定迁到新 key，并把旧 key 删掉 —— 否则用户的订阅会突然少节点。
 *
 * 只改显示名/非身份字段时 key 不变，原地 UPDATE 即可。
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

  // 「人工编辑过」只在 IR 内容真的不同时置位：只改显示名/状态不该挡住后续源刷新
  // （只改显示名的 IR 与上游解析结果完全一致，重算出的 content_hash 会照旧相等）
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
    // 语句顺序受外键约束：先插新节点 → 再迁绑定 → 最后删旧绑定与旧节点。
    // 反过来（先插绑定）会因为 profile_nodes.node_key 指向旧节点而被外键拒绝。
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

    // 迁移绑定：三个引用表都要跟着搬到新 key，否则旧 key 删除后绑定被级联清掉
    const profileRows = await env.DB.prepare(
      'SELECT profile_id, position, name_override, enabled, added_at FROM profile_nodes WHERE node_key = ?',
    )
      .bind(previousKey)
      .all<{ profile_id: number; position: number; name_override: string | null; enabled: number; added_at: number }>()
    for (const r of profileRows.results ?? []) {
      statements.push(
        env.DB.prepare(
          'INSERT OR REPLACE INTO profile_nodes (profile_id, node_key, position, name_override, enabled, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).bind(r.profile_id, nextKey, r.position, r.name_override, r.enabled, r.added_at, now),
      )
      affected.add(r.profile_id)
    }

    const groupRows = await env.DB.prepare('SELECT group_id, position FROM proxy_group_nodes WHERE node_key = ?')
      .bind(previousKey)
      .all<{ group_id: number; position: number }>()
    for (const r of groupRows.results ?? []) {
      statements.push(
        env.DB.prepare('INSERT OR REPLACE INTO proxy_group_nodes (group_id, node_key, position) VALUES (?, ?, ?)').bind(
          r.group_id,
          nextKey,
          r.position,
        ),
      )
    }

    // 别名表也要指向新 key，否则下次刷新会按原名把绑定又迁回旧 key
    statements.push(
      env.DB.prepare('UPDATE source_node_aliases SET node_key = ?, updated_at = ? WHERE node_key = ?').bind(
        nextKey,
        now,
        previousKey,
      ),
    )

    // 最后删旧绑定与旧节点（新绑定已存在；先删绑定再删节点避免外键级联把新绑定带走）
    statements.push(env.DB.prepare('DELETE FROM profile_nodes WHERE node_key = ?').bind(previousKey))
    statements.push(env.DB.prepare('DELETE FROM proxy_group_nodes WHERE node_key = ?').bind(previousKey))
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
    const profileRows = await env.DB.prepare('SELECT DISTINCT profile_id FROM profile_nodes WHERE node_key = ?')
      .bind(previousKey)
      .all<{ profile_id: number }>()
    for (const r of profileRows.results ?? []) affected.add(r.profile_id)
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

/** 只读预览：列出会被改动的 Profile 与策略组 */
export async function previewImpact(env: Env, req: CleanupRequest): Promise<ImpactPreview> {
  const keys = await resolveTargetNodeKeys(env, req)
  if (keys.length === 0) return { profiles: [], groups: [], removed_bindings: 0, will_delete_nodes: 0 }
  // 分块查询：D1 单条语句最多 100 个绑定变量，节点数超过上限时必须分片
  const profileAgg = new Map<number, { id: number; name: string; cnt: number }>()
  const groupAgg = new Map<
    number,
    { id: number; name: string; profile_id: number; removed: number; total: number }
  >()
  for (const part of chunked(keys)) {
    const ph = placeholders(part.length)
    const profileRows = await env.DB.prepare(
      `SELECT p.id AS id, p.name AS name, COUNT(pn.node_key) AS cnt
         FROM profile_nodes pn JOIN profiles p ON p.id = pn.profile_id
        WHERE pn.node_key IN (${ph})
        GROUP BY p.id, p.name`,
    )
      .bind(...part)
      .all<{ id: number; name: string; cnt: number }>()
    for (const row of profileRows.results ?? []) {
      const prev = profileAgg.get(row.id)
      if (prev) prev.cnt += row.cnt
      else profileAgg.set(row.id, { ...row })
    }

    const groupRows = await env.DB.prepare(
      `SELECT g.id AS id, g.name AS name, g.profile_id AS profile_id,
              COUNT(gn.node_key) AS removed
         FROM proxy_group_nodes gn JOIN proxy_groups g ON g.id = gn.group_id
        WHERE gn.node_key IN (${ph})
        GROUP BY g.id, g.name, g.profile_id`,
    )
      .bind(...part)
      .all<{ id: number; name: string; profile_id: number; removed: number }>()
    for (const row of groupRows.results ?? []) {
      const prev = groupAgg.get(row.id)
      if (prev) prev.removed += row.removed
      else groupAgg.set(row.id, { ...row, total: 0 })
    }
  }

  // 组总成员数单独查（分块会把同一组的 removed 拆到多条结果里，total 不能跟着重复算）
  for (const g of groupAgg.values()) {
    const row = await env.DB.prepare('SELECT COUNT(*) AS total FROM proxy_group_nodes WHERE group_id = ?')
      .bind(g.id)
      .first<{ total: number }>()
    g.total = row?.total ?? 0
  }

  const emptiedByProfile = new Map<number, string[]>()
  const groups: ImpactPreview['groups'] = []
  for (const g of [...groupAgg.values()]) {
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

  const profiles = [...profileAgg.values()].map((p) => ({
    id: p.id,
    name: p.name,
    removed_nodes: p.cnt,
    emptied_groups: emptiedByProfile.get(p.id) ?? [],
  }))

  const removedBindings =
    [...profileAgg.values()].reduce((sum, p) => sum + p.cnt, 0) +
    [...groupAgg.values()].reduce((sum, g) => sum + g.removed, 0)

  return { profiles, groups, removed_bindings: removedBindings, will_delete_nodes: keys.length }
}

export interface CleanupResult extends ImpactPreview {
  affected_profile_ids: number[]
}

/**
 * 执行级联清理：单个 db.batch 事务内同步清理 profile_nodes / proxy_group_nodes、
 * 删除或停用节点/源、同步源计数，并递增受影响 profile revision。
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
    // 记录受影响源 ID，供删除/停用节点后回写精确的 node_count / stale_count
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
      statements.push(env.DB.prepare(`DELETE FROM proxy_group_nodes WHERE node_key IN (${ph})`).bind(...part))
      statements.push(env.DB.prepare(`DELETE FROM profile_nodes WHERE node_key IN (${ph})`).bind(...part))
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

  // 即使源下有 0 个节点，也必须执行删除/停用源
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
  template_mode?: 'full' | 'nodes'
  default_target?: string
  name_template?: string | null
  encrypt_mode?: string
  encrypt_only?: boolean
  age_recipient?: string | null
  passphrase?: string | null
  access_key?: string | null
  userinfo_strategy?: string
  sort_order?: number
}

export interface ProfileBundle {
  id: number
  name: string
  token: string
  enabled: boolean
  template_mode: string
  default_target: string
  name_template: string | null
  encrypt_mode: string
  encrypt_only: boolean
  age_recipient: string | null
  has_passphrase: boolean
  has_access_key: boolean
  userinfo_strategy: string
  revision: number
  sort_order: number
  created_at: number
  updated_at: number
}

export async function listProfiles(env: Env, ring: KeyRing): Promise<ProfileBundle[]> {
  const { results } = await env.DB.prepare('SELECT * FROM profiles ORDER BY sort_order ASC, id ASC').all<ProfileRow>()
  return Promise.all((results ?? []).map((r) => decryptProfile(ring, r)))
}

async function decryptProfile(ring: KeyRing, row: ProfileRow): Promise<ProfileBundle> {
  const token = await open(ring, row.token_enc, tokenCtx(row.id))
  return {
    id: row.id,
    name: row.name,
    token,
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
}

export async function getProfileByToken(env: Env, ring: KeyRing, token: string): Promise<{ row: ProfileRow; bundle: ProfileBundle } | null> {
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
    `INSERT INTO profiles (name, token_hash, token_enc, enabled, template_mode, default_target, name_template,
       encrypt_mode, encrypt_only, age_recipient, passphrase_enc, access_key_hash, userinfo_strategy, revision, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  )
    .bind(
      input.name.trim(),
      hash,
      await seal(ring, token, tokenCtx(0)),
      input.enabled === false ? 0 : 1,
      input.template_mode ?? 'full',
      input.default_target ?? 'mihomo',
      input.name_template ?? null,
      input.encrypt_mode ?? 'none',
      input.encrypt_only ? 1 : 0,
      input.age_recipient ?? null,
      null,
      input.access_key ? await sha256Hex(input.access_key) : null,
      input.userinfo_strategy ?? 'passthrough',
      input.sort_order ?? 0,
      now,
      now,
    )
    .run()
  const id = Number(res.meta?.last_row_id ?? 0)
  // AAD 绑定主键，重新加密 token 与口令
  const tokenEnc = await seal(ring, token, tokenCtx(id))
  let passEnc: string | null = null
  if (input.passphrase) passEnc = await seal(ring, input.passphrase, passphraseCtx(id))
  await env.DB.prepare('UPDATE profiles SET token_enc = ?, passphrase_enc = ? WHERE id = ?')
    .bind(tokenEnc, passEnc, id)
    .run()
  return id
}

export async function updateProfile(env: Env, ring: KeyRing, id: number, input: ProfileInput): Promise<void> {
  const now = Date.now()
  const sets: string[] = [
    'name = ?',
    'enabled = ?',
    'template_mode = ?',
    'default_target = ?',
    'name_template = ?',
    'encrypt_mode = ?',
    'encrypt_only = ?',
    'age_recipient = ?',
    'userinfo_strategy = ?',
    'updated_at = ?',
  ]
  const binds: unknown[] = [
    input.name.trim(),
    input.enabled === false ? 0 : 1,
    input.template_mode ?? 'full',
    input.default_target ?? 'mihomo',
    input.name_template ?? null,
    input.encrypt_mode ?? 'none',
    input.encrypt_only ? 1 : 0,
    input.age_recipient ?? null,
    input.userinfo_strategy ?? 'passthrough',
    now,
  ]
  if (input.passphrase !== undefined) {
    sets.push('passphrase_enc = ?')
    binds.push(input.passphrase ? await seal(ring, input.passphrase, passphraseCtx(id)) : null)
  }
  if (input.access_key !== undefined) {
    sets.push('access_key_hash = ?')
    binds.push(input.access_key ? await sha256Hex(input.access_key) : null)
  }
  binds.push(id)
  // 订阅设置（命名模板 / userinfo / 目标客户端）都会改变输出正文，
  // 必须递增 revision 让预生成产物与 Cache API 立即失效
  sets.push('revision = revision + 1')
  await env.DB.prepare(`UPDATE profiles SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run()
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
// profile_nodes / proxy_groups
// ---------------------------------------------------------------------------

export interface ProfileNodeRow {
  profile_id: number
  node_key: string
  position: number
  name_override: string | null
  enabled: number
}

export async function listProfileNodes(env: Env, profileId: number): Promise<ProfileNodeRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT profile_id, node_key, position, name_override, enabled FROM profile_nodes WHERE profile_id = ? ORDER BY position ASC',
  )
    .bind(profileId)
    .all<ProfileNodeRow>()
  return results ?? []
}

export async function setProfileNodes(
  env: Env,
  profileId: number,
  selections: { node_key: string; position: number; name_override?: string | null; enabled?: boolean }[],
): Promise<void> {
  const now = Date.now()
  const statements: D1PreparedStatement[] = [env.DB.prepare('DELETE FROM profile_nodes WHERE profile_id = ?').bind(profileId)]
  for (const s of selections) {
    statements.push(
      env.DB.prepare(
        'INSERT INTO profile_nodes (profile_id, node_key, position, name_override, enabled, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(profileId, s.node_key, s.position, s.name_override ?? null, s.enabled === false ? 0 : 1, now, now),
    )
  }
  statements.push(bumpProfileRevision(env, profileId, now))
  await env.DB.batch(statements)
}

export async function listGroups(env: Env, profileId: number): Promise<GroupRow[]> {
  const { results } = await env.DB.prepare('SELECT * FROM proxy_groups WHERE profile_id = ? ORDER BY position ASC, id ASC')
    .bind(profileId)
    .all<GroupRow>()
  return results ?? []
}

export async function listGroupMembers(env: Env, groupId: number): Promise<{ node_key: string; position: number }[]> {
  const { results } = await env.DB.prepare('SELECT node_key, position FROM proxy_group_nodes WHERE group_id = ? ORDER BY position ASC')
    .bind(groupId)
    .all<{ node_key: string; position: number }>()
  return results ?? []
}

export async function listGroupRefs(env: Env, groupId: number): Promise<number[]> {
  const { results } = await env.DB.prepare('SELECT target_group_id FROM proxy_group_refs WHERE group_id = ? ORDER BY position ASC')
    .bind(groupId)
    .all<{ target_group_id: number }>()
  return (results ?? []).map((r) => r.target_group_id)
}

export interface GroupInput {
  name: string
  type: string
  position?: number
  test_url?: string | null
  interval_seconds?: number | null
  strategy?: string | null
  lazy?: boolean
  filters?: Record<string, unknown>
  members?: { node_key: string; position: number }[]
  refs?: number[]
}

export async function createGroup(env: Env, profileId: number, input: GroupInput): Promise<number> {
  const now = Date.now()
  const res = await env.DB.prepare(
    `INSERT INTO proxy_groups (profile_id, name, type, position, test_url, interval_seconds, strategy, lazy, filter_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      profileId,
      input.name.trim(),
      input.type,
      input.position ?? 0,
      input.test_url ?? null,
      input.interval_seconds ?? null,
      input.strategy ?? null,
      input.lazy ? 1 : 0,
      JSON.stringify(input.filters ?? {}),
      now,
      now,
    )
    .run()
  const id = Number(res.meta?.last_row_id ?? 0)
  await replaceGroupBindings(env, id, profileId, input.members ?? [], input.refs ?? [])
  return id
}

export async function updateGroup(env: Env, id: number, profileId: number, input: GroupInput): Promise<void> {
  const now = Date.now()
  await env.DB.prepare(
    `UPDATE proxy_groups SET name = ?, type = ?, position = ?, test_url = ?, interval_seconds = ?, strategy = ?,
       lazy = ?, filter_json = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(
      input.name.trim(),
      input.type,
      input.position ?? 0,
      input.test_url ?? null,
      input.interval_seconds ?? null,
      input.strategy ?? null,
      input.lazy ? 1 : 0,
      JSON.stringify(input.filters ?? {}),
      now,
      id,
    )
    .run()
  await replaceGroupBindings(env, id, profileId, input.members ?? [], input.refs ?? [])
}

async function replaceGroupBindings(
  env: Env,
  groupId: number,
  profileId: number,
  members: { node_key: string; position: number }[],
  refs: number[],
): Promise<void> {
  const now = Date.now()
  const statements: D1PreparedStatement[] = [
    env.DB.prepare('DELETE FROM proxy_group_nodes WHERE group_id = ?').bind(groupId),
    env.DB.prepare('DELETE FROM proxy_group_refs WHERE group_id = ?').bind(groupId),
  ]
  for (const m of members) {
    statements.push(
      env.DB.prepare('INSERT OR REPLACE INTO proxy_group_nodes (group_id, node_key, position) VALUES (?, ?, ?)').bind(
        groupId,
        m.node_key,
        m.position,
      ),
    )
  }
  for (const [i, ref] of refs.entries()) {
    if (ref === groupId) continue
    statements.push(
      env.DB.prepare('INSERT OR REPLACE INTO proxy_group_refs (group_id, target_group_id, position) VALUES (?, ?, ?)').bind(
        groupId,
        ref,
        i,
      ),
    )
  }
  statements.push(bumpProfileRevision(env, profileId, now))
  await env.DB.batch(statements)
}

export async function deleteGroup(env: Env, id: number, profileId: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM proxy_groups WHERE id = ?').bind(id),
    env.DB.prepare('DELETE FROM proxy_group_refs WHERE target_group_id = ?').bind(id),
    bumpProfileRevision(env, profileId, Date.now()),
  ])
}

// ---------------------------------------------------------------------------
// settings（KV 形式的可在线修改配置）
// ---------------------------------------------------------------------------

/** 站点名称的 settings 键 */
export const SETTING_SITE_NAME = 'site.name'

/** 站点名称：settings 表优先，其次 Worker 环境变量 APP_NAME，最后回落默认值 */
export async function resolveAppName(env: Env): Promise<string> {
  const fromDb = await getSetting(env, SETTING_SITE_NAME)
  return fromDb?.trim() || env.APP_NAME?.trim() || 'SubFuse'
}

/** 读一个明文设置；不存在返回 null */
export async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string | null }>()
  return row?.value ?? null
}

/** 读一个加密设置；不存在或空返回 null。密钥未配置时返回 null 而不是抛错 */
export async function getSecretSetting(env: Env, ring: KeyRing, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value_enc FROM settings WHERE key = ?')
    .bind(key)
    .first<{ value_enc: string | null }>()
  if (!row?.value_enc) return null
  return open(ring, row.value_enc, { table: 'settings', column: 'value_enc', key })
}

/** 写一个明文设置（null / 空串 → 删掉该行，避免留下空值让人以为设过了） */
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

/** 写一个加密设置（null / 空串 → 删掉该行） */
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
