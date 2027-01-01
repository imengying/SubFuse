/**
 * Profile 渲染链路（订阅输出、预览与预生成器共用）。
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
import { wasmRenderProfile } from '../wasm/glue'
import { chunked, placeholders } from '../sql'
import { createHash } from '../hash'

export interface BuildResult {
  ok: true
  contentType: string
  content: string
  filtered: { node_key: string; name: string; protocol: string; reason: string }[]
  warnings: string[]
  nodeCount: number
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

/** 产物变体的缓存键：target + mode */
export function variantKey(target: string, mode: string): string {
  return `${target}:${mode}`
}

export async function listGroupsWithBindings(env: Env, profileId: number): Promise<ResolvedGroup[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM proxy_groups WHERE profile_id = ? ORDER BY position ASC, id ASC',
  )
    .bind(profileId)
    .all<GroupRow>()
  const out: ResolvedGroup[] = []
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

/** 执行一次完整渲染（含解密与 WASM 渲染）。 */
export async function buildRender(
  env: Env,
  ring: KeyRing,
  bundle: ProfileBundle,
  target: string,
  mode: string,
): Promise<BuildResult | BuildFail> {
  const allProfileNodes = await listProfileNodes(env, bundle.id)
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
        name_template: bundle.name_template,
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

  return {
    ok: true,
    contentType: rendered.content_type,
    content: rendered.content,
    filtered: rendered.filtered,
    warnings: rendered.warnings,
    nodeCount: nodeBundles.length,
    etag: `W/"${createHash(rendered.content)}"`,
  }
}
