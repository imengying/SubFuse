/**
 * 管理 REST API：/api/*
 * 登录、源管理、节点池、Profile、策略组、影响预览与级联清理、预览渲染。
 */
import { ApiError, type Env } from './env'
import { handleLogin, handleLogout, requireAdmin } from './auth'
import { parseMasterKeys } from './crypto'
import { clientIp, errorResponse, json, readJson } from './http'
import { pregenerateAll, pregenerateProfiles } from './pregenerate'
import { loadNodesByKeys } from './subscription/build'
import { ensureShortCode, revokeShortCode, rotateShortCode } from './short-code'
import { API_POLICY, consumeRateLimit } from './rate-limit'
import {
  readTurnstileSettings,
  SETTING_TURNSTILE_ENABLED,
  SETTING_TURNSTILE_SITE_KEY,
  SETTING_TURNSTILE_SECRET_KEY,
  turnstileGate,
  turnstileSiteKey,
} from './turnstile'
import { refreshAllSources, refreshOneSource } from './cron'
import { validatePublicHttpUrl } from './ssrf'
import { wasmEditNode, wasmParseSources, wasmPlanProfile, wasmRenderProfile } from './wasm/glue'
import {
  createGroup,
  createProfile,
  createSource,
  deleteGroup,
  deleteProfile,
  decryptNode,
  editNode,
  executeCleanup,
  getNodeRow,
  getProfile,
  resolveAppName,
  SETTING_SITE_NAME,
  setSetting,
  setSecretSetting,
  getSource,
  listGroups,
  listGroupMembers,
  listGroupRefs,
  listNodes,
  listProfileNodes,
  listProfiles,
  listSources,
  previewImpact,
  refreshSourceNodes,
  resetProfileToken,
  setProfileNodes,
  updateGroup,
  updateProfile,
  updateSource,
  type CleanupRequest,
  type GroupInput,
  type ProfileInput,
  type SourceRow,
} from './db'

export async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  try {
    // 限流（管理 API 60/60s per IP）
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

    // 以下全部需要登录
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

    if (path === '/api/profiles' && request.method === 'GET') {
      return json({ profiles: await withShortCodes(env, await listProfiles(env, parseMasterKeys(env.MASTER_KEY)), url.toString()) })
    }
    if (path === '/api/profiles' && request.method === 'POST') return await postProfile(request, env)
    if (path.startsWith('/api/profiles/') && path.endsWith('/reset-token') && request.method === 'POST') {
      return await resetToken(env, path)
    }
    if (path.startsWith('/api/profiles/') && path.endsWith('/short-link') && request.method === 'POST') {
      return await postShortLink(request, env, path, 'ensure')
    }
    if (path.startsWith('/api/profiles/') && path.endsWith('/short-link/rotate') && request.method === 'POST') {
      return await postShortLink(request, env, path, 'rotate')
    }
    if (path.startsWith('/api/profiles/') && path.endsWith('/short-link') && request.method === 'DELETE') {
      return await delShortLink(env, path)
    }
    if (path.startsWith('/api/profiles/') && path.endsWith('/nodes') && request.method === 'GET') {
      return await getProfileNodes(env, path)
    }
    if (path.startsWith('/api/profiles/') && path.endsWith('/nodes') && request.method === 'PUT') {
      return await putProfileNodes(request, env, path)
    }
    if (path.startsWith('/api/profiles/') && path.endsWith('/groups') && request.method === 'GET') {
      return await getProfileGroups(env, path)
    }
    if (path.startsWith('/api/profiles/') && path.endsWith('/groups') && request.method === 'POST') {
      return await postGroup(request, env, path)
    }
    if (path.startsWith('/api/profiles/') && path.endsWith('/preview') && request.method === 'POST') {
      return await previewProfile(request, env, path)
    }
    if (path.startsWith('/api/profiles/') && request.method === 'PUT') return await putProfile(request, env, path)
    if (path.startsWith('/api/profiles/') && request.method === 'DELETE') return await delProfile(env, path)

    if (path.startsWith('/api/groups/') && request.method === 'PUT') return await putGroup(request, env, path)
    if (path.startsWith('/api/groups/') && request.method === 'DELETE') return await delGroup(env, path)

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

/** 给 Profile 列表补上 short_code / short_link（一次性查表，避免每个 profile 一次查询） */
async function withShortCodes(
  env: Env,
  profiles: Awaited<ReturnType<typeof listProfiles>>,
  url: string,
): Promise<(Awaited<ReturnType<typeof listProfiles>>[number] & { short_code: string | null; short_link: string | null })[]> {
  const { results } = await env.DB.prepare('SELECT code, profile_id FROM profile_short_codes').all<{
    code: string
    profile_id: number
  }>()
  const byProfile = new Map((results ?? []).map((r) => [r.profile_id, r.code]))
  const origin = new URL(url).origin
  return profiles.map((p) => {
    const code = byProfile.get(p.id) ?? null
    return { ...p, short_code: code, short_link: code ? `${origin}/s/${code}` : null }
  })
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
  return json({
    site_name: siteName,
    turnstile: {
      enabled: turnstile.enabled,
      site_key: turnstile.siteKey,
      // 永不回传私钥明文，只回「是否已配置」
      has_secret: turnstile.hasSecret,
    },
  })
}

interface SettingsBody {
  site_name?: string
  turnstile?: {
    enabled?: boolean
    site_key?: string
    /** 留空表示「不修改」，避免每次保存都要重填私钥 */
    secret_key?: string
    /** 显式清除私钥 */
    clear_secret?: boolean
  }
}

async function putSettings(request: Request, env: Env): Promise<Response> {
  const body = await readJson<SettingsBody>(request)
  const ring = parseMasterKeys(env.MASTER_KEY)

  if (body.site_name !== undefined) {
    await setSetting(env, SETTING_SITE_NAME, String(body.site_name ?? ''))
  }

  const t = body.turnstile
  if (t) {
    if (t.enabled !== undefined) {
      await setSetting(env, SETTING_TURNSTILE_ENABLED, t.enabled ? '1' : null)
    }
    if (t.site_key !== undefined) {
      await setSetting(env, SETTING_TURNSTILE_SITE_KEY, String(t.site_key ?? ''))
    }
    if (t.clear_secret) {
      await setSecretSetting(env, ring, SETTING_TURNSTILE_SECRET_KEY, null)
    } else if (t.secret_key !== undefined && String(t.secret_key).trim()) {
      if (ring.keys.length === 0) throw new ApiError(503, 'CONFIGURATION_ERROR', 'MASTER_KEY 未配置，无法保存私钥')
      await setSecretSetting(env, ring, SETTING_TURNSTILE_SECRET_KEY, String(t.secret_key))
    }
  }

  // 用完即查：让调用方立刻知道配置是否完整（例如勾了启用却没填 key）
  const gate = await turnstileGate(env)
  const settings = await getSettings(env)
  const payload = (await settings.json()) as Record<string, unknown>
  return json({
    ...payload,
    turnstile_state: gate.state,
    turnstile_warning: gate.state === 'broken' ? gate.message : null,
  })
}

async function getState(env: Env, request: Request): Promise<Response> {
  const ring = parseMasterKeys(env.MASTER_KEY)
  const [sources, profiles, appName, siteKey] = await Promise.all([
    listSources(env),
    listProfiles(env, ring),
    resolveAppName(env),
    turnstileSiteKey(env),
  ])
  return json({
    sources: sources.map(redactSource),
    profiles: await withShortCodes(env, profiles, request.url),
    appName,
    turnstileSiteKey: siteKey,
    masterKeyConfigured: ring.keys.length > 0,
    authenticated: true,
    ip: clientIp(request),
  })
}

/** 前端可见的源：永不返回 url_enc 密文列，只回 has_url 布尔 */
function redactSource(row: SourceRow): Record<string, unknown> {
  const { url_enc, ...rest } = row
  return { ...rest, has_url: Boolean(url_enc) }
}

async function postSource(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{ name?: string; kind?: string; url?: string; enabled?: boolean; fetch_interval_minutes?: number }>(request)
  const name = String(body.name ?? '').trim()
  if (!name) throw new ApiError(400, 'BAD_REQUEST', '名称不能为空')
  const kind = body.kind === 'manual' ? 'manual' : 'remote'
  if (kind === 'remote') {
    const url = String(body.url ?? '').trim()
    const check = validatePublicHttpUrl(url)
    if (!check.ok) throw new ApiError(400, 'BAD_URL', check.reason)
  }
  const ring = parseMasterKeys(env.MASTER_KEY)
  if (ring.keys.length === 0) throw new ApiError(503, 'CONFIGURATION_ERROR', 'MASTER_KEY 未配置')
  const id = await createSource(env, ring, { name, kind, url: body.url, enabled: body.enabled, fetch_interval_minutes: body.fetch_interval_minutes })
  return json({ ok: true, id }, 201)
}

async function putSource(request: Request, env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的源 ID')
  const existing = await getSource(env, id)
  if (!existing) throw new ApiError(404, 'NOT_FOUND', '源不存在')
  const body = await readJson<{ name?: string; kind?: string; url?: string; enabled?: boolean; fetch_interval_minutes?: number; user_agent?: string; sort_order?: number }>(request)
  if (body.url) {
    const check = validatePublicHttpUrl(body.url)
    if (!check.ok) throw new ApiError(400, 'BAD_URL', check.reason)
  }
  await updateSource(env, parseMasterKeys(env.MASTER_KEY), id, {
    name: body.name ?? existing.name,
    kind: existing.kind,
    url: existing.kind === 'remote' ? body.url : undefined,
    enabled: body.enabled,
    fetch_interval_minutes: body.fetch_interval_minutes,
    user_agent: body.user_agent,
    sort_order: body.sort_order,
  })
  return json({ ok: true })
}

async function deleteSource(env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的源 ID')
  // 级联：先清理绑定，再删源（FK 级联节点）
  const result = await executeCleanup(env, { action: 'source_delete', source_id: id })
  return json({ ok: true, ...result })
}

async function refreshSource(env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的源 ID')
  const source = await getSource(env, id)
  if (!source) throw new ApiError(404, 'NOT_FOUND', '源不存在')
  if (source.kind === 'manual') return json({ ok: true, skipped: true, reason: 'manual' })

  // 与 Cron 共用同一条刷新链路（抓取 → 解析 → 合并 → 统计 → refresh_runs 审计）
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

/**
 * 节点编辑。
 *
 * 字段白名单、取值收敛、端口/地址校验、凭据按协议清空、身份重算 —— 规则全在
 * Rust 的 `src/edit.rs`（WASM 导出 `edit_node`）。这里只做三件事：
 *   1. 解密现有 IR 交给 WASM
 *   2. 把合并结果写回库（含 key 变化时的绑定迁移，见 db.editNode）
 *   3. 重建受影响 Profile 的预生成产物
 */
async function editNodeApi(request: Request, env: Env): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request)
  const nodeKey = String(body.node_key ?? '')
  if (!nodeKey) throw new ApiError(400, 'BAD_REQUEST', '缺少 node_key')

  const row = await getNodeRow(env, nodeKey)
  if (!row) throw new ApiError(404, 'NOT_FOUND', '节点不存在')

  const ring = parseMasterKeys(env.MASTER_KEY)
  const bundle = await decryptNode(ring, row)

  let status: 'active' | 'stale' | 'disabled' = bundle.status as 'active' | 'stale' | 'disabled'
  if (body.status !== undefined) {
    const next = String(body.status)
    if (next !== 'active' && next !== 'stale' && next !== 'disabled') {
      throw new ApiError(400, 'BAD_REQUEST', '状态只能是 active / stale / disabled')
    }
    status = next
  }

  // 补丁只保留白名单字段（其余字段直接丢掉，不会污染 IR）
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

  const result = await editNode(env, ring, nodeKey, {
    ir: edited.ir,
    identity: edited.identity,
    display_name: edited.display_name ?? null,
    status,
  })
  if (!result) throw new ApiError(404, 'NOT_FOUND', '节点不存在')
  if (result.conflict) {
    throw new ApiError(409, 'CONFLICT', '改动后的节点与同源已有节点重复（协议/地址/端口/凭据/传输层相同）')
  }

  // 编辑影响输出正文：重建受影响 Profile 的预生成产物
  await pregenerateProfiles(env, result.affected_profile_ids)
  return json({
    ok: true,
    node_key: result.node_key,
    previous_node_key: result.previous_node_key,
    rekeyed: result.rekeyed,
    affected_profile_ids: result.affected_profile_ids,
  })
}

/** 允许从请求体透传给 WASM 的补丁字段（白名单，其余忽略） */
const EDIT_PATCH_FIELDS = [
  'protocol',
  'server',
  'port',
  'uuid',
  'password',
  'username',
  'cipher',
  'flow',
  'encryption',
  'obfs',
  'obfs_password',
  'plugin',
  'clear_credentials',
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
  // 刷新会递增受影响 Profile 的 revision，顺带重建预生成产物
  await pregenerateAll(env)
  return json({ ok: true, results })
}

async function getNodes(_request: Request, env: Env, url: URL): Promise<Response> {
  const ring = parseMasterKeys(env.MASTER_KEY)
  const sourceId = url.searchParams.get('sourceId')
  const status = url.searchParams.get('status') ?? undefined
  const search = url.searchParams.get('search') ?? undefined
  const nodes = await listNodes(env, ring, {
    sourceId: sourceId ? Number(sourceId) : undefined,
    status,
    search,
  })
  return json({ nodes: nodes.map((n) => ({ ...n, cred: undefined })) })
}

async function importNodes(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{ source_id?: number; content?: string }>(request)
  const content = String(body.content ?? '')
  if (!content.trim()) throw new ApiError(400, 'BAD_REQUEST', '内容不能为空')
  const ring = parseMasterKeys(env.MASTER_KEY)
  let sourceId = body.source_id
  if (!sourceId) {
    sourceId = await createSource(env, ring, { name: `手工导入 ${new Date().toISOString().slice(0, 16)}`, kind: 'manual' })
  } else {
    const source = await getSource(env, sourceId)
    if (!source) throw new ApiError(404, 'NOT_FOUND', '源不存在')
  }
  const parsed = wasmParseSources({
    sources: [{ source_id: sourceId, name: 'manual', kind: 'manual', format_hint: null, content }],
  })
  if (!parsed.ok) throw new ApiError(500, 'PARSE_FAILED', parsed.error?.message ?? '解析失败')
  const result = parsed.results[0]
  // 导入操作为增量合并，不得把所选源里原有节点标为 stale
  const stats = await refreshSourceNodes(env, ring, sourceId, result.nodes as never[], result.warnings, 'merge')
  await pregenerateProfiles(env, stats.affectedProfileIds)
  return json({ ok: true, source_id: sourceId, stats, warnings: result.warnings, parsed: result.stats })
}

function profileBody(body: Record<string, unknown>, existing?: ProfileInput): ProfileInput {
  return {
    name: String(body.name ?? existing?.name ?? '').trim(),
    enabled: body.enabled === undefined ? existing?.enabled : Boolean(body.enabled),
    template_mode: (body.template_mode as ProfileInput['template_mode']) ?? existing?.template_mode,
    default_target: typeof body.default_target === 'string' ? body.default_target : existing?.default_target,
    name_template: body.name_template === undefined ? existing?.name_template : (body.name_template as string | null),
    encrypt_mode: typeof body.encrypt_mode === 'string' ? body.encrypt_mode : existing?.encrypt_mode,
    encrypt_only: body.encrypt_only === undefined ? existing?.encrypt_only : Boolean(body.encrypt_only),
    age_recipient: body.age_recipient === undefined ? existing?.age_recipient : (body.age_recipient as string | null),
    passphrase: body.passphrase === undefined ? existing?.passphrase : (body.passphrase as string | null),
    access_key: body.access_key === undefined ? existing?.access_key : (body.access_key as string | null),
    userinfo_strategy: typeof body.userinfo_strategy === 'string' ? body.userinfo_strategy : existing?.userinfo_strategy,
    sort_order: typeof body.sort_order === 'number' ? body.sort_order : existing?.sort_order,
  }
}

async function postProfile(request: Request, env: Env): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request)
  const input = profileBody(body)
  if (!input.name) throw new ApiError(400, 'BAD_REQUEST', '订阅名不能为空')
  const ring = parseMasterKeys(env.MASTER_KEY)
  const id = await createProfile(env, ring, input)
  // 新建订阅默认绑定节点池里全部 active 节点（否则界面新建的订阅 /sub 直接 404）；
  // 请求里显式给了 node_keys 时按给定的来，传空数组表示「先不绑」。
  const requested = Array.isArray(body.node_keys) ? (body.node_keys as string[]) : null
  const selections =
    requested !== null
      ? requested.map((key, index) => ({ node_key: key, position: index }))
      : await defaultNodeSelections(env)
  if (selections.length > 0) {
    await setProfileNodes(env, id, selections)
    await pregenerateProfiles(env, [id])
  }
  return json({ ok: true, id, node_count: selections.length }, 201)
}

/** 新建订阅的默认绑定：节点池里所有 active 节点，按来源 + 名称排序保证确定性 */
async function defaultNodeSelections(
  env: Env,
): Promise<{ node_key: string; position: number; name_override: null }[]> {
  const { results } = await env.DB.prepare(
    `SELECT node_key FROM nodes WHERE status = 'active' ORDER BY source_id ASC, name ASC, node_key ASC`,
  ).all<{ node_key: string }>()
  return (results ?? []).map((row, index) => ({ node_key: row.node_key, position: index, name_override: null }))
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
    template_mode: existing.template_mode as 'full' | 'nodes',
    default_target: existing.default_target,
    name_template: existing.name_template,
    encrypt_mode: existing.encrypt_mode,
    encrypt_only: existing.encrypt_only === 1,
    age_recipient: existing.age_recipient,
    userinfo_strategy: existing.userinfo_strategy,
  })
  await updateProfile(env, parseMasterKeys(env.MASTER_KEY), id, input)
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
  const token = await resetProfileToken(env, parseMasterKeys(env.MASTER_KEY), id)
  return json({ ok: true, token })
}

async function postShortLink(
  request: Request,
  env: Env,
  path: string,
  mode: 'ensure' | 'rotate',
): Promise<Response> {
  const profileId = Number(path.split('/')[3])
  if (!Number.isFinite(profileId)) throw new ApiError(400, 'BAD_REQUEST', '无效的订阅 ID')
  const profile = await getProfile(env, profileId)
  if (!profile) throw new ApiError(404, 'NOT_FOUND', '订阅不存在')
  const code = mode === 'rotate' ? await rotateShortCode(env, profileId) : await ensureShortCode(env, profileId)
  const origin = new URL(request.url).origin
  return json({ ok: true, code, short_link: `${origin}/s/${code}` })
}

async function delShortLink(env: Env, path: string): Promise<Response> {
  const profileId = Number(path.split('/')[3])
  if (!Number.isFinite(profileId)) throw new ApiError(400, 'BAD_REQUEST', '无效的订阅 ID')
  await revokeShortCode(env, profileId)
  return json({ ok: true })
}

async function getProfileNodes(env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  return json({ nodes: await listProfileNodes(env, id) })
}

async function putProfileNodes(request: Request, env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  if (!Number.isFinite(id)) throw new ApiError(400, 'BAD_REQUEST', '无效的订阅 ID')
  const body = await readJson<{
    selections?: { node_key: string; position: number; name_override?: string | null; enabled?: boolean }[]
  }>(request)
  await setProfileNodes(env, id, body.selections ?? [])
  await pregenerateProfiles(env, [id])
  return json({ ok: true })
}

async function getProfileGroups(env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  const groups = await listGroups(env, id)
  const detailed = []
  for (const g of groups) {
    detailed.push({ ...g, members: await listGroupMembers(env, g.id), refs: await listGroupRefs(env, g.id) })
  }
  return json({ groups: detailed })
}

function groupBody(body: Record<string, unknown>): GroupInput {
  return {
    name: String(body.name ?? '').trim(),
    type: String(body.type ?? 'select'),
    position: typeof body.position === 'number' ? body.position : 0,
    test_url: (body.test_url as string | null) ?? null,
    interval_seconds: typeof body.interval_seconds === 'number' ? body.interval_seconds : null,
    strategy: (body.strategy as string | null) ?? null,
    lazy: Boolean(body.lazy),
    filters: (body.filters as Record<string, unknown>) ?? {},
    members: (body.members as { node_key: string; position: number }[]) ?? [],
    refs: (body.refs as number[]) ?? [],
  }
}

async function postGroup(request: Request, env: Env, path: string): Promise<Response> {
  const profileId = Number(path.split('/')[3])
  const body = await readJson<Record<string, unknown>>(request)
  const input = groupBody(body)
  if (!input.name) throw new ApiError(400, 'BAD_REQUEST', '策略组名不能为空')
  const id = await createGroup(env, profileId, input)
  await pregenerateProfiles(env, [profileId])
  return json({ ok: true, id }, 201)
}

async function putGroup(request: Request, env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  const existing = await env.DB.prepare('SELECT profile_id FROM proxy_groups WHERE id = ?')
    .bind(id)
    .first<{ profile_id: number }>()
  if (!existing) throw new ApiError(404, 'NOT_FOUND', '策略组不存在')
  const body = await readJson<Record<string, unknown>>(request)
  await updateGroup(env, id, existing.profile_id, groupBody(body))
  await pregenerateProfiles(env, [existing.profile_id])
  return json({ ok: true })
}

async function delGroup(env: Env, path: string): Promise<Response> {
  const id = Number(path.split('/')[3])
  const existing = await env.DB.prepare('SELECT profile_id FROM proxy_groups WHERE id = ?')
    .bind(id)
    .first<{ profile_id: number }>()
  if (!existing) throw new ApiError(404, 'NOT_FOUND', '策略组不存在')
  await deleteGroup(env, id, existing.profile_id)
  await pregenerateProfiles(env, [existing.profile_id])
  return json({ ok: true })
}

async function postImpact(request: Request, env: Env, execute: boolean): Promise<Response> {
  const body = await readJson<CleanupRequest>(request)
  if (!body.action) throw new ApiError(400, 'BAD_REQUEST', '缺少 action')
  if (execute) {
    const result = await executeCleanup(env, body)
    await pregenerateProfiles(env, result.affected_profile_ids)
    return json({ ok: true, ...result })
  }
  return json({ ok: true, ...(await previewImpact(env, body)) })
}

async function previewProfile(request: Request, env: Env, path: string): Promise<Response> {
  const profileId = Number(path.split('/')[3])
  const body = await readJson<{ target?: string; mode?: string }>(request)
  const profile = await getProfile(env, profileId)
  if (!profile) throw new ApiError(404, 'NOT_FOUND', '订阅不存在')
  const ring = parseMasterKeys(env.MASTER_KEY)

  // 预览必须与 /sub 同源：同样跳过「按订阅停用」的绑定，否则预览会多出节点
  const profileNodes = (await listProfileNodes(env, profileId)).filter((p) => p.enabled !== 0)
  // 与 /sub 共用同一实现：display_name 覆盖、分块查询、并行解密都在 loadNodesByKeys 里
  const nodes = await loadNodesByKeys(env, ring, profileNodes.map((p) => p.node_key))
  const groups = await listGroups(env, profileId)
  const detailedGroups = []
  for (const g of groups) {
    detailedGroups.push({
      id: g.id,
      name: g.name,
      type: g.type,
      position: g.position,
      test_url: g.test_url,
      interval: g.interval_seconds,
      strategy: g.strategy,
      lazy: g.lazy === 1,
      filters: safeParseFilters(g.filter_json),
      members: (await listGroupMembers(env, g.id)).map((m) => m.node_key),
      refs: await listGroupRefs(env, g.id),
    })
  }

  const plan = {
    profile: {
      name: profile.name,
      mode: body.mode ?? profile.template_mode,
      target: body.target ?? profile.default_target,
      name_template: profile.name_template,
      userinfo_strategy: profile.userinfo_strategy,
    },
    nodes,
    selections: profileNodes.map((pn) => ({
      node_key: pn.node_key,
      position: pn.position,
      name_override: pn.name_override,
    })),
    groups: detailedGroups,
  }
  const rendered = wasmRenderProfile({ plan })
  const planned = wasmPlanProfile(plan)
  return json({
    ok: rendered.ok,
    content_type: rendered.content_type,
    content: rendered.content,
    stats: rendered.stats,
    filtered: rendered.filtered,
    warnings: rendered.warnings,
    plan: planned,
  })
}

function safeParseFilters(text: string | null | undefined): Record<string, unknown> {
  if (!text) return {}
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return {}
  }
}

