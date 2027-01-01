/**
 * 静态加密：Worker 原生 WebCrypto
 * ============================================================================
 * - 主密钥来自 Worker Secret `MASTER_KEY`（openssl rand -hex 32 生成的 64 位十六进制字符）
 * - HKDF-SHA256 派生子密钥：static（数据列）/ session（会话 HMAC）
 * - AES-256-GCM：12B 随机 nonce + 16B tag，密文格式 `v1:<base64url(nonce||ct||tag)>`
 * - AAD 绑定 `表名:列名:主键`，防跨行挪用密文
 * - 禁止手写密码学原语，全部走 crypto.subtle
 */

const encoder = new TextEncoder()

export interface MasterKey {
  raw: Uint8Array
}

export function parseMasterKey(value: string | undefined): MasterKey | null {
  const text = (value ?? '').trim()
  if (!/^[0-9a-fA-F]{64}$/.test(text)) return null
  const raw = new Uint8Array(32)
  for (let i = 0; i < 32; i++) raw[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16)
  return { raw }
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/')
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  crypto.getRandomValues(out)
  return out
}

export function randomToken(bytes = 24): string {
  return toBase64Url(randomBytes(bytes))
}

async function deriveKey(masterKey: MasterKey, purpose: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', buf(masterKey.raw), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: buf(encoder.encode('subfuse:v1')),
      info: buf(encoder.encode(purpose)),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

const derived = new WeakMap<MasterKey, Map<string, CryptoKey>>()

async function getKey(masterKey: MasterKey, purpose: string): Promise<CryptoKey> {
  let perKey = derived.get(masterKey)
  if (!perKey) {
    perKey = new Map()
    derived.set(masterKey, perKey)
  }
  let key = perKey.get(purpose)
  if (!key) {
    key = await deriveKey(masterKey, purpose)
    perKey.set(purpose, key)
  }
  return key
}

export interface SealContext {
  table: string
  column: string
  key: string
}

function aad(ctx: SealContext): Uint8Array<ArrayBuffer> {
  return buf(encoder.encode(`${ctx.table}:${ctx.column}:${ctx.key}`))
}

/** 把任意 Uint8Array 视图复制成独立的 ArrayBuffer-backed 视图，满足 strict BufferSource 类型 */
function buf(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.byteLength)
  out.set(bytes)
  return out
}

export async function seal(masterKey: MasterKey, plaintext: string, ctx: SealContext): Promise<string> {
  const key = await getKey(masterKey, 'static')
  const nonce = buf(randomBytes(12))
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: buf(nonce), additionalData: aad(ctx) },
      key,
      buf(encoder.encode(plaintext)),
    ),
  )
  const combined = new Uint8Array(nonce.length + ct.length)
  combined.set(nonce, 0)
  combined.set(ct, nonce.length)
  return `v1:${toBase64Url(combined)}`
}

export async function open(masterKey: MasterKey, ciphertext: string, ctx: SealContext): Promise<string> {
  const parts = ciphertext.split(':')
  if (parts.length !== 2 || parts[0] !== 'v1') throw new Error('密文格式无效')
  const bytes = fromBase64Url(parts[1])
  if (bytes.length < 12 + 16) throw new Error('密文长度无效')
  const nonce = bytes.slice(0, 12)
  const ct = bytes.slice(12)
  const key = await getKey(masterKey, 'static')
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buf(nonce), additionalData: aad(ctx) },
    key,
    buf(ct),
  )
  return new TextDecoder().decode(pt)
}

/** 对字符串做 SHA-256（用于 token_hash / 恒定时间比较前的归一） */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf(encoder.encode(text)))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 恒定时间字符串比较：各自 SHA-256 归一到 32 字节后再逐字节异或（无长度侧信道） */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', buf(encoder.encode(a))),
    crypto.subtle.digest('SHA-256', buf(encoder.encode(b))),
  ])
  const ba = new Uint8Array(da)
  const bb = new Uint8Array(db)
  let diff = 0
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i]
  return diff === 0
}

/** 会话的 HMAC-SHA256 签名（Worker 用 WebCrypto） */
export async function hmacHex(masterKey: MasterKey, purpose: string, message: string): Promise<string> {
  const base = await crypto.subtle.importKey('raw', buf(masterKey.raw), 'HKDF', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: buf(encoder.encode('subfuse:v1')),
      info: buf(encoder.encode(purpose)),
    },
    base,
    { name: 'HMAC', length: 256, hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, buf(encoder.encode(message)))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
