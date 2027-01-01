#!/usr/bin/env bun
/**
 * 配置自检：校验 package.json / Cargo.toml / wrangler.toml 三者一致，
 * 并强制项目硬性约束（edition 2024、绑定名、静态资源、禁止依赖）。
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import type { Unstable_RawConfig as RawConfig } from 'wrangler'

const configText = readFileSync('wrangler.toml', 'utf8')
const config = Bun.TOML.parse(configText) as RawConfig
const cargoRaw = readFileSync('Cargo.toml', 'utf8')
const cargo = Bun.TOML.parse(cargoRaw) as {
  package?: { name?: string; edition?: string }
  dependencies?: Record<string, unknown>
}
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
  name: string
  engines: { node: string; bun: string }
  devDependencies: Record<string, string>
}
const nodeVersion = readFileSync('.node-version', 'utf8').trim()

const validDate =
  typeof config.compatibility_date === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(config.compatibility_date) &&
  Number.isFinite(Date.parse(config.compatibility_date)) &&
  new Date(config.compatibility_date).toISOString().slice(0, 10) === config.compatibility_date &&
  config.compatibility_date <= new Date().toISOString().slice(0, 10)

const cargoDeps = Object.keys(cargo.dependencies ?? {})

const checks: [string, boolean][] = [
  ['Node 版本与 engines 一致', /^\d+\.\d+\.\d+$/.test(nodeVersion) && pkg.engines.node === `>=${nodeVersion} <27`],
  ['Bun engines 匹配', />=1\.5/.test(pkg.engines.bun)],
  ['依赖为正式版（无 beta/rc）', Object.values(pkg.devDependencies).every((v) => /^[~^]?\d+\.\d+\.\d+$/.test(v))],
  ['静态资源绑定 ASSETS', config.assets?.binding === 'ASSETS'],
  ['静态资源目录 ./web/dist', config.assets?.directory === './web/dist'],
  ['API 优先进入 Worker', Array.isArray(config.assets?.run_worker_first) && config.assets.run_worker_first.includes('/api/*')],
  ['订阅路径进入 Worker', Array.isArray(config.assets?.run_worker_first) && config.assets.run_worker_first.includes('/sub/*')],
  ['导入落地页进入 Worker', Array.isArray(config.assets?.run_worker_first) && config.assets.run_worker_first.includes('/import/*')],
  ['短码路径进入 Worker', Array.isArray(config.assets?.run_worker_first) && config.assets.run_worker_first.includes('/s/*')],
  ['迁移目录存在且非空', existsSync('migrations') && readdirSync('migrations').some((f) => f.endsWith('.sql'))],
  ['D1 绑定 DB', config.d1_databases?.some((db) => db.binding === 'DB' && db.database_name === 'subfuse') === true],
  ['未写死 database_id', config.d1_databases?.every((db) => db.database_id === undefined) !== false],
  ['开启智能调度', config.placement?.mode === 'smart'],
  ['关闭默认 workers.dev 与预览域名', config.workers_dev === false && config.preview_urls === false],
  ['允许部署后再配置密钥（不写 secrets.required）', !config.secrets?.required?.length],
  ['仅公网出站', config.compatibility_flags?.includes('global_fetch_strictly_public') === true],
  ['禁用 Node 定时器对象', config.compatibility_flags?.includes('no_nodejs_global_timers') === true],
  ['入口 worker/index.ts', config.main === 'worker/index.ts'],
  ['Cron 定时刷新', Array.isArray(config.triggers?.crons) && config.triggers.crons.length > 0],
  ['可观测性开启、关闭逐请求日志', config.observability?.logs?.enabled === true && config.observability?.logs?.invocation_logs === false],
  ['项目名称三方一致', config.name === 'subfuse' && cargo.package?.name === 'subfuse' && pkg.name === 'subfuse'],
  ['Rust edition 2024', cargo.package?.edition === '2024'],
  ['兼容日期有效且不晚于今天', validDate],
  ['未引入 worker-rs（Rust Worker 框架）', !cargoDeps.includes('worker')],
  ['未引入 regex（Unicode 表会撑大体积）', !cargoDeps.includes('regex')],
  ['未引入 serde_yaml（用确定性手写序列化器）', !cargoDeps.includes('serde_yaml')],
  ['未引入云厂商 SDK', !cargoDeps.some((d) => /^(aws-|aliyun|alibabacloud|tencentcloud)/.test(d))],
  ['配置自检脚本自身存在', existsSync('scripts/check-config.ts')],
]

for (const [name, passed] of checks) console.log(`${passed ? '✔' : '✘'} ${name}`)
if (checks.some(([, passed]) => !passed)) process.exit(1)
console.log(`配置自检通过（${checks.length} 项）`)
