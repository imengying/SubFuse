/**
 * Profile 渲染链路（订阅输出、配置预览与预生成器共用）。
 */
import type { Env } from '../env'
import { open, type KeyRing } from '../crypto'
import {
  listNodeGroups,
  listSources,
  type ProfileBundle,
} from '../db'
import { wasmPlanProfile, wasmRenderProfile, type PlanResponse } from '../wasm/glue'
import { chunked, placeholders } from '../sql'
import { createHash } from '../hash'

export interface BuildResult {
  ok: true
  contentType: string
  content: string
  filtered: { node_key: string; name: string; protocol: string; reason: string }[]
  warnings: string[]
  nodeCount: number
  groupCount: number
  etag: string
  plan?: PlanResponse
}

export interface BuildFail {
  ok: false
}

export interface ResolvedGroupInput {
  id: number
  name: string
  position: number
  members: string[]
}

/** 产物变体的缓存键：target */
export function variantKey(target: string): string {
  return target.toLowerCase()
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

export interface PreparedPlan {
  profile: { name: string; target: string }
  nodes: { node_key: string; ir: Record<string, unknown>; source_name: string; source_id: number }[]
  selections: { node_key: string; position: number; name_override: string | null }[]
  groups: ResolvedGroupInput[]
}

/**
 * 从该订阅的节点分组汇总有效节点与分组顺序（订阅与预览共用，确保输出完全一致）。
 */
export async function prepareProfilePlan(
  env: Env,
  ring: KeyRing,
  profileId: number,
  profileName: string,
  target: string,
): Promise<PreparedPlan | null> {
  const nodeGroups = await listNodeGroups(env, profileId)
  if (nodeGroups.length === 0) return null

  // 按分组顺序 → 组内节点顺序去重收集已启用的节点绑定
  const orderedKeys: string[] = []
  const selectionByKey = new Map<string, { node_key: string; position: number; name_override: string | null }>()
  for (const g of nodeGroups) {
    for (const member of g.nodes) {
      if (member.enabled === 0) continue
      const existing = selectionByKey.get(member.node_key)
      if (!existing) {
        selectionByKey.set(member.node_key, {
          node_key: member.node_key,
          position: orderedKeys.length,
          name_override: member.name_override,
        })
        orderedKeys.push(member.node_key)
      } else if (!existing.name_override && member.name_override) {
        existing.name_override = member.name_override
      }
    }
  }
  if (orderedKeys.length === 0) return null

  const nodeBundles = await loadNodesByKeys(env, ring, orderedKeys)
  if (nodeBundles.length === 0) return null

  const present = new Set(nodeBundles.map((n) => n.node_key))
  const selections = orderedKeys
    .filter((k) => present.has(k))
    .map((k, index) => ({
      node_key: k,
      position: index,
      name_override: selectionByKey.get(k)?.name_override ?? null,
    }))

  // 仅包含有效成员的分组参与配置输出；保持用户排列的顺序
  const groups: ResolvedGroupInput[] = []
  for (const g of nodeGroups) {
    const members = g.nodes
      .filter((m) => m.enabled !== 0 && present.has(m.node_key))
      .map((m) => m.node_key)
    if (members.length === 0) continue
    groups.push({
      id: g.id,
      name: g.name,
      position: g.position,
      members,
    })
  }

  return {
    profile: { name: profileName, target },
    nodes: nodeBundles.map((n) => ({
      node_key: n.node_key,
      ir: n.ir,
      source_name: n.source_name,
      source_id: n.source_id,
    })),
    selections,
    groups,
  }
}

/** 执行一次完整渲染（含解密与 WASM 渲染）。 */
export async function buildRender(
  env: Env,
  ring: KeyRing,
  bundle: Pick<ProfileBundle, 'id' | 'name'>,
  target: string,
  opts: { includePlan?: boolean } = {},
): Promise<BuildResult | BuildFail> {
  const plan = await prepareProfilePlan(env, ring, bundle.id, bundle.name, target)
  if (!plan) return { ok: false }

  const rendered = wasmRenderProfile({ plan })
  if (!rendered.ok) return { ok: false }

  return {
    ok: true,
    contentType: rendered.content_type,
    content: rendered.content,
    filtered: rendered.filtered,
    warnings: rendered.warnings,
    nodeCount: rendered.stats.nodes,
    groupCount: rendered.stats.groups,
    etag: `W/"${createHash(rendered.content)}"`,
    ...(opts.includePlan ? { plan: wasmPlanProfile(plan) } : {}),
  }
}
