/**
 * Profile 渲染链路（`/sub` 与预生成器共用）
 * ============================================================================
 * 一条链路：查绑定节点 → 分块取节点 IR（并行解密）→ 策略组 → WASM 渲染 → userinfo。
 * 之所以抽出来：`/sub` 命中预生成产物时根本不走这里，但未命中/预览/预生成必须同源，
 * 否则「预览看到的」和「客户端拿到的」会分叉。
 */
import type { Env } from '../env'
import { open, type KeyRing } from '../crypto'
import {
  listGroupMembers,
  listGroupRefs,
  listProfileNodes,
  listSources,
  type GroupRow,
  type ProfileBundle,
} from '../db'
import { aggregateUserinfo, type SubscriptionUserinfo } from './headers'
import { wasmRenderProfile } from '../wasm/glue'
import { chunked, placeholders } from '../sql'
import { createHash } from '../hash'

export interface BuildResult {
  ok: true
  contentType: string
  content: string
  filtered: { node_key: string; name: string; protocol: string; reason: string }[]
  warnings: string[]
  userinfo: SubscriptionUserinfo | null
  nodeCount: number
  /** 与 pregenerate 共用的确定性 ETag（W/"<fnv>"），避免每次请求重算 */
  etag: string
}

export interface BuildFail {
  ok: false
}

export interface ResolvedGroup {
  id: number
  name: string
  type: string
  position: number
  test_url: string | null
  interval: number | null
  strategy: string | null
  lazy: boolean
  filters: Record<string, unknown>
  members: string[]
  refs: number[]
}

export function safeParseFilters(text: string | null | undefined): Record<string, unknown> {
  if (!text) return {}
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return {}
  }
}

/** 产物变体的缓存键：target + mode + sb_ver（空写 auto） */
export function variantKey(target: string, mode: string, sbVer: string | null): string {
  return `${target}:${mode}:${sbVer ?? 'auto'}`
}

export async function listGroupsWithBindings(env: Env, profileId: number): Promise<ResolvedGroup[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM proxy_groups WHERE profile_id = ? ORDER BY position ASC, id ASC',
  )
    .bind(profileId)
    .all<GroupRow>()
  const out: ResolvedGroup[] = []
  // 组数通常很少，并行取成员与引用
  const details = await Promise.all(
    (results ?? []).map(async (g) => {
      const [members, refs] = await Promise.all([listGroupMembers(env, g.id), listGroupRefs(env, g.id)])
      return { g, members, refs }
    }),
  )
  for (const { g, members, refs } of details) {
    out.push({
      id: g.id,
      name: g.name,
      type: g.type,
      position: g.position,
      test_url: g.test_url,
      interval: g.interval_seconds,
      strategy: g.strategy,
      lazy: g.lazy === 1,
      filters: safeParseFilters(g.filter_json),
      members: members.map((m) => m.node_key),
      refs,
    })
  }
  return out
}

export interface LoadedNode {
  node_key: string
  ir: Record<string, unknown>
  source_id: number
  source_name: string
}

/**
 * 按 node_key 载入节点（`/sub` 与预览共用的唯一实现，避免两边输出分叉）。
 *
 *   - 分块查询：D1 单条语句最多 100 个绑定变量
 *   - 并行解密：逐条 await 会让 500 次 WebCrypto 调用完全串行
 *   - display_name 覆盖 ir.name：源内改名要能影响默认名、`{name}` 模板与地区过滤
 *     （profile 级 name_override / name_template 优先级更高，由 WASM 侧决定）
 */
export async function loadNodesByKeys(
  env: Env,
  ring: KeyRing,
  keys: string[],
): Promise<LoadedNode[]> {
  if (keys.length === 0) return []
  const rows: { node_key: string; source_id: number; ir_enc: string; display_name: string | null }[] = []
  for (const part of chunked(keys)) {
    const { results } = await env.DB.prepare(
      `SELECT node_key, source_id, ir_enc, display_name FROM nodes WHERE node_key IN (${placeholders(part.length)}) AND status = 'active'`,
    )
      .bind(...part)
      .all<{ node_key: string; source_id: number; ir_enc: string; display_name: string | null }>()
    if (results) rows.push(...results)
  }
  const nameById = await sourceNames(env)
  const out: LoadedNode[] = new Array(rows.length)
  await Promise.all(
    rows.map(async (row, index) => {
      const ir = JSON.parse(
        await open(ring, row.ir_enc, { table: 'nodes', column: 'ir_enc', key: row.node_key }),
      ) as Record<string, unknown>
      if (row.display_name) ir.name = row.display_name
      out[index] = {
        node_key: row.node_key,
        ir,
        source_id: row.source_id,
        source_name: nameById.get(row.source_id) ?? '',
      }
    }),
  )
  return out
}

async function sourceNames(env: Env): Promise<Map<number, string>> {
  const sources = await listSources(env)
  return new Map(sources.map((s) => [s.id, s.name]))
}

async function collectUserinfo(
  env: Env,
  bundle: ProfileBundle,
  nodes: { source_id: number }[],
): Promise<SubscriptionUserinfo | null> {
  const sourceIds = [...new Set(nodes.map((n) => n.source_id))]
  if (sourceIds.length === 0) return null
  const rows: {
    userinfo_upload: number | null
    userinfo_download: number | null
    userinfo_total: number | null
    userinfo_expire: number | null
  }[] = []
  for (const part of chunked(sourceIds)) {
    const { results } = await env.DB.prepare(
      `SELECT userinfo_upload, userinfo_download, userinfo_total, userinfo_expire FROM sources WHERE id IN (${placeholders(part.length)})`,
    )
      .bind(...part)
      .all<{
        userinfo_upload: number | null
        userinfo_download: number | null
        userinfo_total: number | null
        userinfo_expire: number | null
      }>()
    if (results) rows.push(...results)
  }
  const infos: SubscriptionUserinfo[] = []
  for (const row of rows) {
    if (row.userinfo_total === null && row.userinfo_upload === null && row.userinfo_expire === null) continue
    infos.push({
      upload: row.userinfo_upload ?? undefined,
      download: row.userinfo_download ?? undefined,
      total: row.userinfo_total ?? undefined,
      expire: row.userinfo_expire ?? undefined,
    })
  }
  if (infos.length === 0) return null
  if (bundle.userinfo_strategy === 'aggregate') return aggregateUserinfo(infos)
  return infos[0] ?? null
}

/** 执行一次完整渲染（含解密 500 行 + WASM 往返）。 */
export async function buildRender(
  env: Env,
  ring: KeyRing,
  bundle: ProfileBundle,
  target: string,
  mode: string,
  sbVer: string | null,
): Promise<BuildResult | BuildFail> {
  const allProfileNodes = await listProfileNodes(env, bundle.id)
  // profile_nodes.enabled 是「这条绑定是否参与输出」的开关（按订阅单独停用某个节点）
  const profileNodes = allProfileNodes.filter((p) => p.enabled !== 0)
  if (profileNodes.length === 0) return { ok: false }

  const [nodeBundles, groups] = await Promise.all([
    loadNodesByKeys(env, ring, profileNodes.map((p) => p.node_key)),
    listGroupsWithBindings(env, bundle.id),
  ])
  if (nodeBundles.length === 0) return { ok: false }

  const present = new Set(nodeBundles.map((n) => n.node_key))
  const wasmReq = {
    plan: {
      profile: {
        name: bundle.name,
        mode,
        target,
        sb_ver: sbVer,
        name_template: bundle.name_template,
        userinfo_strategy: bundle.userinfo_strategy,
      },
      nodes: nodeBundles.map((n) => ({
        node_key: n.node_key,
        ir: n.ir,
        source_name: n.source_name,
        source_id: n.source_id,
      })),
      selections: profileNodes
        .filter((pn) => present.has(pn.node_key))
        .map((pn) => ({
          node_key: pn.node_key,
          position: pn.position,
          name_override: pn.name_override,
        })),
      groups,
    },
  }
  const rendered = wasmRenderProfile(wasmReq)
  if (!rendered.ok) return { ok: false }

  let userinfo: SubscriptionUserinfo | null = null
  if (bundle.userinfo_strategy !== 'none') {
    userinfo = await collectUserinfo(env, bundle, nodeBundles)
  }

  return {
    ok: true,
    contentType: rendered.content_type,
    content: rendered.content,
    filtered: rendered.filtered,
    warnings: rendered.warnings,
    userinfo,
    nodeCount: nodeBundles.length,
    etag: `W/"${createHash(rendered.content)}"`,
  }
}
