/**
 * 协议白名单一致性：TS 侧的 PROTOCOLS 必须与 Rust 的 KNOWN_PROTOCOLS 完全一致。
 * 两边各写一份是早期就有的坑：前端下拉能选、后端解析不了，或者反过来。
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROTOCOLS } from '../web/src/ui/format'

const root = join(import.meta.dirname, '..')

describe('协议白名单', () => {
  test('TS 的 PROTOCOLS 与 Rust KNOWN_PROTOCOLS 一致', () => {
    const rust = readFileSync(join(root, 'src/ir.rs'), 'utf8')
    const block = rust.match(/pub const KNOWN_PROTOCOLS: &\[&str\] = &\[([\s\S]*?)\];/)
    expect(block).not.toBeNull()
    const rustProtocols = [...(block?.[1] ?? '').matchAll(/"([a-z0-9]+)"/g)].map((m) => m[1] ?? '')
    expect(rustProtocols.length).toBeGreaterThan(0)
    expect([...(PROTOCOLS as readonly string[])]).toEqual(rustProtocols)
  })

  test('协议不重复', () => {
    expect(new Set(PROTOCOLS).size).toBe(PROTOCOLS.length)
  })
})
