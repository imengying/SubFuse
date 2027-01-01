/**
 * D1 参数上限规避与产物/短码辅助的纯逻辑单测。
 */
import { describe, expect, test } from 'bun:test'
import { chunked, placeholders, SQL_IN_CHUNK } from '../worker/sql'

describe('sql 分块', () => {
  test('空数组返回空块', () => {
    expect(chunked([])).toEqual([])
  })

  test('不超过一块时原样返回', () => {
    const items = Array.from({ length: SQL_IN_CHUNK }, (_, i) => i)
    expect(chunked(items)).toEqual([items])
  })

  test('超过一块时切分且不丢项', () => {
    const items = Array.from({ length: 500 }, (_, i) => `k${i}`)
    const parts = chunked(items)
    expect(parts.length).toBe(Math.ceil(500 / SQL_IN_CHUNK))
    expect(parts.every((p) => p.length <= SQL_IN_CHUNK)).toBe(true)
    expect(parts.flat()).toEqual(items)
  })

  test('默认块宽 < 100（给额外绑定参数留余量）', () => {
    expect(SQL_IN_CHUNK).toBeLessThan(100)
  })

  test('placeholders 与长度一致', () => {
    expect(placeholders(1)).toBe('?')
    expect(placeholders(3)).toBe('?,?,?')
    expect(placeholders(0)).toBe('')
  })
})
