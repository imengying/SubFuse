/**
 * 阶段 5 集成测试：把「界面能建但用不了」的断链钉死。
 *
 * 覆盖：
 *   1. 新建订阅默认绑定节点池 → `/sub` 立刻可用（此前界面建完直接 404）
 *   2. `display_name` 改名进入输出（此前写了列但渲染从不读）
 *   3. 命名优先级：name_override > name_template > display_name > 原名
 *   4. `profile_nodes.enabled` 生效：停用的绑定不参与输出，预览与 `/sub` 一致
 *   5. 改名/停用都会推进 revision 并重建预生成产物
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

describe('订阅断链修复', () => {
  let sourceId = 0
  let profileId = 0
  let profileToken = ''
  let nodeKeys: string[] = []
  let hkKey = ''
  let jpKey = ''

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
    // /api/nodes 按名称排序，测试里按名字取 key，避免依赖排序
    nodeKeys = list.map((n) => n.node_key)
    hkKey = list.find((n) => n.name === '香港 01')!.node_key
    jpKey = list.find((n) => n.name === '日本 02')!.node_key
  }, 120_000)

  afterAll(async () => {
    await mf?.dispose()
  })

  test('新建订阅默认绑定全部可用节点，/sub 立刻可用', async () => {
    const created = await call('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: '新订阅', default_target: 'mihomo' }),
    })
    expect(created.status).toBe(201)
    const body = await json(created)
    profileId = body.id
    expect(body.node_count).toBe(3)

    const list = await json(await call('/api/profiles'))
    profileToken = String((list.profiles as { id: number; token: string }[]).find((p) => p.id === profileId)?.token ?? '')

    const sub = await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })
    expect(sub.status).toBe(200)
    const text = await sub.text()
    expect(text).toContain('香港 01')
    expect(text).toContain('新加坡 03')
    expect(sub.headers.get('x-subfuse-artifact')).toBe('HIT')
  }, 120_000)

  test('显式传空数组可以先不绑节点', async () => {
    const created = await call('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: '空订阅', default_target: 'mihomo', node_keys: [] }),
    })
    expect(created.status).toBe(201)
    const body = await json(created)
    expect(body.node_count).toBe(0)
    const list = await json(await call('/api/profiles'))
    const token = String((list.profiles as { id: number; token: string }[]).find((p) => p.id === body.id)?.token ?? '')
    const sub = await call(`/sub/${token}`, { headers: { 'user-agent': 'clash-verge/1.7' } })
    expect(sub.status).toBe(404)
    await sub.arrayBuffer()
  }, 120_000)

  test('节点改名 display_name 立即进入输出（并推进 revision）', async () => {
    const before = await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })
    const beforeText = await before.text()
    expect(beforeText).toContain('香港 01')

    const renamed = await call('/api/nodes/edit', {
      method: 'POST',
      body: JSON.stringify({ node_key: hkKey, display_name: '🇭🇰 香港改名' }),
    })
    expect(renamed.status).toBe(200)
    const renamedBody = await json(renamed)
    expect(renamedBody.affected_profile_ids).toContain(profileId)

    const after = await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })
    const afterText = await after.text()
    expect(after.headers.get('x-subfuse-artifact')).toBe('HIT')
    expect(afterText).toContain('🇭🇰 香港改名')
    expect(afterText).not.toContain('香港 01\n')

    // 预览与 /sub 必须同源（预览走的是另一条入口，最容易分叉）
    const preview = await call(`/api/profiles/${profileId}/preview`, {
      method: 'POST',
      body: JSON.stringify({ target: 'mihomo' }),
    })
    const previewBody = await json(preview)
    expect(String(previewBody.content)).toContain('🇭🇰 香港改名')

    // 清掉改名，后续断言用原始名
    const cleared = await call('/api/nodes/edit', {
      method: 'POST',
      body: JSON.stringify({ node_key: hkKey, display_name: null }),
    })
    expect(cleared.status).toBe(200)
    await cleared.arrayBuffer()
  }, 120_000)

  test('命名优先级：name_override > 模板 > display_name > 原名', async () => {
    // 1) display_name 生效（默认无模板无 override）
    await call('/api/nodes/edit', {
      method: 'POST',
      body: JSON.stringify({ node_key: hkKey, display_name: '改名层级' }),
    })
    let text = await (await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })).text()
    expect(text).toContain('改名层级')

    // 2) 模板压过 display_name
    await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({ name_template: '{name}#{index}' }),
    })
    text = await (await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })).text()
    // {name} 取自 ir.name（已被 display_name 覆盖），index 取决于节点池排序（按名字排第 3）
    expect(text).toMatch(/改名层级#\d+/)

    // 3) name_override 压过模板
    await call(`/api/profiles/${profileId}/nodes`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: nodeKeys.map((key) => ({
          node_key: key,
          position: 0,
          name_override: key === hkKey ? '强制覆盖' : null,
        })),
      }),
    })
    text = await (await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })).text()
    expect(text).toContain('强制覆盖')

    // 复原
    await call(`/api/profiles/${profileId}`, { method: 'PUT', body: JSON.stringify({ name_template: '' }) })
    await call(`/api/profiles/${profileId}/nodes`, {
      method: 'PUT',
      body: JSON.stringify({ selections: nodeKeys.map((key, index) => ({ node_key: key, position: index })) }),
    })
    await call('/api/nodes/edit', {
      method: 'POST',
      body: JSON.stringify({ node_key: hkKey, display_name: null }),
    })
  }, 120_000)

  test('profile_nodes.enabled=false 的绑定不参与输出，预览同源', async () => {
    const disabled = await call(`/api/profiles/${profileId}/nodes`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: nodeKeys.map((key, index) => ({ node_key: key, position: index, enabled: key !== jpKey })),
      }),
    })
    expect(disabled.status).toBe(200)
    await disabled.arrayBuffer()

    const sub = await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })
    const text = await sub.text()
    expect(sub.status).toBe(200)
    expect(text).toContain('香港 01')
    expect(text).not.toContain('日本 02')
    expect(text).toContain('新加坡 03')

    const preview = await json(
      await call(`/api/profiles/${profileId}/preview`, {
        method: 'POST',
        body: JSON.stringify({ target: 'mihomo' }),
      }),
    )
    expect(preview.stats.nodes).toBe(2)
    expect(String(preview.content)).not.toContain('日本 02')

    // 恢复全部启用
    await call(`/api/profiles/${profileId}/nodes`, {
      method: 'PUT',
      body: JSON.stringify({ selections: nodeKeys.map((key, index) => ({ node_key: key, position: index })) }),
    })
    const restored = await (await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })).text()
    expect(restored).toContain('日本 02')
  }, 120_000)

  test('读回的绑定里 enabled 字段与写入一致', async () => {
    await call(`/api/profiles/${profileId}/nodes`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: nodeKeys.map((key, index) => ({ node_key: key, position: index, enabled: key === jpKey })),
      }),
    })
    const list = await json(await call(`/api/profiles/${profileId}/nodes`))
    const rows = list.nodes as { node_key: string; enabled: number }[]
    expect(rows.length).toBe(3)
    expect(rows.filter((r) => r.enabled === 1).length).toBe(1)
    expect(rows.find((r) => r.node_key === jpKey)?.enabled).toBe(1)
    // 复原
    await call(`/api/profiles/${profileId}/nodes`, {
      method: 'PUT',
      body: JSON.stringify({ selections: nodeKeys.map((key, index) => ({ node_key: key, position: index })) }),
    })
  }, 120_000)
})
