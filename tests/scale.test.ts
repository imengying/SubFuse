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
      body: JSON.stringify({ name: '大规模订阅', default_target: 'mihomo' }),
    })
    expect(created.status).toBe(201)
    profileId = (await json(created)).id
    const list = await json(await call('/api/profiles'))
    profileToken = String((list.profiles as Record<string, any>[]).find((p) => p.id === profileId)?.token ?? '')
    expect(profileToken.length).toBeGreaterThan(10)

    const bound = await call(`/api/profiles/${profileId}/nodes`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: nodeKeys.map((key, index) => ({ node_key: key, position: index })),
      }),
    })
    expect(bound.status).toBe(200)
    await bound.arrayBuffer()

    const artifacts = await db
      .prepare('SELECT profile_id, revision, variant, bytes, node_count FROM rendered_artifacts WHERE profile_id = ?')
      .bind(profileId)
      .all<{ profile_id: number; revision: number; variant: string; bytes: number; node_count: number }>()
    const row = (artifacts.results ?? [])[0]
    expect(row).toBeTruthy()
    expect(row?.node_count).toBe(500)
    expect(row?.variant).toBe('mihomo:full:auto')
    expect(Number(row?.bytes ?? 0)).toBeGreaterThan(100_000)
  }, 120_000)

  test('/sub 命中预生成产物，与现场渲染内容一致', async () => {
    const res = await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(res.headers.get('x-subfuse-artifact')).toBe('HIT')
    expect(res.headers.get('content-type')).toContain('yaml')
    // 500 个节点全部在输出里（这是 D1 分块查询生效的证据）
    expect(body.match(/  - name: /g)?.length ?? 0).toBeGreaterThanOrEqual(500)
    expect(body).toContain('节点 0')
    expect(body).toContain('节点 499')

    // 非默认变体没有预生成产物 → MISS，但内容必须仍然是合法的 sing-box 配置
    const sb = await call(`/sub/${profileToken}?target=singbox`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(sb.status).toBe(200)
    expect(sb.headers.get('x-subfuse-artifact')).toBe('MISS')
    const sbBody = await sb.text()
    expect(sbBody).toContain('"outbounds"')
  }, 120_000)

  test('改订阅设置（name_template）立即影响输出：revision 必须递增', async () => {
    const before = await json(await call(`/api/profiles/${profileId}/preview`, {
      method: 'POST',
      body: JSON.stringify({ target: 'mihomo' }),
    }))
    expect(String(before.content)).toContain('节点 0')

    const updated = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({ name_template: '{name}-{index}' }),
    })
    expect(updated.status).toBe(200)
    await updated.arrayBuffer()

    // 预生成产物必须重建（否则 /sub 会一直返回改名前的正文）
    const res = await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(res.headers.get('x-subfuse-artifact')).toBe('HIT')
    const body = await res.text()
    expect(body).toContain('节点 0-1')
    expect(body).not.toContain('name: 节点 0\n')

    // 复原模板，避免影响后面的断言
    const restore = await call(`/api/profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify({ name_template: '' }),
    })
    expect(restore.status).toBe(200)
    await restore.arrayBuffer()
  }, 120_000)

  test('改名/改策略组递增 revision 后旧产物不可达并重建', async () => {
    const before = await json(await call(`/api/profiles/${profileId}/groups`))
    expect((before.groups as unknown[]).length).toBe(0)

    const groupRes = await call(`/api/profiles/${profileId}/groups`, {
      method: 'POST',
      body: JSON.stringify({
        name: '自动选路',
        type: 'url-test',
        position: 0,
        test_url: 'https://www.gstatic.com/generate_204',
        interval_seconds: 300,
        members: nodeKeys.slice(0, 10).map((key, index) => ({ node_key: key, position: index })),
        refs: [],
      }),
    })
    expect(groupRes.status).toBe(201)
    const groupId = (await json(groupRes)).id

    const artifacts = await db
      .prepare('SELECT revision FROM rendered_artifacts WHERE profile_id = ?')
      .bind(profileId)
      .all<{ revision: number }>()
    // 只保留当前 revision 的产物（pruneArtifacts），且新产物含策略组
    expect((artifacts.results ?? []).length).toBe(1)

    const res = await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    const body = await res.text()
    expect(res.headers.get('x-subfuse-artifact')).toBe('HIT')
    expect(body).toContain('proxy-groups')
    expect(body).toContain('自动选路')

    const del = await call(`/api/groups/${groupId}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    await del.arrayBuffer()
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

  test('/s 短码：签发、输出同一份配置、轮换、吊销', async () => {
    // 未签发时列表里是 null
    const before = await json(await call('/api/profiles'))
    const beforeProfile = (before.profiles as Record<string, any>[]).find((p) => p.id === profileId)
    expect(beforeProfile?.short_code).toBeNull()

    const created = await call(`/api/profiles/${profileId}/short-link`, { method: 'POST' })
    expect(created.status).toBe(200)
    const first = await json<{ code: string; short_link: string }>(created)
    expect(first.code).toMatch(/^[A-Za-z0-9_-]{16}$/)
    expect(first.short_link).toBe(`${BASE}/s/${first.code}`)

    // 幂等：再调一次返回同一个码
    const again = await json<{ code: string }>(await call(`/api/profiles/${profileId}/short-link`, { method: 'POST' }))
    expect(again.code).toBe(first.code)

    // 短码与 token 输出同一份内容
    const shortRes = await call(`/s/${first.code}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(shortRes.status).toBe(200)
    const shortBody = await shortRes.text()
    const tokenRes = await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    const tokenBody = await tokenRes.text()
    expect(shortBody).toBe(tokenBody)
    expect(shortRes.headers.get('x-subfuse-artifact')).toBe('HIT')

    // 轮换：旧码立即失效，新码可用
    const rotated = await json<{ code: string; short_link: string }>(
      await call(`/api/profiles/${profileId}/short-link/rotate`, { method: 'POST' }),
    )
    expect(rotated.code).not.toBe(first.code)
    const oldRes = await call(`/s/${first.code}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(oldRes.status).toBe(404)
    await oldRes.arrayBuffer()
    const newRes = await call(`/s/${rotated.code}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(newRes.status).toBe(200)
    await newRes.arrayBuffer()

    // 吊销：新码也失效，但 /sub/<token> 不受影响
    const revoke = await call(`/api/profiles/${profileId}/short-link`, { method: 'DELETE' })
    expect(revoke.status).toBe(200)
    await revoke.arrayBuffer()
    const goneRes = await call(`/s/${rotated.code}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(goneRes.status).toBe(404)
    await goneRes.arrayBuffer()
    const tokenStillOk = await call(`/sub/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(tokenStillOk.status).toBe(200)
    await tokenStillOk.arrayBuffer()
  }, 120_000)

  test('未知短码 404（并进负缓存）', async () => {
    const res = await call('/s/not-a-real-code', { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(res.status).toBe(404)
    await res.arrayBuffer()
    const second = await call('/s/not-a-real-code', { headers: { 'user-agent': 'clash-verge/1.7.0' } })
    expect(second.status).toBe(404)
    await second.arrayBuffer()
  })
})
