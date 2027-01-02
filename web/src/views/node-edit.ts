/**
 * 节点编辑对话框：紧凑双/三列栅格，默认状态零滚动，高级 TLS 与传输层按需展开。
 */
import { el } from '../ui/dom'
import { field, note, openDialog, switchField, textInput } from '../ui/components'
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

const credentialLabels = {
  username: '用户名', password: '密码', uuid: 'UUID', cipher: '加密方式', flow: 'Flow',
  obfs: '混淆方式', obfs_password: '混淆密码', ports: '多端口', look: '外观伪装', look_name: '伪装域名',
  private_key: '私钥', public_key: '公钥',
  preshared_key: '预共享密钥', local_address_v4: '本地 IPv4', local_address_v6: '本地 IPv6',
}
type Credential = keyof typeof credentialLabels
const credentials: Record<typeof PROTOCOLS[number], Credential[]> = {
  vless: ['uuid', 'flow'], vmess: ['uuid', 'cipher'], trojan: ['password'],
  ss: ['cipher', 'password'], hysteria2: ['password', 'obfs', 'obfs_password'],
  tuic: ['uuid', 'password'], anytls: ['password'],
  tsubasa: ['password', 'ports', 'look', 'look_name'],
  socks5: ['username', 'password'], http: ['username', 'password'],
  wireguard: ['private_key', 'public_key', 'preshared_key', 'local_address_v4', 'local_address_v6'],
}

interface EditPayload extends Partial<Record<Credential, string>> {
  node_key: string
  display_name?: string | null
  status?: string
  protocol?: string
  server?: string
  port?: number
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

export function openEditNode(api: ApiClient, node: NodeItem, onDone: (result: EditNodeResult) => void | Promise<void>): void {
  const ir = node.ir as Record<string, unknown>
  const tls = (ir.tls as Record<string, unknown> | undefined) ?? {}
  const transport = (ir.transport as Record<string, unknown> | undefined) ?? {}
  const tsubasa = (ir.tsubasa as Record<string, unknown> | undefined) ?? {}
  const irString = (key: string): string => {
    if (key === 'look' || key === 'look_name') return typeof tsubasa[key] === 'string' ? (tsubasa[key] as string) : ''
    return typeof ir[key] === 'string' ? (ir[key] as string) : ''
  }

  // ---- 基础字段 ----
  const displayName = textInput(node.display_name ?? '', node.name)
  const statusSelect = el(
    'select',
    { class: 'select' },
    el('option', { text: '活跃', attrs: { value: 'active' } }),
    el('option', { text: '已停用', attrs: { value: 'disabled' } }),
    el('option', { text: '已失效', attrs: { value: 'stale' } }),
  ) as HTMLSelectElement
  statusSelect.value = node.status

  const protocolSelect = el(
    'select',
    { class: 'select' },
    ...PROTOCOLS.map((p) => el('option', { text: p, attrs: { value: p } })),
  ) as HTMLSelectElement
  protocolSelect.value = node.protocol

  const server = textInput(node.server, 'example.com')
  server.classList.add('mono')
  const port = textInput(String(node.port), '443')
  port.inputMode = 'numeric'
  port.classList.add('mono')

  // ---- 高级：TLS 与传输 ----
  let tlsEnabledVal = tls.enabled === true
  let skipCertVal = tls.skip_cert_verify === true
  const tlsSwitch = switchField('启用 TLS', tlsEnabledVal, (v) => {
    tlsEnabledVal = v
  })
  const skipCertSwitch = switchField('跳过证书校验', skipCertVal, (v) => {
    skipCertVal = v
  })

  const sni = textInput(typeof tls.sni === 'string' ? tls.sni : '', '默认跟随服务器')
  const fingerprint = textInput(typeof tls.fingerprint === 'string' ? tls.fingerprint : '', 'chrome / firefox')
  const alpn = textInput(Array.isArray(tls.alpn) ? (tls.alpn as string[]).join(',') : '', 'h2,http/1.1')
  const realityPk = textInput(typeof tls.reality_public_key === 'string' ? tls.reality_public_key : '', 'Public Key')
  realityPk.classList.add('mono')
  const realitySid = textInput(typeof tls.reality_short_id === 'string' ? tls.reality_short_id : '', 'Short ID')
  realitySid.classList.add('mono')

  const networkSelect = el(
    'select',
    { class: 'select' },
    ...['tcp', 'ws', 'grpc', 'h2', 'http', 'xhttp'].map((n) => el('option', { text: n, attrs: { value: n } })),
  ) as HTMLSelectElement
  networkSelect.value = typeof transport.network === 'string' && transport.network ? transport.network : 'tcp'
  const wsPath = textInput(typeof transport.ws_path === 'string' ? transport.ws_path : '', '/path')
  const wsHost = textInput(typeof transport.ws_host === 'string' ? transport.ws_host : '', '伪装 Host')
  const grpcService = textInput(typeof transport.grpc_service_name === 'string' ? transport.grpc_service_name : '', 'Service Name')

  const errorHost = el('div')
  const showError = (message: string): void => {
    errorHost.replaceChildren(note(message, 'danger', { alert: true }))
  }

  const credField = el('div')
  const inputs = new Map<Credential, HTMLInputElement>()
  const renderCredentials = () => {
    inputs.clear()
    errorHost.replaceChildren()
    const protocol = protocolSelect.value as typeof PROTOCOLS[number]
    const fields = credentials[protocol]
    credField.className = fields.length > 1 ? 'form-grid form-grid-2' : 'form-grid'
    credField.replaceChildren(...fields.map((key) => {
      const optional = ['http', 'socks5'].includes(protocol) ||
        ['flow', 'obfs', 'obfs_password', 'ports', 'look', 'look_name', 'preshared_key'].includes(key) || (key === 'cipher' && protocol === 'vmess')
      const initial = protocol === node.protocol ? irString(key) : ''
      const input = textInput(initial, optional ? '可选' : credentialLabels[key])
      input.required = !optional && !key.startsWith('local_address')
      input.classList.add('mono')
      input.autocomplete = 'off'
      inputs.set(key, input)
      return field({ label: credentialLabels[key] }, input)
    }))
  }
  protocolSelect.addEventListener('change', renderCredentials)
  renderCredentials()

  const collect = (): EditPayload => {
    const payload: EditPayload = { node_key: node.node_key }
    const nextProtocol = protocolSelect.value
    if (nextProtocol !== node.protocol) payload.protocol = nextProtocol
    if (server.value.trim() !== node.server) payload.server = server.value.trim()
    if (Number(port.value) !== node.port) payload.port = Number(port.value)
    for (const [key, input] of inputs) {
      const value = input.value.trim()
      if (nextProtocol !== node.protocol || value !== irString(key)) payload[key] = value
    }

    const nextDisplay = displayName.value.trim() || null
    if (nextDisplay !== (node.display_name ?? null)) payload.display_name = nextDisplay
    if (statusSelect.value !== node.status) payload.status = statusSelect.value

    if (tlsEnabledVal !== (tls.enabled === true)) payload.tls = tlsEnabledVal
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
    if (skipCertVal !== (tls.skip_cert_verify === true)) payload.skip_cert_verify = skipCertVal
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
    { class: 'stack-sm' },
    el('div', { class: 'node-edit-switches' }, tlsSwitch, skipCertSwitch),
    el('div', { class: 'form-grid form-grid-2' }, field({ label: 'SNI' }, sni), field({ label: 'uTLS 指纹' }, fingerprint)),
    el('div', { class: 'form-grid form-grid-2' }, field({ label: 'ALPN' }, alpn), field({ label: '传输网络' }, networkSelect)),
    el(
      'div',
      { class: 'form-grid form-grid-2' },
      field({ label: 'Reality 公钥' }, realityPk),
      field({ label: 'Reality Short ID' }, realitySid),
    ),
    el('div', { class: 'form-grid form-grid-2' }, field({ label: 'WS 路径' }, wsPath), field({ label: 'WS Host' }, wsHost)),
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
    dialogClass: 'dialog-node-edit',
    content: el(
      'div',
      { class: 'stack-sm' },
      el(
        'div',
        { class: 'node-edit-row-top' },
        field({ label: '显示名' }, displayName),
        field({ label: '状态' }, statusSelect),
      ),
      el(
        'div',
        { class: 'node-edit-row-addr' },
        field({ label: '协议' }, protocolSelect),
        field({ label: '服务器' }, server),
        field({ label: '端口' }, port),
      ),
      credField,
      advancedDetails,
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
            return false
          }
          if (!server.value.trim()) {
            showError('服务器地址不能为空')
            return false
          }
          for (const [key, input] of inputs) {
            if (input.required && !input.value.trim()) {
              showError(`${credentialLabels[key]}不能为空`)
              input.focus()
              return false
            }
          }
          if (protocolSelect.value === 'wireguard' &&
              !inputs.get('local_address_v4')?.value.trim() && !inputs.get('local_address_v6')?.value.trim()) {
            showError('请填写本地 IPv4 或 IPv6 地址')
            return false
          }
          try {
            const result = await api.post<EditNodeResult>('/api/nodes/edit', collect())
            toast(
              result.rekeyed ? '已保存，节点绑定已同步迁移' : '节点已保存',
              'success',
            )
            await onDone(result)
          } catch (err) {
            const message = apiErrorMessage(err)
            showError(message)
            return false
          }
        },
      },
    ],
  })
}
