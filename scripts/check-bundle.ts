/**
 * 包体积闸门
 * ============================================================================
 * Cloudflare Workers Free 档红线：总包 3 MiB gzip、CPU 10ms。
 * 这里锁三项（超限直接失败）：
 *   1. worker/wasm/pkg/subfuse_bg.wasm  gzip 后 ≤ WASM_GZIP_MAX_BYTES（目标 < 600 KB 红线）
 *   2. web/dist 首屏 JS gzip 后 ≤ WEB_FIRST_SCREEN_MAX_BYTES
 *   3. build/worker（wrangler 打包目录）总大小 gzip 估算 ≤ WORKER_BUNDLE_MAX_BYTES
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const WASM_GZIP_MAX_BYTES = 600 * 1024
const WEB_FIRST_SCREEN_MAX_BYTES = 120 * 1024
const WORKER_BUNDLE_MAX_BYTES = 2 * 1024 * 1024

const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`
const failures: string[] = []
const report = (label: string, bytes: number, max: number) => {
  const pass = bytes <= max
  console.log(`${pass ? '✔' : '✘'} ${label}：${kib(bytes)} / 上限 ${kib(max)}`)
  if (!pass) failures.push(label)
}

// 1. WASM
const wasmPath = 'worker/wasm/pkg/subfuse_bg.wasm'
if (!existsSync(wasmPath)) {
  console.error(`✘ 找不到 WASM 产物 ${wasmPath}，先执行 bun run build:wasm`)
  process.exit(1)
}
const wasm = readFileSync(wasmPath)
report('WASM gzip 体积', gzipSync(wasm, { level: 9 }).byteLength, WASM_GZIP_MAX_BYTES)

// 2. 首屏 JS
const indexHtml = 'web/dist/index.html'
if (existsSync(indexHtml)) {
  const html = readFileSync(indexHtml, 'utf8')
  const srcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]).filter(Boolean)
  let total = 0
  for (const src of srcs) {
    if (!src.startsWith('/')) continue
    const file = join('web/dist', src)
    if (!existsSync(file)) continue
    const gz = gzipSync(readFileSync(file), { level: 9 }).byteLength
    total += gz
    console.log(`  ${src}  ${kib(gz)}`)
  }
  report('首屏 JS gzip', total, WEB_FIRST_SCREEN_MAX_BYTES)
}

// 3. Worker 打包目录（wrangler 产物，估算上传体积）
const bundleDir = 'build/worker'
if (existsSync(bundleDir)) {
  const size = readdirSync(bundleDir).reduce((sum, name) => {
    if (name.endsWith('.map') || name === 'README.md') return sum
    return sum + statSync(join(bundleDir, name)).size
  }, 0)
  report('Worker 包体（未压缩）', size, WORKER_BUNDLE_MAX_BYTES)
}

if (failures.length > 0) {
  console.error(`\n包体积超限：${failures.join('、')}`)
  process.exit(1)
}
console.log('\n包体积校验通过')
