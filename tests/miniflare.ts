/**
 * Miniflare 集成测试夹具：真实 D1 + 真实打包产物（含 WASM）+ 出站拦截。
 * 打包产物来自 `bun run build:worker`（scripts/build-worker.sh）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { Miniflare, Response as WorkerResponse, type Request as MiniflareRequest } from 'miniflare'

export interface TestCredentials {
  MASTER_KEY: string
  ADMIN_USERNAME: string
  ADMIN_PASSWORD: string
}

export type OutboundHandler = (request: MiniflareRequest) => Promise<Response> | Response

let outbound: OutboundHandler = async () => new Response('unhandled outbound', { status: 500 })

export function setOutboundHandler(handler: OutboundHandler): void {
  outbound = handler
}

export function resetOutboundHandler(): void {
  outbound = async () => new Response('unhandled outbound', { status: 500 })
}

export function createTestWorker(credentials: TestCredentials): Miniflare {
  const root = resolve(import.meta.dirname, '../build/worker')
  const files = readdirSync(root)
  const wasmFile = files.find((f) => f.endsWith('.wasm'))
  if (!wasmFile) throw new Error('build/worker 下找不到 .wasm，先执行 bun run build:worker')

  return new Miniflare({
    workers: [
      {
        config: {
          name: 'subfuse',
          compatibilityDate: '2026-10-01',
          compatibilityFlags: ['no_nodejs_global_timers', 'global_fetch_strictly_public'],
          manifest: {
            mainModule: 'index.js',
            modulesRoot: root,
            modules: {
              'index.js': { type: 'esm', contents: readFileSync(resolve(root, 'index.js'), 'utf8') },
              [wasmFile]: { type: 'wasm', contents: new Uint8Array(readFileSync(resolve(root, wasmFile))) },
            },
          },
          env: {
            DB: { type: 'd1', id: 'subfuse-test' },
            // 用 fetcher 模拟静态资源绑定：从 web/dist 读取真实构建产物，验证 ASSETS 路由与回退
            ASSETS: {
              type: 'fetcher',
              handler: async (request) => {
                const res = serveAsset(request)
                return new WorkerResponse(await res.arrayBuffer(), {
                  status: res.status,
                  headers: Object.fromEntries(res.headers),
                })
              },
            },
            MASTER_KEY: { type: 'text', value: credentials.MASTER_KEY },
            ADMIN_USERNAME: { type: 'text', value: credentials.ADMIN_USERNAME },
            ADMIN_PASSWORD: { type: 'text', value: credentials.ADMIN_PASSWORD },
          },
        },
        dev: {
          outboundService: {
            type: 'fetcher',
            async handler(request) {
              const response = await outbound(request)
              return new WorkerResponse(await response.arrayBuffer(), {
                status: response.status,
                headers: Object.fromEntries(response.headers),
              })
            },
          },
        },
      },
    ],
  })
}

const ASSETS_DIR = resolve(import.meta.dirname, '../web/dist')

/** 极简静态资源服务：命中文件直接返回，未命中按 SPA 规则回退到 index.html */
function serveAsset(request: { url: string }): Response {
  const url = new URL(request.url)
  const pathname = decodeURIComponent(url.pathname)
  const candidate = resolve(ASSETS_DIR, `.${pathname}`)
  // 防目录穿越
  if (!candidate.startsWith(ASSETS_DIR)) return new Response('forbidden', { status: 403 })
  let file = candidate
  try {
    const stat = statSync(file)
    if (stat.isDirectory()) file = resolve(file, 'index.html')
  } catch {
    file = resolve(ASSETS_DIR, 'index.html')
  }
  try {
    const body = readFileSync(file)
    const ext = file.slice(file.lastIndexOf('.'))
    const type =
      ext === '.html'
        ? 'text/html; charset=utf-8'
        : ext === '.js'
          ? 'text/javascript; charset=utf-8'
          : ext === '.css'
            ? 'text/css; charset=utf-8'
            : ext === '.svg'
              ? 'image/svg+xml'
              : 'application/octet-stream'
    return new Response(body, { status: 200, headers: { 'content-type': type } })
  } catch {
    return new Response('not found', { status: 404 })
  }
}

/** 把迁移文件按语句切分（忽略 `--` 注释行）后逐条执行。 */
export function splitSql(sql: string): string[] {
  const cleaned = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
  return cleaned
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}
