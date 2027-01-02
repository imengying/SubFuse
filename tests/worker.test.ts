/**
 * Worker 集成测试：真实 D1 + 真实打包产物（含 WASM）+ 拦截出站。
 * 使用 `bun run test:worker` 重建并运行。
 *
 * 覆盖：
 *   1. 登录 / 会话 / 越权拦截
 *   2. 源 + 节点导入 + Profile + 绑定
 *   3. /:token：UA 识别、target/format 覆盖、响应头、ETag/304、缓存命中
 *   4. 未知 token 404、停用 403
 *   5. /import/:token 浏览器落地页与深链 302
 *   6. 级联清理预览 / 执行（空组兜底 + 修订号递增）
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Miniflare } from 'miniflare'
import { createTestWorker, resetOutboundHandler, setOutboundHandler } from './miniflare'

type WorkerFetcher = Awaited<ReturnType<Miniflare['getWorker']>>

const CREDS = {
  MASTER_KEY: 'ab'.repeat(32),
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD: 'test-password-only',
}
const BASE = 'https://subfuse.test'

let mf: Miniflare
let worker: WorkerFetcher
let cookie = ''

/**
 * Bun 的 fetch 不支持 Miniflare 的 undici dispatcher，因此直接调 worker.fetch。
 * 返回的是 undici Response，类型上按 unknown 转换，测试里只用到 status/headers/text/json。
 */
async function workerFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await worker.fetch(`${BASE}${path}`, init as Parameters<typeof worker.fetch>[1])
  return res as unknown as Response
}

interface Json {
  [key: string]: any
}

async function applyMigrations(): Promise<void> {
  const db = await mf.getD1Database('DB')
  // 按文件名顺序应用 migrations/ 下所有 .sql，与 wrangler d1 migrations apply 一致
  const dir = resolve(import.meta.dirname, '../migrations')
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
  for (const file of files) {
    const sql = readFileSync(resolve(dir, file), 'utf8')
    const statements = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    for (const statement of statements) {
      await db.prepare(statement).run()
    }
  }
}

async function login(): Promise<void> {
  const response = await workerFetch('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: CREDS.ADMIN_USERNAME, password: CREDS.ADMIN_PASSWORD }),
  })
  expect(response.status).toBe(200)
  const setCookie = response.headers.get('set-cookie')
  expect(setCookie).toBeTruthy()
  cookie = (setCookie ?? '').split(';')[0] ?? ''
  await response.arrayBuffer()
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return workerFetch(path, {
    ...init,
    headers: {
      cookie,
      'content-type': 'application/json',
      ...((init.headers as Record<string, string> | undefined) ?? {}),
    },
  })
}

async function json<T = Json>(response: Response): Promise<T> {
  return (await response.json()) as T
}

const SAMPLE_URI_SUB = [
  'vless://11111111-1111-4111-8111-111111111111@hk.example.com:443?security=tls&type=ws&path=%2Fws#HK%20Node',
  'trojan://pw@jp.example.com:443?security=tls#JP%20Node',
  'ss://YWVzLTI1Ni1nY206cGFzcw@us.example.com:8388#US%20Node',
].join('\n')

let sourceId = 0
let profileId = 0
let profileToken = ''
let nodeKeys: string[] = []

describe('SubFuse Worker 集成链路', () => {
  beforeAll(async () => {
    resetOutboundHandler()
    mf = createTestWorker(CREDS)
    worker = await mf.getWorker()
    await applyMigrations()
  }, 60_000)

  afterAll(async () => {
    await mf?.dispose()
  })

  test('未登录访问管理 API 返回 401', async () => {
    const res = await workerFetch('/api/sources')
    expect(res.status).toBe(401)
    await res.arrayBuffer()
  })

  test('错误密码登录返回 401', async () => {
    const res = await workerFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: CREDS.ADMIN_USERNAME, password: 'wrong' }),
    })
    expect(res.status).toBe(401)
    await res.arrayBuffer()
  })

  test('登录成功并可通过会话访问 /api/auth/session', async () => {
    await login()
    const res = await workerFetch('/api/auth/session', { headers: { cookie } })
    const body = await json(res)
    expect(body.authenticated).toBe(true)
  })

  test('创建手工源并导入节点', async () => {
    const create = await call('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ name: '手工源', kind: 'manual' }),
    })
    expect(create.status).toBe(201)
    sourceId = (await json(create)).id

    const imported = await call('/api/nodes/import', {
      method: 'POST',
      body: JSON.stringify({ source_id: sourceId, content: SAMPLE_URI_SUB }),
    })
    expect(imported.status).toBe(200)
    const payload = await json(imported)
    expect(payload.stats.added).toBe(3)
    expect(payload.warnings.length).toBe(0)

    // 再次增量导入 1 条节点：不能把原有的 3 条节点标为 stale
    const extra = await call('/api/nodes/import', {
      method: 'POST',
      body: JSON.stringify({
        source_id: sourceId,
        content: 'trojan://extra-pw@sg.example.com:443?security=tls#SG%20Extra',
      }),
    })
    expect(extra.status).toBe(200)
    const extraBody = await json(extra)
    expect(extraBody.stats.added).toBe(1)
    expect(extraBody.stats.staled).toBe(0)

    const nodes = await call(`/api/nodes?sourceId=${sourceId}`)
    const nodePayload = await json(nodes)
    expect(nodePayload.nodes.length).toBe(4)
    expect(nodePayload.nodes.every((n: Json) => n.status === 'active')).toBe(true)
    // 删掉临时节点，保持后续断言的 3 节点基线
    const extraNode = (nodePayload.nodes as Json[]).find((n) => n.name === 'SG Extra')
    expect(extraNode).toBeTruthy()
    const cleanExtra = await call('/api/cleanup', {
      method: 'POST',
      body: JSON.stringify({ action: 'delete', node_keys: [extraNode!.node_key] }),
    })
    expect(cleanExtra.status).toBe(200)
    await cleanExtra.arrayBuffer()

    const after = await json(await call(`/api/nodes?sourceId=${sourceId}`))
    expect(after.nodes.length).toBe(3)
    nodeKeys = after.nodes.map((n: Json) => n.node_key)
    expect(nodeKeys.every((k: string) => k.length > 0)).toBe(true)
  })

  test('远端源拒绝私网 URL', async () => {
    const res = await call('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ name: '坏源', kind: 'remote', url: 'http://127.0.0.1/sub' }),
    })
    expect(res.status).toBe(400)
    await res.arrayBuffer()
  })

  test('创建空 Profile 并直接绑定节点', async () => {
    const res = await call('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: '我的订阅' }),
    })
    expect(res.status).toBe(201)
    const created = await json(res)
    profileId = created.id

    const list = await json(await call('/api/profiles'))
    const found = (list.profiles as Json[]).find((p) => p.id === profileId)
    expect(found).toBeTruthy()
    expect(found?.node_count).toBe(0)
    expect(found?.nodes).toEqual([])
    profileToken = String(found?.token ?? '')

    const bindRes = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: nodeKeys.map((key, index) => ({ node_key: key, position: index })),
      }),
    })
    expect(bindRes.status).toBe(200)
    await bindRes.arrayBuffer()
  })

  test('/<token> 默认输出 mihomo YAML 与全套响应头', async () => {
    const res = await call(`/${profileToken}`, {
      headers: { 'user-agent': 'clash-verge/1.7.0' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('yaml')
    expect(res.headers.get('profile-update-interval')).toBeTruthy()
    expect(res.headers.get('content-disposition')).toContain('filename*=UTF-8')
    expect(res.headers.get('x-robots-tag')).toBe('noindex')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('etag')).toStartWith('W/"')
    const etag = res.headers.get('etag')!
    const body = await res.text()
    expect(body).toContain('proxies:')
    expect(body).toContain('  - name: HK Node\n    type: vless\n')
    expect(body).toContain('\n\n  - name: JP Node\n    type: trojan\n')
    expect(body).toContain('proxy-groups:')
    expect(body).toContain('name: 选择')

    // 304：相同 ETag
    const again = await call(`/${profileToken}`, {
      headers: { 'user-agent': 'clash-verge/1.7.0', 'if-none-match': etag },
    })
    expect(again.status).toBe(304)
    await again.arrayBuffer()
  })

  test('?target=singbox 输出 sing-box 1.14+ 合法结构', async () => {
    const res = await call(`/${profileToken}?target=singbox`, {
      headers: { 'user-agent': 'clash-verge/1.7.0' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('json')
    const cfg = (await res.json()) as Record<string, any>
    expect(Array.isArray(cfg.outbounds)).toBe(true)
    expect(cfg.dns?.servers?.[0]?.type).toBe('local')
    expect(cfg.dns?.servers?.[1]?.type).toBe('udp')
    expect(cfg.route?.default_domain_resolver).toBe('dns_local')
  })

  test('UA 自动识别 Surge、Loon、Shadowrocket / v2rayN 与 Quantumult X', async () => {
    const surge = await call(`/${profileToken}`, { headers: { 'user-agent': 'Surge iOS/3200' } })
    expect(surge.status).toBe(200)
    const surgeBody = await surge.text()
    expect(surgeBody).toContain('[Proxy]')
    expect(surgeBody).toContain('= vless,')
    expect(surgeBody).toContain('ws=true, ws-path=/ws, tls=true')

    const loon = await call(`/${profileToken}`, { headers: { 'user-agent': 'Loon/3.0' } })
    expect(loon.status).toBe(200)
    expect(await loon.text()).toContain('[Proxy]')

    const sr = await call(`/${profileToken}`, { headers: { 'user-agent': 'Shadowrocket/2265' } })
    expect(sr.status).toBe(200)
    const srDecoded = Buffer.from(await sr.text(), 'base64').toString('utf8')
    expect(srDecoded).toContain('vless://')
    expect(srDecoded).toContain('trojan://')

    const v2n = await call(`/${profileToken}`, { headers: { 'user-agent': 'v2rayN/7.14.0' } })
    expect(v2n.status).toBe(200)
    expect(Buffer.from(await v2n.text(), 'base64').toString('utf8')).toBe(srDecoded)

    const qx = await call(`/${profileToken}`, { headers: { 'user-agent': 'Quantumult%20X/1.5.5' } })
    expect(qx.status).toBe(200)
    const qxBody = await qx.text()
    expect(qxBody).toContain('vless=')
    expect(qxBody).toContain('obfs=wss')
    expect(qxBody).toContain('trojan=')
  })

  test('未知 token 返回 404', async () => {
    const res = await call('/this-token-does-not-exist')
    expect(res.status).toBe(404)
    await res.arrayBuffer()
  })

  test('缓存命中标记（新缓存 key 需要 revision 推进）', async () => {
    const first = await call(`/${profileToken}?target=mihomo`, {
      headers: { 'user-agent': 'clash-verge/1.7.0' },
    })
    expect(first.status).toBe(200)
    await first.arrayBuffer()
    const second = await call(`/${profileToken}?target=mihomo`, {
      headers: { 'user-agent': 'clash-verge/1.7.0' },
    })
    expect(second.status).toBe(200)
    expect(second.headers.get('x-subfuse-cache')).toBe('HIT')
    await second.arrayBuffer()
  })

  test('根路径 / 与 /favicon.svg 仍走静态资源，不误判为订阅', async () => {
    const home = await workerFetch('/')
    expect(home.status).toBe(200)
    expect(home.headers.get('content-type')).toContain('text/html')
    await home.arrayBuffer()

    const fav = await workerFetch('/favicon.svg')
    expect(fav.status).toBe(200)
    expect(fav.headers.get('content-type')).toContain('image/svg+xml')
    await fav.arrayBuffer()
  })

  test('重置密钥后旧链接 404，新链接 200', async () => {
    const oldToken = profileToken
    const res = await call(`/api/profiles/${profileId}/reset-token`, { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(typeof body.token).toBe('string')
    expect(body.token).not.toBe(oldToken)
    profileToken = body.token

    const oldRes = await call(`/${oldToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(oldRes.status).toBe(404)
    await oldRes.arrayBuffer()

    const newRes = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(newRes.status).toBe(200)
    await newRes.arrayBuffer()
  })

  test('/import/:token 浏览器落地页与深链 302（指向根路径 /<token>）', async () => {
    const browser = await call(
      `/import/${profileToken}?target=mihomo`,
      { headers: { 'user-agent': 'Mozilla/5.0 (iPhone) Safari/604.1' } },
    )
    expect(browser.status).toBe(200)
    expect(browser.headers.get('content-type')).toContain('text/html')
    const html = await browser.text()
    expect(html).toContain('mihomo://install-config?url=')
    expect(html).toContain(`/${profileToken}`)
    expect(html).not.toContain(`/sub/${profileToken}`)
    expect(html).toContain('noindex')

    const app = await call(`/import/${profileToken}?target=clash`, {
      headers: { 'user-agent': 'clash-verge/1.7.0' },
      redirect: 'manual',
    })
    expect(app.status).toBe(302)
    expect(app.headers.get('location')).toStartWith('clash://install-config?url=')
    await app.arrayBuffer()

    const missing = await call(`/import/${profileToken}`, { headers: { 'user-agent': 'Mozilla/5.0' } })
    expect(missing.status).toBe(400)
    await missing.arrayBuffer()
  })

  test('停用订阅返回 403', async () => {
    const upd = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({ name: '我的订阅', enabled: false }),
    })
    expect(upd.status).toBe(200)
    await upd.arrayBuffer()
    const res = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(res.status).toBe(403)
    await res.arrayBuffer()

    const back = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({ name: '我的订阅', enabled: true }),
    })
    expect(back.status).toBe(200)
    await back.arrayBuffer()
  })

  test('预览渲染返回 plan 与正文', async () => {
    const res = await call(`/api/profiles/${profileId}/preview`, {
      method: 'POST',
      body: JSON.stringify({ target: 'mihomo' }),
    })
    expect(res.status).toBe(200)
    const payload = await json(res)
    expect(payload.ok).toBe(true)
    expect(payload.content).toContain('proxies:')
  })

  test('级联清理：预览 → 执行 → 空组兜底且修订号递增', async () => {
    const preview = await call('/api/impact', {
      method: 'POST',
      body: JSON.stringify({ action: 'delete', node_keys: [nodeKeys[0]] }),
    })
    expect(preview.status).toBe(200)
    const previewBody = await json(preview)
    expect(previewBody.will_delete_nodes).toBe(1)
    expect(previewBody.profiles.length).toBe(1)
    expect(previewBody.profiles[0].removed_nodes).toBe(1)
    expect(previewBody.profiles[0].remaining_nodes).toBe(2)

    const before = (await json(await call(`/api/profiles`))).profiles.find((p: Json) => p.id === profileId)
    const cleanup = await call('/api/cleanup', {
      method: 'POST',
      body: JSON.stringify({ action: 'delete', node_keys: [nodeKeys[0]] }),
    })
    expect(cleanup.status).toBe(200)
    const cleanupBody = await json(cleanup)
    expect(cleanupBody.affected_profile_ids).toContain(profileId)

    const after = (await json(await call(`/api/profiles`))).profiles.find((p: Json) => p.id === profileId)
    expect(after.revision).toBeGreaterThan(before.revision)

    const nodes = await json(await call(`/api/nodes?sourceId=${sourceId}`))
    expect(nodes.nodes.length).toBe(2)
  })

  test('删除源后节点与绑定全部清空，订阅输出 404', async () => {
    const del = await call(`/api/sources/${sourceId}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    await del.arrayBuffer()

    const nodes = await json(await call(`/api/nodes?sourceId=${sourceId}`))
    expect(nodes.nodes.length).toBe(0)

    const sub = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(sub.status).toBe(404)
    await sub.arrayBuffer()
  })

  test('远端源刷新：抓取 → 解析 → 节点入池 → 到期判断', async () => {
    const remoteUrl = 'https://upstream.example.com/sub?token=abc'
    let hits = 0
    let lastUa = ''
    let lastAccept = ''
    setOutboundHandler((request) => {
      if (request.url.startsWith('https://upstream.example.com/')) {
        hits += 1
        lastUa = request.headers.get('user-agent') ?? ''
        lastAccept = request.headers.get('accept') ?? ''
        return new Response(SAMPLE_URI_SUB, {
          status: 200,
          headers: {
            'content-type': 'text/plain',
            'subscription-userinfo': 'upload=10; download=20; total=1000; expire=1893456000',
          },
        })
      }
      return new Response('unexpected', { status: 500 })
    })

    const created = await call('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ name: '远端源', kind: 'remote', url: remoteUrl }),
    })
    expect(created.status).toBe(201)
    const createdBody = await json(created)
    const remoteId = createdBody.id
    expect(createdBody.refresh?.ok).toBe(true)
    expect(createdBody.refresh?.stats?.added).toBe(3)
    expect(createdBody.refresh?.format).toBe('uri')
    expect(hits).toBe(1)
    expect(lastUa).toBe('FlClash/v0.9.7')
    expect(lastAccept).toBe('*/*')

    const refreshed = await call(`/api/sources/${remoteId}/refresh`, { method: 'POST' })
    expect(refreshed.status).toBe(200)
    const payload = await json(refreshed)
    expect(payload.stats.added).toBe(0)
    expect(payload.format).toBe('uri')
    expect(hits).toBe(2)

    const nodes = await json(await call(`/api/nodes?sourceId=${remoteId}`))
    expect(nodes.nodes.length).toBe(3)

    // 源记录写入 userinfo 与成功时间
    const sources = await json(await call('/api/sources'))
    const row = (sources.sources as Json[]).find((s) => s.id === remoteId)
    expect(row?.userinfo_total).toBe(1000)
    expect(row?.userinfo_expire).toBe(1893456000)
    expect(row?.last_success_at).toBeGreaterThan(0)
    expect(row?.url_enc).toBeUndefined()
    expect(row?.url).toBe(remoteUrl)
    expect(row?.has_url).toBe(true)
    const stateRes = await json(await call('/api/state'))
    const stateRow = (stateRes.sources as Json[]).find((s) => s.id === remoteId)
    expect(stateRow?.url).toBe(remoteUrl)
    expect(stateRow?.url_enc).toBeUndefined()

    // 审计表落成功记录（首次拉取新增 3 个节点）
    const db = await mf.getD1Database('DB')
    const run = await db
      .prepare('SELECT ok, added FROM refresh_runs WHERE source_id = ? ORDER BY id ASC LIMIT 1')
      .bind(remoteId)
      .first<{ ok: number; added: number }>()
    expect(run?.ok).toBe(1)
    expect(run?.added).toBe(3)

    // 编辑已有远端源且不重传 url：保留原加密地址，正常更新名称
    const editSrc = await call(`/api/sources/${remoteId}`, {
      method: 'PUT',
      body: JSON.stringify({ name: '远端源改名', enabled: true, fetch_interval_minutes: 360 }),
    })
    expect(editSrc.status).toBe(200)
    await editSrc.arrayBuffer()

    // 把远端源节点绑定到订阅，再模拟上游端口变化触发「别名继承」（验证外键顺序与绑定迁移）
    const remoteNodes = (await json(await call(`/api/nodes?sourceId=${remoteId}`))).nodes as Json[]
    const bindRes = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: remoteNodes.map((n, index) => ({ node_key: n.node_key, position: index })),
      }),
    })
    expect(bindRes.status).toBe(200)
    await bindRes.arrayBuffer()

    setOutboundHandler((request) => {
      if (request.url.startsWith('https://upstream.example.com/')) {
        return new Response(
          [
            'vless://11111111-1111-4111-8111-111111111111@hk.example.com:8443?security=tls&type=ws&path=%2Fws#HK%20Node',
            'trojan://pw@jp.example.com:443?security=tls#JP%20Node',
            'ss://YWVzLTI1Ni1nY206cGFzcw@us.example.com:8388#US%20Node',
          ].join('\n'),
          { status: 200 },
        )
      }
      return new Response('unexpected', { status: 500 })
    })
    const inheritedRefresh = await call(`/api/sources/${remoteId}/refresh`, { method: 'POST' })
    expect(inheritedRefresh.status).toBe(200)
    const inhBody = await json(inheritedRefresh)
    expect(inhBody.stats.updated).toBe(1)
    expect(inhBody.stats.staled).toBe(0)
    const subAfterInherit = await (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })).text()
    expect(subAfterInherit).toContain('port: 8443')

    // 清理：删除远端源
    const del = await call(`/api/sources/${remoteId}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    await del.arrayBuffer()
    resetOutboundHandler()
  })

  test('远端源重定向保留流量头、兼容 X-Subscription-Userinfo 并区分 403 提示', async () => {
    setOutboundHandler((request) => {
      if (request.url === 'https://redirect.example.com/sub') {
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://cdn.example.com/final.txt',
            'x-subscription-userinfo': 'Upload=100; Download=200; Total=1000; Expire=2027-01-27',
          },
        })
      }
      if (request.url === 'https://cdn.example.com/final.txt') {
        const withInfoNodes = [
          'trojan://dummy@127.0.0.1:443#剩余流量：218.52 GB',
          'trojan://dummy@127.0.0.1:443#套餐到期：2027-01-27',
          SAMPLE_URI_SUB,
        ].join('\n')
        return new Response(withInfoNodes, { status: 200, headers: { 'content-type': 'text/plain' } })
      }
      if (request.url === 'https://waf.example.com/sub') {
        return new Response('<html><title>Just a moment...</title></html>', {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' },
        })
      }
      if (request.url === 'https://ua-gate.example.com/sub') {
        return new Response('Forbidden', { status: 403 })
      }
      return new Response('unexpected', { status: 500 })
    })

    const redirRes = await call('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ name: '重定向源', kind: 'remote', url: 'https://redirect.example.com/sub' }),
    })
    expect(redirRes.status).toBe(201)
    const redir = await json(redirRes)
    expect(redir.refresh?.ok).toBe(true)
    expect(redir.refresh?.stats?.added).toBe(3)
    expect(redir.refresh?.stats?.warnings).toBe(0)

    const sources = await json(await call('/api/sources'))
    const redirRow = (sources.sources as Json[]).find((s) => s.id === redir.id)
    expect(redirRow?.userinfo_upload).toBe(100)
    expect(redirRow?.userinfo_download).toBe(200)
    expect(redirRow?.userinfo_total).toBe(1000)
    expect(redirRow?.userinfo_expire).toBe(Math.floor(Date.parse('2027-01-27T00:00:00Z') / 1000))

    const wafRes = await call('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ name: 'WAF 源', kind: 'remote', url: 'https://waf.example.com/sub' }),
    })
    expect(wafRes.status).toBe(201)
    const waf = await json(wafRes)
    expect(waf.refresh?.ok).toBe(false)
    expect(waf.refresh?.error).toContain('Cloudflare / WAF')

    const gateRes = await call('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ name: 'UA 限制源', kind: 'remote', url: 'https://ua-gate.example.com/sub' }),
    })
    expect(gateRes.status).toBe(201)
    const gate = await json(gateRes)
    expect(gate.refresh?.ok).toBe(false)
    expect(gate.refresh?.error).toContain('User-Agent')
  })

  test('远端源抓取失败：记录 last_error 且不产生节点', async () => {
    setOutboundHandler(() => new Response('boom', { status: 500 }))
    const created = await call('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ name: '坏上游', kind: 'remote', url: 'https://broken.example.com/sub' }),
    })
    const badId = (await json(created)).id
    // 重试 2 次仍 500 → 502
    const res = await call(`/api/sources/${badId}/refresh`, { method: 'POST' })
    expect(res.status).toBe(502)
    await res.arrayBuffer()

    const sources = await json(await call('/api/sources'))
    const row = (sources.sources as Json[]).find((s) => s.id === badId)
    expect(row?.last_error).toBeTruthy()
    const nodes = await json(await call(`/api/nodes?sourceId=${badId}`))
    expect(nodes.nodes.length).toBe(0)
    resetOutboundHandler()

    // 0 节点的源删除时也必须真正从 sources 表移除
    const del = await call(`/api/sources/${badId}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    await del.arrayBuffer()
    const afterDel = (await json(await call('/api/sources'))).sources as Json[]
    expect(afterDel.some((s) => s.id === badId)).toBe(false)
  })

  test('未知 token 的 404 会进入负缓存（第二次仍 404）', async () => {
    const first = await call('/negative-cache-probe-token')
    expect(first.status).toBe(404)
    await first.arrayBuffer()
    const second = await call('/negative-cache-probe-token')
    expect(second.status).toBe(404)
    await second.arrayBuffer()
  })

  test('静态资源：根路径返回前端 HTML，未知路径按 SPA 回退', async () => {
    const home = await workerFetch('/')
    expect(home.status).toBe(200)
    expect(home.headers.get('content-type')).toContain('text/html')
    const html = await home.text()
    expect(html).toContain('subfuse-theme')
    expect(html).toContain('data-theme')

    // 前端构建产物里的 JS/CSS 可访问
    const assetMatch = html.match(/src="(\/assets\/[^"]+\.js)"/)
    expect(assetMatch).not.toBeNull()
    if (assetMatch?.[1]) {
      const js = await workerFetch(assetMatch[1])
      expect(js.status).toBe(200)
      expect(js.headers.get('content-type')).toContain('javascript')
      await js.arrayBuffer()
    }

    // 未知路径回退到 SPA 入口（不能 404，否则刷新 #/nodes 之类会白屏）
    const spa = await workerFetch('/some/unknown/path')
    expect(spa.status).toBe(200)
    expect(await spa.text()).toContain('subfuse-theme')
  })

  test('静态资源不抢占 Worker 路由（/api 优先于 SPA 回退）', async () => {
    // 未登录访问 /api/auth/session 必须拿到 API 的 JSON，而不是被 SPA 的 index.html 抢走
    const res = await workerFetch('/api/auth/session')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type') ?? '').toContain('application/json')
    const body = await json(res)
    expect(body.authenticated).toBe(false)
  })

  test('登出后会话失效', async () => {
    const out = await call('/api/auth/logout', { method: 'POST' })
    expect(out.status).toBe(200)
    await out.arrayBuffer()
    const res = await workerFetch('/api/sources', { headers: { cookie } })
    expect(res.status).toBe(401)
    await res.arrayBuffer()
  })
})
