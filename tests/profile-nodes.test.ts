/**
 * 节点分组与订阅绑定集成测试：
 *   1. 新建订阅默认创建「默认分组」并绑定全部活跃节点 → /<token> 立刻可用并命中预生成产物
 *   2. 显式传空数组可以先不建分组 → /<token> 返回 404
 *   3. 新建多个节点分组、分组排序（PUT /api/node-groups/reorder）、组内节点排序、改名与启停
 *   4. 命名优先级：name_override > display_name > 原名
 *   5. 预览与 /<token> 完全同源（Mihomo 与 sing-box 1.14+ 分组顺序与内容一致）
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

describe('节点分组与订阅绑定', () => {
  let sourceId = 0
  let profileId = 0
  let profileToken = ''
  let defaultGroupId = 0
  let nodeKeys: string[] = []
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
    nodeKeys = list.map((n) => n.node_key)
    hkKey = list.find((n) => n.name === '香港 01')!.node_key
    jpKey = list.find((n) => n.name === '日本 02')!.node_key
    sgKey = list.find((n) => n.name === '新加坡 03')!.node_key
  }, 120_000)

  afterAll(async () => {
    await mf?.dispose()
  })

  test('新建订阅默认为空（不自动创建节点分组），绑定分组后 /<token> 立刻可用', async () => {
    const created = await call('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name: '新订阅' }),
    })
    expect(created.status).toBe(201)
    const body = await json(created)
    profileId = body.id

    const list = await json(await call('/api/profiles'))
    const profile = (list.profiles as { id: number; token: string; group_count: number; node_count: number }[]).find(
      (p) => p.id === profileId,
    )!
    profileToken = profile.token
    expect(profile.group_count).toBe(0)
    expect(profile.node_count).toBe(0)

    // 未建节点分组前返回 404
    const emptySub = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })
    expect(emptySub.status).toBe(404)
    await emptySub.arrayBuffer()

    // 手动创建节点分组并绑定全部可用节点
    const groupRes = await call('/api/node-groups', {
      method: 'POST',
      body: JSON.stringify({
        profile_id: profileId,
        name: '主力分组',
        selections: nodeKeys.map((key, index) => ({ node_key: key, position: index })),
      }),
    })
    expect(groupRes.status).toBe(201)
    defaultGroupId = (await json(groupRes)).id

    const sub = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })
    expect(sub.status).toBe(200)
    const text = await sub.text()
    expect(text).toContain('主力分组')
    expect(text).toContain('香港 01')
    expect(text).toContain('新加坡 03')
    expect(sub.headers.get('x-subfuse-artifact')).toBe('HIT')
  }, 120_000)

  test('首次导入节点支持自定义手工源名称', async () => {
    const imp = await call('/api/nodes/import', {
      method: 'POST',
      body: JSON.stringify({
        source_name: '自建首源',
        content: 'trojan://pw-new@tw.example.com:443?security=tls#台湾 01',
      }),
    })
    expect(imp.status).toBe(200)
    const impBody = await json(imp)
    const srcs = (await json(await call('/api/sources'))).sources as { id: number; name: string }[]
    expect(srcs.find((s) => s.id === impBody.source_id)?.name).toBe('自建首源')
    // 清理临时源
    const del = await call(`/api/sources/${impBody.source_id}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    await del.arrayBuffer()
  }, 120_000)

  test('节点改名 display_name 立即进入输出（并推进 revision）', async () => {
    const before = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })
    expect(await before.text()).toContain('香港 01')

    const renamed = await call('/api/nodes/edit', {
      method: 'POST',
      body: JSON.stringify({ node_key: hkKey, display_name: '🇭🇰 香港改名' }),
    })
    expect(renamed.status).toBe(200)
    const renamedBody = await json(renamed)
    expect(renamedBody.affected_profile_ids).toContain(profileId)

    const after = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })
    const afterText = await after.text()
    expect(after.headers.get('x-subfuse-artifact')).toBe('HIT')
    expect(afterText).toContain('🇭🇰 香港改名')
    expect(afterText).not.toContain('香港 01\n')

    const preview = await call(`/api/profiles/${profileId}/preview`, {
      method: 'POST',
      body: JSON.stringify({ target: 'mihomo' }),
    })
    const previewBody = await json(preview)
    expect(String(previewBody.content)).toContain('🇭🇰 香港改名')

    const cleared = await call('/api/nodes/edit', {
      method: 'POST',
      body: JSON.stringify({ node_key: hkKey, display_name: null }),
    })
    expect(cleared.status).toBe(200)
    await cleared.arrayBuffer()
  }, 120_000)

  test('命名优先级：name_override > display_name > 原名', async () => {
    await call('/api/nodes/edit', {
      method: 'POST',
      body: JSON.stringify({ node_key: hkKey, display_name: '改名层级' }),
    })
    let text = await (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })).text()
    expect(text).toContain('改名层级')

    await call(`/api/node-groups/${defaultGroupId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: nodeKeys.map((key, index) => ({
          node_key: key,
          position: index,
          name_override: key === hkKey ? '强制覆盖' : null,
        })),
      }),
    })
    text = await (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })).text()
    expect(text).toContain('强制覆盖')

    // 复原
    await call(`/api/node-groups/${defaultGroupId}`, {
      method: 'PUT',
      body: JSON.stringify({ selections: nodeKeys.map((key, index) => ({ node_key: key, position: index })) }),
    })
    await call('/api/nodes/edit', {
      method: 'POST',
      body: JSON.stringify({ node_key: hkKey, display_name: null }),
    })
  }, 120_000)

  test('组内节点 enabled=false 不参与输出，预览同源', async () => {
    const disabled = await call(`/api/node-groups/${defaultGroupId}`, {
      method: 'PUT',
      body: JSON.stringify({
        selections: nodeKeys.map((key, index) => ({ node_key: key, position: index, enabled: key !== jpKey })),
      }),
    })
    expect(disabled.status).toBe(200)
    await disabled.arrayBuffer()

    const sub = await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })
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

    const listRes = await json(await call(`/api/node-groups?profileId=${profileId}`))
    const grp = (listRes.groups as { id: number; nodes: { node_key: string; enabled: number }[] }[]).find(
      (g) => g.id === defaultGroupId,
    )!
    expect(grp.nodes.filter((r) => r.enabled === 1).length).toBe(2)
    expect(grp.nodes.find((r) => r.node_key === jpKey)?.enabled).toBe(0)
  }, 120_000)

  test('多节点分组 + 分组排序 + 同名冲突校验 + 输出顺序一致', async () => {
    // 把默认分组改为「香港专线」只含香港节点，再新建「日新节点」
    const rename = await call(`/api/node-groups/${defaultGroupId}`, {
      method: 'PUT',
      body: JSON.stringify({
        name: '香港专线',
        selections: [{ node_key: hkKey, position: 0, enabled: true }],
      }),
    })
    expect(rename.status).toBe(200)
    await rename.arrayBuffer()

    // 同订阅重名分组应返回 409
    const dup = await call('/api/node-groups', {
      method: 'POST',
      body: JSON.stringify({ profile_id: profileId, name: '香港专线' }),
    })
    expect(dup.status).toBe(409)
    await dup.arrayBuffer()

    const created2 = await call('/api/node-groups', {
      method: 'POST',
      body: JSON.stringify({
        profile_id: profileId,
        name: '日新节点',
        selections: [
          { node_key: jpKey, position: 0, enabled: true },
          { node_key: sgKey, position: 1, enabled: true },
        ],
      }),
    })
    expect(created2.status).toBe(201)
    const group2Id = (await json(created2)).id

    // 默认顺序：香港专线在前，日新节点在后
    const yaml1 = await (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })).text()
    expect(yaml1).toContain('- name: 选择')
    expect(yaml1.indexOf('- 香港专线')).toBeLessThan(yaml1.indexOf('- 日新节点'))

    // 调整分组排序：把「日新节点」排到「香港专线」前面
    const reorder = await call('/api/node-groups/reorder', {
      method: 'PUT',
      body: JSON.stringify({ profile_id: profileId, group_ids: [group2Id, defaultGroupId] }),
    })
    expect(reorder.status).toBe(200)
    await reorder.arrayBuffer()

    const yaml2 = await (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })).text()
    expect(yaml2.indexOf('- 日新节点')).toBeLessThan(yaml2.indexOf('- 香港专线'))

    // sing-box 1.14+ 同样体现多分组 selector 顺序
    const sbRes = await call(`/${profileToken}?target=singbox`, { headers: { 'user-agent': 'sing-box 1.14' } })
    const sb = await json(sbRes)
    const selector = (sb.outbounds as { tag: string; outbounds?: string[] }[]).find((o) => o.tag === '选择')!
    expect(selector.outbounds).toEqual(['日新节点', '香港专线', 'direct'])

    // 删除新建分组后自动回到单分组（无需顶层「选择」）
    const del = await call(`/api/node-groups/${group2Id}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    await del.arrayBuffer()
    const yaml3 = await (await call(`/${profileToken}`, { headers: { 'user-agent': 'clash-verge/1.7' } })).text()
    expect(yaml3).toContain('MATCH,香港专线')
  }, 120_000)
})
