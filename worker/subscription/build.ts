/**
 * Profile 渲染链路（订阅输出、配置预览与预生成器共用）。
 */
import type { Env } from '../env'
import { open, type MasterKey } from '../crypto'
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

/** 渲染格式版本：渲染输出结构变化时递增，自动淘汰旧缓存产物 */
const RENDER_FORMAT_VERSION = 'r2'

/** 产物变体的缓存键：渲染格式版本 + target */
export function variantKey(target: string): string {
  return `${RENDER_FORMAT_VERSION}:${target.toLowerCase()}`
}

export interface LoadedNode {
  node_key: string
  ir: Record<string, unknown>
  source_id: number
  source_name: string
}

export async function loadNodesByKeys(
  env: Env,
  masterKey: MasterKey,
  keys: string[],
): Promise<LoadedNode[]> {
  if (keys.length === 0) return []
  const rows: { node_key: string; source_id: number; ir_enc: string; display_name: string | null }[] = []
  for (const part of chunked(keys)) {
    const { results } = await env.DB.prepare(
      `SELECT node_key, source_id, ir_enc, display_name FROM nodes WHERE source_id IN (SELECT id FROM sources WHERE enabled = 1) AND node_key IN (${placeholders(part.length)}) AND status = 'active'`,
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
        await open(masterKey, row.ir_enc, { table: 'nodes', column: 'ir_enc', key: row.node_key }),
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
  masterKey: MasterKey,
  profileId: number,
  profileName: string,
  target: string,
): Promise<PreparedPlan | null> {
  const nodeGroups = await listNodeGroups(env, profileId)
  if (nodeGroups.length === 0) return null

  const keys = new Set<string>()
  for (const group of nodeGroups) {
    for (const m of group.nodes) if (m.enabled) keys.add(m.node_key)
  }
  const loaded = await loadNodesByKeys(env, masterKey, [...keys])
  if (!loaded.length) return null
  const byKey = new Map(loaded.map((node) => [node.node_key, node]))

  // 一条物理节点只解密一次。不同组的覆盖名独立，相同输出名复用一份代理定义。
  const nodes: LoadedNode[] = []
  const selections: PreparedPlan['selections'] = []
  const groups: ResolvedGroupInput[] = []
  const aliases = new Map<string, Map<string, string>>()
  for (const group of nodeGroups) {
    const members: string[] = []
    for (const m of group.nodes) {
      const node = byKey.get(m.node_key)
      if (!node || !m.enabled) continue
      const name = m.name_override || String(node.ir.name)
      const names = aliases.get(m.node_key) ?? new Map<string, string>()
      let id = names.get(name)
      if (!id) {
        id = names.size ? `${m.node_key}:${names.size}` : m.node_key
        names.set(name, id)
        aliases.set(m.node_key, names)
        nodes.push({ ...node, node_key: id })
        selections.push({ node_key: id, position: selections.length, name_override: m.name_override })
      }
      members.push(id)
    }
    if (members.length) groups.push({ id: group.id, name: group.name, position: group.position, members })
  }
  return { profile: { name: profileName, target }, nodes, selections, groups }
}

/** 执行一次完整渲染（含解密与 WASM 渲染）。 */
export async function buildRender(
  env: Env,
  masterKey: MasterKey,
  bundle: Pick<ProfileBundle, 'id' | 'name'>,
  target: string,
  opts: { includePlan?: boolean } = {},
): Promise<BuildResult | BuildFail> {
  const plan = await prepareProfilePlan(env, masterKey, bundle.id, bundle.name, target)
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
