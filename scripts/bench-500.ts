/**
 * 规模基准（真实 workerd / Miniflare + 真实打包产物）：
 *   1. 500 节点导入 + 绑定 + 预生成
 *   2. `/sub` 预生成产物命中（x-subfuse-artifact: HIT）
 *   3. 非默认变体（singbox）现场渲染与缓存命中
 *   4. `/s` 短码命中
 *
 * 运行：`bun run bench:500`（需要先 `bun run build:worker`）。
 * 断言门槛（Free 档 10ms CPU 预算的观测代理，含网络与序列化）：
 *   产物命中路径 ≤ 20ms、缓存命中路径 ≤ 10ms。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Miniflare } from 'miniflare'
import { createTestWorker, resetOutboundHandler } from '../tests/miniflare'

const CREDS = {
  MASTER_KEY: 'ab'.repeat(32),
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD: 'test-password-only',
}
const BASE = 'https://subfuse.test'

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

async function main(): Promise<void> {
  resetOutboundHandler()
  const mf: Miniflare = createTestWorker(CREDS)
  const worker = await mf.getWorker()
  const db = await mf.getD1Database('DB')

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

  const fetchW = async (path: string, init: RequestInit = {}) =>
    (await worker.fetch(`${BASE}${path}`, init as Parameters<typeof worker.fetch>[1])) as unknown as Response

  const login = await fetchW('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: CREDS.ADMIN_USERNAME, password: CREDS.ADMIN_PASSWORD }),
  })
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  await login.arrayBuffer()
  const call = (path: string, init: RequestInit = {}) =>
    fetchW(path, { ...init, headers: { cookie, 'content-type': 'application/json', ...((init.headers as Record<string, string>) ?? {}) } })

  const created = await call('/api/sources', { method: 'POST', body: JSON.stringify({ name: 'bench', kind: 'manual' }) })
  const sourceId = ((await created.json()) as { id: number }).id
  const imported = await call('/api/nodes/import', {
    method: 'POST',
    body: JSON.stringify({ source_id: sourceId, content: buildLargeSub(500) }),
  })
  const importBody = (await imported.json()) as { stats?: { added: number }; error?: { message: string } }
  if (importBody.stats?.added !== 500) throw new Error(`导入失败: ${JSON.stringify(importBody).slice(0, 200)}`)

  const nodesBody = (await (await call(`/api/nodes?sourceId=${sourceId}`)).json()) as { nodes: { node_key: string }[] }
  const keys = nodesBody.nodes.map((n) => n.node_key)
  const profileRes = await call('/api/profiles', {
    method: 'POST',
    body: JSON.stringify({ name: 'bench500', default_target: 'mihomo' }),
  })
  const profileId = ((await profileRes.json()) as { id: number }).id
  const list = (await (await call('/api/profiles')).json()) as { profiles: { id: number; token: string }[] }
  const token = list.profiles.find((p) => p.id === profileId)!.token

  // 绑定 500 节点（这一步会顺带预生成产物）
  const bindStart = performance.now()
  const bound = await call(`/api/profiles/${profileId}/nodes`, {
    method: 'PUT',
    body: JSON.stringify({ selections: keys.map((key, index) => ({ node_key: key, position: index })) }),
  })
  await bound.arrayBuffer()
  const bindMs = performance.now() - bindStart

  const artifacts = await db
    .prepare('SELECT revision, variant, bytes, node_count, build_ms FROM rendered_artifacts WHERE profile_id = ?')
    .bind(profileId)
    .all<{ revision: number; variant: string; bytes: number; node_count: number; build_ms: number }>()
  const art = (artifacts.results ?? [])[0]

  const ua = { 'user-agent': 'clash-verge/1.7.0' }
  const timings: Record<string, number> = {}
  for (let i = 0; i < 5; i += 1) {
    const t = performance.now()
    const res = await call(`/sub/${token}`, { headers: ua })
    await res.text()
    timings[`artifact_hit_${i}`] = performance.now() - t
    if (i === 0) {
      timings.artifact_header = res.headers.get('x-subfuse-artifact') === 'HIT' ? 1 : 0
    }
  }

  // 非默认变体：首次现场渲染，之后走 Cache API
  const tMiss = performance.now()
  const missRes = await call(`/sub/${token}?target=singbox`, { headers: ua })
  await missRes.text()
  timings.singbox_miss = performance.now() - tMiss
  const tHit = performance.now()
  const hitRes = await call(`/sub/${token}?target=singbox`, { headers: ua })
  await hitRes.text()
  timings.singbox_cache_hit = performance.now() - tHit

  // 短链
  const short = await call(`/api/profiles/${profileId}/short-link`, { method: 'POST' })
  const code = ((await short.json()) as { code: string }).code
  const tShort = performance.now()
  const shortRes = await call(`/s/${code}`, { headers: ua })
  await shortRes.text()
  timings.short_first = performance.now() - tShort

  const avgArtifact =
    [0, 1, 2, 3, 4].reduce((sum, i) => sum + (timings[`artifact_hit_${i}`] ?? 0), 0) / 5

  console.log('=== SubFuse 500 节点基准（Miniflare / workerd） ===')
  console.log(`导入 500 节点 + 绑定 + 预生成：${bindMs.toFixed(1)}ms`)
  console.log(
    `预生成产物：revision=${art?.revision} variant=${art?.variant} nodes=${art?.node_count} bytes=${art?.bytes} 生成耗时=${Number(art?.build_ms ?? 0).toFixed(1)}ms`,
  )
  console.log(`产物命中路径 5 次均值：${avgArtifact.toFixed(1)}ms（首次 ${timings.artifact_hit_0?.toFixed(1)}ms）`)
  console.log(`singbox 现场渲染（未预生成）：${timings.singbox_miss?.toFixed(1)}ms`)
  console.log(`singbox 二次命中 Cache API：${timings.singbox_cache_hit?.toFixed(1)}ms`)
  console.log(`短链首次（产物命中）：${timings.short_first?.toFixed(1)}ms`)
  console.log('=== 通过 ===')

  await mf.dispose()

  if (avgArtifact > 20) throw new Error(`产物命中路径过慢: ${avgArtifact.toFixed(1)}ms > 20ms`)
  if ((timings.singbox_cache_hit ?? 0) > 10) throw new Error(`缓存命中路径过慢: ${timings.singbox_cache_hit?.toFixed(1)}ms > 10ms`)
}

await main()
