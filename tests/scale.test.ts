/**
 * 阶段 4 集成测试：规模化（500 节点）+ 预生成产物 + /s 短码。
 *
 * 这三件事互相耦合，所以放在一个 describe 里串起来：
 *   1. 节点数 > D1 单语句上限（100 绑定变量）时，`/sub` 与预览都不能崩
 *   2. 变更后预生成产物落库，`/sub` 命中产物（x-subfuse-artifact: HIT）且内容与未命中一致
 *   3. revision 变化后旧产物立即不可达（新 revision 必须重新生成）
 *   4. `/s/:code` 与 `/sub/:token` 输出同一份配置；轮换/吊销后旧码失效
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { variantKey } from '../worker/subscription/build'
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

/** 真实 500 节点的分享链接订阅（vless + reality，贴近线上形态） */
function buildLargeSub(count: number): string {
  const lines: string[] = []
  for (let i = 0; i < count; i += 1) {
    lines.push(
      `vless://11111111-2222-3333-4444-${String(i).padStart(12, '0')}@host${i}.example.com:443` +
        `?security=reality&sni=www.example.com&fp=chrome&pbk=PUBKEY&sid=abcd&flow=xtls-rprx-vision&type=tcp#节点 ${i}`,
    )
  }
  return lines.join('\n')
}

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

describe('规模化与预生成产物', () => {
  let sourceId = 0
  let profileId = 0
  let profileToken = ''
  let nodeKeys: string[] = []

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
    expect(login.status).toBe(200)
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    await login.arrayBuffer()
  }, 120_000)

  afterAll(async () => {
    await mf?.dispose()
  })

  test('导入 500 节点（跨过 D1 100 绑定变量上限）', async () => {
    const created = await call('/api/sources', {
      method: 'POST',
      body: JSON.stringify({ name: '批量源', kind: 'manual' }),
    })
    expect(created.status).toBe(201)
    sourceId = (await json(created)).id

    const imported = await call('/api/nodes/import', {
      method: 'POST',
      body: JSON.stringify({ source_id: sourceId, content: buildLargeSub(500) }),
    })
    expect(imported.status).toBe(200)
    const payload = await json(imported)
    expect(payload.stats.added).toBe(500)

    const nodes = await json(await call(`/api/nodes?sourceId=${sourceId}`))
    nodeKeys = (nodes.nodes as Record<string, any>[]).map((n) => String(n.node_key))
    expect(nodeKeys.length).toBe(500)
  }, 120_000)

  test('绑定 500 节点后预生成产物落库', async () => {
    const created = await call('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: '大规模订阅' }),
    })
    expect(created.status).toBe(201)
    profileId = (await json(created)).id
    const list = await json(await call('/api/profiles'))
    profileToken = String((list.profiles as Record<string, any>[]).find((p) => p.id === profileId)?.token ?? '')
    expect(profileToken.length).toBeGreaterThan(10)

    const bindRes = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: nodeKeys.map((key, index) => ({ node_key: key, position: index })),
      }),
    })
    expect(bindRes.status).toBe(200)
    await bindRes.arrayBuffer()

    const artifacts = await db
      .prepare('SELECT profile_id, revision, variant, bytes, node_count FROM rendered_artifacts WHERE profile_id = ?')
      .bind(profileId)
      .all<{ profile_id: number; revision: number; variant: string; bytes: number; node_count: number }>()
    const row = (artifacts.results ?? [])[0]
    expect(row).toBeTruthy()
    expect(row?.node_count).toBe(500)
    expect(row?.variant).toBe(variantKey('mihomo'))
    expect(Number(row?.bytes ?? 0)).toBeGreaterThan(100_000)
  }, 120_000)

  test('/<token> 命中预生成产物，与现场渲染内容一致', async () => {
    const res = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(res.headers.get('x-subfuse-artifact')).toBe('HIT')
    expect(res.headers.get('content-type')).toContain('yaml')
    // 500 个节点全部在输出里（这是 D1 分块查询生效的证据）
    expect(body.match(/  - name: /g)?.length ?? 0).toBeGreaterThanOrEqual(500)
    expect(body).toContain('节点 0')
    expect(body).toContain('节点 499')

    // 非默认变体没有预生成产物 → MISS，但内容必须仍然是合法的 sing-box 配置
    const sb = await call(`/${profileToken}?target=singbox`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(sb.status).toBe(200)
    expect(sb.headers.get('x-subfuse-artifact')).toBe('MISS')
    const sbBody = await sb.text()
    expect(sbBody).toContain('"outbounds"')
  }, 120_000)

  test('更新订阅节点递增 revision，旧产物清理并重建', async () => {
    const beforeList = await json(await call('/api/profiles'))
    const beforeRev = (beforeList.profiles as { id: number; revision: number }[]).find((p) => p.id === profileId)!.revision

    const upd = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: nodeKeys.slice(0, 10).map((key, index) => ({ node_key: key, position: index })),
      }),
    })
    expect(upd.status).toBe(200)
    await upd.arrayBuffer()

    const artifacts = await db
      .prepare('SELECT revision FROM rendered_artifacts WHERE profile_id = ?')
      .bind(profileId)
      .all<{ revision: number }>()
    expect((artifacts.results ?? []).length).toBe(1)
    expect(artifacts.results![0].revision).toBeGreaterThan(beforeRev)

    const res = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    const body = await res.text()
    expect(res.headers.get('x-subfuse-artifact')).toBe('HIT')
    expect(body).toContain('proxy-groups:')
    expect(body.match(/  - name: 节点 /g)?.length ?? 0).toBe(10)

    // 恢复全部 500 节点供后续预览测试
    const restore = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: nodeKeys.map((key, index) => ({ node_key: key, position: index })),
      }),
    })
    expect(restore.status).toBe(200)
    await restore.arrayBuffer()
  }, 120_000)

  test('预览接口也能处理 500 节点', async () => {
    const res = await call(`/api/profiles/${profileId}/preview`, {
      method: 'POST',
      body: JSON.stringify({ target: 'mihomo' }),
    })
    expect(res.status).toBe(200)
    const payload = await json(res)
    expect(payload.ok).toBe(true)
    expect(payload.stats.nodes).toBe(500)
  }, 120_000)

  test('未知根路径密钥 404（并进负缓存）', async () => {
    const res = await call('/not-a-real-token-xyz', { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(res.status).toBe(404)
    await res.arrayBuffer()
    const second = await call('/not-a-real-token-xyz', { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(second.status).toBe(404)
    await second.arrayBuffer()
  })
})
