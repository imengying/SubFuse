/**
 * WASM 内核胶水层
 * ============================================================================
 * 必须走 `--target web` 产物 + 静态 `.wasm` 导入 + 顶层 `initSync({ module })`：
 * 在 workerd 下，`.wasm` 模块导入值是 `WebAssembly.Module`，不是带导出的实例对象，
 * bundler 目标的胶水会报 `wasm.__wbindgen_start is not a function`。
 *
 * 导出均为「整批 JSON 一进一出」，禁止逐节点调用（`edit_node` 是编辑单个节点时的例外，
 * 只在管理 API 里调用一次）。
 */
import wasmModule from './pkg/subfuse_bg.wasm'
import { initSync, parse_sources, plan_profile, render_profile, age_encrypt, edit_node } from './pkg/subfuse.js'

let initialized = false

function ensureInit(): void {
  if (initialized) return
  initSync({ module: wasmModule })
  initialized = true
}

export interface WasmError {
  code: string
  message: string
}

export interface ParseSourcesResponse {
  ok: boolean
  error?: WasmError
  results: {
    source_id: number
    nodes: unknown[]
    warnings: { code: string; message: string; line?: number }[]
    stats: { total: number; parsed: number; failed: number }
    format: string
  }[]
}

export interface PlanResponse {
  ok: boolean
  nodes: { node_key: string; name: string; ir: unknown }[]
  groups: { name: string; type: string; proxies: string[]; fallback_used: boolean }[]
  filtered: { node_key: string; name: string; protocol: string; reason: string }[]
  warnings: string[]
}

export interface RenderResponse {
  ok: boolean
  content_type: string
  content: string
  stats: { nodes: number; groups: number }
  filtered: { node_key: string; name: string; protocol: string; reason: string }[]
  warnings: string[]
}

export interface AgeResponse {
  ok: boolean
  error?: WasmError
  ciphertext?: string
  encoding?: string
}

function call<T>(fn: (req: string) => string, payload: unknown): T {
  ensureInit()
  const raw = fn(JSON.stringify(payload))
  return JSON.parse(raw) as T
}

export function wasmParseSources(payload: unknown): ParseSourcesResponse {
  return call(parse_sources, payload)
}

export function wasmPlanProfile(payload: unknown): PlanResponse {
  return call(plan_profile, payload)
}

export function wasmRenderProfile(payload: unknown): RenderResponse {
  return call(render_profile, payload)
}

export function wasmAgeEncrypt(payload: unknown): AgeResponse {
  return call(age_encrypt, payload)
}

export interface EditNodeResponse {
  ok: boolean
  error?: WasmError
  /** 合并补丁后的完整节点 IR（含重算身份前的规范化字段） */
  ir?: Record<string, unknown>
  identity?: {
    node_key: string
    credential_id: string
    transport_identity: string
    content_hash: string
    protocol: string
    server: string
    port: number
    origin_name: string
  }
  display_name?: string | null
  status?: string | null
  display_name_changed?: boolean
  status_changed?: boolean
}

/**
 * 节点编辑：补丁合并 + 校验 + 身份重算，规则全在 Rust（`src/edit.rs`）。
 * TS 侧只负责解密现有 IR、把结果写回库。
 */
export function wasmEditNode(payload: {
  source_id: number
  ir: unknown
  patch: Record<string, unknown>
  display_name?: string | null
  status?: string | null
}): EditNodeResponse {
  return call(edit_node, payload)
}
