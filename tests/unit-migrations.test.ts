/**
 * 迁移结构守护：
 *   1. 迁移文件按序号命名，且被集成测试与 wrangler 一致的应用方式覆盖
 *   2. 迁移里创建的表必须至少有代码引用（避免留下「建了但从未用」的空表）
 *   3. 被显式 DROP 的表不能再出现在后续迁移里
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const migrationsDir = join(root, 'migrations')
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort()

function allSource(): string {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (path.endsWith('.ts') || path.endsWith('.tsx')) out.push(readFileSync(path, 'utf8'))
    }
  }
  walk(join(root, 'worker'))
  walk(join(root, 'web/src'))
  return out.join('\n')
}

describe('迁移结构', () => {
  test('文件按序号连续命名', () => {
    files.forEach((file, index) => {
      expect(file.startsWith(String(index + 1).padStart(4, '0'))).toBe(true)
    })
  })

  test('每张表都有代码引用（除了已被 DROP 的）', () => {
    const source = allSource()
    const dropped = new Set<string>()
    for (const file of files) {
      const sql = readFileSync(join(migrationsDir, file), 'utf8')
      for (const m of sql.matchAll(/DROP TABLE IF EXISTS (\w+)/g)) dropped.add(m[1] ?? '')
    }

    const created: { name: string; file: string }[] = []
    for (const file of files) {
      const sql = readFileSync(join(migrationsDir, file), 'utf8')
      for (const m of sql.matchAll(/CREATE TABLE (\w+)/g)) {
        const name = m[1] ?? ''
        if (dropped.has(name)) continue
        created.push({ name, file })
      }
    }
    const unused = created.filter((t) => !source.includes(t.name))
    expect(unused).toEqual([])
  })

  test('新迁移不能重新创建已 DROP 的表', () => {
    const dropped = new Set<string>()
    const recreated: string[] = []
    for (const file of files) {
      const sql = readFileSync(join(migrationsDir, file), 'utf8')
      for (const m of sql.matchAll(/CREATE TABLE (\w+)/g)) {
        if (dropped.has(m[1] ?? '')) recreated.push(m[1] ?? '')
      }
      for (const m of sql.matchAll(/DROP TABLE IF EXISTS (\w+)/g)) dropped.add(m[1] ?? '')
    }
    expect(recreated).toEqual([])
  })
})
