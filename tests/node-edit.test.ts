/**
 * 节点编辑集成测试。
 *
 * 覆盖：
 *   1. 改显示名：key 不变，输出立刻更新（revision 递增、预生成产物重建）
 *   2. 改地址/端口/凭据 → node_key 变化：订阅绑定自动迁移到新 key
 *   3. 改 TLS/传输字段同样触发重算（key 变化）
 *   4. 编辑后节点被标为 edited，源刷新不会把改动覆盖掉
 *   5. 只改显示名不置 edited（源刷新照旧能更新该节点）
 *   6. 参数校验：非法端口 / 空地址 / 未知协议 → 400
 *   7. 冲突：改到与同源已有节点完全相同时 409，且不改动原节点
 *   8. 未知 node_key → 404；未登录 → 401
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
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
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

describe('节点编辑', () => {
  let sourceId = 0
  let profileId = 0
  let profileToken = ''
  let hkKey = ''
  let jpKey = ''
  let sgKey = ''

  const refresh = async (): Promise<void> => {
    const res = await call(`/api/sources/${sourceId}/refresh`, { method: 'POST' })
    expect(res.status).toBe(200)
    await res.arrayBuffer()
  }

  const edit = async (body: Record<string, unknown>): Promise<Response> =>
    call('/api/nodes/edit', { method: 'POST', body: JSON.stringify(body) })

  const subText = async (): Promise<string> =>
    (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })).text()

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
    expect(src.status).toBe(201)
    sourceId = (await json(src)).id

    const imported = await call('/api/nodes/import', {
      method: 'POST',
      body: JSON.stringify({ source_id: sourceId, content: SAMPLE_NODES }),
    })
    expect(imported.status).toBe(200)

    const list = (await json(await call(`/api/nodes?sourceId=${sourceId}`))).nodes as {
      node_key: string
      name: string
    }[]
    hkKey = list.find((n) => n.name === '香港 01')!.node_key
    jpKey = list.find((n) => n.name === '日本 02')!.node_key
    sgKey = list.find((n) => n.name === '新加坡 03')!.node_key

    const created = await call('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: '订阅' }),
    })
    expect(created.status).toBe(201)
    profileId = (await json(created)).id
    const groupRes = await call('/api/node-groups', {
      method: 'POST',
      body: JSON.stringify({
        profile_id: profileId,
        name: '测试分组',
        selections: [hkKey, jpKey, sgKey].map((key, index) => ({ node_key: key, position: index })),
      }),
    })
    expect(groupRes.status).toBe(201)
    await groupRes.arrayBuffer()
    const profiles = (await json(await call('/api/profiles'))).profiles as { id: number; token: string }[]
    profileToken = profiles.find((p) => p.id === profileId)!.token
  }, 120_000)

  afterAll(async () => {
    await mf?.dispose()
  })

  test('改显示名：key 不变、输出更新、不置 edited', async () => {
    const before = await subText()
    expect(before).toContain('香港 01')

    const res = await edit({ node_key: hkKey, display_name: '🇭🇰 重命名' })
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.rekeyed).toBe(false)
    expect(body.node_key).toBe(hkKey)
    expect(body.affected_profile_ids).toContain(profileId)

    expect(await subText()).toContain('🇭🇰 重命名')

    const row = await db
      .prepare('SELECT edited, display_name FROM nodes WHERE node_key = ?')
      .bind(hkKey)
      .first<{ edited: number; display_name: string }>()
    expect(row?.display_name).toBe('🇭🇰 重命名')
    // 只改名字不该挡住后续源刷新
    expect(row?.edited).toBe(0)
  }, 120_000)

  test('改端口 → node_key 变化，订阅绑定自动迁移到新身份', async () => {
    const res = await edit({ node_key: hkKey, port: 8443 })
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.rekeyed).toBe(true)
    expect(body.node_key).not.toBe(hkKey)
    const newKey = String(body.node_key)

    // 旧 key 已从节点池消失，新 key 在
    const keys = ((await json(await call(`/api/nodes?sourceId=${sourceId}`))).nodes as { node_key: string }[]).map(
      (n) => n.node_key,
    )
    expect(keys).toContain(newKey)
    expect(keys).not.toContain(hkKey)

    // 绑定跟着搬走了：节点分组里的绑定已迁到新 key，订阅输出端口已更新
    const binding = await db
      .prepare(
        `SELECT ngn.node_key
           FROM node_group_nodes ngn
           JOIN node_groups g ON g.id = ngn.group_id
          WHERE g.profile_id = ? AND ngn.node_key = ?`,
      )
      .bind(profileId, newKey)
      .first<{ node_key: string }>()
    expect(binding?.node_key).toBe(newKey)
    const stale = await db
      .prepare(
        `SELECT ngn.node_key
           FROM node_group_nodes ngn
           JOIN node_groups g ON g.id = ngn.group_id
          WHERE g.profile_id = ? AND ngn.node_key = ?`,
      )
      .bind(profileId, hkKey)
      .first<{ node_key: string }>()
    expect(stale).toBeNull()

    const text = await subText()
    expect(text).toContain('8443')
    expect(text).toContain('🇭🇰 重命名')

    // edited 已置位（上游内容与本地不一致了）
    const row = await db.prepare('SELECT edited, port FROM nodes WHERE node_key = ?').bind(newKey).first<{
      edited: number
      port: number
    }>()
    expect(row?.edited).toBe(1)
    expect(row?.port).toBe(8443)

    hkKey = newKey
  }, 120_000)

  test('源刷新不会覆盖人工编辑过的节点', async () => {
    // 上游内容仍是 hk.example.com:443，本地被改成了 8443
    await refresh()
    const row = await db.prepare('SELECT port, edited FROM nodes WHERE node_key = ?').bind(hkKey).first<{
      port: number
      edited: number
    }>()
    expect(row?.port).toBe(8443)
    expect(row?.edited).toBe(1)
    expect(await subText()).toContain('8443')
  }, 120_000)

  test('改传输层与 ALPN（数组）正常工作并重算身份', async () => {
    const res = await edit({ node_key: hkKey, network: 'ws', ws_path: '/ws', alpn: ['h2', 'http/1.1'] })
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.rekeyed).toBe(true)
    const text = await subText()
    expect(text).toContain('/ws')
    expect(text).toContain('h2')
    hkKey = String(body.node_key)
  }, 120_000)

  test('参数校验：非法端口 / 空地址 / 未知协议 / 未知节点 都拒绝', async () => {
    for (const body of [
      { node_key: hkKey, port: 0 },
      { node_key: hkKey, port: 70000 },
      { node_key: hkKey, port: 'abc' },
      { node_key: hkKey, server: '' },
      { node_key: hkKey, protocol: 'not-a-protocol' },
      { node_key: hkKey, status: 'weird' },
    ]) {
      const res = await edit(body)
      expect(res.status).toBe(400)
      await res.arrayBuffer()
    }

    const missing = await edit({ node_key: 'n_does_not_exist' })
    expect(missing.status).toBe(404)
    await missing.arrayBuffer()

    const unauth = await workerFetch('/api/nodes/edit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ node_key: hkKey }),
    })
    expect(unauth.status).toBe(401)
    await unauth.arrayBuffer()
  }, 120_000)

  test('改到与同源已有节点相同 → 409，原节点不变', async () => {
    const existing = await db.prepare('SELECT server, port FROM nodes WHERE node_key = ?').bind(jpKey).first<{
      server: string
      port: number
    }>()
    // 把 hk 节点改成与 jp 节点在「身份相关字段」上完全一致（凭据单独改）
    const res = await edit({
      node_key: hkKey,
      protocol: 'trojan',
      server: existing!.server,
      port: existing!.port,
      password: 'pw2',
      network: 'tcp',
      ws_path: '',
    })
    expect(res.status).toBe(409)
    await res.arrayBuffer()
    // 原节点还在，绑定没丢
    const still = await db.prepare('SELECT node_key FROM nodes WHERE node_key = ?').bind(hkKey).first<{ node_key: string }>()
    expect(still?.node_key).toBe(hkKey)
    expect(await subText()).toContain('/ws')
  }, 120_000)

  test('换协议：清掉旧协议的凭据字段，不让 uuid 残留到 trojan 里', async () => {
    // sg 节点是 vless（uuid 凭据）
    const before = await db.prepare('SELECT protocol FROM nodes WHERE node_key = ?').bind(sgKey).first<{
      protocol: string
    }>()
    expect(before?.protocol).toBe('vless')

    const res = await edit({
      node_key: sgKey,
      protocol: 'trojan',
      password: 'new-password',
      clear_credentials: ['uuid'],
    })
    expect(res.status).toBe(200)
    const body = await json(res)

    // 输出里应当是 trojan + 新密码，且不该再有 uuid 行
    const text = await subText()
    expect(text).toContain('new-password')
    expect(text).not.toContain('11111111-1111-4111-8111-111111111111')
    sgKey = String(body.node_key ?? sgKey)

    // 复原成 vless 以便后续断言
    const back = await edit({
      node_key: sgKey,
      protocol: 'vless',
      uuid: '11111111-1111-4111-8111-111111111111',
      clear_credentials: ['password'],
    })
    expect(back.status).toBe(200)
    sgKey = String((await json(back)).node_key ?? sgKey)
    expect(await subText()).toContain('11111111-1111-4111-8111-111111111111')
  }, 120_000)

  test('改状态为停用：节点不再出现在输出里', async () => {
    const res = await edit({ node_key: sgKey, status: 'disabled' })
    expect(res.status).toBe(200)
    await res.arrayBuffer()
    const text = await subText()
    expect(text).not.toContain('新加坡 03')
    // 复原
    const back = await edit({ node_key: sgKey, status: 'active' })
    expect(back.status).toBe(200)
    await back.arrayBuffer()
    expect(await subText()).toContain('新加坡 03')
  }, 120_000)
})
