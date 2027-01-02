import { afterEach, beforeEach, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Miniflare } from 'miniflare'
import { createTestWorker, resetOutboundHandler, setOutboundHandler, splitSql } from './miniflare'

const credentials = {
  MASTER_KEY: 'ab'.repeat(32), ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'test-password-only',
}
const dir = resolve(import.meta.dirname, '../migrations')
const migrations = readdirSync(dir).filter((file) => file.endsWith('.sql')).sort()
  .flatMap((file) => splitSql(readFileSync(resolve(dir, file), 'utf8')))
const A = 'trojan://pw@a.example.com:443?security=tls#Room'
const B = A.replace('a.example', 'b.example')
const VLESS = 'vless://11111111-1111-4111-8111-111111111111@v.example.com:443?security=reality&pbk=PUBKEY&fp=chrome&sid=abcd&sni=first.example.com#Old'

let mf: Miniflare
let db: Awaited<ReturnType<Miniflare['getD1Database']>>
let worker: Awaited<ReturnType<Miniflare['getWorker']>>
let cookie = ''
let upstream = ''
let userAgent: string | null = null

async function request(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
  return await worker.fetch(`https://subfuse.test${path}`, {
    method, headers: { cookie, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as Response
}

async function api(path: string, body?: unknown, method?: string) {
  const response = await request(path, body, method)
  if (!response.ok) throw new Error(`${path} ${response.status} ${await response.text()}`)
  return await response.json() as Record<string, any>
}

beforeEach(async () => {
  mf = createTestWorker(credentials)
  db = await mf.getD1Database('DB')
  for (const sql of migrations) await db.prepare(sql).run()
  worker = await mf.getWorker()
  cookie = ''
  setOutboundHandler((req) => {
    userAgent = req.headers.get('user-agent')
    return new Response(upstream)
  })
  const res = await request('/api/auth/login', { username: credentials.ADMIN_USERNAME, password: credentials.ADMIN_PASSWORD })
  cookie = res.headers.get('set-cookie')!.split(';')[0]
  await res.arrayBuffer()
})

afterEach(async () => {
  resetOutboundHandler()
  await mf.dispose()
})

async function source(content: string) {
  const { id } = await api('/api/sources', {
    kind: 'remote', name: '远端', url: 'https://example.com/feed', user_agent: 'CustomClient/1', fetch_interval_minutes: 30,
  })
  const path = `/api/sources/${id}`
  const refresh = (text: string) => {
    upstream = text
    return request(`${path}/refresh`, {})
  }
  const first = await refresh(content)
  expect(first.status).toBe(200)
  await first.arrayBuffer()
  const nodes = async () => (await api(`/api/nodes?sourceId=${id}`)).nodes
  return { id, path, refresh, nodes, key: (await nodes())[0].node_key as string }
}

async function bind(keys: string[], name = 'Room') {
  const { id } = await api('/api/profiles', { name: '订阅' })
  const group = await api('/api/node-groups', { profile_id: id, name, selections: keys.map((node_key) => ({ node_key })) })
  const profile = (await api('/api/profiles')).profiles.find((p: any) => p.id === id)
  return {
    id, gid: group.id,
    sub: (target = 'mihomo') => request(`/${profile.token}?target=${target}`),
    preview: (target = 'mihomo') => api(`/api/profiles/${id}/preview`, { target }),
  }
}

test('远端按创建时填写的 UA 抓取，失败保留最近一次成功结果，明确空列表才撤下节点', async () => {
  const remote = await source(A)
  expect(userAgent).toBe('CustomClient/1')
  expect((await request(remote.path, { fetch_interval_minutes: 0 }, 'PUT')).status).toBe(400)
  const p = await bind([remote.key])
  const before = await (await p.sub()).text()
  expect(before).toContain('a.example.com')
  const state = () => db.prepare('SELECT last_success_at, last_error, node_count FROM sources WHERE id=?')
    .bind(remote.id).first<{ last_success_at: number; last_error: string | null; node_count: number }>()
  const success = (await state())!.last_success_at
  for (const invalid of ['', '<html>Expired</html>', '{"error":"expired"}', 'proxies:\n  - type: unknown', 'trojan://bad', 'tuic://user@a.example.com:443']) {
    expect((await remote.refresh(invalid)).status).toBe(502)
    expect(await state()).toMatchObject({ last_success_at: success, node_count: 1, last_error: expect.any(String) })
    expect(await (await p.sub()).text()).toBe(before)
  }
  expect((await remote.refresh('proxies: []')).status).toBe(200)
  expect(await state()).toMatchObject({ last_error: null, node_count: 0 })
  expect((await p.sub()).status).toBe(404)
})

test('唯一同名节点 A → B → A 时，显示名和原分组跟随当前地址', async () => {
  const remote = await source(A)
  await api('/api/nodes/edit', { node_key: remote.key, display_name: '客厅' })
  const p = await bind([remote.key])
  for (const [content, host] of [[B, 'b.example.com'], [A, 'a.example.com']]) {
    expect((await remote.refresh(content)).status).toBe(200)
    const output = await (await p.sub()).text()
    expect(output).toContain(host)
    expect(output).toContain('客厅')
    expect((await p.preview()).content).toBe(output)
  }
  expect((await remote.refresh(`${B}\n${A}`)).status).toBe(200)
  const output = await (await p.sub()).text()
  expect(output).toContain('a.example.com')
  expect(output).not.toContain('b.example.com')
})

test('REALITY 只轮换 Short ID 也更新 ETag，后续改名和 SNI 保留节点键', async () => {
  const remote = await source(VLESS)
  const p = await bind([remote.key])
  const before = await p.sub()
  expect(await before.text()).toContain('abcd')
  const rotated = VLESS.replace('abcd', 'ffcc')
  expect((await remote.refresh(rotated)).status).toBe(200)
  const after = await p.sub()
  expect(after.headers.get('etag')).not.toBe(before.headers.get('etag'))
  expect(await after.text()).toContain('ffcc')
  expect((await remote.refresh(rotated.replace('first.', 'second.').replace('#Old', '#New'))).status).toBe(200)
  expect((await remote.nodes())[0]).toMatchObject({ node_key: remote.key, name: 'New' })
  expect(await (await p.sub()).text()).toContain('second.example.com')
})

test('停用源保留绑定，节点停用后也不会被上游刷新重新启用', async () => {
  const remote = await source(A)
  const p = await bind([remote.key])
  expect((await p.sub()).status).toBe(200)
  await api(remote.path, { enabled: false }, 'PUT')
  expect((await p.sub()).status).toBe(404)
  expect((await api('/api/profiles')).profiles[0].node_count).toBe(0)
  await api(remote.path, { enabled: true }, 'PUT')
  expect((await p.sub()).status).toBe(200)
  await api('/api/nodes/edit', { node_key: remote.key, status: 'disabled' })
  for (const text of ['proxies: []', A.replace('tls#', 'tls&sni=updated.example.com#'), B, A]) {
    expect((await remote.refresh(text)).status).toBe(200)
    expect((await p.sub()).status).toBe(404)
  }
  expect((await remote.nodes()).find((n: { node_key: string }) => n.node_key === remote.key).status).toBe('disabled')
})

test('无效手工输入不建源，增量导入保留同名不同地址的节点和原绑定', async () => {
  expect((await request('/api/nodes/import', { content: 'no nodes here' })).status).toBe(400)
  expect((await api('/api/sources')).sources).toHaveLength(0)
  const { source_id } = await api('/api/nodes/import', { content: A })
  const [node] = (await api('/api/nodes')).nodes
  const p = await bind([node.node_key])
  await api('/api/nodes/import', { source_id, content: B })
  expect((await api('/api/nodes?status=active')).nodes).toHaveLength(2)
  expect(await (await p.sub()).text()).toContain('a.example.com')
})

test('源改名使同名消歧后的直链立即与预览一致', async () => {
  await api('/api/nodes/import', { source_name: '手工', content: A })
  const [node] = (await api('/api/nodes')).nodes
  const remote = await source(B)
  const p = await bind([node.node_key, remote.key])
  expect(await (await p.sub()).text()).toContain('远端')
  await api(remote.path, { name: '新来源' }, 'PUT')
  const output = await (await p.sub()).text()
  expect(output).toContain('新来源')
  expect(output).toBe((await p.preview()).content)
})

test('节点与组共享命名空间，Mihomo 完整规则可按字符串回读，组内覆盖名相互独立', async () => {
  const { key } = await source(A)
  const p = await bind([key])
  const { outbounds } = await (await p.sub('singbox')).json() as { outbounds: { tag: string }[] }
  expect(new Set(outbounds.map((o) => o.tag)).size).toBe(outbounds.length)
  for (const name of ['香港 #1', '香港: 备用']) {
    await api(`/api/node-groups/${p.gid}`, { name }, 'PUT')
    const config = Bun.YAML.parse(await (await p.sub()).text()) as { rules: string[] }
    expect(config.rules.at(-1)).toBe(`MATCH,${name}`)
  }
  const selections = (name_override: string) => [{ node_key: key, name_override }]
  await api(`/api/node-groups/${p.gid}`, { selections: selections('One') }, 'PUT')
  await api('/api/node-groups', { profile_id: p.id, name: '第二组', selections: selections('Two') })
  const output = await (await p.sub()).text()
  const config = Bun.YAML.parse(output) as { 'proxy-groups': { name: string; proxies: string[] }[] }
  expect(config['proxy-groups']).toContainEqual(expect.objectContaining({ name: '香港: 备用', proxies: ['One'] }))
  expect(config['proxy-groups']).toContainEqual(expect.objectContaining({ name: '第二组', proxies: ['Two'] }))
  expect(output).toBe((await p.preview()).content)
})

test('失效成员使整个建组操作回滚，修正后同名重试成功', async () => {
  const { key } = await source(A)
  const { id } = await api('/api/profiles', { name: '订阅' })
  const create = (keys: string[]) => request('/api/node-groups', {
    profile_id: id, name: '新分组', selections: keys.map((node_key) => ({ node_key })),
  })
  expect((await create([key, 'missing'])).status).toBe(409)
  expect((await api('/api/node-groups')).groups).toHaveLength(0)
  expect((await api('/api/profiles')).profiles[0].revision).toBe(1)
  expect((await create([key])).status).toBe(201)
})

test('Surge 支持 VLESS REALITY+Vision；目标格式过滤掉所有节点时返回 422，预览保留原因', async () => {
  const vlessSrc = await source(VLESS.replace('&sid=', '&flow=xtls-rprx-vision&sid='))
  const pVless = await bind([vlessSrc.key])
  const surgeOk = await pVless.sub('surge')
  expect(surgeOk.status).toBe(200)
  const surgeText = await surgeOk.text()
  expect(surgeText).toContain('= vless,')
  expect(surgeText).toContain('flow=xtls-rprx-vision')
  expect(surgeText).toContain('reality-public-key=')

  const anytlsSrc = await source('anytls://pw@a.example.com:443#AnyTLS')
  const pAny = await bind([anytlsSrc.key])
  expect((await pAny.sub('surge')).status).toBe(422)
  expect((await pAny.preview('surge')).filtered).toHaveLength(1)

  const v2Vless = await pVless.sub('v2ray')
  expect(v2Vless.status).toBe(200)
  expect(Buffer.from(await v2Vless.text(), 'base64').toString('utf8')).toContain('vless://')

  const v2Any = await pAny.sub('v2ray')
  expect(v2Any.status).toBe(200)
  expect(Buffer.from(await v2Any.text(), 'base64').toString('utf8')).toContain('anytls://')

  const qxVless = await pVless.sub('quanx')
  expect(qxVless.status).toBe(200)
  const qxText = await qxVless.text()
  expect(qxText).toContain('vless=')
  expect(qxText).toContain('reality-base64-pubkey=PUBKEY')
  expect((await pAny.sub('quanx')).status).toBe(422)
  expect((await pAny.preview('quanx')).filtered).toHaveLength(1)

  const tsSrc = await source('tsubasa://ts-pass@ts.example.com:15300?look=quic&sni=www.cloudflare.com&hello=browser&ports=443,8443-8445#TsubasaNode')
  const pTs = await bind([tsSrc.key])
  const mihomoTs = await pTs.sub('mihomo')
  expect(mihomoTs.status).toBe(200)
  const tsYaml = await mihomoTs.text()
  expect(tsYaml).toContain('type: tsubasa')
  expect(tsYaml).toContain('password: ts-pass')
  expect(tsYaml).toContain('ports: "443,8443-8445"')
  expect(tsYaml).toContain('look: quic')
  expect(tsYaml).toContain('look-name: www.cloudflare.com')
  expect(tsYaml).toContain('hello: browser')
  for (const unsupported of ['singbox', 'v2ray', 'surge', 'loon', 'quanx']) {
    expect((await pTs.sub(unsupported)).status).toBe(422)
    expect((await pTs.preview(unsupported)).filtered).toHaveLength(1)
  }
})

test('批量停用可逆，恢复后仍保留组内设置', async () => {
  const remote = await source(A)
  const p = await bind([remote.key])
  const before = await (await p.sub()).text()
  const result = await api('/api/cleanup', { action: 'disable', node_keys: [remote.key] })
  expect(result).toMatchObject({ removed_bindings: 0, will_delete_nodes: 0 })
  expect(result.groups[0]).toMatchObject({ removed_members: 0, remaining_members: 1 })
  expect((await p.sub()).status).toBe(404)
  await api('/api/nodes/edit', { node_key: remote.key, status: 'active' })
  expect(await (await p.sub()).text()).toBe(before)
})

test('协议切换要求新凭据，手工清空可选字段后重新读取为空', async () => {
  const remote = await source(A)
  const edit = (patch: object) => request('/api/nodes/edit', { node_key: remote.key, ...patch })
  expect((await edit({ password: '' })).status).toBe(400)
  expect((await edit({ protocol: 'tuic', uuid: '11111111-1111-4111-8111-111111111111' })).status).toBe(400)
  expect((await edit({ protocol: 'http', username: 'example', password: 'secret' })).status).toBe(200)
  const [node] = await remote.nodes()
  expect(node.ir).toMatchObject({ username: 'example', password: 'secret' })
  await api('/api/nodes/edit', { node_key: node.node_key, username: '', password: '' })
  const [cleared] = await remote.nodes()
  expect(cleared.ir.username || '').toBe('')
  expect(cleared.ir.password || '').toBe('')
})

test('定时调度只刷新到期且启用的远端源，刷新后更新订阅产物', async () => {
  const due = await source(A)
  const fresh = await source(A)
  const disabled = await source(A)
  await api(disabled.path, { enabled: false }, 'PUT')
  await api('/api/sources', { kind: 'manual', name: '手工' })
  const p = await bind([due.key])
  await db.prepare('UPDATE sources SET last_refresh_at = ? WHERE id IN (?, ?)')
    .bind(Date.now() - 31 * 60_000, due.id, disabled.id).run()
  let calls = 0
  setOutboundHandler(() => {
    calls++
    return new Response(B)
  })
  await worker.scheduled({ cron: '0 */12 * * *' })
  expect(calls).toBe(1)
  expect((await fresh.nodes())[0].server).toBe('a.example.com')
  expect((await disabled.nodes())[0].server).toBe('a.example.com')
  const result = await p.sub()
  expect(await result.text()).toContain('b.example.com')
  expect(result.headers.get('x-subfuse-artifact')).toBe('HIT')
  await worker.scheduled({ cron: '0 */12 * * *' })
  expect(calls).toBe(1)
})

test('拒绝无效成员和不完整排序，保留已绑定的停用节点', async () => {
  const remote = await source(A)
  const p = await bind([remote.key])
  const groupPath = `/api/node-groups/${p.gid}`
  expect((await request(groupPath, { selections: [{}] }, 'PUT')).status).toBe(400)
  expect((await request('/api/node-groups/reorder', { profile_id: p.id, group_ids: [] }, 'PUT')).status).toBe(409)
  await api(remote.path, { enabled: false }, 'PUT')
  const selections = [{ node_key: remote.key, name_override: '保留' }]
  expect((await request('/api/node-groups', { profile_id: p.id, name: '新组', selections })).status).toBe(409)
  await api(groupPath, { selections: [] }, 'PUT')
  await api(groupPath, { selections }, 'PUT')
  expect((await p.sub()).status).toBe(404)
  expect((await request(groupPath, { selections: [{ node_key: 'missing' }] }, 'PUT')).status).toBe(409)
  await api(remote.path, { enabled: true }, 'PUT')
  expect(await (await p.sub()).text()).toContain('保留')
})

test('手工源可明确选择替换唯一同名的节点，未导入的其他节点不受影响', async () => {
  const another = 'trojan://pw@other.example.com:443#Other'
  const { source_id } = await api('/api/nodes/import', { content: `${A}\n${another}` })
  const { nodes } = await api('/api/nodes')
  const p = await bind(nodes.map((n: { node_key: string }) => n.node_key))
  for (const [content, host] of [[B, 'b.example.com'], [A, 'a.example.com']]) {
    await api('/api/nodes/import', { source_id, content, replace_same_name: true })
    const output = await (await p.sub()).text()
    expect(output).toContain(host)
    expect(output).toContain('other.example.com')
    expect((await api('/api/nodes?status=active')).nodes).toHaveLength(2)
  }
})
