#!/usr/bin/env bun
/**
 * 一键部署：幂等建库 → 应用迁移 → 构建 → 发布。
 * ============================================================================
 * 步骤
 *   1. `wrangler d1 list --json` 查 subfuse 库，不存在则 `wrangler d1 create subfuse`
 *      （把返回的 database_id 写入 wrangler.toml？不：本仓库约定不写死 database_id，
 *        wrangler 按 database_name 自动发现，因此这里只需确保库存在）
 *   2. `wrangler d1 migrations apply DB --remote`
 *   3. `bun run build`（WASM + Web + Worker dry-run 校验）
 *   4. `wrangler deploy`
 *
 * 参数
 *   --skip-build   跳过本地构建（已构建过时更快）
 *   --skip-migrate 跳过迁移
 *   --dry-run      只做校验不真正发布
 */
import { spawnSync } from 'node:child_process'

const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const skipBuild = args.has('--skip-build')
const skipMigrate = args.has('--skip-migrate')
const DB_NAME = 'subfuse'

function run(cmd: string[], label: string): string {
  console.log(`\n\x1b[1;34m==> ${label}\x1b[0m`)
  const result = spawnSync(cmd[0], cmd.slice(1), { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' })
  if (result.status !== 0) {
    console.error(`失败：${cmd.join(' ')}`)
    process.exit(result.status ?? 1)
  }
  return result.stdout ?? ''
}

function runInherit(cmd: string[], label: string): void {
  console.log(`\n\x1b[1;34m==> ${label}\x1b[0m`)
  const result = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

async function d1Exists(): Promise<boolean> {
  const out = run(['bunx', 'wrangler', 'd1', 'list', '--json'], '查询 D1 数据库列表')
  try {
    const list = JSON.parse(out) as { name?: string }[]
    return Array.isArray(list) && list.some((db) => db.name === DB_NAME)
  } catch {
    return false
  }
}

if (!dryRun && !(await d1Exists())) {
  runInherit(['bunx', 'wrangler', 'd1', 'create', DB_NAME], `创建 D1 数据库 ${DB_NAME}`)
} else if (dryRun) {
  console.log('==> dry-run：跳过 D1 建库检查')
}

if (!skipMigrate) {
  if (dryRun) console.log('==> dry-run：跳过远程迁移')
  else runInherit(['bunx', 'wrangler', 'd1', 'migrations', 'apply', 'DB', '--remote'], '应用 D1 迁移')
}

if (!skipBuild) {
  runInherit(['bun', 'run', 'build'], '构建 WASM + Web + Worker')
}

if (dryRun) {
  runInherit(['bunx', 'wrangler', 'deploy', '--dry-run'], '发布前校验（dry-run）')
  console.log('\n✅ 校验通过（未发布）')
} else {
  runInherit(['bunx', 'wrangler', 'deploy'], '发布到 Cloudflare Workers')
  console.log('\n✅ 部署完成。首次部署后请在 Cloudflare 控制台配置密钥：')
  console.log('   MASTER_KEY（openssl rand -hex 32）、ADMIN_USERNAME、ADMIN_PASSWORD')
}
