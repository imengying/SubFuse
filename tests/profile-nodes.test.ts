/**
 * 订阅管理与节点绑定集成测试：
 *   1. 新建订阅默认为空，直链返回 404；绑定节点后直链立刻可用并命中预生成产物
 *   2. 首次导入节点支持自定义手工源名称
 *   3. 节点改名 display_name 与订阅别名 name_override 优先级：name_override > display_name > 原名
 *   4. 订阅内节点排序、单独停用（enabled=false）与预览完全同源
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Miniflare } from 'miniflare'
import { createTestWorker, resetOutboundHandler } from './miniflare'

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
let db: Awaited<ReturnType<Miniflare['getD1Database']>>

async function workerFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await worker.fetch(`${BASE}${path}`, init as Parameters<typeof worker.fetch>[1])
  return res as unknown as Response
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

async function json<T = Record<string, any>>(response: Response): Promise<T> {
  return (await response.json()) as T
}

async function applyMigrations(): Promise<void> {
  const dir = resolve(import.meta.dirname, '../migrations')
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(resolve(dir, file), 'utf8')
    for (const statement of sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)) {
      await db.prepare(statement).run()
    }
  }
}

const SAMPLE_NODES = [
  'trojan://pw1@hk.example.com:443?security=tls#香港 01',
  'trojan://pw2@jp.example.com:443?security=tls#日本 02',
  'vless://11111111-1111-4111-8111-111111111111@sg.example.com:443?security=tls#新加坡 03',
].join('\n')

describe('订阅管理与节点绑定', () => {
  let sourceId = 0
  let profileId = 0
  let profileToken = ''
  let hkKey = ''
  let jpKey = ''
  let sgKey = ''

  beforeAll(async () => {
    resetOutboundHandler()
    mf = createTestWorker(CREDS)
    worker = await mf.getWorker()
    db = await mf.getD1Database('DB')
    await applyMigrations()

    const login = await workerFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: CREDS.ADMIN_USERNAME, password: CREDS.ADMIN_PASSWORD }),
    })
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    await login.arrayBuffer()

    const src = await call('/api/sources', { method: 'POST', body: JSON.stringify({ name: '源', kind: 'manual' }) })
    sourceId = (await json(src)).id
    expect(src.status).toBe(201)
    const imported = await call('/api/nodes/import', {
      method: 'POST',
      body: JSON.stringify({ source_id: sourceId, content: SAMPLE_NODES }),
    })
    expect(imported.status).toBe(200)
    const nodes = await json(await call(`/api/nodes?sourceId=${sourceId}`))
    const list = nodes.nodes as { node_key: string; name: string }[]
    expect(list.length).toBe(3)
    hkKey = list.find((n) => n.name === '香港 01')!.node_key
    jpKey = list.find((n) => n.name === '日本 02')!.node_key
    sgKey = list.find((n) => n.name === '新加坡 03')!.node_key
  }, 120_000)

  afterAll(async () => {
    await mf?.dispose()
  })

  test('新建订阅默认为空，绑定节点后 /<token> 立刻可用', async () => {
    const created = await call('/api/profiles', { method: 'POST', body: JSON.stringify({ name: '测试订阅' }) })
    expect(created.status).toBe(201)
    profileId = (await json(created)).id

    const list = await json(await call('/api/profiles'))
    const profile = (list.profiles as { id: number; token: string; node_count: number; nodes: unknown[] }[]).find(
      (p) => p.id === profileId,
    )!
    profileToken = profile.token
    expect(profile.node_count).toBe(0)
    expect(profile.nodes).toEqual([])

    const emptySub = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(emptySub.status).toBe(404)
    await emptySub.arrayBuffer()

    const bindRes = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: [
          { node_key: hkKey, position: 0 },
          { node_key: jpKey, position: 1 },
        ],
      }),
    })
    expect(bindRes.status).toBe(200)
    await bindRes.arrayBuffer()

    const sub = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(sub.status).toBe(200)
    expect(sub.headers.get('x-subfuse-artifact')).toBe('HIT')
    const yaml = await sub.text()
    expect(yaml).toContain('香港 01')
    expect(yaml).toContain('日本 02')
    expect(yaml).not.toContain('新加坡 03')
  })

  test('首次导入节点支持自定义手工源名称', async () => {
    const res = await call('/api/nodes/import', {
      method: 'POST',
      body: JSON.stringify({
        source_name: '自建专线',
        content: 'trojan://pw3@tw.example.com:443?security=tls#台湾 04',
      }),
    })
    expect(res.status).toBe(200)
    const body = await json(res)
    const sources = await json(await call('/api/sources'))
    const found = (sources.sources as { id: number; name: string }[]).find((s) => s.id === body.source_id)
    expect(found?.name).toBe('自建专线')
  })

  test('节点改名 display_name 立即进入输出（并推进 revision）', async () => {
    const before = await json(await call('/api/profiles'))
    const prevRev = (before.profiles as { id: number; revision: number }[]).find((p) => p.id === profileId)!.revision

    const res = await call('/api/nodes/edit', {
      method: 'POST',
      body: JSON.stringify({ node_key: hkKey, display_name: '🇭🇰 香港主力' }),
    })
    expect(res.status).toBe(200)
    await res.arrayBuffer()

    const after = await json(await call('/api/profiles'))
    const nextRev = (after.profiles as { id: number; revision: number }[]).find((p) => p.id === profileId)!.revision
    expect(nextRev).toBeGreaterThan(prevRev)

    const yaml = await (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })).text()
    expect(yaml).toContain('🇭🇰 香港主力')
  })

  test('命名优先级：name_override > display_name > 原名', async () => {
    await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: [
          { node_key: hkKey, position: 0, name_override: '订阅自定义名' },
          { node_key: jpKey, position: 1 },
        ],
      }),
    })
    const yaml = await (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })).text()
    expect(yaml).toContain('订阅自定义名')
    expect(yaml).not.toContain('🇭🇰 香港主力')

    await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: [
          { node_key: hkKey, position: 0, name_override: null },
          { node_key: jpKey, position: 1 },
        ],
      }),
    })
    const yaml2 = await (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })).text()
    expect(yaml2).toContain('🇭🇰 香港主力')
  })

  test('订阅内节点 enabled=false 不参与输出，排序与预览同源', async () => {
    const upd = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: [
          { node_key: sgKey, position: 0, enabled: true },
          { node_key: hkKey, position: 1, enabled: false },
          { node_key: jpKey, position: 2, enabled: true },
        ],
      }),
    })
    expect(upd.status).toBe(200)
    await upd.arrayBuffer()

    // 仅改名不传 selections 时保留原有绑定
    const rename = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({ name: '测试订阅改名', enabled: true }),
    })
    expect(rename.status).toBe(200)
    await rename.arrayBuffer()

    const yaml = await (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })).text()
    expect(yaml).not.toContain('🇭🇰 香港主力')
    expect(yaml.indexOf('新加坡 03')).toBeLessThan(yaml.indexOf('日本 02'))

    const preview = await json(
      await call(`/api/profiles/${profileId}/preview`, {
        method: 'POST',
        body: JSON.stringify({ target: 'mihomo' }),
      }),
    )
    expect(preview.content).toBe(yaml)

    const sb = await (await call(`/${profileToken}?target=singbox`)).text()
    const sbPreview = await json(
      await call(`/api/profiles/${profileId}/preview`, {
        method: 'POST',
        body: JSON.stringify({ target: 'singbox' }),
      }),
    )
    expect(sbPreview.content).toBe(sb)
    expect(sb.indexOf('新加坡 03')).toBeLessThan(sb.indexOf('日本 02'))
  })
})
