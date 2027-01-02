#!/usr/bin/env bun
/**
 * 检查构建产物，随后建库、迁移与发布，并在发布后提示未配置的运行时密钥。
 * ============================================================================
 * `bun run deploy` 执行本脚本，也是 Cloudflare 控制台的 Deploy command。
 *
 * 三步均可重复执行：
 *   1. 创建 D1 数据库 `subfuse`，已存在则跳过
 *   2. 应用 migrations/ 下未执行的 SQL（D1 按文件名记录）
 *   3. wrangler deploy
 *
 * 参数：
 *   --skip-migrate 跳过远程 D1 迁移
 *   --dry-run      只做本地 dry-run 校验，不连接或修改云端资源
 *
 * wrangler.toml 不写 database_id，由 wrangler 按 database_name 解析绑定；
 * 运行时密钥（MASTER_KEY / ADMIN_USERNAME / ADMIN_PASSWORD）支持部署后再到
 * Cloudflare 控制台 Settings → Variables and Secrets 中添加，不阻断首次发布。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const DATABASE = 'subfuse'
const REQUIRED_SECRETS = ['MASTER_KEY', 'ADMIN_USERNAME', 'ADMIN_PASSWORD'] as const
const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const skipMigrate = args.has('--skip-migrate')

const log = (msg: string) => console.log(`\n\x1b[1;34m==> ${msg}\x1b[0m`)

function run(wranglerArgs: string[], capture = false) {
  const result = spawnSync('bun', ['x', 'wrangler', ...wranglerArgs], {
    encoding: 'utf8',
    stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
  })
  if (result.error) throw result.error
  const stdout = result.stdout ?? ''
  return { ok: result.status === 0, stdout, out: stdout + (result.stderr ?? '') }
}

/**
 * 确保 D1 存在。直接 `d1 create --no-update-config` 并按输出判断，幂等且不改动 wrangler.toml。
 */
function ensureDatabase(): void {
  log(`确保 D1 数据库 ${DATABASE} 存在`)
  const created = run(['d1', 'create', DATABASE, '--no-update-config'], true)
  if (created.ok) {
    console.log('    创建成功')
    return
  }
  if (/already exists|已存在|已经存在|duplicate/i.test(created.out)) {
    console.log('    已存在，继续')
    return
  }
  if (/CLOUDFLARE_API_TOKEN|not authenticated|wrangler login/i.test(created.out)) {
    console.error(created.out.trim())
    throw new Error(
      '缺少 Cloudflare 凭证。连接 GitHub 部署时 Cloudflare 会自动注入；' +
        '本地执行请先 `bunx wrangler login` 或设置 CLOUDFLARE_API_TOKEN。',
    )
  }
  console.error(created.out.trim())
  throw new Error('创建 D1 数据库失败，请检查 API Token 的 D1 编辑权限')
}

function migrate(): void {
  log('应用数据库迁移')
  if (!run(['d1', 'migrations', 'apply', 'DB', '--remote']).ok) {
    throw new Error('应用数据库迁移失败')
  }
}

function deploy(): void {
  log('发布 Worker')
  if (!run(['deploy']).ok) throw new Error('wrangler deploy 失败')
}

/** 部署后检查并提示缺失的运行时 Secret，绝不阻断首次发布。 */
function remindRuntimeSettings(): void {
  const result = run(['secret', 'list', '--format', 'json'], true)
  let missing: string[] = [...REQUIRED_SECRETS]
  let verified = false
  if (result.ok) {
    try {
      const configured = JSON.parse(result.stdout) as { name?: string }[]
      if (Array.isArray(configured)) {
        verified = true
        missing = REQUIRED_SECRETS.filter((key) => !configured.some(({ name }) => name === key))
      }
    } catch {
      // 输出格式异常时退回通用提示
    }
  }
  if (verified && missing.length === 0) return

  const descriptions: Record<(typeof REQUIRED_SECRETS)[number], string> = {
    MASTER_KEY: 'openssl rand -hex 32（64 位十六进制密钥，用于加密凭据并签名会话，务必备份）',
    ADMIN_USERNAME: '管理端登录用户名',
    ADMIN_PASSWORD: '管理端登录密码',
  }
  const heading = verified
    ? `检测到尚未配置的运行时 Secret（${missing.join('、')}）`
    : '请确认已在 Worker 中配置以下运行时 Secret'
  console.log(
    [
      '',
      `\x1b[1;33m${heading}\x1b[0m`,
      '前往 Cloudflare 控制台 → Settings → Variables and Secrets（类型选 Secret）：',
      '',
      ...missing.map((key) => `  ${key.padEnd(16)} ${descriptions[key as (typeof REQUIRED_SECRETS)[number]]}`),
      '',
      '站点名称与 Cloudflare Turnstile 人机验证可在网页「设置」中维护。',
    ].join('\n'),
  )
}

export function deployWorker(): void {
  for (const file of ['worker/wasm/pkg/subfuse_bg.wasm', 'build/worker/index.js', 'web/dist/index.html']) {
    if (!existsSync(file)) throw new Error(`缺少构建产物 ${file}，请先运行 bun run build`)
  }
  if (dryRun) {
    log('发布前校验（dry-run）')
    if (!run(['deploy', '--dry-run']).ok) throw new Error('wrangler deploy --dry-run 失败')
    log('校验通过（未发布）')
    return
  }
  ensureDatabase()
  if (!skipMigrate) migrate()
  deploy()
  log('部署完成')
  remindRuntimeSettings()
}

if (import.meta.main) {
  try {
    deployWorker()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`\n\x1b[1;31m部署失败：${message}\x1b[0m`)
    process.exit(1)
  }
}
