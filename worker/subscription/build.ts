/**
 * Profile 渲染链路（订阅输出、配置预览与预生成器共用）。
 */
import type { Env } from '../env'
import { open, type MasterKey } from '../crypto'
import {
  listProfileNodes,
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
 * 汇总该订阅的有效节点与顺序（订阅输出、预览与预生成共用，确保结果一致）。
 */
export async function prepareProfilePlan(
  env: Env,
  masterKey: MasterKey,
  profileId: number,
  profileName: string,
  target: string,
): Promise<PreparedPlan | null> {
  const profileNodes = await listProfileNodes(env, profileId)
  if (profileNodes.length === 0) return null

  const enabledRows = profileNodes.filter((m) => m.enabled === 1)
  if (enabledRows.length === 0) return null

  const loaded = await loadNodesByKeys(env, masterKey, enabledRows.map((m) => m.node_key))
  if (!loaded.length) return null
  const byKey = new Map(loaded.map((node) => [node.node_key, node]))

  const nodes: LoadedNode[] = []
  const selections: PreparedPlan['selections'] = []
  for (const m of enabledRows) {
    const node = byKey.get(m.node_key)
    if (!node) continue
    nodes.push(node)
    selections.push({ node_key: m.node_key, position: selections.length, name_override: m.name_override })
  }
  if (!selections.length) return null
  return { profile: { name: profileName, target }, nodes, selections, groups: [] }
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
