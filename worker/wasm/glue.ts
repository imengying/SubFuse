/**
 * WASM 内核胶水层（`--target web` + 静态 `.wasm` 导入 + 顶层 `initSync({ module })`）。
 */
import type { ParsedNodeFromWasm } from '../db'
import wasmModule from './pkg/subfuse_bg.wasm'
import { initSync, parse_sources, render_profile, edit_node } from './pkg/subfuse.js'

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
    nodes: ParsedNodeFromWasm[]
    warnings: { code: string; message: string; line?: number }[]
    stats: { total: number; parsed: number; failed: number }
    format: string
  }[]
}

export interface RenderResponse {
  ok: boolean
  content_type: string
  content: string
  stats: { nodes: number }
  filtered: { node_key: string; name: string; protocol: string; reason: string }[]
  warnings: string[]
}

function call<T>(fn: (req: string) => string, payload: unknown): T {
  ensureInit()
  const raw = fn(JSON.stringify(payload))
  return JSON.parse(raw) as T
}

export function wasmParseSources(payload: unknown): ParseSourcesResponse {
  return call(parse_sources, payload)
}

export function wasmRenderProfile(payload: unknown): RenderResponse {
  return call(render_profile, payload)
}

export interface EditNodeResponse {
  ok: boolean
  error?: WasmError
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

export function wasmEditNode(payload: {
  source_id: number
  ir: unknown
  patch: Record<string, unknown>
  display_name?: string | null
  status?: string | null
}): EditNodeResponse {
  return call(edit_node, payload)
}
