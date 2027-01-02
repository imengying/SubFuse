/**
 * 管理 REST API：/api/*
 * 登录、源管理、节点池、节点分组、订阅、影响预览与级联清理、配置预览。
 */
import { ApiError, type Env } from './env'
import { handleLogin, handleLogout, requireAdmin } from './auth'
import { parseMasterKey, type MasterKey } from './crypto'

function requireMasterKey(env: Env, message = 'MASTER_KEY 未配置'): MasterKey {
  const key = parseMasterKey(env.MASTER_KEY)
  if (!key) throw new ApiError(503, 'CONFIGURATION_ERROR', message)
  return key
}
import { clientIp, errorResponse, json, readJson } from './http'
import { pregenerateAll, pregenerateProfiles } from './pregenerate'
import { buildRender } from './subscription/build'
import { DEFAULT_SUBSCRIPTION_TARGET } from './subscription/ua'
import { API_POLICY, consumeRateLimit } from './rate-limit'
import {
  readTurnstileSettings,
  SETTING_TURNSTILE_ENABLED,
  SETTING_TURNSTILE_SITE_KEY,
  SETTING_TURNSTILE_SECRET_KEY,
  validateTurnstile,
  turnstileSiteKey,
} from './turnstile'
import { refreshAllSources, refreshOneSource } from './cron'
import { validatePublicHttpUrl } from './ssrf'
import { wasmEditNode, wasmParseSources, wasmRenderProfile } from './wasm/glue'
import {
  createNodeGroup,
  createProfile,
  createSource,
  deleteNodeGroup,
  deleteProfile,
  decryptNode,
  editNode,
  executeCleanup,
  getNodeGroup,
  getNodeRow,
  getProfile,
  resolveAppName,
  SETTING_SITE_NAME,
  settingStatement,
  secretSettingStatement,
  getSource,
  listNodeGroups,
  listNodes,
  listProfiles,
  listSources,
  previewImpact,
  refreshSourceNodes,
  reorderNodeGroups,
  resetProfileToken,
  updateNodeGroup,
  updateProfile,
  updateSource,
  type CleanupRequest,
  type NodeSelectionInput,
  type ProfileInput,
  type SourceRow,
} from './db'

export async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  try {
    const limit = await consumeRateLimit(env, 'RATE_LIMITER', `api:${clientIp(request)}`, API_POLICY)
    if (!limit.allowed) {
      return json({ error: { code: 'RATE_LIMITED', message: '请求过于频繁' } }, 429, {
        'retry-after': String(limit.retryAfterSeconds),
      })
    }

    const path = url.pathname
    if (path === '/api/auth/session') {
      const [authenticated, siteKey, appName] = await Promise.all([
        isAuthenticated(request, env),
        turnstileSiteKey(env),
        resolveAppName(env),
      ])
      return json({
        authenticated,
        turnstileSiteKey: siteKey,
        appName,
      })
    }
    if (path === '/api/auth/login' && request.method === 'POST') return await handleLogin(request, env)
    if (path === '/api/auth/logout' && request.method === 'POST') return await handleLogout(request, env)

    await requireAdmin(request, env)

    if (path === '/api/state' && request.method === 'GET') return await getState(env, request)

    if (path === '/api/settings' && request.method === 'GET') return await getSettings(env)
    if (path === '/api/settings' && request.method === 'PUT') return await putSettings(request, env)
    if (path === '/api/sources' && request.method === 'GET') {
      return json({ sources: (await listSources(env)).map(redactSource) })
    }
    if (path === '/api/sources' && request.method === 'POST') return await postSource(request, env)
    if (path === '/api/sources/refresh' && request.method === 'POST') return await refreshAll(env)
    if (path.startsWith('/api/sources/') && request.method === 'PUT') return await putSource(request, env, path)
    if (path.startsWith('/api/sources/') && path.endsWith('/refresh') && request.method === 'POST') {
      return await refreshSource(env, path)
    }
    if (path.startsWith('/api/sources/') && request.method === 'DELETE') return await deleteSource(env, path)

    if (path === '/api/nodes' && request.method === 'GET') return await getNodes(request, env, url)
    if (path === '/api/nodes/import' && request.method === 'POST') return await importNodes(request, env)
    if (path === '/api/nodes/edit' && request.method === 'POST') return await editNodeApi(request, env)

    if (path === '/api/node-groups' && request.method === 'GET') return await getNodeGroupsApi(env, url)
    if (path === '/api/node-groups' && request.method === 'POST') return await postNodeGroupApi(request, env)
    if (path === '/api/node-groups/reorder' && request.method === 'PUT') return await reorderNodeGroupsApi(request, env)
    if (path.startsWith('/api/node-groups/') && request.method === 'PUT') return await putNodeGroupApi(request, env, path)
    if (path.startsWith('/api/node-groups/') && request.method === 'DELETE') return await delNodeGroupApi(env, path)

    if (path === '/api/profiles' && request.method === 'GET') {
      return json({ profiles: await listProfiles(env, requireMasterKey(env)) })
    }
    if (path === '/api/profiles' && request.method === 'POST') return await postProfile(request, env)
    if (path.startsWith('/api/profiles/') && path.endsWith('/reset-token') && request.method === 'POST') {
      return await resetToken(env, path)
    }
    if (path.startsWith('/api/profiles/') && path.endsWith('/preview') && request.method === 'POST') {
      return await previewProfile(request, env, path)
    }
    if (path.startsWith('/api/profiles/') && request.method === 'PUT') return await putProfile(request, env, path)
    if (path.startsWith('/api/profiles/') && request.method === 'DELETE') return await delProfile(env, path)

    if (path === '/api/impact' && request.method === 'POST') return await postImpact(request, env, false)
    if (path === '/api/cleanup' && request.method === 'POST') return await postImpact(request, env, true)

    return errorResponse(404, 'NOT_FOUND', '接口不存在')
  } catch (err) {
    if (err instanceof ApiError) {
      return errorResponse(err.status, err.code, err.message)
    }
    const message = err instanceof Error ? err.message : '内部错误'
    return errorResponse(500, 'INTERNAL_ERROR', message)
  }
}

async function isAuthenticated(request: Request, env: Env): Promise<boolean> {
  try {
    await requireAdmin(request, env)
    return true
  } catch {
    return false
  }
}

async function getSettings(env: Env): Promise<Response> {
  const [siteName, turnstile] = await Promise.all([resolveAppName(env), readTurnstileSettings(env)])
  const warning = validateTurnstile(turnstile)
  return json({
    turnstile_state: warning ? 'broken' : turnstile.enabled ? 'required' : 'disabled',
    turnstile_warning: warning,
    site_name: siteName,
    turnstile: {
      enabled: turnstile.enabled,
      site_key: turnstile.siteKey,
      has_secret: turnstile.hasSecret,
    },
  })
}

interface SettingsBody {
  site_name?: string
  turnstile?: {
    enabled?: boolean
    site_key?: string
    secret_key?: string
    clear_secret?: boolean
  }
}

async function putSettings(request: Request, env: Env): Promise<Response> {
  const body = await readJson<SettingsBody>(request)
  const statements: D1PreparedStatement[] = []
  if (body.site_name !== undefined) {
    statements.push(settingStatement(env, SETTING_SITE_NAME, String(body.site_name ?? '')))
  }

  const t = body.turnstile
  if (t) {
    const current = await readTurnstileSettings(env)
    const enabled = t.enabled ?? current.enabled
    const siteKey = t.site_key === undefined ? current.siteKey : String(t.site_key ?? '').trim()
    const newSecret = String(t.secret_key ?? '').trim()
    const warning = validateTurnstile({
      enabled, siteKey, hasSecret: !t.clear_secret && (Boolean(newSecret) || current.hasSecret),
    })
    if (warning) throw new ApiError(400, 'BAD_REQUEST', warning)
    statements.push(
      settingStatement(env, SETTING_TURNSTILE_ENABLED, enabled ? '1' : null),
      settingStatement(env, SETTING_TURNSTILE_SITE_KEY, siteKey),
    )
    if (t.clear_secret) {
      statements.push(settingStatement(env, SETTING_TURNSTILE_SECRET_KEY, null, true))
    } else if (newSecret) {
      const masterKey = requireMasterKey(env, 'MASTER_KEY 未配置，无法保存私钥')
      statements.push(await secretSettingStatement(env, masterKey, SETTING_TURNSTILE_SECRET_KEY, newSecret))
    }
  }
  if (statements.length) await env.DB.batch(statements)
  return getSettings(env)
}

async function getState(env: Env, request: Request): Promise<Response> {
  const masterKey = requireMasterKey(env)
  const [sources, profiles, nodeGroups, appName, siteKey] = await Promise.all([
    listSources(env),
    listProfiles(env, masterKey),
    listNodeGroups(env),
    resolveAppName(env),
    turnstileSiteKey(env),
  ])
  return json({
    sources: sources.map(redactSource),
    profiles,
    nodeGroups,
    appName,
    turnstileSiteKey: siteKey,
    masterKeyConfigured: true,
    authenticated: true,
    ip: clientIp(request),
  })
}

function redactSource(row: SourceRow): Record<string, unknown> {
  const { url_enc, ...rest } = row
  return { ...rest, has_url: Boolean(url_enc) }
}

interface SourceBody {
  name?: string
  kind?: string
  url?: string
  enabled?: boolean
  fetch_interval_minutes?: number
  user_agent?: string | null
  sort_order?: number
}

function sourceInput(body: SourceBody, existing?: SourceRow) {
  const name = String(body.name ?? existing?.name ?? '').trim()
  if (!name) throw new ApiError(400, 'BAD_REQUEST', '名称不能为空')
  const kind: SourceRow['kind'] = existing?.kind ?? (body.kind === 'manual' ? 'manual' : 'remote')
  const url = kind === 'remote' ? String(body.url ?? '').trim() : undefined
  if (kind === 'remote' && (url || !existing)) {
    const check = validatePublicHttpUrl(url ?? '')
    if (!check.ok) throw new ApiError(400, 'BAD_URL', check.reason)
  }
  const interval = body.fetch_interval_minutes
  if (interval !== undefined && (!Number.isInteger(interval) || interval < 1 || interval > 10080)) {
    throw new ApiError(400, 'BAD_REQUEST', '刷新间隔必须为 1–10080 的整数分钟')
  }
  const ua = body.user_agent === undefined ? undefined : String(body.user_agent ?? '').trim() || null
  if (ua && /[\r\n]/.test(ua)) throw new ApiError(400, 'BAD_REQUEST', 'User-Agent 不能包含换行')
  return {
    name, kind, url, enabled: body.enabled ?? (existing?.enabled !== 0),
    fetch_interval_minutes: interval, user_agent: ua, sort_order: body.sort_order,
  }
}

async function postSource(request: Request, env: Env): Promise<Response> {
  const input = sourceInput(await readJson<SourceBody>(request))
  const masterKey = requireMasterKey(env)
  const id = await createSource(env, masterKey, input)
  if (input.kind === 'remote' && input.enabled) {
    const source = await getSource(env, id)
    if (source) {
      const result = await refreshOneSource(env, source)
      if (result.ok) await pregenerateProfiles(env, result.affectedProfileIds ?? [])
      return json(
        {
          ok: true,
          id,
          refresh: result.ok
            ? {
                ok: true,
                stats: {
                  added: result.added ?? 0,
                  updated: result.updated ?? 0,
                  staled: result.staled ?? 0,
                  restored: result.restored ?? 0,
                  warnings: result.warnings ?? 0,
                },
                format: result.format ?? null,
              }
            : { ok: false, error: result.error ?? '抓取失败' },
        },
        201,
      )
    }
  }
  return json({ ok: true, id }, 201)
}

async function putSource(request: Request, env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的源 ID')
  const existing = await getSource(env, id)
  if (!existing) throw new ApiError(404, 'NOT_FOUND', '源不存在')
  const input = sourceInput(await readJson<SourceBody>(request), existing)
  const ids = await updateSource(env, requireMasterKey(env), existing, input)
  await pregenerateProfiles(env, ids)
  return json({ ok: true })
}

async function deleteSource(env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的源 ID')
  const result = await executeCleanup(env, { action: 'source_delete', source_id: id })
  return json({ ok: true, ...result })
}

async function refreshSource(env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的源 ID')
  const source = await getSource(env, id)
  if (!source) throw new ApiError(404, 'NOT_FOUND', '源不存在')
  if (source.kind === 'manual') return json({ ok: true, skipped: true, reason: 'manual' })

  const result = await refreshOneSource(env, source)
  if (!result.ok) throw new ApiError(502, 'FETCH_FAILED', result.error ?? '抓取失败')
  await pregenerateProfiles(env, result.affectedProfileIds ?? [])
  return json({
    ok: true,
    stats: {
      added: result.added ?? 0,
      updated: result.updated ?? 0,
      staled: result.staled ?? 0,
      restored: result.restored ?? 0,
      warnings: result.warnings ?? 0,
    },
    warnings: result.details ?? [],
    format: result.format ?? null,
  })
}

async function editNodeApi(request: Request, env: Env): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request)
  const nodeKey = String(body.node_key ?? '')
  if (!nodeKey) throw new ApiError(400, 'BAD_REQUEST', '缺少 node_key')

  const row = await getNodeRow(env, nodeKey)
  if (!row) throw new ApiError(404, 'NOT_FOUND', '节点不存在')

  const masterKey = requireMasterKey(env)
  const bundle = await decryptNode(masterKey, row)

  let status: 'active' | 'stale' | 'disabled' = bundle.status as 'active' | 'stale' | 'disabled'
  if (body.status !== undefined) {
    const next = String(body.status)
    if (next !== 'active' && next !== 'stale' && next !== 'disabled') {
      throw new ApiError(400, 'BAD_REQUEST', '状态只能是 active / stale / disabled')
    }
    status = next
  }

  const patch: Record<string, unknown> = {}
  for (const field of EDIT_PATCH_FIELDS) {
    if (body[field] !== undefined) patch[field] = body[field]
  }

  const edited = wasmEditNode({
    source_id: row.source_id,
    ir: bundle.ir,
    patch,
    display_name: body.display_name === undefined ? bundle.display_name : (body.display_name as string | null),
    status,
  })
  if (!edited.ok || !edited.ir || !edited.identity) {
    throw new ApiError(400, 'BAD_REQUEST', edited.error?.message ?? '节点字段无效')
  }

  const result = await editNode(env, masterKey, nodeKey, {
    ir: edited.ir,
    identity: edited.identity,
    display_name: edited.display_name ?? null,
    status,
  })
  if (!result) throw new ApiError(404, 'NOT_FOUND', '节点不存在')
  if (result.conflict) {
    throw new ApiError(409, 'CONFLICT', '改动后的节点与同源已有节点重复（协议/地址/端口/凭据/传输层相同）')
  }

  await pregenerateProfiles(env, result.affected_profile_ids)
  return json({
    ok: true,
    node_key: result.node_key,
    previous_node_key: result.previous_node_key,
    rekeyed: result.rekeyed,
    affected_profile_ids: result.affected_profile_ids,
  })
}

const EDIT_PATCH_FIELDS = [
  'protocol',
  'server',
  'port',
  'uuid',
  'password',
  'username',
  'cipher',
  'private_key',
  'public_key',
  'preshared_key',
  'local_address_v4',
  'local_address_v6',
  'flow',
  'encryption',
  'obfs',
  'obfs_password',
  'ports',
  'look',
  'look_name',
  'plugin',
  'tls',
  'sni',
  'alpn',
  'fingerprint',
  'skip_cert_verify',
  'reality_public_key',
  'reality_short_id',
  'network',
  'ws_path',
  'ws_host',
  'grpc_service_name',
] as const

async function refreshAll(env: Env): Promise<Response> {
  const results = await refreshAllSources(env)
  await pregenerateAll(env)
  return json({ ok: true, results })
}

async function getNodes(_request: Request, env: Env, url: URL): Promise<Response> {
  const masterKey = requireMasterKey(env)
  const sourceId = url.searchParams.get('sourceId')
  const status = url.searchParams.get('status') ?? undefined
  const search = url.searchParams.get('search') ?? undefined
  const nodes = await listNodes(env, masterKey, {
    sourceId: sourceId ? Number(sourceId) : undefined,
    status,
    search,
  })
  return json({ nodes: nodes.map((n) => ({ ...n, cred: undefined })) })
}

async function importNodes(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{
    source_id?: number
    source_name?: string
    content?: string
    enabled?: boolean
    replace_same_name?: boolean
  }>(request)
  const content = String(body.content ?? '')
  if (!content.trim()) throw new ApiError(400, 'BAD_REQUEST', '内容不能为空')
  const masterKey = requireMasterKey(env)

  function parse(sourceId: number) {
    const parsed = wasmParseSources({
      sources: [{ source_id: sourceId, name: 'manual', kind: 'manual', format_hint: null, content }],
    })
    const result = parsed.results?.[0]
    if (!parsed.ok || !result?.nodes.length) {
      throw new ApiError(400, 'PARSE_FAILED', '未识别到有效节点，请检查分享链接、Base64 或 YAML 格式')
    }
    return result
  }

  let sourceId = body.source_id
  let mode: 'merge' | 'merge_by_name' = 'merge'
  if (!sourceId) {
    parse(0) // 先验证，创建成功后使用实际源 ID 生成节点主键。
    const name = String(body.source_name ?? '').trim() || `手工源 ${new Date().toISOString().slice(5, 16).replace('T', ' ')}`
    sourceId = await createSource(env, masterKey, { name, kind: 'manual', enabled: body.enabled })
  } else {
    const source = await getSource(env, sourceId)
    if (!source) throw new ApiError(404, 'NOT_FOUND', '源不存在')
    if (body.replace_same_name === true) {
      if (source.kind !== 'manual') throw new ApiError(400, 'BAD_REQUEST', '仅手工源支持按名称替换')
      mode = 'merge_by_name'
    }
  }
  const result = parse(sourceId)
  const stats = await refreshSourceNodes(env, masterKey, sourceId, result.nodes, result.warnings, mode)
  await pregenerateProfiles(env, stats.affectedProfileIds)
  return json({ ok: true, source_id: sourceId, stats, warnings: result.warnings, parsed: result.stats })
}

// ---------------------------------------------------------------------------
// 节点分组 API
// ---------------------------------------------------------------------------

async function getNodeGroupsApi(env: Env, url: URL): Promise<Response> {
  const raw = url.searchParams.get('profileId')
  const profileId = raw ? Number(raw) : undefined
  if (raw && !Number.isFinite(profileId)) throw new ApiError(400, 'BAD_REQUEST', '无效的订阅 ID')
  return json({ groups: await listNodeGroups(env, profileId) })
}

function parseSelections(raw: unknown): NodeSelectionInput[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new ApiError(400, 'BAD_REQUEST', '分组成员必须是数组')
  return raw.map((item, index) => {
    if (typeof item?.node_key !== 'string' || !item.node_key.trim()) {
      throw new ApiError(400, 'BAD_REQUEST', `第 ${index + 1} 个分组成员缺少节点标识`)
    }
    return {
      node_key: item.node_key.trim(),
      position: typeof item.position === 'number' ? item.position : index,
      name_override: String(item.name_override ?? '').trim() || null,
      enabled: item.enabled === undefined ? true : Boolean(item.enabled),
    }
  })
}

async function postNodeGroupApi(request: Request, env: Env): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request)
  const profileId = Number(body.profile_id)
  if (!Number.isFinite(profileId) || profileId <= 0) {
    throw new ApiError(400, 'BAD_REQUEST', '请选择所属订阅')
  }
  const profile = await getProfile(env, profileId)
  if (!profile) throw new ApiError(404, 'NOT_FOUND', '所属订阅不存在')
  const name = String(body.name ?? '').trim()
  if (!name) throw new ApiError(400, 'BAD_REQUEST', '分组名称不能为空')

  const dup = await env.DB.prepare('SELECT id FROM node_groups WHERE profile_id = ? AND name = ?')
    .bind(profileId, name)
    .first<{ id: number }>()
  if (dup) throw new ApiError(409, 'CONFLICT', '该订阅下已存在同名分组')

  const selections = parseSelections(body.selections)
  const id = await createNodeGroup(env, {
    profile_id: profileId,
    name,
    position: typeof body.position === 'number' ? body.position : undefined,
    selections,
  })
  await pregenerateProfiles(env, [profileId])
  return json({ ok: true, id }, 201)
}

async function putNodeGroupApi(request: Request, env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的分组 ID')
  const existing = await getNodeGroup(env, id)
  if (!existing) throw new ApiError(404, 'NOT_FOUND', '分组不存在')

  const body = await readJson<Record<string, unknown>>(request)
  const nextProfileId = body.profile_id !== undefined ? Number(body.profile_id) : existing.profile_id
  if (!Number.isFinite(nextProfileId) || nextProfileId <= 0) {
    throw new ApiError(400, 'BAD_REQUEST', '所属订阅无效')
  }
  if (nextProfileId !== existing.profile_id) {
    const targetProfile = await getProfile(env, nextProfileId)
    if (!targetProfile) throw new ApiError(404, 'NOT_FOUND', '所属订阅不存在')
  }
  const nextName = body.name !== undefined ? String(body.name ?? '').trim() : existing.name
  if (!nextName) throw new ApiError(400, 'BAD_REQUEST', '分组名称不能为空')

  const dup = await env.DB.prepare('SELECT id FROM node_groups WHERE profile_id = ? AND name = ? AND id <> ?')
    .bind(nextProfileId, nextName, id)
    .first<{ id: number }>()
  if (dup) throw new ApiError(409, 'CONFLICT', '该订阅下已存在同名分组')

  const result = await updateNodeGroup(env, id, {
    name: nextName,
    profile_id: nextProfileId,
    position: typeof body.position === 'number' ? body.position : undefined,
    selections: parseSelections(body.selections),
  })
  if (!result) throw new ApiError(404, 'NOT_FOUND', '分组不存在')
  await pregenerateProfiles(env, result.affectedProfileIds)
  return json({ ok: true })
}

async function reorderNodeGroupsApi(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{ profile_id?: number; group_ids?: unknown }>(request)
  const profileId = Number(body.profile_id)
  if (!Number.isFinite(profileId) || profileId <= 0) throw new ApiError(400, 'BAD_REQUEST', '无效的订阅 ID')
  const profile = await getProfile(env, profileId)
  if (!profile) throw new ApiError(404, 'NOT_FOUND', '订阅不存在')
  if (!Array.isArray(body.group_ids)) throw new ApiError(400, 'BAD_REQUEST', '缺少 group_ids')
  const groupIds = body.group_ids.map(Number)
  const ids = new Set(groupIds)
  const { results } = await env.DB.prepare('SELECT id FROM node_groups WHERE profile_id = ?')
    .bind(profileId).all<{ id: number }>()
  if (groupIds.length !== results.length || ids.size !== results.length || results.some((g) => !ids.has(g.id))) {
    throw new ApiError(409, 'CONFLICT', '分组列表不匹配，请刷新后重新排序')
  }
  await reorderNodeGroups(env, profileId, groupIds)
  await pregenerateProfiles(env, [profileId])
  return json({ ok: true })
}

async function delNodeGroupApi(env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的分组 ID')
  const profileId = await deleteNodeGroup(env, id)
  if (profileId === null) throw new ApiError(404, 'NOT_FOUND', '分组不存在')
  await pregenerateProfiles(env, [profileId])
  return json({ ok: true })
}

// ---------------------------------------------------------------------------
// 订阅 API
// ---------------------------------------------------------------------------

function profileBody(body: Record<string, unknown>, existing?: ProfileInput): ProfileInput {
  return {
    name: String(body.name ?? existing?.name ?? '').trim(),
    enabled: body.enabled === undefined ? existing?.enabled : Boolean(body.enabled),
    sort_order: typeof body.sort_order === 'number' ? body.sort_order : existing?.sort_order,
  }
}

async function postProfile(request: Request, env: Env): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request)
  const input = profileBody(body)
  if (!input.name) throw new ApiError(400, 'BAD_REQUEST', '订阅名不能为空')
  const masterKey = requireMasterKey(env)
  const id = await createProfile(env, masterKey, input)
  return json({ ok: true, id }, 201)
}

async function putProfile(request: Request, env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的订阅 ID')
  const existing = await getProfile(env, id)
  if (!existing) throw new ApiError(404, 'NOT_FOUND', '订阅不存在')
  const body = await readJson<Record<string, unknown>>(request)
  const input = profileBody(body, {
    name: existing.name,
    enabled: existing.enabled === 1,
  })
  await updateProfile(env, id, input)
  await pregenerateProfiles(env, [id])
  return json({ ok: true })
}

async function delProfile(env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的订阅 ID')
  await deleteProfile(env, id)
  return json({ ok: true })
}

async function resetToken(env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的订阅 ID')
  const token = await resetProfileToken(env, requireMasterKey(env), id)
  await pregenerateProfiles(env, [id])
  return json({ ok: true, token })
}

async function postImpact(request: Request, env: Env, execute: boolean): Promise<Response> {
  const body = await readJson<CleanupRequest>(request)
  if (!['delete', 'disable', 'purge_stale', 'source_disable', 'source_delete'].includes(body.action)) {
    throw new ApiError(400, 'BAD_REQUEST', '无效的清理操作')
  }
  if (execute) {
    const result = await executeCleanup(env, body)
    await pregenerateProfiles(env, result.affected_profile_ids)
    return json({ ok: true, ...result })
  }
  return json({ ok: true, ...(await previewImpact(env, body)) })
}

async function previewProfile(request: Request, env: Env, path: string): Promise<Response> {
  const profileId = Number(path.split('/')[3])
  const body = await readJson<{ target?: string }>(request)
  const profile = await getProfile(env, profileId)
  if (!profile) throw new ApiError(404, 'NOT_FOUND', '订阅不存在')
  const masterKey = requireMasterKey(env)
  const target = body.target ?? DEFAULT_SUBSCRIPTION_TARGET

  const built = await buildRender(env, masterKey, { id: profile.id, name: profile.name }, target, { includePlan: true })
  if (!built.ok) {
    // 暂无可用节点时也通过 WASM 返回合法空配置，便于预览页展示结构与提示
    const emptyPlan = {
      profile: { name: profile.name, target },
      nodes: [],
      selections: [],
      groups: [],
    }
    const rendered = wasmRenderProfile({ plan: emptyPlan })
    return json({
      ok: rendered.ok,
      content_type: rendered.content_type,
      content: rendered.content,
      stats: rendered.stats,
      filtered: rendered.filtered,
      warnings: ['当前订阅下的节点分组尚未绑定可用节点'],
      plan: { ok: true, nodes: [], groups: [], filtered: [], warnings: [] },
    })
  }
  return json({
    ok: true,
    content_type: built.contentType,
    content: built.content,
    stats: { nodes: built.nodeCount, groups: built.groupCount },
    filtered: built.filtered,
    warnings: built.warnings,
    plan: built.plan,
  })
}
