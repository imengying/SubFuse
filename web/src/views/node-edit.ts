/**
 * 节点编辑对话框。
 *
 * 默认只显示「常用」字段（协议 / 地址 / 端口 / 凭据 / 显示名 / 状态）：
 * 折叠面板里的 TLS 与传输字段对绝大多数改地址的场景用不着，全铺开反而更吓人。
 *
 * 提交给 `/api/nodes/edit` 时只传用户动过的字段：后端按字段合并，
 * 不动的字段沿用库里原值 —— 也就不会因为前端没渲染某个字段而把它清空。
 */
import { el } from '../ui/dom'
import { field, note, openDialog, textInput } from '../ui/components'
import { apiErrorMessage, type ApiClient } from '../api'
import { toast } from '../ui/toast'
import { PROTOCOLS } from '../ui/format'
import type { NodeItem } from '../types'

export interface EditNodeResult {
  ok: boolean
  node_key: string
  previous_node_key: string
  rekeyed: boolean
  affected_profile_ids: number[]
}

interface EditPayload {
  node_key: string
  /** 换协议时项目要求清掉旧协议的凭据字段，避免残留 */
  clear_credentials?: string[]
  display_name?: string | null
  status?: string
  protocol?: string
  server?: string
  port?: number
  uuid?: string
  password?: string
  username?: string
  cipher?: string
  flow?: string
  obfs?: string
  obfs_password?: string
  sni?: string
  alpn?: string[]
  fingerprint?: string
  skip_cert_verify?: boolean
  tls?: boolean
  network?: string
  ws_path?: string
  ws_host?: string
  grpc_service_name?: string
  reality_public_key?: string
  reality_short_id?: string
}

/** 各协议用哪个字段当凭据 —— 也决定了编辑表单里那一栏怎么称呼 */
function credentialField(protocol: string): { key: 'uuid' | 'password' | 'username'; label: string } {
  if (protocol === 'vless' || protocol === 'vmess') return { key: 'uuid', label: 'UUID' }
  if (protocol === 'socks5' || protocol === 'http') return { key: 'username', label: '用户名' }
  return { key: 'password', label: '密码 / 凭据' }
}

export function openEditNode(api: ApiClient, node: NodeItem, onDone: (result: EditNodeResult) => void | Promise<void>): void {
  const ir = node.ir as Record<string, unknown>
  const tls = (ir.tls as Record<string, unknown> | undefined) ?? {}
  const transport = (ir.transport as Record<string, unknown> | undefined) ?? {}
  const irString = (key: string): string => (typeof ir[key] === 'string' ? (ir[key] as string) : '')

  // ---- 常用字段 ----
  const displayName = textInput(node.display_name ?? '')
  const protocolSelect = el(
    'select',
    { class: 'select' },
    ...PROTOCOLS.map((p) => el('option', { text: p, attrs: { value: p } })),
  ) as HTMLSelectElement
  protocolSelect.value = node.protocol
  const cred = credentialField(node.protocol)
  const credInput = textInput(irString(cred.key), cred.label)
  const server = textInput(node.server, 'example.com')
  const port = textInput(String(node.port))
  port.inputMode = 'numeric'
  const statusSelect = el(
    'select',
    { class: 'select' },
    el('option', { text: '活跃', attrs: { value: 'active' } }),
    el('option', { text: '已停用', attrs: { value: 'disabled' } }),
    el('option', { text: '已失效', attrs: { value: 'stale' } }),
  ) as HTMLSelectElement
  statusSelect.value = node.status

  // ---- TLS ----
  const tlsEnabled = el('input', { attrs: { type: 'checkbox' } }) as HTMLInputElement
  tlsEnabled.checked = tls.enabled === true
  const sni = textInput(typeof tls.sni === 'string' ? tls.sni : '')
  const fingerprint = textInput(typeof tls.fingerprint === 'string' ? tls.fingerprint : '', 'chrome / firefox / safari')
  const alpn = textInput(Array.isArray(tls.alpn) ? (tls.alpn as string[]).join(',') : '', 'h2,http/1.1')
  const skipCert = el('input', { attrs: { type: 'checkbox' } }) as HTMLInputElement
  skipCert.checked = tls.skip_cert_verify === true
  const realityPk = textInput(typeof tls.reality_public_key === 'string' ? tls.reality_public_key : '')
  const realitySid = textInput(typeof tls.reality_short_id === 'string' ? tls.reality_short_id : '')

  // ---- 传输 ----
  const networkSelect = el(
    'select',
    { class: 'select' },
    ...['tcp', 'ws', 'grpc', 'h2', 'http', 'xhttp'].map((n) => el('option', { text: n, attrs: { value: n } })),
  ) as HTMLSelectElement
  networkSelect.value = typeof transport.network === 'string' && transport.network ? transport.network : 'tcp'
  const wsPath = textInput(typeof transport.ws_path === 'string' ? transport.ws_path : '', '/path')
  const wsHost = textInput(typeof transport.ws_host === 'string' ? transport.ws_host : '', '伪装 Host')
  const grpcService = textInput(typeof transport.grpc_service_name === 'string' ? transport.grpc_service_name : '')

  const errorHost = el('div')
  const showError = (message: string): void => {
    errorHost.replaceChildren(note(message, 'danger', { alert: true }))
  }

  const credField = field({ label: cred.label }, credInput)
  const credFieldLabel = credField.querySelector('.label-text')

  // 协议改变时切换凭据栏的标签与取值（凭据字段名随协议不同）
  protocolSelect.addEventListener('change', () => {
    const next = credentialField(protocolSelect.value)
    if (credFieldLabel) credFieldLabel.textContent = next.label
    credInput.placeholder = next.label
    if (!credInput.value) credInput.value = irString(next.key)
  })

  /** 只收集「用户改过」的字段，没改的发 undefined 让后端沿用原值 */
  const collect = (): EditPayload => {
    const payload: EditPayload = { node_key: node.node_key }
    const nextProtocol = protocolSelect.value
    const nextCred = credentialField(nextProtocol)
    if (nextProtocol !== node.protocol) payload.protocol = nextProtocol
    if (server.value.trim() !== node.server) payload.server = server.value.trim()
    if (Number(port.value) !== node.port) payload.port = Number(port.value)
    if (nextCred.key !== cred.key) {
      // 换了协议：把旧协议的凭据字段清掉，否则 uuid 会残留在 trojan 节点里
      payload.clear_credentials = [cred.key]
      if (credInput.value.trim()) payload[nextCred.key] = credInput.value.trim()
    } else if (credInput.value.trim() !== irString(cred.key)) {
      if (credInput.value.trim()) payload[nextCred.key] = credInput.value.trim()
    }

    const nextDisplay = displayName.value.trim() || null
    if (nextDisplay !== (node.display_name ?? null)) payload.display_name = nextDisplay
    if (statusSelect.value !== node.status) payload.status = statusSelect.value

    if (tlsEnabled.checked !== (tls.enabled === true)) payload.tls = tlsEnabled.checked
    if (sni.value.trim() !== (typeof tls.sni === 'string' ? tls.sni : '')) payload.sni = sni.value.trim()
    if (fingerprint.value.trim() !== (typeof tls.fingerprint === 'string' ? tls.fingerprint : '')) {
      payload.fingerprint = fingerprint.value.trim()
    }
    const prevAlpn = Array.isArray(tls.alpn)
      ? (tls.alpn as string[]).map((v) => v.trim()).filter(Boolean)
      : []
    const nextAlpn = alpn.value
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
    if (nextAlpn.join(',') !== prevAlpn.join(',')) payload.alpn = nextAlpn
    if (skipCert.checked !== (tls.skip_cert_verify === true)) payload.skip_cert_verify = skipCert.checked
    if (realityPk.value.trim() !== (typeof tls.reality_public_key === 'string' ? tls.reality_public_key : '')) {
      payload.reality_public_key = realityPk.value.trim()
    }
    if (realitySid.value.trim() !== (typeof tls.reality_short_id === 'string' ? tls.reality_short_id : '')) {
      payload.reality_short_id = realitySid.value.trim()
    }

    const prevNetwork = typeof transport.network === 'string' && transport.network ? transport.network : 'tcp'
    if (networkSelect.value !== prevNetwork) payload.network = networkSelect.value
    if (wsPath.value.trim() !== (typeof transport.ws_path === 'string' ? transport.ws_path : '')) {
      payload.ws_path = wsPath.value.trim()
    }
    if (wsHost.value.trim() !== (typeof transport.ws_host === 'string' ? transport.ws_host : '')) {
      payload.ws_host = wsHost.value.trim()
    }
    if (grpcService.value.trim() !== (typeof transport.grpc_service_name === 'string' ? transport.grpc_service_name : '')) {
      payload.grpc_service_name = grpcService.value.trim()
    }
    return payload
  }

  const advancedBody = el(
    'div',
    { class: 'stack' },
    field({ label: 'TLS' }, el('label', { class: 'checkbox-row' }, tlsEnabled, el('span', { text: '启用 TLS' }))),
    field({ label: 'SNI', hint: '留空则使用服务器地址' }, sni),
    field({ label: '指纹', hint: 'uTLS 指纹，常见 chrome / firefox / safari' }, fingerprint),
    field({ label: 'ALPN', hint: '逗号分隔，如 h2,http/1.1' }, alpn),
    field({ label: '跳过证书校验' }, el('label', { class: 'checkbox-row' }, skipCert, el('span', { text: '不校验证书链（不安全，仅自签证书时用）' }))),
    field({ label: 'Reality 公钥' }, realityPk),
    field({ label: 'Reality Short ID' }, realitySid),
    field({ label: '传输网络' }, networkSelect),
    field({ label: 'WS 路径' }, wsPath),
    field({ label: 'WS Host' }, wsHost),
    field({ label: 'gRPC Service' }, grpcService),
  )
  const advancedDetails = el(
    'details',
    { class: 'details-fold' },
    el('summary', { text: '高级：TLS 与传输层' }),
    advancedBody,
  )

  openDialog({
    title: '编辑节点',
    description: '改动协议 / 地址 / 端口 / 凭据 / 传输层会让节点身份变化，绑定会自动迁移到新身份。',
    content: el(
      'div',
      { class: 'stack' },
      field({ label: '显示名', hint: '留空则用上游原名' }, displayName),
      field({ label: '协议' }, protocolSelect),
      field({ label: '服务器' }, server),
      field({ label: '端口' }, port),
      credField,
      field({ label: '状态' }, statusSelect),
      advancedDetails,
      el('p', { class: 'muted text-2xs', text: `${node.source_name ?? ''} · 节点 key ${node.node_key.slice(0, 12)}…` }),
      errorHost,
    ),
    actions: [
      { label: '取消', onClick: () => undefined },
      {
        label: '保存',
        variant: 'primary',
        onClick: async () => {
          errorHost.replaceChildren()
          const nextPort = Number(port.value)
          if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
            showError('端口必须在 1–65535 之间')
            throw new Error('validation')
          }
          if (!server.value.trim()) {
            showError('服务器地址不能为空')
            throw new Error('validation')
          }
          try {
            const result = await api.post<EditNodeResult>('/api/nodes/edit', collect())
            toast(
              result.rekeyed
                ? '已保存：节点身份已更新，订阅绑定已自动迁移'
                : '节点已保存',
              'success',
            )
            await onDone(result)
          } catch (err) {
            const message = apiErrorMessage(err)
            showError(message)
            throw new Error(message)
          }
        },
      },
    ],
  })
}
