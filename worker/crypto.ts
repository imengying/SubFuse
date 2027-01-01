/**
 * 静态加密：Worker 原生 WebCrypto
 * ============================================================================
 * - 主密钥来自 Worker Secret `MASTER_KEY`（64 hex 或 32B base64），支持逗号分隔多把轮换
 * - HKDF-SHA256 派生子密钥：static（数据列）/ session（会话 HMAC）/ token（Token 派生）
 * - AES-256-GCM：12B 随机 nonce + 16B tag，密文格式 `v1:<kid>:<base64url(nonce||ct||tag)>`
 * - AAD 绑定 `表名:列名:主键`，防跨行挪用密文
 * - 禁止手写密码学原语，全部走 crypto.subtle
 */

const encoder = new TextEncoder()

export interface KeyRing {
  /** 第一把用于加密，全部用于解密 */
  keys: { raw: Uint8Array }[]
}

export function parseMasterKeys(value: string | undefined): KeyRing {
  const parts = (value ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const keys: KeyRing['keys'] = []
  for (const part of parts) {
    const raw = decodeKeyMaterial(part)
    if (!raw || raw.length < 32) continue
    keys.push({ raw })
  }
  return { keys }
}

const kidCache = new WeakMap<KeyRing, Map<number, string>>()

/** 单向派生 key id（SHA-256 前 8 字节 hex），避免在密文前缀里暴露 MASTER_KEY 原字节 */
async function getKid(ring: KeyRing, index: number): Promise<string> {
  let perRing = kidCache.get(ring)
  if (!perRing) {
    perRing = new Map()
    kidCache.set(ring, perRing)
  }
  const cached = perRing.get(index)
  if (cached) return cached
  const root = ring.keys[index]
  if (!root) throw new Error('MASTER_KEY 未配置')
  const prefix = encoder.encode('subfuse:kid:v1:')
  const material = new Uint8Array(prefix.length + root.raw.length)
  material.set(prefix, 0)
  material.set(root.raw, prefix.length)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf(material)))
  const kid = [...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('')
  perRing.set(index, kid)
  return kid
}

function decodeKeyMaterial(text: string): Uint8Array | null {
  if (/^[0-9a-fA-F]{64}$/.test(text)) {
    const out = new Uint8Array(32)
    for (let i = 0; i < 32; i++) out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16)
    return out
  }
  try {
    const bin = atob(text)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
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

export function toBase64(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  crypto.getRandomValues(out)
  return out
}

export function randomToken(bytes = 24): string {
  return toBase64Url(randomBytes(bytes))
}

async function deriveKey(ring: KeyRing, index: number, purpose: string): Promise<CryptoKey> {
  const root = ring.keys[index]
  if (!root) throw new Error('MASTER_KEY 未配置')
  const base = await crypto.subtle.importKey('raw', buf(root.raw), 'HKDF', false, ['deriveKey'])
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

const derived = new WeakMap<KeyRing, Map<string, CryptoKey>>()

async function getKey(ring: KeyRing, index: number, purpose: string): Promise<CryptoKey> {
  let perRing = derived.get(ring)
  if (!perRing) {
    perRing = new Map()
    derived.set(ring, perRing)
  }
  const cacheKey = `${index}:${purpose}`
  let key = perRing.get(cacheKey)
  if (!key) {
    key = await deriveKey(ring, index, purpose)
    perRing.set(cacheKey, key)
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

export async function seal(ring: KeyRing, plaintext: string, ctx: SealContext): Promise<string> {
  if (ring.keys.length === 0) throw new Error('MASTER_KEY 未配置')
  const [key, kid] = await Promise.all([getKey(ring, 0, 'static'), getKid(ring, 0)])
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
  return `v1:${kid}:${toBase64Url(combined)}`
}

export async function open(ring: KeyRing, ciphertext: string, ctx: SealContext): Promise<string> {
  const parts = ciphertext.split(':')
  if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('密文格式无效')
  const [, kid, payload] = parts
  const kids = await Promise.all(ring.keys.map((_, i) => getKid(ring, i)))
  const index = kids.findIndex((k) => k === kid)
  if (index < 0) throw new Error('密文 key id 不匹配（MASTER_KEY 可能已轮换）')
  const bytes = fromBase64Url(payload)
  if (bytes.length < 12 + 16) throw new Error('密文长度无效')
  const nonce = bytes.slice(0, 12)
  const ct = bytes.slice(12)
  const key = await getKey(ring, index, 'static')
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buf(nonce), additionalData: aad(ctx) },
    key,
    buf(ct),
  )
  return new TextDecoder().decode(pt)
}

/** 对字符串做 SHA-256（用于 token_hash / access_key_hash / 恒定时间比较前的归一） */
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

/** 会话 / Token 的 HMAC-SHA256 签名（Worker 用 WebCrypto） */
export async function hmacHex(ring: KeyRing, purpose: string, message: string): Promise<string> {
  const root = ring.keys[0]
  if (!root) throw new Error('MASTER_KEY 未配置')
  const base = await crypto.subtle.importKey('raw', buf(root.raw), 'HKDF', false, ['deriveKey'])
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
